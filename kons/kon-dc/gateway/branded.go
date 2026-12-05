package main

// Branded bots (kon-dc-ee): a server on a plan with its own bot answers through its own Discord
// application. Slash commands and buttons reach the kon over HTTP whatever the bot; gateway events
// (messages, joins, reactions) come only through a session opened with that bot's token. This file
// keeps one session per branded bot, next to the installation's shards, in the same process and
// through the same forwarder.
//
//   - The list comes from kon-dc-ee (GET /api/dc-ee/gateway/bots, scope kon:dc-ee:gateway-bots).
//     Without kon-dc-ee that route is a 404 and the worker stops asking; without the scope, a 401
//     or 403 does the same, with one warning.
//   - Each session is one shard of one: a branded bot serves one server. It identifies with that
//     server's intents (GET /api/dc/gateway/config?guild=…), so the bot is never refused for a
//     privileged intent that only other servers' modules need.
//   - It forwards only its own server's events, each stamped with its application id. The kon keeps
//     a server's events only from that server's bot, so a server with both bots in it is not served
//     twice.
//   - A token Discord refuses (4004) stops that session for good, until kon-dc-ee hands a new one.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"sync"
	"time"
)

var snowflake = regexp.MustCompile(`^\d{15,20}$`)

// brandedConfigEvery is how often each session's intents are read again. Sessions are refreshed a
// few at a time (brandedConfigBatch per poll), so many branded bots never flood the kon's route.
const (
	brandedConfigEvery = 5 * time.Minute
	brandedConfigBatch = 100
)

type brandedSession struct {
	bot       BrandedBot
	key       string // a hash of the token: a new token reopens the session
	shard     *Shard
	cancel    context.CancelFunc
	revision  string
	checkedAt time.Time
}

// BrandedManager opens, closes and refreshes the branded bots' sessions.
type BrandedManager struct {
	kon        *KonClient
	path       string
	gatewayURL string
	fwd        *Forwarder
	log        *slog.Logger
	now        func() time.Time

	mu       sync.Mutex
	sessions map[string]*brandedSession // by server id
	off      bool
}

func NewBrandedManager(kon *KonClient, path, gatewayURL string, fwd *Forwarder, log *slog.Logger) *BrandedManager {
	return &BrandedManager{
		kon: kon, path: path, gatewayURL: gatewayURL, fwd: fwd, log: log.With("part", "branded"),
		now: time.Now, sessions: map[string]*brandedSession{},
	}
}

func tokenKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:12])
}

// Off is true once the kon said it has no branded bots for this key (no kon-dc-ee, or no scope).
func (m *BrandedManager) Off() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.off
}

