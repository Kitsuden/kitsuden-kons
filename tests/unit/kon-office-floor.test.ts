/**
 * kon-office: the floor's rules (admin-src/floor.ts), without a browser.
 *
 *   · what a desk says follows a fixed order: off, waiting, working, blocked, failed, done, idle;
 *   · a live event changes a desk at once, and the next read keeps or clears the mark correctly;
 *   · an event of another shape is ignored;
 *   · stored seats are kept and the rest fill the free ones in name order;
 *   · an editor (no agent list) still sees the agents with proposals, desks or work.
 */

import { describe, expect, it } from "vitest";

import {
  applyEvent,
  asEvent,
  buildMembers,
  emptyMember,
  seatPlan,
  stateOf,
  toneOf,
  defaultLook,
  LOOKS,
  BLOCKED_FOR,
  DONE_FOR,
  type ActivityEvent,
  type Member,
} from "../../kons/kon-office/admin-src/floor";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const run = (id: string, status: string, msAgo: number) => ({ id, status, createdAt: ago(msAgo), totalDurationMs: 100 });
const ev = (e: Partial<ActivityEvent> & { type: ActivityEvent["type"] }): ActivityEvent =>
  ({ v: 1, at: ago(0), agentId: "a1", ...e }) as ActivityEvent;
const member = (patch: Partial<Member> = {}): Member => ({ ...emptyMember("a1", "Scout"), ...patch });

describe("kon-office floor: what a desk says", () => {
  it("follows the order: off, waiting, working, blocked, failed, done, idle", () => {
    expect(stateOf(member({ active: false, pending: new Set(["p"]) }), NOW)).toBe("offline");
    expect(stateOf(member({ pending: new Set(["p"]), liveRun: "r" }), NOW)).toBe("waiting");
    expect(stateOf(member({ liveRun: "r", blockedAt: ago(0) }), NOW)).toBe("working");
    expect(stateOf(member({ runs: [run("r", "running", 1000)] }), NOW)).toBe("working");
    expect(stateOf(member({ running: 1 }), NOW)).toBe("working");
    expect(stateOf(member({ blockedAt: ago(1000), runs: [run("r", "error", 5000)] }), NOW)).toBe("blocked");
    expect(stateOf(member({ runs: [run("r", "error", 5000)] }), NOW)).toBe("failed");
    expect(stateOf(member({ runs: [run("r", "cancelled", 5000)] }), NOW)).toBe("failed");
    expect(stateOf(member({ runs: [run("r", "success", 5000)] }), NOW)).toBe("done");
    expect(stateOf(member(), NOW)).toBe("idle");
  });

  it("a blocked write and a finished run fade after a while; a failure stays", () => {
    expect(stateOf(member({ blockedAt: ago(BLOCKED_FOR + 1) }), NOW)).toBe("idle");
    expect(stateOf(member({ runs: [run("r", "success", DONE_FOR + 1)] }), NOW)).toBe("idle");
    expect(stateOf(member({ runs: [run("r", "error", 24 * 3600_000)] }), NOW)).toBe("failed");
  });

  it("the newer of the live word and the read run wins", () => {
    const m = member({ runs: [run("r1", "error", 60_000)], liveLast: { status: "success", at: ago(1000) } });
    expect(stateOf(m, NOW)).toBe("done");
    const older = member({ runs: [run("r1", "error", 1000)], liveLast: { status: "success", at: ago(60_000) } });
    expect(stateOf(older, NOW)).toBe("failed");
  });
});

