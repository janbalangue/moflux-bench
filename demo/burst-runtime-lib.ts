import { createServer } from "node:http";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { BURST_CLOCK_LIMITS, captureClockSample } from "./burst-clock-lib.ts";
import { startContainerClockProbe } from "./burst-clock-probe.ts";
import type { ClockProbeOptions, ContainerClockProbe } from "./burst-clock-probe.ts";
import { waitForBurstHostReady } from "./burst-host-preflight-lib.ts";
import type { HostPreflightOptions, HostPreflightRun } from "./burst-host-preflight-lib.ts";
import { BURST_CLOCK_PREFLIGHT_MS, burstV4Preflight } from "./burst-v4-analysis-lib.ts";
import { dig } from "../load/json-lib.ts";
import type {
  BurstClockCapture,
  BurstClockPreflight,
  BurstSetupReport,
  BurstTiming,
  ClockProbeRow,
} from "../types/burst-timing.ts";

export const BURST_PROBE_SERVICES = Object.freeze({ tyr: "tyr-moflux", latchflo: "latchflo" });
const MAX_REPORT_BYTES = 4096;
const PROBE_START_ATTEMPTS = 20;

/** Waits for a number of milliseconds. It rejects when the run is aborted. */
type Sleep = (ms: number) => unknown;

/**
 * Paired host readings and container probes on independent loops, so a slow
 * probe cannot thin the host series. Every failed probe stays as a row.
 */
function startCapture(probes: Record<string, ContainerClockProbe>, { sleep, signal }: {
  sleep: Sleep;
  signal: AbortSignal | null | undefined;
}): { failed: () => boolean; stop: () => Promise<BurstClockCapture> } {
  const clockSamples = [captureClockSample()];
  const clockAlignment = Object.fromEntries(Object.keys(probes).map((name): [string, ClockProbeRow[]] => [name, []]));
  const errors: string[] = [];
  let running = true;
  // "cancelled" is the value saved in the evidence, so it keeps its spelling.
  const guard = (loop: () => Promise<void>) => loop().catch(() => { errors.push(signal?.aborted ? "cancelled" : "clock_capture_failed"); });
  const loops = [guard(async () => {
    while (running) {
      await sleep(BURST_CLOCK_LIMITS.sampleIntervalMs);
      if (running) clockSamples.push(captureClockSample());
    }
  }), ...Object.entries(probes).map(([name, probe]) => guard(async () => {
    while (running) {
      clockAlignment[name].push(await probe.sample());
      if (running) await sleep(BURST_CLOCK_LIMITS.sampleIntervalMs);
    }
  }))];
  return {
    failed: () => errors.length > 0,
    async stop() {
      running = false;
      await Promise.all(loops);
      // Keep a real endpoint even when the last regular tick preceded completion.
      if (!signal?.aborted) {
        const last = await Promise.all(Object.values(probes).map((probe) => probe.sample()));
        Object.keys(probes).forEach((name, index) => clockAlignment[name].push(last[index]));
      }
      clockSamples.push(captureClockSample());
      return { clockSamples, clockAlignment, errors };
    },
  };
}

const describeFailures = (failures: Record<string, unknown[]>): string => Object.entries(failures)
  .map(([source, reasons]) => `${source}: ${reasons.join(", ")}`).join("; ");

/** Both preflights, as `writePreflight` receives them. The host part is null until the host check has run. */
export interface BurstPreflight {
  schemaVersion: 1;
  host: HostPreflightRun | null;
  clock: BurstClockPreflight;
}

export interface BurstRuntimeOptions {
  /** The `docker` arguments that select the compose project. `exec -T <service>` is added for each probe. */
  dockerArgs: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal | null;
  sleep: Sleep;
  /** Reads the host's memory pressure and swap counters. */
  readPressure: NonNullable<HostPreflightOptions["readPressure"]>;
  /** Reads the managed arm's pool stats, which the readiness endpoint answers from. */
  readPoolStats: () => unknown;
  /** Saves the preflight evidence. Called and awaited after the clock check, and again after the host check. */
  writePreflight: (preflight: BurstPreflight) => unknown;
  onProgress?: (message: string) => void;
  /** How long the clock preflight lasts. */
  clockPreflightMs?: number;
  /** Stand-ins for the container probe and the host check. */
  startProbe?: (options: Pick<ClockProbeOptions, "args" | "cwd" | "env" | "signal">) => Promise<ContainerClockProbe>;
  waitForHost?: (options: Pick<HostPreflightOptions, "readPressure" | "sleep" | "signal">) => Promise<HostPreflightRun>;
}

/** A started runtime: where the load generator asks for readiness, the preflight evidence, and how to stop. */
export interface BurstRuntime {
  readinessUrl: string;
  preflight: BurstPreflight;
  /** Ends the capture and the endpoint, and returns the measured trace's timing. A second call returns the same promise. */
  stop: () => Promise<BurstTiming>;
}

/**
 * Read-only burst-recovery-v4 runtime: a full-duration clock preflight, a host
 * memory preflight, then clock capture and a loopback readiness endpoint for
 * the measured trace. No policy change, model request or host mutation. Either
 * preflight failing throws before any trace request is sent.
 */
