/**
 * What the machine under the vLLM engine reported during a run: the GPU on
 * CUDA, and on Apple Silicon the vLLM process tree and the host's memory
 * pressure, swap and thermal state. Each command's output is parsed into a
 * sample, and an arm's samples are summarized.
 */

import { percentile, round } from "./vllm-telemetry-lib.ts";

/** When the sampler took a sample, as an offset into the arm. It is saved with the sample and not read here. */
type SampledAt = { atMs?: number };

/** One GPU sample: a parsed `nvidia-smi` row, or what a saved file kept of one. */
export type GpuSample = Partial<ReturnType<typeof parseNvidiaSmiRow>> & SampledAt;

/** One sample of the vLLM process tree. */
export type ProcessSample = Partial<ReturnType<typeof parseProcessTreeSnapshot>> & SampledAt;

/** A row of `ps`: one process. */
interface ProcessRow {
  pid: number;
  ppid: number;
  cpuPct: number;
  rssKiB: number;
}

/** Parse the stable nounits CSV requested by the runner from nvidia-smi. */
export function parseNvidiaSmiRow(text: unknown) {
  const values = String(text ?? "").trim().split(/\s*,\s*/u);
  if (values.length < 7) throw new Error("nvidia-smi returned fewer than seven fields");
  const number = (value: string): number | null => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return Object.freeze({
    uuid: values[0],
    name: values[1],
    utilizationGpuPct: number(values[2]),
    memoryUsedMiB: number(values[3]),
    memoryTotalMiB: number(values[4]),
    powerDrawW: number(values[5]),
    temperatureC: number(values[6]),
  });
}

export function summarizeGpuTelemetry(samples: readonly GpuSample[] = [], errors: readonly unknown[] = []) {
  const metric = (key: "utilizationGpuPct" | "memoryUsedMiB" | "memoryTotalMiB" | "powerDrawW" | "temperatureC") => {
    const values = samples.map((sample) => Number(sample?.[key])).filter(Number.isFinite);
    if (values.length === 0) return null;
    return Object.freeze({
      p50: round(percentile(values, 0.5), 2),
      p95: round(percentile(values, 0.95), 2),
      max: round(Math.max(...values), 2),
      mean: round(values.reduce((sum, value) => sum + value, 0) / values.length, 2),
    });
  };
  return Object.freeze({
    sampleCount: samples.length,
    errors: [...errors],
    gpu: samples.length > 0 ? { uuid: samples[0].uuid, name: samples[0].name } : null,
    utilizationGpuPct: metric("utilizationGpuPct"),
    memoryUsedMiB: metric("memoryUsedMiB"),
    memoryTotalMiB: metric("memoryTotalMiB"),
    powerDrawW: metric("powerDrawW"),
    temperatureC: metric("temperatureC"),
  });
}

/** Aggregate one `ps -axo pid=,ppid=,%cpu=,rss=` snapshot for a process tree. */
export function parseProcessTreeSnapshot(text: unknown, rootPid: unknown) {
  const rows = String(text ?? "").split(/\r?\n/u).map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)$/u.exec(line);
      return match
        ? { pid: Number(match[1]), ppid: Number(match[2]), cpuPct: Number(match[3]), rssKiB: Number(match[4]) }
        : null;
    })
    .filter((row): row is ProcessRow => Boolean(row));
  const wanted = new Set([Number(rootPid)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (wanted.has(row.ppid) && !wanted.has(row.pid)) {
        wanted.add(row.pid);
        changed = true;
      }
    }
  }
  const tree = rows.filter(({ pid }) => wanted.has(pid));
  if (tree.length === 0) throw new Error(`ps snapshot did not contain vLLM root PID ${rootPid}`);
  return Object.freeze({
    rootPid: Number(rootPid),
    processCount: tree.length,
    cpuPct: round(tree.reduce((sum, row) => sum + row.cpuPct, 0), 2),
    rssMiB: round(tree.reduce((sum, row) => sum + row.rssKiB, 0) / 1_024, 2),
  });
}

