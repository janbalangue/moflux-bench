/**
 * tenant-fairness-fleet-lib.ts — bringing the tenant-fairness fleet up and
 * reading it: Latchflo's pools and agents, each Tyr replica's statistics, and
 * the check that every replica holds the class grants the policy expects.
 */
import { fetchWithTimeout, sleep, waitFor } from "./host-process-lib.ts";
import type { TyrPoolStats } from "./restoration-evidence-lib.ts";
import {
  validateAdmissionClassCeilings,
  validateAdmissionClassGrantSet,
  validateNoisyRequestFitsEveryGrant,
} from "./tenant-fairness-evidence-lib.ts";
import type { ClassGrantLimits } from "./tenant-fairness-evidence-lib.ts";
import { TENANT_FAIRNESS_POLICY, tenantPoolDefinition } from "./tenant-fairness-lib.ts";

/** One pool in a replica's /stats, as far as the runner reads it. */
export interface TyrPoolSnapshot extends TyrPoolStats {
  limits?: { maxConcurrent?: unknown } | null;
  tokenBudget?: { budget?: unknown } | null;
  admissionClasses?: { classes?: Record<string, { limits?: { [Limit in keyof ClassGrantLimits]?: unknown } | null } | null | undefined> | null } | null;
}

/** A replica's /stats: its pools by name. */
export type TyrStats = Record<string, TyrPoolSnapshot | undefined> | null | undefined;

/** An agent in Latchflo's list, as far as the runner reads it. */
interface LatchfloAgent {
  instanceId?: string | null;
  capabilities?: { admissionClasses?: unknown; admissionClassDemand?: unknown; admissionClassOccupancyAck?: unknown } | null;
}

/**
 * Confirms the provider simulator this run launched is the one its replicas
 * will reach. A bound socket is not the same as owning the address: on macOS a
 * listener bound to `127.0.0.1` coexists with the simulator's `0.0.0.0` bind and
 * wins loopback, so the run would otherwise proceed to a full measured phase in
 * which nothing succeeds and no admission decision is ever made.
 */
