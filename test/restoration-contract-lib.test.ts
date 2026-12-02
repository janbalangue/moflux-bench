import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ADMISSION_SLOT_RELEASE_MECHANISM,
  BORROWED_ADMISSION_SLOT_RELEASE_MECHANISM,
  DEFAULT_RESTORATION_SLO_MS,
  UPSTREAM_RELEASE_MECHANISMS,
  buildBorrowedAdmissionSlotPolicy,
  buildRestorationContract,
  latchfloPerResourceRestorationExpected,
  latchfloUnlentConcurrencyExpected,
  latchfloUnlentFloorExpected,
  restorationEnforceability,
  tyrBorrowedSlotDeadlinesExpected,
  usesUnlentFloor,
  validateUnlentSlice,
} from "../demo/restoration-contract-lib.ts";
import type { UpstreamContract } from "../demo/restoration-contract-lib.ts";

const objective = buildRestorationContract({ tokenAware: true });
const unlent = buildRestorationContract({ tokenAware: true, upstreamMechanism: "unlent_floor", admissionSlotSloMs: 15_000, upstreamTokenSloMs: 15_000 });
const slotsOnly = buildRestorationContract({ tokenAware: false });

describe("the mechanism names and version gates", () => {
  test("the names are the ones Latchflo and Tyr use", () => {
    assert.equal(ADMISSION_SLOT_RELEASE_MECHANISM, "lease_safe_handoff");
    assert.deepEqual(UPSTREAM_RELEASE_MECHANISMS, ["non_preemptive", "unlent_floor"]);
    assert.equal(Object.isFrozen(UPSTREAM_RELEASE_MECHANISMS), true);
    assert.equal(BORROWED_ADMISSION_SLOT_RELEASE_MECHANISM, "deadline_abandonment");
    assert.equal(DEFAULT_RESTORATION_SLO_MS, 30_000);
  });

  test("each capability starts at its release", () => {
    const gates = (version: unknown) => [latchfloPerResourceRestorationExpected(version), latchfloUnlentFloorExpected(version),
      latchfloUnlentConcurrencyExpected(version), tyrBorrowedSlotDeadlinesExpected(version)];
    assert.deepEqual(gates("0.14.9"), [false, false, false, false]);
    assert.deepEqual(gates("0.15.0"), [true, true, false, false]);
    assert.deepEqual(gates("0.15.9"), [true, true, false, false]);
    assert.deepEqual(gates("0.16.0"), [true, true, true, false]);
    assert.deepEqual(gates("0.29.9"), [true, true, true, false]);
    assert.deepEqual(gates("0.30.0"), [true, true, true, true]);
    assert.deepEqual(gates("1.0.0"), [true, true, true, true]);
    assert.deepEqual(gates(" 0.30.0 "), [true, true, true, true]);
    assert.deepEqual(gates("0.30.0-rc.1"), [true, true, true, true]);
  });

  test("an unknown runtime is never credited with a capability", () => {
    for (const version of ["not-a-version", undefined, null, 15, "v0.30.0", "0.30", ""]) {
      assert.equal(latchfloPerResourceRestorationExpected(version), false);
      assert.equal(latchfloUnlentFloorExpected(version), false);
      assert.equal(latchfloUnlentConcurrencyExpected(version), false);
      assert.equal(tyrBorrowedSlotDeadlinesExpected(version), false);
    }
  });
});

