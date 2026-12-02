import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { contentionWarmup, warmupPrompt } from "../demo/local-contention-warmup-lib.ts";
import type { ContentionWarmupOptions, WarmupDiagnostic } from "../demo/local-contention-warmup-lib.ts";
import { armAt, directAt, fakeIdentity, message, standIn } from "./local-contention-runner-support.ts";
import type { Asked, Reply } from "./local-contention-runner-support.ts";
import { STREAM, closedPort, frame, textFrame, usageFrame } from "./openai-overload-support.ts";

// Every expected value, message and request here was recorded from the code as it stood in the JavaScript
// local-contention runner at v0.54.0. The stand-in is on a port of its own, and plays every arm's server.

const MODEL = "qwen3:0.6b";
const SIZES = { batchInputChars: 1_600, interactiveInputChars: 400, batchMaxTokens: 64, interactiveMaxTokens: 32 };
const OK: Reply = { pieces: STREAM };
const refused = (status: number, text = `refused with ${status}`): Reply => ({ status, text });

/**
 * The warm-up over one stand-in. Each arm's address is a path of its own on it, `waited` lists the arms a grant was
 * waited for, and `answers` are given to the requests in the order they arrive, the last one repeating.
 */
async function warmup(t: TestContext, answers: readonly Reply[] = [OK], change: Partial<ContentionWarmupOptions> = {}) {
  const server = await standIn(t, () => answers[Math.min(server.asked.length - 1, answers.length - 1)]);
  const identity = fakeIdentity();
  const diagnostics: WarmupDiagnostic[] = [];
  const waited: string[] = [];
  const arms = { direct: directAt(server.port), static: armAt("static", server.port), moflux: armAt("moflux", server.port) };
  const made = contentionWarmup({
    identity: identity.fixture,
    armUrls: Object.fromEntries(Object.keys(arms).map((id) => [id, `${server.url}/${id}/v1/chat/completions`])),
    model: MODEL, workload: SIZES, warmupRequestsPerClass: 2, benchmarkStartedAt: performance.now(),
    waitForUsableGrant: async (arm) => { waited.push(arm.id); },
    diagnostics, retryPauseMs: 1, ...change,
  });
  return { ...server, ...made, identity, diagnostics, waited, arms };
}
/** What a request asked for: the class it was sized as, its seed and the identity it carried. */
const sent = (asked: Asked) => {
  const body = asked.body;
  assert.ok(typeof body === "object" && body !== null && "seed" in body && "max_tokens" in body);
  return `${asked.path.split("/")[1]} ${body.max_tokens === 64 ? "batch" : "interactive"} seed ${body.seed} ${asked.headers["x-tyr-identity-token"] ?? "no identity"}`;
};
const warnings = (t: TestContext): string[] => {
  const lines: string[] = [];
  t.mock.method(console, "warn", (...values: unknown[]) => { lines.push(values.join(" ")); });
  return lines;
};

describe("warmupPrompt", () => {
  test("is exactly as many characters as asked, of a sentence repeated", () => {
    assert.equal(warmupPrompt(0), "");
    assert.equal(warmupPrompt(9), "The quick");
    assert.equal(warmupPrompt(50), "The quick brown fox jumps over the lazy dog. The q");
    assert.equal(warmupPrompt(400).length, 400);
    assert.equal(warmupPrompt(1_600).length, 1_600);
    assert.ok(warmupPrompt(1_600).startsWith(warmupPrompt(400)));
  });
});

