/** What one attempt sends: the request body and its headers. */
import type { LoadgenConfig } from "../types/loadgen-config.ts";
import type { AttemptSample } from "../types/summary.ts";
import type { TraceEntry } from "../types/trace.ts";

const FILLER = "The quick brown fox jumps over the lazy dog. ";

/** A prompt of exactly `chars` characters. */
export function prompt(chars: number): string {
  let s = "";
  while (s.length < chars) s += FILLER;
  return s.slice(0, chars);
}

/**
 * The body every attempt of one logical request shares. Its fields are in the
 * order earlier releases sent them, so a request replays byte for byte.
 */
export function requestBody(config: Readonly<LoadgenConfig>, entry: TraceEntry) {
  const isBatch = entry.class === "batch";
  return {
    model: isBatch ? config.batchModel : config.interactiveModel,
    stream: true,
    ...(config.providerApi === "openai"
      ? { stream_options: { include_usage: true } }
      : {}),
    // Version-2 traces carry a size per request; version-1 traces fall back to
    // the class constant, so an old trace replays byte-identically.
    max_tokens: entry.maxTokens ?? (isBatch ? config.batchMaxTokens : config.interactiveMaxTokens),
    ...(config.providerApi === "openai" && config.forceOutputLength
      ? {
          ignore_eos: true,
          ...(config.fixedOutputMinTokens
            ? {
                min_tokens:
                  entry.maxTokens ??
                  (isBatch ? config.batchMaxTokens : config.interactiveMaxTokens),
              }
            : {}),
        }
      : {}),
    ...(config.providerApi === "openai" &&
    Number.isSafeInteger(isBatch ? config.batchPriority : config.interactivePriority)
      ? { priority: isBatch ? config.batchPriority : config.interactivePriority }
      : {}),
    ...(Number.isFinite(config.temperature) ? { temperature: config.temperature } : {}),
    messages: [
      {
        role: "user",
        content: prompt(
          entry.inputChars ?? (isBatch ? config.batchInputChars : config.interactiveInputChars),
        ),
      },
    ],
  };
}

/** The body of one attempt: the shared body plus that attempt's replay key. */
export function attemptBody(
  config: Readonly<LoadgenConfig>,
  baseBody: ReturnType<typeof requestBody>,
  providerSeed: number,
  attemptSample: Pick<AttemptSample, "requestId"> | null,
) {
  return config.providerApi === "anthropic"
    ? {
        ...baseBody,
        // Anthropic has no top-level `seed` field. Use its metadata
        // envelope for the simulator's deterministic replay key so the
        // benchmark remains protocol-shaped instead of relying on an
        // upstream-invalid request property.
        metadata: { user_id: `moflux-bench:${providerSeed}` },
      }
    : { ...baseBody, seed: providerSeed,
        ...(attemptSample ? { request_id: attemptSample.requestId } : {}) };
}

/** The headers of one attempt. `attempt` counts from zero. */
export function attemptHeaders(
  config: Readonly<LoadgenConfig>,
  entry: TraceEntry,
  attempt: number,
): Record<string, string> {
  const isBatch = entry.class === "batch";
  const identityToken = isBatch ? config.batchIdentityToken : config.interactiveIdentityToken;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.providerApi === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    headers["x-api-key"] = "benchmark-local";
  }
  if (config.providerApiKey) headers.authorization = `Bearer ${config.providerApiKey}`;
  headers["x-priority"] = isBatch ? "normal" : "high";
  if (identityToken) headers["x-tyr-identity-token"] = `Bearer ${identityToken}`;
  headers["x-bench-request-id"] = entry.id;
  headers["x-bench-attempt"] = String(attempt + 1);
  return headers;
}
