package main

// The wire between this worker and kon-dc. The source of truth is the zod schemas in
// ../dc.contract.ts; contract/*.schema.json is their JSON Schema, committed here.
// tests/unit/kon-dc-contract.test.ts (in the kons repository) fails when a `json:"..."` tag
// below and those schemas disagree. Change the zod first, regenerate, then these structs.

import "encoding/json"

// ContractVersion is GATEWAY_CONTRACT_VERSION in dc.contract.ts.
const ContractVersion = 1

// GatewayConfig is GET /api/dc/gateway/config.
type GatewayConfig struct {
	Contract int      `json:"contract"`
	Intents  int      `json:"intents"`
	Events   []string `json:"events"`
	Revision string   `json:"revision"`
}

// GatewayEventEnvelope is one dispatch as forwarded to the kon.
type GatewayEventEnvelope struct {
	T          string          `json:"t"`
	S          int64           `json:"s"`
	Shard      [2]int          `json:"shard"`
	ReceivedAt string          `json:"receivedAt"`
	D          json.RawMessage `json:"d"`
	// Bot is the application id of the bot whose session read it (from READY). The kon keeps a
	// server's events only from that server's own bot (branded) or, without one, the installation's.
	Bot string `json:"bot,omitempty"`
}

// GatewayEventBatch is the body of POST /api/dc/gateway/events.
type GatewayEventBatch struct {
	Contract int                    `json:"contract"`
	Events   []GatewayEventEnvelope `json:"events"`
}

// GatewayIngestResult is what the kon answers to a batch.
type GatewayIngestResult struct {
	Accepted int `json:"accepted"`
	Dropped  int `json:"dropped"`
}

// GatewayShardState is one shard in a state report. Pointers are null on the wire.
type GatewayShardState struct {
	ID         int     `json:"id"`
	Status     string  `json:"status"`
	LatencyMs  *int64  `json:"latencyMs"`
	Reconnects int64   `json:"reconnects"`
	Guilds     *int    `json:"guilds"`
	Problem    *string `json:"problem"`
}

// GatewayStateReport is the body of POST /api/dc/gateway/state, sent every 30 s.
type GatewayStateReport struct {
	Contract      int                 `json:"contract"`
	WorkerID      string              `json:"workerId"`
	Kind          string              `json:"kind"`
	Version       string              `json:"version"`
	ShardCount    int                 `json:"shardCount"`
	Shards        []GatewayShardState `json:"shards"`
	Forwarded     int64               `json:"forwarded"`
	Dropped       int64               `json:"dropped"`
	Pending       int                 `json:"pending"`
	LastBatchOkAt *string             `json:"lastBatchOkAt"`
	// Branded lists the sessions held for servers' own (branded) bots, one shard each.
	Branded []GatewayBrandedSession `json:"branded,omitempty"`
}

// GatewayBrandedSession is one branded bot's session in a state report.
type GatewayBrandedSession struct {
	GuildID       string            `json:"guildId"`
	ApplicationID string            `json:"applicationId"`
	Shard         GatewayShardState `json:"shard"`
	Forwarded     int64             `json:"forwarded"`
}
