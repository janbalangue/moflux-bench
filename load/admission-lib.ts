/**
 * Reads what a response says about admission, and records the refusals: local
 * rejections, borrowed-slot deadlines, unattributed server errors and streams
 * torn down mid-flight.
 */
import { dig } from "./json-lib.ts";
import { zeroCapacityEnvelope } from "./rejection-lib.ts";
import { MAX_REQUEST_ERROR_BODY_CHARS, MAX_REQUEST_ERROR_SNAPSHOTS, boundedErrorBody, offsetMs } from "./run-state-lib.ts";
import type { LoadRun } from "../types/loadgen-run.ts";
import type { TraceEntry } from "../types/trace.ts";

const CAPACITY_REJECT_REASONS = new Set([
  "budget_limit",
  "concurrency_limit",
  "queue_limit",
  "timeout",
]);
const CAPACITY_CONSTRAINTS = new Set([
  "global",
  "admission_class",
  "admission_class_protection",
]);

/** What a response's status and headers say about the admission decision. */
export interface AdmissionOutcome {
  admissionReasonHeader: string | null;
  /** Refused by the admission layer before upstream work was spent. */
  localAdmissionResponse: boolean;
  /** Admitted on a borrowed slot, then abandoned at its deadline. */
  borrowedDeadlineResponse: boolean;
}

export function classifyAdmission(response: Pick<Response, "status" | "headers">): AdmissionOutcome {
  // Tyr normally uses 429 for local admission rejections, but a bounded
  // queue that expires is intentionally surfaced as 504 with
  // x-admission-reason: timeout. That is still an attributable admission
  // decision, not a broken request path. Keep unmarked 5xx responses in
  // serverError so provider/proxy/control-plane faults remain visible.
  const admissionReasonHeader = response.headers.get("x-admission-reason");
  const rejectedLocally =
    response.headers.get("x-bench-local") === "1" ||
    admissionReasonHeader !== null;
  const localAdmissionResponse =
    rejectedLocally &&
    (response.status === 429 ||
      (response.status === 504 && admissionReasonHeader === "timeout"));
  const borrowedDeadlineResponse =
    response.status === 504 &&
    admissionReasonHeader === "borrowed_admission_deadline";
  return { admissionReasonHeader, localAdmissionResponse, borrowedDeadlineResponse };
}

/** The response body as parsed JSON, or null when it is empty or not JSON. */
async function readJsonBody(response: Response): Promise<unknown> {
  const raw = await response.text().catch(() => "");
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed;
  } catch {
    // A proxy may rewrite the body; the headers still carry the decision.
    return null;
  }
}

/**
 * Records a `504 borrowed_admission_deadline`.
 *
 * Tyr 0.30.0 returns this after admitting the request on a borrowed
 * slot. The local slot is genuinely released; the upstream request only
 * received an abort signal, and Tyr reports that reclamation as
 * unverified. Record it verbatim rather than summarizing it as
 * recovered capacity.
 */
export async function recordBorrowedDeadlineResponse(
  run: LoadRun,
  entry: TraceEntry,
  attempt: number,
  response: Response,
  responseAdmissionClass: string,
): Promise<void> {
  const s = run.stats[entry.class];
  s.borrowedDeadlineAbandoned += 1;
  const parsed = await readJsonBody(response);
  const headerDeadline = Number(response.headers.get("x-admission-slot-deadline-ms"));
  s.borrowedDeadlineSnapshots.push({
    requestId: entry.id,
    requestClass: entry.class,
    attempt: attempt + 1,
    abandonedAtMs: +offsetMs(run).toFixed(1),
    admissionClass: responseAdmissionClass,
    deadlineMs: Number.isFinite(headerDeadline) ? headerDeadline : null,
    releaseMechanism: dig(parsed, "error", "releaseMechanism") ?? null,
    localSlotReleased: dig(parsed, "error", "localSlotReleased") ?? null,
    upstreamCancellation: dig(parsed, "error", "upstreamCancellation") ?? null,
    upstreamReclamation: dig(parsed, "error", "upstreamReclamation") ?? null,
    resources: dig(parsed, "error", "resources") ?? null,
    /** Tyr still owned the response, so the caller got an explanation. */
    outcome: "gateway_timeout",
  });
}

