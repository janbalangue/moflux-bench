import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { LATCHFLO_VERSION, TYR_VERSION } from "../demo/env-lib.ts";
import { contentionControlPlane } from "../demo/local-contention-control-lib.ts";
import type { ContentionControlOptions } from "../demo/local-contention-control-lib.ts";
import { summarizeClassHandoffSafety } from "../demo/local-contention-lending-lib.ts";
import { contentionPoolDefinition, contentionRestorationClaim } from "../demo/local-contention-policy-lib.ts";
import { summarizeBorrowedDeadlineCost } from "../demo/restoration-enforceability-lib.ts";
import { summarizeLatchfloRestorationEpisodes, summarizeTyrRestoration, summarizeUnlentFloorGauges } from "../demo/restoration-evidence-lib.ts";
import type { ControllerEvent } from "../types/grant-lineage.ts";
import { RUN_START, at, handoffEvents, loadSummary } from "./contention-support.ts";
import { LENT, armAt, demandStatus, message, onMockClock, poolStats, standIn } from "./local-contention-runner-support.ts";
import type { Asked, Reply } from "./local-contention-runner-support.ts";
import { closedPort } from "./openai-overload-support.ts";

// Every expected value, message and request here was recorded from the code as it stood in the JavaScript
// local-contention runner at v0.54.0, with one exception that is marked. The stand-ins are on ports of their own,
// so the addresses in a message are theirs where the runner's were fixed.

const MODEL = "qwen3:0.6b";

/**
 * The readers over one stand-in that plays Ollama, Latchflo and both managed arms' Tyr: every address is its port,
 * so its /stats has both arms' pools.
 */
async function stack(t: TestContext, answer: (asked: Asked, index: number) => Reply = () => ({}), change: Partial<ContentionControlOptions> = {}) {
  const server = await standIn(t, answer);
  const arms = { static: armAt("static", server.port), moflux: armAt("moflux", server.port) };
  let operatorTokens = 0;
  const control = contentionControlPlane({
    latchfloUrl: server.url, ollamaUrl: `${server.url}/v1/chat/completions?stream=1`, adminToken: "admin-token",
    operatorToken: () => { operatorTokens += 1; return `operator-token-${operatorTokens}`; },
    managedArms: [arms.static, arms.moflux], model: MODEL, pullTimeoutMs: 5_000, agentsPollMs: 5, ...change,
  });
  return { ...server, arms, control };
}
/** What console.log printed during the test, one string a call. */
function printed(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, "log", (...values: unknown[]) => { lines.push(values.join(" ")); });
  return lines;
}
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("jsonRequest", () => {
  test("sends the method, the admin token and a JSON body, and returns the status with the parsed body", async (t) => {
    const { control, url, asked } = await stack(t, () => ({ status: 201, json: { created: true } }));
    assert.deepEqual(await control.jsonRequest(`${url}/v1/pools`, { method: "POST", body: { name: "p" }, allowed: [200, 201] }), { status: 201, body: { created: true } });
    assert.equal(asked.length, 1);
    assert.equal(`${asked[0].method} ${asked[0].path}`, "POST /v1/pools");
    assert.equal(asked[0].headers.authorization, "Bearer admin-token");
    assert.equal(asked[0].headers["content-type"], "application/json");
    assert.deepEqual(asked[0].body, { name: "p" });
  });

  test("a GET carries no body; a token it is given replaces the admin token, and none sends no authorization", async (t) => {
    const { control, url, asked } = await stack(t, () => ({ json: [1, 2] }));
    assert.deepEqual(await control.jsonRequest(`${url}/v1/agents`), { status: 200, body: [1, 2] });
    await control.jsonRequest(`${url}/v1/agents`, { token: "another" });
    await control.jsonRequest(`${url}/v1/agents`, { token: null });
    await control.jsonRequest(`${url}/v1/agents`, { method: "PUT", body: 0 });
    assert.deepEqual(asked.map((request) => [request.method, request.headers.authorization, request.headers["content-type"], request.body]), [
      ["GET", "Bearer admin-token", undefined, null],
      ["GET", "Bearer another", undefined, null],
      ["GET", undefined, undefined, null],
      // A body that is falsy is not sent.
      ["PUT", "Bearer admin-token", undefined, null],
    ]);
  });

  test("without an admin token nothing is sent as one", async (t) => {
    const { control, url, asked } = await stack(t, () => ({ json: {} }), { adminToken: null });
    await control.jsonRequest(`${url}/v1/agents`);
    assert.equal(asked[0].headers.authorization, undefined);
  });

  // The one change from the JavaScript runner, which returned the text here. Nothing read it: every caller looks for
  // a property of the body, and a string has none of them.
  test("a body that is not JSON reads as null", async (t) => {
    const bodies = ["<html>", "", "null", '"text"', "12"];
    const { control, url } = await stack(t, (asked, index) => ({ text: bodies[index] }));
    const read: unknown[] = [];
    for (const _ of bodies) read.push((await control.jsonRequest(`${url}/v1/thing`)).body);
    assert.deepEqual(read, [null, null, null, "text", 12]);
  });

  test("a status that is not allowed is an error quoting the method, the address, the status and the start of the body", async (t) => {
    const { control, url } = await stack(t, (asked) => (asked.method === "DELETE" ? { status: 200, json: {} } : { status: 404, text: "x".repeat(400) }));
    assert.equal(await message(() => control.jsonRequest(`${url}/v1/pools/p?now=1`)), `GET ${url}/v1/pools/p?now=1 -> HTTP 404: ${"x".repeat(300)}`);
    assert.equal((await control.jsonRequest(`${url}/v1/pools/p`, { allowed: [200, 404] })).status, 404);
    assert.equal(await message(() => control.jsonRequest(`${url}/v1/pools/p`, { method: "DELETE", allowed: [204] })), `DELETE ${url}/v1/pools/p -> HTTP 200: {}`);
  });
});

