/**
 * What both screens of the office draw (the room and the desks), read and kept live in one place.
 *
 * Reads, all with the viewer's own session (never a token):
 *   · GET /api/office/desks                         where each one sits and how it is drawn;
 *   · GET /api/v1/agents                            the agents (admins only: an editor gets 403);
 *   · GET /api/v1/traces?agentId=&limit=5           each agent's last runs (admins only);
 *   · GET /api/approvals/proposals?status=pending   what waits for a human (staff);
 *   · GET /api/admin/registry                        once: whether kon-agile is installed;
 *   · GET /api/agile/projects, /api/agile/:id/work  queued work per agent, when it is.
 * Of each, it keeps ids, names and statuses only (floor.ts).
 *
 * Live: the core's `agents:activity` channel marks an agent at once and asks for a re-read a
 * moment later; without the socket it re-reads every 30 s, and every 2 minutes in any case.
 * Oversight only: nothing here runs, approves or stops an agent. Arranging a desk is all it stores.
 */
import { untrack } from "svelte";

import type { Api } from "./api";
import {
  applyEvent,
  asEvent,
  buildMembers,
  seatPlan,
  stateOf,
  type ActivityEvent,
  type AgentInfo,
  type Desk,
  type DeskState,
  type Member,
  type PendingProposal,
  type Run,
} from "./floor";
import { Realtime, realtimeUrl, type LiveState } from "./realtime";
import { createLoad } from "./ui/load.svelte";

export interface OfficeEnv {
  api: Api;
  /** A read of a core or another kon's route: null when the viewer may not, or it is not there. */
  core: (path: string) => Promise<unknown | null>;
  /** The kon's own base, `<api>/office`: the socket's address comes from it. */
  officeBase: string;
}

/** A live event, as it arrived. */
export interface SeenEvent {
  event: ActivityEvent;
  /** When the page got it (ms). */
  seen: number;
}

const RUNS_PER_AGENT = 5;
const MAX_AGENTS = 60;
const MAX_PROJECTS = 20;
/** The live events kept for the activity list. */
const KEEP_EVENTS = 20;

export class Office {
  desks = $state.raw<Desk[]>([]);
  members = $state.raw<Map<string, Member>>(new Map());
  isAdmin = $state(false);
  agileOn = $state(false);
  live = $state<LiveState>("connecting");
  now = $state(Date.now());
  events = $state.raw<SeenEvent[]>([]);

  readonly data;
  readonly plan = $derived(seatPlan([...this.members.values()], this.desks));
  readonly states = $derived(new Map(this.plan.map((p) => [p.member.agentId, stateOf(p.member, this.now)])));
  readonly counts = $derived.by(() => {
    let waiting = 0;
    let working = 0;
    let trouble = 0;
    let pending = 0;
    let queued = 0;
    let running = 0;
    for (const s of this.states.values()) {
      if (s === "waiting") waiting++;
      else if (s === "working") working++;
      else if (s === "failed" || s === "blocked") trouble++;
    }
    for (const m of this.members.values()) {
      pending += m.pending.size;
      queued += m.queued;
      running += m.running;
    }
    return { waiting, working, trouble, pending, queued, running };
  });

  #env: OfficeEnv;
  #socket: Realtime | null = null;
  #tick: ReturnType<typeof setInterval> | null = null;
  #reread: ReturnType<typeof setTimeout> | null = null;
  #lastFull = Date.now();
  #nudge = () => this.#socket?.nudge();

