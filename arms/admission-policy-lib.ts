/** The admission policies of the open arms, and the redis arm's token estimate. */
import { randomUUID } from "node:crypto";
import { dig } from "../load/json-lib.ts";
import { RedisClient } from "./redis-client.ts";
import type { RedisScript } from "./redis-client.ts";
import type { AdmissionDecision, AdmissionPolicy, ClassPolicies, ReplicaConfig, ReplicaState } from "../types/replica.ts";

/** Arm 1: everything is admitted. */
export const passthroughPolicy: AdmissionPolicy = {
  async acquire() {
    return { ok: true, reserved: 0, release: () => {} };
  },
};

/** A request waiting in a static cap's queue. */
interface Waiter {
  resolve: (decision: AdmissionDecision) => void;
  settled: boolean;
  timer: NodeJS.Timeout | null;
}

/**
 * Arms 2 and 3: a purely local semaphore with an optional bounded queue.
 * No knowledge of any other replica exists here — which is exactly the
 * failure mode arm 3 is built to expose.
 */
export function createStaticCapPolicy(
  config: Readonly<ReplicaConfig>,
  state: ReplicaState,
  maxConcurrent: number = config.maxConcurrent,
): AdmissionPolicy {
  let held = 0;
  const waiters: Waiter[] = [];

  const releaseOne = () => {
    held -= 1;
    while (waiters.length > 0 && held < maxConcurrent) {
      const waiter = waiters.shift();
      state.queueDepth = waiters.length;
      if (!waiter || waiter.settled) continue;
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      held += 1;
      waiter.resolve({ ok: true, reserved: 0, release: releaseOne });
    }
  };

  return {
    acquire() {
      if (held < maxConcurrent) {
        held += 1;
        return Promise.resolve({ ok: true, reserved: 0, release: releaseOne });
      }
      if (config.maxQueue <= 0 || waiters.length >= config.maxQueue) {
        return Promise.resolve({ ok: false, reason: "concurrency_limit" });
      }
      return new Promise((resolve) => {
        const waiter: Waiter = { resolve, settled: false, timer: null };
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = waiters.indexOf(waiter);
          if (idx !== -1) waiters.splice(idx, 1);
          state.queueDepth = waiters.length;
          resolve({ ok: false, reason: "queue_timeout" });
        }, config.queueTimeoutMs);
        waiters.push(waiter);
        state.queueDepth = waiters.length;
      });
    },
  };
}

/**
 * Arm 4: shared concurrency + token budget in Redis.
 *
 * Reserve and release are a single atomic script each, so two replicas cannot
 * both admit into the last slot. Expired leases are swept on every reserve,
 * which is how a crashed replica's capacity eventually comes back — note
 * "eventually": until the TTL elapses, that capacity is stranded.
 */
export const RESERVE_LUA = `
local leases     = KEYS[1]
local tokensKey  = KEYS[2]
local inflightKey= KEYS[3]
local now        = tonumber(ARGV[1])
local ttl        = tonumber(ARGV[2])
local maxConc    = tonumber(ARGV[3])
local budget     = tonumber(ARGV[4])
local want       = tonumber(ARGV[5])
local leaseId    = ARGV[6]

-- Sweep expired leases: this is the crash-recovery path.
local expired = redis.call('ZRANGEBYSCORE', leases, '-inf', now)
if #expired > 0 then
  local freed = 0
  for i = 1, #expired do
    local held = redis.call('HGET', tokensKey, expired[i])
    if held then freed = freed + tonumber(held) end
    redis.call('HDEL', tokensKey, expired[i])
  end
  redis.call('ZREMRANGEBYSCORE', leases, '-inf', now)
  if freed > 0 then redis.call('DECRBY', inflightKey, freed) end
end

local conc = redis.call('ZCARD', leases)
if conc >= maxConc then
  return {0, 'concurrency_limit', conc, tonumber(redis.call('GET', inflightKey) or 0)}
end

local inflight = tonumber(redis.call('GET', inflightKey) or 0)
if budget > 0 and inflight + want > budget then
  return {0, 'budget_limit', conc, inflight}
end

redis.call('ZADD', leases, now + ttl, leaseId)
redis.call('HSET', tokensKey, leaseId, want)
if want > 0 then redis.call('INCRBY', inflightKey, want) end
return {1, 'admitted', conc + 1, inflight + want}
`;

export const RELEASE_LUA = `
local leases     = KEYS[1]
local tokensKey  = KEYS[2]
local inflightKey= KEYS[3]
local leaseId    = ARGV[1]
local held = redis.call('HGET', tokensKey, leaseId)
if not held then return 0 end
redis.call('HDEL', tokensKey, leaseId)
redis.call('ZREM', leases, leaseId)
local h = tonumber(held)
if h > 0 then redis.call('DECRBY', inflightKey, h) end
return 1
`;