describe("ensureModelPulled", () => {
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;

  test("posts the model to the pull endpoint of the Ollama server and prints each status when it changes", async (t) => {
    const lines = printed(t);
    const { control, asked } = await stack(t, () => ({ pieces: [
      line({ status: "pulling manifest" }), line({ status: "pulling manifest" }),
      // A line in two pieces, a line that is not JSON, a blank line, and a status that is not text.
      '{"status":"down', 'loading"}\n', "not json\n", "\n", line({ status: 5 }), line({ status: "downloading" }),
      line({ status: "pulling manifest" }), line({ status: "success" }),
      // The last line has no end, and is not read.
      '{"status":"never printed"}',
    ] }));
    await control.ensureModelPulled();
    assert.deepEqual(lines, [`pull ${MODEL}: pulling manifest`, `pull ${MODEL}: downloading`, `pull ${MODEL}: pulling manifest`, `pull ${MODEL}: success`]);
    assert.equal(asked.length, 1);
    // The chat completions address gives the server; its path and query are replaced.
    assert.equal(`${asked[0].method} ${asked[0].path}`, "POST /api/pull");
    assert.deepEqual(asked[0].body, { model: MODEL, stream: true });
    assert.equal(asked[0].headers["content-type"], "application/json");
    assert.equal(asked[0].headers.authorization, undefined);
  });

  test("an error line stops the pull and names the model", async (t) => {
    const lines = printed(t);
    const { control } = await stack(t, () => ({ pieces: [line({ status: "pulling manifest" }), line({ error: "model not found" }), line({ status: "success" })] }));
    assert.equal(await message(() => control.ensureModelPulled()), `pull of ${MODEL} failed: model not found`);
    assert.deepEqual(lines, [`pull ${MODEL}: pulling manifest`]);
  });

  test("a pull that is refused names the model and the status", async (t) => {
    const { control } = await stack(t, () => ({ status: 500, text: "no disk" }), { model: "llama3.2:1b" });
    assert.equal(await message(() => control.ensureModelPulled()), "pull of llama3.2:1b failed with HTTP 500");
  });

  test("an answer with no body pulls nothing and is not an error", async (t) => {
    const lines = printed(t);
    const { control } = await stack(t, () => ({ status: 204 }));
    await control.ensureModelPulled();
    assert.deepEqual(lines, []);
  });

  test("a line that is JSON but has no properties to read is a TypeError", async (t) => {
    const { control } = await stack(t, () => ({ pieces: ["12\n", '"text"\n', "null\n"] }));
    await assert.rejects(() => control.ensureModelPulled(), TypeError);
  });

  test("gives up when the pull takes longer than it is allowed", async (t) => {
    const lines = printed(t);
    const { control } = await stack(t, () => ({ pieces: [line({ status: "pulling manifest" })], hang: true }), { pullTimeoutMs: 80 });
    await assert.rejects(() => control.ensureModelPulled(), { name: "AbortError" });
    assert.deepEqual(lines, [`pull ${MODEL}: pulling manifest`]);
  });
});

