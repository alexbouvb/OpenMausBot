// When a routine's script result is kept, read against what the routine was when the script started (RoutineManager's
// runChecks). A script has side effects, so its result is never thrown away for bookkeeping alone (the schedule moving
// on, its last occurrence switching it off) and the script never runs twice for one tick; only a change to what it ran
// (its code, its instructions, its bot) or the person switching it off while it ran drops the result.
import { runsOnce } from "../shared/limit-reset.ts";
import type { RoutineCheckResult } from "./routine-check-types.ts";
import type { Routine, RoutineRun } from "./routines.ts";

const ACTIVE_RUN = new Set(["queued", "running", "waiting"]);
const RESTARTED_SCRIPT_ARGS = "The server restarted before this manual scripted run finished; run it again if needed.";

/** A routine run refused because one it would overlap is still held: the route answers it with 409. */
export class ScriptRunConflictError extends Error {}

/** Ends a run's one-off inputs: the args it was given and the marker that held single-flight for them. */
export function clearScriptArgs(run: RoutineRun): void {
  delete run.scriptArgs;
  delete run.parameterized;
}

/** Single-flight admission guard for parameterized manual scripted runs: rejects overlaps in both directions so
 * `checkHold` never discards a parameterized run's `send`/state and a cancelled-but-still-executing worker never races. */
export function scriptRunConflict(
  routineId: string,
  hasArgs: boolean,
  checking: ReadonlySet<string>,
  parameterizedChecking: ReadonlySet<string>,
  runs: readonly RoutineRun[],
): string | null {
  if (hasArgs) {
    if (checking.has(routineId) || runs.some((run) => run.routineId === routineId && ACTIVE_RUN.has(run.status))) {
      return "This scripted routine already has an active run; wait for it to finish before starting a parameterized run.";
    }
    return null;
  }
  if (parameterizedChecking.has(routineId) || runs.some((run) => run.routineId === routineId && (run.scriptArgs !== undefined || run.parameterized === true) && ACTIVE_RUN.has(run.status))) {
    return "This scripted routine already has an active parameterized run; wait for it to finish first.";
  }
  return null;
}

/** A queued parameterized run owns this tick's execution: the scheduled check stands aside so the script runs once, with the requested args. */
export function parameterizedQueued(runs: readonly RoutineRun[], routineId: string): boolean {
  return runs.some((run) => run.routineId === routineId && run.status === "queued" && run.scriptArgs !== undefined);
}

/** Fails queued parameterized scripted runs on restart instead of replaying potential side effects or falling back to saved args. */
export function settleInterruptedScriptArgs(runs: RoutineRun[], now: number): RoutineRun[] {
  const settled: RoutineRun[] = [];
  for (const run of runs) {
    if (run.scriptArgs === undefined) continue;
    if (run.status === "queued") {
      Object.assign(run, { status: "failed", error: RESTARTED_SCRIPT_ARGS, attention: undefined, finishedAt: now } satisfies Partial<RoutineRun>);
      clearScriptArgs(run);
      settled.push(run);
    } else if (!ACTIVE_RUN.has(run.status)) {
      clearScriptArgs(run);
    }
  }
  return settled;
}

/** What a script run was started for. */
export interface ScriptRan { sha256: string; prompt: string; botId: string; enabled: boolean }

export const scriptRanFor = (routine: Pick<Routine, "script" | "prompt" | "botId" | "enabled">): ScriptRan | undefined =>
  routine.script ? { sha256: routine.script.sha256, prompt: routine.prompt, botId: routine.botId, enabled: routine.enabled } : undefined;

/** The routine still runs what the script ran: a Run now's result stands while its run is queued, a scheduled one
 * unless the routine was switched off while the script ran (one already off for its last occurrence still counts). */
export function scriptResultKept(ran: ScriptRan, current: Pick<Routine, "script" | "prompt" | "botId" | "enabled"> | undefined, manual: boolean): boolean {
  if (!current?.script || current.script.sha256 !== ran.sha256 || current.prompt !== ran.prompt || current.botId !== ran.botId) return false;
  return manual || current.enabled || !ran.enabled;
}

/** The routine has no tick after this one: it runs once, or this was an interval's last occurrence (which switched it off). */
export const lastTick = (routine: Pick<Routine, "schedule" | "enabled" | "nextRunAt">): boolean =>
  runsOnce(routine.schedule) || (!routine.enabled && routine.nextRunAt === null);

/** The run row a scheduled script leaves where nothing else would show it, or null: a one-time script that failed or
 * was held has no next tick (a failed run); a repeating one leaves one row when a failure streak starts (missed, so it is
 * in the run history and To review without holding back its later sends), and none for the failures after it. */
export function scriptLostRun(routine: Pick<Routine, "script" | "schedule">, result: RoutineCheckResult, scheduled: boolean): { line: string; status: "failed" | "missed" } | null {
  if (!scheduled || !routine.script || result.run) return null;
  if (!runsOnce(routine.schedule)) return result.trouble && result.script?.failures === 1 ? { line: result.trouble, status: "missed" } : null;
  if (result.trouble) return { line: result.trouble, status: "failed" };
  return result.script?.outcome === "held" && result.quiet ? { line: result.quiet.output, status: "failed" } : null;
}
