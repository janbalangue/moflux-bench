/**
 * tenant-fairness-observation-lib.ts — what the tenant-fairness runner watches
 * and collects around its arms: the adaptive arm's lending samples from
 * before the workload until the noisy floor is back, the class handoff that
 * brought it back, and the restoration ladder's evidence.
 */
import { LATCHFLO_VERSION, TYR_VERSION } from "./env-lib.ts";
import { fetchWithTimeout, sleep } from "./host-process-lib.ts";
import {
  restorationEnforceabilityVerdict,
  summarizeBorrowedDeadlineCost,
} from "./restoration-enforceability-lib.ts";
import type { BorrowedDeadlineCost } from "./restoration-enforceability-lib.ts";
import {
  summarizeLatchfloRestorationEpisodes,
  summarizeTyrRestoration,
  summarizeUnlentFloorGauges,
} from "./restoration-evidence-lib.ts";
import type {
  LatchfloEpisodesSummary,
  LatchfloRestorationEpisode,
  TyrRestorationSummary,
  UnlentFloorGauges,
} from "./restoration-evidence-lib.ts";
import {
  aggregateAdmissionClassGrants,
  summarizeAdaptiveClassHandoff,
  summarizeAdaptiveLendingSamples,
} from "./tenant-fairness-evidence-lib.ts";
import { classGrantRows, jsonRequest } from "./tenant-fairness-fleet-lib.ts";
import type { TyrPoolSnapshot, TyrStats } from "./tenant-fairness-fleet-lib.ts";
import { TENANT_FAIRNESS_POLICY, tenantClassRestorationClaim } from "./tenant-fairness-lib.ts";
import type { TenantFairnessPolicy } from "./tenant-fairness-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";

/** A protected floor in Latchflo's demand status. */
type FloorStatus = { protectedConcurrent?: unknown; protectedInFlightTokens?: unknown } | null;

/** Latchflo's demand status for a pool, as far as a sample keeps it. */
export interface DemandStatus {
  pool?: string | null;
  enabled?: unknown;
  floorRestorationDeadline?: unknown;
  classes?: ({
    admissionClass?: string | null;
    demand?: { state?: string | null; inFlight?: unknown; recentAdmissions?: unknown; recentRejections?: unknown } | null;
    nominal?: FloorStatus;
    active?: FloorStatus;
    released?: FloorStatus;
    restorationPending?: unknown;
  } | null | undefined)[] | null;
}

/** What the deadline's cost reads of an arm's load summary. */
type DeadlineCostInput = Parameters<typeof summarizeBorrowedDeadlineCost>[0];

/** One arm of a seed's restoration ladder: what Tyr, Latchflo and the load generator each recorded, and the verdict. */
export interface LadderRow {
  pool: string;
  tyrRestoration: TyrRestorationSummary;
  latchfloEpisodes: LatchfloEpisodesSummary;
  unlentGauges: Readonly<UnlentFloorGauges>;
  deadlineCost: Readonly<BorrowedDeadlineCost>;
  verdict: ReturnType<typeof restorationEnforceabilityVerdict>;
}

/** Latchflo's demand status for the adaptive pool, cut down to what a lending sample keeps. */
export function compactAdaptiveStatus(status: DemandStatus | null | undefined) {
  if (!status || typeof status !== "object") return null;
  return {
    pool: status.pool ?? "sim-adaptive",
    enabled: status.enabled === true,
    floorRestorationDeadline: status.floorRestorationDeadline ?? null,
    classes: Array.isArray(status.classes)
      ? status.classes.map((entry) => ({
          admissionClass: entry?.admissionClass ?? "",
          demand: {
            state: entry?.demand?.state ?? "unknown",
            inFlight: Number(entry?.demand?.inFlight ?? 0),
            recentAdmissions: Number(entry?.demand?.recentAdmissions ?? 0),
            recentRejections: Number(entry?.demand?.recentRejections ?? 0),
          },
          nominal: {
            protectedConcurrent: Number(entry?.nominal?.protectedConcurrent ?? 0),
            protectedInFlightTokens: Number(entry?.nominal?.protectedInFlightTokens ?? 0),
          },
          active: {
            protectedConcurrent: Number(entry?.active?.protectedConcurrent ?? 0),
            protectedInFlightTokens: Number(entry?.active?.protectedInFlightTokens ?? 0),
          },
          released: {
            protectedConcurrent: Number(entry?.released?.protectedConcurrent ?? 0),
            protectedInFlightTokens: Number(entry?.released?.protectedInFlightTokens ?? 0),
          },
          restorationPending: entry?.restorationPending === true,
        }))
      : [],
  };
}