/** What the redis policy needs from its client. A RedisClient satisfies it. */
export interface CoordinatorClient {
  connect(): Promise<void>;
  loadScript(source: string): Promise<RedisScript>;
  close(): void;
}

/** The redis arm's policy, with the client it holds open. */
export interface RedisPolicy extends AdmissionPolicy {
  client: CoordinatorClient;
}

export async function createRedisPolicy(
  config: Readonly<ReplicaConfig>,
  state: ReplicaState,
  client: CoordinatorClient = new RedisClient({
    host: config.redisHost,
    port: config.redisPort,
    latencyMs: config.coordinatorLatencyMs,
  }),
): Promise<RedisPolicy> {
  const { counters } = state;
  await client.connect();
  const reserve = await client.loadScript(RESERVE_LUA);
  const release = await client.loadScript(RELEASE_LUA);
  const keys = [
    `${config.keyPrefix}:leases`,
    `${config.keyPrefix}:tokens`,
    `${config.keyPrefix}:inflight`,
  ];

  return {
    client,
    async acquire(reservedTokens) {
      const leaseId = `${config.id}:${randomUUID()}`;
      const started = performance.now();
      const reply = await reserve.eval(keys, [
        Date.now(),
        config.leaseTtlMs,
        config.maxConcurrent,
        config.tokenBudget,
        reservedTokens,
        leaseId,
      ]);
      // Every admission pays this round trip. Arms 1-3 do not.
      const decisionMs = performance.now() - started;
      counters.admissionOverheadMsSum += decisionMs;
      counters.admissionOverheadCount += 1;

      // The script answers {flag, reason, concurrency, inflight}.
      const fields = Array.isArray(reply) ? reply : [];
      const admitted = Number(fields[0]) === 1;
      const outcome = admitted ? "admitted" : "rejected";
      counters.admissionOverheadByOutcome[outcome].sumMs += decisionMs;
      counters.admissionOverheadByOutcome[outcome].count += 1;
      if (!admitted) {
        return { ok: false, reason: String(fields[1]) };
      }
      return {
        ok: true,
        reserved: reservedTokens,
        // No reconciliation: the full max_tokens reservation is held for the
        // entire call and only returned at release.
        release: () => {
          release.eval(keys, [leaseId]).catch(() => {
            /* lease will be swept by TTL */
          });
        },
      };
    },
  };
}

/** The policy each request class is admitted by, for the configured arm. */
export async function createClassPolicies(
  config: Readonly<ReplicaConfig>,
  state: ReplicaState,
): Promise<{ policies: ClassPolicies; coordinator: CoordinatorClient | null }> {
  if (config.arm === "passthrough") {
    return { policies: { interactive: passthroughPolicy, batch: passthroughPolicy }, coordinator: null };
  }
  if (config.arm === "static-cap") {
    const shared = createStaticCapPolicy(config, state);
    return { policies: { interactive: shared, batch: shared }, coordinator: null };
  }
  if (config.arm === "static-partition") {
    return {
      policies: {
        interactive: createStaticCapPolicy(config, state, config.interactiveMaxConcurrent),
        batch: createStaticCapPolicy(config, state, config.batchMaxConcurrent),
      },
      coordinator: null,
    };
  }
  const redis = await createRedisPolicy(config, state);
  return { policies: { interactive: redis, batch: redis }, coordinator: redis.client };
}

// ── token estimation (crude on purpose) ──────────────────────────────

/** Characters of text in a message's content: a string, or text blocks. */
export function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content) {
    const text = dig(b, "text");
    if (dig(b, "type") === "text" && typeof text === "string") n += text.length;
  }
  return n;
}

/**
 * The tokens the redis arm reserves for a request: input estimated from its
 * characters, plus the whole output cap. A body that is not an object, or
 * whose messages are not a list, counts as having no text.
 */
export function estimateReservation(
  config: Pick<ReplicaConfig, "charRatio" | "defaultMaxTokens">,
  body: unknown,
): number {
  let chars = 0;
  const messages = dig(body, "messages");
  for (const m of Array.isArray(messages) ? messages : []) chars += textLength(dig(m, "content"));
  const system = dig(body, "system");
  if (system !== undefined) chars += textLength(system);
  const input = Math.ceil(chars / config.charRatio);
  const output = Number(dig(body, "max_tokens") ?? dig(body, "max_completion_tokens") ?? config.defaultMaxTokens);
  return input + (Number.isFinite(output) ? output : config.defaultMaxTokens);
}