describe("buildRestorationContract", () => {
  test("a token-aware policy gets both contracts, non-preemptive by default", () => {
    assert.deepEqual(objective, {
      admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 30_000 },
      upstreamCapacity: { releaseMechanism: "non_preemptive", sloMs: 30_000 },
    });
    assert.deepEqual(unlent, {
      admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 15_000 },
      upstreamCapacity: { releaseMechanism: "unlent_floor", sloMs: 15_000 },
    });
    assert.deepEqual(buildRestorationContract({ tokenAware: true, upstreamMechanism: "non_preemptive", admissionSlotSloMs: 1, upstreamTokenSloMs: 2 }), {
      admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 1 },
      upstreamCapacity: { releaseMechanism: "non_preemptive", sloMs: 2 },
    });
  });

  test("a concurrency-only policy gets the slot contract alone, and its token settings are not looked at", () => {
    const slots = { admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 30_000 } };
    assert.deepEqual(slotsOnly, slots);
    assert.equal(slotsOnly.upstreamCapacity, undefined);
    assert.deepEqual(buildRestorationContract({ tokenAware: false, upstreamTokenSloMs: 0 }), slots);
    assert.deepEqual(buildRestorationContract({ tokenAware: false, upstreamMechanism: "preemptive" }), slots);
  });

  test("the contract is frozen at the top", () => {
    for (const contract of [objective, unlent, slotsOnly]) {
      assert.equal(Object.isFrozen(contract), true);
      assert.equal(Object.isFrozen(contract.admissionSlots), false);
    }
  });

  test("an unlent floor needs a protected token resource", () => {
    assert.throws(() => buildRestorationContract({ tokenAware: false, upstreamMechanism: "unlent_floor" }), {
      message: "restoration.upstreamCapacity requires a protected token resource; " +
        "an unlent floor cannot be configured on a concurrency-only policy",
    });
  });

  test("a mechanism Latchflo does not have is refused", () => {
    const message = "restoration.upstreamCapacity.releaseMechanism must be one of non_preemptive, unlent_floor";
    assert.throws(() => buildRestorationContract({ tokenAware: true, upstreamMechanism: "preemptive" }), { message });
    assert.throws(() => buildRestorationContract({ tokenAware: true, upstreamMechanism: "" }), { message });
  });

  test("each SLO must be a positive integer", () => {
    const slots = { message: "restoration.admissionSlots.sloMs must be a positive integer" };
    const tokens = { message: "restoration.upstreamCapacity.sloMs must be a positive integer" };
    assert.throws(() => buildRestorationContract({ tokenAware: true, admissionSlotSloMs: 0 }), slots);
    assert.throws(() => buildRestorationContract({ tokenAware: true, admissionSlotSloMs: 1.5 }), slots);
    assert.throws(() => buildRestorationContract({ tokenAware: false, admissionSlotSloMs: 0 }), slots);
    assert.throws(() => buildRestorationContract({ tokenAware: true, upstreamTokenSloMs: 0 }), tokens);
    assert.throws(() => buildRestorationContract({ tokenAware: true, upstreamTokenSloMs: -3 }), tokens);
    assert.throws(() => buildRestorationContract({ tokenAware: true, upstreamTokenSloMs: Number.MAX_SAFE_INTEGER + 2 }), tokens);
  });

  test("leaving out tokenAware is refused", () => {
    const message = "restoration contract requires an explicit tokenAware flag";
    assert.throws(() => buildRestorationContract({}), { message });
    assert.throws(() => buildRestorationContract(), { message });
    assert.throws(() => buildRestorationContract({ upstreamMechanism: "unlent_floor" }), { message });
  });
});

describe("restorationEnforceability and usesUnlentFloor", () => {
  test("admission slots are always an objective, and only an unlent floor is more", () => {
    assert.deepEqual(restorationEnforceability(objective), { admissionSlots: "objective", upstreamCapacity: "objective" });
    assert.deepEqual(restorationEnforceability(unlent), { admissionSlots: "objective", upstreamCapacity: "unlent_floor" });
    assert.deepEqual(restorationEnforceability(slotsOnly), { admissionSlots: "objective" });
    assert.equal(Object.isFrozen(restorationEnforceability(unlent)), true);
    assert.deepEqual([usesUnlentFloor(objective), usesUnlentFloor(unlent), usesUnlentFloor(slotsOnly)], [false, true, false]);
  });

  test("a contract read back from a record is read the same way", () => {
    const saved: UpstreamContract = { upstreamCapacity: { releaseMechanism: "unlent_floor" } };
    const other: UpstreamContract = { upstreamCapacity: { releaseMechanism: "other" } };
    assert.deepEqual(restorationEnforceability(saved), { admissionSlots: "objective", upstreamCapacity: "unlent_floor" });
    assert.deepEqual(restorationEnforceability(other), { admissionSlots: "objective", upstreamCapacity: "objective" });
    assert.deepEqual([usesUnlentFloor(saved), usesUnlentFloor(other)], [true, false]);
  });

  test("no contract claims nothing about upstream capacity", () => {
    for (const contract of [null, undefined, {}]) {
      assert.deepEqual(restorationEnforceability(contract), { admissionSlots: "objective" });
      assert.equal(usesUnlentFloor(contract), false);
    }
  });
});