describe("warmupDiagnostic", () => {
  test("names the request, what the server said and the credential, and never the token", async (t) => {
    const { warmupDiagnostic, arms, identity } = await warmup(t);
    const credential = identity.stateOf("noisy");
    assert.deepEqual(warmupDiagnostic({
      seed: 5, arm: arms.moflux, workload: "batch", index: 0, attempt: 2, status: 401, body: "x".repeat(600), error: null,
      identityName: "noisy", credentialBefore: credential, credentialRefreshed: true, elapsedBenchmarkMs: 3_840_000.6, latencyMs: 12.5,
    }), {
      seed: 5, arm: "moflux", pool: "local-moflux", workloadClass: "batch", warmupRequestIndex: 1, warmupRequestsPerClass: 2, attempt: 2,
      httpStatus: 401,
      // Bounded to 500 characters.
      responseBody: "x".repeat(500),
      transportError: null, authTokenPresent: true, identity: "noisy", credential, credentialRefreshedForThisAttempt: true,
      elapsedBenchmarkMs: 3_840_001, latencyMs: 12.5,
    });
  });

  test("an arm with no admission layer has no pool and sends no token; an empty answer is no answer", async (t) => {
    const { warmupDiagnostic, arms } = await warmup(t, [OK], { warmupRequestsPerClass: 5 });
    assert.deepEqual(warmupDiagnostic({
      seed: 1, arm: arms.direct, workload: "interactive", index: 4, attempt: 1, status: null, body: "", error: "fetch failed",
      identityName: "premium", credentialBefore: null, credentialRefreshed: false, elapsedBenchmarkMs: 0.4, latencyMs: 0,
    }), {
      seed: 1, arm: "direct", pool: null, workloadClass: "interactive", warmupRequestIndex: 5, warmupRequestsPerClass: 5, attempt: 1,
      httpStatus: null, responseBody: null, transportError: "fetch failed", authTokenPresent: false, identity: "premium", credential: null,
      credentialRefreshedForThisAttempt: false, elapsedBenchmarkMs: 0, latencyMs: 0,
    });
  });
});

