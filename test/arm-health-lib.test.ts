import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { UNATTRIBUTED_FAILURE_TOLERANCE, armHealth, assertArmProducedWork } from "../demo/arm-health-lib.ts";
import type { ClassOutcomeCounts } from "../demo/arm-health-lib.ts";

const summary = (interactive: ClassOutcomeCounts, batch: ClassOutcomeCounts = {}) => ({ classes: { interactive, batch } });

describe("armHealth", () => {
  test("totals the outcomes of both classes and passes a working arm", () => {
    assert.deepEqual(
      armHealth(summary(
        { attempts: 100, success: 80, localReject: 15, upstreamReject: 4, serverError: 1, transportError: 0 },
        { attempts: 50, success: 20, localReject: 30 },
      )),
      {
        attempts: 150, success: 100, decided: 49, serverError: 1, transportError: 0, unattributed: 1,
        unattributedRate: 0.006667,
        classes: {
          interactive: { attempts: 100, success: 80, decided: 19, serverError: 1, transportError: 0, unattributed: 1 },
          batch: { attempts: 50, success: 20, decided: 30, serverError: 0, transportError: 0, unattributed: 0 },
        },
        ok: true,
        reason: null,
      },
    );
  });

  test("an arm that attempted nothing measured nothing", () => {
    for (const empty of [undefined, null, {}, { classes: null }, { classes: {} }, summary({})]) {
      const health = armHealth(empty);
      assert.equal(health.ok, false);
      assert.equal(health.reason, "no request was attempted");
      assert.equal(health.unattributedRate, 0);
    }
  });

  test("zero successes with zero admission decisions is a broken request path", () => {
    const health = armHealth(summary({ attempts: 40, transportError: 30, serverError: 10 }));
    assert.equal(health.ok, false);
    assert.equal(health.reason,
      "every one of the 40 attempts failed without a single admission decision (30 transport, 10 unattributed 5xx). " +
        "Zero successes and zero rejects is not a policy outcome");
  });

  test("an arm that was refused everything is still a result", () => {
    const health = armHealth(summary({ attempts: 40, localReject: 40 }));
    assert.equal(health.ok, true);
    assert.equal(health.decided, 40);
  });

  test("unattributed failures above one percent fail the arm", () => {
    assert.equal(UNATTRIBUTED_FAILURE_TOLERANCE, 0.01);
    assert.equal(armHealth(summary({ attempts: 100, success: 99, transportError: 1 })).ok, true, "exactly at the tolerance");
    const health = armHealth(summary({ attempts: 100, success: 90, transportError: 2 }, { attempts: 100, success: 97, serverError: 3 }));
    assert.equal(health.ok, false);
    assert.equal(health.unattributedRate, 0.025);
    assert.equal(health.reason,
      "5 of 200 attempts (2.5%) failed with no attributable cause (2 transport, 3 unattributed 5xx); the tolerance is 1%");
  });
});

describe("assertArmProducedWork", () => {
  test("returns the health of a working arm", () => {
    const health = assertArmProducedWork(summary({ attempts: 10, success: 10 }), "baseline seed 1");
    assert.equal(health.ok, true);
    assert.equal(health.attempts, 10);
  });

  test("refuses an arm that measured nothing, naming the apparatus", () => {
    assert.throws(
      () => assertArmProducedWork(summary({ attempts: 4, transportError: 4 }), "baseline seed 1"),
      /^Error: baseline seed 1 produced no usable measurement: every one of the 4 attempts failed .* This is a harness fault, not a result, so the arm is refused rather than reported\. Check that the provider simulator and the four replicas are the processes this run started\.$/,
    );
    assert.throws(
      () => assertArmProducedWork(null, "moflux seed 2", { providerBaseUrl: "http://127.0.0.1:8300" }),
      /moflux seed 2 produced no usable measurement: no request was attempted\. .* Check that http:\/\/127\.0\.0\.1:8300 is this run's provider simulator and not another process holding the port, and that no HTTP proxy is intercepting loopback\.$/,
    );
  });
});
