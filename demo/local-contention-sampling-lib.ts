/**
 * local-contention-sampling-lib.ts — the samples the local contention runner
 * takes of a managed arm's applied capacity: one observation, the background
 * sampler of a measured run, and the two waits that hold a run back until an
 * arm's grant is usable and its interactive floor is in place.
 */
import type { ProvenanceSample } from "./admission-provenance-lib.ts";
import { sleep } from "./host-process-lib.ts";
import type { ContentionControlPlane, ContentionPoolStats, ControllerDemandClass } from "./local-contention-control-lib.ts";
import { CONTENTION_POLICY } from "./local-contention-lib.ts";
import type { ContentionArm, ManagedContentionArm } from "./local-contention-lib.ts";
import { nominalClassGrant } from "./local-contention-policy-lib.ts";
import type { ClassGrant } from "../types/arm-telemetry.ts";

/** One admission class in a sample: what Tyr enforces for it, and what Latchflo says about its demand. */
export interface ContentionClassSample {
  limits: ClassGrant;
  inFlight: number;
  inFlightTokens: number;
  protectedConcurrentInUse: number;
  borrowedConcurrent: number;
  borrowedInFlightTokens: number;
  admitted: number;
  rejected: number;
  /** Latchflo's demand state for the class, as it was sent. Null for an arm that does not lend. */
  demandState: unknown;
  demandStateSince: unknown;
  demandReceivedAt: unknown;
  recentAdmissions: number;
  recentRejections: number;
  releasedConcurrent: number;
  releasedTokens: number;
  restorationPending: boolean;
}

/** One observation of an arm, as the run keeps it. */
export interface ContentionSample {
  /** When the observation completed, from the start of the arm's measured run. */
  offsetMs: number;
  observationStartedAtMs: number;
  observationCompletedAtMs: number;
  observedAt: string;
  provenanceNextSequence: number | null;
  provenanceDropped: number | null;
  provenanceCaptureFailures: number | null;
  pool: { maxConcurrent: number; tokenBudget: number; inFlight: number; sharedMaxConcurrent: number };
  /** Each admission class, by its id. */
  classes: Record<string, ContentionClassSample>;
}

/** An observation as it is read: the sample, and Tyr's admission-provenance ring beside it. */
export type ContentionObservation = ContentionSample & {
  admissionProvenance: NonNullable<ContentionPoolStats["admissionProvenance"]> | null;
};

/** What the sampler works with: the two readers of the stack, and how often it looks. */
export interface ContentionSamplingOptions extends Pick<ContentionControlPlane, "readPoolStats" | "readControllerDemand"> {
  /** The pause between two samples of a measured run. */
  observeIntervalMs?: number;
  /** The pause between two looks while waiting for a grant or a floor. */
  grantPollMs?: number;
}

/** A sample's classes, as far as their ceilings are read. */
interface SampledCeilings {
  classes?: Record<
    string,
    { limits?: Partial<Pick<ClassGrant, "maxConcurrent" | "maxInFlightTokens">> } | null | undefined
  > | null;
}

/** Applied ceilings equal to nominal on every class. Floors legitimately vary. */
export function ceilingsAreNominal(sample: SampledCeilings | null | undefined): boolean {
  const nominal = nominalClassGrant();
  return Object.entries(nominal).every(([id, expected]) => {
    const applied = sample?.classes?.[id]?.limits;
    return (
      applied !== undefined &&
      applied.maxConcurrent === expected.maxConcurrent &&
      applied.maxInFlightTokens === expected.maxInFlightTokens
    );
  });
}