describe("warmupRequest", () => {
  test("sends one streamed request of the class's size, with the class's identity read at that moment", async (t) => {
    const { warmupRequest, arms, asked, identity } = await warmup(t);
    const batch = await warmupRequest(arms.moflux, 3, "batch", 1);
    assert.deepEqual({ ...batch, latencyMs: "measured" }, {
      arm: "moflux", workload: "batch", index: 1, status: 200, ok: true, latencyMs: "measured", promptTokens: 20, completionTokens: 4, diagnostic: null,
    });
    assert.ok(Number.isFinite(batch.latencyMs) && batch.latencyMs >= 0);
    assert.equal(`${asked[0].method} ${asked[0].path}`, "POST /moflux/v1/chat/completions");
    assert.equal(asked[0].headers["content-type"], "application/json");
    assert.equal(asked[0].headers["x-tyr-identity-token"], "Bearer noisy-token-0");
    assert.equal(asked[0].headers.authorization, undefined);
    assert.deepEqual(asked[0].body, {
      model: MODEL, messages: [{ role: "user", content: warmupPrompt(1_600) }], stream: true, stream_options: { include_usage: true },
      max_tokens: 64, temperature: 0, seed: 10_301,
    });
    await warmupRequest(arms.static, 12, "interactive", 0);
    assert.equal(asked[1].headers["x-tyr-identity-token"], "Bearer premium-token-0");
    assert.deepEqual(asked[1].body, {
      model: MODEL, messages: [{ role: "user", content: warmupPrompt(400) }], stream: true, stream_options: { include_usage: true },
      max_tokens: 32, temperature: 0, seed: 11_200,
    });
    assert.deepEqual(identity.calls, ["token noisy", "state noisy", "token premium", "state premium"]);
  });

  test("the direct arm is sent no identity, and the fixture is not asked for one", async (t) => {
    const { warmupRequest, arms, asked, identity } = await warmup(t);
    assert.equal((await warmupRequest(arms.direct, 1, "batch", 0)).ok, true);
    assert.equal(asked[0].path, "/direct/v1/chat/completions");
    assert.equal(asked[0].headers["x-tyr-identity-token"], undefined);
    assert.deepEqual(identity.calls, []);
  });

  test("reads the stream to its end: frames in pieces, lines that are not data, data that is not JSON", async (t) => {
    const split = textFrame("Hello");
    const { warmupRequest, arms } = await warmup(t, [{ pieces: [
      split.slice(0, 20), split.slice(20), ": a comment\n\n", "event: ping\ndata: {\"choices\":[{\"delta\":{\"content\":\" there\"}}]}\n\n",
      "data: {not json\n\n", usageFrame(3, 1), usageFrame(31, 7), "data: [DONE]\n\n",
      // A last frame with no end is not read.
      "data: {\"usage\":{\"prompt_tokens\":99,\"completion_tokens\":99}}",
    ] }]);
    const result = await warmupRequest(arms.moflux, 1, "interactive", 0);
    assert.equal(result.ok, true);
    assert.deepEqual([result.promptTokens, result.completionTokens], [31, 7]);
  });

  test("a stream with no usage succeeds with no token counts", async (t) => {
    const { warmupRequest, arms } = await warmup(t, [{ pieces: [textFrame("ok"), "data: [DONE]\n\n"] }]);
    const result = await warmupRequest(arms.moflux, 1, "interactive", 0);
    assert.deepEqual([result.ok, result.promptTokens, result.completionTokens, result.diagnostic], [true, null, null, null]);
  });

  test("a stream that carried no characters is a failure, and its diagnostic says so", async (t) => {
    const { warmupRequest, arms, identity } = await warmup(t, [{ pieces: [frame({ choices: [{ delta: {} }] }), usageFrame(20, 0), "data: [DONE]\n\n"] }, { status: 204 }]);
    const result = await warmupRequest(arms.moflux, 2, "batch", 0, { attempt: 3 });
    assert.deepEqual([result.status, result.ok, result.promptTokens, result.completionTokens], [200, false, 20, 0]);
    assert.deepEqual({ ...result.diagnostic, elapsedBenchmarkMs: "measured", latencyMs: "measured" }, {
      seed: 2, arm: "moflux", pool: "local-moflux", workloadClass: "batch", warmupRequestIndex: 1, warmupRequestsPerClass: 2, attempt: 3, httpStatus: 200,
      responseBody: "streamed 0 characters with HTTP 200", transportError: null, authTokenPresent: true, identity: "noisy",
      credential: identity.stateOf("noisy"), credentialRefreshedForThisAttempt: false, elapsedBenchmarkMs: "measured", latencyMs: "measured",
    });
    assert.equal(result.diagnostic?.latencyMs, result.latencyMs);
    assert.ok(Number.isSafeInteger(result.diagnostic?.elapsedBenchmarkMs));
    // An answer with no body at all reads the same way.
    const empty = await warmupRequest(arms.moflux, 2, "batch", 1);
    assert.deepEqual([empty.status, empty.ok, empty.diagnostic?.responseBody], [204, false, "streamed 0 characters with HTTP 200"]);
  });

  test("a refusal keeps what the server said, and whether the credential had just been replaced", async (t) => {
    const { warmupRequest, arms } = await warmup(t, [refused(401, '{"error":"token expired"}'), refused(500, "e".repeat(700)), refused(429, "")]);
    const expired = await warmupRequest(arms.static, 1, "interactive", 0, { attempt: 2, refreshed: true });
    assert.deepEqual([expired.status, expired.ok, expired.promptTokens, expired.completionTokens], [401, false, null, null]);
    assert.deepEqual([expired.diagnostic?.httpStatus, expired.diagnostic?.responseBody, expired.diagnostic?.attempt, expired.diagnostic?.credentialRefreshedForThisAttempt, expired.diagnostic?.identity],
      [401, '{"error":"token expired"}', 2, true, "premium"]);
    assert.equal((await warmupRequest(arms.static, 1, "interactive", 0)).diagnostic?.responseBody, "e".repeat(500));
    // A refusal with nothing in it has no body to keep.
    assert.equal((await warmupRequest(arms.static, 1, "interactive", 0)).diagnostic?.responseBody, null);
  });

  test("a request that cannot be sent is a failure with no status, and the reason", async (t) => {
    const unreachable = `http://127.0.0.1:${await closedPort()}/v1/chat/completions`;
    const { warmupRequest, arms, identity } = await warmup(t, [OK], { armUrls: { moflux: unreachable } });
    const result = await warmupRequest(arms.moflux, 1, "batch", 0);
    assert.deepEqual([result.status, result.ok, result.promptTokens, result.completionTokens], [null, false, null, null]);
    assert.deepEqual({ ...result.diagnostic, elapsedBenchmarkMs: "measured", latencyMs: "measured" }, {
      seed: 1, arm: "moflux", pool: "local-moflux", workloadClass: "batch", warmupRequestIndex: 1, warmupRequestsPerClass: 2, attempt: 1, httpStatus: null,
      responseBody: null, transportError: "fetch failed", authTokenPresent: true, identity: "noisy", credential: identity.stateOf("noisy"),
      credentialRefreshedForThisAttempt: false, elapsedBenchmarkMs: "measured", latencyMs: "measured",
    });
  });
});