export async function startBurstRuntime({ dockerArgs, cwd, env, signal, sleep,
  readPressure, readPoolStats, writePreflight, onProgress = () => {},
  clockPreflightMs = BURST_CLOCK_PREFLIGHT_MS, startProbe = startContainerClockProbe,
  waitForHost = waitForBurstHostReady }: BurstRuntimeOptions): Promise<BurstRuntime> {
  const probes: Record<string, ContainerClockProbe> = {};
  const setupReports: BurstSetupReport[] = [];
  let capture: ReturnType<typeof startCapture> | null = null, server: Server | null = null;
  let stopped: Promise<BurstTiming> | null = null;
  const stop = () => stopped ??= (async () => {
    const timing = capture ? await capture.stop()
      : { clockSamples: [], clockAlignment: {}, errors: ["capture_not_started"] };
    // The endpoint is created at most once, before stop() can be reached with it set.
    const listening = server;
    if (listening) {
      listening.closeAllConnections();
      await new Promise((resolve) => listening.close(resolve));
    }
    await Promise.all(Object.values(probes).map((probe) => probe.stop()));
    return { ...timing, setupReports };
  })();
  try {
    for (const [name, service] of Object.entries(BURST_PROBE_SERVICES)) {
      probes[name] = await startProbe({ args: [...dockerArgs, "exec", "-T", service], cwd, env, signal });
    }
    // docker exec start-up delays a probe's first answers. Wait for a live
    // one so that start-up is not recorded as missing clock evidence.
    for (const [name, probe] of Object.entries(probes)) {
      let live = false;
      for (let attempt = 0; attempt < PROBE_START_ATTEMPTS && !live; attempt++) {
        if (signal?.aborted) throw signal.reason ?? new Error("burst preflight canceled");
        live = !(await probe.sample()).error;
      }
      if (!live) throw new Error(`burst clock probe for ${name} did not answer; trial not started`);
    }
    onProgress(`checking host and container clocks for ${Math.round(clockPreflightMs / 1000)} s before collection`);
    const preflightCapture = startCapture(probes, { sleep, signal });
    const startedMono = performance.now();
    let clockTiming: BurstClockCapture;
    try {
      // A dead capture loop cannot recover; stop waiting and retain the evidence.
      while (!preflightCapture.failed() && performance.now() - startedMono < clockPreflightMs) {
        await sleep(Math.min(1000, Math.max(1, clockPreflightMs - (performance.now() - startedMono))));
      }
    } finally { clockTiming = await preflightCapture.stop(); }
    const preflight: BurstPreflight = { schemaVersion: 1, host: null,
      clock: { requiredDurationMs: clockPreflightMs, durationMs: performance.now() - startedMono, ...clockTiming } };
    await writePreflight(preflight);
    const clock = burstV4Preflight(preflight, { requiredClockDurationMs: clockPreflightMs }).clock;
    if (!clock.passed) {
      throw new Error(`burst clock preflight failed (${describeFailures(clock.failures)}); trial not started`);
    }
    // A clock check that passed has a fitted slew and a bound for each container.
    onProgress(`clock preflight passed: host slew ${Number(clock.host.fittedSlewPpm).toFixed(1)} ppm, ` +
      `container alignment within ${Math.max(Number(clock.tyr.maxUncertaintyMs), Number(clock.latchflo.maxUncertaintyMs))} ms`);
    onProgress("waiting for 10 s of normal memory pressure with no new swap-outs");
    preflight.host = await waitForHost({ readPressure, sleep, signal });
    await writePreflight(preflight);
    const host = burstV4Preflight(preflight, { requiredClockDurationMs: clockPreflightMs }).host;
    if (!host.passed) {
      throw new Error(`burst host preflight failed (${host.reason}): no 10 s of normal memory pressure ` +
        "without swap-out growth within 60 s; trial not started");
    }
    onProgress("host preflight passed: memory pressure normal and swap-outs flat");
    // Preflight evidence stays separate from the measured capture.
    capture = startCapture(probes, { sleep, signal });
    const route = `/${randomBytes(24).toString("hex")}`;
    const endpoint = createServer(async (request, response) => {
      if (request.url !== route || !["GET", "POST"].includes(request.method ?? "")) { response.writeHead(404).end(); return; }
      try {
        if (request.method === "POST") {
          // The load generator's checkpoint verdict, shown as soon as it exists.
          let body = "";
          for await (const chunk of request) {
            body += chunk;
            if (body.length > MAX_REPORT_BYTES) throw new Error("report too large");
          }
          const report: unknown = JSON.parse(body);
          const listed = dig(report, "reasons");
          const reasons = Array.isArray(listed) ? listed.filter((r: unknown): r is string => typeof r === "string").slice(0, 16) : [];
          const status = dig(report, "status") === "ready" ? "ready" : "missed";
          setupReports.push({ receivedAtEpochMs: Date.now(), status, reasons });
          onProgress(status === "ready" ? "setup readiness confirmed before setup request 1"
            : `SETUP READINESS MISSED (${reasons.join(", ") || "unknown"}); this trial is invalid, arrivals continue unchanged`);
          response.writeHead(204).end();
          return;
        }
        const sampleStartedAtEpochMs = Date.now();
        const batch = dig(await readPoolStats(), "admissionClasses", "classes", "batch");
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ sampleStartedAtEpochMs, observedAtEpochMs: Date.now(),
          batchInFlight: dig(batch, "inFlight") ?? null,
          batchProtectedConcurrent: dig(batch, "limits", "protectedConcurrent") ?? null }));
      } catch { response.writeHead(503).end(JSON.stringify({ error: "readiness_unavailable" })); }
    });
    server = endpoint;
    await new Promise<void>((resolve, reject) => {
      endpoint.once("error", reject);
      endpoint.listen(0, "127.0.0.1", resolve);
    });
    const address = endpoint.address();
    // A server listening on a TCP port reports an address record, never a pipe name.
    const port = typeof address === "object" ? address?.port : undefined;
    return { readinessUrl: `http://127.0.0.1:${port}${route}`, preflight, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