/** Records one local admission rejection with the layer's own evidence. */
export async function recordLocalReject(
  run: LoadRun,
  entry: TraceEntry,
  attempt: number,
  response: Response,
  target: string,
  admissionReasonHeader: string | null,
  responseAdmissionClass: string,
): Promise<void> {
  const s = run.stats[entry.class];
  s.localReject += 1;
  const rejectedAtMs = +offsetMs(run).toFixed(1);
  s.lastLocalRejectAtMs = rejectedAtMs;
  // Preserve the header reason even when a proxy returns non-JSON.
  const parsed = await readJsonBody(response);
  const reason =
    admissionReasonHeader ??
    dig(parsed, "error", "reason") ??
    "unknown";
  const pool = dig(parsed, "error", "pool") ?? "unknown";
  const rejectionDetail = dig(parsed, "error", "detail") ?? null;
  const detailConstraint = dig(rejectionDetail, "constraint");
  const rawCapacityConstraint =
    typeof detailConstraint === "string" && detailConstraint.length > 0
      ? detailConstraint
      : null;
  const capacityConstraint = rawCapacityConstraint !== null
    ? (CAPACITY_CONSTRAINTS.has(rawCapacityConstraint) ? rawCapacityConstraint : "other")
    : (
        dig(rejectionDetail, "admissionClass") === undefined &&
        typeof reason === "string" && CAPACITY_REJECT_REASONS.has(reason)
          ? "global"
          : "unspecified"
      );
  // The counters are keyed the way a property access would key them.
  const reasonKey = String(reason);
  const poolKey = String(pool);
  s.localRejectReasons[reasonKey] = (s.localRejectReasons[reasonKey] ?? 0) + 1;
  const grantUnavailable = zeroCapacityEnvelope(rejectionDetail);
  if (grantUnavailable) {
    s.localRejectGrantUnavailable[reasonKey] =
      (s.localRejectGrantUnavailable[reasonKey] ?? 0) + 1;
  }
  s.localRejectPools[poolKey] = (s.localRejectPools[poolKey] ?? 0) + 1;
  s.localRejectConstraints[capacityConstraint] =
    (s.localRejectConstraints[capacityConstraint] ?? 0) + 1;

  const numericHeader = (name: string) => {
    const value = response.headers.get(name);
    if (value === null || value.trim() === "") return null;
    const parsedValue = Number(value);
    return Number.isFinite(parsedValue) ? parsedValue : null;
  };
  const grantId = response.headers.get("x-latchflo-grant-id");
  const controllerEpoch = numericHeader("x-latchflo-controller-epoch");
  const limitRevision = dig(rejectionDetail, "limitRevision");
  s.localRejectSnapshots.push({
    requestId: entry.id,
    requestClass: entry.class,
    attempt: attempt + 1,
    // Read after the body, as it always has been: under concurrent rejections
    // this is the class's latest rejection time, not necessarily this one's.
    rejectedAtMs: s.lastLocalRejectAtMs ?? rejectedAtMs,
    target,
    type: dig(parsed, "error", "type") ?? null,
    pool,
    reason,
    grantUnavailable,
    admissionClass:
      responseAdmissionClass === "unclassified" ? null : responseAdmissionClass,
    admissionRevision:
      numericHeader("x-admission-revision") ??
      (limitRevision !== null &&
      limitRevision !== undefined &&
      Number.isFinite(Number(limitRevision))
        ? Number(limitRevision)
        : null),
    retryAfterMs: numericHeader("x-admission-retry-after-ms"),
    grant:
      grantId === null && controllerEpoch === null
        ? null
        : { id: grantId, controllerEpoch },
    detail: rejectionDetail,
  });

  // Keep the historical compact token-range aggregate for dashboards
  // and existing consumers. The full snapshot above is the evidence
  // source when the exact admission-time state matters.
  const tokenDetail = dig(rejectionDetail, "tokenBudget");
  const key = `${pool}/${reason}${grantUnavailable ? "/grant_unavailable" : ""}`;
  const aggregate = s.localRejectDetails[key] ?? {
    pool,
    reason,
    grantUnavailable,
    count: 0,
    requestedMin: null,
    requestedMax: null,
    availableMin: null,
    availableMax: null,
    budgetMin: null,
    budgetMax: null,
  };
  aggregate.count += 1;
  const ranges: [string, "requestedMin" | "availableMin" | "budgetMin", "requestedMax" | "availableMax" | "budgetMax"][] = [
    ["requested", "requestedMin", "requestedMax"],
    ["available", "availableMin", "availableMax"],
    ["budget", "budgetMin", "budgetMax"],
  ];
  for (const [field, minKey, maxKey] of ranges) {
    const value = Number(dig(tokenDetail, field));
    if (!Number.isFinite(value)) continue;
    const min = aggregate[minKey];
    const max = aggregate[maxKey];
    aggregate[minKey] = min === null ? value : Math.min(min, value);
    aggregate[maxKey] = max === null ? value : Math.max(max, value);
  }
  s.localRejectDetails[key] = aggregate;
}