describe("warmupArm", () => {
  test("warms the batch class and then the interactive one, as many requests each as asked", async (t) => {
    const { warmupArm, arms, asked, diagnostics, waited } = await warmup(t);
    const results = await warmupArm(arms.moflux, 3);
    assert.deepEqual(asked.map(sent), [
      "moflux batch seed 10300 Bearer noisy-token-0", "moflux batch seed 10301 Bearer noisy-token-0",
      "moflux interactive seed 10300 Bearer premium-token-0", "moflux interactive seed 10301 Bearer premium-token-0",
    ]);
    assert.deepEqual(results.map(({ latencyMs: _, ...result }) => result), [["batch", 0], ["batch", 1], ["interactive", 0], ["interactive", 1]].map(([workload, index]) => (
      { arm: "moflux", workload, index, status: 200, ok: true, promptTokens: 20, completionTokens: 4, diagnostic: null, attempts: 1, credentialRefreshed: false })));
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(waited, []);
  });

  test("a managed arm that had no grant waits for one and asks again", async (t) => {
    const { warmupArm, arms, asked, diagnostics, waited } = await warmup(t, [refused(429, "no grant"), refused(429, "no grant"), OK], { warmupRequestsPerClass: 1 });
    const results = await warmupArm(arms.static, 1);
    assert.deepEqual(results.map((result) => [result.workload, result.attempts, result.credentialRefreshed]), [["batch", 3, false], ["interactive", 1, false]]);
    assert.deepEqual(waited, ["static", "static"]);
    assert.equal(asked.length, 4);
    // Every attempt that did not succeed is kept, whether or not the request did in the end.
    assert.deepEqual(diagnostics.map((entry) => [entry.workloadClass, entry.attempt, entry.httpStatus, entry.responseBody]), [["batch", 1, 429, "no grant"], ["batch", 2, 429, "no grant"]]);
  });

  test("gives up on the eighth refusal for want of a grant, with the last attempt's diagnostic", async (t) => {
    const { warmupArm, arms, asked, diagnostics, waited } = await warmup(t, [refused(429, "no grant")]);
    const text = await message(() => warmupArm(arms.moflux, 1));
    assert.ok(text.startsWith("moflux warm-up could not complete batch 1/2 (last HTTP 429)\nwarm-up diagnostic: {\n  \"seed\": 1,\n  \"arm\": \"moflux\",\n"));
    const diagnostic: unknown = JSON.parse(text.slice(text.indexOf("{")));
    assert.deepEqual(diagnostic, JSON.parse(JSON.stringify(diagnostics[7])));
    assert.equal(asked.length, 8);
    assert.equal(waited.length, 7);
    assert.deepEqual(diagnostics.map((entry) => entry.attempt), [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("a credential that is refused is replaced once, and the request asked again with the new one", async (t) => {
    for (const status of [401, 403]) {
      const warned = warnings(t);
      const { warmupArm, arms, asked, diagnostics, identity } = await warmup(t, [OK, OK, refused(status, "token expired"), OK]);
      const results = await warmupArm(arms.moflux, 1);
      assert.deepEqual(results.map((result) => [result.workload, result.index, result.attempts, result.credentialRefreshed]),
        [["batch", 0, 1, false], ["batch", 1, 1, false], ["interactive", 0, 2, true], ["interactive", 1, 1, false]]);
      assert.deepEqual(asked.map(sent).slice(2), [
        "moflux interactive seed 10100 Bearer premium-token-0", "moflux interactive seed 10100 Bearer premium-token-1", "moflux interactive seed 10101 Bearer premium-token-1",
      ]);
      assert.deepEqual(warned, [`moflux warm-up interactive 1 got HTTP ${status}; credential premium-fp-0 (expired=false) replaced by premium-fp-1, retrying once`]);
      assert.deepEqual(identity.calls.filter((call) => call.startsWith("refresh")), [`refresh premium http-${status}-during-warmup`]);
      assert.deepEqual(diagnostics.map((entry) => [entry.httpStatus, entry.credential?.fingerprint, entry.credentialRefreshedForThisAttempt]), [[status, "premium-fp-0", false]]);
      t.mock.restoreAll();
    }
  });

  test("a new credential that is refused as well ends the warm-up", async (t) => {
    const warned = warnings(t);
    const { warmupArm, arms, asked, diagnostics, identity } = await warmup(t, [refused(401, "not entitled")]);
    const text = await message(() => warmupArm(arms.static, 2));
    assert.ok(text.startsWith("static warm-up could not complete batch 1/2 (last HTTP 401)\nwarm-up diagnostic: {"));
    assert.equal(asked.length, 2);
    assert.equal(warned.length, 1);
    assert.deepEqual(identity.calls.filter((call) => call.startsWith("refresh")), ["refresh noisy http-401-during-warmup"]);
    assert.deepEqual(diagnostics.map((entry) => [entry.attempt, entry.credential?.fingerprint, entry.credentialRefreshedForThisAttempt]), [[1, "noisy-fp-0", false], [2, "noisy-fp-1", true]]);
    assert.ok(text.includes('"credentialRefreshedForThisAttempt": true'));
    assert.ok(!text.includes("noisy-token"));
  });

  test("a wait for a grant after the credential was replaced keeps the new credential", async (t) => {
    warnings(t);
    const { warmupArm, arms, asked, waited } = await warmup(t, [refused(401), refused(429), OK], { warmupRequestsPerClass: 1 });
    const results = await warmupArm(arms.moflux, 1);
    assert.deepEqual([results[0].attempts, results[0].credentialRefreshed], [3, true]);
    assert.deepEqual(waited, ["moflux"]);
    assert.deepEqual(asked.map(sent).slice(0, 3), ["moflux batch seed 10100 Bearer noisy-token-0", "moflux batch seed 10100 Bearer noisy-token-1", "moflux batch seed 10100 Bearer noisy-token-1"]);
  });

  test("the direct arm is asked once: it has no grant to wait for and no credential to replace", async (t) => {
    for (const status of [429, 401]) {
      const { warmupArm, arms, asked, waited, identity, diagnostics } = await warmup(t, [refused(status)]);
      const text = await message(() => warmupArm(arms.direct, 1));
      assert.ok(text.startsWith(`direct warm-up could not complete batch 1/2 (last HTTP ${status})\nwarm-up diagnostic: {`));
      assert.equal(asked.length, 1);
      assert.deepEqual(waited, []);
      assert.deepEqual(identity.calls, []);
      assert.deepEqual(diagnostics.map((entry) => [entry.pool, entry.authTokenPresent, entry.credential]), [[null, false, null]]);
    }
  });

  test("any other failure ends the warm-up at once, at the request it reached", async (t) => {
    const failing = await warmup(t, [OK, OK, OK, refused(500, "out of memory")]);
    const text = await message(() => failing.warmupArm(failing.arms.moflux, 1));
    assert.ok(text.startsWith("moflux warm-up could not complete interactive 2/2 (last HTTP 500)\nwarm-up diagnostic: {"));
    assert.equal(failing.asked.length, 4);
    const silent = await warmup(t, [{ pieces: ["data: [DONE]\n\n"] }]);
    assert.ok((await message(() => silent.warmupArm(silent.arms.moflux, 1))).startsWith("moflux warm-up could not complete batch 1/2 (last HTTP 200)\n"));
    const unreachable = await warmup(t, [OK], { armUrls: { static: `http://127.0.0.1:${await closedPort()}/v1/chat/completions` } });
    assert.ok((await message(() => unreachable.warmupArm(unreachable.arms.static, 1))).startsWith("static warm-up could not complete batch 1/2 (last HTTP unknown)\n"));
    assert.equal(unreachable.diagnostics[0].transportError, "fetch failed");
  });

  test("pauses a quarter second after a grant came back, unless told otherwise", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const answers = [new Response("no grant", { status: 429 }), new Response(STREAM.join("")), new Response(STREAM.join(""))];
    const fetched = t.mock.method(globalThis, "fetch", async () => answers[fetched.mock.callCount()]);
    const turns = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); }); };
    const identity = fakeIdentity();
    const { warmupArm } = contentionWarmup({
      identity: identity.fixture, armUrls: { moflux: "http://127.0.0.1:9/v1/chat/completions" }, model: MODEL, workload: SIZES, warmupRequestsPerClass: 1,
      benchmarkStartedAt: performance.now(), waitForUsableGrant: async () => {}, diagnostics: [],
    });
    const warming = warmupArm(armAt("moflux", 9), 1);
    await turns();
    assert.equal(fetched.mock.callCount(), 1);
    t.mock.timers.tick(249);
    await turns();
    assert.equal(fetched.mock.callCount(), 1);
    t.mock.timers.tick(1);
    assert.deepEqual((await warming).map((result) => result.attempts), [2, 1]);
    assert.equal(fetched.mock.callCount(), 3);
  });
});
