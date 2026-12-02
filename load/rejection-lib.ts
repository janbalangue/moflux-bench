import { dig, isRecord } from "./json-lib.ts";

/**
 * True when Tyr refused with a zero physical envelope: zero concurrency, zero
 * queue, and a zero token budget where one is configured. Under Latchflo this
 * is the even-revision fail-closed snapshot Tyr installs when a grant expires
 * before a successor is applied. Tyr still reports `budget_limit` or
 * `concurrency_limit`, but no amount of free capacity could have admitted the
 * request, so it must not be read as token pressure or contention.
 *
 * `detail` is the `error.detail` object of a Tyr admission rejection.
 */
export function zeroCapacityEnvelope(detail: unknown): boolean {
  if (!isRecord(detail)) return false;
  if (detail.maxConcurrent !== 0) return false;
  if (detail.maxQueue !== undefined && detail.maxQueue !== 0) return false;
  const budget = detail.tokenBudget;
  return budget === undefined || budget === null || dig(budget, "budget") === 0;
}

/** The snapshot fields summarizeServerErrorCauses reads. */
export interface ServerErrorEvidence {
  body?: unknown;
  status?: unknown;
}

/**
 * Counts 5xx responses by the most specific reason the body names: Tyr 0.31.0
 * `error.cause.code`, else `error.type`, else the HTTP status.
 */
export function summarizeServerErrorCauses(
  snapshots: readonly ServerErrorEvidence[] | null = [],
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  const rows: readonly unknown[] = Array.isArray(snapshots) ? snapshots : [];
  for (const snapshot of rows) {
    let error: unknown = null;
    try {
      const parsed: unknown = JSON.parse(String(dig(snapshot, "body") ?? ""));
      error = dig(parsed, "error") ?? null;
    } catch { /* keep null */ }
    const code = dig(error, "cause", "code");
    const type = dig(error, "type");
    const cause = typeof code === "string"
      ? `${type ?? "error"}:${code}`
      : typeof type === "string" ? type : `http_${dig(snapshot, "status") ?? "unknown"}`;
    counts[cause] = (counts[cause] ?? 0) + 1;
  }
  return Object.freeze(counts);
}
