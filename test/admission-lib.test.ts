import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  borrowedSlotDeadline,
  classifyAdmission,
  recordBorrowedDeadlineResponse,
  recordLocalReject,
  recordServerError,
  recordTornAttempt,
} from "../load/admission-lib.ts";
import { entry, jsonResponse, runFrom } from "./support.ts";

const BUDGET_DETAIL = {
  limitRevision: 17, constraint: "admission_class_protection", inFlight: 4, maxConcurrent: 8, maxQueue: 0,
  tokenBudget: { budget: 2500, available: 0, requested: 9008 }, admissionClass: { id: "interactive" },
};

function budgetReject(): Response {
  return jsonResponse(429,
    { error: { type: "admission_rejected", reason: "budget_limit", pool: "sim-interactive", detail: BUDGET_DETAIL } },
    { "x-admission-reason": "budget_limit", "x-admission-class": "interactive", "x-admission-revision": "17",
      "x-admission-retry-after-ms": "3", "x-latchflo-grant-id": "grant-17", "x-latchflo-controller-epoch": "3" });
}

describe("classifyAdmission", () => {
  const classify = (status: number, headers: Record<string, string> = {}) => classifyAdmission(new Response(null, { status, headers }));

  test("a marked 429 or a queue-timeout 504 is a local admission decision", () => {
    assert.deepEqual(classify(429, { "x-admission-reason": "budget_limit" }),
      { admissionReasonHeader: "budget_limit", localAdmissionResponse: true, borrowedDeadlineResponse: false });
    assert.equal(classify(429, { "x-bench-local": "1" }).localAdmissionResponse, true);
    assert.equal(classify(504, { "x-admission-reason": "timeout" }).localAdmissionResponse, true);
  });

  test("an unmarked 429 or 504, or a marked success, is not", () => {
    assert.deepEqual(classify(429), { admissionReasonHeader: null, localAdmissionResponse: false, borrowedDeadlineResponse: false });
    assert.equal(classify(504).localAdmissionResponse, false);
    assert.equal(classify(504, { "x-bench-local": "1" }).localAdmissionResponse, false);
    assert.equal(classify(200, { "x-admission-reason": "admitted" }).localAdmissionResponse, false);
    assert.equal(classify(503, { "x-admission-reason": "timeout" }).localAdmissionResponse, false);
  });

  test("a 504 with the borrowed-deadline reason is its own outcome", () => {
    assert.deepEqual(classify(504, { "x-admission-reason": "borrowed_admission_deadline" }),
      { admissionReasonHeader: "borrowed_admission_deadline", localAdmissionResponse: false, borrowedDeadlineResponse: true });
    assert.equal(classify(429, { "x-admission-reason": "borrowed_admission_deadline" }).borrowedDeadlineResponse, false);
  });
});

