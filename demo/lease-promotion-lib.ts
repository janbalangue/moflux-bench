/**
 * lease-promotion-lib.ts — moving a Latchflo capacity group from its short
 * enrollment lease to its steady lease without stranding a member.
 *
 * A pool's `grantTtlMs` lives on the pool, so raising it for a capacity group
 * takes one request per member, and every one of those requests makes Latchflo
 * rebalance the group. Latchflo issues a group's leases together, each stamped
 * with its own pool's TTL at that instant, and it issues them only when the
 * group has no lease left unexpired.
 *
 * So the group must not be issued while only some of its members have been
 * raised. If it is, one member holds a steady lease and another an enrollment
 * lease. The short one runs out, and its pool gets nothing back until the long
 * ones do, because the group cannot be reissued before then. Tyr reports that
 * pool's replica as not ready for the whole of it.
 *
 * The first of the requests can cause this by itself. An enrollment lease that
 * has just expired leaves the group with nothing out until Latchflo's next
 * reconcile tick, and a pool update that lands in that gap issues the group at
 * once. On 2026-12-01 that ended a `demo:coordinator:adaptive` ladder:
 * `sim-interactive` was raised 73 ms after the enrollment lease expired and 34
 * ms before `sim-batch` was, so `sim-batch` got a 2-second lease beside
 * 120-second ones and then had none for 118 seconds.
 *
 * The functions here keep the raise inside one lease. They are kept apart from
 * presenter orchestration so that they can be tested without Docker or
 * licensed images.
 */

import { dig } from "../load/json-lib.ts";

/** What one reinstall of the capacity group shows about the leases it has out. */
export interface LeaseRunway {
  /**
   * How long those leases still hold off a reissue, measured on Latchflo's own
   * clock at the moment it answered. Null when the reply shows no lease out.
   */
  runwayMs: number | null;
  /** True when this reply issued the leases, which makes them new. */
  issued: boolean;
}

/** A member whose own lease ends before the group can be reissued. */
export interface StrandedMember {
  pool: string;
  leaseEndsAt: string;
  /** How long the pool then has no grant. */
  strandedMs: number;
}

/** How a capacity group's newest leases line up. */
export interface GroupLeaseSkew {
  /**
   * When the last of them expires, which is the earliest Latchflo can reissue
   * the group. Null when no member has a lease on record.
   */
  reissueAt: string | null;
  /** Empty when the members' leases end together. */
  stranded: StrandedMember[];
}

/** The requests a promotion makes. */
export interface LeasePromotionIo {
  /** Reinstalls the capacity group as it is and returns Latchflo's reply. */
  installGroup: () => Promise<unknown>;
  /** Raises every member pool to the steady lease, with the requests in flight together. */
  promotePools: () => Promise<unknown>;
  /** Latchflo's newest grant records, in any order. */
  listGrants: () => Promise<unknown>;
  sleep: (ms: number) => Promise<unknown>;
}

export interface LeasePromotionOptions {
  /** The group's member pools. */
  pools: readonly string[];
  enrollmentTtlMs: number;
  /** How many times the group is reinstalled to find a lease with enough left. */
  maxHolds?: number;
}

export interface LeasePromotionReport {
  /** What each reinstall found. The pools were raised under the last one. */
  holds: LeaseRunway[];
  /** What the grant records showed afterwards. Null when they could not be read. */
  skew: GroupLeaseSkew | null;
  /** Why they could not be read. */
  skewError?: string;
}

/** Added to a wait for a lease to run out, so that Latchflo sees it expired. */
const SETTLE_MS = 50;

function timestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

/**
 * Reads the reply to `PUT /v1/capacity-groups/{name}`. It is the one admin
 * reply that carries both Latchflo's own time and the state of the group's
 * leases, so the two can be compared without the host's clock.
 */