describe("configurePools", () => {
  const definition = (pool: string, lending: boolean, ttl: number) => json(contentionPoolDefinition(pool, ttl, { lending }));
  const withoutName = (spec: unknown) => {
    assert.ok(typeof spec === "object" && spec !== null && "name" in spec);
    const { name: _, ...rest } = spec;
    return rest;
  };

  test("updates each managed arm's pool with its definition at the given lease, the name in the address", async (t) => {
    const { control, asked, routes } = await stack(t, () => ({ json: { ok: true } }));
    await control.configurePools(15_000, { allowCreate: true });
    assert.deepEqual(routes(), ["PUT /v1/pools/local-static", "PUT /v1/pools/local-moflux"]);
    assert.deepEqual(asked[0].body, withoutName(definition("local-static", false, 15_000)));
    assert.deepEqual(asked[1].body, withoutName(definition("local-moflux", true, 15_000)));
    assert.ok(asked.every((request) => request.headers.authorization === "Bearer admin-token"));
  });

  test("creates a pool Latchflo does not have yet, with its whole definition", async (t) => {
    const statuses: Record<string, number> = { "PUT /v1/pools/local-static": 404, "PUT /v1/pools/local-moflux": 405, "POST /v1/pools": 201 };
    const { control, asked, routes } = await stack(t, (request) => ({ status: statuses[`${request.method} ${request.path}`], json: {} }));
    await control.configurePools(3_000, { allowCreate: true });
    assert.deepEqual(routes(), ["PUT /v1/pools/local-static", "POST /v1/pools", "PUT /v1/pools/local-moflux", "POST /v1/pools"]);
    assert.deepEqual(asked[1].body, definition("local-static", false, 3_000));
    assert.deepEqual(asked[3].body, definition("local-moflux", true, 3_000));
  });

  test("does not create a pool when it may only update one", async (t) => {
    const { control, routes } = await stack(t, () => ({ status: 404, text: "no such pool" }));
    assert.equal(await message(() => control.configurePools(15_000, { allowCreate: false })), "Latchflo could not update pool local-static");
    assert.deepEqual(routes(), ["PUT /v1/pools/local-static"]);
  });

  test("an update or a creation Latchflo refuses is an error that quotes it", async (t) => {
    const refusedUpdate = await stack(t, () => ({ status: 500, text: "database is locked" }));
    assert.equal(await message(() => refusedUpdate.control.configurePools(15_000, { allowCreate: true })),
      `PUT ${refusedUpdate.url}/v1/pools/local-static -> HTTP 500: database is locked`);
    const refusedCreation = await stack(t, (request) => (request.method === "PUT" ? { status: 404 } : { status: 409, text: "exists" }));
    assert.equal(await message(() => refusedCreation.control.configurePools(15_000, { allowCreate: true })),
      `POST ${refusedCreation.url}/v1/pools -> HTTP 409: exists`);
  });
});

