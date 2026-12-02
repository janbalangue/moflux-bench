import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { TestContext } from "node:test";
import { LATCHFLO_VERSION, TYR_VERSION } from "../demo/env-lib.ts";
import { restorationEnforceabilityVerdict, summarizeBorrowedDeadlineCost } from "../demo/restoration-enforceability-lib.ts";
import { summarizeLatchfloRestorationEpisodes, summarizeTyrRestoration, summarizeUnlentFloorGauges } from "../demo/restoration-evidence-lib.ts";
import type { AdaptiveClassHandoff, AdaptiveLendingSummary, ClassGrantLimits } from "../demo/tenant-fairness-evidence-lib.ts";
import { TENANT_FAIRNESS_POLICY, tenantClassRestorationClaim, tenantFairnessProof } from "../demo/tenant-fairness-lib.ts";
import type { TenantFairnessComparison } from "../demo/tenant-fairness-lib.ts";
import type { LadderRow } from "../demo/tenant-fairness-observation-lib.ts";
import type { ClassGrantsPolicy, TenantSeedRow } from "../demo/tenant-fairness-run-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";

// For the tests of the tenant-fairness libraries: stand-ins for Latchflo and the Tyr replicas of the fleet, each on a
// port of its own, which a test changes as it goes and reads back; and the rows of a sweep, made up so that every
// median and total can be read off the seed.

export const ADMIN_TOKEN = "admin-token";
export const REPLICAS = 4;

/** A class policy's limits as one of `split` replicas holds them. */
export function replicaLimits(policy: "ceilings" | "protected" | "adaptive" | "unlent", split = REPLICAS): Record<string, ClassGrantLimits> {
  return Object.fromEntries(Object.entries(TENANT_FAIRNESS_POLICY.classPolicies[policy]).map(([id, limits]): [string, ClassGrantLimits] => [id, {
    protectedConcurrent: (limits.globalProtectedConcurrent ?? 0) / split,
    maxConcurrent: limits.globalMaxConcurrent / split,
    protectedInFlightTokens: (limits.globalProtectedInFlightTokens ?? 0) / split,
    maxInFlightTokens: limits.globalMaxInFlightTokens / split,
  }]));
}
/** The same limits with every protected floor lent out: what the adaptive pool's replicas hold while the noisy tenant is idle. */
export function lentLimits(split = REPLICAS): Record<string, ClassGrantLimits> {
  return Object.fromEntries(Object.entries(replicaLimits("adaptive", split)).map(([id, limits]): [string, ClassGrantLimits] => [id, { ...limits, protectedConcurrent: 0, protectedInFlightTokens: 0 }]));
}
/** A pool in a replica's /stats: a grant it can use, with the class limits given. */
export const poolStats = (classes?: Record<string, ClassGrantLimits>) => ({
  limits: { maxConcurrent: 8 },
  tokenBudget: { budget: 16_000 },
  ...(classes === undefined ? {} : { admissionClasses: { classes: Object.fromEntries(Object.entries(classes).map(([id, limits]) => [id, { limits }])) } }),
});
/** The restoration block Tyr reports for a pool since 0.30.0. */
export const restorationStats = (released: number, deadlines: Record<string, number> = {}) => ({
  tyr: {
    restoration: {
      admissionSlots: { releaseMechanism: "deadline_abandonment", enforceability: "enforced", configuredDeadlinesMs: deadlines, released, releasedByCause: released > 0 ? { deadline: released } : {} },
      upstreamCapacity: { releaseMechanism: "abort_signal", enforceability: "unverified", cancellationRequested: released, activeAccountingHolds: 0 },
    },
  },
});

