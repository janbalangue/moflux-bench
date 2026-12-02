import { dig } from "../load/json-lib.ts";

/** The parts of a capacity group that bootstrap reads. A group carries more, and all of it is kept. */
export interface BootstrapSource {
  demandPolicy?: object | null;
  members?: unknown;
}

/**
 * The group to install before measured traffic exists: a copy with its demand
 * policy disabled and no member-level headroom lending. A group with no demand
 * policy, or no group at all, is returned as it is.
 */
export function bootstrapCapacityGroup<Group extends BootstrapSource | null | undefined>(capacityGroup: Group): Group {
  if (capacityGroup === null || capacityGroup === undefined) return capacityGroup;
  const policy = capacityGroup.demandPolicy;
  if (policy === null || policy === undefined) return capacityGroup;

  // Latchflo requires member-level headroom lending to be paired with an
  // enabled demand policy. During bootstrap we deliberately disable measured
  // lending until fresh run-local demand exists, so the bootstrap copy must
  // also omit headroomLending. The original live group is left untouched and
  // is reinstalled by activateDemandAwareLending() once measured traffic is
  // present.
  const live: unknown = capacityGroup.members;
  const members = Array.isArray(live)
    ? Object.freeze(live.map((member: unknown) => {
        if (member === null || typeof member !== "object" || !("headroomLending" in member)) {
          return member;
        }
        const { headroomLending: _headroomLending, ...bootstrapMember } = member;
        return Object.freeze(bootstrapMember);
      }))
    : live;

  return Object.freeze({
    ...capacityGroup,
    ...(members === undefined ? {} : { members }),
    demandPolicy: Object.freeze({ ...policy, enabled: false }),
  });
}

/** Which demand reports count as fresh. */
export interface FreshDemandQuery {
  pool?: string;
  /** Epoch milliseconds. Reports received before this are ignored. */
  sinceMs?: number;
}

/**
 * The first report for `pool` that shows demand and was received at or after
 * `sinceMs`, or null. The controller's reply is read as it arrives, so a list
 * of unknown shape is accepted and comes back as unknown.
 */
export function findFreshDemandReport<Report>(reports: readonly Report[], query?: FreshDemandQuery): Report | null;
export function findFreshDemandReport(reports: unknown, query?: FreshDemandQuery): unknown;
export function findFreshDemandReport(reports: unknown, {
  pool,
  sinceMs,
}: FreshDemandQuery = {}): unknown {
  if (!Array.isArray(reports) || typeof pool !== "string" || typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) {
    return null;
  }
  const rows: unknown[] = reports;
  return rows.find((report) => {
    if (dig(report, "pool") !== pool || dig(report, "hasDemand") !== true) return false;
    const receivedAtMs = Date.parse(String(dig(report, "receivedAt") ?? ""));
    return Number.isFinite(receivedAtMs) && receivedAtMs >= sinceMs;
  }) ?? null;
}
