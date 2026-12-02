import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { analyzeBurstTrial, BURST_PROTOCOL, BURST_PROTOCOLS, summarizeBurstPairs } from "./burst-recovery-lib.ts";
import type { BurstLoadSummary, BurstManagedTelemetry, BurstPair, BurstTrial } from "./burst-recovery-lib.ts";
import type { BurstPreflightEvidence } from "./burst-v4-analysis-lib.ts";
import { fileURLToPath } from "node:url";
import { vllmArm } from "./vllm-contention-lib.ts";
import { dig } from "../load/json-lib.ts";
import type { BackendEvent } from "../types/backend-event.ts";
import type { RequestTrace } from "../types/trace.ts";
import type { SavedVllmRuntime, SavedVllmSummary } from "../types/vllm.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/**
 * Reads a JSON file as the shape its reader names. Nothing here checks that
 * shape: the analysis fails closed on whatever the file holds.
 */
function read<Shape>(file: string): Shape { return JSON.parse(readFileSync(file, "utf8")); }

/** A trial's `summary.json`. The analysis copies its pinned runtime, so a summary must carry one. */
type BurstTrialSummary = SavedVllmSummary & { runtime: SavedVllmRuntime };

/** A trial as it is read back from a run. It always has an analysis: a stand-in one when its files could not be read. */
export type ReadBurstTrial = BurstTrial & { analysis: NonNullable<BurstTrial["analysis"]> };

/** A run's `plan.json`, as `demo/burst-recovery.ts` writes it. `readBurstRun` checks each field. */
interface BurstRunManifest {
  protocol: string;
  pilot: boolean;
  plan: BurstPair[];
}

export function readBurstTrial(directory: string, seed: number, variant: string, protocol: string = BURST_PROTOCOL): ReadBurstTrial {
  const summary = read<BurstTrialSummary>(path.join(directory, "summary.json"));
  if (summary.experiment?.protocol !== protocol || summary.experiment.variant !== variant ||
      summary.experiment.seeds?.join(",") !== String(seed)) throw new Error("trial protocol/variant/seed mismatch");
  const raw = read<{ managed?: BurstManagedTelemetry | null }>(path.join(directory, `moflux-telemetry-seed-${seed}.json`));
  const eventsFiles = readdirSync(directory).filter((f) => /^backend-events-\d+-moflux\.jsonl$/u.test(f));
  if (eventsFiles.length !== 1) throw new Error("expected exactly one scheduler event file");
  const backendEvents = readFileSync(path.join(directory, eventsFiles[0]), "utf8").split("\n").filter(Boolean).map((line): BackendEvent => JSON.parse(line));
  const preflightFile = path.join(directory, `burst-preflight-seed-${seed}.json`);
  // The MoFlux arm is managed, so its pool is a name; String() says so to the type checker.
  const arm = vllmArm("moflux");
  const analysis = analyzeBurstTrial({ seed, variant,
    trace: read<RequestTrace>(path.join(directory, `trace-seed-${seed}.json`)),
    loadgen: read<BurstLoadSummary>(path.join(directory, `moflux-seed-${seed}.json`)),
    managed: raw.managed, backendEvents, arm: { port: arm.port, pool: String(arm.pool) }, armSummary: summary.results?.[0]?.arms?.moflux,
    preflight: existsSync(preflightFile) ? read<BurstPreflightEvidence>(preflightFile) : null, protocol });
  // Deliberately exclude per-process PIDs, preserving pinned versions/model/host.
  const { generatedAt, ...runtime } = summary.runtime;
  return { seed, variant, runtime, analysis, ...(summary.error ? { error: summary.error } : {}) };
}

export function readBurstRun(directory: string) {
  const manifest = read<BurstRunManifest>(path.join(directory, "plan.json"));
  if (!BURST_PROTOCOLS.includes(manifest.protocol) || !Array.isArray(manifest.plan) || !manifest.plan.length ||
      typeof manifest.pilot !== "boolean" || new Set(manifest.plan.map((p) => p.seed)).size !== manifest.plan.length ||
      manifest.plan.some((p) => !Number.isSafeInteger(p.seed) || p.seed < 0 ||
        !Array.isArray(p.order) || p.order.length !== 2 || [...p.order].sort().join(",") !== "long,short")) {
    throw new Error("invalid burst recovery run manifest");
  }
  const trials: ReadBurstTrial[] = [];
  for (const { seed, order } of manifest.plan) for (const variant of order) {
    const relative = `trials/${variant}-seed-${seed}`;
    try { trials.push(readBurstTrial(path.join(directory, relative), seed, variant, manifest.protocol)); }
    catch (error) {
      // A trial stopped by a preflight never writes telemetry. Report why it
      // stopped, not only which file its absence left unreadable.
      let stopped: unknown = null;
      try { stopped = read<{ error?: unknown }>(path.join(directory, relative, "summary.json")).error ?? null; } catch { /* no summary either */ }
      trials.push({ seed, variant, error: stopped ?? dig(error, "message"),
        analysis: { valid: false, gates: [{ name: "rawTrialReadable", passed: false, observed: dig(error, "message") }] } });
    }
  }
  return { schemaVersion: 1, benchmark: "vllm-metal-burst-recovery", generatedAt: new Date().toISOString(),
    question: "Does current MoFlux stop new borrowing on protected return, and how does remaining borrower work affect recovery?",
    experiment: { protocol: manifest.protocol, plan: manifest.plan, pilot: manifest.pilot,
      policy: "unlent-concurrency-1", manipulatedField: "batch-setup-[2-3].maxTokens: short=64,long=192; batch-setup-1=64" },
    ...summarizeBurstPairs(manifest.plan, trials, { pilot: manifest.pilot, protocol: manifest.protocol }),
    evidenceLimits: ["Exploratory paired workloads, no competitor or new policy.",
      "Observed transition brackets are not exact controller/application times.",
      "Admission recovery does not establish physical engine capacity reclamation."],
    runs: trials.map((t) => ({ seed: t.seed, variant: t.variant, arms: { moflux: path.relative(ROOT, path.join(directory, "trials", `${t.variant}-seed-${t.seed}`, "summary.json")).split(path.sep).join("/") } })),
    results: trials };
}
