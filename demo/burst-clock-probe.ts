import { spawn as spawnProcess } from "node:child_process";
import { dig } from "../load/json-lib.ts";
import type { ClockProbeError, ClockProbeRow } from "../types/burst-timing.ts";
import type { ClockSample } from "../types/summary.ts";
import { captureClockSample } from "./burst-clock-lib.ts";

// Fixed read-only program. Each newline asks for one current paired reading;
// user input is only an integer correlation ID and is never executed.
export const CONTAINER_CLOCK_PROGRAM = `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!/^\\d{1,12}$/.test(line)) return;
  const before = Number(process.hrtime.bigint()) / 1e6;
  const epochMs = Date.now();
  const after = Number(process.hrtime.bigint()) / 1e6;
  process.stdout.write(JSON.stringify({ id: Number(line), epochMs,
    monotonicMs: (before + after) / 2, readSpanMs: after - before }) + "\\n");
});`;

/** A line the container program wrote: the request's id with one paired reading. */
type RemoteReading = ClockSample & { id: number };

function isRemoteReading(line: unknown): line is RemoteReading {
  return Number.isSafeInteger(dig(line, "id")) &&
    [dig(line, "epochMs"), dig(line, "monotonicMs"), dig(line, "readSpanMs")]
      .every((value) => typeof value === "number" && Number.isFinite(value));
}

/**
 * What the probe uses of the process it starts. `spawn` from
 * node:child_process returns one; a check can pass a stand-in.
 */
export interface ProbeProcess {
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  stdin: {
    on(event: "error", listener: () => void): unknown;
    write(line: string, done: (error?: Error | null) => void): unknown;
    end(): unknown;
  };
  stdout: {
    setEncoding(encoding: "utf8"): unknown;
    on(event: "data", listener: (chunk: string) => void): unknown;
  };
  stderr?: { resume(): unknown } | null;
  on(event: "error" | "exit", listener: () => void): unknown;
  once(event: "exit", listener: () => void): unknown;
  removeListener(event: "exit", listener: () => void): unknown;
  kill(signal: "SIGTERM" | "SIGKILL"): unknown;
}

/** Starts the process: `spawn` from node:child_process, or a stand-in for it. */
export type ProbeSpawn = (command: string, argv: string[], options: {
  cwd: string | undefined;
  env: NodeJS.ProcessEnv;
  stdio: ["pipe", "pipe", "pipe"];
}) => ProbeProcess;

export interface ClockProbeOptions {
  /** The program to start. */
  command?: string;
  /** The command's arguments up to and including the service. Given, they replace `compose exec -T <service>`. */
  args?: readonly string[] | null;
  /** The compose service whose clock is read. Needed unless `args` is given. */
  service?: string | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Aborting it fails every pending and later sample as "aborted" and stops the process. */
  signal?: AbortSignal | null;
  /** How long one sample may take before it is recorded as a timeout. */
  timeoutMs?: number;
  spawn?: ProbeSpawn;
}

/** A running probe. `sample` never rejects: a failed request is a row with an `error`. */
export interface ContainerClockProbe {
  sample(): Promise<ClockProbeRow>;
  stop(): Promise<void>;
}

/** A request that has been sent and not yet answered. */
interface PendingSample {
  sent: ClockSample;
  resolve: (row: ClockProbeRow) => void;
  timer: NodeJS.Timeout;
}

/**
 * Start one persistent `docker compose exec` clock reader. args is an optional
 * command prefix (including compose/exec/service); the fixed node program is
 * appended. sample() never exposes Docker stderr and returns explicit error
 * records so a failed capture cannot silently disappear from analysis.
 */
export async function startContainerClockProbe({ command = "docker", args, service, cwd, env = process.env,
  signal, timeoutMs = 1000, spawn = spawnProcess }: ClockProbeOptions = {}): Promise<ContainerClockProbe> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("Clock probe timeout must be positive");
  const prefix = args ?? (service ? ["compose", "exec", "-T", service] : null);
  if (!prefix) throw new Error("Clock probe requires a service or command prefix");
  const argv = [...prefix, "node", "-e", CONTAINER_CLOCK_PROGRAM];
  let child: ProbeProcess | undefined, stopped = false, failure: ClockProbeError | null = null, buffer = "", nextId = 0;
  let stopPromise: Promise<void> | undefined;
  const pending = new Map<number, PendingSample>();
  function finish(id: number, remote: ClockSample | null, error?: ClockProbeError): void {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id); clearTimeout(request.timer);
    const received = captureClockSample();
    request.resolve({ sampleId: id,
      hostSentEpochMs: request.sent.epochMs, hostSentMonotonicMs: request.sent.monotonicMs,
      hostSentReadSpanMs: request.sent.readSpanMs,
      hostReceivedEpochMs: received.epochMs, hostReceivedMonotonicMs: received.monotonicMs,
      hostReceivedReadSpanMs: received.readSpanMs,
      remoteEpochMs: remote?.epochMs ?? null, remoteMonotonicMs: remote?.monotonicMs ?? null,
      remoteReadSpanMs: remote?.readSpanMs ?? null, ...(error ? { error } : {}) });
  }
  function fail(code: ClockProbeError): void {
    failure ??= code;
    for (const id of pending.keys()) finish(id, null, code);
  }
  function abort(): void { fail("aborted"); void stop(); }
  if (signal?.aborted) failure = "aborted";
  else {
    try {
      child = spawn(command, argv, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
      child.on("error", () => fail("spawn_error"));
      child.on("exit", () => fail(stopped ? "stopped" : "process_exited"));
      child.stdin.on("error", () => fail("write_error"));
      // Drain output without saving command lines, container errors or secrets.
      child.stderr?.resume();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.length > 8192) { fail("invalid_response"); void stop(); return; }
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          let remote: unknown;
          try { remote = JSON.parse(line); } catch { fail("invalid_response"); void stop(); return; }
          if (!isRemoteReading(remote)) {
            fail("invalid_response"); void stop(); return;
          }
          finish(remote.id, remote);
        }
      });
      signal?.addEventListener("abort", abort, { once: true });
    } catch { failure = "spawn_error"; }
  }
  function sample(): Promise<ClockProbeRow> {
    const id = ++nextId, sent = captureClockSample();
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(id, null, "timeout"), timeoutMs);
      pending.set(id, { sent, resolve, timer });
      if (failure || stopped || !child) finish(id, null, failure ?? "stopped");
      else {
        try { child.stdin.write(`${id}\n`, (error) => { if (error) finish(id, null, "write_error"); }); }
        catch { finish(id, null, "write_error"); }
      }
    });
  }
  async function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    stopped = true; signal?.removeEventListener("abort", abort); fail(failure ?? "stopped");
    stopPromise = new Promise((resolve) => {
      // The process is started at most once, before anything can call stop().
      const started = child;
      if (!started || started.exitCode !== null || started.signalCode !== null) { resolve(); return; }
      let timer: NodeJS.Timeout | undefined;
      const done = () => { clearTimeout(timer); resolve(); };
      started.once("exit", done);
      started.stdin.end();
      started.kill("SIGTERM");
      timer = setTimeout(() => { started.kill("SIGKILL"); started.removeListener("exit", done); resolve(); }, 500);
    });
    return stopPromise;
  }
  return { sample, stop };
}
