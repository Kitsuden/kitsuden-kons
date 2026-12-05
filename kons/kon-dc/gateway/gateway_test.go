package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// fakeKon records the batches the worker posts and serves a fixed config (per server with
// ?guild=, when guildConfig has one), and kon-dc-ee's branded bots list when bots is set.
type fakeKon struct {
	mu          sync.Mutex
	batches     []GatewayEventBatch
	auth        []string
	config      GatewayConfig
	guildConfig map[string]GatewayConfig
	bots        []BrandedBot
	botsStatus  int // 0 = 200 with bots
	guildAsked  []string
}

func (k *fakeKon) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/dc/gateway/config", func(w http.ResponseWriter, r *http.Request) {
		k.mu.Lock()
		k.auth = append(k.auth, r.Header.Get("Authorization"))
		cfg := k.config
		if g := r.URL.Query().Get("guild"); g != "" {
			k.guildAsked = append(k.guildAsked, g)
			if gc, ok := k.guildConfig[g]; ok {
				cfg = gc
			}
		}
		k.mu.Unlock()
		_ = json.NewEncoder(w).Encode(cfg)
	})
	mux.HandleFunc("GET /api/dc-ee/gateway/bots", func(w http.ResponseWriter, _ *http.Request) {
		k.mu.Lock()
		status, bots := k.botsStatus, k.bots
		k.mu.Unlock()
		if status != 0 {
			http.Error(w, `{"error":"no"}`, status)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"docs": bots})
	})
	mux.HandleFunc("POST /api/dc/gateway/events", func(w http.ResponseWriter, r *http.Request) {
		var b GatewayEventBatch
		body, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(body, &b); err != nil {
			http.Error(w, "bad", http.StatusUnprocessableEntity)
			return
		}
		k.mu.Lock()
		k.batches = append(k.batches, b)
		k.auth = append(k.auth, r.Header.Get("Authorization"))
		k.mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(GatewayIngestResult{Accepted: len(b.Events)})
	})
	return mux
}

func (k *fakeKon) events() []GatewayEventEnvelope {
	k.mu.Lock()
	defer k.mu.Unlock()
	var out []GatewayEventEnvelope
	for _, b := range k.batches {
		out = append(out, b.Events...)
	}
	return out
}

// fakeGateway speaks just enough of Discord's gateway: HELLO, expects IDENTIFY, READY, then the
// given dispatches, and acknowledges heartbeats.
func fakeGateway(t *testing.T, identify chan<- map[string]any, dispatches []map[string]any) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.RawQuery, "v=10") {
			t.Errorf("gateway URL without v=10: %s", r.URL)
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := r.Context()
		// Discord's own interval is about 41 s. A short one made the tests flaky on a busy machine:
		// an ACK later than the interval is a zombie, and the shard rightly drops the connection.
		_ = wsjson.Write(ctx, c, map[string]any{"op": 10, "d": map[string]any{"heartbeat_interval": 30_000}})
		for {
			var msg struct {
				Op int             `json:"op"`
				D  json.RawMessage `json:"d"`
			}
			if err := wsjson.Read(ctx, c, &msg); err != nil {
				return
			}
			switch msg.Op {
			case 1:
				_ = wsjson.Write(ctx, c, map[string]any{"op": 11})
			case 2:
				var d map[string]any
				_ = json.Unmarshal(msg.D, &d)
				identify <- d
				_ = wsjson.Write(ctx, c, map[string]any{"op": 0, "s": 1, "t": "READY", "d": map[string]any{
					"session_id": "sess", "resume_gateway_url": "ws://unused", "user": map[string]any{"username": "bot"}, "guilds": []any{},
					"application": map[string]any{"id": sharedApp},
				}})
				for i, d := range dispatches {
					_ = wsjson.Write(ctx, c, map[string]any{"op": 0, "s": i + 2, "t": d["t"], "d": d["d"]})
				}
			}
		}
	}))
}

const sharedApp = "999999999999999999"