describe("validateUnlentSlice", () => {
  const slice = (contract: UpstreamContract | null | undefined, unlentTokens: number | null | undefined, protectedTokens: number, lendingEnabled = true) =>
    validateUnlentSlice({ label: "premium.unlent", unlentTokens, protectedTokens, contract, lendingEnabled });

  test("under an unlent floor a slice is accepted up to the whole floor", () => {
    assert.equal(slice(unlent, 4000, 8000), 4000);
    assert.equal(slice(unlent, 8000, 8000), 8000);
    assert.equal(slice(unlent, 4000, 8000, false), 4000);
  });

  test("under an unlent floor a lent class with a token floor needs a positive slice", () => {
    const message = "premium.unlent must be positive when restoration.upstreamCapacity uses unlent_floor";
    assert.throws(() => slice(unlent, 0, 8000), { message });
    assert.throws(() => slice(unlent, undefined, 8000), { message });
    assert.equal(slice(unlent, 0, 8000, false), 0, "lending is off");
    assert.equal(slice(unlent, null, 8000, false), 0);
    assert.equal(slice(unlent, 0, 0), 0, "there is no token floor to carve from");
    assert.equal(slice(unlent, undefined, 0), 0);
  });

  test("a slice cannot exceed the floor it is carved from", () => {
    assert.throws(() => slice(unlent, 9000, 8000), { message: "premium.unlent (9000) cannot exceed the protected token floor it is carved from (8000)" });
    assert.throws(() => slice(unlent, 1, 0), { message: "premium.unlent (1) cannot exceed the protected token floor it is carved from (0)" });
  });

  test("a slice must be a whole number of tokens and not negative, whatever the contract", () => {
    for (const contract of [unlent, objective, slotsOnly, undefined, null]) {
      const whole = { message: "premium.unlent must be an integer number of tokens" };
      assert.throws(() => slice(contract, 1.5, 8000), whole);
      assert.throws(() => slice(contract, NaN, 8000), whole);
      assert.throws(() => slice(contract, Infinity, 8000), whole);
      assert.throws(() => slice(contract, -1, 8000), { message: "premium.unlent must not be negative" });
    }
  });

  test("without an unlent floor a slice is a configuration error, and no slice is fine", () => {
    const message = 'premium.unlent requires restoration.upstreamCapacity.releaseMechanism="unlent_floor"';
    for (const contract of [objective, slotsOnly, undefined, null]) {
      assert.throws(() => slice(contract, 4000, 8000), { message });
      assert.throws(() => slice(contract, 1, 0), { message });
      assert.equal(slice(contract, 0, 8000), 0);
      assert.equal(slice(contract, undefined, 8000), 0);
      assert.equal(slice(contract, null, 8000, false), 0);
    }
  });
});

describe("buildBorrowedAdmissionSlotPolicy", () => {
  test("names Tyr's mechanism and carries the deadline", () => {
    const policy = buildBorrowedAdmissionSlotPolicy({ deadlineMs: 2500 });
    assert.deepEqual(policy, { releaseMechanism: "deadline_abandonment", deadlineMs: 2500 });
    assert.equal(Object.isFrozen(policy), true);
    assert.deepEqual(buildBorrowedAdmissionSlotPolicy({ deadlineMs: 1 }), { releaseMechanism: "deadline_abandonment", deadlineMs: 1 });
  });

  test("the deadline must be a positive integer", () => {
    for (const deadlineMs of [0, 1.5, -1, NaN]) {
      assert.throws(() => buildBorrowedAdmissionSlotPolicy({ deadlineMs }), { message: "borrowedAdmissionSlot.deadlineMs must be a positive integer" });
    }
  });
});
