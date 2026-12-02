/**
 * What happened when protected demand returned, for a reader of the summary:
 * the cross-source timeline of the return, and the sampled series around it.
 */

import { CONTENTION_WORKLOAD } from "./local-contention-lib.ts";
import { nominalClassGrant } from "./local-contention-policy-lib.ts";
import { isFiniteNumber } from "./local-contention-metrics-lib.ts";
import { classDemandActivity, classEncroachment, classSample } from "./local-contention-demand-lib.ts";
import type { ManagedSample, NominalGrant } from "../types/arm-telemetry.ts";
import type { ContentionLoadSummary } from "../types/local-contention.ts";

/**
 * The cross-source timeline of one protected-demand return, in one timebase.
 *
 * The 0.33.2 summary could not answer "what happened at 60 seconds" from the
 * summary alone. It reported two lending episodes, zero restorations and a
 * `null` latency, and the only way to find out that interactive had been
 * refused for the entire contention window was to open the 600 KB per-seed
 * capacity file. This object exists so that never has to happen again.
 *
 * Three clocks, reconciled rather than assumed equal
 * --------------------------------------------------
 * The trace is in workload time (arrival offsets from the first measured
 * arrival). The load generator starts a little after the sampler does, so its
 * offsets run on a third origin. `loadgenSkewMs` is the measured difference
 * between the two epochs, and every generator-side instant below is reported in
 * the sampler's timebase so the numbers can be compared without the reader
 * having to know which process produced which. `null` skew means the summary
 * did not carry the epoch, and the generator-side instants are then omitted
 * rather than silently misaligned.
 */
