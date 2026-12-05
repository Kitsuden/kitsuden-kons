/**
 * The state of something a section loads: loading, ready or failed, with the message and a
 * retry. The section keeps its own data; this only says which of the three it is, so every
 * list draws a skeleton while it loads and an error with Retry when the API fails, never
 * "nothing here".
 *
 *   const data = createLoad(async () => { rows = (await api.get("things")).data; });
 *   $effect(() => { untrack(data.load); });
 *
 * A reload after an action (`await data.load()`) keeps the rows on screen: only the first load,
 * and a retry after a failure, show the loading state. `refreshing` says a reload is running
 * behind the rows, and `updatedAt` when the last good load ended: the View's status strip
 * reads both ("Syncing…", "Synced 12 s ago").
 */
import { getContext, onDestroy } from "svelte";

/** The View's list of the loads its sections create, so its status strip and R see them all. */
export const LOADS = Symbol.for("kon-view-loads");
export interface LoadRegistry {
  add(load: Load): () => void;
}

export type LoadStatus = "loading" | "ready" | "error";

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createLoad(run: () => Promise<void>) {
  let status = $state<LoadStatus>("loading");
  let error = $state("");
  let retrying = $state(false);
  let refreshing = $state(false);
  let updatedAt = $state<number | null>(null);
  let started = $state(false);
  let turn = 0;

  async function load() {
    const mine = ++turn;
    started = true;
    if (status === "error") retrying = true;
    if (status === "ready") refreshing = true;
    try {
      await run();
      if (mine !== turn) return;
      status = "ready";
      error = "";
      updatedAt = Date.now();
    } catch (e) {
      if (mine !== turn) return;
      status = "error";
      error = message(e);
    } finally {
      if (mine === turn) {
        retrying = false;
        refreshing = false;
      }
    }
  }

  const handle = {
    load,
    get status() {
      return status;
    },
    get loading() {
      return status === "loading";
    },
    get ready() {
      return status === "ready";
    },
    /** The message of a failed load, or null: what DataTable's `error` takes. */
    get error() {
      return status === "error" ? error : null;
    },
    get retrying() {
      return retrying;
    },
    /** A reload is running while the last rows stay on screen. */
    get refreshing() {
      return refreshing;
    },
    /** load() has been called at least once: a load nobody started is not "loading". */
    get started() {
      return started;
    },
    /** When the last successful load ended (ms since the epoch), or null before the first. */
    get updatedAt() {
      return updatedAt;
    },
  };

  // Created while a component inside a View starts: the View hears about it. Anywhere else
  // (the view's root component, which renders the View, or a plain module) there is no context.
  try {
    const registry = getContext<LoadRegistry | undefined>(LOADS);
    if (registry) {
      const remove = registry.add(handle);
      onDestroy(remove);
    }
  } catch {
    // Not inside a component's start: nothing to register with.
  }

  return handle;
}

export type Load = ReturnType<typeof createLoad>;
