/**
 * host-process-lib.ts — supervision for the processes the demo runs on the
 * host rather than in Docker: the provider simulator, the replicas, and the
 * load generator.
 *
 * This exists because a startup failure here used to be reported as a bare
 * "timed out waiting for <label>; last result: fetch failed" with no other
 * evidence, which is true of every possible cause and therefore useful for
 * none of them. Three failures were indistinguishable:
 *
 *   - the port was already taken, so the child died on EADDRINUSE
 *   - the child was killed by a signal before it could listen
 *   - the child was alive and simply slower than the timeout
 *
 * The liveness guard checked only `child.exitCode`, which stays `null` when a
 * process is terminated by a signal, so a killed child was reported as a
 * timeout after the full wait with nothing on stderr. Every helper here
 * reports which of the three happened, and the recent output of the child
 * that failed.
 *
 * Extracted from present.mjs so demo/verify-host-supervision.ts can exercise
 * it against real processes without Docker.
 */

import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { get as httpGet, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { get as httpsGet } from "node:https";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { dig } from "../load/json-lib.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RED = "\u001b[31m";
const DIM = "\u001b[2m";
const OFF = "\u001b[0m";

/** Keep the tail small: it goes into an error message, not a log file. */
const OUTPUT_LINES = 12;
const OUTPUT_CHARS = 2000;

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchWithTimeout(url: string | URL, options: RequestInit = {}, timeoutMs = 1500): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
}

/**
 * One-shot HTTP probe for readiness checks.
 *
 * Host demo processes are intentionally short-lived and repeatedly reuse the
 * same ports between arms. Using the process-global fetch/Undici dispatcher
 * here lets a keep-alive socket from the process that just exited be reused
 * against its successor. A readiness probe should establish fresh
 * connectivity, not test the state of an unrelated connection pool, so it
 * disables connection pooling explicitly.
 */
export function probeHttp(url: string | URL, timeoutMs = 1200, signal: AbortSignal | undefined = undefined): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const get = parsed.protocol === "https:" ? httpsGet : httpGet;
    const request = get(
      parsed,
      { agent: false, headers: { connection: "close" }, signal },
      (response: IncomingMessage) => {
        const status = response.statusCode ?? 0;
        response.resume();
        response.once("end", () => resolve({ status }));
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`HTTP probe timed out after ${timeoutMs}ms`));
    });
    request.once("error", reject);
  });
}

/**
 * Scrape that reads a body on a connection it does not share with anyone.
 *
 * Same reasoning as `probeHttp`, and the same hazard it was written for, but
 * the consequence here is worse than a bad readiness answer. The presenter
 * serves both a Tyr container and a host replica on the *same* loopback port at
 * different points in a run — `127.0.0.1:8101` is `bench-tyr-r1` during the
 * MoFlux arm and a `arms/replica.ts` process during a local arm. A pooled
 * keep-alive socket left over from one of them will happily answer a request
 * meant for the other, with a perfectly valid `200` and an entirely wrong body.
 *
 * A URL therefore cannot identify which server replied, so this refuses to
 * reuse a connection and callers still assert on what came back.
 */
export function fetchTextFresh(url: string | URL, timeoutMs = 2000, headers: OutgoingHttpHeaders = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const get = parsed.protocol === "https:" ? httpsGet : httpGet;
    const request = get(
      parsed,
      { agent: false, headers: { ...headers, connection: "close" } },
      (response: IncomingMessage) => {
        const status = response.statusCode ?? 0;
        response.setEncoding("utf8");
        let text = "";
        response.on("data", (chunk: string) => { text += chunk; });
        response.once("end", () => resolve({ status, text }));
        response.once("error", reject);
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`HTTP scrape of ${url} timed out after ${timeoutMs}ms`));
    });
    request.once("error", reject);
  });
}

/** What `launchCommand` records on the child it starts. */
export interface HostChildState {
  label: string;
  /** The process group this launch owns. Null once that group is gone, and on Windows. */
  hostProcessGroup: number | null;
  /** True once the child's output has closed. */
  hostClosed: boolean;
  /** The last few lines the child wrote, with secrets redacted. */
  recentOutput: string[];
  startedAt: number;
  outputLogFile: string | null;
  /** Why the output log could not be written, if it could not. */
  outputLogError: string | null;
  outputRedactions: string[];
}

