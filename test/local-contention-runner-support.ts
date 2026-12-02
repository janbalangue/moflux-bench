import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { TestContext } from "node:test";
import { LATCHFLO_VERSION, TYR_VERSION } from "../demo/env-lib.ts";
import type { CredentialState, IdentityFixture } from "../demo/identity-fixture-lib.ts";
import type { ContentionPoolStats, ControllerDemand } from "../demo/local-contention-control-lib.ts";
import { summarizeClassHandoffSafety } from "../demo/local-contention-lending-lib.ts";
import { CONTENTION_WORKLOAD, contentionArm } from "../demo/local-contention-lib.ts";
import type { DirectContentionArm, ManagedContentionArm } from "../demo/local-contention-lib.ts";
import { contentionRestorationClaim, nominalClassGrant } from "../demo/local-contention-policy-lib.ts";
import { localContentionSeedProof } from "../demo/local-contention-proof-lib.ts";
import { armResult, managedArmEvidence } from "../demo/local-contention-run-lib.ts";
import type { SeedRow } from "../demo/local-contention-summary-lib.ts";
import { compareLocalContention } from "../demo/local-contention-sweep-proof-lib.ts";
import { summarizeBorrowedDeadlineCost } from "../demo/restoration-enforceability-lib.ts";
import { summarizeLatchfloRestorationEpisodes, summarizeTyrRestoration, summarizeUnlentFloorGauges } from "../demo/restoration-evidence-lib.ts";
import { buildTrace } from "../load/trace-lib.ts";
import type { ClassGrant, ManagedSample } from "../types/arm-telemetry.ts";
import { LENT_FLOOR, RUN_START, at, handoffEvents, loadSummary, sampleAt } from "./contention-support.ts";
import type { LoadChange } from "./contention-support.ts";
import { listening } from "./openai-overload-support.ts";

// For the tests of the libraries behind the local contention runner: stand-ins
// for Ollama, Latchflo and a Tyr, each on a loopback port of its own; the arms
// of the benchmark pointed at those ports; an identity fixture that mints
// nothing; what a Tyr and Latchflo say about a pool, built from the grant each
// class holds; and a seed's row as the runner builds it.

/** One request a stand-in received. */
export interface Asked {
  method: string;
  /** The path with its query. */
  path: string;
  headers: IncomingHttpHeaders;
  /** The body: parsed when it is JSON, the text when it is not, null when there was none. */
  body: unknown;
}
/** How a stand-in answers one request. With nothing set it is an empty 200. */
export interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  /** A streamed body, written piece by piece. */
  pieces?: readonly (string | Uint8Array)[];
  /** Send the status and headers, and the pieces if there are any, and then nothing. */
  hang?: boolean;
  /** Close the connection without a word. */
  drop?: boolean;
}

/**
 * Starts a stand-in. `answer` decides each response from the request and from
 * how many requests for the same method and path, query apart, came before it.
 */
export async function standIn(t: TestContext, answer: (asked: Asked, index: number) => Reply = () => ({})) {
  const asked: Asked[] = [];
  const counts = new Map<string, number>();
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { text += chunk; });
    request.on("end", () => {
      let body: unknown = text === "" ? null : text;
      try { if (text !== "") body = JSON.parse(text); } catch { /* kept as text */ }
      const entry: Asked = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, body };
      asked.push(entry);
      const route = `${entry.method} ${entry.path.split("?")[0]}`;
      const index = counts.get(route) ?? 0;
      counts.set(route, index + 1);
      const reply = answer(entry, index);
      if (reply.drop) { request.socket.destroy(); return; }
      // No connection is kept, so that a later stand-in on the same port is never reached through an old one.
      response.writeHead(reply.status ?? 200, { connection: "close" });
      for (const piece of reply.pieces ?? []) response.write(piece);
      if (reply.hang) { response.flushHeaders(); return; }
      response.end(reply.json !== undefined ? JSON.stringify(reply.json) : reply.text ?? "");
    });
  });
  const port = await listening(t, server);
  return {
    port, url: `http://127.0.0.1:${port}`, asked,
    /** The requests as "METHOD path". */
    routes: () => asked.map((request) => `${request.method} ${request.path}`),
  };
}

/** A managed arm of the benchmark, with its Tyr at `port`. */
export function armAt(id: "static" | "moflux", port: number): ManagedContentionArm {
  const arm = contentionArm(id);
  assert.ok(arm.managed);
  return { ...arm, port };
}
/** The direct arm, with its server at `port`. */
export function directAt(port: number): DirectContentionArm {
  const arm = contentionArm("direct");
  assert.ok(!arm.managed);
  return { ...arm, port };
}

/** When the made-up credentials were issued. */
export const ISSUED_AT = Date.parse("2026-12-01T09:00:00.000Z");
/**
 * An identity fixture that mints nothing. A token names its identity and how
 * often it has been replaced, a fingerprint likewise, and `calls` lists what
 * was asked of the fixture, in order.
 */