describe("kon-office floor: live events", () => {
  it("a run starts, then finishes; a proposal comes and is decided; a write is blocked", () => {
    const members = new Map([["a1", member()]]);
    applyEvent(members, ev({ type: "run.started", runId: "r1" } as never));
    expect(stateOf(members.get("a1")!, NOW)).toBe("working");
    applyEvent(members, ev({ type: "run.finished", runId: "r1", durationMs: 5 } as never));
    expect(stateOf(members.get("a1")!, NOW)).toBe("done");
    applyEvent(members, ev({ type: "proposal.created", proposalId: "p1", kon: null, operationId: null } as never));
    expect(stateOf(members.get("a1")!, NOW)).toBe("waiting");
    applyEvent(members, ev({ type: "proposal.decided", proposalId: "p1", status: "executed" } as never));
    expect(members.get("a1")!.pending.size).toBe(0);
    applyEvent(members, ev({ type: "write.blocked", op: "update", count: 1, kon: null } as never));
    expect(stateOf(members.get("a1")!, NOW)).toBe("blocked");
  });

  it("an event about an agent not on the floor puts it there", () => {
    const members = new Map<string, Member>();
    applyEvent(members, ev({ type: "run.failed", agentId: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", runId: "r", status: "error", durationMs: null } as never));
    const m = members.get("6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f")!;
    expect(m.name).toBe("6f1c2d3e");
    expect(stateOf(m, NOW)).toBe("failed");
  });

  it.each([
    ["no version", { type: "run.started", agentId: "a", at: "x", runId: "r" }],
    ["another version", { v: 2, type: "run.started", agentId: "a", at: "x", runId: "r" }],
    ["an unknown type", { v: 1, type: "run.deleted", agentId: "a", at: "x", runId: "r" }],
    ["a run without its id", { v: 1, type: "run.started", agentId: "a", at: "x" }],
    ["a proposal without its id", { v: 1, type: "proposal.created", agentId: "a", at: "x" }],
    ["not an object", "run.started"],
  ])("%s is ignored", (_label, data) => {
    expect(asEvent(data)).toBeNull();
  });
});

describe("kon-office floor: reads", () => {
  it("a read keeps a live run until the read itself shows it ended", () => {
    const before = new Map([["a1", member({ liveRun: "r2" })]]);
    const still = buildMembers(
      { agents: [{ id: "a1", name: "Scout" }], desks: [], pending: [], runs: new Map([["a1", [run("r1", "success", 9000)]]]), work: new Map() },
      before
    );
    expect(still.get("a1")!.liveRun).toBe("r2");
    const ended = buildMembers(
      { agents: [{ id: "a1", name: "Scout" }], desks: [], pending: [], runs: new Map([["a1", [run("r2", "success", 0)]]]), work: new Map() },
      before
    );
    expect(ended.get("a1")!.liveRun).toBeNull();
  });

  it("an editor (no agent list) sees whoever has a proposal, a desk or work, by name when known", () => {
    const out = buildMembers(
      {
        agents: null,
        desks: [{ agentId: "a2", seat: 3, look: "cap" }],
        pending: [{ id: "p1", agentId: "a1", agentName: "Scout" }],
        runs: new Map(),
        work: new Map([["a3", { queued: 2, running: 0 }]]),
      },
      new Map()
    );
    expect([...out.keys()].sort()).toEqual(["a1", "a2", "a3"]);
    expect(out.get("a1")!.name).toBe("Scout");
    expect(out.get("a3")!.queued).toBe(2);
  });

  it("with the agent list, an agent that is gone leaves the floor; a switched-off one stays, off", () => {
    const out = buildMembers(
      {
        agents: [{ id: "a1", name: "Scout", isActive: false }],
        desks: [{ agentId: "gone", seat: 0, look: null }],
        pending: [],
        runs: new Map(),
        work: new Map(),
      },
      new Map()
    );
    expect([...out.keys()]).toEqual(["a1"]);
    expect(stateOf(out.get("a1")!, NOW)).toBe("offline");
  });
});

describe("kon-office floor: seats and looks", () => {
  it("keeps stored seats and fills the free ones in name order", () => {
    const ms = [emptyMember("z", "Zed"), emptyMember("b", "Bea"), emptyMember("a", "Ana")];
    const plan = seatPlan(ms, [{ agentId: "z", seat: 0, look: "cap" }]);
    expect(plan.map((p) => [p.seat, p.member.name, p.look])).toEqual([
      [0, "Zed", "cap"],
      [1, "Ana", null],
      [2, "Bea", null],
    ]);
  });

  it("a look and a colour come from the id when none was chosen, always the same", () => {
    expect(LOOKS).toContain(defaultLook("a1"));
    expect(defaultLook("a1")).toBe(defaultLook("a1"));
    for (const id of ["a", "b", "agent-xyz", "6f1c2d3e"]) {
      const t = toneOf(id);
      expect(t >= 1 && t <= 8).toBe(true);
    }
  });
});
