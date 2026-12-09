/**
 * kon-office: the room's rules (admin-src/room.ts) and its pixel art (admin-src/sprites.ts).
 *
 *   · a seat is always the same desk: pods of four, three to a row, the lounge under the last row;
 *   · the activity list mixes live events and the runs read, newest first, one line per run;
 *   · every drawing is a rectangle whose keys all have a colour, and each state has its own glyph.
 */

import { describe, expect, it } from "vitest";

import { emptyMember, LOOKS, type ActivityEvent, type DeskState, type Member } from "../../kons/kon-office/admin-src/floor";
import {
  activity,
  isNight,
  roomLayout,
  CELL_H,
  CELL_W,
  FLOOR_TOP,
  LOUNGE_H,
  POD_H,
  POD_GAP_Y,
  SCENE_W,
} from "../../kons/kon-office/admin-src/room";
import {
  CHAIR,
  COOLER,
  COUNTER,
  DESK,
  LOCKERS,
  PLANT,
  SOFA,
  character,
  hands,
  layer,
  monitor,
  raisedArm,
  type Sprite,
} from "../../kons/kon-office/admin-src/sprites";

const STATES: DeskState[] = ["idle", "working", "waiting", "failed", "blocked", "done", "offline"];

describe("roomLayout", () => {
  it("has one pod of four desks at least, inside the scene's width", () => {
    const room = roomLayout(-1);
    expect(room.pods).toHaveLength(1);
    expect(room.seats.size).toBe(4);
    expect(room.width).toBe(SCENE_W);
    expect(room.loungeY).toBe(FLOOR_TOP + POD_H + POD_GAP_Y);
    expect(room.height).toBe(room.loungeY + LOUNGE_H);
  });

  it("puts seat n in pod n / 4, three pods to a row, and never moves a seat when more come", () => {
    const small = roomLayout(5);
    const big = roomLayout(13);
    expect(small.pods).toHaveLength(2);
    expect(big.pods).toHaveLength(4);
    expect(big.pods[3].y).toBeGreaterThan(big.pods[2].y);
    expect(big.pods[3].x).toBe(big.pods[0].x);
    for (const [seat, at] of small.seats) expect(big.seats.get(seat)).toEqual(at);
    // The four desks of a pod do not overlap, and every desk stays in the scene.
    const pod0 = [0, 1, 2, 3].map((s) => big.seats.get(s)!);
    expect(pod0[1].x - pod0[0].x).toBeGreaterThanOrEqual(CELL_W);
    expect(pod0[2].y - pod0[0].y).toBeGreaterThanOrEqual(CELL_H);
    for (const at of big.seats.values()) {
      expect(at.x).toBeGreaterThanOrEqual(0);
      expect(at.x + CELL_W).toBeLessThanOrEqual(SCENE_W);
      expect(at.y + CELL_H).toBeLessThanOrEqual(big.loungeY);
    }
  });

  it("makes room for the highest stored seat", () => {
    expect(roomLayout(99).seats.has(99)).toBe(true);
  });
});

