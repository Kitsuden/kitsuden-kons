package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"runtime"
	"time"
)

type shardHealth struct {
	ID         int    `json:"id"`
	Ready      bool   `json:"ready"`
	Reconnects int64  `json:"reconnects"`
	Problem    string `json:"problem,omitempty"`
}

// reportState POSTs the shards, their latency and the buffer to the kon every `every`, so the
// server owner's Watchtower page shows the connection. A permanent refusal (no scope, an older kon)
// stops the loop after one warning: the bot works the same without it.
func reportState(ctx context.Context, kon *KonClient, every time.Duration, shardCount int, shards []*Shard, branded *BrandedManager, fwd *Forwarder, log *slog.Logger) {
	host, _ := os.Hostname()
	workerID := fmt.Sprintf("go-%s-%d", host, os.Getpid())
	if len(workerID) > 80 {
		workerID = workerID[:80]
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		report := GatewayStateReport{
			Contract: ContractVersion, WorkerID: workerID, Kind: "go", Version: version, ShardCount: shardCount,
			Shards: make([]GatewayShardState, 0, len(shards)), Forwarded: fwd.Forwarded.Load(), Dropped: fwd.Dropped.Load(), Pending: fwd.Pending(),
		}
		for _, s := range shards {
			report.Shards = append(report.Shards, s.State())
		}
		if ok := fwd.LastOK.Load(); ok > 0 {
			at := time.Unix(ok, 0).UTC().Format(time.RFC3339)
			report.LastBatchOkAt = &at
		}
		if branded != nil {
			report.Branded = branded.States()
			if len(report.Branded) > 1000 {
				report.Branded = report.Branded[:1000]
			}
		}
		callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := kon.ReportState(callCtx, report)
		cancel()
		if err != nil {
			if errors.Is(err, errPermanent) {
				log.Warn("the kon refused the state report; Watchtower will not show the connection (give the key kon:dc:report-gateway-state)", "err", err)
				return
			}
			log.Warn("state report failed; will retry", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// serveHealth exposes /healthz (JSON, 200 when every shard is connected) and /metrics
// (Prometheus text). It listens inside the container network only; it holds no secrets.
// Branded bots' sessions are listed but never make the worker unhealthy: restarting the container
// does not fix a token a server owner revoked.
func serveHealth(ctx context.Context, addr string, shards []*Shard, branded *BrandedManager, fwd *Forwarder, log *slog.Logger) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		ok := true
		list := make([]shardHealth, 0, len(shards))
		for _, s := range shards {
			h := shardHealth{ID: s.ID, Ready: s.Ready.Load(), Reconnects: s.Reconnects.Load()}
			if p := s.Problem.Load(); p != nil {
				h.Problem = *p
			}
			ok = ok && h.Ready
			list = append(list, h)
		}
		w.Header().Set("Content-Type", "application/json")
		if !ok {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		body := map[string]any{
			"ok": ok, "shards": list, "forwarded": fwd.Forwarded.Load(), "dropped": fwd.Dropped.Load(),
		}
		if branded != nil {
			open, ready := branded.Count()
			body["branded"] = map[string]int{"open": open, "ready": ready}
		}
		_ = json.NewEncoder(w).Encode(body)
	})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		var mem runtime.MemStats
		runtime.ReadMemStats(&mem)
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		fmt.Fprintf(w, "dc_gateway_events_forwarded_total %d\n", fwd.Forwarded.Load())
		fmt.Fprintf(w, "dc_gateway_events_dropped_total %d\n", fwd.Dropped.Load())
		fmt.Fprintf(w, "dc_gateway_events_filtered_total %d\n", fwd.Filtered.Load())
		fmt.Fprintf(w, "dc_gateway_last_batch_ok_seconds %d\n", fwd.LastOK.Load())
		for _, s := range shards {
			ready := 0
			if s.Ready.Load() {
				ready = 1
			}
			fmt.Fprintf(w, "dc_gateway_shard_ready{shard=\"%d\"} %d\n", s.ID, ready)
			fmt.Fprintf(w, "dc_gateway_shard_reconnects_total{shard=\"%d\"} %d\n", s.ID, s.Reconnects.Load())
		}
		if branded != nil {
			open, ready := branded.Count()
			fmt.Fprintf(w, "dc_gateway_branded_sessions %d\n", open)
			fmt.Fprintf(w, "dc_gateway_branded_sessions_ready %d\n", ready)
		}
		fmt.Fprintf(w, "dc_gateway_heap_bytes %d\n", mem.HeapAlloc)
		fmt.Fprintf(w, "dc_gateway_gc_pause_total_seconds %f\n", float64(mem.PauseTotalNs)/1e9)
		fmt.Fprintf(w, "dc_gateway_goroutines %d\n", runtime.NumGoroutine())
	})

	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdown)
	}()
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Error("health server stopped", "err", err)
	}
}
