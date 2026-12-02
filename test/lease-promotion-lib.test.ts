import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { groupLeaseRunway, groupLeaseSkew, promoteGroupLeases } from "../demo/lease-promotion-lib.ts";
import type { LeasePromotionIo } from "../demo/lease-promotion-lib.ts";

const POOLS = ["sim-interactive", "sim-batch"];
const FLEET: Record<string, string[]> = {
  "sim-interactive": ["tyr-r1", "tyr-r2", "tyr-r3", "tyr-r4"],
  "sim-batch": ["tyr-r4"],
};
const ENROLLMENT_TTL_MS = 2000;
const STEADY_TTL_MS = 120_000;

/** A time on the night of the failed run, from its minutes and seconds. */
const at = (time: string) => Date.parse(`2026-12-02T05:${time}Z`);
const iso = (ms: number) => new Date(ms).toISOString();

interface Lease {
  pool: string;
  instanceId: string;
  issuedAt: number;
  expiresAt: number;
}

const wire = (lease: Lease) => ({ ...lease, issuedAt: iso(lease.issuedAt), expiresAt: iso(lease.expiresAt) });

/** A rebalance as Latchflo reports it: what it issued for each pool, or when it can next issue. */
interface Rebalance {
  pools: { pool: string; issued: ReturnType<typeof wire>[] }[];
  deferredUntil?: string;
}

/**
 * The rules Latchflo 0.21.0 applies to a capacity group without a demand
 * policy, on a clock the test moves:
 *
 * - a rebalance issues every member's leases at one instant, each for its own
 *   pool's TTL, and only when the group has no lease left unexpired;
 * - otherwise the rebalance is deferred until the last of those leases expires;
 * - updating a pool or the group rebalances the group at that same instant, as
 *   an agent's registration and the reconcile tick do.
 */
class Controller {
  now: number;
  readonly ttl = new Map<string, number>(POOLS.map((pool): [string, number] => [pool, ENROLLMENT_TTL_MS]));
  readonly holders = new Map<string, string[]>(POOLS.map((pool): [string, string[]] => [pool, []]));
  readonly leases: Lease[] = [];

  constructor(now: number) {
    this.now = now;
  }

  rebalance(): Rebalance {
    const out = this.leases.filter((lease) => lease.expiresAt > this.now);
    if (out.length > 0) {
      return {
        pools: POOLS.map((pool) => ({ pool, issued: [] })),
        deferredUntil: iso(Math.max(...out.map((lease) => lease.expiresAt))),
      };
    }
    const issued = POOLS.flatMap((pool) =>
      (this.holders.get(pool) ?? []).map((instanceId): Lease => ({
        pool,
        instanceId,
        issuedAt: this.now,
        expiresAt: this.now + (this.ttl.get(pool) ?? 0),
      })),
    );
    this.leases.push(...issued);
    return {
      pools: POOLS.map((pool) => ({ pool, issued: issued.filter((lease) => lease.pool === pool).map(wire) })),
    };
  }

  register(instanceId: string) {
    for (const pool of POOLS) {
      if (FLEET[pool]?.includes(instanceId)) this.holders.get(pool)?.push(instanceId);
    }
    this.rebalance();
  }

  putPool(pool: string, grantTtlMs: number) {
    this.ttl.set(pool, grantTtlMs);
    const { pools, ...rest } = this.rebalance();
    return {
      pool: { name: pool, grantTtlMs, updatedAt: iso(this.now) },
      rebalance: { ...pools.find((entry) => entry.pool === pool), ...rest },
    };
  }

  putGroup() {
    return { capacityGroup: { name: "sim-workloads", updatedAt: iso(this.now) }, rebalance: this.rebalance() };
  }

  /** The grant records, newest first, as `GET /v1/grants` lists them. */
  list() {
    return this.leases
      .toSorted((a, b) => b.issuedAt - a.issuedAt)
      .map((lease) => ({ ...wire(lease), lifecycle: lease.expiresAt > this.now ? "active" : "expired" }));
  }

  /** The TTL of each pool's newest lease. */
  newestTtl() {
    return Object.fromEntries(POOLS.map((pool) => {
      const lease = this.leases.findLast((entry) => entry.pool === pool);
      return [pool, lease === undefined ? null : lease.expiresAt - lease.issuedAt];
    }));
  }
}

/**
 * The fleet as it stood in the failed run when the presenter began to raise
 * the leases. `tyr-r4` registered first and was issued the whole group for two
 * seconds. The other three registered inside those two seconds, and the lease
 * expired at 05:10:31.781.
 */
