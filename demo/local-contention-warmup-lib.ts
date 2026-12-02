/**
 * local-contention-warmup-lib.ts — the requests the local contention runner
 * sends through an arm before it measures it, and what it records about one
 * that fails.
 */
import { performance } from "node:perf_hooks";
import { sleep } from "./host-process-lib.ts";
import type { CredentialState, IdentityFixture } from "./identity-fixture-lib.ts";
import type { ContentionArm, ContentionWorkload, ManagedContentionArm } from "./local-contention-lib.ts";
import { buildLocalChatBody } from "./local-inference-lib.ts";
import { observeOpenAIStreamEvent } from "./openai-api-lib.ts";
import type { StreamObservation } from "./openai-api-lib.ts";

const FILLER = "The quick brown fox jumps over the lazy dog. ";
/** A prompt of exactly that many characters. */
export function warmupPrompt(chars: number): string {
  let text = "";
  while (text.length < chars) text += FILLER;
  return text.slice(0, chars);
}

/** What the summary keeps about one warm-up attempt that did not succeed. It names the credential and never carries it. */
export interface WarmupDiagnostic {
  seed: number;
  arm: string;
  pool: string | null;
  workloadClass: string;
  warmupRequestIndex: number;
  warmupRequestsPerClass: number;
  attempt: number;
  httpStatus: number | null;
  /** The start of what the server answered, when it answered a failure with anything. */
  responseBody: string | null;
  transportError: string | null;
  authTokenPresent: boolean;
  identity: string;
  credential: CredentialState | null;
  credentialRefreshedForThisAttempt: boolean;
  elapsedBenchmarkMs: number;
  latencyMs: number | null;
}

/** One warm-up request's outcome. */
export interface WarmupResult {
  arm: string;
  workload: string;
  index: number;
  /** The response's status. Null when none came. */
  status: number | null;
  ok: boolean;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Set for a request that did not succeed. */
  diagnostic: WarmupDiagnostic | null;
}

/** What the warm-up works with. */
export interface ContentionWarmupOptions {
  /**
   * The identity fixture. A token is read from it at every request, so that
   * it can re-mint one that is about to expire.
   */
  identity: Pick<IdentityFixture, "tokens" | "credentialState" | "refresh">;
  /** Each arm's chat completions address, by arm id. */
  armUrls: Readonly<Record<string, string>>;
  model: string;
  /** The sizes of each class's requests. */
  workload: Pick<
    ContentionWorkload,
    "batchInputChars" | "interactiveInputChars" | "batchMaxTokens" | "interactiveMaxTokens"
  >;
  warmupRequestsPerClass: number;
  /** The `performance.now()` the benchmark started at, which a diagnostic's elapsed time counts from. */
  benchmarkStartedAt: number;
  /** Waits until a managed arm holds a grant again, after a warm-up request met none. */
  waitForUsableGrant: (arm: ManagedContentionArm) => Promise<unknown>;
  /** Every attempt that did not succeed is added here, across the whole sweep. */
  diagnostics: WarmupDiagnostic[];
  /** The pause before a request is tried again after a 429. */
  retryPauseMs?: number;
}

/**
 * Requests issued before the measured trace and never recorded in it.
 *
 * Three separate costs are paid here rather than by the first measured request:
 * loading the weights, filling Ollama's prompt-prefix cache for both request
 * shapes, and giving Tyr's adaptive estimator its `minSamples` observations so
 * the pool stops reserving against an untuned GPT-4o proxy. Sequential on
 * purpose — a warm-up that itself contends would be measuring the thing it
 * exists to remove.
 */
