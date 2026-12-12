import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { readBody } from "./harness/http.ts";
import { createRoutineScripts } from "./host/routine-scripts.ts";
import { cleanScript } from "./routine-input.ts";
import { CHECK_BOOT_HOLD_MS } from "./routine-check-pacing.ts";
import { ScriptRunConflictError } from "./routine-script-runs.ts";
import { SCRIPT_ARGS_BYTES, type ScriptTools } from "./routine-script.ts";
import { createRoutineRoutes } from "./routes/routines.ts";
import { RoutineManager } from "./routines.ts";

const tempDirs: string[] = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-run-args-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const noTools = (): ScriptTools => ({
  app: async () => { throw new Error("unexpected app"); },
  shell: async () => { throw new Error("unexpected shell"); },
  browser: async () => { throw new Error("unexpected browser"); },
  fetch: async () => { throw new Error("unexpected fetch"); },
});

const DAILY = { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3, 4, 5] };

function setup(opts: { file?: string; now?: () => number; paused?: () => string | null; tools?: () => ScriptTools; onTurn?: (threadId: string, prompt: string) => void } = {}) {
  const dir = opts.file ? undefined : makeDir();
  const file = opts.file ?? join(dir!, "routines.json");
  const turns: Array<{ threadId: string; prompt: string }> = [];
  let seq = 0;
  const scripts = createRoutineScripts({ tools: opts.tools ?? noTools });
  const manager = new RoutineManager({
    file,
    ...(opts.now ? { now: opts.now } : {}),
    checks: { check: scripts.check, release: () => {}, settled: () => {} },
    botState: () => "ready",
    pausedText: opts.paused ? () => opts.paused!() : undefined,
    createTask: () => ({ threadId: `thread-${++seq}` }),
    startTurn: async (_botId, threadId, prompt) => {
      turns.push({ threadId, prompt });
      opts.onTurn?.(threadId, prompt);
    },
  });
  return { manager, file, turns };
}

