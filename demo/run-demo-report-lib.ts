/**
 * run-demo-report-lib.ts — what the walkthrough prints about an arm it has
 * run, and the table that sets its arms side by side.
 */
import type { SimCounters } from "../types/sim.ts";
import type { ClassSummary, Percentiles } from "../types/summary.ts";

const BOLD = "\u001b[1m";
const RED = "\u001b[31m";
const OFF = "\u001b[0m";

/** One request class of an arm's summary, as far as the walkthrough reports it. A ClassSummary satisfies it. */
type ReportedClass = Pick<ClassSummary, "successRate" | "retryAmplification" | "localReject" | "upstreamReject"> & {
  latencyMs: Pick<Percentiles, "p99">;
  ttftMs: Pick<Percentiles, "p99">;
};

/**
 * An arm's summary, as far as the walkthrough reports it: the load summary's
 * two classes, what the simulator counted, and what a replica spent on each
 * admission decision.
 */
export interface ReportedArm {
  classes: { interactive: ReportedClass; batch: ReportedClass };
  /** Null when the simulator had gone before it could be asked. */
  simCounters: Partial<Pick<SimCounters, "peakActive" | "rejected429" | "trueOutputTokens">> | null;
  admissionOverheadMs: number;
  generatorSaturated: number;
}

/** A percentile in seconds. A class that completed nothing has none, and it prints as zero. */
const seconds = (ms: number | null, digits: number) => (Number(ms) / 1000).toFixed(digits);

export function reportArm(summary: ReportedArm, envelope: number) {
  const i = summary.classes.interactive;
  const b = summary.classes.batch;
  const sim = summary.simCounters ?? {};
  console.log(
    `\n   ${BOLD}interactive${OFF}  success ${(i.successRate * 100).toFixed(0)}%  ` +
      `p99 ${seconds(i.latencyMs.p99, 1)}s  ttft-p99 ${seconds(i.ttftMs.p99, 2)}s  ` +
      `retries ${i.retryAmplification}x`,
  );
  console.log(
    `   ${BOLD}batch${OFF}        success ${(b.successRate * 100).toFixed(0)}%  ` +
      `p99 ${seconds(b.latencyMs.p99, 1)}s  retries ${b.retryAmplification}x`,
  );
  console.log(
    `   ${BOLD}rejects${OFF}      cheap/local ${i.localReject + b.localReject}  ` +
      `expensive/upstream-429 ${i.upstreamReject + b.upstreamReject}`,
  );
  console.log(
    `   ${BOLD}provider${OFF}     peak in-flight ${sim.peakActive ?? "?"}/${envelope}  ` +
      `429s issued ${sim.rejected429 ?? "?"}  output tokens ${sim.trueOutputTokens ?? "?"}`,
  );
  if (summary.admissionOverheadMs > 0) {
    console.log(`   ${BOLD}admission${OFF}    ${summary.admissionOverheadMs.toFixed(2)}ms per decision`);
  }
  if (summary.generatorSaturated > 0) {
    console.log(`   ${RED}${BOLD}INVALID${OFF} generator saturated ${summary.generatorSaturated}x — discard`);
  }
}

/** The arms the walkthrough compares, in the order it runs them: the key each result is kept under, and the arm's title. */
const order = [
  ["baseline", "Arm 1  no control"],
  ["percapped", "Arm 3  cap = envelope (each)"],
  ["static", "Arm 2  cap = envelope/N"],
  ["staticFault", "Arm 2  + replica killed"],
  ["redis", "Arm 4  redis coordinated"],
  ["redisFault", "Arm 4  + replica killed"],
];

/** The closing comparison: one row for each arm that ran. */
export function comparisonRows(results: Readonly<Record<string, ReportedArm | undefined>>, envelope: number) {
  const rows = [];
  for (const [key, name] of order) {
    const s = results[key];
    if (!s) continue;
    const i = s.classes.interactive;
    const b = s.classes.batch;
    rows.push({
      arm: name,
      "int success": `${(i.successRate * 100).toFixed(0)}%`,
      "int p99 s": seconds(i.latencyMs.p99, 1),
      "int ttft p99 s": seconds(i.ttftMs.p99, 2),
      "batch success": `${(b.successRate * 100).toFixed(0)}%`,
      retries: `${i.retryAmplification}x`,
      "cheap rejects": i.localReject + b.localReject,
      "upstream 429": i.upstreamReject + b.upstreamReject,
      "peak/env": `${s.simCounters?.peakActive ?? "?"}/${envelope}`,
    });
  }
  return rows;
}