export async function assertProviderIdentity(readyLine: string | null | undefined, port: number) {
  const url = `http://127.0.0.1:${port}/admin/stats`;
  const expected = /instance=([0-9a-f-]{36})/.exec(readyLine ?? "")?.[1] ?? null;
  let payload: { service?: unknown; instance?: unknown } | null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    payload = JSON.parse(await response.text());
  } catch (error) {
    throw new Error(
      `provider simulator announced itself on port ${port} but ${url} did not ` +
        `answer as the simulator (${error instanceof Error ? error.message : String(error)}). ` +
        `Check \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` and HTTP_PROXY/HTTPS_PROXY/NO_PROXY.`,
    );
  }
  if (payload?.service !== "moflux-provider-sim") {
    throw new Error(`${url} is answering, but it is not provider-sim`);
  }
  if (expected && payload.instance !== expected) {
    throw new Error(
      `${url} is a provider simulator, but not the one this seed started ` +
        `(expected ${expected}, reached ${payload.instance})`,
    );
  }
}

/**
 * A request to Latchflo's API, which fails on a status that is not in `allowed`.
 * `Body` is what the caller reads of the answer. An answer that is empty or is
 * not JSON has none of it, and is null.
 */
export async function jsonRequest<Body = unknown>(url: string, { method = "GET", token = "", body, allowed = [200] }: {
  method?: string;
  token?: string;
  body?: unknown;
  allowed?: readonly number[];
} = {}): Promise<{ status: number; body: Body | null }> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetchWithTimeout(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }, 5000);
  const text = await response.text();
  let parsed: Body | null = null;
  if (text.trim()) {
    try { parsed = JSON.parse(text); } catch { /* not JSON: no caller reads such a body */ }
  }
  if (!allowed.includes(response.status)) {
    throw new Error(`${method} ${url} returned HTTP ${response.status}: ${text || "<empty>"}`);
  }
  return { status: response.status, body: parsed };
}

/**
 * The pools this run configures.
 *
 * Both restoration-ladder pools use the `unlent` class policy: the Latchflo
 * contract is identical for the two, and the only difference is that
 * `sim-deadline`'s Tyr config also gives the borrowing class a bounded
 * post-admission deadline. Keeping the control-plane side identical is what
 * isolates Tyr's mechanism from Latchflo's.
 */
export function poolSpecs(ttlMs: number) {
  const specs = [
    tenantPoolDefinition("sim-shared", ttlMs),
    tenantPoolDefinition("sim-ceilings", ttlMs, { classPolicy: "ceilings" }),
    tenantPoolDefinition("sim-protected", ttlMs, { classPolicy: "protected" }),
    tenantPoolDefinition("sim-adaptive", ttlMs, { classPolicy: "adaptive" }),
  ];
  // Tyr's configuration lists all six pools unconditionally, and a managed Tyr
  // will not become ready until every pool it registers for has a grant. So
  // these are created even when the ladder arms are not measured.
  specs.push(
    tenantPoolDefinition("sim-unlent", ttlMs, { classPolicy: "unlent" }),
    tenantPoolDefinition("sim-deadline", ttlMs, { classPolicy: "unlent" }),
  );
  return specs;
}

/** Each replica's grant for a pool, in the shape the class-grant checks read: the pool, and every admission class's limits. */
export function classGrantRows(statsRows: readonly TyrStats[], poolName: string) {
  return statsRows.map((row) => ({
    pool: poolName,
    limits: {
      admissionClasses: Object.fromEntries(
        Object.entries(row?.[poolName]?.admissionClasses?.classes ?? {}).map(([id, value]): [string, ClassGrantLimits] => [
          id,
          {
            protectedConcurrent: Number(value?.limits?.protectedConcurrent ?? 0),
            maxConcurrent: Number(value?.limits?.maxConcurrent ?? 0),
            protectedInFlightTokens: Number(value?.limits?.protectedInFlightTokens ?? 0),
            maxInFlightTokens: Number(value?.limits?.maxInFlightTokens ?? 0),
          },
        ]),
      ),
    },
  }));
}

/** Where the fleet is, how it is started, and how long it is given. */
export interface TenantFleetOptions {
  /** Latchflo's address. */
  latchfloUrl: string;
  /** The port of each Tyr replica on this host, in replica order. */
  tyrPorts: readonly number[];
  /** The Compose service of each replica. */
  tyrServices: readonly string[];
  /** The operator's identity token. It is asked for before every request, because the identity fixture re-mints it. */
  operatorToken: () => string;
  /** Runs `docker compose` on the fleet's Compose files. */
  compose: (...args: string[]) => unknown;
  /** A pool's grant lifetime while the replicas enroll, and once they have. */
  enrollmentTtlMs: number;
  steadyTtlMs: number;
  /** How long Latchflo and each replica, the agents, and the usable fleet are waited for. The runner leaves these as they are. */
  readinessTimeoutMs?: number;
  agentsTimeoutMs?: number;
  fleetTimeoutMs?: number;
}

/** The tenant-fairness fleet: its bootstrap for a seed, and the reads the bootstrap is made of. */
export function tenantFleet({
  latchfloUrl, tyrPorts, tyrServices, operatorToken, compose, enrollmentTtlMs, steadyTtlMs,
  readinessTimeoutMs = 45000, agentsTimeoutMs = 45000, fleetTimeoutMs = 60000,
}: TenantFleetOptions) {
  async function configurePools(token: string, ttlMs: number, { allowCreate }: { allowCreate: boolean }) {
    for (const spec of poolSpecs(ttlMs)) {
      const { name, ...body } = spec;
      const update = await jsonRequest(`${latchfloUrl}/v1/pools/${name}`, {
        method: "PUT", token, body, allowed: [200, 404, 405],
      });
      if (update.status === 200) continue;
      if (!allowCreate) throw new Error(`Latchflo could not update pool ${name}`);
      await jsonRequest(`${latchfloUrl}/v1/pools`, {
        method: "POST", token, body: spec, allowed: [200, 201],
      });
    }
  }

  async function waitForAgents(token: string) {
    const deadline = Date.now() + agentsTimeoutMs;
    let last = 0;
    while (Date.now() < deadline) {
      const response = await jsonRequest<{ agents?: LatchfloAgent[] | null }>(`${latchfloUrl}/v1/agents`, { token });
      const agents = Array.isArray(response.body?.agents) ? response.body.agents : [];
      last = agents.length;
      if (agents.length === tyrPorts.length) {
        for (const agent of agents) {
          if (agent?.capabilities?.admissionClasses !== true) {
            throw new Error(`${agent.instanceId ?? "unknown agent"} did not advertise admissionClasses capability`);
          }
          if (agent?.capabilities?.admissionClassDemand !== true) {
            throw new Error(`${agent.instanceId ?? "unknown agent"} did not advertise admissionClassDemand capability`);
          }
          if (agent?.capabilities?.admissionClassOccupancyAck !== true) {
            throw new Error(`${agent.instanceId ?? "unknown agent"} did not advertise admissionClassOccupancyAck capability`);
          }
        }
        return agents;
      }
      await sleep(500);
    }
    throw new Error(`Latchflo saw only ${last}/${tyrPorts.length} Tyr agents`);
  }

  async function readTyrStats() {
    return Promise.all(tyrPorts.map(async (port): Promise<TyrStats> => {
      const response = await fetchWithTimeout(
        `http://127.0.0.1:${port}/stats`,
        { headers: { "x-tyr-identity-token": `Bearer ${operatorToken()}` } },
        2000,
      );
      if (!response.ok) throw new Error(`Tyr ${port} /stats returned HTTP ${response.status}`);
      return JSON.parse(await response.text());
    }));
  }

  async function waitForUsableFleet(adminToken: string) {
    const deadline = Date.now() + fleetTimeoutMs;
    let last = "no observation";
    while (Date.now() < deadline) {
      try {
        const readiness = await Promise.all(tyrPorts.map(async (port) => {
          const response = await fetchWithTimeout(`http://127.0.0.1:${port}/readyz`, {}, 1500);
          return response.status;
        }));
        if (readiness.every((status) => status === 200)) {
          const stats = await readTyrStats();
          for (const row of stats) {
            for (const pool of ["sim-shared", "sim-ceilings", "sim-protected", "sim-adaptive"]) {
              const snapshot = row?.[pool];
              if (Number(snapshot?.limits?.maxConcurrent ?? 0) < 1) {
                throw new Error(`${pool} has no usable concurrency on one replica`);
              }
              if (Number(snapshot?.tokenBudget?.budget ?? 0) < 750) {
                throw new Error(`${pool} has no viable token grant on one replica`);
              }
            }
          }
          const ceilingsRows = classGrantRows(stats, "sim-ceilings");
          const protectedRows = classGrantRows(stats, "sim-protected");
          const adaptiveRows = classGrantRows(stats, "sim-adaptive");
          const adaptiveStatus = await jsonRequest<{ status?: unknown }>(
            `${latchfloUrl}/v1/admission-class-demand?pool=sim-adaptive`,
            { token: adminToken },
          ).catch(() => null);
          const aggregate = {
            ceilings: validateAdmissionClassGrantSet(
              ceilingsRows,
              "sim-ceilings",
              "ceilings",
            ),
            protected: validateAdmissionClassGrantSet(
              protectedRows,
              "sim-protected",
              "protected",
            ),
            adaptive: validateAdmissionClassCeilings(
              adaptiveRows,
              "sim-adaptive",
              "adaptive",
            ),
            adaptiveDemandPolicy: TENANT_FAIRNESS_POLICY.adaptive,
          };
          validateNoisyRequestFitsEveryGrant(ceilingsRows, "sim-ceilings");
          validateNoisyRequestFitsEveryGrant(protectedRows, "sim-protected", {
            requireProtected: true,
          });
          validateNoisyRequestFitsEveryGrant(adaptiveRows, "sim-adaptive");
          return { stats, aggregate, adaptiveStatus: adaptiveStatus?.body?.status ?? null };
        }
        last = `readiness statuses ${readiness.join(",")}`;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      await sleep(500);
    }
    throw new Error(`timed out waiting for usable tenant-fairness fleet: ${last}`);
  }

  async function bootstrapTenantStack(adminToken: string) {
    compose("down", "--volumes", "--remove-orphans");
    compose("up", "-d", "--force-recreate", "latchflo");
    await waitFor(`${latchfloUrl}/readyz`, { timeoutMs: readinessTimeoutMs, label: "Latchflo readiness" });
    await configurePools(adminToken, enrollmentTtlMs, { allowCreate: true });
    compose("up", "-d", "--force-recreate", ...tyrServices);
    for (const port of tyrPorts) {
      await waitFor(`http://127.0.0.1:${port}/healthz`, { timeoutMs: readinessTimeoutMs, label: `Tyr ${port} health` });
    }
    await waitForAgents(adminToken);
    await configurePools(adminToken, steadyTtlMs, { allowCreate: false });
    for (const pool of ["sim-shared", "sim-ceilings", "sim-protected", "sim-adaptive"]) {
      await jsonRequest(`${latchfloUrl}/v1/pools/${pool}/rebalance`, {
        method: "POST", token: adminToken, allowed: [200, 202],
      });
    }
    return waitForUsableFleet(adminToken);
  }

  return { configurePools, waitForAgents, readTyrStats, waitForUsableFleet, bootstrapTenantStack };
}

/** What a bootstrap establishes: every replica's statistics, the class grants the fleet holds, and Latchflo's demand status. */
export type TenantFleetState = Awaited<ReturnType<ReturnType<typeof tenantFleet>["bootstrapTenantStack"]>>;