/** Records an unattributed 5xx, keeping a bounded sample of the evidence. */
export async function recordServerError(
  run: LoadRun,
  entry: TraceEntry,
  attempt: number,
  response: Response,
  target: string,
  attemptStartedAtMs: number,
): Promise<void> {
  const s = run.stats[entry.class];
  s.serverError += 1;
  const observedAt = new Date().toISOString();
  const responseAtMs = +(performance.now() - run.startedAtMonotonic).toFixed(1);
  const raw = await response.text().catch((error: unknown) => `body read failed: ${dig(error, "message")}`);
  if (s.serverErrorSnapshots.length < MAX_REQUEST_ERROR_SNAPSHOTS) {
    const headers: Record<string, string> = {};
    for (const name of ["content-type", "x-request-id", "x-admission-reason", "x-admission-revision"]) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = boundedErrorBody(run.config, value);
    }
    s.serverErrorSnapshots.push({
      requestId: entry.id,
      requestClass: entry.class,
      attempt: attempt + 1,
      arrivalMs: entry.arrivalMs,
      attemptStartedAtMs: +(attemptStartedAtMs - run.startedAtMonotonic).toFixed(1),
      responseAtMs,
      observedAt,
      target: new URL(target).origin,
      status: response.status,
      headers,
      body: boundedErrorBody(run.config, raw),
      bodyTruncated: raw.length > MAX_REQUEST_ERROR_BODY_CHARS,
    });
  }
}

/**
 * The deadline an admitted response promised for its borrowed slot, or null.
 *
 * Tyr 0.30.0 can only write a clean 504 while it still owns the
 * response. Once a stream has begun it destroys the connection
 * instead, so on streaming traffic — this benchmark's canonical shape
 * — an expired borrowed-slot deadline reaches the client as a torn
 * stream. Capture what the admitted response promised so the teardown
 * can be attributed to the mechanism instead of to network flakiness.
 */
export function borrowedSlotDeadline(response: Pick<Response, "headers">): number | null {
  if (response.headers.get("x-admission-slot-borrowed") !== "true") return null;
  const value = Number(response.headers.get("x-admission-slot-deadline-ms"));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** The instants that bracket an attempt, all monotonic readings. */
export interface AttemptTiming {
  attemptStartedAtMs: number;
  responseHeadersAtMs: number | null;
  borrowedSlotDeadlineMs: number | null;
}

/**
 * Records an attempt that threw: a borrowed-slot deadline firing, or a
 * transport failure.
 *
 * A stream torn down by its own borrowed-slot deadline is the mechanism
 * firing, not a flaky network — but the two have to be told apart from
 * the client side, where the admission instant is not observable.
 *
 * What is observable brackets it. Tyr starts the deadline at admission,
 * which happens after this request was sent and before its response
 * headers arrived. So if the deadline fired:
 *
 *     teardown - headersReceived  <=  deadlineMs  <=  teardown - sent
 *
 * Both bounds are required. The earlier one-sided test against
 * headers-received alone missed every real abandonment in a measured
 * run — upstream prefill happens before the client sees headers, so the
 * post-header remainder is always shorter than the deadline — while an
 * unbounded test would sweep in ordinary transport faults.
 */
export function recordTornAttempt(
  run: LoadRun,
  entry: TraceEntry,
  attempt: number,
  response: Pick<Response, "headers"> | undefined,
  { attemptStartedAtMs, responseHeadersAtMs, borrowedSlotDeadlineMs }: AttemptTiming,
): void {
  const s = run.stats[entry.class];
  const teardownAtMs = performance.now();
  const elapsedSinceSendMs = teardownAtMs - attemptStartedAtMs;
  const elapsedSinceHeadersMs =
    responseHeadersAtMs === null ? null : teardownAtMs - responseHeadersAtMs;
  if (
    response !== undefined &&
    borrowedSlotDeadlineMs !== null &&
    elapsedSinceHeadersMs !== null &&
    elapsedSinceSendMs >= borrowedSlotDeadlineMs &&
    elapsedSinceHeadersMs <= borrowedSlotDeadlineMs
  ) {
    s.borrowedDeadlineAbandoned += 1;
    s.borrowedDeadlineSnapshots.push({
      requestId: entry.id,
      requestClass: entry.class,
      attempt: attempt + 1,
      abandonedAtMs: +offsetMs(run).toFixed(1),
      admissionClass: response.headers.get("x-admission-class") ?? "unclassified",
      deadlineMs: borrowedSlotDeadlineMs,
      releaseMechanism: "deadline_abandonment",
      localSlotReleased: true,
      upstreamCancellation: "requested",
      upstreamReclamation: "unverified",
      resources: null,
      /**
       * The client-visible shape. `stream_destroyed` costs the caller a
       * truncated response with no error body; `gateway_timeout` at
       * least carries Tyr's explanation. Recorded separately because
       * they are not equally good outcomes for a caller.
       */
      outcome: "stream_destroyed",
    });
  } else {
    // Covers both connection failures before headers and stream
    // termination after a 2xx response has begun. Partial output is
    // deliberately not counted as a successful logical request.
    s.transportError += 1;
  }
}