describe("waitForAgents", () => {
  const CAPABILITIES = { admissionClasses: true, admissionClassDemand: true, admissionClassOccupancyAck: true };
  const agent = (instanceId: string, change: Record<string, unknown> = {}) => ({ instanceId, capabilities: { ...CAPABILITIES, ...change } });

  test("returns the agents once as many as the managed arms have enrolled", async (t) => {
    const enrolled = [[], [agent("tyr-static")], [agent("tyr-static"), agent("tyr-moflux")]];
    const { control, routes, asked } = await stack(t, (request, index) => ({ json: { agents: enrolled[index] } }));
    assert.deepEqual(await control.waitForAgents(), enrolled[2]);
    assert.deepEqual(routes(), ["GET /v1/agents", "GET /v1/agents", "GET /v1/agents"]);
    assert.equal(asked[0].headers.authorization, "Bearer admin-token");
  });

  test("an agent that cannot report what lending needs is named with the capability it lacks", async (t) => {
    for (const capability of Object.keys(CAPABILITIES)) {
      for (const value of [false, "true", undefined]) {
        const { control } = await stack(t, () => ({ json: { agents: [agent("tyr-static"), agent("tyr-moflux", { [capability]: value })] } }));
        assert.equal(await message(() => control.waitForAgents()), `tyr-moflux did not advertise the ${capability} capability`);
      }
    }
    const nameless = await stack(t, () => ({ json: { agents: [{ capabilities: null }, agent("tyr-moflux")] } }));
    assert.equal(await message(() => nameless.control.waitForAgents()), "unknown agent did not advertise the admissionClasses capability");
  });

  test("gives up when too few enroll, and says how many it last saw", async (t) => {
    const one = await stack(t, () => ({ json: { agents: [agent("tyr-static")] } }), { agentsTimeoutMs: 60 });
    assert.equal(await message(() => one.control.waitForAgents()), "Latchflo saw only 1/2 Tyr agents");
    assert.ok(one.asked.length > 1);
    // A list that is not one counts as nobody.
    const none = await stack(t, () => ({ json: { agents: "two" } }), { agentsTimeoutMs: 30 });
    assert.equal(await message(() => none.control.waitForAgents()), "Latchflo saw only 0/2 Tyr agents");
  });

  test("a refusal from Latchflo ends the wait at once", async (t) => {
    const { control, url, asked } = await stack(t, () => ({ status: 503, text: "starting" }));
    assert.equal(await message(() => control.waitForAgents()), `GET ${url}/v1/agents -> HTTP 503: starting`);
    assert.equal(asked.length, 1);
  });

  test("waits a minute, looking twice a second, unless told otherwise", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: RUN_START });
    const fetched = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ agents: [] })));
    const arm = armAt("moflux", 9);
    const control = contentionControlPlane({ latchfloUrl: "http://127.0.0.1:9", ollamaUrl: "http://127.0.0.1:9/v1/chat/completions", adminToken: "admin-token",
      operatorToken: () => "operator-token", managedArms: [arm], model: MODEL, pullTimeoutMs: 5_000 });
    await assert.rejects(() => onMockClock(t, control.waitForAgents()), { message: "Latchflo saw only 0/1 Tyr agents" });
    assert.equal(fetched.mock.callCount(), 120);
    assert.equal(Date.now(), RUN_START + 60_000);
  });
});

describe("readPoolStats", () => {
  test("reads the arm's pool from its Tyr, with the operator's token asked for at every read", async (t) => {
    const pools = { "local-static": poolStats(), "local-moflux": poolStats({ interactive: LENT }) };
    const { control, arms, asked, routes } = await stack(t, () => ({ json: pools }));
    assert.deepEqual(await control.readPoolStats(arms.moflux), pools["local-moflux"]);
    assert.deepEqual(await control.readPoolStats(arms.static), pools["local-static"]);
    assert.deepEqual(routes(), ["GET /stats", "GET /stats"]);
    assert.deepEqual(asked.map((request) => request.headers["x-tyr-identity-token"]), ["Bearer operator-token-1", "Bearer operator-token-2"]);
    assert.equal(asked[0].headers.authorization, undefined);
  });

  test("a Tyr that refuses, or that has no such pool, is an error naming the arm", async (t) => {
    const refusing = await stack(t, () => ({ status: 401, text: "token expired" }));
    assert.equal(await message(() => refusing.control.readPoolStats(refusing.arms.moflux)), "Tyr moflux /stats returned HTTP 401");
    for (const body of [{ "another-pool": poolStats() }, null, [poolStats()]]) {
      const without = await stack(t, () => ({ json: body }));
      assert.equal(await message(() => without.control.readPoolStats(without.arms.static)), "Tyr static /stats has no local-static pool");
    }
  });

  test("statistics that are not JSON are a SyntaxError", async (t) => {
    const { control, arms } = await stack(t, () => ({ text: "<html>" }));
    await assert.rejects(() => control.readPoolStats(arms.moflux), SyntaxError);
  });
});