async function waitRunDone(manager: RoutineManager, runId: string) {
  for (let i = 0; i < 400; i++) {
    const run = manager.listRuns().find((candidate) => candidate.id === runId);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run ${runId} did not settle`);
}

function makeRouteHandler(manager: RoutineManager) {
  return createRoutineRoutes({
    routines: () => manager,
    visibleFor: () => ({} as never),
    hiddenRoutineTarget: () => null,
    teamRoutines: { bodyRefusal: () => null, justMe: (_a, b) => b },
    standIns: () => new Map(),
    ownHomeOwner: () => true,
    routineLending: () => false,
    routineModelChecks: { check: () => ({ ok: false, status: 400, error: "unused" }), bot: () => null, engineSwitchNeedsAsk: () => false },
    withRoutineWriter: (_w, work) => work(),
    actorKey: () => "owner",
    cloudHome: false,
    cloudTeam: false,
    cloudOwnerKey: null,
    cloudOutsideKey: "outside",
    cloudNobodyKey: "nobody",
    cloudOwnerSession: () => true,
    cloudOwnerPerson: () => true,
    ownerOrAdmin: () => true,
    cloudRoutineAuthors: null,
    phonesRoutineAuthors: null,
    phonesRoutineEdited: () => {},
    moveFrozen: () => false,
    recordOwnerStartedRun: () => {},
  });
}

describe("manual routine per-invocation script args", () => {
  it("passes per-run args without mutating saved args, wakes zero turns when quiet, and clears scriptArgs on settle", async () => {
    const { manager, file, turns } = setup();
    try {
      const routine = manager.create({
        name: "Echo args",
        prompt: "Echo args",
        botId: "bot-1",
        enabled: false,
        schedule: DAILY,
        script: cleanScript({
          code: "const seen = Array.isArray(state?.seen) ? [...state.seen] : []; seen.push(args?.label ?? 'none'); return { state: { seen } };",
          args: { label: "saved-default" },
        }),
      });

      const r1 = manager.runNow(routine.id, undefined, { label: "override-1" })!;
      const done1 = await waitRunDone(manager, r1.id);
      expect(done1.status).toBe("completed");
      expect(done1.scriptArgs).toBeUndefined();

      const r2 = manager.runNow(routine.id)!;
      expect((await waitRunDone(manager, r2.id)).status).toBe("completed");

      const saved = manager.routineHeld(routine.id)!;
      expect(saved.script?.args).toEqual({ label: "saved-default" });
      expect(saved.scriptRun?.state).toEqual({ seen: ["override-1", "saved-default"] });
      expect(turns).toHaveLength(0);

      const persisted = JSON.parse(readFileSync(file, "utf8")) as { runs: Array<{ id: string; scriptArgs?: unknown }> };
      expect(persisted.runs.find((c) => c.id === r1.id)?.scriptArgs).toBeUndefined();
    } finally {
      manager.stop();
    }
  });

  it("delivers send outcomes from per-run args and clears scriptArgs once promoted", async () => {
    let finishTurn!: () => void;
    const { manager, turns } = setup({
      onTurn: (threadId) => {
        finishTurn = () => {
          const base = { eventId: "done", provider: "fake", threadId, createdAt: new Date().toISOString() };
          manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true } as never);
        };
      },
    });
    try {
      const routine = manager.create({
        name: "Notify target",
        prompt: "Handle alert",
        botId: "bot-1",
        enabled: false,
        schedule: DAILY,
        script: cleanScript({
          code: "return { state: { last: args?.target }, send: { prompt: 'Check ' + args?.target } };",
          args: { target: "default-svc" },
        }),
      });

      const r1 = manager.runNow(routine.id, undefined, { target: "payments-api" })!;
      for (let i = 0; i < 400 && turns.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(turns).toHaveLength(1);
      expect(turns[0]!.prompt).toContain("Check payments-api");
      expect(manager.runById(r1.id)?.scriptArgs).toBeUndefined();
      // While the promoted AI turn is still running, both parameterized and bodyless runNow remain blocked (409).
      expect(() => manager.runNow(routine.id)).toThrow(/active parameterized run/);
      expect(() => manager.runNow(routine.id, undefined, { target: "other" })).toThrow(/active run/);
      finishTurn();
      expect((await waitRunDone(manager, r1.id)).status).toBe("completed");
      expect(manager.routineHeld(routine.id)?.script?.args).toEqual({ target: "default-svc" });
    } finally {
      manager.stop();
    }
  });

  it("enforces single-flight 409 in both directions of overlap and while a cancelled worker is still finishing", async () => {
    let fetched!: () => void;
    let release!: () => void;
    let started = new Promise<void>((resolve) => { fetched = resolve; });
    let gate = new Promise<void>((resolve) => { release = resolve; });
    const { manager, turns } = setup({
      tools: () => ({
        ...noTools(),
        fetch: async () => { fetched(); await gate; return { status: 200, headers: {}, body: "ok" }; },
      }),
      onTurn: (threadId) => {
        const base = { eventId: "done", provider: "fake", threadId, createdAt: new Date().toISOString() };
        queueMicrotask(() => manager.handleRuntimeEvent({ ...base, type: "turn.completed", ok: true } as never));
      },
    });
    try {
      const routine = manager.create({
        name: "Single flight",
        prompt: "Handle result",
        botId: "bot-1",
        enabled: false,
        schedule: DAILY,
        script: cleanScript({ code: "await fetch('https://example.com'); return { state: { tag: args?.tag ?? 'legacy' }, send: { prompt: 'Tag: ' + (args?.tag ?? 'legacy') } };" }),
      });

      // Direction 1: parameterized active -> second parameterized AND legacy bodyless both reject 409.
      const p1 = manager.runNow(routine.id, undefined, { tag: "first" })!;
      await started;
      expect(() => manager.runNow(routine.id, undefined, { tag: "second" })).toThrow(ScriptRunConflictError);
      expect(() => manager.runNow(routine.id)).toThrow(/active parameterized run/);

      // Cancel p1 while its worker is still running -> must STILL reject 409 until worker exits.
      await manager.cancelRun(p1.id);
      expect(() => manager.runNow(routine.id, undefined, { tag: "during-cancel" })).toThrow(/active run/);
      expect(() => manager.runNow(routine.id)).toThrow(/active parameterized run/);
      release();

      // Wait until worker clears checking, then verify a fresh parameterized run succeeds and delivers send.
      let p2: ReturnType<RoutineManager["runNow"]> = null;
      started = new Promise<void>((resolve) => { fetched = resolve; });
      gate = new Promise<void>((resolve) => { release = resolve; });
      for (let i = 0; i < 200; i++) {
        try { p2 = manager.runNow(routine.id, undefined, { tag: "after-cancel" }); break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      expect(p2).not.toBeNull();
      await started;
      release();
      expect((await waitRunDone(manager, p2!.id)).status).toBe("completed");
      expect(turns).toHaveLength(1);
      expect(turns[0]!.prompt).toContain("Tag: after-cancel");

      // Direction 2: legacy bodyless run active -> parameterized run rejected 409.
      started = new Promise<void>((resolve) => { fetched = resolve; });
      gate = new Promise<void>((resolve) => { release = resolve; });
      const legacy = manager.runNow(routine.id)!;
      await started;
      expect(() => manager.runNow(routine.id, undefined, { tag: "blocked-by-legacy" })).toThrow(/active run/);
      release();
      expect((await waitRunDone(manager, legacy.id)).status).toBe("completed");
    } finally {
      manager.stop();
    }
  });

  it("refuses a script that names its tool through args, tampered sha256 code, and paused bots", async () => {
    const dir = makeDir();
    const file = join(dir, "routines.json");
    const first = setup({ file });
    const routine = first.manager.create({
      name: "Strict script",
      prompt: "Strict",
      botId: "bot-1",
      enabled: false,
      schedule: DAILY,
      script: cleanScript({ code: "return { state: args };" }),
    });
    // Args cannot name a tool: approval lists the tools a script names, so one that picks a tool from args is refused.
    expect(() => cleanScript({ code: "await tools[String(args?.tool)]('id'); return {};" })).toThrow(/Call tools by name/);
    // First prove paused bot fails cleanly.
    const paused = setup({ paused: () => "Bot is paused" });
    try {
      const pr = paused.manager.create({
        name: "Paused",
        prompt: "Paused",
        botId: "bot-1",
        enabled: false,
        schedule: DAILY,
        script: cleanScript({ code: "return { state: args };" }),
      });
      const r = paused.manager.runNow(pr.id, undefined, { x: 1 })!;
      expect(await waitRunDone(paused.manager, r.id)).toMatchObject({ status: "failed", error: "Bot is paused" });
    } finally {
      paused.manager.stop();
    }

    // Tamper with persisted script.code without updating script.sha256, then reload.
    first.manager.stop();
    const raw = JSON.parse(readFileSync(file, "utf8")) as { routines: Array<{ id: string; script: { code: string } }> };
    raw.routines.find((c) => c.id === routine.id)!.script.code = "return { state: 'tampered' };";
    writeFileSync(file, JSON.stringify(raw));

    const tampered = setup({ file });
    try {
      const r = tampered.manager.runNow(routine.id, undefined, { ok: true })!;
      const done = await waitRunDone(tampered.manager, r.id);
      expect(done.status).toBe("failed");
      expect(done.error).toContain("no longer matches what was approved");
      expect(tampered.manager.routineHeld(routine.id)?.scriptRun?.state).toBeUndefined();
    } finally {
      tampered.manager.stop();
    }
  });

  it("fails interrupted queued parameterized runs on restart instead of replaying or falling back to saved args", async () => {
    const dir = makeDir();
    const file = join(dir, "routines.json");
    const first = setup({ file });
    const routine = first.manager.create({
      name: "No replay",
      prompt: "No replay",
      botId: "bot-1",
      enabled: false,
      schedule: DAILY,
      script: cleanScript({ code: "return { state: { from: args?.from } };", args: { from: "saved" } }),
    });
    first.manager.stop();

    // Inject a queued parameterized run on disk simulating a crash mid-execution.
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: unknown[] };
    raw.runs.push({
      id: "interrupted-1",
      routineId: routine.id,
      routineName: routine.name,
      prompt: routine.prompt,
      target: "bot",
      botId: "bot-1",
      runOn: "maus",
      scheduledFor: 1_000,
      status: "queued",
      manual: true,
      scriptArgs: { from: "override" },
      attachments: [],
      createdAt: 1_000,
    });
    // Unreadable args on a queued run fail it closed too, and must not leave admission blocked.
    raw.runs.push({
      id: "interrupted-2",
      routineId: routine.id,
      routineName: routine.name,
      prompt: routine.prompt,
      target: "bot",
      botId: "bot-1",
      runOn: "maus",
      scheduledFor: 1_000,
      status: "queued",
      manual: true,
      scriptArgs: { huge: "x".repeat(SCRIPT_ARGS_BYTES + 1) },
      parameterized: true,
      attachments: [],
      createdAt: 1_000,
    });
    writeFileSync(file, JSON.stringify(raw));

    const restarted = setup({ file });
    try {
      await restarted.manager.tick();
      const settled = restarted.manager.runById("interrupted-1");
      expect(settled).toMatchObject({ status: "failed" });
      expect(settled?.error).toContain("restarted");
      expect(settled?.scriptArgs).toBeUndefined();
      expect(restarted.manager.routineHeld(routine.id)?.scriptRun).toBeUndefined();
      const invalid = restarted.manager.runById("interrupted-2");
      expect(invalid).toMatchObject({ status: "failed" });
      expect(invalid?.error).toContain("Saved run args were invalid");
      expect(invalid?.scriptArgs).toBeUndefined();
      expect(invalid?.parameterized).toBeUndefined();
      // Neither failed row holds admission: a fresh parameterized run is admitted and reaches the script.
      const fresh = restarted.manager.runNow(routine.id, undefined, { from: "fresh" })!;
      expect((await waitRunDone(restarted.manager, fresh.id)).status).toBe("completed");
      expect(restarted.manager.routineHeld(routine.id)?.scriptRun?.state).toEqual({ from: "fresh" });
    } finally {
      restarted.manager.stop();
    }
  });

  it("keeps a repeated parameterized run from suppressing the schedule or doubling the script, and never runs it with saved args", async () => {
    const clock = { now: Date.now() };
    const { manager } = setup({ now: () => clock.now });
    try {
      const routine = manager.create({
        name: "Due with args",
        prompt: "Due with args",
        botId: "bot-1",
        enabled: true,
        schedule: { type: "interval", everyMinutes: 15, anchorAt: clock.now },
        script: cleanScript({
          code: "const seen = Array.isArray(state?.seen) ? [...state.seen] : []; seen.push(args?.from ?? 'saved'); return { state: { seen } };",
          args: { from: "saved" },
        }),
      });
      clock.now += CHECK_BOOT_HOLD_MS + 1_000;
      const first = manager.runNow(routine.id, undefined, { from: "first" })!;
      await manager.tick();
      expect((await waitRunDone(manager, first.id)).status).toBe("completed");
      const afterFirst = manager.routineHeld(routine.id)!.nextRunAt;
      // A second parameterized invocation on the next due tick repeats the stand-aside: one execution, no saved args.
      clock.now += 16 * 60_000;
      const second = manager.runNow(routine.id, undefined, { from: "second" })!;
      await manager.tick();
      expect((await waitRunDone(manager, second.id)).status).toBe("completed");
      const held = manager.routineHeld(routine.id)!;
      expect(held.nextRunAt).toBeGreaterThan(afterFirst!);
      expect(held.scriptRun).toMatchObject({ state: { seen: ["first", "second"] }, runs: 2 });
    } finally {
      manager.stop();
    }
  });

  it("validates args, supports bodyless Run now, and returns 409 on conflict at POST /api/routines/:id/run", async () => {
    let fetched!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { fetched = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { manager } = setup({
      tools: () => ({
        ...noTools(),
        fetch: async () => { fetched(); await gate; return { status: 200, headers: {}, body: "ok" }; },
      }),
    });
    try {
      const plain = manager.create({ name: "Plain", prompt: "Do", botId: "bot-1", enabled: false, schedule: DAILY });
      const scripted = manager.create({
        name: "Scripted",
        prompt: "Do",
        botId: "bot-1",
        enabled: false,
        schedule: DAILY,
        script: cleanScript({ code: "if (args?.wait) await fetch('https://example.com'); return { state: args };", args: { keep: true } }),
      });
      const handler = makeRouteHandler(manager);
      const call = async (path: string, body: unknown) => {
        let out: { status: number; body: unknown } | undefined;
        await handler({
          req: {} as never,
          res: {} as never,
          url: new URL(`http://localhost${path}`),
          path,
          method: "POST",
          auth: { kind: "owner" } as never,
          json: (_res, status, payload) => { out = { status, body: payload }; },
          readBody: async () => body,
        });
        return out!;
      };

      expect(await call(`/api/routines/${plain.id}/run`, { args: { a: 1 } }))
        .toEqual({ status: 400, body: { error: "Only scripted routines accept run args." } });

      expect((await call(`/api/routines/${scripted.id}/run`, { args: { data: "x".repeat(SCRIPT_ARGS_BYTES + 1) } })).status).toBe(400);

      // Zero-byte POST through the real readBody parser works cleanly.
      let bodylessOut: { status: number; body: unknown } | undefined;
      await handler({
        req: Readable.from([]) as never,
        res: {} as never,
        url: new URL(`http://localhost/api/routines/${scripted.id}/run`),
        path: `/api/routines/${scripted.id}/run`,
        method: "POST",
        auth: { kind: "owner" } as never,
        json: (_res, status, payload) => { bodylessOut = { status, body: payload }; },
        readBody,
      });
      expect(bodylessOut!.status).toBe(201);
      expect((await waitRunDone(manager, (bodylessOut!.body as { run: { id: string } }).run.id)).status).toBe("completed");

      // Active parameterized run -> HTTP 409 on both parameterized and bodyless overlap.
      const active = await call(`/api/routines/${scripted.id}/run`, { args: { wait: true, item: "alpha" } });
      expect(active.status).toBe(201);
      await started;
      expect((await call(`/api/routines/${scripted.id}/run`, { args: { item: "beta" } })).status).toBe(409);
      expect((await call(`/api/routines/${scripted.id}/run`, {})).status).toBe(409);
      release();
      expect((await waitRunDone(manager, (active.body as { run: { id: string } }).run.id)).status).toBe("completed");
      expect(manager.routineHeld(scripted.id)?.scriptRun?.state).toEqual({ wait: true, item: "alpha" });
      expect(manager.routineHeld(scripted.id)?.script?.args).toEqual({ keep: true });
    } finally {
      manager.stop();
    }
  });
});