function enrolledFleet(): Controller {
  const controller = new Controller(at("10:29.781"));
  controller.register("tyr-r4");
  controller.now = at("10:30.308");
  controller.register("tyr-r1");
  controller.now = at("10:30.895");
  controller.register("tyr-r2");
  controller.now = at("10:31.588");
  controller.register("tyr-r3");
  return controller;
}

/**
 * The same fleet a second later. Nothing raised the leases, so Latchflo's
 * reconcile tick issued the whole fleet a second enrollment lease, which runs
 * to 05:10:34.554.
 */
function reenrolledFleet(): Controller {
  const controller = enrolledFleet();
  controller.now = at("10:32.554");
  controller.rebalance();
  return controller;
}

/** The promotion's requests against the model. Every request takes a few milliseconds, and a sleep moves the clock. */
function requests(controller: Controller, overrides: Partial<LeasePromotionIo> = {}) {
  const sleeps: number[] = [];
  const io: LeasePromotionIo = {
    installGroup: async () => {
      controller.now += 9;
      return controller.putGroup();
    },
    promotePools: async () => {
      controller.now += 6;
      controller.putPool("sim-interactive", STEADY_TTL_MS);
      controller.now += 1;
      controller.putPool("sim-batch", STEADY_TTL_MS);
    },
    listGrants: async () => controller.list(),
    sleep: async (ms) => {
      sleeps.push(ms);
      controller.now += ms;
    },
    ...overrides,
  };
  return { io, sleeps };
}

const options = { pools: POOLS, enrollmentTtlMs: ENROLLMENT_TTL_MS };

describe("the failure this prevents", () => {
  test("raising the pools one after the other, just after a lease expired, strands sim-batch as it did on 2026-12-01", () => {
    const controller = enrolledFleet();

    // 73 ms after the enrollment lease expired, and before Latchflo's next
    // reconcile tick, the first update finds the group with nothing out.
    controller.now = at("10:31.854");
    const first = controller.putPool("sim-interactive", STEADY_TTL_MS);
    assert.equal(first.rebalance.issued?.length, 4);
    controller.now = at("10:31.888");
    const second = controller.putPool("sim-batch", STEADY_TTL_MS);
    assert.equal(second.rebalance.deferredUntil, "2026-12-02T05:12:31.854Z");
    assert.deepEqual(controller.newestTtl(), { "sim-interactive": STEADY_TTL_MS, "sim-batch": ENROLLMENT_TTL_MS });

    // The short lease runs out and the group cannot be reissued for 118 s. The
    // presenter gave the fleet 45 s.
    controller.now = at("10:34.560");
    assert.equal(controller.rebalance().deferredUntil, "2026-12-02T05:12:31.854Z");
    assert.deepEqual(groupLeaseSkew(controller.list(), POOLS), {
      reissueAt: "2026-12-02T05:12:31.854Z",
      stranded: [{ pool: "sim-batch", leaseEndsAt: "2026-12-02T05:10:33.854Z", strandedMs: 118_000 }],
    });
  });

  test("the leases Latchflo recorded in that run show the same thing", () => {
    const lease = (instanceId: string, pool: string, issuedAt: string, expiresAt: string, lifecycle: string) => ({
      instanceId, pool, issuedAt: `2026-12-02T05:${issuedAt}Z`, expiresAt: `2026-12-02T05:${expiresAt}Z`, lifecycle,
    });
    const stalled = [
      lease("tyr-r4", "sim-interactive", "10:31.854", "12:31.854", "active"),
      lease("tyr-r4", "sim-batch", "10:31.854", "10:33.854", "expired"),
      lease("tyr-r3", "sim-interactive", "10:31.854", "12:31.854", "active"),
      lease("tyr-r2", "sim-interactive", "10:31.854", "12:31.854", "active"),
      lease("tyr-r1", "sim-interactive", "10:31.854", "12:31.854", "active"),
      lease("tyr-r4", "sim-interactive", "10:29.781", "10:31.781", "expired"),
      lease("tyr-r4", "sim-batch", "10:29.781", "10:31.781", "expired"),
    ];
    assert.deepEqual(groupLeaseSkew(stalled, POOLS), {
      reissueAt: "2026-12-02T05:12:31.854Z",
      stranded: [{ pool: "sim-batch", leaseEndsAt: "2026-12-02T05:10:33.854Z", strandedMs: 118_000 }],
    });

    // At 05:12:31.956 Latchflo reissued the whole group for the steady lease.
    const reissued = [
      ...["tyr-r1", "tyr-r2", "tyr-r3", "tyr-r4"].map((id) => lease(id, "sim-interactive", "12:31.956", "14:31.956", "active")),
      lease("tyr-r4", "sim-batch", "12:31.956", "14:31.956", "active"),
      ...stalled.map((row) => ({ ...row, lifecycle: "expired" })),
    ];
    assert.deepEqual(groupLeaseSkew(reissued, POOLS), { reissueAt: "2026-12-02T05:14:31.956Z", stranded: [] });
  });
});