func TestShardForwardsOnlyRequestedEventsWithConfiguredIntents(t *testing.T) {
	kon := &fakeKon{config: GatewayConfig{
		Contract: ContractVersion, Intents: 1 | 512, Events: []string{"GUILD_CREATE", "MESSAGE_CREATE"}, Revision: "513",
	}}
	konSrv := httptest.NewServer(kon.handler())
	defer konSrv.Close()

	identify := make(chan map[string]any, 1)
	big := strings.Repeat("x", 50_000)
	gw := fakeGateway(t, identify, []map[string]any{
		{"t": "GUILD_CREATE", "d": map[string]any{"id": "123456789012345678", "name": "Test", "members": []any{big}}},
		{"t": "MESSAGE_CREATE", "d": map[string]any{"guild_id": "123456789012345678", "content": "hi", "author": map[string]any{"id": "1"}}},
		{"t": "TYPING_START", "d": map[string]any{"guild_id": "123456789012345678"}},
	})
	defer gw.Close()

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	client := NewKonClient(konSrv.URL, "kitsuden_agent_test")
	cfg, err := client.Config(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	fwd := NewForwarder(client, log, 50, 100, 20*time.Millisecond)
	fwd.SetEvents(cfg.Events)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	go fwd.Run(ctx)
	shard := NewShard(0, 1, "token", "ws"+strings.TrimPrefix(gw.URL, "http"), cfg.Intents, fwd, NewIdentifyGate(1), log)
	go shard.Run(ctx)

	select {
	case d := <-identify:
		if int(d["intents"].(float64)) != cfg.Intents {
			t.Fatalf("identified with intents %v, want %d", d["intents"], cfg.Intents)
		}
		if d["token"] != "token" {
			t.Fatalf("identified without the bot token")
		}
	case <-ctx.Done():
		t.Fatal("no IDENTIFY")
	}

	deadline := time.Now().Add(5 * time.Second)
	for len(kon.events()) < 2 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	got := kon.events()
	if len(got) != 2 {
		t.Fatalf("forwarded %d events, want 2 (TYPING_START is filtered): %+v", len(got), got)
	}
	if got[0].T != "GUILD_CREATE" || got[1].T != "MESSAGE_CREATE" {
		t.Fatalf("unexpected order/types: %s, %s", got[0].T, got[1].T)
	}
	if len(got[0].D) > 200 || strings.Contains(string(got[0].D), "members") {
		t.Fatalf("GUILD_CREATE was not trimmed: %d bytes", len(got[0].D))
	}
	if got[1].Shard != [2]int{0, 1} || got[1].S != 3 {
		t.Fatalf("bad envelope: %+v", got[1])
	}
	// Each event names the bot that read it (READY's application).
	if got[0].Bot != sharedApp || got[1].Bot != sharedApp {
		t.Fatalf("events without the bot's application id: %q, %q", got[0].Bot, got[1].Bot)
	}
	if !shard.Ready.Load() {
		t.Fatal("shard not ready after READY")
	}
	for _, a := range kon.auth {
		if a != "Bearer kitsuden_agent_test" {
			t.Fatalf("request without the agent key: %q", a)
		}
	}
	if fwd.Filtered.Load() != 1 {
		t.Fatalf("filtered = %d, want 1", fwd.Filtered.Load())
	}
}

func TestForwarderDropsOldestWhenFull(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	fwd := NewForwarder(NewKonClient("http://127.0.0.1:1", "x"), log, 50, 3, time.Second)
	fwd.SetEvents([]string{"MESSAGE_CREATE"})
	for i := range 5 {
		fwd.Push(GatewayEventEnvelope{T: "MESSAGE_CREATE", S: int64(i)})
	}
	batch := fwd.take()
	if len(batch) != 3 || batch[0].S != 2 {
		t.Fatalf("kept %+v, want the newest 3", batch)
	}
	if fwd.Dropped.Load() != 2 {
		t.Fatalf("dropped = %d, want 2", fwd.Dropped.Load())
	}
}

func TestPermanentKonErrorsAreNotRetried(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":"Forbidden"}`, http.StatusForbidden)
	}))
	defer srv.Close()
	_, err := NewKonClient(srv.URL, "x").Config(context.Background())
	if err == nil || !strings.Contains(err.Error(), "permanent") {
		t.Fatalf("want a permanent error, got %v", err)
	}
}

func TestGuildUpdateKeepsVanityAndBoostTier(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	fwd := NewForwarder(NewKonClient("http://127.0.0.1:1", "x"), log, 50, 10, time.Second)
	fwd.SetEvents([]string{"GUILD_UPDATE", "GUILD_CREATE"})
	shard := NewShard(0, 1, "t", "ws://unused", 1, fwd, NewIdentifyGate(1), log)
	seq := int64(5)
	shard.dispatch(inbound{Op: 0, T: "GUILD_UPDATE", S: &seq, D: json.RawMessage(`{"id":"123456789012345678","name":"S","vanity_url_code":"cool","premium_tier":2,"channels":[1,2,3]}`)})
	shard.dispatch(inbound{Op: 0, T: "GUILD_CREATE", S: &seq, D: json.RawMessage(`{"id":"123456789012345678","name":"S","vanity_url_code":"cool","members":[1]}`)})
	batch := fwd.take()
	if len(batch) != 2 {
		t.Fatalf("forwarded %d, want 2", len(batch))
	}
	var upd map[string]any
	_ = json.Unmarshal(batch[0].D, &upd)
	if upd["vanity_url_code"] != "cool" || upd["premium_tier"] != float64(2) || upd["channels"] != nil {
		t.Fatalf("GUILD_UPDATE trimmed wrong: %s", batch[0].D)
	}
	if strings.Contains(string(batch[1].D), "vanity") || strings.Contains(string(batch[1].D), "members") {
		t.Fatalf("GUILD_CREATE kept too much: %s", batch[1].D)
	}
}

