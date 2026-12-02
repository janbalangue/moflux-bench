/**
 * openai-overload-recovery-lib.ts — the provider's rate limits around a run
 * of the OpenAI overload experiment: reading them from a response's headers,
 * waiting for them to recover before an arm or a calibration stage starts,
 * and counting how often a stage ran them low.
 */
import { performance } from "node:perf_hooks";
import { percentile } from "./openai-overload-lib.ts";
import type { ProviderCall } from "./openai-overload-provider-lib.ts";
import type {
  OverloadRequest,
  RateLimitHeaders,
  RateLimitIsolation,
  RateLimitSnapshot,
  RecoveryGate,
  RecoveryObservation,
  RequestRecord,
} from "../types/openai.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A reset header such as "1s", "6m0s" or "250ms" in milliseconds. Null for anything that is not wholly a duration. */
export function parseResetDurationMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const input = value.trim().toLowerCase().replace(/\s+/g, "");
  const multipliers: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
  const pattern = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let total = 0;
  let consumed = "";
  for (const match of input.matchAll(pattern)) {
    total += Number(match[1]) * multipliers[match[2]];
    consumed += match[0];
  }
  return consumed === input && Number.isFinite(total) ? total : null;
}

/** A `retry-after` header in milliseconds: a number of seconds, or a date, which counts from now and never below zero. */
export function parseRetryAfterMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric >= 0) return numeric * 1_000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null;
}

/**
 * The two limits as a response's rate-limit headers give them. Without a
 * usable limit header, a limit and its share are null. A `remaining` header
 * that was not sent reads as nothing left, since `Number(null)` is 0.
 */
export function rateLimitSnapshot(rateLimit: Partial<RateLimitHeaders> | null | undefined): RateLimitSnapshot {
  const metric = (limitRaw: unknown, remainingRaw: unknown, resetRaw: unknown) => {
    const limit = Number(limitRaw);
    const remaining = Number(remainingRaw);
    return {
      limit: Number.isFinite(limit) && limit > 0 ? limit : null,
      remaining: Number.isFinite(remaining) && remaining >= 0 ? remaining : null,
      ratio: Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining) && remaining >= 0
        ? +Math.min(1, remaining / limit).toFixed(4)
        : null,
      reset: typeof resetRaw === "string" ? resetRaw : null,
      resetMs: parseResetDurationMs(resetRaw),
    };
  };
  return {
    requests: metric(rateLimit?.limitRequests, rateLimit?.remainingRequests, rateLimit?.resetRequests),
    tokens: metric(rateLimit?.limitTokens, rateLimit?.remainingTokens, rateLimit?.resetTokens),
  };
}

/** Refuses a recovery setting outside what a run may ask for, and returns the three as given. */
export function checkedRateLimitIsolation({ targetRatio, timeoutMs, maxProbes }: RateLimitIsolation): RateLimitIsolation {
  if (!Number.isFinite(targetRatio) || targetRatio <= 0 || targetRatio > 1) {
    throw new Error("--rate-limit-start-headroom-ratio must be > 0 and <= 1");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) {
    throw new Error("--rate-limit-recovery-timeout-ms must be an integer from 1000 to 600000");
  }
  if (!Number.isSafeInteger(maxProbes) || maxProbes < 1 || maxProbes > 20) {
    throw new Error("--rate-limit-recovery-max-probes must be an integer from 1 to 20");
  }
  return { targetRatio, timeoutMs, maxProbes };
}

export const CALIBRATION_RESPONSE_PLACEHOLDER = "calibration-response-placeholder-0000000000000000";

/** A request that asks for a short fixed reply, padded to `inputChars`. Each sender replaces the placeholder with its own request's id. */
export function calibrationSampleRequest({ inputChars, maxOutputTokens }: { inputChars: number; maxOutputTokens: number }): OverloadRequest {
  const base = `OpenAI overload calibration. Reply exactly: ${CALIBRATION_RESPONSE_PLACEHOLDER}. `;
  return {
    requestId: "calibration",
    workloadClass: "calibration",
    prompt: `${base}${"x".repeat(Math.max(0, inputChars - base.length))}`,
    maxOutputTokens,
  };
}

/** The smallest request the experiment sends, used only to read the provider's rate-limit headers. */
export function recoveryProbeSampleRequest(): OverloadRequest {
  return calibrationSampleRequest({ inputChars: 64, maxOutputTokens: 8 });
}

