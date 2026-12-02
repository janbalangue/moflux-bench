import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  parseMemorySysctl,
  parseNvidiaSmiRow,
  parsePmsetTherm,
  parseProcessTreeSnapshot,
  parseVmStat,
  summarizeGpuTelemetry,
  summarizeHostPressure,
  summarizeProcessTelemetry,
} from "../demo/vllm-host-telemetry-lib.ts";
import type { HostPressureSample } from "../demo/vllm-host-telemetry-lib.ts";

const stat = (p50: number, p95: number, max: number, mean: number) => ({ p50, p95, max, mean });

describe("the GPU on CUDA", () => {
  test("a row of nvidia-smi is one sample, and a reading it could not give is null", () => {
    const row = parseNvidiaSmiRow("GPU-abc, NVIDIA RTX 4090, 87, 20123, 24564, 310.5, 71\n");
    assert.deepEqual(row, { uuid: "GPU-abc", name: "NVIDIA RTX 4090", utilizationGpuPct: 87, memoryUsedMiB: 20123, memoryTotalMiB: 24564, powerDrawW: 310.5, temperatureC: 71 });
    assert.ok(Object.isFrozen(row));
    assert.deepEqual(parseNvidiaSmiRow("GPU-abc,RTX,[N/A],1,2,[Not Supported],4, extra"),
      { uuid: "GPU-abc", name: "RTX", utilizationGpuPct: null, memoryUsedMiB: 1, memoryTotalMiB: 2, powerDrawW: null, temperatureC: 4 });
    for (const text of ["GPU-abc, RTX, 87, 1, 2, 3", "", null, undefined]) assert.throws(() => parseNvidiaSmiRow(text), { message: "nvidia-smi returned fewer than seven fields" });
  });

  test("an arm's samples are summarized per reading, under the GPU the first sample names", () => {
    const samples = [parseNvidiaSmiRow("GPU-abc, NVIDIA RTX 4090, 87, 20123, 24564, 310.5, 71"), parseNvidiaSmiRow("GPU-abc, NVIDIA RTX 4090, 12, 20000, 24564, 100, 60")];
    const summary = summarizeGpuTelemetry(samples, ["nvidia-smi timed out"]);
    assert.deepEqual(summary, {
      sampleCount: 2, errors: ["nvidia-smi timed out"], gpu: { uuid: "GPU-abc", name: "NVIDIA RTX 4090" },
      utilizationGpuPct: stat(12, 87, 87, 49.5), memoryUsedMiB: stat(20000, 20123, 20123, 20061.5), memoryTotalMiB: stat(24564, 24564, 24564, 24564),
      powerDrawW: stat(100, 310.5, 310.5, 205.25), temperatureC: stat(60, 71, 71, 65.5),
    });
    assert.ok(Object.isFrozen(summary) && Object.isFrozen(summary.utilizationGpuPct));
  });

  test("with no samples there is no GPU and no reading", () => {
    assert.deepEqual(summarizeGpuTelemetry(), { sampleCount: 0, errors: [], gpu: null, utilizationGpuPct: null, memoryUsedMiB: null, memoryTotalMiB: null, powerDrawW: null, temperatureC: null });
    // A reading that is missing is left out. One that was parsed as null counts as zero, as it always has.
    const partial = summarizeGpuTelemetry([{ uuid: "u", name: "n", utilizationGpuPct: 50 }, { utilizationGpuPct: null }, {}]);
    assert.deepEqual([partial.sampleCount, partial.utilizationGpuPct, partial.memoryUsedMiB], [3, stat(0, 50, 50, 25), null]);
  });
});

describe("the vLLM process tree on Metal", () => {
  const ps = ["  100     1   2.5  1024", "  102   101   0.5   512", "  101   100  10.0  2048", "  200     1  50.0  9999", "not a row", "  103   100     x     5", ""].join("\n");

  test("a snapshot of ps is summed over the root and its descendants, in whatever order ps lists them", () => {
    const tree = parseProcessTreeSnapshot(ps, 100);
    assert.deepEqual(tree, { rootPid: 100, processCount: 3, cpuPct: 13, rssMiB: 3.5 });
    assert.ok(Object.isFrozen(tree));
    assert.deepEqual(parseProcessTreeSnapshot(ps.replace(/\n/g, "\r\n"), "101"), { rootPid: 101, processCount: 2, cpuPct: 10.5, rssMiB: 2.5 });
    assert.deepEqual(parseProcessTreeSnapshot(ps, 200), { rootPid: 200, processCount: 1, cpuPct: 50, rssMiB: 9.76 });
    assert.throws(() => parseProcessTreeSnapshot(ps, 999), { message: "ps snapshot did not contain vLLM root PID 999" });
    assert.throws(() => parseProcessTreeSnapshot(null, 100), { message: "ps snapshot did not contain vLLM root PID 100" });
  });

  test("an arm's snapshots are summarized per reading", () => {
    const samples = [parseProcessTreeSnapshot(ps, 100), parseProcessTreeSnapshot(ps, 101)];
    assert.deepEqual(summarizeProcessTelemetry(samples, ["ps failed"]), {
      sampleCount: 2, errors: ["ps failed"], rootPid: 100, processCount: stat(2, 3, 3, 2.5), cpuPct: stat(10.5, 13, 13, 11.75), rssMiB: stat(2.5, 3.5, 3.5, 3),
    });
    assert.deepEqual(summarizeProcessTelemetry(), { sampleCount: 0, errors: [], rootPid: null, processCount: null, cpuPct: null, rssMiB: null });
    assert.deepEqual(summarizeProcessTelemetry([{}]), { sampleCount: 1, errors: [], rootPid: null, processCount: null, cpuPct: null, rssMiB: null });
  });
});

