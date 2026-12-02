/** The replica's command line: parsing, defaults and validation. */
import type { ReplicaConfig } from "../types/replica.ts";

export const VALID_ARMS: ReadonlySet<string> = new Set(["passthrough", "static-cap", "static-partition", "redis"]);

/** Reads `--name=value` pairs. A bare `--name` is the string "true". */
export function parseArgs(argv: readonly string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (const arg of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(arg);
    if (m) args.set(m[1], m[2]);
    else if (arg.startsWith("--")) args.set(arg.slice(2), "true");
  }
  return args;
}

/** The configuration for a set of parsed arguments, with every default applied. */
export function replicaConfig(args: ReadonlyMap<string, string>): Readonly<ReplicaConfig> {
  const num = (name: string, fallback: number) => (args.has(name) ? Number(args.get(name)) : fallback);
  const str = (name: string, fallback: string) => args.get(name) ?? fallback;

  return Object.freeze({
    port: num("port", 8100),
    upstream: str("upstream", "http://127.0.0.1:9000"),
    arm: str("arm", "passthrough"),
    id: str("id", "r1"),
    maxConcurrent: num("max-concurrent", 8),
    interactiveMaxConcurrent: num("interactive-max-concurrent", num("max-concurrent", 8)),
    batchMaxConcurrent: num("batch-max-concurrent", num("max-concurrent", 8)),
    maxQueue: num("max-queue", 0),
    queueTimeoutMs: num("queue-timeout-ms", 2000),
    // redis arm
    redisHost: str("redis-host", "127.0.0.1"),
    redisPort: num("redis-port", 6379),
    /**
     * Simulated network distance to the coordination service, per round trip.
     *
     * Only the redis arm consults a coordinator on the admission path, so only
     * it pays this. A lease-based design pays the same latency on grant renewal
     * instead, amortized across every admission the grant covers — the point of
     * the sweep is to show which of those two costs scales with request rate.
     */
    coordinatorLatencyMs: num("coordinator-latency-ms", 0),
    tokenBudget: num("token-budget", 0), // 0 disables token gating
    leaseTtlMs: num("lease-ttl-ms", 120000),
    keyPrefix: str("key-prefix", "bench"),
    // estimation (shared by the redis arm; deliberately the same crude
    // char-ratio approach a hand-rolled limiter would use)
    charRatio: num("char-ratio", 4.0),
    defaultMaxTokens: num("default-max-tokens", 2048),
  });
}

/** The complaint about an option that is not an integer of at least `minimum`, or null. */
function integerProblem(name: string, value: number, minimum: number): string | null {
  if (!Number.isSafeInteger(value) || value < minimum) {
    return `invalid --${name}=${String(value)}; expected an integer >= ${minimum}`;
  }
  return null;
}

/**
 * The first reason a replica cannot start with this configuration, as the line
 * it prints before exiting with status 2, or null. The checks run in a fixed
 * order, and the concurrency caps are only checked for the arms that use them.
 */
export function replicaConfigProblem(config: Readonly<ReplicaConfig>): string | null {
  if (!VALID_ARMS.has(config.arm)) {
    return `unknown --arm=${config.arm}; expected one of ${[...VALID_ARMS].join(", ")}`;
  }
  const ratioProblem = !Number.isFinite(config.charRatio) || config.charRatio <= 0
    ? `invalid --char-ratio=${String(config.charRatio)}; expected a finite number > 0`
    : null;
  return integerProblem("port", config.port, 1)
    ?? integerProblem("max-queue", config.maxQueue, 0)
    ?? integerProblem("queue-timeout-ms", config.queueTimeoutMs, 1)
    ?? integerProblem("token-budget", config.tokenBudget, 0)
    ?? integerProblem("lease-ttl-ms", config.leaseTtlMs, 1)
    ?? ratioProblem
    ?? integerProblem("default-max-tokens", config.defaultMaxTokens, 1)
    ?? (config.arm !== "passthrough" ? integerProblem("max-concurrent", config.maxConcurrent, 1) : null)
    ?? (config.arm === "static-partition"
      ? integerProblem("interactive-max-concurrent", config.interactiveMaxConcurrent, 1)
        ?? integerProblem("batch-max-concurrent", config.batchMaxConcurrent, 1)
      : null);
}