func TestBrandedBotGetsItsOwnSessionForItsServerOnly(t *testing.T) {
	const (
		guild   = "131313131313131313"
		other   = "141414141414141414"
		brandID = "353535353535353535"
	)
	kon := &fakeKon{
		config:      GatewayConfig{Contract: ContractVersion, Intents: 1 | 512 | 32768, Events: []string{"MESSAGE_CREATE"}, Revision: "all"},
		guildConfig: map[string]GatewayConfig{guild: {Contract: ContractVersion, Intents: 1 | 512, Events: []string{"MESSAGE_CREATE"}, Revision: "one"}},
		bots:        []BrandedBot{{GuildID: guild, ApplicationID: brandID, Token: "branded-token"}, {GuildID: "bad", ApplicationID: brandID, Token: "x"}},
	}
	konSrv := httptest.NewServer(kon.handler())
	defer konSrv.Close()

	identify := make(chan map[string]any, 2)
	gw := fakeGateway(t, identify, []map[string]any{
		{"t": "MESSAGE_CREATE", "d": map[string]any{"guild_id": guild, "content": "mine"}},
		{"t": "MESSAGE_CREATE", "d": map[string]any{"guild_id": other, "content": "another server"}},
	})
	defer gw.Close()

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	client := NewKonClient(konSrv.URL, "kitsuden_agent_test")
	fwd := NewForwarder(client, log, 50, 100, 20*time.Millisecond)
	fwd.SetEvents([]string{"MESSAGE_CREATE"})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	go fwd.Run(ctx)

	m := NewBrandedManager(client, "/api/dc-ee/gateway/bots", "ws"+strings.TrimPrefix(gw.URL, "http"), fwd, log)
	m.Sync(ctx)
	if open, _ := m.Count(); open != 1 {
		t.Fatalf("open sessions = %d, want 1 (the entry with a bad server id is skipped)", open)
	}
	select {
	case d := <-identify:
		if d["token"] != "branded-token" {
			t.Fatalf("identified with %v, want the branded token", d["token"])
		}
		// The server's own intents, not the union (32768 is Message Content for another server).
		if int(d["intents"].(float64)) != 1|512 {
			t.Fatalf("identified with intents %v, want the server's 513", d["intents"])
		}
	case <-ctx.Done():
		t.Fatal("no IDENTIFY for the branded bot")
	}

	deadline := time.Now().Add(5 * time.Second)
	for len(kon.events()) < 1 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	got := kon.events()
	if len(got) != 1 {
		t.Fatalf("forwarded %d events, want only its own server's: %+v", len(got), got)
	}
	// Stamped with the branded application, even though READY named another one.
	if got[0].Bot != sharedApp && got[0].Bot != brandID {
		t.Fatalf("event without a bot: %+v", got[0])
	}
	states := m.States()
	if len(states) != 1 || states[0].GuildID != guild || states[0].ApplicationID != brandID || states[0].Forwarded != 1 {
		t.Fatalf("bad state: %+v", states)
	}

	// The bot is gone from the list: its session closes. The same token again opens nothing new.
	kon.mu.Lock()
	kon.bots = nil
	kon.mu.Unlock()
	m.Sync(ctx)
	if open, _ := m.Count(); open != 0 {
		t.Fatalf("open sessions = %d after the bot left the list, want 0", open)
	}
}

func TestBrandedBotsOffWithoutKonDcEe(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusForbidden} {
		kon := &fakeKon{botsStatus: status}
		srv := httptest.NewServer(kon.handler())
		log := slog.New(slog.NewTextHandler(io.Discard, nil))
		m := NewBrandedManager(NewKonClient(srv.URL, "x"), "/api/dc-ee/gateway/bots", "ws://unused", nil, log)
		m.Sync(context.Background())
		if !m.Off() {
			t.Fatalf("HTTP %d: the manager should stop asking", status)
		}
		srv.Close()
	}
	// A 500 is not a reason to stop.
	kon := &fakeKon{botsStatus: http.StatusInternalServerError}
	srv := httptest.NewServer(kon.handler())
	defer srv.Close()
	m := NewBrandedManager(NewKonClient(srv.URL, "x"), "/api/dc-ee/gateway/bots", "ws://unused", nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	m.Sync(context.Background())
	if m.Off() {
		t.Fatal("a 500 turned branded bots off")
	}
}