describe("activity", () => {
  const atlas: Member = {
    ...emptyMember("a1", "Atlas"),
    runs: [
      { id: "r3", status: "running", createdAt: "2026-12-04T10:05:00Z" },
      { id: "r2", status: "success", createdAt: "2026-12-04T10:00:00Z", totalDurationMs: 2100 },
      { id: "r1", status: "error", createdAt: "2026-12-04T09:00:00Z" },
    ],
  };
  const members = new Map([["a1", atlas]]);
  const seen = (event: ActivityEvent) => ({ event, seen: Date.parse(event.at) });

  it("lists the runs read, newest first, with the kind of each", () => {
    const lines = activity(members, []);
    expect(lines.map((l) => [l.key, l.kind, l.live])).toEqual([
      ["run:r3", "run.started", false],
      ["run:r2", "run.finished", false],
      ["run:r1", "run.failed", false],
    ]);
    expect(lines[1].durationMs).toBe(2100);
    expect(lines[0].name).toBe("Atlas");
  });

  it("puts live events in their own time and drops the read of a run the channel told", () => {
    const lines = activity(members, [
      seen({ v: 1, type: "run.finished", at: "2026-12-04T10:06:00Z", agentId: "a1", runId: "r3", durationMs: 60_000 }),
      seen({ v: 1, type: "proposal.created", at: "2026-12-04T10:07:00Z", agentId: "a1", proposalId: "p1", kon: "crm", operationId: "create-deal" }),
      seen({ v: 1, type: "run.failed", at: "2026-12-04T09:30:00Z", agentId: "a1", runId: "rX", status: "cancelled", durationMs: null }),
      seen({ v: 1, type: "write.blocked", at: "2026-12-04T10:08:00Z", agentId: "zz-unknown", op: "delete", count: 3, kon: null }),
    ]);
    expect(lines.map((l) => l.key)).toEqual([
      "write.blocked:zz-unknown:2026-12-04T10:08:00Z",
      "proposal.created:p1",
      "run.finished:r3",
      "run:r2",
      "run.failed:rX",
      "run:r1",
    ]);
    expect(lines[0].name).toBe("zz-unknown");
    expect(lines[1].kon).toBe("crm");
    expect(lines.find((l) => l.key === "run.failed:rX")!.kind).toBe("run.cancelled");
    expect(lines.every((l) => !("input" in l) && !("output" in l))).toBe(true);
  });

  it("keeps a decided proposal's status and stops at the limit", () => {
    const events = Array.from({ length: 12 }, (_, i) =>
      seen({ v: 1, type: "proposal.decided", at: `2026-12-04T11:${String(i).padStart(2, "0")}:00Z`, agentId: "a1", proposalId: `p${i}`, status: "approved" })
    );
    const lines = activity(members, events, 8);
    expect(lines).toHaveLength(8);
    expect(lines[0].key).toBe("proposal.decided:p11");
    expect(lines[0].status).toBe("approved");
  });
});

describe("isNight", () => {
  it("is night from 19:00 to 6:59", () => {
    expect(isNight(new Date(2026, 11, 4, 19, 0))).toBe(true);
    expect(isNight(new Date(2026, 11, 4, 6, 59))).toBe(true);
    expect(isNight(new Date(2026, 11, 4, 7, 0))).toBe(false);
    expect(isNight(new Date(2026, 11, 4, 12, 0))).toBe(false);
  });
});

describe("sprites", () => {
  /** Every frame is a rectangle of the same size, and every key it uses has a colour. */
  function expectDrawable(s: Sprite) {
    expect(s.frames.length).toBeGreaterThan(0);
    const width = s.frames[0][0].length;
    const height = s.frames[0].length;
    for (const f of s.frames) {
      expect(f).toHaveLength(height);
      for (const row of f) {
        expect(row).toHaveLength(width);
        for (const ch of row) if (ch !== ".") expect(s.palette[ch], `key "${ch}"`).toBeDefined();
      }
    }
  }

  it("draws every look in every tone as a 12 × 14 figure", () => {
    for (const look of LOOKS) {
      for (const tone of [1, 4, 8] as const) {
        const s = character(look, tone, `agent-${look}`);
        expectDrawable(s);
        expect(s.frames[0]).toHaveLength(14);
        expect(s.frames[0][0]).toHaveLength(12);
      }
    }
    expect(new Set(LOOKS.map((l) => character(l, 1, "same").frames[0].join("|"))).size).toBe(LOOKS.length);
    expect(character("cap", 3, "x").palette.t).toContain("--ta-series-3");
  });

  it("gives each state its own monitor, with a glyph of its own shape", () => {
    for (const state of STATES) expectDrawable(monitor(state));
    expect(monitor("working").frames).toHaveLength(2);
    const glyphs = (["waiting", "failed", "blocked", "done"] as const).map((s) => monitor(s).frames[0].join("|"));
    expect(new Set(glyphs).size).toBe(4);
    // The same shape is never told apart by colour alone: failed and blocked share colours, not glyphs.
    expect(monitor("failed").palette).toEqual(monitor("blocked").palette);
  });

  it("types only while working, and raises an arm while waiting", () => {
    expect(hands("working", "a").frames).toHaveLength(2);
    expect(hands("idle", "a").frames).toHaveLength(1);
    for (const s of STATES) expectDrawable(hands(s, "a"));
    expectDrawable(raisedArm(2, "a"));
  });

  it("draws the furniture", () => {
    for (const s of [DESK, CHAIR, PLANT, SOFA, COOLER, COUNTER, LOCKERS]) expectDrawable(s);
  });

  it("layers drawings, a key over a see-through pixel", () => {
    expect(layer(["ab", ".."], [".c", "d."])).toEqual(["ac", "d."]);
  });
});