/** Latchflo's demand status for the adaptive pool, with the noisy class's floor lent, asked back, or back. */
export function demandStatus(phase: "lent" | "pending" | "restored") {
  const floor = (protectedConcurrent: number, protectedInFlightTokens: number) => ({ protectedConcurrent, protectedInFlightTokens });
  const noisyBack = phase === "restored";
  return {
    pool: "sim-adaptive",
    enabled: true,
    floorRestorationDeadline: phase === "pending" ? "2026-12-01T00:04:00.000Z" : null,
    classes: [
      {
        admissionClass: "noisy",
        demand: { state: phase === "lent" ? "idle" : "demanding", inFlight: phase === "lent" ? 0 : 3, recentAdmissions: phase === "lent" ? 0 : 5, recentRejections: phase === "pending" ? 2 : 0 },
        nominal: floor(4, 36_000),
        active: noisyBack ? floor(4, 36_000) : floor(0, 0),
        released: phase === "lent" ? floor(4, 36_000) : floor(0, 0),
        restorationPending: phase === "pending",
        // A field the samples do not keep.
        lastReportAt: "2026-12-01T00:00:00.000Z",
      },
      {
        admissionClass: "premium",
        demand: { state: "idle", inFlight: 0, recentAdmissions: 0, recentRejections: 0 },
        nominal: floor(4, 8000),
        active: floor(0, 0),
        released: floor(4, 8000),
        restorationPending: false,
      },
    ],
  };
}

/** One request a stand-in received. */
export interface Asked {
  /** "latchflo", or "tyr-1" to "tyr-4". */
  to: string;
  method: string;
  /** The path with its query. */
  path: string;
  authorization: string | undefined;
  identityToken: string | undefined;
  contentType: string | undefined;
  /** The body, parsed when it is JSON. */
  body: unknown;
}

/** What the stand-ins answer. Every field can be changed while they run. */
export interface FleetAnswers {
  /** Latchflo's /readyz status. */
  latchfloReady: number;
  /** The pools Latchflo has. A PUT for another one is a 404, and a POST adds one. */
  pools: Set<string>;
  /** A status every PUT gets, whatever the pool. */
  updateStatus: number | null;
  /** The status and text of a POST that fails. */
  createFailure: { status: number; text: string } | null;
  /** The agents Latchflo lists, given how often it has been asked. */
  agents: (call: number) => unknown;
  /** The adaptive pool's demand status. An Error makes the request fail with a 500. */
  status: unknown;
  events: readonly ControllerEvent[] | null;
  grants: readonly HandoffGrant[] | null;
  /** Latchflo's metrics text. Null makes the scrape fail. */
  metrics: string | null;
  /** Restoration episodes by protected pool. A pool that is left out is a 404. */
  episodes: Record<string, unknown>;
  /** Each replica's /healthz status, and its /readyz status. */
  tyrHealth: number[];
  tyrReady: number[];
  /** Each replica's /stats status. */
  tyrStatsStatus: number[];
  /** Each replica's pools by name, given the replica's index. */
  tyrPools: (index: number) => Record<string, unknown>;
}

/** The stand-ins of one test: where they are, what they answer and what they were asked. */
export interface FleetStandIn {
  latchfloUrl: string;
  tyrPorts: number[];
  answers: FleetAnswers;
  /** Every request, in the order it arrived. */
  asked: Asked[];
  /** The requests as "to METHOD path", without those a filter leaves out. */
  routes(keep?: (request: Asked) => boolean): string[];
}

const capabilities = { admissionClasses: true, admissionClassDemand: true, admissionClassOccupancyAck: true };
/** The agents a ready fleet lists: one a replica, each with the three capabilities the runner requires. */
export const agents = (count = REPLICAS, change: (index: number) => object = () => ({})) =>
  Array.from({ length: count }, (_, index) => ({ instanceId: `tyr-r${index + 1}`, capabilities: { ...capabilities, ...change(index) } }));

