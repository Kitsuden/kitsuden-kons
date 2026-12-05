package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// KonClient talks to kon-dc over plain HTTP with an agent key. Every call goes through the
// API's authentication, scopes, rate limits and audit like any other client: the worker is an
// agent with two fine scopes, not a privileged side door.
type KonClient struct {
	base  string
	token string
	http  *http.Client
}

func NewKonClient(base, token string) *KonClient {
	return &KonClient{base: base, token: token, http: &http.Client{Timeout: 15 * time.Second}}
}

// errPermanent marks answers that retrying will not fix (bad key, missing scope, wrong contract).
var errPermanent = errors.New("permanent")

// StatusError is an HTTP answer from the kon that was not a success.
type StatusError struct {
	Code int
	Msg  string
}

func (e *StatusError) Error() string { return e.Msg }

// statusOf is the HTTP status inside err, or 0.
func statusOf(err error) int {
	var se *StatusError
	if errors.As(err, &se) {
		return se.Code
	}
	return 0
}

func (k *KonClient) do(ctx context.Context, method, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(buf)
	}
	req, err := http.NewRequestWithContext(ctx, method, k.base+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+k.token)
	req.Header.Set("User-Agent", "kitsuden-dc-gateway/0.1")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := k.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	payload, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode >= 300 {
		snippet := string(payload)
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		err := &StatusError{Code: res.StatusCode, Msg: fmt.Sprintf("%s %s: HTTP %d: %s", method, path, res.StatusCode, snippet)}
		switch res.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity:
			return fmt.Errorf("%w: %w", errPermanent, err)
		}
		return err
	}
	if out != nil {
		return json.Unmarshal(payload, out)
	}
	return nil
}

func (k *KonClient) Config(ctx context.Context) (GatewayConfig, error) {
	return k.ConfigFor(ctx, "")
}

// ConfigFor is the config for one server's modules: what a branded bot's session identifies with,
// so it never asks Discord for an intent its application was not given for other servers' modules.
func (k *KonClient) ConfigFor(ctx context.Context, guildID string) (GatewayConfig, error) {
	var cfg GatewayConfig
	path := "/api/dc/gateway/config"
	if guildID != "" {
		path += "?guild=" + url.QueryEscape(guildID)
	}
	if err := k.do(ctx, http.MethodGet, path, nil, &cfg); err != nil {
		return cfg, err
	}
	if cfg.Contract != ContractVersion {
		return cfg, fmt.Errorf("%w: kon speaks gateway contract %d, this worker %d", errPermanent, cfg.Contract, ContractVersion)
	}
	return cfg, nil
}

func (k *KonClient) Send(ctx context.Context, events []GatewayEventEnvelope) (GatewayIngestResult, error) {
	var res GatewayIngestResult
	err := k.do(ctx, http.MethodPost, "/api/dc/gateway/events",
		GatewayEventBatch{Contract: ContractVersion, Events: events}, &res)
	return res, err
}

// ReportState tells the kon how the connection is (Watchtower). Needs the key's
// `kon:dc:report-gateway-state` scope; a kon that predates it answers 404 and the worker stops trying.
func (k *KonClient) ReportState(ctx context.Context, report GatewayStateReport) error {
	return k.do(ctx, http.MethodPost, "/api/dc/gateway/state", report, nil)
}

// BrandedBot is one server's own bot, as kon-dc-ee hands it to the worker.
type BrandedBot struct {
	GuildID       string `json:"guildId"`
	ApplicationID string `json:"applicationId"`
	Token         string `json:"token"`
}

// BrandedBots lists the branded bots whose sessions this worker opens (kon-dc-ee's GET
// /gateway/bots, scope `kon:dc-ee:gateway-bots`). Without kon-dc-ee the route is a 404, which the
// caller reads as "no branded bots here".
func (k *KonClient) BrandedBots(ctx context.Context, path string) ([]BrandedBot, error) {
	var out struct {
		Docs []BrandedBot `json:"docs"`
	}
	if err := k.do(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	return out.Docs, nil
}
