import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface PausedRecord {
  readonly stack: string;
  readonly since: string;
}

export interface State {
  /** Machines paused by an in-flight fork, so `recover` can resume them after a crash. */
  readonly paused: Record<string, PausedRecord>;
}

export function statePath(override?: string): string {
  return override ?? process.env.STACKFORK_STATE ?? join(homedir(), ".stackfork", "state.json");
}

export function loadState(path: string): State {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<State>;
    return { paused: raw.paused ?? {} };
  } catch {
    return { paused: {} };
  }
}

export function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...state, paused: state.paused }, null, 2)}\n`);
  renameSync(temp, path);
}

/** Record a machine as paused before the next step, so a kill leaves a recoverable journal. */
export function markPaused(path: string, stack: string, machineId: string): void {
  const state = loadState(path);
  const paused = { ...state.paused, [machineId]: { stack, since: new Date().toISOString() } };
  saveState(path, { paused });
}

/** Remove a machine from the journal once it is running again. */
export function markResumed(path: string, machineId: string): void {
  const state = loadState(path);
  if (!(machineId in state.paused)) return;
  const paused = { ...state.paused };
  delete paused[machineId];
  saveState(path, { paused });
}