describe("readControllerDemand", () => {
  test("asks Latchflo for the lending arm's pool and returns its status", async (t) => {
    const status = demandStatus({ batch: { released: { protectedConcurrent: 1, protectedInFlightTokens: 800 } } });
    const { control, arms, asked, routes } = await stack(t, () => ({ json: { status } }));
    assert.deepEqual(await control.readControllerDemand(arms.moflux), status);
    assert.deepEqual(routes(), ["GET /v1/admission-class-demand?pool=local-moflux"]);
    assert.equal(asked[0].headers.authorization, "Bearer admin-token");
  });

  test("is null for an arm that does not lend, and Latchflo is not asked", async (t) => {
    const { control, arms, asked } = await stack(t, () => ({ json: { status: demandStatus() } }));
    assert.equal(await control.readControllerDemand(arms.static), null);
    assert.equal(asked.length, 0);
  });

  test("is null when Latchflo has no status, refuses, answers something else, or cannot be reached", async (t) => {
    for (const reply of [{ status: 404, text: "no such pool" }, { status: 500, text: "down" }, { json: {} }, { json: { status: null } }, { text: "<html>" }, { text: "null" }]) {
      const { control, arms, asked } = await stack(t, () => reply);
      assert.equal(await control.readControllerDemand(arms.moflux), null);
      assert.equal(asked.length, 1);
    }
    const unreachable = await stack(t, () => ({}), { latchfloUrl: `http://127.0.0.1:${await closedPort()}` });
    assert.equal(await unreachable.control.readControllerDemand(unreachable.arms.moflux), null);
  });
});