describe("recordLocalReject", () => {
  test("keeps the admission layer's full snapshot and its token ranges", async () => {
    const run = runFrom();
    const s = run.stats.interactive;
    await recordLocalReject(run, entry("interactive-1"), 0, budgetReject(), "http://127.0.0.1:8100", "budget_limit", "interactive");
    assert.equal(s.localReject, 1);
    assert.deepEqual(s.localRejectReasons, { budget_limit: 1 });
    assert.deepEqual(s.localRejectPools, { "sim-interactive": 1 });
    assert.deepEqual(s.localRejectConstraints, { admission_class_protection: 1 });
    assert.deepEqual(s.localRejectGrantUnavailable, {});
    assert.ok(s.lastLocalRejectAtMs !== null && s.lastLocalRejectAtMs >= 0);
    assert.deepEqual(s.localRejectSnapshots, [{
      requestId: "interactive-1", requestClass: "interactive", attempt: 1, rejectedAtMs: s.lastLocalRejectAtMs,
      target: "http://127.0.0.1:8100", type: "admission_rejected", pool: "sim-interactive", reason: "budget_limit",
      grantUnavailable: false, admissionClass: "interactive", admissionRevision: 17, retryAfterMs: 3,
      grant: { id: "grant-17", controllerEpoch: 3 }, detail: BUDGET_DETAIL,
    }]);
    assert.deepEqual(s.localRejectDetails, {
      "sim-interactive/budget_limit": {
        pool: "sim-interactive", reason: "budget_limit", grantUnavailable: false, count: 1,
        requestedMin: 9008, requestedMax: 9008, availableMin: 0, availableMax: 0, budgetMin: 2500, budgetMax: 2500,
      },
    });
    assert.equal(run.stats.batch.localReject, 0);
  });

  test("widens the token ranges as more rejections of the same kind arrive", async () => {
    const run = runFrom();
    for (const tokenBudget of [{ budget: 2500, available: 40, requested: 9008 }, { budget: 2000, available: 0, requested: 12 },
      { requested: "n/a" }]) {
      const response = jsonResponse(429, { error: { reason: "ignored", pool: "p", detail: { constraint: "global", tokenBudget } } },
        { "x-admission-reason": "budget_limit" });
      await recordLocalReject(run, entry("batch-1", "batch"), 2, response, "http://t", "budget_limit", "unclassified");
    }
    assert.deepEqual(run.stats.batch.localRejectDetails["p/budget_limit"], {
      pool: "p", reason: "budget_limit", grantUnavailable: false, count: 3,
      requestedMin: 12, requestedMax: 9008, availableMin: 0, availableMax: 40, budgetMin: 2000, budgetMax: 2500,
    });
    assert.equal(run.stats.batch.localRejectSnapshots[0].attempt, 3);
    assert.equal(run.stats.batch.localRejectSnapshots[0].admissionClass, null, "an unclassified response has no admission class");
    assert.equal(run.stats.batch.localRejectSnapshots[0].grant, null);
    assert.equal(run.stats.batch.localRejectSnapshots[0].admissionRevision, null);
    assert.equal(run.stats.batch.localRejectSnapshots[0].retryAfterMs, null);
  });

  test("a body that is not JSON still counts, under the header's reason or as unknown", async () => {
    const run = runFrom();
    const s = run.stats.interactive;
    await recordLocalReject(run, entry("interactive-2"), 0, jsonResponse(429, "not json at all", { "x-bench-local": "1" }),
      "http://t", null, "unclassified");
    assert.deepEqual(s.localRejectReasons, { unknown: 1 });
    assert.deepEqual(s.localRejectPools, { unknown: 1 });
    assert.deepEqual(s.localRejectConstraints, { unspecified: 1 });
    assert.equal(s.localRejectSnapshots[0].detail, null);
    assert.equal(s.localRejectSnapshots[0].type, null);
    await recordLocalReject(run, entry("interactive-2"), 1, jsonResponse(504, "", { "x-admission-reason": "timeout" }),
      "http://t", "timeout", "interactive");
    assert.deepEqual(s.localRejectReasons, { unknown: 1, timeout: 1 });
    assert.deepEqual(s.localRejectConstraints, { unspecified: 1, global: 1 }, "a capacity reason with no detail is the global limit");
  });

  test("a zero capacity envelope is counted as an unavailable grant", async () => {
    const run = runFrom();
    const s = run.stats.interactive;
    const detail = { limitRevision: 18, constraint: "global", maxConcurrent: 0, maxQueue: 0, tokenBudget: { budget: 0, available: 0, requested: 12 } };
    await recordLocalReject(run, entry("interactive-3"), 1,
      jsonResponse(429, { error: { reason: "ignored", pool: "sim-shared", detail } }, { "x-admission-reason": "concurrency_limit" }),
      "http://t", "concurrency_limit", "unclassified");
    assert.deepEqual(s.localRejectGrantUnavailable, { concurrency_limit: 1 });
    assert.deepEqual(Object.keys(s.localRejectDetails), ["sim-shared/concurrency_limit/grant_unavailable"]);
    assert.equal(s.localRejectSnapshots[0].grantUnavailable, true);
    assert.equal(s.localRejectSnapshots[0].admissionRevision, 18, "the detail's revision is used when no header carries one");
    assert.equal(s.localRejectSnapshots[0].reason, "concurrency_limit", "the header's reason wins over the body's");
  });

  test("classifies the binding constraint from the detail", async () => {
    const constraintFor = async (reason: string | null, error: object) => {
      const run = runFrom();
      await recordLocalReject(run, entry("interactive-4"), 0, jsonResponse(429, { error }, { "x-bench-local": "1" }), "http://t", reason, "x");
      return Object.keys(run.stats.interactive.localRejectConstraints)[0];
    };
    assert.equal(await constraintFor("budget_limit", { detail: { constraint: "admission_class" } }), "admission_class");
    assert.equal(await constraintFor("budget_limit", { detail: { constraint: "weird_layer" } }), "other");
    assert.equal(await constraintFor("queue_limit", { detail: { constraint: "" } }), "global");
    assert.equal(await constraintFor("queue_limit", { detail: { admissionClass: { id: "batch" } } }), "unspecified");
    assert.equal(await constraintFor("policy_denied", { detail: {} }), "unspecified");
    assert.equal(await constraintFor(null, { reason: "concurrency_limit" }), "global");
  });

  test("a reason or pool that is not a string is counted under its text and kept as sent", async () => {
    const run = runFrom();
    const s = run.stats.interactive;
    await recordLocalReject(run, entry("interactive-5"), 0, jsonResponse(429, { error: { reason: 5, pool: ["a", "b"] } }, { "x-bench-local": "1" }),
      "http://t", null, "unclassified");
    assert.deepEqual(s.localRejectReasons, { 5: 1 });
    assert.deepEqual(s.localRejectPools, { "a,b": 1 });
    assert.deepEqual(s.localRejectConstraints, { unspecified: 1 });
    assert.equal(s.localRejectSnapshots[0].reason, 5);
    assert.deepEqual(s.localRejectSnapshots[0].pool, ["a", "b"]);
    assert.deepEqual(Object.keys(s.localRejectDetails), ["a,b/5"]);
  });
});