export function contentionWarmup({
  identity, armUrls, model, workload: requestShape, warmupRequestsPerClass, benchmarkStartedAt, waitForUsableGrant,
  diagnostics, retryPauseMs = 250,
}: ContentionWarmupOptions) {
  /**
   * Everything a warm-up failure has to be able to say, and nothing it may.
   *
   * 0.33.2's five-seed sweep died in seed 5 on `moflux warm-up could not complete
   * batch 1/5 (last HTTP 401)` and that string is the whole of what it recorded.
   * It named neither the credential, nor its age, nor what the server said, so
   * the failure was indistinguishable between an expired benchmark token, a Tyr
   * that had lost its JWKS, a control plane that had rotated its agent identity,
   * and a genuine authorization bug — and the sweep had to be re-run to find out.
   * It was in fact the first: the fixture minted once at t=0 with a one-hour
   * expiry, and seed 5's warm-up ran at 64 minutes.
   *
   * The token is never included. A fingerprint and an expiry answer every
   * question a diagnostic needs to ask about a credential, and a benchmark
   * summary is a publishable artifact.
   */
  function warmupDiagnostic({
    seed,
    arm,
    workload,
    index,
    attempt,
    status,
    body,
    error,
    identityName,
    credentialBefore,
    credentialRefreshed,
    elapsedBenchmarkMs,
    latencyMs,
  }: {
    seed: number;
    arm: Readonly<ContentionArm>;
    workload: string;
    index: number;
    attempt: number;
    status: number | null;
    body: string | null;
    error: string | null;
    identityName: string;
    credentialBefore: CredentialState | null;
    credentialRefreshed: boolean;
    elapsedBenchmarkMs: number;
    latencyMs: number;
  }): WarmupDiagnostic {
    return {
      seed,
      arm: arm.id,
      pool: arm.pool,
      workloadClass: workload,
      warmupRequestIndex: index + 1,
      warmupRequestsPerClass,
      attempt,
      httpStatus: status ?? null,
      // Bounded: a provider error body is evidence, an unbounded one is a log bomb.
      responseBody: typeof body === "string" && body.length > 0 ? body.slice(0, 500) : null,
      transportError: error ?? null,
      authTokenPresent: arm.managed,
      identity: identityName,
      credential: credentialBefore,
      credentialRefreshedForThisAttempt: credentialRefreshed === true,
      elapsedBenchmarkMs: Math.round(elapsedBenchmarkMs),
      latencyMs: latencyMs ?? null,
    };
  }

  async function warmupRequest(
    arm: Readonly<ContentionArm>,
    seed: number,
    workload: string,
    index: number,
    { attempt = 1, refreshed = false }: {
      attempt?: number;
      /** True when the credential was replaced before this attempt. */
      refreshed?: boolean;
    } = {},
  ): Promise<WarmupResult> {
    const url = armUrls[arm.id];
    const isBatch = workload === "batch";
    const identityName = isBatch ? "noisy" : "premium";
    // Read through the accessor at request time. The fixture re-mints when a
    // token is approaching expiry, which is what a sweep longer than one token
    // lifetime needs and what 0.33.2 did not have.
    const bearer = arm.managed ? identity.tokens[identityName] : null;
    const credentialBefore = arm.managed ? identity.credentialState(identityName) : null;
    const startedAt = performance.now();
    let response: Response;
    try {
      response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(arm.managed ? { "x-tyr-identity-token": `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(
        buildLocalChatBody({
          model: model,
          prompt: warmupPrompt(
            isBatch ? requestShape.batchInputChars : requestShape.interactiveInputChars,
          ),
          maxOutputTokens: isBatch ? requestShape.batchMaxTokens : requestShape.interactiveMaxTokens,
          seed: 10_000 + seed * 100 + index,
          stream: true,
        }),
      ),
      });
    } catch (error) {
      return {
        arm: arm.id,
        workload,
        index,
        status: null,
        ok: false,
        latencyMs: +(performance.now() - startedAt).toFixed(1),
        promptTokens: null,
        completionTokens: null,
        diagnostic: warmupDiagnostic({
          seed,
          arm,
          workload,
          index,
          attempt,
          status: null,
          body: null,
          error: error instanceof Error ? error.message : String(error),
          identityName,
          credentialBefore,
          credentialRefreshed: refreshed,
          elapsedBenchmarkMs: performance.now() - benchmarkStartedAt,
          latencyMs: +(performance.now() - startedAt).toFixed(1),
        }),
      };
    }
    let usage: StreamObservation["usage"] = null;
    let chars = 0;
    let failureBody: string | null = null;
    if (response.ok && response.body) {
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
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
            const observed = observeOpenAIStreamEvent(parsed, "chat-completions");
            chars += observed.text.length;
            if (observed.usage) usage = observed.usage;
          }
        }
      }
    } else if (!response.ok) {
      // Kept rather than discarded: the body is where Tyr says whether the token
      // was expired, unverifiable, or simply not entitled to the pool.
      failureBody = await response.text().catch(() => "");
    }
    const ok = response.ok && chars > 0;
    const latencyMs = +(performance.now() - startedAt).toFixed(1);
    return {
      arm: arm.id,
      workload,
      index,
      status: response.status,
      ok,
      latencyMs,
      promptTokens: usage?.input ?? null,
      completionTokens: usage?.output ?? null,
      diagnostic: ok
        ? null
        : warmupDiagnostic({
            seed,
            arm,
            workload,
            index,
            attempt,
            status: response.status,
            body:
              failureBody ??
              (response.ok ? "streamed 0 characters with HTTP 200" : null),
            error: null,
            identityName,
            credentialBefore,
            credentialRefreshed: refreshed,
            elapsedBenchmarkMs: performance.now() - benchmarkStartedAt,
            latencyMs,
          }),
    };
  }

  async function warmupArm(arm: Readonly<ContentionArm>, seed: number) {
    const results: (WarmupResult & { attempts: number; credentialRefreshed: boolean })[] = [];
    // Interactive runs last so the adaptive arm enters the measured trace with
    // its owner visibly demanding the floor rather than inheriting a batch-last
    // warm-up state that has already released it.
    for (const workload of ["batch", "interactive"]) {
      for (let index = 0; index < warmupRequestsPerClass; index += 1) {
        let result: WarmupResult | null = null;
        let refreshed = false;
        for (let attempt = 1; attempt <= 8; attempt += 1) {
          result = await warmupRequest(arm, seed, workload, index, { attempt, refreshed });
          if (result.ok) {
            results.push({ ...result, attempts: attempt, credentialRefreshed: refreshed });
            break;
          }
          if (result.diagnostic) diagnostics.push(result.diagnostic);
          // A managed arm can land exactly in the deliberate grant-expiry gap.
          // Warm-up is a precondition, not offered load, so retry that local 429
          // after a usable grant rather than letting lease timing decide whether
          // the experiment starts.
          if (arm.managed && result.status === 429 && attempt < 8) {
            await waitForUsableGrant(arm);
            await sleep(retryPauseMs);
            continue;
          }
          // A 401 is retried exactly once, and only after forcing a new
          // credential, so the retry is a hypothesis being tested rather than a
          // loop that papers over the failure: if a freshly minted token is also
          // refused, the problem is not credential lifetime and the run must say
          // so rather than keep trying. Both attempts are already recorded.
          if (arm.managed && (result.status === 401 || result.status === 403) && !refreshed) {
            const before = identity.credentialState(
              workload === "batch" ? "noisy" : "premium",
            );
            const after = identity.refresh(
              workload === "batch" ? "noisy" : "premium",
              `http-${result.status}-during-warmup`,
            );
            console.warn(
              `${arm.id} warm-up ${workload} ${index + 1} got HTTP ${result.status}; ` +
                `credential ${before.fingerprint} (expired=${before.expired}) replaced by ` +
                `${after.fingerprint}, retrying once`,
            );
            refreshed = true;
            continue;
          }
          break;
        }
        if (!result?.ok) {
          const diagnostic = result?.diagnostic ?? null;
          throw new Error(
            `${arm.id} warm-up could not complete ${workload} ${index + 1}/${warmupRequestsPerClass} ` +
              `(last HTTP ${result?.status ?? "unknown"})\n` +
              `warm-up diagnostic: ${JSON.stringify(diagnostic, null, 2)}`,
          );
        }
      }
    }
    return results;
  }

  return { warmupDiagnostic, warmupRequest, warmupArm };
}