// Sync reads the list and opens, closes or reopens sessions to match it. A failed read keeps the
// sessions as they are.
func (m *BrandedManager) Sync(ctx context.Context) {
	if m.Off() {
		return
	}
	bots, err := m.kon.BrandedBots(ctx, m.path)
	if err != nil {
		switch statusOf(err) {
		case http.StatusNotFound:
			m.log.Info("this API has no kon-dc-ee: no branded bots")
			m.stopAll(true)
			return
		case http.StatusUnauthorized, http.StatusForbidden:
			m.log.Warn("the key cannot list branded bots (give it kon:dc-ee:gateway-bots): their servers get no gateway events", "err", err)
			m.stopAll(true)
			return
		}
		m.log.Warn("could not list branded bots; the open sessions stay", "err", err)
		return
	}

	want := make(map[string]BrandedBot, len(bots))
	for _, b := range bots {
		if !snowflake.MatchString(b.GuildID) || !snowflake.MatchString(b.ApplicationID) || b.Token == "" {
			continue
		}
		want[b.GuildID] = b
	}

	// Close what is gone or changed; list what to open.
	var open []BrandedBot
	m.mu.Lock()
	for g, s := range m.sessions {
		b, ok := want[g]
		if !ok || b.ApplicationID != s.bot.ApplicationID || tokenKey(b.Token) != s.key {
			s.cancel()
			delete(m.sessions, g)
			m.log.Info("branded session closed", "guild", g, "application", s.bot.ApplicationID)
		}
	}
	for g, b := range want {
		if _, ok := m.sessions[g]; !ok {
			open = append(open, b)
		}
	}
	m.mu.Unlock()

	// The server's config is read outside the lock: it is a call to the kon.
	sort.Slice(open, func(i, j int) bool { return open[i].GuildID < open[j].GuildID })
	for _, b := range open {
		cfg, err := m.kon.ConfigFor(ctx, b.GuildID)
		if err != nil {
			m.log.Warn("could not read a branded server's config; will try at the next poll", "guild", b.GuildID, "err", err)
			continue
		}
		sctx, cancel := context.WithCancel(ctx)
		shard := NewShard(0, 1, b.Token, m.gatewayURL, cfg.Intents, m.fwd, NewIdentifyGate(1), m.log.With("guild", b.GuildID, "application", b.ApplicationID))
		shard.onlyGuild = b.GuildID
		shard.SetApplication(b.ApplicationID)
		m.mu.Lock()
		if _, ok := m.sessions[b.GuildID]; ok || m.off {
			m.mu.Unlock()
			cancel()
			continue
		}
		m.sessions[b.GuildID] = &brandedSession{bot: b, key: tokenKey(b.Token), shard: shard, cancel: cancel, revision: cfg.Revision, checkedAt: m.now()}
		m.mu.Unlock()
		go shard.Run(sctx)
		m.log.Info("branded session opened", "guild", b.GuildID, "application", b.ApplicationID, "intents", cfg.Intents)
	}
}

// RefreshConfigs reads again the intents of the sessions checked longest ago (a few per call), and
// identifies again those whose server's modules changed.
func (m *BrandedManager) RefreshConfigs(ctx context.Context) {
	due := m.due(m.now().Add(-brandedConfigEvery), brandedConfigBatch)
	for _, s := range due {
		cfg, err := m.kon.ConfigFor(ctx, s.bot.GuildID)
		if err != nil {
			m.log.Warn("could not refresh a branded server's config", "guild", s.bot.GuildID, "err", err)
			continue
		}
		m.mu.Lock()
		s.checkedAt = m.now()
		changed := cfg.Revision != s.revision
		s.revision = cfg.Revision
		m.mu.Unlock()
		if changed {
			m.log.Info("branded server's config changed", "guild", s.bot.GuildID, "intents", cfg.Intents)
			s.shard.SetIntents(cfg.Intents)
		}
	}
}

// due is up to n sessions last checked before `before`, oldest first.
func (m *BrandedManager) due(before time.Time, n int) []*brandedSession {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []*brandedSession
	for _, s := range m.sessions {
		if s.checkedAt.Before(before) {
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].checkedAt.Before(out[j].checkedAt) })
	if len(out) > n {
		out = out[:n]
	}
	return out
}

func (m *BrandedManager) stopAll(off bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for g, s := range m.sessions {
		s.cancel()
		delete(m.sessions, g)
	}
	m.off = m.off || off
}

// States is each session as the state report carries it, by server id.
func (m *BrandedManager) States() []GatewayBrandedSession {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]GatewayBrandedSession, 0, len(m.sessions))
	for g, s := range m.sessions {
		out = append(out, GatewayBrandedSession{GuildID: g, ApplicationID: s.bot.ApplicationID, Shard: s.shard.State(), Forwarded: s.shard.Pushed.Load()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].GuildID < out[j].GuildID })
	return out
}

// Count is how many sessions are open, and how many of them are ready.
func (m *BrandedManager) Count() (open, ready int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sessions {
		open++
		if s.shard.Ready.Load() {
			ready++
		}
	}
	return open, ready
}