  constructor(env: OfficeEnv) {
    this.#env = env;
    this.data = createLoad(() => this.#read());
  }

  stateOf(agentId: string): DeskState {
    return this.states.get(agentId) ?? "idle";
  }

  /** Opens the socket, the timers and the first read. Returns the cleanup. */
  start(): () => void {
    this.#socket = new Realtime(
      realtimeUrl(this.#env.officeBase),
      (frame) => {
        if (frame.channel !== "agents:activity") return;
        const e = asEvent(frame.data);
        if (e) this.apply(e);
      },
      (s) => (this.live = s)
    );
    this.#socket.subscribe("agents:activity");
    this.#socket.start();

    // Without the socket, poll; with it, a slow re-read still corrects what an event missed.
    this.#tick = setInterval(() => {
      this.now = Date.now();
      if (this.live !== "live" || Date.now() - this.#lastFull > 120_000) void this.reload();
    }, 30_000);

    window.addEventListener("online", this.#nudge);
    document.addEventListener("visibilitychange", this.#nudge);
    untrack(() => void this.data.load());

    return () => {
      this.#socket?.stop();
      this.#socket = null;
      if (this.#tick) clearInterval(this.#tick);
      if (this.#reread) clearTimeout(this.#reread);
      window.removeEventListener("online", this.#nudge);
      document.removeEventListener("visibilitychange", this.#nudge);
    };
  }

  /** One live event: marks the agent now, keeps it for the activity list, re-reads soon. */
  apply(e: ActivityEvent) {
    const next = new Map([...this.members].map(([k, m]) => [k, { ...m }]));
    applyEvent(next, e);
    this.members = next;
    this.now = Date.now();
    this.events = [{ event: e, seen: this.now }, ...this.events].slice(0, KEEP_EVENTS);
    if (this.#reread) clearTimeout(this.#reread);
    this.#reread = setTimeout(() => void this.data.load(), 2500);
  }

  async reload() {
    this.#lastFull = Date.now();
    await this.data.load();
  }

  async saveDesk(agentId: string, body: { seat: number | null; look: string | null }) {
    await this.#env.api.put(`desks/${encodeURIComponent(agentId)}`, body);
    await this.data.load();
  }

  async resetDesk(agentId: string) {
    await this.#env.api.del(`desks/${encodeURIComponent(agentId)}`);
    await this.data.load();
  }

  async #read() {
    const { api, core } = this.#env;
    const [deskList, agentList, pendingList, work] = await Promise.all([
      api.get<{ docs: Desk[] }>("desks"),
      core("v1/agents") as Promise<Array<Record<string, unknown>> | null>,
      core("approvals/proposals?status=pending&limit=200") as Promise<{ proposals?: Array<Record<string, unknown>> } | null>,
      this.#readWork(),
    ]);
    const agents: AgentInfo[] | null = Array.isArray(agentList)
      ? agentList.map((a) => ({ id: String(a.id), name: String(a.name ?? ""), isActive: a.isActive as boolean | null }))
      : null;
    this.isAdmin = agents !== null;
    const pending: PendingProposal[] = (pendingList?.proposals ?? []).map((p) => ({
      id: String(p.id),
      agentId: String(p.agentId),
      agentName: (p.agentName as string | null) ?? null,
    }));
    const runs = agents ? await this.#readRuns(agents.map((a) => a.id)) : new Map<string, Run[]>();
    this.desks = deskList.docs;
    this.members = buildMembers({ agents, desks: deskList.docs, pending, runs, work }, untrack(() => this.members));
    this.now = Date.now();
  }

  async #readRuns(ids: string[]): Promise<Map<string, Run[]>> {
    const out = new Map<string, Run[]>();
    await Promise.all(
      ids.slice(0, MAX_AGENTS).map(async (id) => {
        const r = (await this.#env.core(`v1/traces?agentId=${encodeURIComponent(id)}&limit=${RUNS_PER_AGENT}`)) as {
          traces?: Array<Record<string, unknown>>;
        } | null;
        if (!r?.traces) return;
        // Only what the office shows: never the run's input or output.
        out.set(
          id,
          r.traces.map((t) => ({
            id: String(t.id),
            status: String(t.status),
            createdAt: String(t.createdAt),
            totalDurationMs: typeof t.totalDurationMs === "number" ? t.totalDurationMs : null,
          }))
        );
      })
    );
    return out;
  }

  /**
   * Whether kon-agile may be asked, settled once a page: the panel's registry lists the kons
   * installed, and a kon that is not there is never called (a 404 on every re-read would fill the
   * console). Listed but refused (switched off, or not for this viewer): asked once, then not again.
   */
  #agile: Promise<boolean> | null = null;

  #agileThere(): Promise<boolean> {
    this.#agile ??= (this.#env.core("admin/registry") as Promise<{ kons?: Array<{ id?: string }> } | null>)
      .then((r) => !!r?.kons?.some((k) => k.id === "kon-agile"))
      .catch(() => false);
    return this.#agile;
  }

  async #readWork(): Promise<Map<string, { queued: number; running: number }>> {
    const out = new Map<string, { queued: number; running: number }>();
    if (!(await this.#agileThere())) {
      this.agileOn = false;
      return out;
    }
    const projects = (await this.#env.core("agile/projects?limit=100")) as { docs?: Array<{ id: string }> } | null;
    this.agileOn = !!projects?.docs;
    if (!projects?.docs) {
      this.#agile = Promise.resolve(false);
      return out;
    }
    await Promise.all(
      projects.docs.slice(0, MAX_PROJECTS).map(async (p) => {
        const work = (await this.#env.core(`agile/${encodeURIComponent(p.id)}/work?limit=1`)) as {
          agents?: Array<{ agentId: string; queued: number; running: number }>;
        } | null;
        for (const a of work?.agents ?? []) {
          const sum = out.get(a.agentId) ?? { queued: 0, running: 0 };
          out.set(a.agentId, { queued: sum.queued + (a.queued || 0), running: sum.running + (a.running || 0) });
        }
      })
    );
    return out;
  }
}