describe("recordBorrowedDeadlineResponse", () => {
  test("records what the admission layer said about the abandoned slot", async () => {
    const run = runFrom();
    const response = jsonResponse(504,
      { error: { releaseMechanism: "deadline_abandonment", localSlotReleased: true, upstreamCancellation: "requested",
        upstreamReclamation: "unverified", resources: { tokens: 5 } } },
      { "x-admission-reason": "borrowed_admission_deadline", "x-admission-slot-deadline-ms": "250" });
    await recordBorrowedDeadlineResponse(run, entry("batch-6", "batch"), 1, response, "batch");
    const s = run.stats.batch;
    assert.equal(s.borrowedDeadlineAbandoned, 1);
    assert.deepEqual({ ...s.borrowedDeadlineSnapshots[0], abandonedAtMs: 0 }, {
      requestId: "batch-6", requestClass: "batch", attempt: 2, abandonedAtMs: 0, admissionClass: "batch", deadlineMs: 250,
      releaseMechanism: "deadline_abandonment", localSlotReleased: true, upstreamCancellation: "requested",
      upstreamReclamation: "unverified", resources: { tokens: 5 }, outcome: "gateway_timeout",
    });
    assert.equal(s.localReject, 0, "an abandoned admitted request is not a cheap local reject");
  });

  test("a rewritten body leaves the release fields null", async () => {
    const run = runFrom();
    await recordBorrowedDeadlineResponse(run, entry("interactive-6"), 0,
      jsonResponse(504, "<html>gateway timeout</html>", { "x-admission-slot-deadline-ms": "soon" }), "unclassified");
    const snapshot = run.stats.interactive.borrowedDeadlineSnapshots[0];
    assert.equal(snapshot.deadlineMs, null);
    assert.equal(snapshot.releaseMechanism, null);
    assert.equal(snapshot.localSlotReleased, null);
    assert.equal(snapshot.resources, null);
    assert.equal(snapshot.admissionClass, "unclassified");
  });
});

describe("recordServerError", () => {
  test("keeps a redacted, bounded sample of the response", async () => {
    const run = runFrom("--provider-api-key=sk-provider");
    const response = jsonResponse(500,
      { error: { type: "upstream_error", cause: { code: "ECONNRESET" }, message: "authorization Bearer abc.def-ghi sk-provider" } },
      { "x-request-id": "req-1 sk-provider", "x-admission-revision": "4", "x-other": "dropped" });
    const attemptStartedAtMs = run.startedAtMonotonic + 12.34;
    await recordServerError(run, entry("interactive-4", "interactive", { arrivalMs: 99.5 }), 0, response, "http://127.0.0.1:8100/v1", attemptStartedAtMs);
    const s = run.stats.interactive;
    assert.equal(s.serverError, 1);
    const snapshot = s.serverErrorSnapshots[0];
    assert.deepEqual({ ...snapshot, responseAtMs: 0, observedAt: "" }, {
      requestId: "interactive-4", requestClass: "interactive", attempt: 1, arrivalMs: 99.5, attemptStartedAtMs: 12.3,
      responseAtMs: 0, observedAt: "", target: "http://127.0.0.1:8100", status: 500,
      headers: { "content-type": "application/json", "x-request-id": "req-1 [REDACTED]", "x-admission-revision": "4" },
      body: '{"error":{"type":"upstream_error","cause":{"code":"ECONNRESET"},"message":"authorization Bearer [REDACTED] [REDACTED]"}}',
      bodyTruncated: false,
    });
    assert.ok(snapshot.responseAtMs >= 0);
    assert.ok(Number.isFinite(Date.parse(snapshot.observedAt)));
  });

  test("marks a long body as truncated and stops sampling after twenty", async () => {
    const run = runFrom();
    for (let index = 0; index < 22; index += 1) {
      await recordServerError(run, entry(`batch-${index}`, "batch"), 0, new Response("x".repeat(3000), { status: 503 }), "http://t:1", 0);
    }
    const s = run.stats.batch;
    assert.equal(s.serverError, 22);
    assert.equal(s.serverErrorSnapshots.length, 20);
    assert.equal(s.serverErrorSnapshots[0].body.length, 2048);
    assert.equal(s.serverErrorSnapshots[0].bodyTruncated, true);
    assert.deepEqual(s.serverErrorSnapshots[0].headers, { "content-type": "text/plain;charset=UTF-8" });
  });
});

