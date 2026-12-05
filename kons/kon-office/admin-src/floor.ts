/**
 * The office floor from what the view reads: who sits where and what each agent is doing.
 *
 * Pure functions, no Svelte and no fetch, so the rules can be tested on their own
 * (tests/unit/kon-office-floor.test.ts):
 *
 *   · what an agent is doing comes from, in order: switched off, waiting for approval, a run in
 *     progress, a write blocked in the last minutes, the last run failed, the last run finished
 *     recently, and otherwise idle;
 *   · a live event (the core's `agents:activity` channel) changes a desk at once; the next REST
 *     read replaces it;
 *   · a desk with a seat keeps it; the rest fill the free seats in name order.
 *
 * Only ids, names and statuses get here: the view never reads a prompt, a run's input or output,
 * or a proposal's body (the REST reads below select none of them for the floor).
 */

export type DeskState = "idle" | "working" | "waiting" | "failed" | "blocked" | "done" | "offline";

export const LOOKS = ["bot", "headphones", "cap", "glasses", "bun", "beanie"] as const;
/** The last desk number the kon stores (office.schema.ts MAX_SEAT). */
export const MAX_SEAT_SHOWN = 99;
export type Look = (typeof LOOKS)[number];

/** As kon-office stores it: GET /api/office/desks. */
export interface Desk {
  agentId: string;
  seat: number | null;
  look: Look | null;
  updatedAt?: string;
}

/** An agent of the core (GET /api/v1/agents, admins only): only what the floor uses. */
export interface AgentInfo {
  id: string;
  name: string;
  isActive?: boolean | null;
}

/** A run (GET /api/v1/traces?agentId=): only what the floor uses. */
export interface Run {
  id: string;
  status: string;
  createdAt: string;
  totalDurationMs?: number | null;
}

/** A pending proposal (GET /api/approvals/proposals?status=pending): only what the floor uses. */
export interface PendingProposal {
  id: string;
  agentId: string;
  agentName?: string | null;
}

/** What the core's realtime channel carries (docs/agents/activity.md in Kitsuden). */
export type ActivityEvent =
  | { v: 1; type: "run.started"; at: string; agentId: string; runId: string }
  | { v: 1; type: "run.finished"; at: string; agentId: string; runId: string; durationMs: number | null }
  | {
      v: 1;
      type: "run.failed";
      at: string;
      agentId: string;
      runId: string;
      status: "error" | "cancelled";
      durationMs: number | null;
    }
  | { v: 1; type: "proposal.created"; at: string; agentId: string; proposalId: string; kon: string | null; operationId: string | null }
  | { v: 1; type: "proposal.decided"; at: string; agentId: string; proposalId: string; status: string }
  | { v: 1; type: "write.blocked"; at: string; agentId: string; op: "update" | "delete"; count: number; kon: string | null };

/** What the floor knows of one agent. */
export interface Member {
  agentId: string;
  name: string;
  active: boolean;
  /** The agent's newest runs, newest first (admins only; empty for an editor). */
  runs: Run[];
  /** Ids of its pending proposals. */
  pending: Set<string>;
  /** A run the live channel says is in progress (the REST read may not have it yet). */
  liveRun: string | null;
  /** When the live channel last said a write of it was blocked. */
  blockedAt: string | null;
  /** What the last live run event said, until the next read. */
  liveLast: { status: "success" | "error" | "cancelled"; at: string } | null;
  /** Queued and running pieces of kon-agile work, when kon-agile is installed. */
  queued: number;
  running: number;
}

/** How long a blocked write or a finished run is still shown, in ms. */
export const BLOCKED_FOR = 10 * 60_000;
export const DONE_FOR = 15 * 60_000;

const RUNNING = new Set(["running", "pending"]);
const FAILED = new Set(["error", "cancelled"]);

/** An id shown as a name when nothing better is known: "agent 6f1c2d3e". */
export function shortName(agentId: string): string {
  return agentId.length > 12 ? agentId.slice(0, 8) : agentId;
}

export function emptyMember(agentId: string, name?: string | null): Member {
  return {
    agentId,
    name: name || shortName(agentId),
    active: true,
    runs: [],
    pending: new Set(),
    liveRun: null,
    blockedAt: null,
    liveLast: null,
    queued: 0,
    running: 0,
  };
}

/** What a member is doing now. */
export function stateOf(m: Member, now: number): DeskState {
  if (!m.active) return "offline";
  if (m.pending.size > 0) return "waiting";
  const last = m.runs[0];
  if (m.liveRun || (last && last.status === "running") || m.running > 0) return "working";
  if (m.blockedAt && now - Date.parse(m.blockedAt) < BLOCKED_FOR) return "blocked";
  // The newer of what the live channel said and the newest run read.
  const liveAt = m.liveLast ? Date.parse(m.liveLast.at) : -Infinity;
  const runAt = last ? Date.parse(last.createdAt) : -Infinity;
  const status = liveAt >= runAt ? m.liveLast?.status : last?.status;
  const at = Math.max(liveAt, runAt);
  if (status && FAILED.has(status)) return "failed";
  if (status === "success" && now - at < DONE_FOR) return "done";
  return "idle";
}

