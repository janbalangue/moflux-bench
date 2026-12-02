/**
 * The application replica: its configuration, its counters and the admission
 * policy contract every arm implements.
 */
import type { RequestClass } from "./trace.ts";

/** The replica's configuration, as parsed from its command line. */
export interface ReplicaConfig {
  port: number;
  upstream: string;
  /** "passthrough", "static-cap", "static-partition" or "redis". */
  arm: string;
  id: string;
  maxConcurrent: number;
  interactiveMaxConcurrent: number;
  batchMaxConcurrent: number;
  maxQueue: number;
  queueTimeoutMs: number;
  redisHost: string;
  redisPort: number;
  /** Simulated network distance to the coordinator, per round trip. */
  coordinatorLatencyMs: number;
  /** Zero disables token gating. */
  tokenBudget: number;
  leaseTtlMs: number;
  keyPrefix: string;
  charRatio: number;
  defaultMaxTokens: number;
}

/** Milliseconds spent deciding, and how many decisions that covers. */
export interface DecisionCost {
  sumMs: number;
  count: number;
}

export interface ReplicaCounters {
  received: number;
  admitted: number;
  rejectedConcurrency: number;
  rejectedBudget: number;
  rejectedQueueTimeout: number;
  upstream2xx: number;
  upstream429: number;
  upstream5xx: number;
  transportErrors: number;
  clientDisconnects: number;
  tokensReserved: number;
  tokensActual: number;
  admissionWaitMsSum: number;
  admissionOverheadMsSum: number;
  admissionOverheadCount: number;
  admissionOverheadByOutcome: Record<"admitted" | "rejected", DecisionCost>;
}

/** Everything a replica counts while it runs. */
export interface ReplicaState {
  counters: ReplicaCounters;
  /** Requests currently forwarded upstream. */
  inFlight: number;
  /** Requests waiting for local admission. */
  queueDepth: number;
}

/** The outcome of asking a policy to admit one request. */
export type AdmissionDecision =
  | { ok: true; reserved: number; release: () => void }
  | { ok: false; reason: string };

/** One arm's admission policy. `reservedTokens` is the request's estimate. */
export interface AdmissionPolicy {
  acquire(reservedTokens: number): Promise<AdmissionDecision>;
}

/** The policy for each request class. Only static-partition gives them two. */
export type ClassPolicies = Record<RequestClass, AdmissionPolicy>;
