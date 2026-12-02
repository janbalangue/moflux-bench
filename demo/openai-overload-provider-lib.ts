/**
 * openai-overload-provider-lib.ts — one request of the OpenAI overload
 * experiment: the headers it is sent with, what the response's headers and
 * stream say, and the record the runner keeps of it.
 *
 * Nothing here knows an address. The caller names the URL of every request,
 * so the provider's own address stands only in the runner.
 */
import { performance } from "node:perf_hooks";
import { dig } from "../load/json-lib.ts";
import type { OverloadRequest, RateLimitHeaders, RequestRecord, TokenPricing } from "../types/openai.ts";

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

/** What a response's headers say about its request: the provider's id and rate limits, and Tyr's admission decision. */
export function capturedHeaders(response: Response) {
  const get = (name: string) => response.headers.get(name);
  const rateLimit: RateLimitHeaders = {
    limitRequests: get("x-ratelimit-limit-requests"),
    remainingRequests: get("x-ratelimit-remaining-requests"),
    resetRequests: get("x-ratelimit-reset-requests"),
    limitTokens: get("x-ratelimit-limit-tokens"),
    remainingTokens: get("x-ratelimit-remaining-tokens"),
    resetTokens: get("x-ratelimit-reset-tokens"),
  };
  return {
    providerRequestId: get("x-request-id"),
    retryAfter: get("retry-after"),
    rateLimit,
    admission: {
      outcome: get("x-admission-outcome"),
      reason: get("x-admission-reason"),
      admissionClass: get("x-admission-class"),
      revision: get("x-admission-revision"),
      reservedTokens: get("x-admission-reserved-tokens"),
    },
  };
}

/** What a streamed response carried: when its first text arrived, how much text there was, and the usage it ended with. */
export interface StreamReading {
  /** From `startedAt` to the first text. Null when no text arrived. */
  ttftMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  textChars: number;
}

export async function parseStream(response: Response, startedAt: number): Promise<StreamReading> {
  let ttftMs: number | null = null;
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;
  let textChars = 0;
  if (!response.body) return { ttftMs, promptTokens, completionTokens, textChars };

  const decoder = new TextDecoder();
  let buffer = "";
  const consume = (frame: string) => {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const content = dig(parsed, "choices", "0", "delta", "content");
      if (typeof content === "string" && content.length > 0) {
        if (ttftMs === null) ttftMs = performance.now() - startedAt;
        textChars += content.length;
      }
      const sentPromptTokens = dig(parsed, "usage", "prompt_tokens");
      const sentCompletionTokens = dig(parsed, "usage", "completion_tokens");
      if (isFiniteNumber(sentPromptTokens)) promptTokens = sentPromptTokens;
      if (isFiniteNumber(sentCompletionTokens)) completionTokens = sentCompletionTokens;
    }
  };

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      consume(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consume(buffer);
  return { ttftMs, promptTokens, completionTokens, textChars };
}

/** What every request of a run is sent with. */
export interface OverloadProviderOptions {
  /** Sent as the bearer token. */
  apiKey: string;
  model: string;
  /** What a successful request's usage is priced at. */
  pricing: TokenPricing;
  /** How long a request may take before it is abandoned and recorded as a transport failure. */
  requestTimeoutMs: number;
  /** Sent as `openai-project` when given. */
  project?: string;
  /** Sent as `openai-organization` when given. */
  organization?: string;
}

/** One request to send. */
export interface ProviderCall {
  /** "direct", "static" or "moflux". Only the MoFlux arm's failures can be Tyr's own. */
  arm: string;
  request: OverloadRequest;
  url: string;
  /** Sent to Tyr as the caller's identity. Null for a request that goes straight to the provider. */
  identityToken: string | null;
  run: number;
  scheduledOffsetMs: number;
  /** How late the request left, which the record keeps. */
  dispatchDelayMs: number;
}

/**
 * The sender of a run's requests. `providerRequest` never throws: a request
 * that fails, is refused or times out comes back as a record that says so.
 */