describe("promoteGroupLeases", () => {
  test("at the instant that failed, it takes a new enrollment lease first and raises both pools under it", async () => {
    const controller = enrolledFleet();
    controller.now = at("10:31.845");
    const { io, sleeps } = requests(controller);

    const report = await promoteGroupLeases(io, options);

    assert.deepEqual(report, {
      holds: [{ runwayMs: ENROLLMENT_TTL_MS, issued: true }],
      skew: { reissueAt: "2026-12-02T05:10:33.854Z", stranded: [] },
    });
    assert.deepEqual(sleeps, []);
    // The lease it took is still an enrollment lease, for the whole fleet.
    assert.deepEqual(controller.newestTtl(), { "sim-interactive": ENROLLMENT_TTL_MS, "sim-batch": ENROLLMENT_TTL_MS });
    assert.equal(controller.list().filter((lease) => lease.lifecycle === "active").length, 5);

    // When it expires, the reconcile tick issues every member the steady lease.
    controller.now = at("10:34.560");
    controller.rebalance();
    assert.deepEqual(controller.newestTtl(), { "sim-interactive": STEADY_TTL_MS, "sim-batch": STEADY_TTL_MS });
    assert.deepEqual(groupLeaseSkew(controller.list(), POOLS).stranded, []);
  });

  test("a lease in its first half is used as it is", async () => {
    const controller = reenrolledFleet();
    controller.now = at("10:32.991");
    const { io, sleeps } = requests(controller);

    const report = await promoteGroupLeases(io, options);

    assert.deepEqual(report.holds, [{ runwayMs: 1554, issued: false }]);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(report.skew, { reissueAt: "2026-12-02T05:10:34.554Z", stranded: [] });
    controller.now = at("10:35.554");
    controller.rebalance();
    assert.deepEqual(controller.newestTtl(), { "sim-interactive": STEADY_TTL_MS, "sim-batch": STEADY_TTL_MS });
  });

  test("a lease in its second half is allowed to run out, and the next one is used", async () => {
    const controller = enrolledFleet();
    controller.now = at("10:31.672");
    const { io, sleeps } = requests(controller);

    const report = await promoteGroupLeases(io, options);

    // 100 ms of a two-second lease was left.
    assert.deepEqual(report.holds, [{ runwayMs: 100, issued: false }, { runwayMs: ENROLLMENT_TTL_MS, issued: true }]);
    assert.deepEqual(sleeps, [150]);
    assert.deepEqual(report.skew?.stranded, []);
    controller.now += ENROLLMENT_TTL_MS;
    controller.rebalance();
    assert.deepEqual(controller.newestTtl(), { "sim-interactive": STEADY_TTL_MS, "sim-batch": STEADY_TTL_MS });
  });

  test("half a lease left is enough, and a millisecond less is not", async () => {
    const half = reenrolledFleet();
    half.now = at("10:33.545");
    const used = requests(half);
    assert.deepEqual((await promoteGroupLeases(used.io, options)).holds, [{ runwayMs: 1000, issued: false }]);
    assert.deepEqual(used.sleeps, []);

    const less = reenrolledFleet();
    less.now = at("10:33.546");
    const waited = requests(less);
    assert.deepEqual((await promoteGroupLeases(waited.io, options)).holds, [
      { runwayMs: 999, issued: false },
      { runwayMs: ENROLLMENT_TTL_MS, issued: true },
    ]);
    assert.deepEqual(waited.sleeps, [1049]);
  });

  test("when Latchflo's own tick reissues the group during that wait, its lease is used", async () => {
    const controller = enrolledFleet();
    controller.now = at("10:31.672");
    const waits: number[] = [];
    const { io } = requests(controller, {
      sleep: async (ms) => {
        waits.push(ms);
        controller.now += ms - 20;
        controller.rebalance();
        controller.now += 20;
      },
    });

    const report = await promoteGroupLeases(io, options);

    assert.deepEqual(waits, [150]);
    assert.deepEqual(report.holds, [{ runwayMs: 100, issued: false }, { runwayMs: ENROLLMENT_TTL_MS - 29, issued: false }]);
    assert.deepEqual(report.skew?.stranded, []);
  });

  test("it stops reinstalling the group after maxHolds and raises the pools anyway", async () => {
    let installs = 0;
    let promoted = 0;
    const sleeps: number[] = [];
    const short = { capacityGroup: { updatedAt: iso(at("10:31.000")) }, rebalance: { deferredUntil: iso(at("10:31.040")) } };

    const report = await promoteGroupLeases({
      installGroup: async () => { installs += 1; return short; },
      promotePools: async () => { promoted += 1; },
      listGrants: async () => [],
      sleep: async (ms) => { sleeps.push(ms); },
    }, { ...options, maxHolds: 3 });

    assert.equal(installs, 3);
    assert.equal(promoted, 1);
    assert.deepEqual(sleeps, [90, 90]);
    assert.equal(report.holds.length, 3);
    assert.deepEqual(report.skew, { reissueAt: null, stranded: [] });
  });

  test("a reply that shows no lease out is not waited on", async () => {
    let installs = 0;
    const report = await promoteGroupLeases({
      installGroup: async () => { installs += 1; return { capacityGroup: { updatedAt: iso(at("10:31.000")) }, rebalance: { pools: [] } }; },
      promotePools: async () => {},
      listGrants: async () => [],
      sleep: async () => assert.fail("nothing to wait for"),
    }, options);

    assert.equal(installs, 1);
    assert.deepEqual(report.holds, [{ runwayMs: null, issued: false }]);
  });

  test("a group that is issued between the two pool updates anyway is reported, with when it ends", async () => {
    const controller = reenrolledFleet();
    controller.now = at("10:32.991");
    const { io } = requests(controller, {
      // The requests stall between the two updates for longer than the lease
      // has left, and the reconcile tick reissues the group in between.
      promotePools: async () => {
        controller.putPool("sim-interactive", STEADY_TTL_MS);
        controller.now = at("10:34.600");
        controller.rebalance();
        controller.putPool("sim-batch", STEADY_TTL_MS);
      },
    });

    const report = await promoteGroupLeases(io, options);

    assert.deepEqual(report.holds, [{ runwayMs: 1554, issued: false }]);
    assert.deepEqual(report.skew, {
      reissueAt: "2026-12-02T05:12:34.600Z",
      stranded: [{ pool: "sim-batch", leaseEndsAt: "2026-12-02T05:10:36.600Z", strandedMs: 118_000 }],
    });
  });

  test("grant records that cannot be read leave the check undone, not the promotion", async () => {
    const controller = reenrolledFleet();
    controller.now = at("10:32.991");
    const failing = requests(controller, { listGrants: async () => { throw new Error("GET /v1/grants returned HTTP 503"); } });
    assert.deepEqual(await promoteGroupLeases(failing.io, options), {
      holds: [{ runwayMs: 1554, issued: false }],
      skew: null,
      skewError: "GET /v1/grants returned HTTP 503",
    });
    assert.deepEqual([...controller.ttl.values()], [STEADY_TTL_MS, STEADY_TTL_MS]);

    const odd = requests(reenrolledFleet(), { listGrants: async () => { throw "socket closed"; } });
    assert.equal((await promoteGroupLeases(odd.io, options)).skewError, "socket closed");
  });
});