describe("borrowedSlotDeadline", () => {
  const deadline = (headers: Record<string, string>) => borrowedSlotDeadline(new Response(null, { headers }));

  test("is the promised deadline of a borrowed slot, or null", () => {
    assert.equal(deadline({ "x-admission-slot-borrowed": "true", "x-admission-slot-deadline-ms": "120" }), 120);
    assert.equal(deadline({ "x-admission-slot-deadline-ms": "120" }), null, "not borrowed");
    assert.equal(deadline({ "x-admission-slot-borrowed": "false", "x-admission-slot-deadline-ms": "120" }), null);
    assert.equal(deadline({ "x-admission-slot-borrowed": "true" }), null, "no deadline");
    assert.equal(deadline({ "x-admission-slot-borrowed": "true", "x-admission-slot-deadline-ms": "0" }), null);
    assert.equal(deadline({ "x-admission-slot-borrowed": "true", "x-admission-slot-deadline-ms": "later" }), null);
  });
});

describe("recordTornAttempt", () => {
  const admitted = new Response(null, { headers: { "x-admission-class": "batch" } });

  test("a teardown bracketing the borrowed-slot deadline is the deadline firing", () => {
    const run = runFrom();
    const now = performance.now();
    recordTornAttempt(run, entry("batch-7", "batch"), 1, admitted,
      { attemptStartedAtMs: now - 200, responseHeadersAtMs: now - 50, borrowedSlotDeadlineMs: 120 });
    const s = run.stats.batch;
    assert.equal(s.borrowedDeadlineAbandoned, 1);
    assert.equal(s.transportError, 0);
    assert.deepEqual({ ...s.borrowedDeadlineSnapshots[0], abandonedAtMs: 0 }, {
      requestId: "batch-7", requestClass: "batch", attempt: 2, abandonedAtMs: 0, admissionClass: "batch", deadlineMs: 120,
      releaseMechanism: "deadline_abandonment", localSlotReleased: true, upstreamCancellation: "requested",
      upstreamReclamation: "unverified", resources: null, outcome: "stream_destroyed",
    });
    recordTornAttempt(run, entry("batch-8", "batch"), 0, new Response(null),
      { attemptStartedAtMs: now - 200, responseHeadersAtMs: now - 50, borrowedSlotDeadlineMs: 120 });
    assert.equal(s.borrowedDeadlineSnapshots[1].admissionClass, "unclassified");
  });

  test("anything outside that bracket is a transport error", () => {
    const now = performance.now();
    const outside = [
      { attemptStartedAtMs: now - 200, responseHeadersAtMs: now - 50, borrowedSlotDeadlineMs: null },
      { attemptStartedAtMs: now - 200, responseHeadersAtMs: null, borrowedSlotDeadlineMs: 120 },
      { attemptStartedAtMs: now - 400, responseHeadersAtMs: now - 300, borrowedSlotDeadlineMs: 120 },
      { attemptStartedAtMs: now - 50, responseHeadersAtMs: now - 10, borrowedSlotDeadlineMs: 120 },
    ];
    for (const timing of outside) {
      const run = runFrom();
      recordTornAttempt(run, entry("interactive-7"), 0, admitted, timing);
      assert.equal(run.stats.interactive.transportError, 1, JSON.stringify(timing));
      assert.equal(run.stats.interactive.borrowedDeadlineAbandoned, 0);
    }
    const run = runFrom();
    recordTornAttempt(run, entry("interactive-7"), 0, undefined,
      { attemptStartedAtMs: now - 200, responseHeadersAtMs: now - 50, borrowedSlotDeadlineMs: 120 });
    assert.equal(run.stats.interactive.transportError, 1, "a failure before any response");
  });
});