export function overloadProvider({ apiKey, model, pricing, requestTimeoutMs, project, organization }: OverloadProviderOptions) {
  function authHeaders({ identityToken }: { identityToken: string | null }) {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      ...(project ? { "openai-project": project } : {}),
      ...(organization ? { "openai-organization": organization } : {}),
      ...(identityToken ? { "x-tyr-identity-token": `Bearer ${identityToken}` } : {}),
    };
  }

  async function providerRequest({
    arm,
    request,
    url,
    identityToken,
    run,
    scheduledOffsetMs,
    dispatchDelayMs,
  }: ProviderCall): Promise<RequestRecord> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    const startedAt = performance.now();
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: authHeaders({ identityToken }),
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: request.prompt }],
          stream: true,
          stream_options: { include_usage: true },
          max_completion_tokens: request.maxOutputTokens,
          reasoning_effort: "none",
        }),
        signal: controller.signal,
      });
      const headersMs = performance.now() - startedAt;
      const headers = capturedHeaders(response);
      const admissionReason = headers.admission.reason;
      const providerAttempted = arm === "moflux"
        ? admissionReason === null && ![401, 403, 503].includes(response.status)
        : true;

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        const rejectionOrigin =
          response.status === 429 && admissionReason !== null
            ? "moflux_local"
            : response.status === 429
              ? "provider_429"
              : null;
        const failureOrigin =
          rejectionOrigin !== null
            ? null
            : arm === "moflux" && !providerAttempted
              ? "moflux_gateway"
              : "provider";
        return {
          run,
          arm,
          requestId: request.requestId,
          workloadClass: request.workloadClass,
          scheduledOffsetMs,
          dispatchDelayMs: +dispatchDelayMs.toFixed(2),
          ok: false,
          status: response.status,
          headersMs: +headersMs.toFixed(2),
          providerAttempted,
          rejectionOrigin,
          failureOrigin,
          admissionReason,
          admissionClass: headers.admission.admissionClass,
          admissionRevision: headers.admission.revision,
          providerRequestId: headers.providerRequestId,
          rateLimit: headers.rateLimit,
          retryAfter: headers.retryAfter,
          error: body.slice(0, 300),
        };
      }

      const stream = await parseStream(response, startedAt);
      const latencyMs = performance.now() - startedAt;
      if (!(stream.textChars > 0) || !isFiniteNumber(stream.promptTokens) || !isFiniteNumber(stream.completionTokens)) {
        return {
          run,
          arm,
          requestId: request.requestId,
          workloadClass: request.workloadClass,
          scheduledOffsetMs,
          dispatchDelayMs: +dispatchDelayMs.toFixed(2),
          ok: false,
          status: response.status,
          headersMs: +headersMs.toFixed(2),
          latencyMs: +latencyMs.toFixed(2),
          providerAttempted: true,
          rejectionOrigin: null,
          failureOrigin: "provider",
          admissionReason,
          admissionClass: headers.admission.admissionClass,
          admissionRevision: headers.admission.revision,
          providerRequestId: headers.providerRequestId,
          rateLimit: headers.rateLimit,
          retryAfter: headers.retryAfter,
          error: "OpenAI stream omitted response text or final usage accounting",
        };
      }

      const actualCostUsd =
        (stream.promptTokens * pricing.input + stream.completionTokens * pricing.output) / 1_000_000;
      return {
        run,
        arm,
        requestId: request.requestId,
        workloadClass: request.workloadClass,
        scheduledOffsetMs,
        dispatchDelayMs: +dispatchDelayMs.toFixed(2),
        ok: true,
        status: response.status,
        headersMs: +headersMs.toFixed(2),
        ttftMs: +(stream.ttftMs ?? latencyMs).toFixed(2),
        latencyMs: +latencyMs.toFixed(2),
        promptTokens: stream.promptTokens,
        completionTokens: stream.completionTokens,
        outputChars: stream.textChars,
        actualCostUsd: +actualCostUsd.toFixed(8),
        providerAttempted: true,
        rejectionOrigin: null,
        failureOrigin: null,
        admissionReason,
        admissionClass: headers.admission.admissionClass,
        admissionRevision: headers.admission.revision,
        providerRequestId: headers.providerRequestId,
        rateLimit: headers.rateLimit,
        retryAfter: headers.retryAfter,
      };
    } catch (error) {
      return {
        run,
        arm,
        requestId: request.requestId,
        workloadClass: request.workloadClass,
        scheduledOffsetMs,
        dispatchDelayMs: +dispatchDelayMs.toFixed(2),
        ok: false,
        status: null,
        providerAttempted: arm !== "moflux",
        rejectionOrigin: null,
        failureOrigin: "transport",
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { authHeaders, providerRequest };
}