/** The sampler of a run's managed arms, over the two readers of the stack it is given. */
export function contentionSampling({
  readPoolStats, readControllerDemand, observeIntervalMs = CONTENTION_POLICY.lending.observeIntervalMs, grantPollMs = 250,
}: ContentionSamplingOptions) {
  /**
   * One observation of an arm's applied capacity.
   *
   * Deliberately merges two sources. Tyr's `/stats` is the authority on what the
   * data plane is actually enforcing; Latchflo's demand endpoint is the only
   * place the controller's own intent — what it released, whether a restoration
   * is pending, whether it thinks a class is idle — is visible. A summary built
   * from either alone can describe a lending episode that the other end never
   * agreed happened.
   */
  async function sampleArm(arm: ManagedContentionArm, startedAt: number): Promise<ContentionObservation> {
    const observationStartedAtMs = Date.now();
    const [pool, controller] = await Promise.all([readPoolStats(arm), readControllerDemand(arm)]);
    const observationCompletedAtMs = Date.now();
    const controllerClasses = new Map<string | undefined, ControllerDemandClass | null | undefined>(
      (controller?.classes ?? []).map((entry) => [entry?.admissionClass, entry]),
    );
    const classes = Object.fromEntries(
      Object.entries(pool?.admissionClasses?.classes ?? {}).map(([id, value]): [string, ContentionClassSample] => {
        const demand = controllerClasses.get(id);
        return [
          id,
          {
            limits: {
              protectedConcurrent: Number(value?.limits?.protectedConcurrent ?? 0),
              maxConcurrent: Number(value?.limits?.maxConcurrent ?? 0),
              protectedInFlightTokens: Number(value?.limits?.protectedInFlightTokens ?? 0),
              maxInFlightTokens: Number(value?.limits?.maxInFlightTokens ?? 0),
            },
            inFlight: Number(value?.inFlight ?? 0),
            inFlightTokens: Number(value?.inFlightTokens ?? 0),
            protectedConcurrentInUse: Number(value?.protectedConcurrentInUse ?? 0),
            borrowedConcurrent: Number(value?.borrowedConcurrent ?? 0),
            borrowedInFlightTokens: Number(value?.borrowedInFlightTokens ?? 0),
            admitted: Number(value?.admitted ?? 0),
            rejected: Number(value?.rejected ?? 0),
            demandState: demand?.demand?.state ?? null,
            demandStateSince: demand?.demand?.stateSince ?? demand?.stateSince ?? null,
            demandReceivedAt: demand?.demand?.receivedAt ?? demand?.receivedAt ?? null,
            recentAdmissions: Number(demand?.demand?.recentAdmissions ?? 0),
            recentRejections: Number(demand?.demand?.recentRejections ?? 0),
            releasedConcurrent: Number(demand?.released?.protectedConcurrent ?? 0),
            releasedTokens: Number(demand?.released?.protectedInFlightTokens ?? 0),
            restorationPending: demand?.restorationPending === true,
          },
        ];
      }),
    );
    return {
      offsetMs: +(observationCompletedAtMs - startedAt),
      observationStartedAtMs,
      observationCompletedAtMs,
      observedAt: new Date(observationCompletedAtMs).toISOString(),
      admissionProvenance: pool?.admissionProvenance ?? null,
      provenanceNextSequence:
        Number.isSafeInteger(Number(pool?.admissionProvenance?.nextSequence))
          ? Number(pool.admissionProvenance?.nextSequence)
          : null,
      provenanceDropped:
        Number.isSafeInteger(Number(pool?.admissionProvenance?.dropped))
          ? Number(pool.admissionProvenance?.dropped)
          : null,
      provenanceCaptureFailures:
        Number.isSafeInteger(Number(pool?.admissionProvenance?.captureFailures))
          ? Number(pool.admissionProvenance?.captureFailures)
          : null,
      pool: {
        maxConcurrent: Number(pool?.limits?.maxConcurrent ?? 0),
        tokenBudget: Number(pool?.tokenBudget?.budget ?? 0),
        inFlight: Number(pool?.bulkhead?.inFlight ?? pool?.llm?.inFlight ?? 0),
        sharedMaxConcurrent: Number(pool?.admissionClasses?.shared?.maxConcurrent ?? 0),
      },
      classes,
    };
  }

  /** Background sampler; resolves to the collected series when stopped. */
  function startSampler(arm: ManagedContentionArm, startedAt: number, initialSample: ContentionObservation | null = null) {
    const samples: ContentionSample[] = [];
    const provenanceSamples: ProvenanceSample[] = [];
    const errors: string[] = [];
    let running = true;
    let lastProvenanceFingerprint: string | null = null;

    const append = (raw: ContentionObservation | null) => {
      if (!raw) return;
      const { admissionProvenance, ...sample } = raw;
      samples.push(sample);

      // Tyr's provenance ring is cumulative. Keep the synchronous pre-load
      // baseline plus each sequence/counter change once instead of duplicating
      // the retained ring in every 250 ms capacity sample.
      const evidence = admissionProvenance ?? null;
      const fingerprint = evidence === null
        ? "null"
        : JSON.stringify({
            nextSequence: evidence?.nextSequence ?? null,
            dropped: evidence?.dropped ?? null,
            captureFailures: evidence?.captureFailures ?? null,
            retained: evidence?.retained ?? null,
          });
      if (fingerprint !== lastProvenanceFingerprint) {
        provenanceSamples.push({
          observedAt: raw.observedAt ?? null,
          replicas: [
            {
              port: arm.port,
              [arm.pool]: { admissionProvenance: evidence },
            },
          ],
        });
        lastProvenanceFingerprint = fingerprint;
      }
    };

    append(initialSample);
    const loop = (async () => {
      while (running) {
        try {
          append(await sampleArm(arm, startedAt));
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
        await sleep(observeIntervalMs);
      }
    })();
    return {
      async stop() {
        running = false;
        await loop;
        return { samples, provenanceSamples, errors };
      },
    };
  }

  /**
   * Waits until an arm holds a grant it can actually admit against.
   *
   * Deliberately not "waits for the nominal partition". Under the lending policy
   * the resting state with both classes idle is both floors released, not the
   * nominal split, so demanding nominal here would hang until something happened
   * to make a class demanding — and the thing that would eventually satisfy it is
   * the warm-up traffic, which is exactly what must not be shaped by the
   * precondition.
   *
   * What must hold is that the pool has capacity and that no ceiling has drifted:
   * lending moves floors between classes and may never raise a ceiling. The
   * starting floors are recorded per arm instead of being required, because they
   * are an observation about the control plane rather than a knob this benchmark
   * is entitled to set.
   */
  async function waitForUsableGrant(arm: ManagedContentionArm, timeoutMs = 60_000): Promise<ContentionObservation> {
    const deadline = Date.now() + timeoutMs;
    let last: ContentionObservation | null = null;
    while (Date.now() < deadline) {
      last = await sampleArm(arm, Date.now()).catch(() => null);
      if (last !== null && last.pool.maxConcurrent >= 1 && ceilingsAreNominal(last)) return last;
      await sleep(grantPollMs);
    }
    throw new Error(
      `${arm.id} did not reach a usable grant with nominal ceilings within ${timeoutMs}ms: ` +
        JSON.stringify(last?.classes ?? null),
    );
  }

  /**
   * Establishes a clean measured start state after warm-up.
   *
   * Warm-up intentionally finishes with interactive traffic. The lending arm may
   * have released that floor earlier while interactive was idle, so merely
   * waiting for any usable grant can start the measured trace with
   * `protectedConcurrent: 0`. The experiment claims a nominal protected floor at
   * t=0, therefore measurement does not start until Tyr is actually enforcing it.
   */
  async function waitForInteractiveFloor(
    arm: Readonly<ContentionArm>,
    timeoutMs = 60_000,
  ): Promise<ContentionObservation | null> {
    if (!arm.managed) return null;
    const nominal = nominalClassGrant().interactive;
    const deadline = Date.now() + timeoutMs;
    let last: ContentionObservation | null = null;
    while (Date.now() < deadline) {
      last = await sampleArm(arm, Date.now()).catch(() => null);
      const interactive = last?.classes?.interactive?.limits;
      if (
        last !== null &&
        last.pool.maxConcurrent >= 1 &&
        ceilingsAreNominal(last) &&
        Number(interactive?.protectedConcurrent ?? 0) >= nominal.protectedConcurrent &&
        Number(interactive?.protectedInFlightTokens ?? 0) >= nominal.protectedInFlightTokens
      ) {
        return last;
      }
      await sleep(grantPollMs);
    }
    throw new Error(
      `${arm.id} did not restore the nominal interactive floor before measurement within ${timeoutMs}ms: ` +
        JSON.stringify(last?.classes?.interactive ?? null),
    );
  }

  return { sampleArm, startSampler, waitForUsableGrant, waitForInteractiveFloor };
}
