/**
 * local-contention-control-lib.ts — what the local contention runner asks of
 * the stack it has started: the model pull from Ollama, Latchflo's pools,
 * agents and demand status, each Tyr's statistics, and the control-plane
 * evidence for one arm's measured run.
 */
import { LATCHFLO_VERSION, TYR_VERSION } from "./env-lib.ts";
import { fetchWithTimeout, sleep } from "./host-process-lib.ts";
import { summarizeClassHandoffSafety } from "./local-contention-lending-lib.ts";
import type { ManagedContentionArm } from "./local-contention-lib.ts";
import { contentionPoolDefinition, contentionRestorationClaim } from "./local-contention-policy-lib.ts";
import { summarizeBorrowedDeadlineCost } from "./restoration-enforceability-lib.ts";
import {
  summarizeLatchfloRestorationEpisodes,
  summarizeTyrRestoration,
  summarizeUnlentFloorGauges,
} from "./restoration-evidence-lib.ts";
import type { LatchfloRestorationEpisode, TyrPoolStats } from "./restoration-evidence-lib.ts";
import type { ControllerEvent } from "../types/grant-lineage.ts";

/** A number Tyr or Latchflo reports. Read with `Number()`, so anything may stand there. */
type Reported = unknown;

/** A pool in a Tyr's /stats, as far as the runner reads it. */
export interface ContentionPoolStats extends TyrPoolStats {
  limits?: { maxConcurrent?: Reported } | null;
  tokenBudget?: { budget?: Reported } | null;
  bulkhead?: { inFlight?: Reported } | null;
  llm?: { inFlight?: Reported } | null;
  admissionClasses?: {
    shared?: { maxConcurrent?: Reported } | null;
    classes?: Record<string, {
      limits?: {
        protectedConcurrent?: Reported;
        maxConcurrent?: Reported;
        protectedInFlightTokens?: Reported;
        maxInFlightTokens?: Reported;
      } | null;
      inFlight?: Reported;
      inFlightTokens?: Reported;
      protectedConcurrentInUse?: Reported;
      borrowedConcurrent?: Reported;
      borrowedInFlightTokens?: Reported;
      admitted?: Reported;
      rejected?: Reported;
    } | null | undefined> | null;
  } | null;
  /** Tyr's admission-provenance ring, kept as it was sent. */
  admissionProvenance?: {
    nextSequence?: Reported;
    dropped?: Reported;
    captureFailures?: Reported;
    retained?: Reported;
  } | null;
}

/** One admission class in Latchflo's demand status for a pool. */
export interface ControllerDemandClass {
  admissionClass?: string;
  demand?: {
    state?: unknown;
    stateSince?: unknown;
    receivedAt?: unknown;
    recentAdmissions?: Reported;
    recentRejections?: Reported;
  } | null;
  stateSince?: unknown;
  receivedAt?: unknown;
  /** What Latchflo has released of the class's protected floor. */
  released?: { protectedConcurrent?: Reported; protectedInFlightTokens?: Reported } | null;
  restorationPending?: unknown;
}

/** Latchflo's own view of a lending pool: each class's demand and what it has released. */
export interface ControllerDemand {
  classes?: (ControllerDemandClass | null | undefined)[] | null;
}

/** An agent in Latchflo's list, as far as the runner reads it. */
interface LatchfloAgent {
  instanceId?: string | null;
  capabilities?: Record<string, unknown> | null;
}

/** What the readers of the stack work with. */
export interface ContentionControlOptions {
  latchfloUrl: string;
  /** Ollama's chat completions address. The pull goes to the same server. */
  ollamaUrl: string;
  /** Sent to Latchflo as the bearer token, unless a request names another. */
  adminToken: string | null;
  /** The identity a Tyr's /stats is read with. Asked for on every read, so that the fixture can re-mint it. */
  operatorToken: () => string;
  managedArms: readonly ManagedContentionArm[];
  model: string;
  pullTimeoutMs: number;
  /** How long to wait for every managed arm's Tyr to enroll with Latchflo, and how often to look. */
  agentsTimeoutMs?: number;
  agentsPollMs?: number;
}

/**
 * The readers of the stack for one run. Each takes its addresses, tokens and
 * arms from here, which is also what lets a test point them at stand-ins.
 */