export function fakeIdentity() {
  const calls: string[] = [];
  const replaced: Record<string, number> = { premium: 0, noisy: 0, operator: 0 };
  const stateOf = (name: string): CredentialState => ({
    identity: name, fingerprint: `${name}-fp-${replaced[name]}`, issuedAtMs: ISSUED_AT, issuedAt: new Date(ISSUED_AT).toISOString(),
    expiresAtMs: ISSUED_AT + 3_600_000, expiresAt: new Date(ISSUED_AT + 3_600_000).toISOString(), expiresInMs: 3_000_000, expired: false,
    mintCount: 1 + replaced[name], lastMintReason: replaced[name] === 0 ? "initial" : "forced",
  });
  const tokens: Record<string, string> = {};
  for (const name of Object.keys(replaced)) {
    Object.defineProperty(tokens, name, { enumerable: true, get: () => { calls.push(`token ${name}`); return `${name}-token-${replaced[name]}`; } });
  }
  const fixture: Pick<IdentityFixture, "tokens" | "credentialState" | "refresh" | "tokenTtlSeconds" | "refreshSkewSeconds"> = {
    tokenTtlSeconds: 3600,
    refreshSkewSeconds: 300,
    tokens,
    credentialState(name) { calls.push(`state ${name}`); return stateOf(name); },
    refresh(name, reason) { calls.push(`refresh ${name} ${reason}`); replaced[name] += 1; return stateOf(name); },
  };
  return { fixture, calls, stateOf };
}

/** What a class holds and does, in a Tyr's statistics. Anything left out is the nominal grant with nothing in flight. */
export interface ClassState {
  limits?: Partial<ClassGrant>;
  inFlight?: number;
  inFlightTokens?: number;
  protectedConcurrentInUse?: number;
  borrowedConcurrent?: number;
  borrowedInFlightTokens?: number;
  admitted?: number;
  rejected?: number;
}
/** A pool in a Tyr's /stats: a grant of four, with each class's state. */
export function poolStats(classes: { interactive?: ClassState; batch?: ClassState } = {}, change: Partial<ContentionPoolStats> = {}): ContentionPoolStats {
  const nominal = nominalClassGrant();
  const state = (id: "interactive" | "batch") => ({
    inFlight: 0, inFlightTokens: 0, protectedConcurrentInUse: 0, borrowedConcurrent: 0, borrowedInFlightTokens: 0, admitted: 0, rejected: 0,
    ...classes[id],
    limits: { ...nominal[id], ...classes[id]?.limits },
  });
  return {
    limits: { maxConcurrent: 4 },
    tokenBudget: { budget: 4_000 },
    bulkhead: { inFlight: 0 },
    admissionClasses: { shared: { maxConcurrent: 1 }, classes: { interactive: state("interactive"), batch: state("batch") } },
    ...change,
  };
}
/** A pool between two grants: Tyr holds none and admits nothing. */
export const LEASE_GAP: ContentionPoolStats = { limits: { maxConcurrent: 0 }, tokenBudget: { budget: 0 }, admissionClasses: { classes: {} } };
/** The interactive class with its concurrency floor lent, down to the token slice that is never lent. */
export const LENT: ClassState = { limits: { protectedConcurrent: 0, protectedInFlightTokens: 1_200 } };

/** Latchflo's demand status for a pool: both classes idle with nothing released, unless `change` says otherwise. */
export function demandStatus(change: Record<string, NonNullable<NonNullable<ControllerDemand["classes"]>[number]>> = {}): ControllerDemand {
  return {
    classes: ["interactive", "batch"].map((admissionClass) => ({
      admissionClass,
      demand: { state: "idle", stateSince: "2026-12-01T09:59:00.000Z", receivedAt: "2026-12-01T09:59:59.000Z", recentAdmissions: 0, recentRejections: 0 },
      released: { protectedConcurrent: 0, protectedInFlightTokens: 0 },
      restorationPending: false,
      ...change[admissionClass],
    })),
  };
}

/** The message a call fails with. */
export async function message(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (error) { assert.ok(error instanceof Error); return error.message; }
  return assert.fail("expected a rejection");
}

/**
 * Lets a mocked clock run until the call settles: `stepMs` at a time, with the
 * work that became ready done in between. The test has enabled `t.mock.timers`
 * for Date and setTimeout, and nothing the call awaits may need a real socket.
 */
export async function onMockClock<Value>(t: TestContext, call: Promise<Value>, stepMs = 50): Promise<Value> {
  let settled = false;
  const watched = call.finally(() => { settled = true; });
  // The rejection is the caller's to handle, when it awaits what this returns.
  watched.catch(() => {});
  for (let steps = 0; !settled; steps += 1) {
    assert.ok(steps < 10_000, "the call did not settle on the mocked clock");
    for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
    if (!settled) t.mock.timers.tick(stepMs);
  }
  return watched;
}

// ── a seed's row ─────────────────────────────────────────────────────