/** Listens on a port of its own and returns it. The server is closed, with whatever is still connected to it, when the test ends. */
export async function listening(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

/** Starts the stand-ins: a Latchflo with no pools yet, and replicas that are ready and hold every class grant the policy expects, the adaptive pool's floors lent. */
export async function standInFleet(t: TestContext, replicas = REPLICAS): Promise<FleetStandIn> {
  const asked: Asked[] = [];
  const answers: FleetAnswers = {
    latchfloReady: 200,
    pools: new Set(),
    updateStatus: null,
    createFailure: null,
    agents: () => ({ agents: agents(replicas) }),
    status: demandStatus("lent"),
    events: [],
    grants: [],
    metrics: "",
    episodes: {},
    tyrHealth: Array.from({ length: replicas }, () => 200),
    tyrReady: Array.from({ length: replicas }, () => 200),
    tyrStatsStatus: Array.from({ length: replicas }, () => 200),
    tyrPools: () => ({
      "sim-shared": poolStats(),
      "sim-ceilings": poolStats(replicaLimits("ceilings", replicas)),
      "sim-protected": poolStats(replicaLimits("protected", replicas)),
      "sim-adaptive": poolStats(lentLimits(replicas)),
    }),
  };
  const received = (to: string, request: IncomingMessage) => new Promise<Asked>((resolve) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { text += chunk; });
    request.on("end", () => {
      let body: unknown = text === "" ? undefined : text;
      try { if (text !== "") body = JSON.parse(text); } catch { /* kept as text */ }
      const header = (name: string) => { const value = request.headers[name]; return Array.isArray(value) ? value.join(",") : value; };
      const entry = { to, method: request.method ?? "", path: request.url ?? "", authorization: header("authorization"), identityToken: header("x-tyr-identity-token"), contentType: header("content-type"), body };
      asked.push(entry);
      resolve(entry);
    });
  });
  // No connection is kept, so that a later test's stand-in on the same port is never reached through an old one.
  const json = (response: ServerResponse, status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body)); };
  const text = (response: ServerResponse, status: number, body: string) => { response.writeHead(status, { "content-type": "text/plain", connection: "close" }).end(body); };
  let agentCalls = 0;

  const latchflo = createServer(async (request, response) => {
    const { method, path, body } = await received("latchflo", request);
    const url = new URL(path, "http://stand-in");
    const route = `${method} ${url.pathname}`;
    if (route === "GET /readyz") return json(response, answers.latchfloReady, {});
    const pool = /^\/v1\/pools\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === "PUT" && pool !== undefined) {
      const status = answers.updateStatus ?? (answers.pools.has(pool) ? 200 : 404);
      return status === 200 ? json(response, 200, { name: pool }) : text(response, status, "no such pool");
    }
    if (route === "POST /v1/pools") {
      if (answers.createFailure) return text(response, answers.createFailure.status, answers.createFailure.text);
      if (typeof body === "object" && body !== null && "name" in body) answers.pools.add(String(body.name));
      return json(response, 201, { created: true });
    }
    if (route === "GET /v1/agents") { agentCalls += 1; return json(response, 200, answers.agents(agentCalls)); }
    if (method === "POST" && /^\/v1\/pools\/[^/]+\/rebalance$/.test(url.pathname)) return json(response, 202, { accepted: true });
    if (route === "GET /v1/admission-class-demand") return answers.status instanceof Error ? text(response, 500, answers.status.message) : json(response, 200, { status: answers.status });
    if (route === "GET /v1/events") return json(response, 200, { events: answers.events });
    if (route === "GET /v1/grants") return json(response, 200, { grants: answers.grants });
    if (route === "GET /metrics") return answers.metrics === null ? text(response, 500, "no metrics") : text(response, 200, answers.metrics);
    if (route === "GET /v1/restoration-episodes") {
      const episodes = answers.episodes[url.searchParams.get("protectedPool") ?? ""];
      return episodes === undefined ? text(response, 404, "not found") : json(response, 200, { restorationEpisodes: episodes });
    }
    return text(response, 404, "the stand-in has no such route");
  });
  const tyr = Array.from({ length: replicas }, (_, index) => createServer(async (request, response) => {
    const { method, path } = await received(`tyr-${index + 1}`, request);
    const route = `${method} ${path}`;
    if (route === "GET /healthz") return json(response, answers.tyrHealth[index], {});
    if (route === "GET /readyz") return json(response, answers.tyrReady[index], {});
    if (route === "GET /stats") return answers.tyrStatsStatus[index] === 200 ? json(response, 200, answers.tyrPools(index)) : text(response, answers.tyrStatsStatus[index], "refused");
    return text(response, 404, "the stand-in has no such route");
  }));

  const latchfloUrl = `http://127.0.0.1:${await listening(t, latchflo)}`;
  const tyrPorts: number[] = [];
  for (const server of tyr) tyrPorts.push(await listening(t, server));
  return { latchfloUrl, tyrPorts, answers, asked, routes: (keep = () => true) => asked.filter(keep).map((request) => `${request.to} ${request.method} ${request.path}`) };
}