export function contentionControlPlane({
  latchfloUrl, ollamaUrl, adminToken, operatorToken, managedArms, model, pullTimeoutMs,
  agentsTimeoutMs = 60_000, agentsPollMs = 500,
}: ContentionControlOptions) {
  /**
   * One request to Latchflo. An answer whose status is not in `allowed` is an
   * error that quotes it. A body that is not JSON is null.
   */
  async function jsonRequest<Body = unknown>(
    url: string,
    { method = "GET", token = adminToken, body, allowed = [200] }: {
      method?: string;
      token?: string | null;
      body?: unknown;
      /** The statuses that are not an error. */
      allowed?: readonly number[];
    } = {},
  ): Promise<{ status: number; body: Body | null }> {
    const response = await fetchWithTimeout(
      url,
      {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      8_000,
    );
    const text = await response.text();
    let parsed: Body | null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!allowed.includes(response.status)) {
      throw new Error(`${method} ${url} -> HTTP ${response.status}: ${String(text).slice(0, 300)}`);
    }
    return { status: response.status, body: parsed };
  }

  /**
   * Pulls the weights into the stack's named volume, streaming progress.
   *
   * Separate from the compose step for the same reason as in the compatibility
   * benchmark: the image is pinned and small, the weights are neither, and a
   * failure here has to name the model rather than surface as a request timeout
   * on the first warm-up call.
   */
  async function ensureModelPulled() {
    const pullUrl = new URL(ollamaUrl);
    pullUrl.pathname = "/api/pull";
    pullUrl.search = "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), pullTimeoutMs);
    try {
      const response = await fetch(pullUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: model, stream: true }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`pull of ${model} failed with HTTP ${response.status}`);
      const decoder = new TextDecoder();
      let buffer = "";
      let lastStatus = "";
      for await (const chunk of response.body ?? []) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let parsed: { error?: unknown; status?: unknown };
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (parsed.error) throw new Error(`pull of ${model} failed: ${parsed.error}`);
          if (typeof parsed.status === "string" && parsed.status !== lastStatus) {
            lastStatus = parsed.status;
            console.log(`pull ${model}: ${parsed.status}`);
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function configurePools(grantTtlMs: number, { allowCreate }: { allowCreate: boolean }) {
    for (const arm of managedArms) {
      const spec = contentionPoolDefinition(arm.pool, grantTtlMs, { lending: arm.lending });
      const { name, ...body } = spec;
      const update = await jsonRequest(`${latchfloUrl}/v1/pools/${name}`, {
        method: "PUT",
        body,
        allowed: [200, 404, 405],
      });
      if (update.status === 200) continue;
      if (!allowCreate) throw new Error(`Latchflo could not update pool ${name}`);
      await jsonRequest(`${latchfloUrl}/v1/pools`, { method: "POST", body: spec, allowed: [200, 201] });
    }
  }

  async function waitForAgents() {
    const deadline = Date.now() + agentsTimeoutMs;
    let seen = 0;
    while (Date.now() < deadline) {
      const response = await jsonRequest<{ agents?: LatchfloAgent[] | null }>(`${latchfloUrl}/v1/agents`);
      const agents = Array.isArray(response.body?.agents) ? response.body.agents : [];
      seen = agents.length;
      if (agents.length >= managedArms.length) {
        for (const agent of agents) {
          // A Tyr that cannot report per-class demand cannot participate in
          // lending, and a run that discovered that after measuring five seeds
          // would have measured a static partition and called it adaptive.
          for (const capability of [
            "admissionClasses",
            "admissionClassDemand",
            "admissionClassOccupancyAck",
          ]) {
            if (agent?.capabilities?.[capability] !== true) {
              throw new Error(
                `${agent.instanceId ?? "unknown agent"} did not advertise the ${capability} capability`,
              );
            }
          }
        }
        return agents;
      }
      await sleep(agentsPollMs);
    }
    throw new Error(`Latchflo saw only ${seen}/${managedArms.length} Tyr agents`);
  }

  async function readPoolStats(arm: ManagedContentionArm): Promise<ContentionPoolStats> {
    const response = await fetchWithTimeout(
      `http://127.0.0.1:${arm.port}/stats`,
      { headers: { "x-tyr-identity-token": `Bearer ${operatorToken()}` } },
      3_000,
    );
    if (!response.ok) throw new Error(`Tyr ${arm.id} /stats returned HTTP ${response.status}`);
    const body: Record<string, ContentionPoolStats | undefined> | null = JSON.parse(await response.text());
    const pool = body?.[arm.pool];
    if (pool === undefined) throw new Error(`Tyr ${arm.id} /stats has no ${arm.pool} pool`);
    return pool;
  }

  /** Latchflo's own view of per-class demand and what it has released. */
  async function readControllerDemand(arm: ManagedContentionArm): Promise<ControllerDemand | null> {
    if (!arm.lending) return null;
    const response = await jsonRequest<{ status?: ControllerDemand | null }>(
      `${latchfloUrl}/v1/admission-class-demand?pool=${encodeURIComponent(arm.pool)}`,
      { allowed: [200, 404] },
    ).catch(() => null);
    return response?.body?.status ?? null;
  }

  /**
   * Control-plane evidence for one lending arm, collected after its measured run.
   *
   * Three independent sources, deliberately, exactly as the restoration ladder
   * does it: Tyr says what it enforced, Latchflo says what it withheld and
   * whether each resource met its objective, and the load generator says what the
   * caller lost. A verdict from the controller alone would report a restoration
   * without ever pricing it.
   */
  async function collectControlPlaneEvidence(
    arm: ManagedContentionArm,
    loadgenSummary: Parameters<typeof summarizeBorrowedDeadlineCost>[0],
    startedAtMs: number,
  ) {
    const statsByPool = { [arm.pool]: await readPoolStats(arm) };
    const metrics = await fetchWithTimeout(
      `${latchfloUrl}/metrics`,
      { headers: { authorization: `Bearer ${adminToken}` } },
      5_000,
    ).then(
      (response) => (response.ok ? response.text() : ""),
      () => "",
    );
    const episodesResponse = await jsonRequest<{ restorationEpisodes?: LatchfloRestorationEpisode[] | null }>(
      `${latchfloUrl}/v1/restoration-episodes?protectedPool=${encodeURIComponent(arm.pool)}&limit=500`,
      { allowed: [200, 404] },
    ).catch(() => null);
    const eventLimit = 1000;
    const eventsResponse = await jsonRequest<{ events?: ControllerEvent[] | null }>(
      `${latchfloUrl}/v1/events?limit=${eventLimit}`,
      { allowed: [200, 404] },
    ).catch(() => null);
    const rawEvents = Array.isArray(eventsResponse?.body?.events) ? eventsResponse.body.events : [];
    const eventTimes = rawEvents
      .map((event) => Date.parse(String(event?.createdAt ?? "")))
      .filter(Number.isFinite);
    const earliestEventAtMs = eventTimes.length > 0 ? Math.min(...eventTimes) : null;
    const latestEventAtMs = eventTimes.length > 0 ? Math.max(...eventTimes) : null;
    // Latchflo serves /v1/events newest-first with a hard cap of 1000.
    // If the page is full and its oldest event is newer than this arm's start,
    // earlier prepare/ACK evidence may have been evicted. That is inconclusive,
    // not proof of an unsafe commit.
    const eventWindow = Object.freeze({
      limit: eventLimit,
      returned: rawEvents.length,
      earliestEventAt:
        earliestEventAtMs === null ? null : new Date(earliestEventAtMs).toISOString(),
      latestEventAt:
        latestEventAtMs === null ? null : new Date(latestEventAtMs).toISOString(),
      startedAt: new Date(startedAtMs).toISOString(),
      completeForArm:
        rawEvents.length < eventLimit ||
        (earliestEventAtMs !== null && earliestEventAtMs <= startedAtMs),
    });
    const events = rawEvents.filter((event) => {
      const at = Date.parse(String(event?.createdAt ?? ""));
      return !Number.isFinite(at) || at >= startedAtMs;
    });

    return {
      pool: arm.pool,
      restorationClaim: contentionRestorationClaim(arm.id),
      tyrRestoration: summarizeTyrRestoration({ statsByPool, tyrVersion: TYR_VERSION }),
      latchfloEpisodes: summarizeLatchfloRestorationEpisodes({
        episodes: Array.isArray(episodesResponse?.body?.restorationEpisodes)
          ? episodesResponse.body.restorationEpisodes
          : [],
        latchfloVersion: LATCHFLO_VERSION,
      }),
      // Scoped to this arm's own pool: one Latchflo serves both managed arms and
      // an unscoped scrape would credit this arm with the other's withheld tokens.
      unlentGauges: summarizeUnlentFloorGauges({
        metricsTexts: [metrics],
        latchfloVersion: LATCHFLO_VERSION,
        pools: [arm.pool],
      }),
      deadlineCost: summarizeBorrowedDeadlineCost(loadgenSummary),
      handoff: summarizeClassHandoffSafety(events, arm.pool, { eventWindow, startedAtMs }),
    };
  }

  return {
    jsonRequest, ensureModelPulled, configurePools, waitForAgents, readPoolStats, readControllerDemand,
    collectControlPlaneEvidence,
  };
}

/** The readers of the stack that `contentionControlPlane` returns. */
export type ContentionControlPlane = ReturnType<typeof contentionControlPlane>;
