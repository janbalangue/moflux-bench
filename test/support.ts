/** Shared builders for the load-generator unit tests. */
import { loadgenConfig, parseArgs, providerPath } from "../load/loadgen-config-lib.ts";
import { createLoadRun } from "../load/run-state-lib.ts";
import { buildTrace } from "../load/trace-lib.ts";
import type { LoadgenConfig } from "../types/loadgen-config.ts";
import type { LoadRun } from "../types/loadgen-run.ts";
import type { RequestClass, TraceEntry } from "../types/trace.ts";

/** A configuration from command-line flags, built the way the load generator builds one. */
export function configFrom(...flags: string[]): Readonly<LoadgenConfig> {
  return loadgenConfig(parseArgs(flags));
}

/** A run over a short generated trace. Later flags override the short defaults. */
export function runFrom(...flags: string[]): LoadRun {
  const config = configFrom("--duration-ms=1000", "--interactive-rps=5", "--batch-start-ms=400",
    "--batch-duration-ms=500", "--batch-rps=4", "--backoff-base-ms=1", ...flags);
  return createLoadRun(config, buildTrace(config), providerPath(config));
}

/** A trace entry with four attempts' worth of draws. */
export function entry(id: string, cls: RequestClass = "interactive", extra: Partial<TraceEntry> = {}): TraceEntry {
  return {
    id,
    class: cls,
    arrivalMs: 10,
    retryJitter: [1, 1, 1, 1],
    targetSlots: [0, 1, 2, 3],
    providerSeeds: [11, 12, 13, 14],
    ...extra,
  };
}

/** A server-sent event body: one `data:` frame per payload, strings sent as they are. */
export function sse(...payloads: (string | object)[]): string {
  return payloads.map((payload) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`).join("");
}

/** A streaming 200 response. */
export function streamResponse(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
}

/** A JSON response with the given status. */
export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body),
    { status, headers: { "content-type": "application/json", ...headers } });
}