/** A process started by `launchCommand`, with what the launch recorded on it. */
export type HostChild = ChildProcessByStdio<null, Readable, Readable> & HostChildState;

/** How a child ended, as far as these helpers read it. Any child process has both fields. */
export interface ChildExit {
  signalCode?: NodeJS.Signals | null;
  exitCode?: number | null;
}

/** A child whose recent output can go into an error message. */
export interface ChildOutput {
  recentOutput?: readonly string[] | null;
}

/** A process that can be signaled, alone or with its group. */
export interface KillableChild {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export const hostChildren = new Set<HostChild>();

/**
 * True while a process of the group this launch owns is still running.
 *
 * The kernel has two ways to say that none is. `ESRCH` means the group no
 * longer exists. `EPERM` means it still has an entry but nothing in it can be
 * signaled, which is what macOS answers for a group whose processes have all
 * exited and are waiting to be collected. A child sits in that state between
 * its exit and the next turn of this process's event loop, so a probe made in
 * between sees it. Treating that answer as a failure ended a demo with
 * "kill EPERM" while it was only stopping a process that had already exited.
 */
function ownedGroupAlive(child: { hostProcessGroup?: number | null } | null | undefined): boolean {
  if (!child?.hostProcessGroup) return false;
  try { process.kill(-child.hostProcessGroup, 0); return true; }
  catch (error) {
    const code = dig(error, "code");
    if (code !== "ESRCH" && code !== "EPERM") throw error;
    // Once nothing in the owned group is running, retire its identifier
    // permanently: the number can be given to an unrelated group later.
    child.hostProcessGroup = null;
    return false;
  }
}

export function killChildTree(child: KillableChild | null | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * How a child ended, or null if it is still running.
 *
 * `exitCode` alone is not enough: a process terminated by a signal reports
 * `exitCode === null` and `signalCode === "SIGKILL"`. Treating that as "still
 * running" is what turned a kill into a silent timeout.
 */
export function describeChildExit(child: ChildExit | null | undefined): string | null {
  if (!child) return null;
  if (child.signalCode !== null && child.signalCode !== undefined) {
    return `killed by signal ${child.signalCode}`;
  }
  if (child.exitCode !== null && child.exitCode !== undefined) {
    return `exit code ${child.exitCode}`;
  }
  return null;
}

function recordOutput(child: HostChild, stream: string, chunk: unknown): void {
  const lines = sanitizeOutput(child, chunk).split("\n").filter((line) => line.trim().length > 0);
  for (const line of lines) child.recentOutput.push(`${stream}: ${line}`);
  while (child.recentOutput.length > OUTPUT_LINES) child.recentOutput.shift();
}

function sanitizeOutput(child: { outputRedactions?: readonly string[] | null } | null | undefined, chunk: unknown): string {
  let value = String(chunk);
  for (const secret of child?.outputRedactions ?? []) {
    if (secret) value = value.split(secret).join("[REDACTED]");
  }
  return value;
}

/**
 * The last thing the child said, for inclusion in an error message. A child
 * that was killed says nothing at all, so the absence is itself reported —
 * silence and "I never looked" must not read the same way.
 */
export function childOutputTail(child: ChildOutput | null | undefined): string {
  if (!child) return "";
  if (!child.recentOutput || child.recentOutput.length === 0) {
    return "; the process wrote nothing to stdout or stderr";
  }
  const tail = child.recentOutput.join(" | ").slice(-OUTPUT_CHARS);
  return `; last output: ${tail}`;
}

function appendPersistentOutput(child: HostChild, stream: string, chunk: unknown): void {
  if (!child.outputLogFile) return;
  try {
    const safe = sanitizeOutput(child, chunk);
    appendFileSync(child.outputLogFile, `${stream}: ${safe}`);
    if (!safe.endsWith("\n")) appendFileSync(child.outputLogFile, "\n");
  } catch (error) {
    child.outputLogError ??= error instanceof Error ? error.message : String(error);
  }
}

export interface LaunchOptions {
  /** Copy the child's stdout to this process's, dimmed. Its stderr is always copied. */
  echo?: boolean;
  /** Keep everything the child writes in this file. */
  logFile?: string | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Secrets to replace in everything recorded or echoed. */
  redactions?: Iterable<unknown>;
}

export function launchCommand(
  label: string,
  command: string,
  argv: readonly string[],
  { echo = false, logFile = null, cwd = ROOT, env = process.env, redactions = [] }: LaunchOptions = {},
): HostChild {
  const spawned = spawn(command, argv, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const child: HostChild = Object.assign(spawned, {
    label,
    hostProcessGroup: process.platform !== "win32" ? spawned.pid ?? null : null,
    hostClosed: false,
    recentOutput: [],
    startedAt: Date.now(),
    outputLogFile: logFile ? path.resolve(logFile) : null,
    outputLogError: null,
    outputRedactions: [...redactions].filter(Boolean).map(String),
  });
  if (child.outputLogFile) {
    mkdirSync(path.dirname(child.outputLogFile), { recursive: true });
    writeFileSync(
      child.outputLogFile,
      // Do not persist argv: callers may use command-line bearer credentials.
      `# ${label}\n# command: ${command}\n# startedAt: ${new Date(child.startedAt).toISOString()}\n`,
    );
  }
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    recordOutput(child, "stdout", chunk);
    appendPersistentOutput(child, "stdout", chunk);
    if (echo) process.stdout.write(`${DIM}[${label}] ${sanitizeOutput(child, chunk)}${OFF}`);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    recordOutput(child, "stderr", chunk);
    appendPersistentOutput(child, "stderr", chunk);
    process.stderr.write(`${RED}[${label}] ${sanitizeOutput(child, chunk)}${OFF}`);
  });
  hostChildren.add(child);
  child.on("close", () => {
    child.hostClosed = true;
    // A detached worker may ignore SIGTERM and have no inherited stdio. Its
    // leader's close event therefore does not end ownership of the group.
    if (!ownedGroupAlive(child)) hostChildren.delete(child);
  });
  return child;
}

export function launchNode(label: string, script: string, argv: readonly string[], options: LaunchOptions = {}): HostChild {
  return launchCommand(
    label,
    process.execPath,
    [path.join(ROOT, script), ...argv],
    options,
  );
}


/**
 * Waits for a child-process output marker.
 *
 * Some host processes can signal readiness more authoritatively than a client
 * probe. provider-sim prints its startup banner from the `server.listen()`
 * callback, after the listening socket is bound. Waiting for that marker avoids
 * putting Node's HTTP client/parser/proxy configuration into the startup path.
 */
export async function waitForChildOutput(child: (ChildOutput & ChildExit & { label?: string }) | null | undefined, marker: string, {
  timeoutMs = 15000,
  label = child?.label ?? "child process",
  pollMs = 50,
}: { timeoutMs?: number; label?: string; pollMs?: number } = {}): Promise<{ marker: string; line: string }> {
  if (!child) throw new Error(`${label} child process is required`);
  if (typeof marker !== "string" || marker.length === 0) {
    throw new Error(`${label} readiness marker must be a non-empty string`);
  }

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  for (;;) {
    const output = child.recentOutput?.join("\n") ?? "";
    if (output.includes(marker)) {
      // The matched line is returned as well as the marker, because a banner
      // often carries the only identity the process will ever volunteer.
      // Readiness and identity are separate questions and a caller that needs
      // both should not have to re-scan the buffer to get the second.
      const line = output.split("\n").find((candidate) => candidate.includes(marker)) ?? "";
      return { marker, line };
    }

    const ended = describeChildExit(child);
    if (ended) {
      throw new Error(
        `${label} process exited before readiness (${ended})${childOutputTail(child)}`,
      );
    }
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }

  const elapsedMs = Date.now() - startedAt;
  throw new Error(
    `timed out waiting for ${label} readiness marker after ${elapsedMs}ms` +
      `; expected output containing ${JSON.stringify(marker)}` +
      `${childOutputTail(child)}`,
  );
}

export async function terminateHostChild(child: HostChild | null | undefined, graceMs = 1500): Promise<void> {
  if (!child) return;
  const owned = Boolean(child.hostProcessGroup);
  const running = () => owned ? ownedGroupAlive(child) : !child.hostClosed;
  if (running()) killChildTree(child, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (running() && Date.now() < deadline) await sleep(25);
  if (running()) {
    // Escalate only this launchCommand's recorded group, even when its leader
    // closed already and the surviving workers have no inherited pipes.
    killChildTree(child, "SIGKILL");
    const forceDeadline = Date.now() + 500;
    while (running() && Date.now() < forceDeadline) await sleep(25);
  }
  // The group can be found empty before this process has collected the
  // child's exit. Callers read how the child ended once this resolves, so give
  // the event loop the turn it needs to record that.
  const exitDeadline = Date.now() + 500;
  while (child.pid !== undefined && describeChildExit(child) === null && Date.now() < exitDeadline) await sleep(5);
  child.hostProcessGroup = null;
  child.stdout?.destroy();
  child.stderr?.destroy();
  hostChildren.delete(child);
}

export async function stopHostChildren(): Promise<void> {
  await Promise.all([...hostChildren].map((child) => terminateHostChild(child)));
}

export function stopHostChildrenSync(): void {
  for (const child of [...hostChildren]) killChildTree(child, "SIGTERM");
}

/**
 * Polls an HTTP endpoint until it answers, failing early and loudly if the
 * process backing it has already gone away.
 */
export async function waitFor(url: string, {
  timeoutMs = 30000,
  statuses = [200],
  label = url,
  child = null,
  signal = undefined,
}: {
  timeoutMs?: number;
  /** The response statuses that count as ready. */
  statuses?: readonly number[];
  label?: string;
  /** The process behind the endpoint, so that its early exit ends the wait. */
  child?: (ChildOutput & ChildExit) | null;
  signal?: AbortSignal;
} = {}): Promise<{ status: number }> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const ended = describeChildExit(child);
    if (ended) {
      throw new Error(
        `${label} process exited early (${ended})${childOutputTail(child)}`,
      );
    }
    try {
      const response = await probeHttp(url, 1200, signal);
      last = `HTTP ${response.status}`;
      if (statuses.includes(response.status)) return response;
    } catch (error) {
      signal?.throwIfAborted();
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  const elapsedMs = Date.now() - startedAt;
  const ended = describeChildExit(child);
  const liveness = child
    ? ended
      ? `; the process had already ended (${ended})`
      : "; the process was still running"
    : "";
  throw new Error(
    `timed out waiting for ${label} after ${elapsedMs}ms; last result: ${last}` +
      `${liveness}${child ? childOutputTail(child) : ""}`,
  );
}

/**
 * True when nothing is listening on the given TCP port of the given host.
 *
 * Binding is the only check that answers the question the caller actually has
 * — "can my child take this port" — so it is the check used. A connect probe
 * would miss a listener bound to a different address on the same port.
 */
export function isHostPortFree(port: number, host = "0.0.0.0"): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.close();
      if (error?.code === "EADDRINUSE" || error?.code === "EACCES") return resolve(false);
      reject(error);
    });
    probe.listen(port, host, () => {
      probe.close(() => resolve(true));
    });
  });
}

/**
 * Waits for a host port to be free, then returns.
 *
 * The grace period exists because the presenter is re-run once per seed and a
 * previous seed's child may still be releasing its socket. A genuinely
 * occupied port still fails, and fails in the preflight rather than as an
 * unexplained startup timeout several minutes into a sweep.
 */
export async function assertHostPortFree(port: number, {
  label = `port ${port}`,
  timeoutMs = 5000,
  host = "0.0.0.0",
  signal = undefined,
}: { label?: string; timeoutMs?: number; host?: string; signal?: AbortSignal } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    if (await isHostPortFree(port, host)) return;
    if (Date.now() >= deadline) break;
    await sleep(250);
  }
  throw new Error(
    `${label} (TCP ${port}) is already in use, so the demo cannot start its own process there. ` +
      `Find the owner with \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` (macOS/Linux) and stop it, ` +
      `then re-run. A stale process from an interrupted run is the usual cause; ` +
      `\`npm run demo:down\` does not remove it because it runs on the host, not in Docker.`,
  );
}