export function summarizeDemandTransitions({
  samples = [],
  trace = null,
  loadgenSummary = null,
  workload = CONTENTION_WORKLOAD,
  startedAtEpochMs = null,
  admissionClass = "interactive",
  nominalGrant: configuredNominalGrant = null,
}: {
  samples?: readonly ManagedSample[];
  /** The trace the arm replayed. Its arrivals say when the workload asked again. */
  trace?: { entries?: { class?: unknown; arrivalMs?: unknown }[] | null } | null;
  loadgenSummary?: ContentionLoadSummary | null;
  /** Where the resume window comes from when the summary does not echo its configuration. */
  workload?: Readonly<{ interactiveResumeStartMs: number; interactiveResumeDurationMs: number }>;
  /** When the sampler started, on the wall clock. */
  startedAtEpochMs?: number | null;
  admissionClass?: string;
  /** The grant each class holds while nothing is lent. Left out, it is the policy's. */
  nominalGrant?: NominalGrant | null;
} = {}) {
  const nominalGrant = configuredNominalGrant ?? nominalClassGrant();
  const nominal = nominalGrant[admissionClass] ?? nominalGrant.interactive;
  const resumeStartMs = Number(
    loadgenSummary?.config?.interactiveResumeStartMs ?? workload.interactiveResumeStartMs,
  );
  const resumeDurationMs = Number(
    loadgenSummary?.config?.interactiveResumeDurationMs ?? workload.interactiveResumeDurationMs,
  );
  const resumeEndMs = resumeStartMs + resumeDurationMs;
  const ordered = [...samples].sort(
    (a, b) => Number(a.offsetMs ?? 0) - Number(b.offsetMs ?? 0),
  );
  const granted = ordered.filter((sample) => Number(sample?.pool?.maxConcurrent ?? 0) >= 1);

  const loadgenEpochMs = Number(loadgenSummary?.startedAtEpochMs);
  const loadgenSkewMs =
    Number.isFinite(loadgenEpochMs) && Number.isFinite(Number(startedAtEpochMs))
      ? +(loadgenEpochMs - Number(startedAtEpochMs)).toFixed(1)
      : null;
  /** Generator-side offset expressed on the sampler's clock. */
  const toSamplerMs = (value: number | null) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || loadgenSkewMs === null) return null;
    return +(numeric + loadgenSkewMs).toFixed(1);
  };

  // The generator's own intent, taken from the immutable trace rather than from
  // what survived: a request that was rejected on every attempt still arrived.
  const traceArrivals = (Array.isArray(trace?.entries) ? trace.entries : [])
    .filter((entry) => entry?.class === admissionClass)
    .map((entry) => Number(entry.arrivalMs))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const generatorResumedAtMs =
    traceArrivals.find((arrivalMs) => arrivalMs >= resumeStartMs) ?? null;

  // The generator's first observation of a Tyr decision about the resumed
  // class, whichever way it went: a refusal's response, or an admission's 2xx
  // headers. A refusal is an observation of demand. Completion is a whole
  // request latency after admission and is never a decision time; summaries
  // without header offsets leave the answer unknown if an admission could
  // have come first.
  const classSummary = loadgenSummary?.classes?.[admissionClass] ?? null;
  const rejectSnapshots = (Array.isArray(classSummary?.localRejectSnapshots)
    ? classSummary.localRejectSnapshots
    : []
  )
    .map((snapshot) => Number(snapshot?.rejectedAtMs))
    .filter((value) => Number.isFinite(value) && value >= resumeStartMs);
  const admissions = (Array.isArray(classSummary?.phaseSamples)
    ? classSummary.phaseSamples
    : []
  ).filter((entry) => Number(entry?.arrivalMs) >= resumeStartMs);
  const admissionObservations = admissions
    .map((entry) => Number(entry?.responseHeadersAtMs))
    .filter(Number.isFinite);
  const decisions = [...rejectSnapshots, ...admissionObservations];
  const earliestObservedDecisionAtMs = decisions.length === 0 ? null : Math.min(...decisions);
  const unobservedAdmissionMayBeFirst = admissions.some(
    (entry) =>
      !Number.isFinite(Number(entry?.responseHeadersAtMs)) &&
      (earliestObservedDecisionAtMs === null ||
        !(Number(entry.arrivalMs) > earliestObservedDecisionAtMs)),
  );
  const tyrFirstDecisionAtMs = unobservedAdmissionMayBeFirst ? null : earliestObservedDecisionAtMs;

  // The benchmark's own view, on the sampled grid.
  const activeSample = granted.find(
    (sample) =>
      Number(sample.offsetMs ?? 0) >= resumeStartMs &&
      classDemandActivity(classSample(sample, admissionClass)).active,
  );
  const markedActiveAtMs = activeSample === undefined ? null : Number(activeSample.offsetMs ?? 0);
  const atMark = activeSample === undefined ? null : classSample(activeSample, admissionClass);
  const appliedFloorAtMark = Number(atMark?.limits?.protectedConcurrent ?? 0);

  // Borrowing: when the last new borrower was admitted, and when the borrowed
  // capacity finally came back. `admitted` is Tyr's cumulative counter, so an
  // unchanged value across the whole contention window is positive evidence
  // that no new borrowing happened rather than merely an absent event.
  const borrower = admissionClass === "interactive" ? "batch" : "interactive";
  let lastBorrowerAdmissionAtMs: number | null = null;
  let lastBorrowerAdmissionBeforeMarkAtMs: number | null = null;
  let borrowerAdmissionsDuringResumeWindow = 0;
  let previousAdmitted: number | null = null;
  for (const sample of granted) {
    const admitted = Number(classSample(sample, borrower)?.admitted ?? 0);
    const offsetMs = Number(sample.offsetMs ?? 0);
    if (previousAdmitted !== null && admitted > previousAdmitted) {
      lastBorrowerAdmissionAtMs = offsetMs;
      if (markedActiveAtMs !== null && offsetMs < markedActiveAtMs) {
        lastBorrowerAdmissionBeforeMarkAtMs = offsetMs;
      }
      // Scoped to the resume window on purpose. Borrowing that starts again
      // after the protected class has gone quiet at 85 s is the policy working,
      // not a violation, and counting it here would make every seed look as if
      // new borrowing continued through restoration.
      if (
        markedActiveAtMs !== null &&
        offsetMs >= markedActiveAtMs &&
        offsetMs < resumeEndMs
      ) {
        borrowerAdmissionsDuringResumeWindow += admitted - previousAdmitted;
      }
    }
    previousAdmitted = admitted;
  }

  const floorRestoredSample =
    markedActiveAtMs === null
      ? undefined
      : granted.find(
          (sample) =>
            Number(sample.offsetMs ?? 0) >= markedActiveAtMs &&
            Number(classSample(sample, admissionClass)?.limits?.protectedConcurrent ?? 0) >=
              nominal.protectedConcurrent,
        );
  // Restoration is only "in progress" if there was something to restore: either
  // the grant was still short at the mark, or a borrower was still sitting on
  // the class's nominal floor. A grant that happens to be at its nominal
  // allocation with nobody encroaching is not a restoration event, and 0.34.0
  // must not fabricate one.
  const restorationWasNeeded =
    activeSample !== undefined &&
    (appliedFloorAtMark < nominal.protectedConcurrent ||
      classEncroachment(activeSample, borrower, nominalGrant) > 0);
  const restorationStartedSample =
    markedActiveAtMs === null || !restorationWasNeeded
      ? undefined
      : granted.find((sample) => {
          const observed = classSample(sample, admissionClass);
          return (
            Number(sample.offsetMs ?? 0) >= markedActiveAtMs &&
            (observed?.restorationPending === true ||
              Number(observed?.limits?.protectedConcurrent ?? 0) >= nominal.protectedConcurrent)
          );
        });
  const occupancySample =
    markedActiveAtMs === null
      ? undefined
      : granted.find(
          (sample) =>
            Number(sample.offsetMs ?? 0) >= markedActiveAtMs &&
            classEncroachment(sample, borrower, nominalGrant) <= 0,
        );

  const inWindow = (sample: ManagedSample) => {
    const offsetMs = Number(sample.offsetMs ?? 0);
    return offsetMs >= resumeStartMs && offsetMs < resumeEndMs;
  };
  const windowSamples = granted.filter(inWindow);
  const admissionsInWindow = (() => {
    if (windowSamples.length === 0) return null;
    const first = classSample(windowSamples[0], admissionClass);
    const last = classSample(windowSamples[windowSamples.length - 1], admissionClass);
    return {
      admitted: Number(last?.admitted ?? 0) - Number(first?.admitted ?? 0),
      rejected: Number(last?.rejected ?? 0) - Number(first?.rejected ?? 0),
      maxInFlight: Math.max(
        0,
        ...windowSamples.map((sample) => Number(classSample(sample, admissionClass)?.inFlight ?? 0)),
      ),
    };
  })();

  return Object.freeze({
    admissionClass,
    resumeWindowMs: Object.freeze({ fromMs: resumeStartMs, toMs: resumeEndMs }),
    loadgenSkewMs,
    timebase:
      "Sampler offsets are milliseconds from the arm's measured start. Generator-side " +
      "instants are shifted by loadgenSkewMs onto the same origin; when that skew is " +
      "unknown they are reported as null rather than aligned by assumption.",
    /** Question 1: when did the workload actually ask again? */
    generatorResumedAtMs,
    generatorResumedAtSamplerMs: toSamplerMs(generatorResumedAtMs),
    /** Question 2: when did Tyr first decide something about that demand? */
    tyrFirstDecisionAtMs,
    tyrFirstDecisionAtSamplerMs: toSamplerMs(tyrFirstDecisionAtMs),
    tyrFirstDecisionWasRejection:
      tyrFirstDecisionAtMs === null
        ? null
        : rejectSnapshots.includes(tyrFirstDecisionAtMs),
    /** Question 3: when did this benchmark call the class active? */
    benchmarkMarkedActiveAtMs: markedActiveAtMs,
    benchmarkMarkedActiveEvidence:
      atMark === null ? null : classDemandActivity(atMark).reason,
    /** Question 4: was the class's capacity lent at that instant? */
    capacityLentAtMark:
      atMark === null ? null : appliedFloorAtMark < nominal.protectedConcurrent,
    lentConcurrentAtMark:
      atMark === null ? null : Math.max(0, nominal.protectedConcurrent - appliedFloorAtMark),
    appliedProtectedConcurrentAtMark: atMark === null ? null : appliedFloorAtMark,
    /** Question 5: how much was the other class holding? */
    borrowerAtMark: borrower,
    borrowedConcurrentAtMark:
      activeSample === undefined
        ? null
        : Number(classSample(activeSample, borrower)?.borrowedConcurrent ?? 0),
    borrowerEncroachmentAtMark:
      activeSample === undefined
        ? null
        : classEncroachment(activeSample, borrower, nominalGrant),
    /**
     * Question 6: when did new borrowing stop?
     *
     * `borrowerAdmissionsDuringResumeWindow` is the number that answers it, and
     * it is scoped to the window in which the protected class was actually
     * asking. Zero here with a positive `borrowerEncroachmentAtMark` is the
     * signature of correct non-preemptive behavior: the loans were all made
     * before the owner came back, and none was made after.
     */
    lastBorrowerAdmissionBeforeMarkAtMs,
    borrowerAdmissionsDuringResumeWindow,
    newBorrowingDuringResumeWindow: borrowerAdmissionsDuringResumeWindow > 0,
    /** Run-wide, including the drain after the protected class goes quiet again. */
    lastBorrowerAdmissionAtMs,
    /**
     * Question 7: when did a restoration attempt begin, and how did it end?
     *
     * `restorationWasNeeded` is false when the class's grant was already whole
     * at the mark and nobody was occupying its floor; the remaining fields are
     * then reported for completeness but describe a class that never had to
     * wait for anything.
     */
    restorationWasNeeded,
    restorationStartedAtMs:
      restorationStartedSample === undefined
        ? null
        : Number(restorationStartedSample.offsetMs ?? 0),
    floorRestoredAtMs:
      floorRestoredSample === undefined ? null : Number(floorRestoredSample.offsetMs ?? 0),
    occupancyRestoredAtMs:
      occupancySample === undefined ? null : Number(occupancySample.offsetMs ?? 0),
    floorRestorationLatencyMs:
      floorRestoredSample === undefined || markedActiveAtMs === null
        ? null
        : Number(floorRestoredSample.offsetMs ?? 0) - markedActiveAtMs,
    occupancyRestorationLatencyMs:
      occupancySample === undefined || markedActiveAtMs === null
        ? null
        : Number(occupancySample.offsetMs ?? 0) - markedActiveAtMs,
    /** What the protected class actually got for the whole resume window. */
    resumeWindow: admissionsInWindow,
  });
}