describe("collectControlPlaneEvidence", () => {
  const RESTORATION = { tyr: { restoration: {
    admissionSlots: { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: {}, released: 2, releasedByCause: { deadline: 2 } },
    upstreamCapacity: { releaseMechanism: "abort_signal", enforceability: "unverified", cancellationRequested: 1, activeAccountingHolds: 0 },
  } } };
  const METRICS = [
    'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="interactive",pool="local-moflux"} 1200',
    'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="interactive",pool="local-static"} 2400',
    'latchflo_admission_class_unlent_protected_concurrent{admission_class="interactive",pool="local-moflux"} 1',
    "",
  ].join("\n");
  const EPISODES = [{
    resources: {
      admissionSlots: { releaseMechanism: "lease_safe_handoff", enforceability: "objective", sloMs: 15_000, target: 2, unlent: 0 },
      upstreamCapacity: { releaseMechanism: "unlent_floor", enforceability: "unlent_floor", sloMs: 15_000, target: 2_000, unlent: 1_000 },
    },
    resourceSloViolatedAt: null, durationMs: 900,
  }];
  const LOAD = loadSummary({ batch: { borrowedDeadlineAbandoned: 2 } });
  /** A stand-in whose Latchflo routes answer from `parts`, any of which a test replaces. */
  const withParts = (t: TestContext, parts: { stats?: Reply; metrics?: Reply; episodes?: Reply; events?: Reply }) => stack(t, (request) => {
    const route = request.path.split("?")[0];
    if (route === "/stats") return parts.stats ?? { json: { "local-moflux": { ...poolStats(), ...RESTORATION }, "local-static": { ...poolStats(), ...RESTORATION } } };
    if (route === "/metrics") return parts.metrics ?? { text: METRICS };
    if (route === "/v1/restoration-episodes") return parts.episodes ?? { json: { restorationEpisodes: EPISODES } };
    if (route === "/v1/events") return parts.events ?? { json: { events: [] } };
    return { status: 404, text: "the stand-in has no such route" };
  });
  const windowOf = (change: object) => ({ limit: 1000, returned: 0, earliestEventAt: null, latestEventAt: null, startedAt: at(0), completeForArm: true, ...change });

  test("gathers what Tyr enforced, what Latchflo withheld and what the caller lost, for the arm's own pool", async (t) => {
    const events = handoffEvents("h1", "local-moflux", 60_000).reverse();
    const { control, arms, asked, routes } = await withParts(t, { events: { json: { events } } });
    const evidence = await control.collectControlPlaneEvidence(arms.moflux, LOAD, RUN_START);
    assert.deepEqual(routes(), ["GET /stats", "GET /metrics", "GET /v1/restoration-episodes?protectedPool=local-moflux&limit=500", "GET /v1/events?limit=1000"]);
    assert.deepEqual(asked.map((request) => request.headers.authorization ?? request.headers["x-tyr-identity-token"]),
      ["Bearer operator-token-1", "Bearer admin-token", "Bearer admin-token", "Bearer admin-token"]);
    assert.deepEqual(Object.keys(evidence), ["pool", "restorationClaim", "tyrRestoration", "latchfloEpisodes", "unlentGauges", "deadlineCost", "handoff"]);
    assert.equal(evidence.pool, "local-moflux");
    assert.deepEqual(evidence.restorationClaim, contentionRestorationClaim("moflux"));
    assert.deepEqual(evidence.tyrRestoration, summarizeTyrRestoration({ statsByPool: { "local-moflux": { ...poolStats(), ...RESTORATION } }, tyrVersion: TYR_VERSION }));
    assert.deepEqual(evidence.latchfloEpisodes, summarizeLatchfloRestorationEpisodes({ episodes: EPISODES, latchfloVersion: LATCHFLO_VERSION }));
    // The other managed arm's withheld tokens are in the same scrape, and are not this arm's.
    assert.deepEqual(evidence.unlentGauges, summarizeUnlentFloorGauges({ metricsTexts: [METRICS], latchfloVersion: LATCHFLO_VERSION, pools: ["local-moflux"] }));
    assert.deepEqual(evidence.deadlineCost, summarizeBorrowedDeadlineCost(LOAD));
    const eventWindow = windowOf({ returned: 3, earliestEventAt: at(60_000), latestEventAt: at(60_080) });
    assert.deepEqual(evidence.handoff, summarizeClassHandoffSafety(events, "local-moflux", { eventWindow, startedAtMs: RUN_START }));
    assert.deepEqual(evidence.handoff.eventWindow, eventWindow);
    assert.equal(evidence.handoff.committed, 1);
  });

  test("leaves out the events from before the arm started, and keeps those with no time", async (t) => {
    const before: ControllerEvent = { id: 90, type: "admission_class.handoff_committed", createdAt: at(-1), entityId: "local-moflux", payload: { pool: "local-moflux", handoffId: "earlier" } };
    const timeless: ControllerEvent = { id: 91, type: "admission_class.handoff_aborted", createdAt: "not a time", entityId: "local-moflux", payload: { pool: "local-moflux", handoffId: "h2" } };
    const atStart: ControllerEvent = { id: 92, type: "admission_class.handoff_prepared", createdAt: at(0), entityId: "local-moflux", payload: { pool: "local-moflux", handoffId: "h3", grants: [] } };
    const { control, arms } = await withParts(t, { events: { json: { events: [atStart, timeless, null, before] } } });
    const { handoff } = await control.collectControlPlaneEvidence(arms.moflux, LOAD, RUN_START);
    const eventWindow = windowOf({ returned: 4, earliestEventAt: at(-1), latestEventAt: at(0) });
    // The entry that is no event is counted as returned, and is none of the pool's handoffs.
    assert.deepEqual(handoff, summarizeClassHandoffSafety([atStart, timeless], "local-moflux", { eventWindow, startedAtMs: RUN_START }));
    assert.equal(handoff.aborted, 1);
    assert.deepEqual(handoff.eventWindow, eventWindow);
  });

  test("a full page of events is complete for the arm only when it reaches back to the arm's start", async (t) => {
    const page = (oldestOffsetMs: number) => Array.from({ length: 1000 }, (_, index): ControllerEvent => (
      { id: 2000 - index, type: "agent.heartbeat", createdAt: at(index === 999 ? oldestOffsetMs : 90_000 - index), entityId: "tyr", payload: {} }));
    const after = await withParts(t, { events: { json: { events: page(1) } } });
    assert.deepEqual((await after.control.collectControlPlaneEvidence(after.arms.moflux, LOAD, RUN_START)).handoff.eventWindow,
      windowOf({ returned: 1000, earliestEventAt: at(1), latestEventAt: at(90_000), completeForArm: false }));
    const reaching = await withParts(t, { events: { json: { events: page(0) } } });
    assert.deepEqual((await reaching.control.collectControlPlaneEvidence(reaching.arms.moflux, LOAD, RUN_START)).handoff.eventWindow,
      windowOf({ returned: 1000, earliestEventAt: at(0), latestEventAt: at(90_000), completeForArm: true }));
    // A full page whose events carry no time cannot show that it reaches back.
    const timeless = await withParts(t, { events: { json: { events: page(0).map((event) => ({ ...event, createdAt: undefined })) } } });
    assert.deepEqual((await timeless.control.collectControlPlaneEvidence(timeless.arms.moflux, LOAD, RUN_START)).handoff.eventWindow,
      windowOf({ returned: 1000, completeForArm: false }));
  });

  test("what the control plane cannot give reads as none of it", async (t) => {
    const noGauges = summarizeUnlentFloorGauges({ metricsTexts: [""], latchfloVersion: LATCHFLO_VERSION, pools: ["local-static"] });
    const noEpisodes = summarizeLatchfloRestorationEpisodes({ episodes: [], latchfloVersion: LATCHFLO_VERSION });
    const noHandoff = summarizeClassHandoffSafety([], "local-static", { eventWindow: windowOf({}), startedAtMs: RUN_START });
    const missing: { metrics: Reply; episodes: Reply; events: Reply }[] = [
      { metrics: { status: 500, text: "down" }, episodes: { status: 404, text: "none" }, events: { status: 404, text: "none" } },
      { metrics: { drop: true }, episodes: { drop: true }, events: { drop: true } },
      { metrics: { text: "" }, episodes: { json: { restorationEpisodes: { not: "a list" } } }, events: { json: { events: "none" } } },
      { metrics: { text: "" }, episodes: { text: "<html>" }, events: { text: "<html>" } },
      { metrics: { text: "" }, episodes: { status: 500, text: "down" }, events: { status: 500, text: "down" } },
    ];
    for (const parts of missing) {
      const { control, arms } = await withParts(t, parts);
      const evidence = await control.collectControlPlaneEvidence(arms.static, LOAD, RUN_START);
      assert.deepEqual(evidence.unlentGauges, noGauges);
      assert.deepEqual(evidence.latchfloEpisodes, noEpisodes);
      assert.deepEqual(evidence.handoff, noHandoff);
      assert.deepEqual(evidence.restorationClaim, contentionRestorationClaim("static"));
    }
  });

  test("a Tyr whose statistics cannot be read stops it before Latchflo is asked", async (t) => {
    const { control, arms, routes } = await withParts(t, { stats: { status: 500, text: "down" } });
    assert.equal(await message(() => control.collectControlPlaneEvidence(arms.moflux, LOAD, RUN_START)), "Tyr moflux /stats returned HTTP 500");
    assert.deepEqual(routes(), ["GET /stats"]);
  });
});
