#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TIMEOUT_MS = 120_000;
let activeChild: ChildProcess | null = null;

/** Every registered check: its script and how long it may run. */
const tests: [string, number][] = [
  ["sim/verify-sim.ts", 90_000],
  ["sim/verify-provider-determinism.ts", 30_000],
  ["sim/verify-openai-responses.ts", 30_000],
  ["sim/verify-anthropic-stream.ts", 30_000],
  ["load/verify-loadgen.ts", 30_000],
  ["load/verify-anthropic-loadgen.ts", 30_000],
  ["load/verify-drain.ts", 180_000],
  ["load/verify-retry-hints.ts", 30_000],
  ["load/verify-admission-timeout.ts", 30_000],
  ["load/verify-trace-sizes.ts", 30_000],
  ["load/verify-trace.ts", 30_000],
  ["load/verify-summary-percentiles.ts", 30_000],
  ["demo/verify-env.ts", 30_000],
  ["demo/verify-evidence-paths.ts", 30_000],
  ["demo/verify-local-image-build.ts", 30_000],
  ["demo/verify-capacity.ts", 30_000],
  ["demo/verify-adaptive-profile.ts", 30_000],
  ["demo/verify-demand-bootstrap.ts", 30_000],
  ["demo/verify-adaptive-seed-sweep.ts", 60_000],
  ["demo/verify-topology.ts", 30_000],
  ["demo/verify-membership.ts", 30_000],
  ["demo/verify-openai-live.ts", 30_000],
  ["demo/verify-local-inference.ts", 30_000],
  ["demo/verify-local-contention.ts", 60_000],
  ["demo/verify-local-contention-unlent.ts", 30_000],
  ["demo/verify-vllm-contention.ts", 30_000],
  ["demo/verify-backend-availability.ts", 30_000],
  ["demo/verify-burst-recovery.ts", 60_000],
  ["demo/verify-burst-clock.ts", 60_000],
  ["demo/verify-burst-host-preflight.ts", 30_000],
  ["load/verify-burst-replay.ts", 60_000],
  ["demo/verify-run-cancellation.ts", 30_000],
  ["demo/verify-admission-boundary.ts", 30_000],
  ["demo/verify-diagnostics.ts", 30_000],
  ["demo/verify-openai-overload.ts", 30_000],
  ["demo/verify-openai-overload-sweep.ts", 30_000],
  ["demo/verify-queue-policy.ts", 30_000],
  ["demo/verify-telemetry-relay.mjs", 30_000],
  ["demo/verify-full-stack-bootstrap.mjs", 30_000],
  ["demo/verify-tenant-fairness.ts", 60_000],
  ["demo/verify-host-supervision.ts", 60_000],
  ["demo/verify-presenter.mjs", 360_000],
  ["demo/verify-seed-sweep.ts", 30_000],
  ["demo/verify-control-arms.ts", 30_000],
  ["demo/verify-static-cap.ts", 30_000],
  ["demo/verify-arm-services.ts", 30_000],
  ["demo/verify-replica-forwarding.ts", 30_000],
  ["demo/verify-arm-health.ts", 30_000],
  ["demo/verify-loadgen-args.ts", 30_000],
  ["demo/verify-coordination.ts", 30_000],
  ["demo/verify-admission-timing.ts", 30_000],
  ["demo/verify-admission-provenance.ts", 30_000],
  ["demo/verify-headroom-compare.ts", 30_000],
  ["demo/verify-lending.ts", 30_000],
  ["demo/verify-restoration-enforceability.ts", 30_000],
  ["demo/verify-seed-sweep-runner.ts", 180_000],
  ["demo/verify-demo-command.ts", 180_000],
];

function killTree(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return;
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

function run(file: string, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, file)], {
      cwd: ROOT,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    activeChild = child;
    let timedOut = false;
    let forceTimer: NodeJS.Timeout | null = null;
    let settled = false;

    function finish(error: Error | null = null) {
      if (settled) return;
      settled = true;
      if (activeChild === child) activeChild = null;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (error) reject(error);
      else resolve();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`TIMEOUT  ${file} exceeded ${Math.round(timeoutMs / 1000)}s`);
      killTree(child, "SIGTERM");
      forceTimer = setTimeout(() => killTree(child, "SIGKILL"), 2_000);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.once("error", (error) => finish(error));
    // `close` means the process has exited and all inherited stdio handles are
    // closed. Advancing on `exit` can leave grandchildren alive and make the
    // following integration test inherit occupied ports or open descriptors.
    child.once("close", (code, signal) => {
      if (timedOut) return finish(new Error(`${file} timed out`));
      if (code === 0) return finish();
      finish(new Error(`${file} exited ${code ?? signal}`));
    });
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, () => {
    if (activeChild) killTree(activeChild, "SIGTERM");
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}

for (const [file, timeoutMs] of tests) {
  console.log(`\n=== ${file} ===`);
  await run(file, timeoutMs);
}
console.log(`\nPASS  complete verification suite (${tests.length} checks)`);
