/**
 * The room: where each desk stands in the pixel-art scene, and what the activity list says.
 *
 * Pure functions, no Svelte and no fetch, so the rules can be tested on their own
 * (tests/unit/kon-office-room.test.ts). The scene is measured in its own pixels (SCENE_W wide);
 * tallao's Stage scales it to the panel.
 *
 *   · Desks stand in pods of four, three pods to a row, under a wall with a window, the board and
 *     the live screen, and above a lounge. Seat n is always the same desk: pod n / 4, place n % 4.
 *   · The activity list mixes what the live channel said since the page opened with the newest
 *     runs it read (admins), newest first, one line per run or proposal.
 */
import { shortName, type ActivityEvent, type Member } from "./floor";

export const SCENE_W = 320;
export const WALL_H = 48;
export const FLOOR_TOP = WALL_H + 10;
export const LOUNGE_H = 44;
export const MARGIN_X = 12;
export const POD_COLS = 3;
export const POD_W = 88;
export const POD_H = 82;
export const POD_GAP_X = 16;
export const POD_GAP_Y = 12;
export const POD_PAD = 5;
export const CELL_W = 36;
export const CELL_H = 30;
export const CELL_GAP_X = 6;
/** Room above a desk for its bubble, clear of the name under the desk in front. */
export const CELL_GAP_Y = 12;
export const SEATS_PER_POD = 4;

export interface Point {
  x: number;
  y: number;
}

export interface RoomLayout {
  width: number;
  height: number;
  pods: Array<Point & { index: number }>;
  /** Seat number → the top-left corner of its cell. */
  seats: Map<number, Point>;
  loungeY: number;
}

/** The room for seats 0..highestSeat (at least one pod). */
export function roomLayout(highestSeat: number): RoomLayout {
  const seatCount = Math.max(SEATS_PER_POD, Math.floor(highestSeat) + 1);
  const podCount = Math.ceil(seatCount / SEATS_PER_POD);
  const rows = Math.ceil(podCount / POD_COLS);
  const pods: RoomLayout["pods"] = [];
  for (let i = 0; i < podCount; i++) {
    pods.push({
      index: i,
      x: MARGIN_X + (i % POD_COLS) * (POD_W + POD_GAP_X),
      y: FLOOR_TOP + Math.floor(i / POD_COLS) * (POD_H + POD_GAP_Y),
    });
  }
  const seats = new Map<number, Point>();
  for (let s = 0; s < podCount * SEATS_PER_POD; s++) {
    const pod = pods[Math.floor(s / SEATS_PER_POD)];
    const k = s % SEATS_PER_POD;
    seats.set(s, {
      x: pod.x + POD_PAD + (k % 2) * (CELL_W + CELL_GAP_X),
      y: pod.y + POD_PAD + Math.floor(k / 2) * (CELL_H + CELL_GAP_Y),
    });
  }
  const loungeY = FLOOR_TOP + rows * (POD_H + POD_GAP_Y);
  return { width: SCENE_W, height: loungeY + LOUNGE_H, pods, seats, loungeY };
}

export type ActivityKind =
  | "run.started"
  | "run.finished"
  | "run.failed"
  | "run.cancelled"
  | "proposal.created"
  | "proposal.decided"
  | "write.blocked";

/** One line of the activity list: ids, a kind and a time; never what a run read or wrote. */
export interface ActivityItem {
  key: string;
  at: number;
  agentId: string;
  name: string;
  kind: ActivityKind;
  durationMs?: number | null;
  /** The kon a proposal or a blocked write was for. */
  kon?: string | null;
  /** How a proposal was decided. */
  status?: string;
  /** From the live channel (true) or from a read (false). */
  live: boolean;
}

function kindOfEvent(e: ActivityEvent): ActivityKind {
  if (e.type === "run.failed") return e.status === "cancelled" ? "run.cancelled" : "run.failed";
  return e.type;
}

function kindOfRun(status: string): ActivityKind | null {
  if (status === "running" || status === "pending") return "run.started";
  if (status === "success") return "run.finished";
  if (status === "error") return "run.failed";
  if (status === "cancelled") return "run.cancelled";
  return null;
}

/** The newest lines: live events first in their own time, the runs read fill in the rest. */
export function activity(
  members: Map<string, Member>,
  events: Array<{ event: ActivityEvent; seen: number }>,
  limit = 8
): ActivityItem[] {
  const nameOf = (id: string) => members.get(id)?.name ?? shortName(id);
  const items: ActivityItem[] = [];
  const liveRuns = new Set<string>();

  for (const { event: e, seen } of events) {
    const parsed = Date.parse(e.at);
    const at = Number.isFinite(parsed) ? parsed : seen;
    const item: ActivityItem = { key: "", at, agentId: e.agentId, name: nameOf(e.agentId), kind: kindOfEvent(e), live: true };
    if (e.type === "run.started" || e.type === "run.finished" || e.type === "run.failed") {
      liveRuns.add(e.runId);
      item.key = `${e.type}:${e.runId}`;
      if (e.type !== "run.started") item.durationMs = e.durationMs;
    } else if (e.type === "proposal.created") {
      item.key = `${e.type}:${e.proposalId}`;
      item.kon = e.kon;
    } else if (e.type === "proposal.decided") {
      item.key = `${e.type}:${e.proposalId}`;
      item.status = e.status;
    } else {
      item.key = `${e.type}:${e.agentId}:${e.at}`;
      item.kon = e.kon;
    }
    items.push(item);
  }

  for (const m of members.values()) {
    for (const r of m.runs) {
      if (liveRuns.has(r.id)) continue;
      const kind = kindOfRun(r.status);
      const at = Date.parse(r.createdAt);
      if (!kind || !Number.isFinite(at)) continue;
      items.push({ key: `run:${r.id}`, at, agentId: m.agentId, name: m.name, kind, durationMs: r.totalDurationMs ?? null, live: false });
    }
  }

  const seen = new Set<string>();
  return items
    .sort((a, b) => b.at - a.at)
    .filter((i) => (seen.has(i.key) ? false : (seen.add(i.key), true)))
    .slice(0, limit);
}

/** Night outside the window from 19:00 to 6:59, by the viewer's clock. */
export function isNight(date: Date): boolean {
  const h = date.getHours();
  return h >= 19 || h < 7;
}