/** Where the fleet is, how long an arm's workload lasts, and how the adaptive arm is sampled. */
export interface TenantObservationOptions {
  /** Latchflo's address. */
  latchfloUrl: string;
  /** Reads every replica's statistics: the fleet's `readTyrStats`. */
  readTyrStats: () => Promise<TyrStats[]>;
  /** How long an arm's workload lasts. */
  durationMs: number;
  /** How often the adaptive arm is sampled, for how long after its workload, and how long the floor is waited for. The policy's, unless given. */
  adaptive?: Pick<TenantFairnessPolicy["adaptive"], "observeIntervalMs" | "postRunObserveMs" | "restorationObserveTimeoutMs">;
}

/** The runner's watch on the adaptive arm, and what it collects once the arms have run. */
export function tenantObservation({ latchfloUrl, readTyrStats, durationMs, adaptive = TENANT_FAIRNESS_POLICY.adaptive }: TenantObservationOptions) {
  /** One reading of the adaptive pool: Latchflo's demand status, and the class limits the replicas have applied. */
  type LendingSampleRead = Awaited<ReturnType<typeof readAdaptiveLendingSample>>;
  /** A reading, or the error that stood in for one. */
  type LendingReading = LendingSampleRead | { offsetMs: number; error: string };
  /** The adaptive arm's readings and what they add up to. */
  type LendingObservation = Awaited<ReturnType<typeof observeAdaptiveLending>>;

  async function readAdaptiveLendingSample(adminToken: string, startedAt = Date.now()) {
    const offsetMs = Date.now() - startedAt;
    const [controller, stats] = await Promise.all([
      jsonRequest<{ status?: DemandStatus | null }>(
        `${latchfloUrl}/v1/admission-class-demand?pool=sim-adaptive`,
        { token: adminToken },
      ),
      readTyrStats(),
    ]);
    const applied = aggregateAdmissionClassGrants(
      classGrantRows(stats, "sim-adaptive"),
      "sim-adaptive",
    );
    return {
      offsetMs,
      observedAtMs: Date.now(),
      controller: compactAdaptiveStatus(controller.body?.status),
      applied,
    };
  }

  async function waitForAdaptiveNoisyFloorLent(adminToken: string, timeoutMs = 15_000) {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let last: LendingSampleRead | { error: string } | null = null;
    while (Date.now() <= deadline) {
      await jsonRequest(`${latchfloUrl}/v1/pools/sim-adaptive/rebalance`, {
        method: "POST", token: adminToken, allowed: [200, 202],
      }).catch(() => null);
      try {
        last = await readAdaptiveLendingSample(adminToken, startedAt);
        if (summarizeAdaptiveLendingSamples([last]).noisyFloorLent) return last;
      } catch (error) {
        last = { error: error instanceof Error ? error.message : String(error) };
      }
      await sleep(250);
    }
    throw new Error(
      `timed out waiting for sim-adaptive noisy floor to be lent before workload start: ${JSON.stringify(last)}`,
    );
  }

  async function observeAdaptiveLending(adminToken: string, startedAt: number, initialSample: LendingSampleRead | null = null) {
    const samples: LendingReading[] = initialSample === null ? [] : [{ ...initialSample, offsetMs: 0 }];
    const intervalMs = adaptive.observeIntervalMs;
    const deadline = startedAt + durationMs +
      adaptive.postRunObserveMs;
    while (Date.now() <= deadline) {
      try {
        samples.push(await readAdaptiveLendingSample(adminToken, startedAt));
      } catch (error) {
        samples.push({
          offsetMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await sleep(intervalMs);
    }
    return {
      summary: summarizeAdaptiveLendingSamples(samples),
      samples,
    };
  }

  async function waitForAdaptiveNoisyFloorRestored(adminToken: string, startedAt: number, observation: LendingObservation) {
    const samples = [...observation.samples];
    let summary = summarizeAdaptiveLendingSamples(samples);
    if (summary.noisyFloorRestored) {
      return { ...observation, summary, restorationWaitTimedOut: false, postRunRestorationWaitMs: 0 };
    }

    const waitStartedAt = Date.now();
    const deadline = waitStartedAt + adaptive.restorationObserveTimeoutMs;
    const intervalMs = adaptive.observeIntervalMs;
    while (Date.now() <= deadline && !summary.noisyFloorRestored) {
      await jsonRequest(`${latchfloUrl}/v1/pools/sim-adaptive/rebalance`, {
        method: "POST", token: adminToken, allowed: [200, 202],
      }).catch(() => null);
      try {
        samples.push(await readAdaptiveLendingSample(adminToken, startedAt));
      } catch (error) {
        samples.push({
          offsetMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      summary = summarizeAdaptiveLendingSamples(samples);
      if (summary.noisyFloorRestored) break;
      await sleep(intervalMs);
    }
    return {
      summary,
      samples,
      restorationWaitTimedOut: !summary.noisyFloorRestored,
      postRunRestorationWaitMs: Date.now() - waitStartedAt,
    };
  }

  async function collectAdaptiveClassHandoff(adminToken: string, startedAt: number) {
    await jsonRequest(`${latchfloUrl}/v1/pools/sim-adaptive/rebalance`, {
      method: "POST", token: adminToken, allowed: [200, 202],
    }).catch(() => null);
    await sleep(100);
    const [eventsResponse, grantsResponse] = await Promise.all([
      jsonRequest<{ events?: ControllerEvent[] | null }>(`${latchfloUrl}/v1/events?limit=1000`, { token: adminToken }),
      jsonRequest<{ grants?: HandoffGrant[] | null }>(`${latchfloUrl}/v1/grants?pool=sim-adaptive&limit=1000`, { token: adminToken }),
    ]);
    const events = Array.isArray(eventsResponse.body?.events) ? eventsResponse.body.events : [];
    const grants = Array.isArray(grantsResponse.body?.grants) ? grantsResponse.body.grants : [];
    const summary = summarizeAdaptiveClassHandoff(events, grants, startedAt);
    const handoffEvents = events.filter((event) =>
      event?.payload?.handoffId === summary.handoffId ||
      (event?.entityId === "sim-adaptive" && String(event?.type ?? "").startsWith("admission_class.handoff_")),
    );
    const relevantGrantIds = new Set(
      handoffEvents.flatMap((event) =>
        Array.isArray(event?.payload?.grants)
          ? event.payload.grants.flatMap((entry) => [entry?.grantId, entry?.fromGrantId].filter(Boolean))
          : [event?.entityId].filter(Boolean),
      ),
    );
    return {
      summary,
      events: handoffEvents,
      grants: grants.filter((grant) => relevantGrantIds.has(grant?.grantId)),
    };
  }

  /**
   * Collects the evidence for one seed's restoration-enforceability ladder.
   *
   * Three independent sources, deliberately: Tyr's `/stats` says which slots it
   * took back and why, Latchflo's episodes and gauges say what it withheld and
   * whether each resource met its own objective, and the load generator says
   * what the caller lost. A verdict built from only the controller's side would
   * report an enforced restoration without ever pricing it.
   */
  async function collectRestorationLadder(adminToken: string, arms: Readonly<Record<string, DeadlineCostInput>>) {
    const statsRows = await readTyrStats();
    const metrics = await fetchWithTimeout(
      `${latchfloUrl}/metrics`,
      { headers: { authorization: `Bearer ${adminToken}` } },
      3000,
    ).then((response) => (response.ok ? response.text() : ""), () => "");
    // Latchflo filters restoration episodes by protected pool server-side, which
    // is what keeps one arm's evidence out of the other's summary.
    const episodesForPool = async (pool: string) => {
      const response = await jsonRequest<{ restorationEpisodes?: LatchfloRestorationEpisode[] | null }>(
        `${latchfloUrl}/v1/restoration-episodes?protectedPool=${encodeURIComponent(pool)}&limit=500`,
        { token: adminToken, allowed: [200, 404] },
      ).catch(() => null);
      return Array.isArray(response?.body?.restorationEpisodes)
        ? response.body.restorationEpisodes
        : [];
    };

    const ladder: Record<string, LadderRow> = {};
    for (const [key, pool, classPolicy] of [
      ["unlent", "sim-unlent", "unlent"],
      ["deadline", "sim-deadline", "unlent"],
    ]) {
      // Every replica reports its own view of the same pool; merging them gives
      // the fleet-wide totals the verdict is about.
      const statsByPool = Object.fromEntries(
        statsRows.map((row, index): [string, TyrPoolSnapshot | undefined] => [`${pool}@r${index + 1}`, row?.[pool]]).filter(([, value]) => value !== undefined),
      );
      const tyrRestoration = summarizeTyrRestoration({ statsByPool, tyrVersion: TYR_VERSION });
      const unlentGauges = summarizeUnlentFloorGauges({
        metricsTexts: [metrics],
        latchfloVersion: LATCHFLO_VERSION,
        // Scoped to this arm's own pool: one Latchflo serves all six, and an
        // unscoped scrape would credit this arm with a neighbour's withheld tokens.
        pools: [pool],
      });
      const latchfloEpisodes = summarizeLatchfloRestorationEpisodes({
        episodes: await episodesForPool(pool),
        latchfloVersion: LATCHFLO_VERSION,
      });
      const deadlineCost = summarizeBorrowedDeadlineCost(arms[key]);
      ladder[key] = {
        pool,
        tyrRestoration,
        latchfloEpisodes,
        unlentGauges,
        deadlineCost,
        verdict: restorationEnforceabilityVerdict({
          arm: key === "unlent" ? "moflux-unlent-token-floor" : "moflux-unlent-plus-slot-deadline",
          restorationClaim: tenantClassRestorationClaim(classPolicy),
          tyrRestoration,
          latchfloEpisodes,
          unlentGauges,
          deadlineCost,
        }),
      };
    }
    return ladder;
  }

  return {
    readAdaptiveLendingSample, waitForAdaptiveNoisyFloorLent, observeAdaptiveLending, waitForAdaptiveNoisyFloorRestored,
    collectAdaptiveClassHandoff, collectRestorationLadder,
  };
}