/** What the recovery wait works with: the sender of its probes, the provider's address, and a wait that a test can replace. */
export interface RateLimitRecoveryOptions {
  providerRequest: (call: ProviderCall) => Promise<RequestRecord>;
  directUrl: string;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * The gate in front of an arm or a calibration stage. It sends a probe to the
 * provider and passes once both rate limits are back at the target share. A
 * limit that is still low is waited out by its own reset header, up to the
 * timeout and the probe count. Missing headers and a failed probe end it at
 * once, since waiting cannot fix either.
 */
export function rateLimitRecovery({ providerRequest, directUrl, sleep = pause }: RateLimitRecoveryOptions) {
  async function waitForRateLimitRecovery({ label, options }: { label: string; options: RateLimitIsolation }): Promise<RecoveryGate> {
    const probeTemplate = recoveryProbeSampleRequest();
    const startedAt = performance.now();
    const observations: RecoveryObservation[] = [];
    let measuredSuccessfulUsageCostUsd = 0;

    for (let probeIndex = 1; probeIndex <= options.maxProbes; probeIndex += 1) {
      const probeId = `rate-limit-probe-${label.replace(/[^a-zA-Z0-9_-]+/g, "-")}-${probeIndex}`;
      const request = {
        ...probeTemplate,
        requestId: probeId,
        prompt: probeTemplate.prompt.replace(CALIBRATION_RESPONSE_PLACEHOLDER, `${probeId}-ok`),
      };
      const record = await providerRequest({
        arm: "direct",
        request,
        url: directUrl,
        identityToken: null,
        run: 0,
        scheduledOffsetMs: 0,
        dispatchDelayMs: 0,
      });
      measuredSuccessfulUsageCostUsd += Number(record.actualCostUsd ?? 0);
      const snapshot = rateLimitSnapshot(record.rateLimit);
      const observation = {
        probe: probeIndex,
        status: record.status,
        provider429: record.rejectionOrigin === "provider_429",
        failureOrigin: record.failureOrigin ?? null,
        retryAfter: record.retryAfter ?? null,
        requests: snapshot.requests,
        tokens: snapshot.tokens,
      };
      observations.push(observation);

      const headersComplete = snapshot.requests.ratio !== null && snapshot.tokens.ratio !== null;
      const recovered = headersComplete &&
        snapshot.requests.ratio >= options.targetRatio &&
        snapshot.tokens.ratio >= options.targetRatio &&
        record.failureOrigin === null &&
        record.rejectionOrigin !== "provider_429";
      if (recovered) {
        return {
          label,
          passed: true,
          targetRatio: options.targetRatio,
          probes: observations.length,
          waitedMs: +(performance.now() - startedAt).toFixed(2),
          startHeadroom: snapshot,
          measuredSuccessfulUsageCostUsd: +measuredSuccessfulUsageCostUsd.toFixed(8),
          observations,
        };
      }

      if (!headersComplete) {
        return {
          label,
          passed: false,
          targetRatio: options.targetRatio,
          probes: observations.length,
          waitedMs: +(performance.now() - startedAt).toFixed(2),
          startHeadroom: snapshot,
          measuredSuccessfulUsageCostUsd: +measuredSuccessfulUsageCostUsd.toFixed(8),
          failureReason: "missing_rate_limit_headers",
          observations,
        };
      }
      if (record.failureOrigin !== null && record.rejectionOrigin !== "provider_429") {
        return {
          label,
          passed: false,
          targetRatio: options.targetRatio,
          probes: observations.length,
          waitedMs: +(performance.now() - startedAt).toFixed(2),
          startHeadroom: snapshot,
          measuredSuccessfulUsageCostUsd: +measuredSuccessfulUsageCostUsd.toFixed(8),
          failureReason: `recovery_probe_${record.failureOrigin}`,
          observations,
        };
      }

      const elapsedMs = performance.now() - startedAt;
      const remainingMs = options.timeoutMs - elapsedMs;
      if (probeIndex >= options.maxProbes || remainingMs <= 0) break;

      const waits = [250];
      if (snapshot.requests.ratio < options.targetRatio && snapshot.requests.resetMs !== null) {
        waits.push(snapshot.requests.resetMs + 100);
      }
      if (snapshot.tokens.ratio < options.targetRatio && snapshot.tokens.resetMs !== null) {
        waits.push(snapshot.tokens.resetMs + 100);
      }
      const retryAfterMs = parseRetryAfterMs(record.retryAfter);
      if (retryAfterMs !== null) waits.push(retryAfterMs + 100);
      await sleep(Math.min(Math.max(...waits), Math.max(0, remainingMs)));
    }

    const last = observations.at(-1);
    return {
      label,
      passed: false,
      targetRatio: options.targetRatio,
      probes: observations.length,
      waitedMs: +(performance.now() - startedAt).toFixed(2),
      startHeadroom: last ? { requests: last.requests, tokens: last.tokens } : null,
      measuredSuccessfulUsageCostUsd: +measuredSuccessfulUsageCostUsd.toFixed(8),
      failureReason: "rate_limit_headroom_not_recovered",
      observations,
    };
  }

  return waitForRateLimitRecovery;
}

/** How much of each limit a stage's responses reported left, and how many of them were at or under the threshold. */
export function summarizeRateLimitHeadroom(records: readonly Pick<RequestRecord, "rateLimit">[], { thresholdRatio }: { thresholdRatio: number }) {
  const requestRatios: number[] = [];
  const tokenRatios: number[] = [];
  for (const record of records) {
    const rateLimit: Partial<RateLimitHeaders> = record.rateLimit ?? {};
    for (const [remainingKey, limitKey, target] of [
      ["remainingRequests", "limitRequests", requestRatios],
      ["remainingTokens", "limitTokens", tokenRatios],
    ] as const) {
      const remaining = Number(rateLimit[remainingKey]);
      const limit = Number(rateLimit[limitKey]);
      if (Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0 && remaining >= 0) {
        target.push(remaining / limit);
      }
    }
  }
  const summarize = (ratios: number[]) => ({
    samples: ratios.length,
    minRatio: ratios.length > 0 ? +Math.min(...ratios).toFixed(4) : null,
    p10Ratio: ratios.length > 0 ? percentile(ratios, 0.10) : null,
    lowSamples: ratios.filter((ratio) => ratio <= thresholdRatio).length,
  });
  const requests = summarize(requestRatios);
  const tokens = summarize(tokenRatios);
  return {
    thresholdRatio,
    requests,
    tokens,
    lowRequestSamples: requests.lowSamples,
    lowTokenSamples: tokens.lowSamples,
  };
}