export function summarizeProcessTelemetry(samples: readonly ProcessSample[] = [], errors: readonly unknown[] = []) {
  const metric = (key: "processCount" | "cpuPct" | "rssMiB") => {
    const values = samples.map((sample) => Number(sample?.[key])).filter(Number.isFinite);
    if (values.length === 0) return null;
    return Object.freeze({
      p50: round(percentile(values, 0.5), 2),
      p95: round(percentile(values, 0.95), 2),
      max: round(Math.max(...values), 2),
      mean: round(values.reduce((sum, value) => sum + value, 0) / values.length, 2),
    });
  };
  return Object.freeze({
    sampleCount: samples.length,
    errors: [...errors],
    rootPid: samples[0]?.rootPid ?? null,
    processCount: metric("processCount"),
    cpuPct: metric("cpuPct"),
    rssMiB: metric("rssMiB"),
  });
}

// ── macOS host pressure (Metal) ──────────────────────────────────────
//
// vLLM Metal shares unified memory with the Docker VM that runs Tyr and
// Latchflo. Process CPU/RSS cannot show memory pressure, swap, or thermal
// throttling, so the runner samples them from commands that need no root.

const MEMORY_PRESSURE_LEVELS = Object.freeze({ 1: "normal", 2: "warn", 4: "critical" });
const VM_STAT_FIELDS = Object.freeze({
  "Pages free": "freePages",
  "Pages active": "activePages",
  "Pages inactive": "inactivePages",
  "Pages speculative": "speculativePages",
  "Pages wired down": "wiredPages",
  "Pages occupied by compressor": "compressorPages",
  "Pageins": "pageins",
  "Pageouts": "pageouts",
  "Swapins": "swapins",
  "Swapouts": "swapouts",
  "Compressions": "compressions",
  "Decompressions": "decompressions",
});


/** A gauge or a counter of `vm_stat`, by the name the summaries use. */
type VmStatCounter = (typeof VM_STAT_FIELDS)[keyof typeof VM_STAT_FIELDS];

/** A parsed `vm_stat`: the page size, and every gauge and counter the host pressure summary reads. */
export type VmStat = { pageSizeBytes: number } & Record<VmStatCounter, number>;

/** One sample of the host. A part whose command failed is missing. */
export interface HostPressureSample extends SampledAt {
  vm?: Readonly<VmStat> | null;
  memory?: ReturnType<typeof parseMemorySysctl> | null;
  therm?: ReturnType<typeof parsePmsetTherm> | null;
}

/** A sample with all three parts. */
type CompleteHostSample = { [Part in keyof HostPressureSample]-?: NonNullable<HostPressureSample[Part]> };

/** Throws for the first gauge or counter the output lacked. */
function requireVmStatCounters(stat: Partial<VmStat>): asserts stat is VmStat {
  for (const key of Object.values(VM_STAT_FIELDS)) {
    if (!Number.isFinite(stat[key])) throw new Error(`vm_stat output has no ${key}`);
  }
}

/** Parses `vm_stat`. Counters are cumulative since boot; gauges are current. */
export function parseVmStat(text: unknown): Readonly<VmStat> {
  const pageSize = /page size of (\d+) bytes/u.exec(String(text))?.[1];
  if (pageSize === undefined) throw new Error("vm_stat output has no page size");
  const counterByLabel: Readonly<Record<string, VmStatCounter | undefined>> = VM_STAT_FIELDS;
  const out: Partial<VmStat> = { pageSizeBytes: Number(pageSize) };
  for (const line of String(text).split(/\r?\n/u)) {
    const match = /^"?([^":]+)"?:\s+(\d+)\.?\s*$/u.exec(line.trim());
    const key = match ? counterByLabel[match[1]] : undefined;
    if (match && key !== undefined) out[key] = Number(match[2]);
  }
  requireVmStatCounters(out);
  return Object.freeze(out);
}