// ── a sweep's rows ──────────────────────────────────────────────────────

const perArm = <Value>(build: (arm: string, index: number) => Value) => ({ shared: build("shared", 0), ceilings: build("ceilings", 1), protected: build("protected", 2), adaptive: build("adaptive", 3) });
const PREMIUM_SUCCESS_PERCENT = [50, 70, 90, 95];

/**
 * A seed's four arms compared. Every value follows from the seed and the arm, so a median over seeds can be read off:
 * premium success is 50, 70, 90 and 95 percent plus the seed, premium goodput the arm's position plus a tenth of the seed.
 */
export function comparisonOf(seed: number, upstream429s = { shared: 0, ceilings: 0, protected: 0, adaptive: 0 }): TenantFairnessComparison {
  return {
    traceHashMatches: true,
    upstream429s,
    premium: {
      ...perArm((arm, index) => ({
        successRate: (PREMIUM_SUCCESS_PERCENT[index] + seed) / 100,
        contendedCompleted: 40 + index,
        contendedGoodputRps: (10 * (index + 1) + seed) / 10,
        contendedTtftP95Ms: 4000 - 1000 * index,
        classifiedResponses: arm === "shared" ? 0 : 60,
      })),
      protectedVsSharedTtftRatio: 0.5,
      protectedVsCeilingsTtftRatio: (60 + seed) / 100,
      protectedVsCeilingsGoodputRatio: 1.25,
      adaptiveVsProtectedTtftRatio: seed === 2 ? null : (80 + seed) / 100,
      adaptiveVsProtectedGoodputRatio: (110 + seed) / 100,
      adaptiveVsSharedGoodputRatio: 3 + seed,
    },
    noisy: perArm((arm, index) => ({
      successRate: (30 + 10 * index) / 100,
      contendedCompleted: 10 * (index + 1) + seed,
      contendedGoodputRps: 0.5 + index,
      localRejects: arm === "shared" ? 0 : 5 * index + seed,
      classifiedResponses: arm === "shared" ? 0 : 20,
    })),
  };
}

/** The adaptive arm's lending as a seed's samples summarize it: lent from the start, asked back at 5.5 s, back a second and a tenth of the seed later. */
export const lendingOf = (seed: number, change: Partial<AdaptiveLendingSummary> = {}): AdaptiveLendingSummary => ({
  sampleCount: 40 + seed, noisyFloorLent: true, noisyDemandObservedAfterLending: true, noisyRestorationPendingObserved: true, noisyFloorRestored: true,
  hardCeilingsPreservedWhileLent: true, hardCeilingsPreservedAfterRestoration: true, lentAtMs: 0, demandObservedAtMs: 5500, restorationPendingAtMs: 5500,
  restoredAtMs: 6500 + 100 * seed, restorationLatencyMs: 1000 + 100 * seed, ...change,
});

/** The class handoff that brought the floor back, committed well before the lease would have run out. */
export const handoffOf = (seed: number, change: Partial<AdaptiveClassHandoff> = {}): AdaptiveClassHandoff => ({
  handoffPrepared: true, handoffId: `handoff-${seed}`, restorationTargetMatchesNominal: true, drainGrantCount: 4, appliedDrainAckCount: 4, allDrainAcksApplied: true,
  handoffCommitted: true, handoffAborted: false, preparedAtMs: 1_005_600, commitAtMs: 1_006_200, preparedOffsetMs: 5600, commitOffsetMs: 6200, sourceGrantCount: 4,
  fallbackDeadlineMs: 1_240_000, leaseAvoidedMs: 230_000 + seed, committedBeforeLeaseExpiry: true, ...change,
});

