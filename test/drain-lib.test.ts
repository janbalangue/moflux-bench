import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { drainOutstanding } from "../load/drain-lib.ts";
import type { LoadRun, RequestProgress } from "../types/loadgen-run.ts";
import { runFrom } from "./support.ts";

/** A request that stays in flight until the run is aborted. */
function hang(run: LoadRun, progress: Partial<RequestProgress> & Pick<RequestProgress, "id">): Promise<void> {
  run.liveRequests.set(progress.id, {
    class: "interactive", arrivalMs: 705.4, maxTokens: 40, inputChars: 300, startedAt: Date.now() - 900,
    updatedAt: Date.now(), attempt: 0, phase: "streaming", lastStatus: 200, outputTokens: 2.4, ...progress,
  });
  return new Promise((resolve) => {
    run.runAbort.signal.addEventListener("abort", () => {
      run.liveRequests.delete(progress.id);
      resolve();
    });
  });
}

/** Silences and captures console.warn for one test. */
function captureWarnings(t: TestContext): string[] {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: unknown) => { warnings.push(String(message)); });
  return warnings;
}

describe("drainOutstanding", () => {
  test("returns at once when nothing is outstanding", async () => {
    const run = runFrom();
    const before = Date.now();
    const result = await drainOutstanding(run, new Set());
    assert.deepEqual({ ...result, startedAt: 0 }, { startedAt: 0, outcome: "complete", cause: null, censoredRequests: [] });
    assert.ok(result.startedAt >= before && result.startedAt <= Date.now());
    assert.equal(run.runAbort.signal.aborted, false);
  });

  test("waits for outstanding requests to finish", async () => {
    const run = runFrom("--drain-idle-ms=5000", "--drain-max-ms=5000");
    const active = new Set<Promise<void>>();
    const pending = new Promise<void>((resolve) => setTimeout(resolve, 150)).then(() => { active.delete(pending); });
    active.add(pending);
    const started = Date.now();
    const result = await drainOutstanding(run, active);
    assert.equal(result.outcome, "complete");
    assert.ok(Date.now() - started >= 140);
    assert.equal(run.runAbort.signal.aborted, false);
  });

  test("a request that keeps making progress is not a stall", async () => {
    const run = runFrom("--drain-idle-ms=250", "--drain-max-ms=5000");
    const active = new Set<Promise<void>>();
    let finish = () => {};
    const pending = new Promise<void>((resolve) => { finish = resolve; }).then(() => { active.delete(pending); });
    active.add(pending);
    const progress: RequestProgress = { id: "batch-1", class: "batch", arrivalMs: 1, maxTokens: 1, inputChars: 1, startedAt: Date.now(),
      updatedAt: Date.now(), attempt: 0, phase: "streaming", lastStatus: 200, outputTokens: 0 };
    run.liveRequests.set(progress.id, progress);
    const ticker = setInterval(() => { progress.updatedAt = Date.now(); }, 50);
    setTimeout(() => { clearInterval(ticker); finish(); }, 600);
    const result = await drainOutstanding(run, active);
    clearInterval(ticker);
    assert.equal(result.outcome, "complete", "it outlasted the idle window because frames kept arriving");
  });

  test("the hard cap fails the run by default and names the straggler", async () => {
    const run = runFrom("--drain-max-ms=150", "--drain-idle-ms=20000");
    const active = new Set([hang(run, { id: "interactive-10" })]);
    await assert.rejects(drainOutstanding(run, active), (error: unknown) => {
      assert.ok(error instanceof Error);
      const [headline, straggler] = error.message.split("\n");
      assert.match(headline, /^load generator drain reached hard cap with 1 request\(s\) still active after \d+ms: drain exceeded 150ms \(--drain-max-ms\)$/);
      assert.match(straggler, /^ {2}interactive-10 class=interactive arrivalMs=705 attempt=1\/4 phase=streaming lastStatus=200 inputChars=300 maxTokens=40 outputTokens=2 ageMs=\d+$/);
      return true;
    });
    assert.equal(run.runAbort.signal.aborted, true);
    assert.equal(run.stats.interactive.drainTimeoutCensored, 0);
  });

  test("with --drain-timeout-mode=censor the survivors are recorded and the run continues", async (t) => {
    const warnings = captureWarnings(t);
    const run = runFrom("--drain-max-ms=150", "--drain-idle-ms=20000", "--drain-timeout-mode=censor", "--max-attempts=3");
    const active = new Set([
      hang(run, { id: "batch-2", class: "batch", startedAt: Date.now() - 100, lastStatus: null, attempt: 2, phase: "backoff", outputTokens: null }),
      hang(run, { id: "interactive-10", startedAt: Date.now() - 900 }),
    ]);
    const result = await drainOutstanding(run, active);
    assert.equal(result.outcome, "censored");
    assert.equal(result.cause, "hard_max");
    assert.deepEqual(result.censoredRequests.map((request) => ({ ...request, ageMs: 0 })), [
      { requestId: "interactive-10", class: "interactive", arrivalMs: 705, attempt: 1, maxAttempts: 3, phase: "streaming",
        lastStatus: 200, inputChars: 300, maxTokens: 40, outputTokensObserved: 2, ageMs: 0 },
      { requestId: "batch-2", class: "batch", arrivalMs: 705, attempt: 3, maxAttempts: 3, phase: "backoff",
        lastStatus: null, inputChars: 300, maxTokens: 40, outputTokensObserved: 0, ageMs: 0 },
    ], "oldest first");
    assert.ok(result.censoredRequests[0].ageMs >= 900);
    assert.equal(run.stats.interactive.drainTimeoutCensored, 1);
    assert.equal(run.stats.batch.drainTimeoutCensored, 1);
    assert.deepEqual(run.stats.batch.drainTimeoutSnapshots, [result.censoredRequests[1]]);
    assert.equal(run.runAbort.signal.aborted, true, "the survivors are aborted after they are recorded");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /reached hard cap with 2 request\(s\) still active[\s\S]*\ncontinuing with 2 censored incomplete request\(s\)$/);
    assert.match(warnings[0], /lastStatus=none/);
  });

  test("an idle stall fails even in censor mode", async () => {
    const run = runFrom("--drain-idle-ms=150", "--drain-max-ms=20000", "--drain-timeout-mode=censor");
    const active = new Set([hang(run, { id: "interactive-10", updatedAt: Date.now() - 10_000 })]);
    await assert.rejects(drainOutstanding(run, active),
      /^Error: load generator drain failed with 1 request\(s\) still active after \d+ms: no request completed for 150ms \(--drain-idle-ms\)/);
    assert.equal(run.runAbort.signal.aborted, true);
  });

  test("the backend-availability experiment keeps a stalled request as censored evidence", async (t) => {
    captureWarnings(t);
    const run = runFrom("--drain-idle-ms=150", "--drain-max-ms=20000", "--drain-timeout-mode=censor", "--backend-availability");
    const active = new Set([hang(run, { id: "batch-10", class: "batch", updatedAt: Date.now() - 10_000 })]);
    const result = await drainOutstanding(run, active);
    assert.equal(result.outcome, "censored");
    assert.equal(result.cause, "idle_stall");
    assert.equal(result.censoredRequests.length, 1);
    assert.equal(run.stats.batch.drainTimeoutCensored, 1);
  });

  test("without censor mode the backend-availability experiment still fails a stall", async () => {
    const run = runFrom("--drain-idle-ms=150", "--drain-max-ms=20000", "--backend-availability");
    const active = new Set([hang(run, { id: "batch-10", class: "batch", updatedAt: Date.now() - 10_000 })]);
    await assert.rejects(drainOutstanding(run, active), /drain failed with 1 request\(s\) still active/);
  });
});