/** Parses `sysctl kern.memorystatus_vm_pressure_level vm.swapusage`. */
export function parseMemorySysctl(text: unknown) {
  const levelRaw = /kern\.memorystatus_vm_pressure_level:\s*(\d+)/u.exec(String(text))?.[1];
  const swap = /vm\.swapusage:\s*total = ([\d.]+)M\s+used = ([\d.]+)M\s+free = ([\d.]+)M/u
    .exec(String(text));
  if (levelRaw === undefined || swap === null) {
    throw new Error("sysctl output lacks memory pressure level or swap usage");
  }
  const level = Number(levelRaw);
  const pressureByLevel: Readonly<Record<number, "normal" | "warn" | "critical" | undefined>> = MEMORY_PRESSURE_LEVELS;
  return Object.freeze({
    pressureLevel: level,
    pressure: pressureByLevel[level] ?? "unknown",
    swapTotalMiB: Number(swap[1]),
    swapUsedMiB: Number(swap[2]),
    swapFreeMiB: Number(swap[3]),
  });
}

/**
 * Parses `pmset -g therm`. Apple Silicon prints only "Note: No ... has been
 * recorded" lines when nothing is limited; any other line is a recorded
 * thermal, performance, or CPU power condition and is kept verbatim (bounded).
 */
export function parsePmsetTherm(text: unknown) {
  const lines = String(text).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const recorded = lines.filter((line) => !/^Note: No .* has been recorded$/u.test(line));
  return Object.freeze({
    thermalWarning: !lines.some((line) => /No thermal warning level has been recorded/u.test(line)),
    performanceWarning: !lines.some((line) => /No performance warning level has been recorded/u.test(line)),
    recordedLines: Object.freeze(recorded.slice(0, 8).map((line) => line.slice(0, 160))),
  });
}

export function summarizeHostPressure(
  samples: readonly (HostPressureSample | null | undefined)[] = [],
  errors: readonly unknown[] = [],
) {
  const valid = samples.filter((sample): sample is CompleteHostSample => Boolean(sample?.vm && sample?.memory && sample?.therm));
  const first: CompleteHostSample | undefined = valid[0];
  const last = valid.at(-1);
  // A page count that is not known multiplies as zero, as it did before it had a type.
  const mib = (pages: number | null, pageSizeBytes: number) => round((Number(pages) * pageSizeBytes) / 1_048_576, 1);
  const pressureCounts = { normal: 0, warn: 0, critical: 0, unknown: 0 };
  for (const sample of valid) pressureCounts[sample.memory.pressure] += 1;
  const swapUsed = valid.map((sample) => sample.memory.swapUsedMiB);
  const freeMiB = valid.map((sample) => mib(sample.vm.freePages, sample.vm.pageSizeBytes));
  const compressorMiB = valid.map((sample) =>
    mib(sample.vm.compressorPages, sample.vm.pageSizeBytes));
  const delta = (key: VmStatCounter): number | null =>
    first === undefined || last === undefined ? null : last.vm[key] - first.vm[key];
  const worst = (["critical", "warn", "normal"] as const).find((level) => pressureCounts[level] > 0) ?? null;
  return Object.freeze({
    sampleCount: valid.length,
    errors: [...errors],
    pressureSamples: Object.freeze(pressureCounts),
    worstPressure: worst,
    swapUsedMiB: valid.length === 0
      ? null
      : Object.freeze({
          start: swapUsed[0],
          end: swapUsed.at(-1),
          max: Math.max(...swapUsed),
          delta: round(Number(swapUsed.at(-1)) - swapUsed[0], 1),
        }),
    freeMiB: valid.length === 0
      ? null
      : Object.freeze({ min: Math.min(...freeMiB.map(Number)), p50: round(percentile(freeMiB, 0.5), 1) }),
    compressorMiBMax: valid.length === 0 ? null : Math.max(...compressorMiB.map(Number)),
    pagesDuringArm: first === undefined
      ? null
      : Object.freeze({
          swapouts: delta("swapouts"),
          swapins: delta("swapins"),
          pageouts: delta("pageouts"),
          pageins: delta("pageins"),
          compressions: delta("compressions"),
          decompressions: delta("decompressions"),
        }),
    swapoutMiBDuringArm: first === undefined ? null : mib(delta("swapouts"), first.vm.pageSizeBytes),
    thermalWarningSamples: valid.filter((sample) => sample.therm.thermalWarning).length,
    performanceWarningSamples: valid.filter((sample) => sample.therm.performanceWarning).length,
    thermalRecordedLines: Object.freeze([
      ...new Set(valid.flatMap((sample) => sample.therm.recordedLines)),
    ].slice(0, 8)),
  });
}