/**
 * The sampled series around a chosen interval, with unchanged samples collapsed.
 *
 * The interval this benchmark cares about is 50–70 s: the last ten seconds in
 * which the interactive floor is legitimately lendable, and the first ten in
 * which its owner is back. At 250 ms that is eighty samples per arm per seed,
 * most of them identical, so only samples at which something tracked changed
 * are kept — plus the first and last, so the boundaries of the interval are
 * never inferred from a gap. Token grants and occupancy are retained alongside
 * concurrency so a `budget_limit` result remains diagnosable from summary.json.
 */
export function criticalWindowDigest(
  samples: readonly ManagedSample[],
  { fromMs, toMs, nominalGrant: configuredNominalGrant }: {
    /** The interval, as offsets into the run. Left out, it is 50 s to 70 s. */
    fromMs?: number;
    toMs?: number;
    nominalGrant?: NominalGrant | null;
  } = {},
) {
  const from = isFiniteNumber(fromMs) ? fromMs : 50_000;
  const to = isFiniteNumber(toMs) ? toMs : 70_000;
  const nominalGrant = configuredNominalGrant ?? nominalClassGrant();
  const rows = [...samples]
    .sort((a, b) => Number(a.offsetMs ?? 0) - Number(b.offsetMs ?? 0))
    .filter((sample) => {
      const offsetMs = Number(sample.offsetMs ?? 0);
      return offsetMs >= from && offsetMs < to;
    })
    .map((sample) =>
      Object.freeze({
        atMs: Number(sample.offsetMs ?? 0),
        poolMaxConcurrent: Number(sample?.pool?.maxConcurrent ?? 0),
        poolTokenBudget: Number(sample?.pool?.tokenBudget ?? 0),
        poolInFlight: Number(sample?.pool?.inFlight ?? 0),
        classes: Object.freeze(
          Object.fromEntries(
            Object.keys(nominalGrant).map((admissionClass) => {
              const observed = classSample(sample, admissionClass);
              const activity = classDemandActivity(observed);
              return [
                admissionClass,
                Object.freeze({
                  protectedConcurrent: Number(observed?.limits?.protectedConcurrent ?? 0),
                  maxConcurrent: Number(observed?.limits?.maxConcurrent ?? 0),
                  protectedInFlightTokens: Number(
                    observed?.limits?.protectedInFlightTokens ?? 0,
                  ),
                  maxInFlightTokens: Number(observed?.limits?.maxInFlightTokens ?? 0),
                  inFlight: Number(observed?.inFlight ?? 0),
                  inFlightTokens: Number(observed?.inFlightTokens ?? 0),
                  borrowedConcurrent: Number(observed?.borrowedConcurrent ?? 0),
                  borrowedInFlightTokens: Number(observed?.borrowedInFlightTokens ?? 0),
                  encroachment: classEncroachment(sample, admissionClass, nominalGrant),
                  admitted: Number(observed?.admitted ?? 0),
                  rejected: Number(observed?.rejected ?? 0),
                  demandState: observed?.demandState ?? null,
                  demandActive: activity.active,
                  demandEvidence: activity.reason,
                  releasedConcurrent: Number(observed?.releasedConcurrent ?? 0),
                  releasedTokens: Number(observed?.releasedTokens ?? 0),
                  restorationPending: observed?.restorationPending === true,
                }),
              ];
            }),
          ),
        ),
      }),
    );
  const kept = rows.filter((row, index) => {
    if (index === 0 || index === rows.length - 1) return true;
    return JSON.stringify({ ...row, atMs: 0 }) !== JSON.stringify({ ...rows[index - 1], atMs: 0 });
  });
  return Object.freeze({
    fromMs: from,
    toMs: to,
    samples: rows.length,
    retained: kept.length,
    note:
      "Samples identical to their predecessor are omitted; the first and last sample in the " +
      "interval are always kept so the boundaries are observed rather than inferred.",
    series: Object.freeze(kept),
  });
}