describe("groupLeaseRunway", () => {
  const updatedAt = "2026-12-02T05:10:31.000Z";

  test("a deferred rebalance has until its leases expire, on Latchflo's clock", () => {
    const reply = { capacityGroup: { updatedAt }, rebalance: { deferredUntil: "2026-12-02T05:10:31.781Z", pools: [] } };
    assert.deepEqual(groupLeaseRunway(reply), { runwayMs: 781, issued: false });
  });

  test("leases that have already expired leave nothing, not a negative time", () => {
    const reply = { capacityGroup: { updatedAt }, rebalance: { deferredUntil: "2026-12-02T05:10:30.500Z" } };
    assert.deepEqual(groupLeaseRunway(reply), { runwayMs: 0, issued: false });
  });

  test("a rebalance that issued has its longest new lease", () => {
    const issued = (expiresAt: string) => ({ issuedAt: updatedAt, expiresAt });
    const reply = {
      capacityGroup: { updatedAt },
      rebalance: {
        pools: [
          { pool: "sim-interactive", issued: [issued("2026-12-02T05:10:33.000Z"), issued("2026-12-02T05:10:33.000Z")] },
          { pool: "sim-batch", issued: [issued("2026-12-02T05:10:36.000Z"), { issuedAt: "soon", expiresAt: "later" }] },
          { pool: "sim-other" },
        ],
      },
    };
    assert.deepEqual(groupLeaseRunway(reply), { runwayMs: 5000, issued: true });
  });

  test("without the group's own stamp, a new lease's issue time stands in and a deferral cannot be timed", () => {
    const pools = [{ issued: [{ issuedAt: updatedAt, expiresAt: "2026-12-02T05:10:33.000Z" }] }];
    assert.deepEqual(groupLeaseRunway({ rebalance: { pools } }), { runwayMs: 2000, issued: true });
    assert.deepEqual(groupLeaseRunway({ rebalance: { deferredUntil: "2026-12-02T05:10:31.781Z" } }), { runwayMs: null, issued: false });
  });

  test("a reply with no lease in it shows nothing out", () => {
    for (const reply of [null, "ok", {}, { capacityGroup: { updatedAt }, rebalance: { pools: [{ pool: "sim-batch", issued: [] }] } }]) {
      assert.deepEqual(groupLeaseRunway(reply), { runwayMs: null, issued: false });
    }
  });
});