/** What Tyr reports of restoration for a pool since 0.30.0. */
export const RESTORATION = { tyr: { restoration: {
  admissionSlots: { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: {}, released: 2, releasedByCause: { deadline: 2 } },
  upstreamCapacity: { releaseMechanism: "abort_signal", enforceability: "unverified", cancellationRequested: 1, activeAccountingHolds: 0 },
} } };
/** Latchflo's gauges for what it withholds from lending, for both managed arms' pools. */
export const METRICS = [
  'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="interactive",pool="local-moflux"} 1200',
  'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="interactive",pool="local-static"} 2400',
  'latchflo_admission_class_unlent_protected_concurrent{admission_class="interactive",pool="local-moflux"} 1',
  "",
].join("\n");

/** A lending arm's samples on a run where the interactive floor was lent at 30 s and came back within 250 ms of being asked for at 60 s. */
export const LENDING_SAMPLES: readonly ManagedSample[] = [
  sampleAt(0),
  sampleAt(30_000, { interactive: LENT_FLOOR, batch: { inFlight: 3, borrowedConcurrent: 2 } }),
  sampleAt(60_000, { interactive: { ...LENT_FLOOR, recentRejections: 1, demandState: "demanding" }, batch: { inFlight: 3, borrowedConcurrent: 2 } }),
  sampleAt(60_250, { interactive: { inFlight: 1, demandState: "demanding" }, batch: { inFlight: 1 } }),
];

/** What the control plane says about a managed arm's run: one handoff, committed after its drain grant was acknowledged. */
export function controlPlaneEvidence(arm: ManagedContentionArm) {
  const eventWindow: { limit: 1000; returned: number; earliestEventAt: string | null; latestEventAt: string | null; startedAt: string; completeForArm: boolean } =
    { limit: 1000, returned: 3, earliestEventAt: at(60_000), latestEventAt: at(60_080), startedAt: at(0), completeForArm: true };
  return {
    pool: arm.pool,
    restorationClaim: contentionRestorationClaim(arm.id),
    tyrRestoration: summarizeTyrRestoration({ statsByPool: { [arm.pool]: RESTORATION }, tyrVersion: TYR_VERSION }),
    latchfloEpisodes: summarizeLatchfloRestorationEpisodes({ episodes: [], latchfloVersion: LATCHFLO_VERSION }),
    unlentGauges: summarizeUnlentFloorGauges({ metricsTexts: [METRICS], latchfloVersion: LATCHFLO_VERSION, pools: [arm.pool] }),
    deadlineCost: summarizeBorrowedDeadlineCost(loadSummary()),
    handoff: summarizeClassHandoffSafety(handoffEvents("h1", arm.pool, 60_000), arm.pool, { eventWindow, startedAtMs: RUN_START }),
  };
}

/** How each arm's load went on a seed that supports both hypotheses: the direct arm's interactive requests queued, and the static arm refused batch work. */
const SEED_LOADS: Record<string, LoadChange> = {
  direct: { ttftContention: 6_000, goodputContention: 0.1, borrowCompleted: 4 },
  static: { ttftContention: 500, goodputContention: 0.25, borrowCompleted: 2 },
  moflux: { ttftContention: 300, goodputContention: 0.3, borrowCompleted: 6 },
};

/**
 * A seed's row, built the way the runner builds one: each arm's entry from its
 * load summary, the managed arms' evidence from their samples and control
 * plane, the comparison, and the seed's proof. `moflux` changes how the lending
 * arm's load went, and a seed whose lending arm was slow does not pass.
 */
export async function seedRow(seed: number, { moflux = {}, order = ["direct", "static", "moflux"] }: { moflux?: LoadChange; order?: readonly string[] } = {}): Promise<SeedRow> {
  const trace = buildTrace({ ...CONTENTION_WORKLOAD, seed });
  const loads: Record<string, LoadChange> = { ...SEED_LOADS, moflux: { ...SEED_LOADS.moflux, ...moflux } };
  const arms: SeedRow["arms"] = {};
  const evidence: SeedRow["evidence"] = {};
  for (const id of order) {
    const arm = contentionArm(id);
    const loadgenSummary = loadSummary(loads[id]);
    const samples = arm.managed && arm.lending ? LENDING_SAMPLES : [sampleAt(0), sampleAt(60_000)];
    arms[id] = armResult({
      arm, loadgenSummary, trace, startingGrant: arm.managed ? samples[0] : null, warmup: [{ latencyMs: 100 }, { latencyMs: 300 }], warmupRequestsPerClass: 5,
      runtimeResetAfterCensoredDrain: false, sampled: { samples: arm.managed ? samples : [], errors: [] },
    });
    if (arm.managed) {
      evidence[id] = (await managedArmEvidence({
        arm, sampled: { samples, provenanceSamples: [] }, startedAt: RUN_START, trace, loadgenSummary, workload: CONTENTION_WORKLOAD,
        collectControlPlaneEvidence: async (managed) => controlPlaneEvidence(managed),
      })).armEvidence;
    }
  }
  const comparison = compareLocalContention(arms);
  const proof = localContentionSeedProof({
    comparison, arms, lending: evidence.moflux.lending, invariants: evidence.moflux.invariants, handoff: evidence.moflux.handoff,
    unlentGauges: evidence.moflux.unlentGauges ?? null, warmupRequestsPerClass: 5,
  });
  return { seed, order, comparison, arms, evidence, proof };
}