export function groupLeaseRunway(reply: unknown): LeaseRunway {
  const answeredAt = timestamp(dig(reply, "capacityGroup", "updatedAt"));
  const deferredUntil = timestamp(dig(reply, "rebalance", "deferredUntil"));
  if (Number.isFinite(deferredUntil)) {
    return {
      runwayMs: Number.isFinite(answeredAt) ? Math.max(0, deferredUntil - answeredAt) : null,
      issued: false,
    };
  }

  const pools: unknown = dig(reply, "rebalance", "pools");
  let issuedAt = Number.NaN;
  let expiresAt = Number.NaN;
  for (const pool of Array.isArray(pools) ? pools : []) {
    const issued: unknown = dig(pool, "issued");
    for (const lease of Array.isArray(issued) ? issued : []) {
      const from = timestamp(dig(lease, "issuedAt"));
      const until = timestamp(dig(lease, "expiresAt"));
      if (!Number.isFinite(from) || !Number.isFinite(until)) continue;
      issuedAt = Number.isFinite(issuedAt) ? Math.max(issuedAt, from) : from;
      expiresAt = Number.isFinite(expiresAt) ? Math.max(expiresAt, until) : until;
    }
  }
  if (!Number.isFinite(expiresAt)) return { runwayMs: null, issued: false };
  // A lease is issued at the instant the group was updated. The lease's own
  // stamp stands in when the reply does not carry the group's.
  const from = Number.isFinite(answeredAt) ? answeredAt : issuedAt;
  return { runwayMs: Math.max(0, expiresAt - from), issued: true };
}

/**
 * Compares each member's newest lease. Latchflo issues and renews a group's
 * leases in one step, so in a sound group they end at the same instant. A
 * member whose lease ends first has none from then until the rest expire.
 *
 * A lease that has expired with nothing after it still counts as that pool's
 * newest, so a member that is already without a grant is reported too.
 */
export function groupLeaseSkew(grants: unknown, pools: readonly string[]): GroupLeaseSkew {
  const rows: unknown[] = Array.isArray(grants) ? grants : [];
  const newest = new Map<string, { issuedAt: number; expiresAt: number }>();
  for (const row of rows) {
    const pool = dig(row, "pool");
    if (typeof pool !== "string" || !pools.includes(pool)) continue;
    // A prepared grant is not in force yet, and a superseded one has a
    // successor that is also in the list.
    const lifecycle = dig(row, "lifecycle");
    if (lifecycle !== undefined && lifecycle !== "active" && lifecycle !== "expired") continue;
    const issuedAt = timestamp(dig(row, "issuedAt"));
    const expiresAt = timestamp(dig(row, "expiresAt"));
    if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) continue;
    const seen = newest.get(pool);
    if (seen === undefined || issuedAt > seen.issuedAt) {
      newest.set(pool, { issuedAt, expiresAt });
    } else if (issuedAt === seen.issuedAt && expiresAt > seen.expiresAt) {
      seen.expiresAt = expiresAt;
    }
  }
  if (newest.size === 0) return { reissueAt: null, stranded: [] };

  const reissueAt = Math.max(...[...newest.values()].map((lease) => lease.expiresAt));
  const stranded: StrandedMember[] = [];
  for (const pool of pools) {
    const lease = newest.get(pool);
    if (lease === undefined || lease.expiresAt >= reissueAt) continue;
    stranded.push({
      pool,
      leaseEndsAt: new Date(lease.expiresAt).toISOString(),
      strandedMs: reissueAt - lease.expiresAt,
    });
  }
  return { reissueAt: new Date(reissueAt).toISOString(), stranded };
}

/**
 * Raises a capacity group's pools to the steady lease inside one enrollment
 * lease, then checks the result.
 *
 * It reinstalls the group first. If the group has nothing out, that issues an
 * enrollment lease, with every member still on the enrollment TTL. If it has a
 * lease out, the reply says how long that lease has left.
 *
 * Latchflo does not reissue a lease before it expires, and does not renew one
 * before half its TTL has passed. So the pools are raised in the first half of
 * a lease: with less than half an enrollment lease left, this waits for the
 * lease to run out and reinstalls the group again. Each pool update's rebalance
 * is then deferred, and the next issue finds every member raised.
 *
 * Nothing here can undo a mixed issue, so the grant records are read afterwards
 * and a member left stranded is reported for the caller to wait out.
 */
export async function promoteGroupLeases(
  io: LeasePromotionIo,
  { pools, enrollmentTtlMs, maxHolds = 5 }: LeasePromotionOptions,
): Promise<LeasePromotionReport> {
  const margin = enrollmentTtlMs / 2;
  const holds: LeaseRunway[] = [];
  for (let attempt = 1; attempt <= maxHolds; attempt += 1) {
    const hold = groupLeaseRunway(await io.installGroup());
    holds.push(hold);
    if (hold.runwayMs === null || hold.runwayMs >= margin) break;
    if (attempt < maxHolds) await io.sleep(hold.runwayMs + SETTLE_MS);
  }

  await io.promotePools();

  try {
    return { holds, skew: groupLeaseSkew(await io.listGrants(), pools) };
  } catch (error) {
    return { holds, skew: null, skewError: error instanceof Error ? error.message : String(error) };
  }
}