describe("groupLeaseSkew", () => {
  const row = (pool: string, issuedAt: string, expiresAt: string, extra: object = {}) => ({
    pool, issuedAt: `2026-12-02T05:${issuedAt}Z`, expiresAt: `2026-12-02T05:${expiresAt}Z`, ...extra,
  });

  test("leases that end together strand no one, whatever order they are listed in", () => {
    const grants = [
      row("sim-batch", "10:29.781", "10:31.781"),
      row("sim-interactive", "10:31.854", "10:33.854", { lifecycle: "active" }),
      row("sim-interactive", "10:29.781", "10:31.781", { lifecycle: "expired" }),
      row("sim-batch", "10:31.854", "10:33.854", { lifecycle: "active" }),
    ];
    assert.deepEqual(groupLeaseSkew(grants, POOLS), { reissueAt: "2026-12-02T05:10:33.854Z", stranded: [] });
  });

  test("only leases that are or were in force count, and only the group's pools", () => {
    const grants = [
      row("sim-interactive", "10:31.854", "10:33.854", { lifecycle: "active" }),
      row("sim-batch", "10:31.854", "10:33.854", { lifecycle: "active" }),
      row("sim-batch", "10:32.000", "12:32.000", { lifecycle: "prepared" }),
      row("sim-batch", "10:32.100", "12:32.100", { lifecycle: "revoked" }),
      row("sim-interactive", "10:31.000", "12:31.000", { lifecycle: "superseded" }),
      row("sim-shared", "10:33.000", "12:33.000", { lifecycle: "active" }),
      { pool: "sim-batch", issuedAt: "not a time", expiresAt: "2026-12-02T05:12:33.000Z" },
      { pool: 7 },
      null,
    ];
    assert.deepEqual(groupLeaseSkew(grants, POOLS), { reissueAt: "2026-12-02T05:10:33.854Z", stranded: [] });
  });

  test("a pool's newest lease is the one that ends last among those issued together", () => {
    const grants = [
      row("sim-interactive", "10:31.854", "10:33.854"),
      row("sim-interactive", "10:31.854", "10:35.854"),
      row("sim-interactive", "10:31.854", "10:34.854"),
      row("sim-batch", "10:31.854", "10:33.854"),
    ];
    assert.deepEqual(groupLeaseSkew(grants, POOLS), {
      reissueAt: "2026-12-02T05:10:35.854Z",
      stranded: [{ pool: "sim-batch", leaseEndsAt: "2026-12-02T05:10:33.854Z", strandedMs: 2000 }],
    });
  });

  test("a member with no lease on record is left out, and no records at all give no reissue time", () => {
    assert.deepEqual(groupLeaseSkew([row("sim-interactive", "10:31.854", "12:31.854")], POOLS), {
      reissueAt: "2026-12-02T05:12:31.854Z",
      stranded: [],
    });
    for (const grants of [[], undefined, { grants: [] }]) {
      assert.deepEqual(groupLeaseSkew(grants, POOLS), { reissueAt: null, stranded: [] });
    }
  });
});
