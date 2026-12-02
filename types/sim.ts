/** The provider simulator: its configuration, counters and in-flight requests. */

/** The simulator's configuration, as parsed from its command line. */
export interface SimConfig {
  port: number;
  /** Max requests in prefill and decode at once. */
  envelope: number;
  /** Waiters allowed before the pool answers 429. */
  queue: number;
  /** USL contention: 0 is linear scaling, 1 is fully serialized. */
  sigma: number;
  /** USL coherency: above 0, aggregate throughput falls past a peak. */
  kappa: number;
  /** Decode tokens per second for a single stream. */
  r1: number;
  /** Prefill tokens per second for a single stream. */
  prefillR1: number;
  /** The simulator's true characters per token. */
  inputCharRatio: number;
  /** Plus or minus this fraction on the true input size. */
  inputJitter: number;
  /** Lognormal output length: ln-space mean and standard deviation. */
  outputMu: number;
  outputSigma: number;
  failRate: number;
  stallRate: number;
  stallMs: number;
  ttftBaseMs: number;
  tickMs: number;
  seed: number;
}

/** What the simulator has counted. `/admin/stats` serves it in this order. */
export interface SimCounters {
  received: number;
  admitted: number;
  rejected429: number;
  failed500: number;
  completed: number;
  disconnected: number;
  trueInputTokens: number;
  trueOutputTokens: number;
  peakActive: number;
  peakQueue: number;
  /** Highest concurrent occupancy in each whole second since start. */
  peakActiveBySecond: number[];
  firstRequestReceivedAtEpochMsByModel: Record<string, number>;
  receivedByModel: Record<string, number>;
  emittedTokens: number;
  ticks: number;
  tickDtSum: number;
}

/** The three API shapes the simulator speaks. */
export type SimApi = "anthropic" | "openai-responses" | "openai-chat";

/** What the simulator needs from a response. A ServerResponse satisfies it. */
export interface SimResponse {
  writeHead(status: number, headers: Record<string, string | number>): unknown;
  write(chunk: string): unknown;
  end(chunk?: string): unknown;
  destroy(): unknown;
}

/** One request inside the simulated pool. */
export interface SimJob {
  id: string;
  api: SimApi;
  res: SimResponse;
  model: string;
  stream: boolean;
  receivedAt: number;
  enqueuedAt: number;
  inputTokens: number;
  /** Sampled output length. Never disclosed to the caller. */
  targetOutput: number;
  prefillRemaining: number;
  /** Wall-clock time before which the request does no work. */
  notBefore: number;
  tokenCredit: number;
  emitted: number;
  aborted: boolean;
  settled: boolean;
  headersSent: boolean;
  injectFault: "500" | "stall" | null;
  timer: NodeJS.Timeout | null;
  /** Set when the request leaves the queue. */
  queuedMs?: number;
  /** Set when prefill completes. */
  ttftMs?: number;
}

/** The simulated pool: who is being served, who is waiting, and the counts. */
export interface SimPool {
  readonly config: Readonly<SimConfig>;
  readonly active: Set<SimJob>;
  readonly waiting: SimJob[];
  readonly counters: SimCounters;
  /** Wall-clock time of the previous tick. */
  lastTick: number;
  /** Start of the simulator process. Occupancy buckets are indexed from it. */
  readonly occupancyEpochMs: number;
}

/** What `/admin/stats` serves. */
export interface SimStats {
  service: string;
  /** Identifies this simulator process. */
  instance: string;
  config: SimConfig;
  active: number;
  queued: number;
  perStreamTokensPerSec: number;
  aggregateTokensPerSec: number;
  counters: SimCounters;
}

/** Usage as a chat completion reports it. */
export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** A non-streaming chat completion from the simulator. */
export interface ChatCompletion {
  id: string;
  object: string;
  model: string;
  choices: { index: number; message: { role: string; content: string }; finish_reason: string }[];
  usage: ChatUsage;
}

/** Usage as the Responses API reports it. */
export interface ResponsesUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

/** A non-streaming Responses API result from the simulator. */
export interface ResponsesResult {
  id: string;
  object: string;
  status: string;
  model: string;
  output: {
    type: string;
    id: string;
    status: string;
    role: string;
    content: { type: string; text: string; annotations: unknown[] }[];
  }[];
  usage: ResponsesUsage;
}