/** The output of `vm_stat` on Apple Silicon, where a page is 16 KiB. */
const vmStat = (free: number, swapouts: number) => [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)", `Pages free:                               ${free}.`, "Pages active:                           200000.",
  "Pages inactive:                         150000.", "Pages speculative:                        1000.", "Pages throttled:                             0.",
  "Pages wired down:                        90000.", "Pages purgeable:                             5.", '"Translation faults":                  123456.',
  "Pages occupied by compressor:            30000.", "Pageins:                                   500.", "Pageouts:                                   20.",
  "Swapins:                                     3.", `Swapouts:                                ${swapouts}.`, "Compressions:                              700.", "Decompressions:                            600.",
].join("\n");
const sysctl = (level: number, used: string) => `kern.memorystatus_vm_pressure_level: ${level}\nvm.swapusage: total = 2048.00M  used = ${used}M  free = 1000.50M  (encrypted)\n`;
const NOMINAL = "Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\nNote: No CPU power status has been recorded\n";
const LIMITED = "Note: No thermal warning level has been recorded\nCPU_Scheduler_Limit \t= 100\nCPU_Available_CPUs \t= 8\nCPU_Speed_Limit \t= 62\n";

describe("the macOS host on Metal", () => {
  test("vm_stat gives the page size and the gauges and counters the summary reads, in the order it prints them", () => {
    const vm = parseVmStat(vmStat(5000, 10));
    assert.deepEqual(vm, { pageSizeBytes: 16384, freePages: 5000, activePages: 200000, inactivePages: 150000, speculativePages: 1000, wiredPages: 90000,
      compressorPages: 30000, pageins: 500, pageouts: 20, swapins: 3, swapouts: 10, compressions: 700, decompressions: 600 });
    assert.deepEqual(Object.keys(vm), ["pageSizeBytes", "freePages", "activePages", "inactivePages", "speculativePages", "wiredPages", "compressorPages",
      "pageins", "pageouts", "swapins", "swapouts", "compressions", "decompressions"]);
    assert.ok(Object.isFrozen(vm));
    assert.equal(parseVmStat(`${vmStat(5000, 10)}\r\nPages free: 7.\r\n`).freePages, 7);
    assert.throws(() => parseVmStat("Pages free: 5."), { message: "vm_stat output has no page size" });
    assert.throws(() => parseVmStat(null), { message: "vm_stat output has no page size" });
    assert.throws(() => parseVmStat("page size of 4096 bytes"), { message: "vm_stat output has no freePages" });
    assert.throws(() => parseVmStat(vmStat(5000, 10).replace(/Swapouts:.*\n/, "")), { message: "vm_stat output has no swapouts" });
  });

  test("sysctl gives the memory pressure level by name and the swap in use", () => {
    const memory = parseMemorySysctl(sysctl(2, "1047.50"));
    assert.deepEqual(memory, { pressureLevel: 2, pressure: "warn", swapTotalMiB: 2048, swapUsedMiB: 1047.5, swapFreeMiB: 1000.5 });
    assert.ok(Object.isFrozen(memory));
    assert.deepEqual([1, 4, 3, 0].map((level) => parseMemorySysctl(sysctl(level, "0.00")).pressure), ["normal", "critical", "unknown", "unknown"]);
    for (const text of ["kern.memorystatus_vm_pressure_level: 1", "vm.swapusage: total = 1.00M  used = 1.00M  free = 0.00M", "", null]) {
      assert.throws(() => parseMemorySysctl(text), { message: "sysctl output lacks memory pressure level or swap usage" });
    }
  });

  test("pmset says whether a thermal or a performance limit was recorded, and keeps the lines that say so", () => {
    assert.deepEqual(parsePmsetTherm(NOMINAL), { thermalWarning: false, performanceWarning: false, recordedLines: [] });
    const limited = parsePmsetTherm(LIMITED);
    assert.deepEqual(limited, { thermalWarning: false, performanceWarning: true, recordedLines: ["CPU_Scheduler_Limit \t= 100", "CPU_Available_CPUs \t= 8", "CPU_Speed_Limit \t= 62"] });
    assert.ok(Object.isFrozen(limited) && Object.isFrozen(limited.recordedLines));
    // What is kept is bounded: eight lines of 160 characters.
    const long = parsePmsetTherm(Array.from({ length: 12 }, (_unused, index) => `line ${index} ${"x".repeat(200)}`).join("\n"));
    assert.deepEqual([long.recordedLines.length, long.recordedLines[7].length, long.recordedLines[7].startsWith("line 7 "), long.thermalWarning], [8, 160, true, true]);
    // Output without the two notes reads as two warnings, an empty one included.
    assert.deepEqual(parsePmsetTherm(""), { thermalWarning: true, performanceWarning: true, recordedLines: [] });
  });

  const hostSample = (free: number, swapouts: number, level: number, used: string, therm = NOMINAL): HostPressureSample =>
    ({ vm: parseVmStat(vmStat(free, swapouts)), memory: parseMemorySysctl(sysctl(level, used)), therm: parsePmsetTherm(therm) });

  test("an arm's samples say how hard the host was pressed and how much it swapped out", () => {
    const summary = summarizeHostPressure([hostSample(5000, 10, 1, "100.00"), hostSample(100, 40_010, 4, "900.50", LIMITED), hostSample(900, 50_010, 2, "950.00")], ["sysctl failed"]);
    assert.deepEqual(summary, {
      sampleCount: 3, errors: ["sysctl failed"],
      pressureSamples: { normal: 1, warn: 1, critical: 1, unknown: 0 }, worstPressure: "critical",
      swapUsedMiB: { start: 100, end: 950, max: 950, delta: 850 },
      freeMiB: { min: 1.6, p50: 14.1 },
      compressorMiBMax: 468.8,
      pagesDuringArm: { swapouts: 50_000, swapins: 0, pageouts: 0, pageins: 0, compressions: 0, decompressions: 0 },
      swapoutMiBDuringArm: 781.3,
      thermalWarningSamples: 0, performanceWarningSamples: 1,
      thermalRecordedLines: ["CPU_Scheduler_Limit \t= 100", "CPU_Available_CPUs \t= 8", "CPU_Speed_Limit \t= 62"],
    });
    for (const part of [summary, summary.pressureSamples, summary.swapUsedMiB, summary.freeMiB, summary.pagesDuringArm, summary.thermalRecordedLines]) assert.ok(Object.isFrozen(part));
  });

  test("a sample that lacks a part is left out, and the worst pressure is the worst level that was named", () => {
    const calm = summarizeHostPressure([null, undefined, {}, { vm: parseVmStat(vmStat(1, 1)) }, { ...hostSample(1, 1, 1, "1.00"), therm: null }, hostSample(5000, 10, 3, "100.00"), hostSample(6000, 10, 1, "90.00")]);
    assert.deepEqual([calm.sampleCount, calm.pressureSamples, calm.worstPressure], [2, { normal: 1, warn: 0, critical: 0, unknown: 1 }, "normal"]);
    assert.deepEqual([calm.swapUsedMiB, calm.pagesDuringArm?.swapouts, calm.swapoutMiBDuringArm], [{ start: 100, end: 90, max: 100, delta: -10 }, 0, 0]);
    assert.equal(summarizeHostPressure([hostSample(5000, 10, 3, "100.00")]).worstPressure, null);
    assert.equal(summarizeHostPressure([hostSample(5000, 10, 2, "100.00"), hostSample(5000, 10, 1, "100.00")]).worstPressure, "warn");
    // The same recorded line on every sample is listed once.
    assert.deepEqual(summarizeHostPressure([hostSample(1, 1, 1, "1.00", LIMITED), hostSample(1, 1, 1, "1.00", LIMITED)]).thermalRecordedLines.length, 3);
  });

  test("with no usable sample nothing is known about the host", () => {
    assert.deepEqual(summarizeHostPressure(), {
      sampleCount: 0, errors: [], pressureSamples: { normal: 0, warn: 0, critical: 0, unknown: 0 }, worstPressure: null, swapUsedMiB: null, freeMiB: null,
      compressorMiBMax: null, pagesDuringArm: null, swapoutMiBDuringArm: null, thermalWarningSamples: 0, performanceWarningSamples: 0, thermalRecordedLines: [],
    });
    assert.equal(summarizeHostPressure([{}], ["vm_stat failed"]).sampleCount, 0);
  });
});