/** Latchflo's unlent gauges for the two ladder pools. */
export const UNLENT_METRICS = [
  'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="noisy",pool="sim-unlent"} 18000',
  'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="premium",pool="sim-unlent"} 4000',
  'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="noisy",pool="sim-deadline"} 18000',
  'latchflo_admission_class_unlent_protected_in_flight_tokens{admission_class="premium",pool="sim-deadline"} 4000',
  "",
].join("\n");
/** A restoration episode as Latchflo reports one since 0.15.0. */
export const episode = (durationMs: number) => ({
  resources: {
    admissionSlots: { releaseMechanism: "lease_safe_handoff", enforceability: "objective", sloMs: 15_000, target: 4, unlent: 0 },
    upstreamCapacity: { releaseMechanism: "unlent_floor", enforceability: "unlent_floor", sloMs: 15_000, target: 22_000, unlent: 11_000 },
  },
  resourceSloViolatedAt: null,
  durationMs,
});
/** A ladder arm's load summary, as far as the deadline's cost reads it: `shed` interactive requests lost their borrowed slot. */
export const ladderArmSummary = (shed: number) => ({
  classes: {
    interactive: {
      borrowedDeadlineAbandoned: shed, success: 100 - shed, logical: 100,
      borrowedDeadlineSnapshots: Array.from({ length: shed }, () => ({ admissionClass: "premium", deadlineMs: 2500, upstreamReclamation: "unverified", localSlotReleased: true, outcome: "stream_destroyed" })),
    },
    batch: { borrowedDeadlineAbandoned: 0, success: 30, logical: 60, borrowedDeadlineSnapshots: [] },
  },
});
/** Each replica's restoration block for a ladder pool: the first replica released `shed` slots, the others none. */
export const ladderPoolStats = (key: "unlent" | "deadline", shed: number, index: number) =>
  ({ ...poolStats(replicaLimits("unlent")), ...restorationStats(index === 0 ? shed : 0, key === "deadline" ? { premium: 2500 } : {}) });

/** One arm of a seed's restoration ladder, summarized the way the runner summarizes it, from the made-up evidence above. */
export function ladderRowOf(key: "unlent" | "deadline", shed: number): LadderRow {
  const pool = `sim-${key}`;
  const tyrRestoration = summarizeTyrRestoration({
    statsByPool: Object.fromEntries(Array.from({ length: REPLICAS }, (_, index) => [`${pool}@r${index + 1}`, ladderPoolStats(key, shed, index)])),
    tyrVersion: TYR_VERSION,
  });
  const unlentGauges = summarizeUnlentFloorGauges({ metricsTexts: [UNLENT_METRICS], latchfloVersion: LATCHFLO_VERSION, pools: [pool] });
  const latchfloEpisodes = summarizeLatchfloRestorationEpisodes({ episodes: [episode(869), episode(902)], latchfloVersion: LATCHFLO_VERSION });
  const deadlineCost = summarizeBorrowedDeadlineCost(ladderArmSummary(shed));
  return {
    pool, tyrRestoration, latchfloEpisodes, unlentGauges, deadlineCost,
    verdict: restorationEnforceabilityVerdict({
      arm: key === "unlent" ? "moflux-unlent-token-floor" : "moflux-unlent-plus-slot-deadline",
      restorationClaim: tenantClassRestorationClaim("unlent"), tyrRestoration, latchfloEpisodes, unlentGauges, deadlineCost,
    }),
  };
}

/** One seed's row. With `ladder`, the seed also ran the restoration ladder, and its deadline arm shed ten requests and the seed. */
export function seedRow(seed: number, { ladder = false, comparison = comparisonOf(seed), lending = lendingOf(seed), handoff = handoffOf(seed) }: {
  ladder?: boolean; comparison?: TenantFairnessComparison; lending?: AdaptiveLendingSummary; handoff?: AdaptiveClassHandoff;
} = {}): TenantSeedRow {
  return {
    seed, comparison, adaptiveLending: lending, adaptiveHandoff: handoff, proof: tenantFairnessProof(comparison, lending, handoff),
    ...(ladder ? { restorationLadder: { unlent: ladderRowOf("unlent", 0), deadline: ladderRowOf("deadline", 10 + seed) } } : {}),
  };
}

/** The class grants a fleet holds, as a sweep records them: each policy's limits over the whole pool. */
export const classGrants = (): ClassGrantsPolicy => ({
  ceilings: replicaLimits("ceilings", 1),
  protected: replicaLimits("protected", 1),
  adaptive: lentLimits(1),
  adaptiveDemandPolicy: TENANT_FAIRNESS_POLICY.adaptive,
});