/** Applies one live event; returns false when it names nobody the floor can place. */
export function applyEvent(members: Map<string, Member>, e: ActivityEvent): boolean {
  let m = members.get(e.agentId);
  if (!m) {
    m = emptyMember(e.agentId);
    members.set(e.agentId, m);
  }
  switch (e.type) {
    case "run.started":
      m.liveRun = e.runId;
      break;
    case "run.finished":
      if (m.liveRun === e.runId) m.liveRun = null;
      m.runs = m.runs.map((r) => (r.id === e.runId ? { ...r, status: "success" } : r));
      m.liveLast = { status: "success", at: e.at };
      break;
    case "run.failed":
      if (m.liveRun === e.runId) m.liveRun = null;
      m.runs = m.runs.map((r) => (r.id === e.runId ? { ...r, status: e.status } : r));
      m.liveLast = { status: e.status, at: e.at };
      break;
    case "proposal.created":
      m.pending = new Set(m.pending).add(e.proposalId);
      break;
    case "proposal.decided": {
      const next = new Set(m.pending);
      next.delete(e.proposalId);
      m.pending = next;
      break;
    }
    case "write.blocked":
      m.blockedAt = e.at;
      break;
  }
  return true;
}

/** Reads one realtime frame's data as an event, or null (a frame of another shape is ignored). */
export function asEvent(data: unknown): ActivityEvent | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.v !== 1 || typeof d.type !== "string" || typeof d.agentId !== "string" || typeof d.at !== "string") return null;
  const types = ["run.started", "run.finished", "run.failed", "proposal.created", "proposal.decided", "write.blocked"];
  if (!types.includes(d.type)) return null;
  if (d.type.startsWith("run.") && typeof d.runId !== "string") return null;
  if (d.type.startsWith("proposal.") && typeof d.proposalId !== "string") return null;
  return d as unknown as ActivityEvent;
}

/** Builds the members from the REST reads, keeping the live marks of the ones already known. */
export function buildMembers(
  input: {
    agents: AgentInfo[] | null;
    desks: Desk[];
    pending: PendingProposal[];
    runs: Map<string, Run[]>;
    work: Map<string, { queued: number; running: number }>;
  },
  previous: Map<string, Member>
): Map<string, Member> {
  const out = new Map<string, Member>();
  const get = (id: string, name?: string | null) => {
    let m = out.get(id);
    if (!m) {
      const before = previous.get(id);
      m = emptyMember(id, name ?? before?.name);
      // A live mark survives a read until the read itself shows the run (or a newer one).
      if (before) {
        m.liveRun = before.liveRun;
        m.blockedAt = before.blockedAt;
        m.liveLast = before.liveLast;
      }
      out.set(id, m);
    } else if (name && m.name === shortName(id)) {
      m.name = name;
    }
    return m;
  };

  for (const a of input.agents ?? []) {
    const m = get(a.id, a.name);
    m.active = a.isActive !== false;
  }
  for (const p of input.pending) get(p.agentId, p.agentName).pending.add(p.id);
  // An editor cannot list agents: a desk, its queue or a live event still puts one on the floor.
  for (const d of input.desks) get(d.agentId);
  for (const [id, w] of input.work) {
    const m = get(id);
    m.queued = w.queued;
    m.running = w.running;
  }
  for (const [id, runs] of input.runs) {
    const m = get(id);
    m.runs = runs;
    if (m.liveRun && runs.some((r) => r.id === m.liveRun && !RUNNING.has(r.status))) m.liveRun = null;
    if (m.liveLast && runs[0] && Date.parse(runs[0].createdAt) >= Date.parse(m.liveLast.at)) m.liveLast = null;
  }
  // When agents are listed, an agent no longer there leaves the floor (its desk stays stored).
  if (input.agents) {
    const known = new Set(input.agents.map((a) => a.id));
    for (const id of out.keys()) if (!known.has(id)) out.delete(id);
  }
  return out;
}

/** Seat per member: a stored seat is kept, the rest take the free seats in name order. */
export function seatPlan(members: Member[], desks: Desk[]): Array<{ seat: number; member: Member; look: Look | null }> {
  const byId = new Map(desks.map((d) => [d.agentId, d]));
  const taken = new Set<number>();
  const placed: Array<{ seat: number; member: Member; look: Look | null }> = [];
  const loose: Member[] = [];
  for (const m of members) {
    const d = byId.get(m.agentId);
    if (d && d.seat !== null && !taken.has(d.seat)) {
      taken.add(d.seat);
      placed.push({ seat: d.seat, member: m, look: d.look });
    } else {
      loose.push(m);
    }
  }
  loose.sort((a, b) => a.name.localeCompare(b.name));
  let next = 0;
  for (const m of loose) {
    while (taken.has(next)) next++;
    taken.add(next);
    placed.push({ seat: next, member: m, look: byId.get(m.agentId)?.look ?? null });
  }
  return placed.sort((a, b) => a.seat - b.seat);
}

/** A look from the agent's id when none was chosen, so the floor is not all robots. */
export function defaultLook(agentId: string): Look {
  let h = 0;
  for (const ch of agentId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return LOOKS[h % LOOKS.length];
}

export type Tone = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** A colour (1-8) from the agent's id. */
export function toneOf(agentId: string): Tone {
  let h = 7;
  for (const ch of agentId) h = (h * 17 + ch.charCodeAt(0)) >>> 0;
  return ((h % 8) + 1) as Tone;
}
