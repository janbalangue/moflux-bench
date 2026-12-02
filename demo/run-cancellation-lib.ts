import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

/** Where the signal handlers are installed: `process`, or a stand-in in a test. */
export interface SignalTarget {
  on(name: NodeJS.Signals, handler: () => void): unknown;
  removeListener(name: NodeJS.Signals, handler: () => void): unknown;
}

/** A run's view of whether it has been interrupted, and by which signal. */
export interface RunCancellation {
  readonly signal: AbortSignal;
  readonly interrupted: boolean;
  readonly signalName: NodeJS.Signals | null;
  /** The conventional exit status for the signal received, or null before one arrives. */
  readonly exitCode: number | null;
  throwIfInterrupted(): void;
  /** Resolves once `onInterrupt` has finished, and rejects with what it threw. */
  waitForOwnedChildren(): Promise<void>;
  sleep(ms: number): Promise<void>;
  dispose(): void;
}

/** Signals request cancellation; callers finish their finally blocks before exiting. */
export function installRunCancellation({ onInterrupt = async () => {}, target = process }: {
  onInterrupt?: (name: NodeJS.Signals) => unknown;
  target?: SignalTarget;
} = {}): RunCancellation {
  const controller = new AbortController();
  let signalName: NodeJS.Signals | null = null;
  let stopping: Promise<unknown> = Promise.resolve();
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const handler = () => {
      if (controller.signal.aborted) return;
      signalName = name;
      const reason = Object.assign(new Error(`run interrupted by ${name}`), { code: "RUN_INTERRUPTED" });
      controller.abort(reason);
      // Observe rejection immediately, even when the main task is still unwinding.
      stopping = Promise.resolve().then(() => onInterrupt(name)).then(
        () => null,
        (error: unknown) => error,
      );
    };
    handlers.set(name, handler);
    target.on(name, handler);
  }
  return {
    signal: controller.signal,
    get interrupted() { return controller.signal.aborted; },
    get signalName() { return signalName; },
    get exitCode() { return signalName === "SIGINT" ? 130 : signalName === "SIGHUP" ? 129 : signalName ? 143 : null; },
    throwIfInterrupted() { controller.signal.throwIfAborted(); },
    async waitForOwnedChildren() {
      const error = await stopping;
      if (error) throw error;
    },
    async sleep(ms) {
      try { await delay(ms, undefined, { signal: controller.signal }); }
      catch (error) { controller.signal.throwIfAborted(); throw error; }
    },
    dispose() { for (const [name, handler] of handlers) target.removeListener(name, handler); },
  };
}

/** How a child ended, with what it wrote when its output was captured. */
export interface ChildResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Forward cancellation once, then await cooperative child cleanup and closed stdio. */
export function runCooperativeChild(command: string, argv: readonly string[], {
  cancellation = null,
  cwd,
  env = process.env,
  inherit = true,
}: {
  cancellation?: RunCancellation | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** False captures the child's output instead of sharing this process's. */
  inherit?: boolean;
} = {}): Promise<ChildResult> {
  cancellation?.throwIfInterrupted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd, env, stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let spawnError: Error | null = null;
    child.stdout?.on("data", (chunk: Buffer | string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += chunk; });
    const interrupt = () => child.kill(cancellation?.signalName ?? "SIGTERM");
    cancellation?.signal.addEventListener("abort", interrupt, { once: true });
    if (cancellation?.interrupted) interrupt();
    child.once("error", (error) => { spawnError = error; });
    child.once("close", (status, signal) => {
      cancellation?.signal.removeEventListener("abort", interrupt);
      if (spawnError) reject(spawnError);
      else resolve({ status, signal, stdout, stderr });
    });
  });
}
