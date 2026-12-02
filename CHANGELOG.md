# Changelog

## 0.56.2 - 2026-12-01

- Fix a race that ended a demand-aware run with `timed out waiting for one
  simultaneous, usable Tyr grant set after enrollment`. The presenter raised
  the two pools of a capacity group from the enrollment lease to the steady
  lease with one request each. Latchflo reissues a capacity group as a unit,
  gives each pool's lease that pool's own TTL, and rebalances the group on
  every pool update. A pool update that arrives while the group has no
  unexpired lease therefore issues the group at once: the steady lease for the
  pool just raised and the enrollment lease for the other. The short lease
  runs out, and its pool has no grant until the long ones expire.
- On 2026-12-01 this ended a `demo:coordinator:adaptive` ladder at seed 4 of
  its 50 ms rung. `sim-interactive` was raised 73 ms after the enrollment lease
  expired and 34 ms before `sim-batch` was. `sim-batch` got a 2-second lease
  beside four 120-second ones, and `tyr-r4` then had no `sim-batch` grant for
  118 seconds. The presenter waits 45 seconds.
- `demo/lease-promotion-lib.ts` now reinstalls the unchanged capacity group
  before the pools are raised. Latchflo's reply says how long the group's
  lease has left, and a group with nothing out is issued a new enrollment
  lease by that request. The presenter raises both pools together in the first
  half of a lease, where Latchflo neither reissues nor renews it, and waits
  for the next lease when the current one is further along. This can add about
  two seconds to the start of a demand-aware run. Static runs are unchanged:
  their pools are reissued one by one.
- The presenter then reads Latchflo's grant records. If a pool was still left
  on an enrollment lease beside steady ones, it says so and waits for those to
  expire, for up to `--grant-ttl-ms` plus 30 seconds, instead of stopping at
  45 seconds.
- Twenty unit tests cover the library. One replays the failed run's timeline
  on a model of Latchflo's reissue rule, and one reads the failed run's lease
  records. Replayed in process against Latchflo 0.21.0's allocator, the old
  request order issued the failed run's five leases again, to the millisecond,
  and the new order left all five holders on 120-second leases. The presenter
  change has not been run against the licensed stack.
- Fix the evidence catalog check, and the `launchNode` unit test that runs it,
  failing with `published summary missing from catalog:
  coordinator-ladder.json`. The check took every JSON file at the top of
  `results/` for a published summary. The coordinator ladder writes its report
  there, and so does a presenter started by hand, so `npm test` and
  `npm run verify:catalog` failed once either had run. The check has done this
  since it was added in 0.55.0. It now counts a top-level file only when its
  path is reviewed evidence, which is the rule `verify:publication` already
  applies. `verify:publication` still reports generated JSON left in
  `results/`.
- No measurement, summary field, pin or published evidence changed.

## 0.56.1 - 2026-12-01

- Fix a race that ended a run with `Demo failed: kill EPERM`. To tell whether
  a host process it started is gone, the presenter probes that process's
  group. macOS answers `EPERM`, not `ESRCH`, for a group whose processes have
  all exited and are waiting to be collected, and the probe raised that as a
  failure. A child is in that state between its exit and the next turn of the
  presenter's event loop. `demo/host-process-lib.ts` now reads `EPERM` as
  "nothing in this group is running", and `terminateHostChild` waits for the
  child's exit to be recorded before it resolves.
- The probe has had this gap since 0.51.0. On 2026-12-01 it ended a
  `demo:coordinator:adaptive` ladder at seed 1 of its 0 ms rung. In a loop
  that stops six `sleep` processes at a time, the 0.56.0 library raised
  `EPERM` in 158 of 300 rounds on Node.js 24.18.0. The fixed library raised
  none in 300 rounds on 24.18.0 or on 24.22.1, and every child's exit was
  recorded when the stop returned.
- Two unit tests cover it. One stops a child that has exited and has not been
  collected, which fails on macOS without the fix. The other gives the probe
  `EPERM`, and then an error that must still be raised, on any platform.
- No measurement, summary field, pin or published evidence changed.

## 0.56.0 - 2026-12-01

- Pin licensed benchmark runs, including vLLM, to Tyr 0.36.1 and Latchflo
  0.21.0. async-bulkhead-llm is now 3.19.1, which Tyr 0.36.1 adopted.
  async-bulkhead-ts remains 1.0.1: Tyr 0.36.1 still vendors it, although 1.0.2
  exists. vLLM remains 0.18.0. `demo:prepare` migrates standard local image
  tags and preserves custom registry references.
- No Tyr configuration, schema, route or metric name changed, and Latchflo
  0.21.0 has no SQLite schema or agent protocol change. The 16 Tyr configs
  under `demo/` pass `tyr validate` on the 0.36.1 build.
- Tyr 0.36.0 changes no admission behavior. It is the first Tyr release with a
  published container image. The pinned default is still the local tag
  `tyr-admission-controller:0.36.1`, and building it from source now needs
  BuildKit, Docker's default builder.
- Tyr 0.36.1 admits requests that reach a pool in the same tick under a
  class's `protectedConcurrent` floor when capacity covers them. Tyr 0.35.0
  could refuse one of them with `429 concurrency_limit`. The admission-class
  and restoration arms, the Ollama and vLLM experiments and the live OpenAI
  overload comparison set such floors, so their concurrency rejections are not
  comparable with Tyr 0.35.0 runs. The paired sweep, lending, headroom and
  coordinator-ladder pools have no admission classes.
- On Tyr 0.36.1 a request that finds a free slot is decided when it is made.
  A limits update applied later in the same tick no longer changes its outcome
  or the revision in `x-admission-revision` and in its provenance event; Tyr
  0.35.0 decided such a request after the update. A provenance event's
  `limits` are those of the revision that admitted the request. The
  handoff-ordering proof reads that revision's grant from the event, and the
  burst-recovery readiness gate reads the batch floor in its `limits`. Neither
  needed a change.
- Tyr 0.36.1 ends `tyr_admission_queue_wait_seconds` when the slot is granted.
  The reservation made in that step and the resumption of the request now
  count toward `tyr_admission_decision_seconds`. For a request that does not
  queue, one microtask hop moved from the first histogram to the second. The
  decision and queue-wait means in a MoFlux arm's summary, which the
  coordinator ladder fits against distance, are not comparable with Tyr 0.35.0
  runs.
- The admission-timing `framing` in a new arm summary and in a new ladder
  report, and the note the ladder prints, no longer call Tyr's decision work
  synchronous. Neither does the coordinator-distance guide. Tyr 0.36.1's own
  description dropped the word. Saved summaries keep the text they have.
- Latchflo 0.21.0 adds optional PostgreSQL persistence, selected with
  `LATCHFLO_POSTGRES_URL`. No benchmark stack sets it, so every command still
  runs the controller on its SQLite file, and no run has used PostgreSQL.
- Latchflo 0.21.0 adds `GET /v1/events?after=<id>`, which returns the events
  after an id, oldest first. No command uses it. Each still reads the
  newest-1,000 page of `/v1/events`, which is unchanged, so events older than
  that page are still not read.
- Latchflo 0.21.0 lets a restarted controller adopt its predecessor's leases
  on the holders' first polls. No benchmark command restarts the controller,
  so no run measures that. 0.21.0 also refuses a string that contains a NUL
  character, and a pool, capacity-group or agent-instance name longer than 255
  characters. The harness sends neither.
- Saved evidence retains its original runtime metadata. Compare new
  0.36.1/0.21.0 runs with 0.35.0/0.20.1 runs as separate runtime cohorts.
  Latchflo 0.21.0's packaged compatibility suite runs Tyr 0.35.0, and neither
  release records a run of the two new versions together. No run has been made
  on the new pins.

## 0.55.0 - 2026-12-01

- Start moving the harness to TypeScript. Everything under `load/`, `sim/` and
  `arms/` is converted, along with `scripts/verify`, `scripts/aggregate`,
  `scripts/evidence-catalog`, `.check-batch-retries`, 39 `demo/` libraries,
  `demo/burst-clock-probe`, `demo/queue-policy`, 42 `demo/` verify scripts and
  18 of the `demo/` scripts that run or analyze an experiment: 128 modules in
  all. Node runs the `.ts` files directly, so there is still no build step and
  no runtime dependency. The other 9 modules are still JavaScript and import
  the converted ones by their new names.
- The converted `demo/` libraries are `admission-boundary-lib`,
  `admission-provenance-lib`, `admission-timing-lib`, `arm-health-lib`,
  `backend-availability-lib`, `burst-clock-lib`, `burst-host-preflight-lib`,
  `burst-recovery-diagnostics-lib`, `burst-recovery-lib`,
  `burst-recovery-run-lib`, `burst-runtime-lib`, `burst-v4-analysis-lib`,
  `capacity-lib`, `control-arm-lib`, `coordination-lib`,
  `demand-bootstrap-lib`, `diagnostics-lib`, `env-lib`, `evidence-paths-lib`,
  `handoff-lineage-lib`, `headroom-compare-lib`, `host-process-lib`,
  `identity-fixture-lib`, `lending-evidence-lib`, `lending-lib`,
  `local-contention-lib`, `local-inference-lib`, `openai-api-lib`,
  `openai-overload-lib`, `publish-evidence-lib`, `restoration-contract-lib`,
  `restoration-enforceability-lib`, `run-cancellation-lib`,
  `runtime-image-lib`, `seed-sweep-lib`, `tenant-fairness-lib`, `version-lib`,
  `vllm-contention-lib` and `vllm-reporting-lib`. All but `arm-health-lib`,
  which was converted first, were run side by side with their JavaScript
  versions on the same inputs, malformed ones included, and so was the clock
  probe. They gave the same results, apart from the four messages described
  below.
- `lending-evidence-lib`, `seed-sweep-lib` and `headroom-compare-lib` were
  compared on more than hand-written cases: the 92 calls the five verify
  scripts make to their pure functions, 94,224 copies of those calls with a
  field deleted, nulled or given another type, and calls rebuilt from the
  evidence under `results/` (24 sweeps from their arm files, 352 arm
  summaries, 105 lending records and 4 headroom comparisons). All 98,421
  outcomes were the same in both versions, thrown errors and the order of
  fields included. Rebuilt in TypeScript, the 14 sweeps saved at schema
  version 10 and the 4 comparisons have every field their saved files hold
  of them, with the same values, apart from `generatedAt`.
- `vllm-contention-lib` was compared the same way: the 552 calls recorded
  from five verify scripts, their child processes and a dry run, 202,854
  mutated copies, about 2,400 direct cases, and calls rebuilt from 56 saved
  summaries (152 seed rows, and the raw telemetry files of 470 arms). All
  208,020 outcomes were the same in both versions. Recomputed in
  TypeScript from the saved rows and raw samples, the contention and
  backend-availability summaries at reporting version 2 come out as saved:
  all 90 seed proofs, 90 arm comparisons and 24 sweep proofs, the engine
  telemetry of 386 arms, and the process and host-pressure summaries of all
  470 arms and the managed-recovery summaries of all 248 managed ones.
- `admission-boundary-lib`, `burst-recovery-lib` and `burst-recovery-run-lib`
  were compared the same way: the 244 distinct calls recorded from two verify
  scripts and their child processes, 98,600 mutated copies, about 1,900
  direct cases, and calls rebuilt from saved evidence. All 101,650 outcomes
  were the same in both versions. The rebuilt calls read the 15 burst-recovery
  runs kept locally under `results/runs/` and their 32 trials, change one
  field at a time in four of those trials, and classify the return window of
  180 saved arm runs from their raw files. Read back in TypeScript, 8 of the
  15 runs equal their saved summaries, 5 of the 6 burst-recovery-v4 runs
  among them. The sixth was interrupted and differs only in the `error` and
  `proof` the runner wrote when it stopped. The other six are pilots of
  earlier protocols, saved by earlier versions of the analysis. Each of the 14
  burst-recovery-v4 trials that saved the analysis taken while it ran gets
  the same verdict when it is read back, gate by gate. The two differ only in
  what the clock gate saw of the scheduler's log, which grew by about ten rows
  after the live analysis was taken.
  `burst-recovery-diagnostics-lib` was in the same comparison: it now reads
  a request's admission record as Tyr sent it, so its `BurstSetupRequest`
  takes the record without describing it.
- `local-contention-lib` reads its profile from the environment once, when
  it loads, so it was compared once under each of its two profiles: the 132
  distinct calls recorded from eight verify scripts, their child processes
  and four dry runs, 46,620 mutated copies, about 4,700 direct cases, and
  calls rebuilt from saved evidence. All 53,469 outcomes were the same in
  both versions under each profile. The rebuilt calls recompute every
  analysis of the three published local-contention sweeps from their raw
  files (15 seeds, 45 arm runs, 30 of them managed), replay the handoff check
  on events rebuilt from 21 saved handoff timelines, which all get their
  saved status, and recompute what the vLLM runner takes from this library
  for 324 arm runs in 21 saved vLLM run directories, most of them kept
  locally under `results/runs/`. Recomputed under its own profile, the sweep
  written at 0.36.0 has its saved capacity invariants, lending episodes, arm
  comparisons, seed proofs, sweep proof and aggregates. For the vLLM runs,
  all 324 class summaries, 162 lending summaries and 162 window digests come
  out as saved, and so do the 84 demand-return timelines written at 0.47.1 or
  later. The rest were written by earlier versions of the analysis.
- 37 `demo/` verify scripts and `demo/queue-policy` are converted: every
  verify script of at most 600 lines except `verify-full-stack-bootstrap` and
  `verify-telemetry-relay`, which import `demo/telemetry-relay-lib.mjs` and
  wait for it. `npm run verify` runs them under their new names and prints the
  same 57 checks. Five needed no change but the name. Each was run twice as
  JavaScript and twice as TypeScript with every call it makes to a library
  and every assertion recorded, about 3,500 in a run. The TypeScript runs make
  the same calls and assertions in the same order and print the same 414
  lines, apart from two elapsed times. Of the 3,185 entries compared in
  order, 3,062 have the same arguments and outcome, 119 carry a value that
  differs from run to run (a time, a port, a temporary path), and 4 assert on
  the text of `demo/present.mjs`, which now names two renamed files.
  `verify-membership` asserts inside request handlers, so its entries were
  compared without order. `queue-policy` gives the same queue size as its
  original for 19 names, among them names it has no entry for and names every
  object has.
- Five longer verify scripts are converted too, and split so that no file is
  longer than 600 lines. Each keeps its name and runs its parts in the order
  the checks ran before. They were recorded and compared the same way: of the
  39,349 calls and assertions of a JavaScript run, 39,330 are identical and 19
  carry a value that differs from run to run (a temporary path, a new token,
  the output of a child process), and the 134 lines the scripts print are the
  same. `verify-presenter` (697 lines) is not converted: it imports
  `demo/telemetry-relay-lib.mjs`, like the two scripts named above. The five:
  - `verify-burst-recovery` (was 615 lines) with
    `verify-burst-recovery-fixtures`, which builds the trial the checks
    analyze and damage.
  - `verify-restoration-enforceability` (746) keeps the checks of what is
    configured: the version gates, the contracts, the unlent slices, the
    capacity group and the tenant-fairness class policies.
    `verify-restoration-enforceability-evidence` has the checks of what Tyr
    and Latchflo recorded, the deadline's cost, the verdict and the roll-up
    across seeds.
  - `verify-lending` (1,096) keeps the client-side lending metrics and the
    capacity-group contract. `verify-lending-handoff` has the controller's
    proof of lending and of the restoration handoff.
    `verify-lending-lineage` has the headroom proof and the two grant-lineage
    regressions.
  - `verify-vllm-contention` (1,263) keeps the arms, the workloads, the pool
    definitions, the arm order, the telemetry of the engine, the GPU, the
    process tree and the host, and the managed arm's recovery.
    `verify-vllm-contention-proof` has what makes a seed valid evidence on
    CUDA and on Metal. `verify-vllm-contention-profiles` has the long-context
    workload, the two policy profiles that run on it and the sweep proof.
    `verify-vllm-contention-runner` has the Compose files, the runner's source
    and dry runs, and the request the load generator sends to vLLM.
  - `verify-local-contention` (2,321) keeps the locality guard, the arm
    configuration, the trace and the arm order. Its six parts, in the order
    they run: `verify-local-contention-capacity` (the capacity invariants,
    and no new borrowing once protected demand returns),
    `verify-local-contention-lending` (lending episodes, when a lent floor
    has to be restored, and the demand-return timeline),
    `verify-local-contention-handoff` (handoff safety),
    `verify-local-contention-metrics` (percentiles and class summaries),
    `verify-local-contention-proof` (the seed and sweep proofs) and
    `verify-local-contention-runner` (the credentials of a long sweep, the
    publication of its evidence and the command line).
- A converted verify script reads a value that may be absent in one of three
  ways. A single read uses `?.`. A comparison or a sum on a number that may be
  null wraps it in `Number()`, which gives null the zero JavaScript gave it.
  One comparison in `verify-local-contention` first tests that its number is
  not undefined. The answer is the same: false for a missing number.
  Several reads of the same value follow an assertion that it is there, and
  25 such assertions were added. A value that is missing now fails the
  assertion that reads it. Before, it stopped the script with a `TypeError`.
  The check fails either way. What a script reads back with `JSON.parse`, and
  the chunks it reads from a stream, are still untyped.
- Five verify scripts changed in more than their types:
  - `verify-seed-sweep` would have passed 600 lines with its fixture typed.
    The function that builds an arm moved, unchanged, to
    `demo/verify-seed-sweep-fixtures.ts`, beside the types of what the checks
    add to an arm. The script now builds an adaptive arm's capacity and
    lending as two constants and spreads them into a copy of the arm, where it
    assigned them to the copy before. The arms it gives the library are the
    same.
  - The stand-in probe in `verify-burst-clock` gives a failed sample its host
    readings, as the real probe does and as `ClockProbeRow` requires. Before,
    a failed sample was only an id and an error. The runtime reads nothing but
    the error of the samples it waits out. The comparison above leaves the
    stand-in's clock reads out for this reason.
  - `verify-burst-recovery` reads what a gate observed by its path, as in
    `seen(gate, "managed", "reasons")`, where it read a property before: the
    library does not type a gate's observation. The values it asserts on are
    the same.
  - `verify-lending` names the input of one handoff run before it passes it
    to `summarizeControllerLending`. The input carries what the sampler saves
    beside the fields the summary reads, and is the same as before.
  - `verify-vllm-contention` reads the port of its stand-in engine once,
    after the assertion that the server has an address. Before, the function
    that starts the load generator read it from the address each time.
- Eight library types changed so that these scripts type-check as they are.
  None changes what runs. An engine event's `clockErrorMs` may be missing or
  null in `BackendEvent`: `backendAvailabilityEpisode` already reports that as
  `engine_event_clock_missing`, and the burst-recovery clock gate counts it as
  a reading that is not finite. `burstV4Setup` and a burst trial's load
  summary take the setup checkpoint's `status` and `observations`
  (`SetupCheckpoint`), which is all they read of it. A Latchflo restoration
  episode may carry the flat `restorationSloMs` and `sloViolatedAt` fields
  that 0.15.0 kept, which are not read, and a restoration ladder's row may
  carry its `seed`. The batch class of a `SweepArmSummary` may leave out
  `retryAmplification`, which no sweep reads. A saved proof row's
  `batchSuccess` may be null in `headroom-compare-lib`. `DemoEnvResult` says
  that a newly created file has no `updated` flag, and `LocalChatBody` that an
  Ollama request has neither `max_completion_tokens` nor `reasoning_effort`.
  Four more name fields that the fixtures of the two contention scripts
  carry, as saved files do, and that the analysis does not read: the `atMs`
  of a host telemetry sample in `vllm-host-telemetry-lib`, a completed
  request's `completedAtMs`, the `controllerEpoch` of a rejection's grant,
  and the `requestId`, `class` and `ageMs` of a request the drain gave up on.
  Four more changed for the runner scripts described next. A burst trial read
  back from a run always has an analysis (`ReadBurstTrial` in
  `burst-recovery-run-lib`), so the two burst scripts read it unguarded as
  before. A compare summary's interpretation may list `inconclusiveReasons`, a
  saved vLLM summary has a `benchmark` and a `generatedAt`, and a phase of
  saved engine telemetry has the `fromMs` it starts at.
- Ten `demo/` scripts that run or analyze an experiment are converted:
  `admission-boundary-analysis`, `burst-recovery`, `burst-recovery-analysis`,
  `ensure-env`, `headroom-compare`, `local-inference`, `membership`,
  `openai-overload-sweep`, `publish-evidence` and `reanalyze-vllm-reporting`.
  None passes 600 lines, so none is split, and `ensure-env` changed in nothing
  but its name. Each was run through offline scenarios as JavaScript and as
  TypeScript, 158 in all: wrong arguments, dry runs, refusals to write, and
  whole runs with a stand-in for what the script would otherwise start (a seed
  sweep, a live seed, a burst trial, a model server). The stand-ins hand back
  saved runs, so both versions computed real results: headroom comparisons
  from three pairs of saved sweeps, an overload sweep's summary from the eight
  published seeds, the analyses of the 15 burst-recovery runs kept locally,
  and six reporting reanalyses. No saved pair of sweeps is a valid input to
  the boundary analysis, so it ran on a relabeled copy of one. In every
  scenario the exit code, the printed lines and each file written are the
  same. What differs is the script's extension where it names itself, and the
  engine's report of an uncaught error, which quotes the file. The eight
  verify scripts that start or read these scripts were recorded before and
  after as well: of 38,803 calls and assertions, 38,656 are identical, 75
  carry a value that differs from run to run, 5 read the source of
  `headroom-compare`, and 3 read a child's uncaught error report. Those 3 are
  identical when the originals are replayed with file names and stack frames
  left out of the comparison. What changed in the scripts beyond types:
  - `publish-evidence` is named with its new extension in two refusals of
    `evidence-paths-lib` and in the promotion hint `demo/seed-sweep.ts`
    prints. `admission-boundary-analysis`, `burst-recovery-analysis` and
    `reanalyze-vllm-reporting` name themselves the same way in their usage
    lines.
  - `admission-boundary-analysis` reads the two summaries one after the
    other, in the order it mapped over their paths before. A manipulation
    check that lists no seeds still stops the report with a `TypeError`. Its
    message now says what is missing.
  - `reanalyze-vllm-reporting` holds the recomputed borrow accounting in a
    constant, assigns it to the arm and compares it. Before, it assigned it
    and read it back from the arm.
  - `openai-overload-sweep` starts its output paths as empty strings where
    they were `null`. Only a live sweep reads them, after it has set them.
  - `membership` tests a routing topology in a type guard. The test is the
    same: a revision that is a safe integer, and a list of members.
  - `burst-recovery` and `burst-recovery-analysis` read a caught error's
    message through `dig`, and `membership` reads the agent token and the
    topology of a response the same way. Each gives the value the property
    read gave. `burst-recovery` wraps two option reads in `String()`. Both
    are always strings.
  - `publish-evidence` joins the new-layout path only when `--experiment` and
    `--profile` are both given. It has already refused one without the other.
- Four more of those scripts each passed 600 lines, and are converted and
  split: `coordinator-ladder`, `openai-live`, `seed-sweep` and `run-demo`. Each
  keeps its name, its arguments and what it prints and writes:
  - `demo/coordinator-ladder.ts` (was 659 lines, now 457) with
    `coordinator-ladder-lib`: the reading of each seed's arm files, the
    regrouping of rungs by seed, the report written after every rung, and what
    is printed about the finished report. Running a rung and checking what it
    wrote stay in the script.
  - `demo/openai-live.ts` (was 690, now 551) with `openai-live-lib`: the
    prompt, the conservative spend estimate, the stream reader and the per-arm
    summary.
  - `demo/seed-sweep.ts` (was 725, now 530) with `seed-sweep-report-lib`: the
    tables a sweep prints about its summary.
  - `demo/run-demo.ts` (was 781, now 558) with `support-stack-lib`, which
    starts the support stack, waits for each service, opens the dashboard,
    marks the Grafana timeline and clears the Redis arm's keys, and
    `run-demo-report-lib`, which prints an arm's report and builds the closing
    comparison.

  The four were run through 138 offline scenarios as JavaScript and as
  TypeScript. The ladder ran from a copy of the repository's layout, with a
  stand-in sweep that hands back saved sweeps, so both versions fitted real
  ladders and wrote 32 reports. The sweep ran with a stand-in presenter that
  hands back saved seeds, some of them damaged to reach each refusal. The live
  comparison ran against stand-in endpoints with a made-up key. The
  walkthrough ran the real simulator, replicas and load generator against a
  logging `docker` and browser and a stand-in relay, Prometheus and Grafana.
  In every scenario the exit code, the printed lines, each file written and
  what the stand-ins were sent are the same. What differs is the script's
  extension where it names itself, the engine's report of an uncaught error,
  and, in the scenarios that measure something live, ports and measured
  numbers. The functions that moved were also run side by side with the
  originals on the same inputs: 243 cases for the live comparison's, 307 for
  the sweep's tables (the 23 sweep summaries kept locally among them), 4,392
  for the ladder's report (the 32 written reports, each rebuilt from its own
  content, after every rung and with one part changed at a time) and 8,807
  for the walkthrough's (861 saved load summaries, and 23 states of the
  services, `docker` and the browser). All gave the same results. The six
  verify scripts that start or read these scripts were recorded before and
  after: of 384 calls and assertions, 349 are identical, 33 carry a value that
  differs from run to run, and 2 read a child's uncaught error report, which
  is identical when the original is replayed with file names and stack frames
  left out. What changed beyond types:
  - `buildSweepSummary` adds the progressive configuration to the token
    accounting with `Object.assign`, where it spread the metrics into a new
    object. The keys and their order are the same.
  - The ladder holds the runtime and the percentile scope of the rungs read
    so far as `undefined` until a rung sets them, where they were `null`. Its
    report still writes `null`. The script takes the report's `generatedAt`
    and passes it in.
  - `run-demo` parses the simulator's statistics from the response text,
    which gives the value `response.json()` gave, and adds the simulator's
    counters and the admission cost to an arm's summary with
    `Object.assign`, in the same order. A class that completed nothing still
    prints `0.0s`. The command that opens the dashboard is chosen in a
    function, by the same rules, and `flushRedis` takes its client as an
    argument, by default the one it created before.
  - `openai-live` tests its pricing once and binds the result, and converts
    with `Number()` two costs it has just tested as finite.

  The scenarios also showed a fault in the ladder that the JavaScript version
  had too. The next entry fixes it.
- Fix `coordinator-ladder`, which stopped at the first rung of any sweep
  written since 0.42.0 with "reported rolling-window percentiles, not run like
  the arms before it". A seed's run lists its trace and its comparisons beside
  its arms, and the ladder read every listed file as an arm's summary. The
  other files say nothing about what their percentiles cover, which the scope
  check added in 0.42.0 takes for the rolling window. The ladder now reads
  only the files of the arms the sweep aggregated. The loop that reads them
  is `readSeedArms` in `coordinator-ladder-lib`. For a sweep the ladder could
  already read, the report is the same. Two refusals are gone with the files
  that caused them: a listed trace or comparison that is missing no longer
  stops a rung, and an arm that ran on only some seeds, which was never
  fitted, is no longer checked for its rung. Of the 45 ladder scenarios
  above, 43 still match the JavaScript version. The two that pinned the
  failure now run to the end, with the report the same rungs give when every
  listed file is marked with the scope by hand. On the 20 sweeps kept locally
  the arms' readings are the earlier loop's, and the scope check now accepts
  the 12 written since 0.42.0. Seven unit tests cover the reading, and six of
  them fail without the fix. No verify script runs the ladder, so
  `npm run verify` prints what it printed before.
- `tenant-fairness` (1,085 lines) is converted and split the same way. The
  script, now 373 lines, keeps its arguments, the workload, the load generator
  it starts and the run of a seed. Four libraries hold the rest, each given
  the addresses and the state it used to read from the script:
  - `tenant-fairness-prerequisites-lib`: the env file, Docker, OpenSSL and the
    two images, each built from a source tree or pulled when it is missing.
  - `tenant-fairness-fleet-lib`: the simulator's identity, Latchflo's pools
    and agents, each replica's statistics, the check that the fleet is usable
    and the bootstrap for a seed.
  - `tenant-fairness-observation-lib`: the adaptive arm's lending samples, the
    waits for the noisy floor to be lent and to come back, the class handoff
    and the restoration ladder's evidence.
  - `tenant-fairness-run-lib`: the seeds, the lines a seed prints and the
    sweep's summary.

  The runner starts Docker, Latchflo, four Tyr replicas and a simulator, so it
  was compared from a copy of the repository's layout, with a `docker` that
  only logs, stand-ins for Latchflo and the replicas on the addresses the
  script has fixed, and a stand-in load generator that writes the arm
  summaries of a tenant-fairness run kept locally. The stand-in fleet replays
  that run's class grants, lending samples and handoff. 47 scenarios ran as
  JavaScript and as TypeScript: wrong arguments, every prerequisite check by
  way of `--doctor`, and 14 runs against the fleet (one seed and two, the
  ladder, a proof that passes and one that fails, a floor that comes back late
  and one that never does, a policy that drifts between seeds, and each step
  of the bootstrap failing). In every scenario the exit code, the printed
  lines, the files written, the commands given to `docker`, the arguments
  given to the load generator and the requests made of the fleet are the
  same. Values that follow the clock are compared by name and not by value.
  The functions that moved were also run side by side with the originals, in
  270 cases. All gave the same results but two, which are the first change
  listed below, and the summary of the saved run is rebuilt from its own rows.
  `demo/verify-tenant-fairness.ts` and the publication check read the script
  and its four libraries as one text, and the verify script's pattern for the
  bootstrap allows the parameter's type. It makes the same 151 calls and
  assertions. What changed beyond types:
  - `jsonRequest` returns `null` for an answer that is not JSON, where it
    returned the answer's text. No caller read such a body. The error for a
    refused status still quotes the text.
  - The fleet and the observation take Latchflo's address, the replicas'
    ports and their time limits as options. The script passes the addresses
    it had fixed and leaves the limits at the values it had, so the unit
    tests can use stand-ins on other ports and shorter waits.
  - Tyr's statistics and the simulator's identity are parsed from the
    response text, which gives the value `response.json()` gave.
  - An arm's load summary gets its `tenantWorkloads` and `runtime` with
    `Object.assign`, and the sweep's summary its `scenarioId`, in the same
    order as before.
  - The identity fixture is bound to a constant once it has started. The
    fleet still asks it for the operator's token before every request.
- `openai-overload` (1,627 lines) is converted and split the same way. The
  script, now 547 lines, keeps its arguments, the spend guard, the stack it
  manages for the MoFlux arm and the three runs it can make: the comparison,
  the sustained calibration and the legacy burst calibration. Six libraries
  hold the rest, each given the sender, the addresses and the settings it
  used to read from the script:
  - `openai-overload-provider-lib`: one request, from the headers it is sent
    with to the record kept of it.
  - `openai-overload-recovery-lib`: the provider's rate limits as a response
    reports them, and the wait for them to recover before an arm or a stage.
  - `openai-overload-calibration-lib`: the sustained calibration's options,
    its plan, a paced stage, what counts as pressure, and its summaries.
  - `openai-overload-burst-lib`: the same for the legacy burst calibration.
  - `openai-overload-compare-lib`: the comparison's options, its plan, one
    arm's replay of the trace, and the summary with its verdict.
  - `openai-overload-stack-lib`: the identity tokens Tyr is given, the JWKS
    server, and the wait for Tyr to be ready.

  The runner calls a paid API and starts Docker, so it was compared from a
  copy of the repository's layout with neither in reach: stand-ins for the
  provider and for Tyr on this machine, which answer by rule and never by
  timing; a made-up API key, in an environment built for the run; a preload
  that ends the script if it asks any other machine for anything; and a
  `docker` that only logs. 197 scenarios ran as JavaScript and as TypeScript:
  88 refusals of an option, 20 dry runs, 23 comparisons (clean, conclusive,
  and with every kind of provider, stream, transport and gateway failure), 17
  of the rate-limit gate, 24 of the stack the script manages (a missing
  Docker, a missing or built image, a busy port, a Tyr that is slow or never
  ready), 18 sustained calibrations and 7 bursts. In every scenario the exit
  code, the printed lines, the files written, the commands given to `docker`
  and the requests the stand-ins received are the same. Values that follow
  the clock are compared by name and not by value. The functions that moved
  were also run side by side with the originals, in 2,085 cases, and all gave
  the same results. `demo/verify-openai-overload.ts` makes the same 358 calls
  and assertions. What changed beyond types:
  - The shapes the OpenAI modules share are declared once, in
    `types/openai.ts`: a price, a trace entry, a request's record, a summary
    of records, the rate limits and the recovery gate. `TokenPricing` had
    been declared in both `openai-overload-lib` and `openai-live-lib`.
  - The sender is given the project and the organization when the script
    starts, where every request read them from the environment.
  - A frame of a streamed response is read with `dig`, which gives what the
    optional chain gave, also for a frame that is not an object.
  - The spend guard of the three modes is one function in the script, and
    the comparison's two warnings are returned by the check that printed
    them. The script prints them where they were printed.
  - `startJwksServer` takes the address to listen on, `waitForTyr` its poll
    interval and the recovery wait its `sleep`. The script leaves each at the
    value it had. The unit tests listen on loopback only and wait for
    nothing they can avoid.
  - The script brings the stack up when it has an identity and the stack is
    its to manage, which is when the MoFlux arm runs.
  - A summary is built by a function that is given the time, and the script
    reads the clock where the summary was built.
- `local-contention` (1,682 lines) is converted and split the same way, and
  `local-contention-unlent`, which selects a profile and loads it, changed in
  nothing but the name it loads. The script, now 567 lines, keeps its
  arguments, the locality guard, the plan, the stack it starts with Compose,
  the load generator it starts and the loop over seeds and arms. Five
  libraries hold the rest, each given the addresses, the tokens and the
  settings it used to read from the script:
  - `local-contention-control-lib`: the model pull, Latchflo's pools, agents
    and demand status, each Tyr's statistics, and the control-plane evidence
    of one arm's run.
  - `local-contention-sampling-lib`: one sample of a managed arm, the sampler
    of a measured run, and the waits for a usable grant and for the
    interactive floor.
  - `local-contention-warmup-lib`: the warm-up requests sent before an arm is
    measured, and the diagnostic of one that fails.
  - `local-contention-run-lib`: the seeds and arms of a run, the load
    generator's arguments, an arm's entry in a seed's row, a managed arm's
    evidence, and the lines printed about an arm and about a seed.
  - `local-contention-summary-lib`: the sweep's summary and the table printed
    under it.

  The runner starts Docker, Ollama, Latchflo and two Tyrs, so it was compared
  from a copy of the repository's layout, with a `docker` that only logs,
  stand-ins for Ollama, Latchflo and the two Tyrs on the addresses the script
  has fixed, and a stand-in load generator that writes the arm summaries of a
  published sweep. The stand-ins replay that sweep's capacity samples, demand
  states and handoffs, one state a poll, so what they answer does not depend
  on timing. 70 scenarios ran as JavaScript and as TypeScript, the unlent
  profile's among them: 22 refusals of an option, a profile or an output
  directory, 12 dry runs, 8 runs of `--doctor`, and 28 runs. Seven of the runs
  reach the end: one seed and two, each profile, a warm-up that is retried, a
  direct arm whose drain is censored, a proof that fails, and an event log
  that is cut short. The other 21 stop where a step fails: a missing image,
  token or Docker, Compose, the pull, a pool, an agent, a rebalance, a busy
  port, the load generator, a warm-up. In every scenario the exit code, the
  printed lines, the files written, the commands given to `docker`, the
  arguments given to the load generator and the requests the stand-ins
  received are the same. Values that follow the clock are compared by name
  and not by value. The functions that moved were also run side by side with
  the originals, in 3,768 cases, with `fetch` answered from a table and the
  clock mocked, so that a 60-second wait is compared poll for poll. The
  inputs include the samples, load summaries and rows of the three published
  sweeps, and 400 damaged copies of what a Tyr and Latchflo answer. All gave
  the same results but 30, which are the first change listed below.
  `demo/verify-local-contention.ts`, `demo/verify-local-contention-unlent.ts`
  and the publication check read the script and its five libraries as one
  text. The two verify scripts make the same 681 calls and assertions, 12 of
  them with a message that now says "and its libraries". What changed beyond
  types:
  - `jsonRequest` returns `null` for an answer that is not JSON, where it
    returned the answer's text, as in `tenant-fairness`. No caller read such
    a body.
  - The libraries take Latchflo's and Ollama's addresses, the tokens, the
    managed arms, the model, and their pauses and time limits as options. The
    script passes what it had fixed and leaves each pause and limit at the
    value it had, so the unit tests can use stand-ins on other ports and
    shorter waits.
  - Tyr's statistics are parsed from the response text, which gives the
    value `response.json()` gave.
  - The script reads its options in a function that prints the error and
    ends the process, as the `try` around them did.
  - The identity fixture is bound to a constant once it has started, and the
    warm-up and the load generator's arguments are given it. Each still
    reads a token from it at the moment it is needed.
  - The summary is built by a function that is given the time, this
    repository's version and Node's, and the script reads them where the
    summary was built. `scenarioId` is still its last field.
  - An arm is typed as a direct arm or a managed one (`ContentionArm`), so
    that a managed arm's pool is a string where it is read, and a workload
    has a type (`ContentionWorkload`). `local-contention-lib` declares them.
    Its code is unchanged, and an unknown profile is now reported from a
    later line of it.
  - The check that no diagnostic carries a bearer token, in
    `verify-local-contention-runner`, allows any indentation, because the
    request it guards now sits one level deeper, in a library.
- Three scripts were split so that no TypeScript file is longer than 600 lines.
  Each is now a short file that reads as the run from top to bottom, with its
  libraries beside it:
  - `load/loadgen.ts` (was 1,763 lines, now 197) with `loadgen-config-lib`,
    `run-state-lib`, `request-lib`, `request-body-lib`, `stream-lib`,
    `admission-lib`, `metrics-lib`, `drain-lib` and `summary-lib`.
  - `sim/provider-sim.ts` (was 760 lines, now 237) with `pool-lib`,
    `sampling-lib`, `usl-lib`, `sim-config-lib` and `sim-metrics-lib`.
  - `arms/replica.ts` (was 561 lines, now 218) with `admission-policy-lib`,
    `replica-config-lib` and `replica-metrics-lib`.
- Four `demo/` libraries were over the same limit, and each is now two files.
  A module that used a name that moved imports it from the new file:
  - `coordination-lib` (was 674 lines) keeps the fit through cross-seed
    medians, the rung order and the admission-decision status.
    `coordination-paired-lib` has the per-seed analysis and its statistics.
  - `openai-overload-lib` (651) keeps one comparison: its trace, spend guard,
    Tyr configuration and per-arm summary. `openai-overload-sweep-lib` has the
    arm order for each seed and the aggregate over seeds.
  - `restoration-enforceability-lib` (614) keeps the client's deadline cost,
    the verdict and the roll-up across seeds. `restoration-evidence-lib` reads
    what Tyr and Latchflo recorded, and exports the two small helpers both
    files use, `nonNegative` and `median`.
  - `tenant-fairness-lib` (624) keeps the policy, the pool definitions, the
    comparison and the proof. `tenant-fairness-evidence-lib` reads the lending
    samples, the class handoff and the grants.
- Two more are now three files each:
  - `lending-evidence-lib` (was 841 lines) keeps `summarizeControllerLending`.
    That function alone was 632 lines, so the readings it is assembled from
    are now functions of their own in `handoff-evidence-lib`: which drain
    grants were acknowledged, the deadline the handoff had to beat, the first
    batch admission and its order against the commit, headroom lent while
    both pools demand, and when each drain became safe. `capacity-group-lib`
    has the capacity group's configuration and its restoration claim
    (`DEFAULT_CAPACITY_GROUP_NAME`, `buildDemandAwareCapacityGroup`,
    `capacityGroupRestorationClaim`).
  - `seed-sweep-lib` (949) keeps the seed specification, the statistics, what
    every seed of a sweep has to share, and `buildSweepSummary`.
    `arm-metrics-lib` has `armMetrics`. `adaptive-proof-lib` has
    `adaptiveProofFailureMessage` and the proof itself, `adaptiveProof`, which
    is now exported.
- `vllm-contention-lib` (was 1,777 lines) is now six files. It keeps the
  arms, the workloads, the hypothesis thresholds, the evidence limits and the
  arm order. `vllm-policy-lib` has the policy profiles, the managed arms'
  policy and pool definition, the sampling cadence and the host limits.
  `vllm-telemetry-lib` parses and summarizes the engine's metrics, and
  `vllm-host-telemetry-lib` the GPU, the vLLM process tree and the macOS
  host. `vllm-proof-lib` has `vllmSeedProof`. `vllm-sweep-proof-lib` has the
  managed arm's recovery, the comparison of a seed's arms, `vllmSweepProof`,
  `median` and the admission-boundary check. Six functions that were internal
  are exported so the files can share them: `gate`, `observed`, `percentile`,
  `round`, `partitionLabel` and `unlentReserveLabel`. `vllm-telemetry-lib`
  also exports a new number check they share, `isFiniteNumber`.
- `local-contention-lib` (was 2,815 lines) is now nine files. It keeps the
  profile, the arms, the policy, the workload, the evidence limits, the
  hypothesis thresholds, the arm order and `scenarioId`.
  `local-contention-policy-lib` has the pool definition, the restoration
  claim and the nominal grant. `local-contention-metrics-lib` has
  `summarizeArmClasses`, `percentile` and `median`.
  `local-contention-demand-lib` has `classDemandActivity` and
  `classEncroachment`. `local-contention-invariants-lib` has
  `capacityInvariantViolations`. `local-contention-lending-lib` has
  `summarizeLendingEpisodes` and `summarizeClassHandoffSafety`.
  `local-contention-timeline-lib` has `summarizeDemandTransitions` and
  `criticalWindowDigest`. `local-contention-proof-lib` has
  `localContentionSeedProof`. `local-contention-sweep-proof-lib` has
  `compareLocalContention`, `localContentionProof` and `aggregateArmClass`.
  Five functions that were internal are exported so the files can share
  them: `count`, `observed`, `classSample`, `demandTransition` and `gate`.
  `local-contention-metrics-lib` also exports a number check of its own,
  `isFiniteNumber`. The profile is still read once, when
  `local-contention-lib` loads, and an unknown one still stops the load.
- Shapes that more than one module uses are declared once, under `types/`: the
  request trace (`RequestTrace`), the load summary (`LoadSummary`), the load
  generator's configuration and run state (`LoadgenConfig`, `LoadRun`), the
  simulator (`SimConfig`, `SimPool`, `SimStats`), the replica
  (`ReplicaConfig`, `AdmissionPolicy`), a managed arm's samples and demand
  return (`ManagedSample`, `DemandReturn`), the engine observer's event log
  (`BackendEvent`), Latchflo's grants, events, rebalances and demand
  (`HandoffGrant`, `AdmissionClassGrant`, `ControllerEvent`,
  `GrantLineageEntry`, `RebalanceResult`, `DemandRecord`), a burst run's clock
  capture (`ClockProbeRow`, `BurstClockCapture`, `BurstTiming`), what a
  seed sweep reads (`SweepArmSummary`, `SweepRecord`, `MetricSummary`), and
  the vLLM experiment's workload, policy, engine metrics, arm results and
  saved summary (`VllmWorkload`, `VllmPolicy`, `VllmSnapshot`,
  `VllmArmResult`, `ProofGate`, `SavedVllmSummary`), a class's nominal grant
  (`ClassGrant`, `NominalGrant`), the local contention benchmark's load
  summary, arm result, comparison and capacity-invariant rows
  (`ContentionLoadSummary`, `ContentionArmClass`, `ContentionComparison`,
  `BorrowGrowthViolation`), how a process that a verify script started ended
  and what it printed (`ChildRun`), and the check a verify script hands to its
  parts (`Check`).
- The lists in a vLLM arm's class result (`VllmArmClass`) are typed as
  read-only, so the frozen result of `summarizeArmClasses` is accepted where
  the vLLM proof reads it. `vllm-proof-lib` narrows them with its own list
  check for that reason. It was compared with its JavaScript original again:
  19,686 of 19,686 outcomes the same.
- A command that names a converted module directly changes its extension, for
  example `node load/loadgen.ts`, `node sim/sweep.ts` or
  `node demo/verify-coordination.ts`. Every `npm run` command keeps its name.
- The minimum Node.js version is now 22.18 (`engines.node` was `>=22`). It is
  the first 22.x release that runs TypeScript without a flag. On an older 22.x
  release, a command that loads a converted module stops with
  `ERR_UNKNOWN_FILE_EXTENSION`.
- `typescript` and `@types/node` are the project's first dev dependencies, so
  `npm ci` now installs packages. `npm run check` runs `tsc --noEmit` with
  `strict` on and `skipLibCheck` off, then the existing syntax check for the
  JavaScript modules.
- Add `npm test` and `npm run test:coverage`. 1,684 unit tests under `test/`
  cover 99.9% of the lines of the 102 `*-lib.ts` modules. They pin trace hashes
  for all three trace versions, rebuild a published trace byte for byte, check
  all 83 published traces against `RequestTrace`, and pin request bodies,
  headers, token counts and error messages recorded from the JavaScript
  modules at 0.54.0. The Docker helpers in `demo/runtime-image-lib` are tested
  against a stand-in `docker` command, so the tests need no Docker. Those of
  `demo/support-stack-lib` run against a stand-in `docker`, a stand-in
  browser, stand-in services and a socket that answers as Redis would, each
  on a port of its own, so they start nothing and reach no real Redis. Those
  of the tenant-fairness fleet and observation libraries run against
  stand-ins for Latchflo and the Tyr replicas, and those of its prerequisites
  against a stand-in `docker` and `openssl`. Those of the OpenAI overload
  libraries send their requests to a stand-in provider on a loopback port,
  or to a sender that answers from a script: none of them names the
  provider's address. Those of the local contention runner's libraries ask
  a stand-in on a loopback port that plays Ollama, Latchflo and a Tyr, or
  readers that answer from a list, and do their waiting on a mocked clock.
  The tests
  of `demo/host-process-lib` start short-lived Node processes, and those of
  `demo/identity-fixture-lib` need the `openssl` command, as the demos do, and
  are skipped without it. The tests of `demo/burst-runtime-lib` run its two
  preflights for real against stand-in probes, 0.4 s at a time, and those of
  `demo/burst-clock-probe` run the fixed clock program once under `node`. The
  tests of the lending, sweep, headroom, vLLM, admission-boundary,
  burst-recovery and local-contention libraries were also run against the
  JavaScript originals, with the imports redirected, and pass there too.
  Those of the five libraries split from the local contention runner were run
  against the runner's own text, each stretch of it bound to what its library
  is given: 101 of the 103 pass there, and the other two test the `null` body
  and a sampling interval the runner had fixed.
  The local-contention tests run under the baseline profile, and one file of
  them selects `unlent-concurrency-1` before it loads the libraries.
  Those of `demo/handoff-evidence-lib` have no original to run against,
  because its functions were part of one function before. CI runs
  `npm test`.
- `validateTrace` now also rejects a trace that passes its earlier checks but
  is not a well-formed trace: no `planned` counts, an entry without a string
  `id`, per-attempt values or sizes that are not numbers, or an
  `availabilityProtocol` that is not a string. The message starts with
  `trace is malformed:`. The earlier checks still run first, with the same
  messages.
- A usage frame whose token count is neither a number nor `null` is now
  converted with `Number()`. Before, a string count was concatenated onto the
  class's output-token total. No provider the harness supports, and not the
  simulator, sends one.
- A request whose JSON body is not an object, or whose `messages` is not a
  list, is now treated as having no text by the provider simulator and by the
  redis arm's token estimate. Before, such a request ended the simulator
  process with a `TypeError`, and the redis arm's estimate had the same flaw.
- `.check-batch-retries.ts` refuses a file that is not a request trace and
  says which field is wrong.
- `availabilityDistribution` names the episode when one marked `observed`
  carries no `gapMs`. Before, the same input stopped with a `TypeError` about
  reading a property of `undefined`. `backendAvailabilityEpisode` always sets
  the two together.
- Two fallback abort messages are spelled the American way: "Burst host
  preflight canceled" and "burst preflight canceled". Each is used only when
  a run is aborted with a null reason; an abort without one carries the
  platform's own message. A clock capture that is aborted still records
  `"cancelled"` in its `errors`, because saved evidence carries that value.
  For the same reason the `handoffSafety` gate of a vLLM seed proof keeps
  "acknowledgements" in its reason.
- The credential note in a new local-contention summary names
  `demo/identity-fixture-lib.ts`. Saved summaries keep the note they have.
- `pairedMetric` stops with a `TypeError` that names the statistic if a t
  tail or a sign test has no value for its arguments. Before, it stopped with
  one about reading `toFixed` of `null`. Its own arguments are always finite,
  so no ladder reaches either.
- A sweep summary's `aggregate.lending.duplicateDrainAckEvents` is written as
  `null` directly. It has been null in every sweep: the aggregate read the
  count from each arm's metrics, which never carried it, so the type check
  refused the read. The value a new sweep writes is the same, and
  `demo/seed-sweep.ts` still prints `n/a` on its "duplicate drain ACKs"
  line. The per-seed count is in `adaptiveProof.perSeed`.
- `buildHeadroomPolicyComparison` returns a new object with `acceptance`
  added, instead of adding the field to the object it built. The fields and
  their order are the same.
- `scripts/verify-publication.mjs` is still JavaScript. It makes the same
  assertions about the load generator's, the simulator's, the tenant-fairness
  library's and the vLLM library's source as before, read from the split
  files, and its `percentile` pattern allows a return type. It also requires
  the five new vLLM files and `demo/openai-overload-sweep-lib.ts`, and checks
  `demo/restoration-evidence-lib.ts`. `demo/verify-local-contention-unlent.ts`
  looks for the unlent concurrency gauge in that file, where the code that
  reads it now is. The publication check's assertions about the lending
  summary read `demo/lending-evidence-lib.ts` and
  `demo/handoff-evidence-lib.ts` together, and those about the seed sweep
  read `demo/seed-sweep-lib.ts` and `demo/adaptive-proof-lib.ts` together.
  Those about the local contention library read its nine files together, and
  the check requires the eight new ones. The profile check,
  `demo/verify-local-contention-unlent.ts`, imports from the three files
  that now hold the names it uses. The publication check names the converted
  verify scripts by their new extension and reads the queue policy from
  `demo/queue-policy.ts`. It also requires the files that
  `verify-burst-recovery`, `verify-vllm-contention` and
  `verify-local-contention` were split into. It reads the source of
  `local-inference` and of `headroom-compare` from their `.ts` files, and
  names the other converted runner scripts by their new extension. Its
  assertions about the live OpenAI comparison read `demo/openai-live.ts` and
  `demo/openai-live-lib.ts` together, and it requires the new library. Those
  about the tenant-fairness runner read `demo/tenant-fairness.ts` and its four
  libraries together, and those about the overload runner read
  `demo/openai-overload.ts` and its six new libraries together. It requires
  those six. Those about the local contention runner read
  `demo/local-contention.ts` and its five new libraries together, and it
  requires those five.
- Unchanged: generated traces and their hashes, the request bodies and headers
  the load generator sends, the field names and order of a summary, the
  simulator's and replica's responses and metrics text, and every file under
  `results/`.
- The README is now an overview: the reproducibility table, how to run the
  public arms, a table of experiments and an index of the documentation. Its
  reference text moved to 18 topical guides under `guides/`. The text is
  unchanged apart from headings, relative links and ten words changed from
  British to American spelling.
- Tyr repository links name `janbalangue/tyr-admission-controller`, where the
  repository lives, instead of `mofluxhq/tyr-admission-controller`. The
  `repository`, `bugs` and `homepage` links in `package.json` name
  `janbalangue/moflux-bench` for the same reason.
- A link to a section of the README, such as `README.md#coordinator-distance`,
  no longer lands on that section. The sections are now in `guides/`.
- The documentation split changed no benchmark code, configuration, command or
  published evidence.

## 0.54.0 - 2026-11-26

- Pin licensed benchmark runs, including vLLM, to Latchflo 0.20.1. Tyr remains
  0.35.0, async-bulkhead-llm 3.18.0, async-bulkhead-ts 1.0.1 and vLLM 0.18.0.
  `demo:prepare` migrates standard local image tags and preserves custom
  registry references.
- Latchflo 0.20.1 changes what happens when the 0.19.0 recheck cancels a
  prepared headroom loan that also restores a borrower's floor: the floor
  restoration is staged again in the same transaction with the lender held at
  its full guarantee. No database schema or agent protocol change.
- Record the unpublished `demo:hetero:adaptive` findings that prompted it. On
  Latchflo 0.19.0 (`20260924T210918Z`) and 0.20.0 (`20261127T052645Z`), seed 4
  prepared and canceled the same interactive-to-batch headroom loan three
  times and committed the batch floor at 36.3 to 36.4 s. No seed recorded
  headroom lending, so both sweeps fail `--require-adaptive-proof`. Every sweep
  on 0.17.1 and 0.18.0 recorded it on at least one seed.
- 0.20.1 still cancels the loan, so the headroom proof is not expected to pass
  on this workload. No run has been made on 0.20.1. Compare its runs with
  0.20.0 runs as a separate runtime cohort.

## 0.53.0 - 2026-11-26

- Pin licensed benchmark runs, including vLLM, to Tyr 0.35.0 and Latchflo
  0.20.0. async-bulkhead-llm is now 3.18.0, which Tyr 0.34.1 adopted;
  async-bulkhead-ts remains 1.0.1 and vLLM remains 0.18.0. `demo:prepare`
  migrates standard local image tags and preserves custom registry references.
- No benchmark config enables Tyr's new opt-in `responsesState` or `stop`
  settings. All 14 Tyr configs pass `tyr validate` on the 0.35.0 build.
- Two Tyr 0.35.0 fixes reach these runs. A streamed request that fails before
  its first chunk gets a `502` or `504` status instead of a closed connection.
  A request whose output cap is below `outputSafetyMarginTokens` holds fewer
  tokens while it runs, which applies to the vLLM and Ollama contention
  workloads.
- Latchflo 0.20.0 writes one `grant.applied` event per acknowledgment instead
  of one per poll, so the newest-1,000 `/v1/events` page reaches further back.
  No command reads those events or restarts the controller.
- Saved evidence retains its original runtime metadata. Compare new
  0.35.0/0.20.0 runs with 0.33.0/0.19.0 runs as separate runtime cohorts. No
  run has been made on the new pins.

## 0.52.0 - 2026-10-06

- Add `burst-recovery-v4`, documented before collection. The trace is unchanged
  from v3 and arrivals stay fixed. Each trial now starts only after a 180s
  clock preflight and a host preflight requiring ten seconds of normal memory
  pressure without swap-out growth; the during-run host gate is unchanged.
- Replace v4's clock gate with paired wall/monotonic readings in the runner,
  load generator and scheduler probe, plus bracketed clock probes in the Tyr
  and Latchflo containers. Gradual drift within 100ppm and 10ms per 90s passes;
  jumps, backward clocks, excessive sample loss and proven container
  misalignment fail. No offset is fitted or applied. A 10ms budget widens every
  reported bracket. V1–v3 analyses keep their original raw 5ms rules.
- Observe setup readiness explicitly in v4: the load generator reads batch
  in-flight and protected-floor state before setup request 1 and reports a
  missed condition immediately. It never delays or moves an arrival. Historical
  v2/v3 analyses list the reasons their readiness gate failed.
- Record the invalid v3 pilot `20261004T173611Z` and the invalid first v4 pilot
  `20261004T185842Z`, which host memory pressure stopped or invalidated. A
  valid v4 pilot and the five-pair sweep remain pending; nothing is published.
- The retained v4 pilot `20261004T185842Z` records harness 0.51.0: it ran on
  this code before the version was advanced. Its recorded runtime is not
  edited. Later v4 collection records 0.52.0.
- Add a [restoration write-up](results/RESTORATION.md) and cover image that
  summarize the eight published vLLM Metal runs. Sampled grant restoration,
  borrowed-occupancy settling and engine scheduling are reported as separate
  events. It adds no evidence and changes no published summary, verdict or
  catalog entry.
- Credit Yash Karecha (inference-x) in
  [BURST-RECOVERY.md](demo/BURST-RECOVERY.md) for the idea that reopening
  lending should consider unsettled borrowed occupancy. No reopening rule is
  tested.

## 0.51.0 - 2026-10-03

- Add the preregistered `burst-recovery-v3` paired Metal experiment: one unlent
  interactive slot, two setup batch borrowers, a simultaneous protected burst
  and 90s of sustained return traffic. Short/long variants change only the two
  borrowers' output caps and measure their actual remaining lifetimes. A short
  batch prime, staggered setup and owned-floor readiness gate establish the
  intended pre-return state.
- Capture exact Tyr admissions, client response/usage fields and scheduler
  running/waiting IDs. Report fresh borrowing, protected-limit restoration,
  borrowed-occupancy brackets and interactive SLO outcomes separately, retaining
  rejected, failed, missing and censored requests.
- Add descriptive clock-drift fits and residual ranges, outcomes after accounting
  zero, original-borrower completion times, KV saturation observations,
  preemption counters and borrower scheduler transitions. Preserve the raw 5ms
  clock gates; these diagnostics do not establish service recovery or physical
  engine reclamation.
- Require continuous admission provenance and telemetry coverage through the
  final observation endpoint, rejecting gaps over 750ms and empty return windows.
  Retain sampler counts, endpoint coverage, errors, maximum gaps and oversized
  gap brackets in validity diagnostics.
  Add pilot, alternating five-pair sweep, dry-run and raw reanalysis commands;
  retain v1/v2 traces and horizons and refuse pairs from different protocols.
  Non-pilot runs require at least five pairs, stable runtime identity, matched
  normalized traces and measured lifetime separation.
- Extend regression coverage and document retained pilot outcomes. The latest
  v3 pilot (`20261003T201440Z`) fails clock stability in both trials and sampler
  integrity in long, leaving zero valid matched pairs. A valid v3 pilot and the
  five-pair sweep remain pending. No new live result is published.
- Document the approximately 30ppm fitted clock drift over 170s of capture,
  raw error ranges of 5.1–5.6ms, and long-trial telemetry gaps of 1.108s and
  1.134s. Measurement changes require preregistration and a new protocol
  version; residual fits do not retroactively validate failed pilots.
- Make burst-run cancellation cooperative: forward interruption to the active
  trial, wait for cleanup of owned processes, stop before the next trial and
  retain an explicitly invalid partial aggregate. Preserve incomplete telemetry
  and cleanup diagnostics when a trial is interrupted.

## 0.50.0 - 2026-10-02

### Evidence organization and corrections

- Add a catalog of all 21 published summaries with source-derived dates,
  seed counts, proof outcomes, runtimes and provenance coverage. Publication
  verification detects stale catalog content and unindexed legacy summaries.
- Correct stale corpus descriptions and runtime pins, including the current
  eight-seed video corpus, the present negative local-contention baseline,
  and both published two-slot vLLM reserve sweeps. See the dated
  [correction record](results/CORRECTIONS.md).
- Support `results/published/<experiment>/<profile>/<UTC-run-id>/` for future
  promotions, with raw files, preserved original summary and SHA-256 provenance.
  Preserve existing citation paths. Include scheduler JSONL in promotion.

### Added

- Preregistered `admission-8-unlent-2` policy for the vLLM Metal
  `metal-long-context-v1` workload. It admits up to eight requests against
  four engine slots, with a 6/2 interactive/batch partition and two
  never-lent interactive slots. Engine settings and token budgets stay fixed.
- Separate admission-boundary run namespace, dry-run, pilot and five-seed
  sweep commands, and a sampled engine-queue manipulation check. The profile
  refuses other workloads and the backend-availability experiment.
- Paired boundary-8/boundary-4 analyzer reporting interactive SLO counts,
  admission rejections, batch completion yield, restoration and engine
  diagnostics, and direct-arm drift. It verifies planned seed sets, trace
  identity and runtime controls, preserves inconclusive readings, and refuses
  to overwrite existing files or reviewed evidence.
- Admission-boundary verification in the complete harness suite and
  publication checks. See [preregistration](demo/ADMISSION-BOUNDARY.md).

### Published evidence

- Five-seed boundary-8 run from 2026-09-28: all validity and H1–H5 gates
  pass, with engine queue manipulation observed in all five seeds. The
  preregistered paired boundary-4 baseline is absent, so no change between
  boundaries is established.
- Five-seed availability `fixed-burst-v3` negative result alongside its
  `fixed-burst-v2` control. Both are valid contention runs; v3 fails H2.
  Neither meets the separate 30-observation availability distribution gate.
  Original JSON, scheduler JSONL, runtime metadata and source hashes are
  retained. See [evidence notes](results/README.md#newly-reviewed-evidence).

## 0.49.0 - 2026-09-27

### Added

- `--availability-protocol` selects the vLLM Metal availability trace:
  `fixed-burst-v3`, the default, or `fixed-burst-v2` as a paired control. v2
  keeps the same burst with a class-size return request, which shows what the
  never-lent slot gives ordinary returning work under the same KV pressure.
  - v2 traces carry no size key and replay the v2 seed-3 pilot's recorded
    trace hash exactly. Results go to its existing
    `-backend-availability-fixed-burst-v2` namespace.
  - The flag requires `--backend-availability` and refuses unknown protocols.
  - Its gap distribution gate is not expected to pass under v2. Read it
    through engine queue time, dispatch-to-schedule time and the count of
    seeds served without waiting. See
    [BACKEND-AVAILABILITY.md](demo/BACKEND-AVAILABILITY.md).
  - The plan and summary report the selected protocol and the return request
    size it actually uses, 400 characters under v2.

## 0.48.0 - 2026-09-27

### Changed

- The vLLM Metal availability experiment moves to a `fixed-burst-v3`
  protocol. Only its first planned returning interactive request changes: its
  prompt grows from 400 to 2,000 characters, about 30 KV blocks where three
  resident batch requests leave at most 17 free. It is still admitted through
  the never-lent slot, but vLLM can place it only after a resident request
  finishes, so it is waiting in the engine when the grant is restored.
  - In the `fixed-burst-v2` seed-3 pilot, the selected request needed 8
    blocks and was scheduled 0.28ms after enqueue. Its episode was
    inconclusive, and every seed would have ended the same way. The burst,
    arms, gates, thresholds and 30-observation distribution gate are unchanged.
  - The size comes from the pilot's reported prompt tokens (118 for 400
    characters, 1,607 for 7,100), not from latency outcomes.
  - The installed scheduler admits a waiting request only once its full
    prompt fits and never preempts running work to place one.
  - Results go to `results/runs/vllm-metal-long-context-backend-availability-fixed-burst-v3/`.
    The v2 pilot stays in its own namespace, and v2 is superseded.
  - [BACKEND-AVAILABILITY.md](demo/BACKEND-AVAILABILITY.md) records the
    expected outcome before any v3 run.

### Added

- Availability episodes report `freeBlocksBeforeEnqueue`: free KV blocks at
  the last scheduler pressure sample before the selected request's enqueue,
  with the sample's age and waiting-queue length. Diagnostic only.
- The run plan and summary record the return request size
  (`availabilityReturnInputChars`, `backendAvailability.returnRequest`).
- The 0.47.1 repeat of the five-seed `unlent-concurrency-2` sweep is published
  as `results/vllm-metal-long-context-unlent-concurrency-2-v0.47.1`, beside the
  0.46.0 corpus rather than over it, and is protected as reviewed evidence. It
  used the same traces, Tyr, Latchflo, vLLM and model revision, and passed
  again. H2's median again sat exactly on its −0.04 req/s margin, and one seed
  moved by 0.28 req/s between the two runs. MoFlux completed 91 interactive and
  27 batch requests against static's 90 and 23. The MoFlux arm's KV usage
  peaked at 65–71%.

## 0.47.1 - 2026-09-27

### Fixed

- `demandReturn.tyrFirstDecisionAtMs` used an admitted request's completion
  time as Tyr's decision time. In the `fixed-burst-v2` seed-3 pilot it reported
  62.3s for a request that Tyr's stats already showed in flight at 60.16s.
  The load generator now records each completion's `responseHeadersAtMs` in
  `phaseSamples`, and the timeline uses it for admissions, the same way it uses
  a refusal's response time. Summaries without header times report `null`
  whenever an admission could have been first. The field is diagnostic only,
  so no gate, hypothesis or availability episode changes. Saved results are
  not rewritten.

## 0.47.0 - 2026-09-27

### Added

- Opt-in grant-to-backend availability experiment for vLLM Metal long-context
  contention. Observe the first planned returning interactive request at engine
  enqueue and first scheduler token allocation, correlated with Tyr's sampled
  grant transition and sustained KV pressure at restoration.
- Raw per-attempt timestamps, first content-token observations including failed
  streams, monotonic/epoch diagnostics, scheduler JSONL provenance, and separate
  result namespaces. Existing workload and hypothesis thresholds are unchanged.
- Lending-reopening diagnostics correlate post-restoration floor reductions
  with borrowed admission occupancy and fresh KV-pressure samples.
- Per-arm p50/p90/p95/p99 measurement bounds and empirical CDFs, preserving
  negative gaps, failures, censored observations and inconclusive trials. The
  default 30-seed sweep is a distribution pilot, not a precise p99 estimate.
- `demo:vllm:metal:availability` commands and `verify:backend-availability`.
  See [experiment methodology](demo/BACKEND-AVAILABILITY.md). No real recovery
  distribution is claimed or bundled in this version.
- `fixed-burst-v2` availability protocol: a priming batch request at 25s,
  a three-request batch burst 12s before the fixed 60s interactive return,
  and its own results namespace. The lead comes from the seed-3 pilot's scheduler
  step timing, so the grant restoration window falls inside decode rather than
  at the end of the last prefill step.

### Fixed

- Scheduler events and grant samples now use the shared host wall clock, and
  episodes reject clock steps over 5ms inside the measured interval. Episodes
  are no longer rejected for monotonic-to-epoch drift accumulated across an
  arm (about 16–19ms in the seed-3 pilot) that cannot bias a gap. Client
  attempts carry wall-clock stamps for diagnostics.
- The scheduler observer mis-joined requests when vLLM's random request-ID
  suffix began with `a` and a digit (`...-a1-a0173829`): 18 of 106 scheduled
  requests in the seed-3 pilot, each of which would make a selected request
  look unscheduled.
- Availability runs sample grants every 250ms rather than 1s, so the
  restoration bracket can order early service. `served_before_restoration`
  episodes count as valid and are reported in `proof` alongside observed gaps.

## 0.46.0 - 2026-09-25

### Added

- **Two-slot reserve profile for vLLM Metal long-context, `unlent-concurrency-2`.**
  The MoFlux arm lends only one of its three protected interactive slots and
  keeps two unborrowable. The published policy, now named
  `unlent-concurrency-1`, keeps one and lends two. Run it with
  `npm run demo:vllm:metal:long-context:unlent2`, `:single` (seed 3) or
  `:dry-run`, or pass `--policy-profile=unlent-concurrency-2` with
  `--workload=metal-long-context-v1`.
  - It tests whether the one-slot reserve is too small. The long-context repeat
    failed H2 at -0.20 req/s against native priority, and its MoFlux arm
    completed 15 fewer interactive requests than static while gaining seven
    batch completions.
  - Only the lending pool's `globalUnlentProtectedConcurrent` changes, from 1
    to 2. Batch can then hold at most two slots while interactive is idle: its
    own floor plus the one lent slot. Two long batch requests take 210 of the
    320 pinned KV blocks, where three took 315.
  - The workload, traces, arm order, static arm, token floors, unlent token
    slices, lease timing and all five hypothesis thresholds are unchanged.
  - The profile is registered for `metal-long-context-v1` only and is refused
    with any other workload.
  - Results go to `results/runs/vllm-metal-long-context-unlent-concurrency-2/`,
    and `results/vllm-metal-long-context-unlent-concurrency-2` is protected as
    reviewed evidence in advance.
  - At release, no sweep had been run with this profile, and no Latchflo
    instance had yet accepted the two-slot reserve.

### Changed

- The `nativeUnlentFloor` and `allocatorUnlentReserve` seed gates take the
  reserve size from the run's policy instead of assuming one slot. Under the
  two-slot profile, a usable grant below two protected interactive slots is a
  breach, and Latchflo's gauges must report at least two withheld slots. For
  the published profile the gates, thresholds and wording are unchanged.
  Reanalysis reads the reserve from the saved summary's policy.
- Summaries record the profile as `experiment.policy.profile`, and the MoFlux
  arm description states how many slots the profile lends. The run plan shows
  the profile and its reserve.
- `npm run verify:publication` requires both default vLLM policies to keep the
  one-slot reserve, and `unlent-concurrency-2` to keep its reserve, workload and
  corpus.

## 0.45.1 - 2026-09-25

### Fixed

- Correct vLLM reporting: name the scheduled-boundary engine queue observation
  precisely, retain missing metrics as unknown, and correlate managed return
  and restoration with separately timestamped engine/admission snapshots.
- Distinguish borrow-arrival completion yield from completions within the borrow
  window. Preserve existing hypothesis thresholds and arrival-cohort semantics.
- Remove the inference that offered arrivals prove resident borrowed work. Add
  offline reanalysis with source hashes; original evidence remains untouched.

## 0.45.0 - 2026-09-24

### Added

- **One-slot headroom comparison published as negative evidence.** Five seeds
  of `demo:headroom:compare:lend1` on Tyr 0.33.0 and Latchflo 0.19.0 are now in
  `results/curated/`: the comparison
  `headroom-policy-comparison-v0.44.0-20260924T225251Z-lend1.json` and its two
  input sweeps, `moflux-seed-sweep-v0.44.0-20260924T225251Z-adaptive` and
  `-headroom-lend1`. It fails the 10% interactive p95 limit at +11.5%. It also
  fails the batch check: median headroom batch completions were 11 against the
  12 required, and two seeds completed fewer than the plain profile.
  `results/curated/README.md` describes the result.
- **Long-context KV-pressure workload for vLLM Metal, `metal-long-context-v1`.**
  Run it with `npm run demo:vllm:metal:long-context`, `:single` (seed 3) or
  `:dry-run`, or pass `--workload=metal-long-context-v1` with
  `--backend=metal`. `metal-balanced-v1` never pressured KV: its Sept 23 run
  peaked at 3.11%. This profile asks whether borrowed batch requests still hold
  engine KV after Tyr restores the interactive grant.
  - Interactive traffic is unchanged. Batch requests are 7,100 characters
    (1,607 prompt tokens) decoding exactly 64 tokens, at 0.15 req/s.
  - `--num-gpu-blocks-override=320` with `--block-size=16` pins the
    scheduler's KV pool at 5,120 tokens. Three batch requests fit and a fourth
    does not. The memory setting stays at 0.4, so the host does not swap.
  - An M1 probe set the sizes. With three batch requests resident, KV reached
    100%, the engine queued two requests and preempted one, and
    priority-scheduled interactive TTFT rose from 0.35s to 1.2-3.3s, inside
    the 5s SLO.
  - Two validity gates apply to this profile only. `kvPoolPinned` reads
    `vllm:cache_config_info` in every arm and requires the pinned pool.
    `kvPressureExercised` requires peak KV usage of at least 0.9 in a direct
    arm. The five hypotheses and their thresholds are unchanged.
  - Every arm now records the engine's cache configuration and its state at
    demand return, including how long requests waited inside vLLM afterwards
    (`vllm.demandReturn.waitingClearanceMs`). For `metal-balanced-v1` these
    fields are additive and change no gate.
  - Results go to `results/runs/vllm-metal-long-context/`, and
    `results/vllm-metal-long-context` is protected as reviewed evidence in
    advance.
  - At release preparation, no sweep had been run with this profile.

### Fixed

- **Corrected the reasoning for `adaptive-headroom-28-4-lend1`.** The fix
  covers the README, the profile's comment in `demo/capacity-lib.mjs`, and the
  0.44.0 entry below. That release counted every extra active stream on the
  simulated provider as batch. A Little's-law estimate puts about half of the
  +2.1 extra streams on interactive requests, which pile up as they slow down.
  Both profiles add about one batch stream (median +0.9 with one slot, +0.8
  with two), as `effectiveFundedDemandingLend: 1` predicts for both.

## 0.44.0 - 2026-09-24

### Added

- **One-slot headroom profile, `adaptive-headroom-28-4-lend1`.** It is identical
  to `adaptive-headroom-28-4` except that `maxDemandingConcurrentLend` is 1
  instead of 2. Run it against plain `adaptive-28-4` with
  `npm run demo:headroom:compare:lend1`, or pass
  `--headroom-profile=adaptive-headroom-28-4-lend1` to `demo/headroom-compare.mjs`.
  - Every headroom comparison on Latchflo 0.18.0 and 0.19.0 failed the 10%
    interactive p95 limit, at +13.4% to +15.6%.
  - Interactive never queued at Tyr, with an average wait of about 0.05 ms,
    and was rejected locally on only 3 of 10 seed-runs, 1-5 times each.
  - In the contended window, headroom ran a median of 2.1 more active
    streams on the shared simulated provider. The provider's sigma = 0.25
    contention model tracked the measured contended p95 change, with a
    per-seed correlation of 0.86.
  - Corrected after release: this entry took all of those extra streams to be
    batch and expected a one-slot cap to halve them. About half were
    interactive requests piling up as they slowed. Both profiles add about one
    batch stream, and the one-slot profile failed the same limit. See the
    0.45.0 entry above.
- The headroom profiles live in one table, `HEADROOM_PROFILES` in
  `demo/capacity-lib.mjs`. The presenter, the sweep's adaptive-proof policy
  check and the headroom comparison read their values from it. Each name fixes
  every value and rejects overrides. `npm run verify:publication` requires
  `adaptive-headroom-28-4` to keep its published 4/4000/3000/2/10000 policy.
  The comparison summary now records whichever headroom profile it ran.

## 0.43.0 - 2026-09-24

### Changed

- Pin licensed benchmark runs, including vLLM, to Latchflo 0.19.0 for
  cancellation of obsolete capacity-group loans and token restoration before
  concurrency drain completes. Tyr remains 0.33.0; vLLM remains 0.18.0.
- Environment preparation migrates standard local Latchflo image tags to
  0.19.0 and preserves custom registry references. Runtime verification and
  presenter fixtures follow the new pin.
- Saved evidence retains its original runtime metadata. Compare new 0.19.0
  results as a separate runtime cohort; existing sweep and ladder checks
  continue to reject mixed runtime versions.

## 0.42.0 - 2026-09-24

### Fixed

- **Class latency and TTFT percentiles cover the whole run.** The load
  generator took each class's `latencyMs` and `ttftMs` p50/p95/p99 from its
  rolling metrics array, which every Prometheus scrape trims to `windowMs`
  (30 s). A 45 s sweep therefore reported the percentiles of only the last
  30 s before the final scrape. That excluded the idle phase and varied with
  scrape timing. They now come from the never-pruned per-request record that
  already backs the phase windows and `phaseSamples`, whether or not
  `--emit-phase-samples` is set. The first blind adaptive sweep run with
  samples showed the gap:
  - The reported interactive p95 was 3-35% above the whole-run value on every
    arm and seed.
  - The median paired MoFlux-versus-baseline p95 change was -17.9% reported,
    but -5.1% over the whole run.
  - Batch percentiles were unaffected, because every batch completion falls
    inside the last 30 s.
- Every sweep headline that reads these percentiles changes basis. That covers
  `interactiveP95Ms`, the paired p95 and tail-ratio deltas, the headroom
  comparison's p95 regression gate, and the coordinator ladder's TTFT slope.
  The local and vLLM contention and tenant-fairness harnesses already set
  `windowMs` to the run duration, so their percentiles barely move. The
  Prometheus gauges remain rolling.

### Changed

- **Mark and refuse to mix percentile bases.**
  - Load-generator summaries declare `percentileScope: "run"`. A summary
    without the field used the rolling window.
  - Seed-sweep output moves to `schemaVersion` 10 and records the
    `percentileScope` every arm shares. A sweep refuses to pool arms that
    disagree.
  - The coordinator ladder report moves to `schemaVersion` 8 and records the
    scope. The ladder refuses to fit, or to resume, a ladder whose rungs used
    another scope.
  - Saved results keep the basis they recorded and are not comparable with
    new runs.
- `load/verify-summary-percentiles.mjs` scrapes `/metrics` after four slow
  requests have left a 200 ms window. It then requires the summary p95 to
  include them and to equal the nearest-rank p95 of `phaseSamples`. Against
  the previous generator, the whole-run p95 of about 425 ms was reported as
  4-11 ms.

## 0.41.1 - 2026-09-23

### Fixed

- **Forward `--emit-phase-samples` from the presenter to the load generator.**
  The generator could already record every completed request's arrival,
  completion, latency and TTFT, but the presenter ignored the option, so no
  presenter or sweep run could produce per-request latency. Default off; the
  option is output only and stays out of the scenario and trace, so seed-sweep
  `schemaVersion` stays 9. `demo/verify-loadgen-args.mjs` requires the
  forwarding and matching defaults
  
## 0.41.0 - 2026-09-23

Every licensed benchmark moves to the latest Tyr and Latchflo releases. Saved
results keep the runtime they recorded; new runs are a new runtime cohort.

### Changed

- **Pin licensed runs to Tyr 0.33.0 and Latchflo 0.18.0.** This covers the
  adaptive, headroom and coordinator sweeps, class/restoration, membership,
  live OpenAI, Ollama and vLLM. async-bulkhead-llm remains 3.17.0 and
  async-bulkhead-ts remains 1.0.1. `demo:prepare` migrates the standard local
  image tags in a generated `.env`; custom registry references remain
  untouched. Replica metadata, the vLLM pins and runtime verification follow.
  - Tyr 0.32.0 is licensed under Apache-2.0 and removes the deprecated
    `x-korrx-*` headers and `source: "korrx"` provenance, which the benchmark
    never read. Tyr 0.33.0 adds a self-serve evaluation. Neither changes
    admission or configuration.
  - Latchflo 0.18.0 renews unchanged capacity-group grants before they expire,
    including the demand-aware adaptive 28/4 group. The 0.40.0 note that
    capacity groups are skipped no longer applies. Changed plans, and therefore
    lending and restoration, keep the existing handoff and expiry paths.
- A renewed grant has a new ID, and restoration and headroom proofs follow grant
  IDs only through handoff lineage. A proof observed only under a renewed grant
  is reported as unproven, never credited. The README documents this limit.
- Seed sweeps and the coordinator ladder refuse to pool Tyr 0.31.0/Latchflo
  0.17.1 seeds or rungs with new ones. A ladder started on the old pins must be
  restarted.
- **Tyr is documented as Apache-2.0.** The README, CONTRIBUTING, SECURITY and
  demo docs, and the walkthrough's arm 5/6 notice, link Tyr's public repository
  instead of calling it proprietary. Latchflo remains proprietary, and arms 5
  and 6 still need a licensed Latchflo image because this harness runs both
  through the Latchflo-managed presenter. CONTRIBUTING's stale Tyr
  0.30.0/Latchflo 0.16.0 pins now read 0.33.0/0.18.0.

## 0.40.1 - 2026-09-23

### Fixed

- Bind floor-restoration proof to the handoff that issued the first observed
  restored batch grant. A later handoff prepared within the same sampling
  interval no longer reclassifies valid admissions under that grant as early.
  Missing or ambiguous issuing history remains unproven. Restrictive batch
  successors are traced back to the committed expansion in both handoff
  selection and admission proof, preserving the actual admission grant IDs.
- Correlate headroom evidence with the issuing controller event and its grant
  IDs. A sampled restrictive lender successor can preserve an earlier transfer's
  proof; unrelated grants and aggregate-only snapshots cannot prove it.

### Added

- Retain relevant controller events and credential-free grant records in lending
  results, including endpoint-limit diagnostics, for later lineage analysis.
  Historical results are unchanged; missing controller history cannot be
  reconstructed from sampled limits.

## 0.40.0 - 2026-09-22

Every licensed benchmark now runs on the runtime the vLLM experiment adopted in
0.37.1 and 0.38.0. Saved results keep the runtime they recorded; new runs are a
new runtime cohort.

### Changed

- **Pin licensed runs to Tyr 0.31.0 and Latchflo 0.17.1.** This covers the
  adaptive, headroom and coordinator sweeps, class/restoration, membership,
  live OpenAI, Ollama and vLLM. async-bulkhead-llm remains 3.17.0 and
  async-bulkhead-ts remains 1.0.1. `demo:prepare` migrates the standard local
  image tags in a generated `.env`; custom registry references remain
  untouched. Replica metadata and runtime verification follow the new pins.
  - Tyr 0.31.0 adds upstream transport-failure attribution and no admission
    change.
  - Latchflo 0.17.0 renews eligible independent-pool leases before they expire,
    and 0.17.1 commits idle class-floor lending immediately. Capacity-group
    pools, including the adaptive 28/4 group, are skipped by both and keep the
    existing handoff and expiry paths.
- Historical results and capability-boundary fixtures keep their recorded
  runtime. The README documents the renewal benefit, the capacity-group
  exclusion and the lease-expiry restoration tradeoff.

### Added

- **Runtime consistency for seed sweeps and the coordinator ladder.** Seed-sweep
  summaries and the ladder report record the MoFlux arm's Tyr/Latchflo runtime.
  - A sweep fails at the first seed whose runtime differs from the seeds before
    it. Each seed starts its own presenter, so a pin changed mid-sweep would
    otherwise pool two runtimes into one aggregate.
  - A ladder refuses to fit rungs measured on different runtimes, and refuses
    to resume a ladder recorded on other pins before it runs a new rung. A
    ladder started on Tyr 0.30.0/Latchflo 0.16.0 must be restarted.
  - The field is additive; seed-sweep `schemaVersion` stays 9 and the ladder
    report stays 7.

## 0.39.0 - 2026-09-22

Addresses the memory limits of 16 GB Apple-Silicon hosts.

### Added

- **`hostMemoryHeadroom` validity gate (Metal).** A seed is inconclusive if, in
  any arm:
  - pressure samples are missing or failed;
  - any sample reached `critical` memory pressure;
  - more than 256 MiB was swapped out.

  vLLM Metal, macOS, and the Docker VM running Tyr and Latchflo share unified
  memory. Once the host swaps, Docker networking, control-plane requests and
  engine latency degrade together, and later arms degrade more. That is host
  contention, not an arm effect. `warn` pressure is reported but does not fail
  the gate on its own. The 0.38.0 host-pressure samples were diagnostic only.
- **`--gpu-memory-utilization`.** The value applies to every arm of a run and
  appears in the plan and the recorded engine identity. The
  `runtimeConfigurationObserved` gate now checks each arm's observed value
  against the declared one, rather than a hard-coded 0.85. The NVIDIA Compose
  service takes it from the runner.
- **`runtime.dockerVmMemoryBytes`** is recorded for Metal runs and printed at
  startup.

### Changed

- **Metal defaults to `--gpu-memory-utilization=0.4`; NVIDIA keeps 0.85.** vLLM
  Metal budgets KV cache as this fraction of the unified-memory Metal
  working-set limit, minus model weights and overhead. At 0.85 that reservation
  is several gigabytes on a 16 GB Mac. This workload can hold at most
  4 × 4,096 = 16,384 KV tokens, about 450 MiB for Qwen2.5-1.5B. At 0.4 the KV
  budget is still about three times that. KV capacity never binds for this
  workload, so scheduling and preemption behavior are unaffected. Metal
  results recorded at 0.85 are not comparable with 0.4 results. The documented
  Docker Desktop VM size for these runs is 2–4 GB.

## 0.38.0 - 2026-09-22

This release adds evidence for Metal failures the harness could not attribute
before:
- Tyr `502 upstream_error "fetch failed"` responses, where Node's `fetch`
  hides the transport reason;
- control-plane request timeouts inside Docker;
- engine slowdowns on unified-memory hosts, which process CPU/RSS cannot
  explain.

It changes no arm, workload, policy, or validity gate.

### Added

- **Host memory and thermal pressure on Metal.** On every five-second platform
  tick, the runner samples:
  - `kern.memorystatus_vm_pressure_level` and `vm.swapusage`;
  - `vm_stat` counters;
  - `pmset -g therm`.

  None of these needs root. vLLM Metal shares unified memory with the Docker VM
  that runs Tyr and Latchflo, and process CPU/RSS cannot show swap or throttling.
  Each arm reports `hostPressure`:
  - memory-pressure samples by level;
  - swap used at start and end, and its peak;
  - minimum free memory and peak compressor memory;
  - page swap-outs, swap-ins, page-outs and compressions during the arm;
  - thermal and performance warning samples, with any recorded `pmset` lines.

  Raw samples go to the telemetry file, and each arm prints a one-line host
  summary. Sampling errors are recorded but do not invalidate a seed; this is
  diagnostic evidence, not a new gate.
- **5xx causes in summaries.** Class summaries add `serverErrorCauses`. It is
  keyed by Tyr's `error.cause.code` when present, else by `error.type`, else by
  HTTP status. The `noEngineOrTransportErrors` gate evidence now carries these
  causes per arm and class.

### Changed

- **The vLLM experiment pins Tyr 0.31.0**, which adds a bounded transport
  `cause.code` to `502 upstream_error` (for example `ECONNRESET` or
  `UND_ERR_SOCKET`). It also logs one `tyr.diagnostic.v1` line per upstream
  failure; these lines reach the retained Compose logs. The runner builds a
  missing `tyr-admission-controller:0.31.0` image from a sibling checkout or
  `MOFLUX_TYR_SOURCE_DIR`. It refuses other Tyr releases unless
  `MOFLUX_ALLOW_UNPINNED_IMAGES=true`, and `MOFLUX_VLLM_TYR_IMAGE` names a
  differently tagged build. The other experiments keep Tyr 0.30.0. The
  publication check requires both vLLM pins.

## 0.37.1 - 2026-09-22

### Changed

- **The vLLM experiment pins Latchflo 0.17.1.** Latchflo 0.17.0 renews
  unchanged leases before they expire, but lending an idle class's floor still
  waited for the old lease to expire. Tyr failed closed at that boundary until
  the lent grant arrived, so a MoFlux arm could fail `managedGrantContinuity`
  from its own lending transition. Latchflo 0.17.1 commits idle-floor lending
  immediately.
  - Such a window can be shorter than the one-second managed sampler interval.
    The refusal record and the retained Latchflo events show it; the samples
    may not.
  - The runner refuses any other Latchflo release, and the publication check
    requires the 0.17.1 pin.
  - The other experiments keep Latchflo 0.16.0.

## 0.37.0 - 2026-09-22

This release adds a GPU-backed vLLM contention experiment without replacing any
existing evidence. The deliverable is source and verification only; real runs
land under a unique ignored run directory and require explicit promotion.

### Added

- **Four-arm vLLM experiment.** `vllm-fcfs`, `vllm-priority`, `static`, and
  `moflux` replay one deterministic trace against a freshly recreated single-GPU
  vLLM 0.18.0 process. Image ID, immutable Hugging Face model commit, GPU UUID,
  model alias, engine capacity and trace hash are recorded and gated.
- **Engine and GPU evidence.** The runner captures vLLM running/waiting requests,
  KV-cache pressure, preemptions and TTFT/ITL/queue/prefill/decode/inference
  histograms, mandatory `nvidia-smi` telemetry, and optional local DCGM metrics.
  MoFlux restoration is independently cross-checked against Latchflo
  per-resource episodes, native unlent-floor gauges and acknowledged-handoff
  event order.
- **Fixed-work request support.** The generic OpenAI load generator now accepts
  opt-in per-class integer priorities plus `ignore_eos`/`min_tokens` fixed-output
  requests. Defaults and all earlier request bodies remain unchanged.
- **Fail-closed proof.** Missing metrics, absent GPU telemetry, lack of observed
  queueing, runtime drift, generator saturation, trace mismatch, or engine errors
  make a seed inconclusive. Valid runs test priority, non-inferiority, lending
  benefit and admission-grant restoration as separate preregistered hypotheses.
- **Apple-Silicon companion backend.** The same four-arm design can run against
  native vLLM Metal on macOS 15+. It has its own command family, runtime identity,
  host-process CPU/RSS telemetry, proof gates, run namespace and reviewed target.
  An ephemeral bearer key protects the Docker-to-host bridge and is redacted
  from output. Metal and CUDA evidence are explicitly non-interchangeable.
- **Authenticated local OpenAI upstreams.** The generic load generator accepts
  an opt-in provider API key, forwards it as `Authorization`, and emits only a
  boolean configuration marker rather than the credential.
- **`managedGrantContinuity` validity gate.** A vLLM seed is inconclusive if a
  managed arm refused any request with a zero capacity envelope. Such a refusal
  measures a control-plane gap, not the 3/1 treatment. The gate's evidence
  lists each refusal by arm, class, time, Tyr revision and grant.
- **Latchflo 0.17.0 for the vLLM experiment.** The experiment pins
  `latchflo-control-plane:0.17.0`, which renews a live lease before it expires,
  so a healthy Tyr no longer fails closed at every lease boundary. The runner
  refuses an image for any other release unless `MOFLUX_ALLOW_UNPINNED_IMAGES`
  is set. A differently tagged build can be named with
  `MOFLUX_VLLM_LATCHFLO_IMAGE`. A missing image is built from a 0.17.0
  checkout beside `moflux-bench` or from `MOFLUX_LATCHFLO_SOURCE_DIR`. The
  other experiments keep Latchflo 0.16.0, matching their recorded evidence.
- **Control-plane diagnostics survive cleanup.** After every arm and again
  before `docker compose down --volumes`, the vLLM runner saves the Compose
  logs, the newest 1,000 Latchflo grants and events, and each managed Tyr's
  `/stats` under
  `diagnostics/<label>/` in the run directory. Files are owner-only, and
  known credentials, bearer tokens and credential-named JSON fields are
  redacted. One failed source does not discard the others, and a manifest
  records each file's status. Managed samples also record Tyr's applied limit
  revision and grant provenance. Together these make each zero-capacity window
  attributable to a specific expiry and reissue.

### Fixed

- **Size the Apple-Silicon trace for Apple-Silicon service time.** Metal now
  records and uses `metal-balanced-v1`: 16-token interactive requests at 0.25
  req/s, 32-token batch requests at 0.75 req/s, and returning interactive demand
  at 0.5 req/s. The NVIDIA corpus keeps `nvidia-decode-heavy-v1` unchanged. Its
  768-token batch work is sized for an NVIDIA GPU, not Apple-Silicon service
  time. The Metal profile preserves the same phases, four arms, 3/1 policy,
  SLOs and mandatory queueing gate without pretending raw Metal and CUDA
  throughput are comparable.
- **Separate grant gaps from token pressure.** Tyr reports `budget_limit`
  when a managed pool holds its even-revision fail-closed snapshot: zero
  concurrency, queue and token budget. Latchflo 0.16.0 produced that snapshot
  at every lease boundary, because it reissued a grant only after expiry. No
  amount of free capacity could admit such a request, so it is not token
  pressure. Metal uses the same 65,536-token envelope as CUDA, fully reserved by
  the 49,152/16,384 protected floors. Four slots of at most 256 tokens cannot
  exhaust it. The load generator now counts such refusals
  as `grantUnavailable`, per reported reason, and excludes them from
  `budgetLimited`, `concurrencyLimited` and `tokenBoundShare` in every
  experiment. Summaries add `grantUnavailableRejections` and
  `grantUnavailableSnapshots` (revision and grant ID), and keep
  `budgetRejectionSnapshots` to token refusals. The summaries classify from
  Tyr's own rejection detail, so older results summarize consistently. The
  token-pressure validity gate is unchanged: one token-budget-limited admission
  still makes the seed inconclusive.
- **Retain token-admission diagnostics in the compact result.** Class summaries
  now keep the aggregate requested, available and budget ranges plus the exact
  global concurrency/token state for every token-pressure `budget_limit`
  decision; zero-envelope refusals are listed separately. The
  critical-window digest also includes pool/class token grants, occupancy,
  borrowing and release state. Full rejection snapshots and raw telemetry
  remain in their per-arm files; `summary.json` is now sufficient to diagnose
  a token-bound seed without weakening its validity failure.
- **Make Metal evidence collection load-safe without weakening proof.** Metal
  now scrapes vLLM and Tyr once per second, samples the native process tree
  asynchronously every five seconds, uses backend-specific bounded timeouts,
  and opens a fresh authenticated metrics connection after every recreated
  server. This removes synchronous `ps` blocking and stale pooled connections;
  any remaining scrape or process-sample error still invalidates the seed.
- **Validate fixed output against the selected backend profile.** The seed
  proof previously computed expected completion tokens from the CUDA constants
  even during a Metal run. It now receives the exact recorded workload, with a
  regression fixture proving a Metal result is rejected under the wrong
  profile.
- **Reject vacuous all-zero SLO comparisons.** At least one direct arm must now
  produce positive contention-window interactive SLO goodput. A seed where
  FCFS and native priority both deliver zero useful requests is inconclusive;
  equality at zero can no longer appear as support for H1 or H2.
- **Honor the current Hugging Face credential name.** Revision resolution,
  native Metal inheritance, NVIDIA Compose and the summary marker now recognize
  `HF_TOKEN`; `HUGGING_FACE_HUB_TOKEN` remains a compatibility alias. Neither
  credential is written to evidence or sent to the inference endpoint.
- **Unambiguous native vLLM API-key startup.** The ephemeral Metal key now has
  a fixed alphabetic prefix and is bound as `--api-key=<value>` in one argv
  token. A base64url key beginning with `-` can no longer be reinterpreted by
  argparse as another option and make `vllm serve` exit with “expected at least
  one argument.” The fixture pins the exact dash-prefixed regression case.
- **vLLM Metal fixed-output compatibility.** vLLM Metal 0.29.0 rejects the
  logits-processor-backed `min_tokens` sampling control. Metal requests now
  omit that field while retaining `ignore_eos` and `max_tokens`; CUDA keeps
  `min_tokens=max_tokens`. Excluded warm-up now parses the stream, rejects a
  structured error frame even when HTTP status is 200, and requires observable
  generated output instead of accepting any non-empty response body.
- **Fail closed on false OpenAI-stream successes.** The load generator now
  rejects unexpected non-2xx statuses, OpenAI SSE error objects, missing
  terminal `[DONE]` frames, and empty fixed-output streams. It records bounded
  status/body diagnostics and never adds these attempts to success, TTFT or
  latency distributions. The vLLM proof independently requires exact expected
  completion-token totals, prompt usage for every success, and positive TTFT
  and end-to-end request histogram populations in every arm; metric names with
  zero activity no longer satisfy the evidence gate.
- **Current vLLM Metal capability detection.** The native preflight now queries
  `vllm serve --help=all`. Current vLLM releases abbreviate plain `--help` by
  configuration group, which made the runner falsely report that an installed
  `--scheduling-policy` option was missing before any evidence was written.
- **Log-safe Metal runtime inspection.** The Python runtime probe now prefixes
  its JSON record with a unique marker and parses only that record. Informational
  lines emitted while importing vLLM no longer make the preflight parse the
  entire mixed stdout stream as JSON.

### Evidence safety

- Runs write only to `results/runs/vllm-contention/<run-id>/` and refuse an
  existing directory. `results/vllm-contention.json` and its companion directory
  are protected reviewed-evidence targets reachable only through explicit
  publication. No vLLM result is included in this release.
- Apple Silicon runs use `results/runs/vllm-metal-contention/<run-id>/`; their
  reserved `results/vllm-metal-contention*` publication paths are independently
  protected and cannot overwrite the CUDA corpus.
- The summary states that MoFlux does not reclaim GPU execution or vLLM KV
  cache. Grant restoration, occupancy recovery and engine preemption remain
  distinct observations.

## 0.36.0 - 2026-09-11

This release moves the successful one-slot local-inference reserve from an
experimental borrower-ceiling workaround into Latchflo 0.16.0's native policy
model. The published 0.34.0 baseline and 0.35.0 evidence remain historical
artifacts; new runs identify the mechanism explicitly.

### Changed

- **Pin licensed runs to Latchflo 0.16.0.** Tyr remains 0.30.0,
  async-bulkhead-llm remains 3.17.0, async-bulkhead-ts remains 1.0.1, and the
  local runtime remains Ollama 0.12.3 with `qwen3:0.6b`. Existing generated
  `.env` files migrate only the local default Latchflo image tag; custom registry
  references remain untouched.
- **Use native unlent concurrency in the local follow-up.** The
  `unlent-concurrency-1` profile restores batch's `globalMaxConcurrent` from 3
  to the baseline value 4 and sends
  `globalUnlentProtectedConcurrent: 1` on interactive in the lending pool.
  Latchflo may release at most two of interactive's three protected slots, so
  the same one-slot reserve is now represented by the control-plane policy
  rather than by narrowing the borrower. The profile records
  `implementation: latchflo-native-unlent-concurrency`.

### Added

- **Native unlent-concurrency runtime proof.** The local capacity invariant now
  checks the applied protected concurrency floor as well as the existing unlent
  token floor. Any usable Tyr sample below the configured native concurrency
  slice fails closed. The runner also scrapes Latchflo 0.16.0's
  `latchflo_admission_class_unlent_protected_concurrent` gauge; a native-unlent
  seed is invalid unless allocator-side evidence confirms the reserve.
  `verify:local:contention:unlent` separately proves the configuration carries
  the native field only on the lending arm and that a below-floor synthetic
  sample is rejected.
- **Dry-run mechanism visibility.** The local-contention plan now prints the
  selected implementation, making it obvious before Docker starts whether a run
  is using the historical fully-lendable baseline or the native-unlent profile.

### Preserved

- The 105-second workload, five deterministic publication seeds, 3/1 nominal
  protected partition, token policy, 15-second grant TTL/restoration objective,
  H1/H2 thresholds, direct-arm drain censoring, and exact Tyr/Latchflo H4
  ordering proof are unchanged. This release changes the enforcement mechanism,
  not the experiment's acceptance criteria.

## 0.35.0 - 2026-09-09

This release adds the follow-up experiment prompted by the published 0.34.0 local-contention result. The baseline evidence remains a separate corpus and is not rewritten by this experiment.

### Added

- **Unlent-concurrency follow-up profile.** `npm run demo:local:contention:unlent` replays the same three arms, five deterministic seeds, workload timing, 3/1 protected concurrency split, token policy, grant TTL, and H1/H2 thresholds as the baseline. The single policy change is `batch.globalMaxConcurrent: 4 -> 3`. With a physical ceiling of four and a batch floor of one, batch can borrow at most two interactive slots, leaving one physical slot it can never occupy.
- **A separate evidence corpus** at `results/local-inference-contention-unlent-concurrency.json` plus its per-seed directory. Runs write under `results/runs/local-inference-contention-unlent-concurrency/<run-id>/` and require explicit promotion, so the 0.34.0 negative baseline stays immutable and citable.
- **Focused verifier** `npm run verify:local:contention:unlent`, which proves the follow-up keeps the 3/1 protected partition, physical ceiling, trace generator and managed-arm symmetry while reducing only the batch borrowing ceiling.
- **Higher-resolution H4 proof for local contention.** Each managed arm now establishes a synchronous Tyr 0.30.0 `admission-provenance.v1` sequence baseline before measured load starts, retains sequence/counter changes without duplicating the full ring into every 250 ms sample, and uses exact `admittedAt` plus provenance sequence windows to resolve apparent post-demand borrow growth. A sampled occupancy increase is cleared only when exact provenance proves the newly observed admission preceded protected demand; lost, incomplete or non-unique provenance is explicitly inconclusive and fails closed.
- **Correlated class-handoff timelines.** Local contention now reads Latchflo's full 1000-event window, groups `admission_class.handoff_*` records by `handoffId`, records prepare/first-ACK/commit/abort timestamps, requires the first ACK for every drain grant named by the prepare event to precede commit, and reports bounded-window truncation as indeterminate rather than mislabeling a missing predecessor event as an unsafe commit.

### Changed

- The follow-up calls the one-slot reserve an **unlent concurrent floor**, but does not invent a Latchflo field that does not exist. Latchflo 0.15.0 has an unlent-token primitive but no `globalUnlentProtectedConcurrent` wire field, so the experiment enforces the reserve through Tyr's batch class ceiling. The summary records `implementation: borrower-class-ceiling` explicitly.
- H4a/H4b remain absolute gates, but their evidence authority is stronger. `noUnsafeHandoff` now means a correlated required-ACK ordering violation; a truncated event history fails the separate `handoffProofComplete` gate. `noBorrowGrowthAfterDemandReturn` now uses exact Tyr provenance to settle sampler-boundary races; missing exact ordering fails `borrowOrderingProofComplete`. Neither path turns uncertainty into success.

### Fixed

- **Do not abort a local-contention sweep when the unmanaged direct arm is still making progress at the 300 s hard drain ceiling.** The direct arm now runs the load generator with `--drain-timeout-mode=censor`: every survivor is snapshotted with its request id, class, phase, status, observed output and age; it remains a failed logical request, receives no synthetic TTFT/latency, and contributes zero SLO goodput. The shared abort then tears down the client streams, and the runner force-recreates Ollama and waits for readiness before another arm is measured so grandfathered direct work cannot contaminate it. A true no-progress idle stall still fails, and every managed arm retains the historical fail-on-drain behavior.
- **Keep descriptive TTFT ratios null when the MoFlux contention distribution is missing.** JavaScript's `Number(null) === 0` caused a seed with zero MoFlux contention completions and a real direct tail to print a `0` TTFT ratio. `observed()` now rejects null/undefined/empty values before numeric coercion, and the verifier covers the one-missing-side case. This does not change H1, which remains based on SLO goodput.

## 0.34.0 - 2026-09-04

This release is instrumentation, benchmark semantics, and reliability. The
local-contention experiment itself is deliberately unchanged — same workload
timing, same interactive and batch RPS, same 3/1 protected concurrency, same
token floors, same physical concurrency, same 15 s grant TTL and restoration
SLO, same H1 and H2 thresholds, same five publication seeds — so the corrected
instrumentation evaluates the same experiment the 0.33.2 run failed.

No claim is made that restoration performance improved. Nothing here observes or
controls a GPU, an Ollama scheduler slot, a KV cache, or upstream capacity
reclamation. The benchmark remains an admission-control experiment.

### Fixed

- **Preserve the original load-generator failure when rendering its diagnostic-log path.** The first real use of the new persisted failure log exposed a bug in the error branch itself: `repoRelative(diagnosticsFile)` omitted the repository root, so a genuine direct-arm drain timeout was followed by `TypeError [ERR_INVALID_ARG_TYPE]` and the wrapper obscured its own clean failure message. The path is now rendered with `repoRelative(diagnosticsFile, ROOT)`, and `demo/verify-local-contention.mjs` pins that exact root-aware call. The underlying 300 s drain ceiling is unchanged.
- **Stop a multi-seed sweep from dying on an expired benchmark credential.** `demo/identity-fixture-lib.mjs` minted its JWTs once per process with a one-hour expiry and handed the same strings to every request for the life of the run. A five-seed local-contention sweep takes over an hour of wall clock, so 0.33.2's died in seed 5's MoFlux warm-up on `moflux warm-up could not complete batch 1/5 (last HTTP 401)` at 64 minutes. The fixture now re-mints on access as a token approaches expiry (`IDENTITY_TOKEN_TTL_SECONDS`, `IDENTITY_REFRESH_SKEW_SECONDS`), and every existing `identity.tokens.<name>` call site is an accessor rather than a cached string, so `demo/tenant-fairness.mjs` gains the same protection. Lengthening the lifetime was rejected as a fix: it only moves the cliff to whichever sweep outgrows the new guess.
- **Give each minted credential a distinct `jti`.** `iat`/`exp` have second granularity, so two mints inside the same second produced byte-identical tokens — which made a forced refresh after a 401 hand the server back the credential it had just refused, and made the fingerprints in a diagnostic unable to tell the retry from the original attempt.
- **Correct the post-demand borrowing invariant to measure encroachment against the nominal partition.** Tyr's `borrowedConcurrent` is occupancy above a class's *applied* floor, and a class whose own floor has been lent away while it was idle reports its first perfectly legitimate request as borrowing. That produced the 0.33.2 seed-4 failure at 29.896 s — inside the batch-uses-idle-capacity phase, with the interactive floor whole and untouched at three slots and one interactive request still decoding from phase 1. The 0.33.2 allowance for "contemporaneously released non-interactive capacity" missed it by one sample, because Latchflo had already withdrawn batch's release before Tyr applied the restored floor. Because the floors sum to the physical ceiling, occupancy above a class's own *nominal* floor is exactly the occupancy that can be coming out of another class's reserve, and that is what is now checked.
- **Recognise demand return from rejections and from the controller's demand state, not only from admissions.** The 0.33.2 rule (`inFlight > 0 || recentAdmissions > 0`) was blind in precisely the case restoration exists for: a class returning to a pool whose every slot is held by borrowers is refused on every attempt, so it is never admitted and never in flight. Across the four completed 0.33.2 seeds this produced eight lending episodes, zero restoration-required episodes and a `null` restoration latency, while the sampled series showed interactive being refused for the entire twenty-five-second contention window.
- **Stop reporting a lending episode with `restoredAtMs` set and `demandReturnedAtMs` null.** A floor that comes back because a lease rolled over is a `passive-return`, not a restoration, and is never counted as one. Every lending episode now lands in exactly one outcome — `restored`, `unrestored`, `passive-return`, or `open-at-end-of-run` — and the four counts sum to the episode total.
- **Report `null`, not `0`, for percentiles over an empty distribution.** `load/loadgen.mjs`'s `percentile` returned `0` for an empty bucket, so a contention window in which every interactive request was rejected reported `ttftP95Ms: 0` and read as the fastest window in the run. Counts and rates stay numeric — zero completions really is zero goodput, which is a measurement — and ratios derived from a missing distribution are `null` rather than zero. Prometheus latency/TTFT series are omitted for a class with no completions in the rolling window instead of publishing a zero.

### Added

- **Persist per-arm load-generator diagnostics and include the child output tail on failure.** A non-zero loadgen exit used to collapse to `load generator failed for <arm> (exit N)`, discarding the stdout/stderr that distinguishes a drain timeout, transport failure, Ollama error, or harness exception. Every local-contention arm now writes a sibling `<arm>-seed-<n>.loadgen.log`, and a failed arm reports both the bounded in-memory tail and the repo-relative path to the full log. The persistent log header intentionally omits argv because managed-arm arguments contain bearer credentials; regression coverage proves the log retains stdout/stderr without copying a secret argv value.
- **Demand-state transitions as first-class evidence.** `capacityInvariantViolations` now emits a `demandTransitions` series for both classes, recording the state change, what proved it, and the grant, occupancy, released capacity and admission/rejection counters that were true at that instant.
- **`summarizeDemandTransitions`: the cross-source timeline of the 60 s demand return.** It reconciles three clocks — the immutable trace, the load generator's own reject/admission records, and the 250 ms `/stats` sampler — onto one origin via a measured `loadgenSkewMs`, reporting generator-side instants as `null` rather than aligning them by assumption when that skew is unknown. From the summary alone a reader can now answer when interactive demand resumed at the generator, when Tyr first decided anything about it and which way, when the benchmark marked the class active and on what evidence, whether its capacity was lent at that instant and by how much, how much the other class held, whether any new borrowing followed, and when restoration began.
- **`criticalWindowDigest`: a deduplicated per-sample digest of the 50–70 s interval**, with identical consecutive samples collapsed and both borders always retained, so the interval either side of the resume is diagnosable from the summary rather than from a 600 KB per-seed capacity file.
- **`occupancyRestorationLatencyMs` alongside `restorationLatencyMs`.** The first is the controller reissuing the grant; the second is the protected class being able to *use* its floor. Restoration here is non-preemptive, so the second is bounded by the borrowers' remaining decode. On the 0.33.2 diagnostic seeds the grant came back in 0–394 ms and the capacity in 15–42 seconds; a summary reporting only the first prices restoration at nothing. Both are checked against `restorationSloMs` and both breach counts are reported.
- **Restoration-episode fields**: `demandReturnEvidence`, `restorationStartedAtMs`, `lentConcurrentAtDemandReturn`, `borrowedConcurrentAtDemandReturn`, `grandfatheredBorrowersAtDemandReturn`, `withinRestorationSlo`, `occupancyWithinRestorationSlo`, and `outcome`.
- **Structured managed-arm warm-up diagnostics.** Every failed warm-up attempt records seed, arm, pool, workload class, request index, attempt, HTTP status, a bounded response body or transport error, whether an auth token was present, its fingerprint, its issue and expiry times, elapsed benchmark time, and whether credentials were refreshed for that attempt. They are carried in `diagnostics.managedArmWarmupFailures` whether or not the run recovered, alongside the credential TTL, refresh skew, and the state of each identity. A 401 or 403 is retried exactly once behind a forced re-mint — a hypothesis being tested, not a loop papering over the failure — and both attempts are recorded. Bearer tokens are never written to a summary; a twelve-character fingerprint identifies a credential and reveals nothing.
- **`classDemandActivity` and `classEncroachment`** as named, tested primitives, so "is this class asking for its capacity" and "is this class occupying someone else's floor" have one definition each rather than an inline expression per call site.

### Changed

- **Split H4 into H4a and H4b.** `h4aNoUnsafeCapacityTransfer` covers capacity-transfer safety: no class-ceiling violation, no pool or floor-sum over-allocation, no unlent-slice breach, and no handoff committed without its required acknowledgement. `h4bNoBorrowingAfterProtectedDemandReturn` covers timing: demand-return recognition, new loans stopping, grandfathered borrowers draining without their freed slots being refilled, and restoration convergence. An acknowledged-and-aborted-safe handoff is no longer described as an unsafe capacity handoff because borrow growth occurred at a suspect instant, and a failed run now names which half failed.
- **Ratchet the post-demand borrowing entitlement down as grandfathered borrowers drain.** Comparing levels alone let a borrower finish and be immediately replaced without the check noticing, because encroachment never exceeded its baseline. A slot a grandfathered borrower gives back belongs to the protected class again and may not be lent out while its owner is still asking.
- Rename the seed gate `noBorrowGrowthAfterRestoration` to `noBorrowGrowthAfterDemandReturn`. The old name said "restoration" but the check has never been about restoration — it is about what happens once the owner asks again, whether or not any restoration has yet occurred.
- Bump MoFlux Bench to 0.34.0. Runtime pins remain Tyr 0.30.0, Latchflo 0.15.0, async-bulkhead-llm 3.17.0, async-bulkhead-ts 1.0.1, Ollama 0.12.3, and `qwen3:0.6b`.

### Compatibility

- `hypotheses.h4` is retained for one release as the conjunction of `h4a` and `h4b`, and the seed-level `safety.noBorrowGrowthAfterRestoration` key is retained as an alias for `safety.noBorrowGrowthAfterDemandReturn`. `invariants.borrowedGrowthAfterRestoration` aliases `invariants.borrowGrowthAfterDemandReturn`. A reader on the 0.33.x schema sees the real verdict rather than `undefined`.
- Latency and TTFT percentile fields that previously read `0` on an empty window now read `null`. This is a deliberate breaking change to a misleading value, and it affects `load/loadgen.mjs` output for every benchmark that uses it. Counts, rates and goodput are unaffected.

### Testing

- `demo/verify-local-contention.mjs` gains deterministic fixtures for: credentials remaining valid and being refreshed across a sweep longer than one token lifetime, including that the diagnostic never serializes a bearer token; zero-observation percentiles returning `null` across windows, whole-run distributions, ratios and aggregates while counts and rates stay numeric; demand `idle -> active` transitions with the evidence that produced them; interactive demand returning while capacity is lent, detected through rejections alone; lending without a subsequent demand return *not* being counted as restoration-required; demand return while capacity remains borrowed *being* counted as restoration-required; restoration completion recording correct grant-side and occupancy-side timestamps and latencies; borrow growth being permitted during the batch-only idle-capacity phase; the 29.896 s seed-4 boundary condition reproduced as a regression fixture and asserted clean; new non-grandfathered borrowing being flagged once protected demand genuinely returns, including a refilled slot after attrition; an aborted handoff not being classified as unsafe and passing both halves of H4; and committed-without-acknowledgement remaining an absolute H4a failure. Every pre-existing safety fixture is preserved.

## 0.33.2 - 2026-09-03

### Fixed

- Refine the local-contention H4 borrowing invariant so a restored interactive floor does not reserve capacity another class has explicitly released. The 0.33.1 real seed exposed a false positive where batch `borrowedConcurrent` moved from 0 to 1 after the interactive floor was whole, but that request was backed by batch's own still-released one-slot floor. The proof now establishes a grandfathered borrower baseline for each active protected-demand episode and permits additional borrowing only up to contemporaneously released non-interactive concurrency; growth beyond that allowance still fails H4.
- Stop using recent-admission/rejection counters as a proxy for current protected demand in this invariant. H4 now keys off the applied demand/restoration state, so stale activity counters cannot permanently suppress legitimate lending after the protected workload becomes idle again.

### Changed

- Bump MoFlux Bench to 0.33.2. The local-contention workload, SLO thresholds, runtime pins, and 0.33.1 phase/restoration fixes are unchanged; this patch only corrects H4 attribution.

## 0.33.1 - 2026-09-03

### Fixed

- Attribute local-contention phase metrics by each request's immutable trace arrival time rather than completion time. Slow local inference can finish minutes after its arrival; completion-time bucketing erased the direct arm's idle/contention samples and made H1 undefined even when the intended contention window was exercised.
- Define H1 on **interactive SLO goodput** instead of survivor-only TTFT. A contention-window interactive request now counts as useful only when it succeeds with TTFT <= 5 s and completion latency <= 30 s; MoFlux must improve that useful-work rate over direct Ollama by at least 0.04 req/s. Descriptive successful-request TTFT/goodput remain reported but cannot by themselves pass H1.
- Stop treating already-running borrowed work as capacity creation after a protected floor is restored. The hard invariants remain class ceilings, pool ceilings, floor sums, and the unlent token slice; the adaptive safety check now fails only when observed batch borrowing **grows** after protected interactive demand has returned and its floor is restored.
- Require restoration only for lending episodes where protected demand actually returned. Capacity may remain lent at end-of-run while its owner stays idle without being misclassified as an unrecovered floor.
- Exclude lease-gap samples from lending/restoration episode derivation. A moment with no usable grant is a short-lease availability cost, not a policy decision to lend a floor; this prevents the rigid `static` arm from fabricating lending episodes at grant rollover.
- Make managed-arm warm-up retry attributable local HTTP 429s after a usable grant is present, while keeping non-429 failures fatal. Warm-up is a benchmark precondition and must not fail randomly because it lands in the deliberate short-lease gap.
- End warm-up with interactive traffic and wait for the nominal interactive protected floor before measured traffic begins. This removes warm-up demand state as a hidden arm-order variable and prevents the MoFlux arm from starting measurement with an already-lent concurrency floor.

### Changed

- Bump MoFlux Bench to 0.33.1. Runtime pins remain Tyr 0.30.0, Latchflo 0.15.0, async-bulkhead-llm 3.17.0, async-bulkhead-ts 1.0.1, Ollama 0.12.3, and `qwen3:0.6b`.
- Keep the 0.33.0 workload unchanged. These are measurement/proof correctness fixes derived from the first real local-contention seed, not tuning intended to make MoFlux pass.

## 0.33.0 - 2026-09-03

### Added

- Add `demo/local-contention.mjs` (`npm run demo:local:contention`), a local-inference **workload-isolation** benchmark. Three arms — `direct` straight to Ollama, `static` with fixed per-class protected floors, and `moflux` with identical floors that Latchflo may lend while idle and must restore on demand — replay one immutable five-phase trace against one Ollama container serving one model. `static` and `moflux` partition identical capacity and differ only in whether `admissionClassDemandPolicy` is enabled, so a difference between them has exactly one candidate cause.
- Add `demo/local-contention-lib.mjs`: arm descriptors, the Latchflo pool definitions for both managed arms, per-class metric aggregation, capacity-invariant checking against sampled applied grants, lending/restoration episode derivation, and the benchmark's own `localContentionProof`. Every gate carries its observed value, its threshold, and the reason it exists.
- Add `demo/ollama/compose-contention.yaml` with one Ollama, one Latchflo, and one Tyr per managed arm, plus `demo/ollama/tyr-static.yaml` and `demo/ollama/tyr-moflux.yaml`. One Tyr per arm rather than one Tyr with two pools: Tyr routes to a pool by model prefix, so two pools in one process would force the arms to send different model strings, and the premise of the benchmark is that both workload classes share one model on one server.
- Add an optional second interactive arrival window to `load/trace-lib.mjs` (trace version 3, `--interactive-resume-*`). A control plane cannot lend a floor it never observes idle, so the workload has to contain an interval in which interactive demand is genuinely absent while batch runs. The addition draws from its own named RNG stream, so every version-1 and version-2 trace still hashes byte-identically — verified against the committed `results/tenant-fairness/` and `results/video-seed-sweep/` corpora.
- Add `borrow` and `contention` phase sub-windows to the load generator's per-class summary when the resume window is configured, plus per-class `inputTokens`/`inputTokensReported` and an opt-in `--temperature`. The temperature flag is omitted by default so the request body stays byte-identical to previous releases against the provider simulator, which has no temperature to honour.
- Add `demo/verify-local-contention.mjs` and `demo/LOCAL-CONTENTION.md`. The tests cover the locality guard, remote-endpoint rejection, trace determinism including the preserved historical hashes, arm configuration, protected-floor and capacity-invariant arithmetic, lending episodes, handoff classification, metric aggregation, proof pass **and fail** behaviour, evidence serialization, publication registration, and CLI validation — against fixtures, with no Docker and no weights.
- Register `results/local-inference-contention.json` and `results/local-inference-contention/` as reviewed-evidence paths, deliberately separate from `local-inference-compatibility`. The 0.32.0 corpus measures compatibility on an unsaturated server; publishing this one over it would replace evidence for one claim with evidence for a different one under a name that still said the old thing.

### Changed

- Bump MoFlux Bench to 0.33.0. Licensed runs stay on Tyr 0.30.0, Latchflo 0.15.0, async-bulkhead-llm 3.17.0, async-bulkhead-ts 1.0.1, and Ollama 0.12.3 with `qwen3:0.6b`.
- The contention benchmark's locality guard is strictly stronger than the compatibility benchmark's: its arm endpoints are derived from constants on loopback, so there is no endpoint flag to override at all. `verify:publication` fails the release if a `--direct-url`-style flag or a provider credential appears in it.

### Measured

- **Concurrency on this server is genuinely scarce, and that was measured before the benchmark was designed.** On the reference host — 8 CPUs available to Docker, no GPU passthrough — `qwen3:0.6b` decodes at a roughly constant aggregate rate regardless of load: 10.5 tok/s at one concurrent request, 10.6 at two, 10.0 at three, 12.5 at four, with four concurrent requests taking about four times as long as one. Admitting a batch request really does cost an interactive one, which is the precondition for any isolation result to mean anything, and it is also why nothing here transfers to a GPU-backed server with real batching.
- **Lending and restoration are not symmetric in Latchflo 0.15.0, and the benchmark is built around the measured behaviour rather than the documented intent.** Raising a protected floor requires the borrower to give capacity back, so the allocator stages an acknowledged handoff and commits without waiting for the grant lease. Lowering one strands nobody, needs no drain, skips the handoff path entirely, and is deferred to the next grant issuance — which happens only after the current lease expires. At the 240-second lease the tenant-fairness scenario uses, a released interactive floor was correctly computed by the controller and **never once applied**, across 94 samples of a 160-second run. The benchmark therefore runs a 15-second lease, and phase 3 is 35 seconds so a lend has room to land.
- **A short lease costs a brief ungranted window at every expiry.** Latchflo issues the replacement grant only after the old one is gone, so the pool momentarily holds nothing and Tyr admits nothing. Measured at a 15-second lease, that was 8 of 219 idle samples. The run reports it as `leaseGapSamples`/`leaseGapShare`, a gate fails the run past 10% of samples, Latchflo's reconcile and poll intervals are tightened to 250 ms to shrink it, and both managed arms carry the identical lease so it is never a variable between them.
- With the interactive floor lent, batch was observed holding all four slots (`borrowedConcurrent: 4`) while the applied grant retained exactly the 1,200-token unlent slice — the `unlent_floor` mechanism withholding allocation rather than reclaiming anything. Restoration after interactive demand returned was observed in the data plane at 458 ms.

### Fixed

- Keep `npm run demo:local:contention:doctor` side-effect free. An earlier draft called `ensureDemoEnv` before Docker preflight, so even a doctor run that immediately reported “Docker unavailable” created `demo/moflux/.env`; `verify:publication` then correctly refused the working tree. The doctor path now checks prerequisites without creating or migrating the local env file, matching the 0.32.0 compatibility benchmark's no-write preflight behaviour.
- Classify an aborted admission-class handoff as the safe outcome it is. An abort is the control plane declining a reallocation whose preconditions lapsed — an expired source lease, changed membership, a rejected drain grant — and nothing is handed over. An earlier draft of the analysis counted it as an unsafe handoff, which would have failed H4 on runs where the control plane behaved correctly; a short lease produces aborts routinely. It is now priced as slower restoration, with its reasons recorded, and only a commit whose drain grants were never acknowledged counts against the safety gate.

### Safety

- The contention benchmark has no spend guard for the same reason the compatibility one does not: a self-hosted server has no price from which to compute a worst-case bill. The locality guard covers every arm endpoint, the Ollama upstream, and the control plane, runs before the first request, and cannot be disabled — there is no flag to disable. No provider credential is read or sent.
- The stack publishes Ollama on **11436**, neither the host default 11434 nor the 11435 the compatibility stack uses, so a `--keep-stack` leftover cannot be measured while the summary names the pinned server.
- The model volume is declared external so every run can tear the stack down with `--volumes` — a clean control plane with no grant, agent token, or pool row inherited — without collecting half a gigabyte of weights along with it.

### Unchanged

- `results/local-inference-compatibility.json` is untouched and keeps saying exactly what it said: a compatibility result whose deltas are not quotable. This release adds a second corpus; it does not rewrite the first as if it had proved workload protection.

## 0.32.0 - 2026-09-03

### Added

- Add `demo/local-inference.mjs` (`npm run demo:local`), an unmetered benchmark against a self-hosted Ollama server. It replays the same paired, alternating-order design as the OpenAI compatibility path, so the two arms differ only by whether the request passed through Tyr, and it needs no API key.
- Add `demo/ollama/`, the local inference stack: a pinned Ollama server and one Tyr whose only configured upstream is that server on the compose network. Its pool is pinned to `maxConcurrent: 1` to match `OLLAMA_NUM_PARALLEL=1`, because an admission bound above the server's real concurrency sheds against capacity that does not exist.
- Add `demo/local-inference-lib.mjs` with the locality guard, the Ollama-shaped request body, per-arm aggregation, and a `decodeTokensPerSecond` reported per arm — on a local run the proxy and the model share the machine, so a decode-rate gap between arms is the signal that they are competing for the same cores.
- Add `demo/verify-local-inference.mjs`, covering the request body Ollama actually reads, arm asymmetry, usage accounting, warm-up disclosure, and every branch of the locality guard. It runs against loopback stubs, so it needs neither Docker nor weights.
- Add `deltas.steadyState` and `acceptance.steadyStateMeasured` to the local summary. A run with no more pairs than the warm-up count labels its own deltas as unquotable and says so on stdout, because such a run routinely reports the proxied arm beating the direct one — whichever arm went first paid to load the weights. It still passes: every request succeeding is a real compatibility result, and failing the run would discard the half that is valid.
- Add `OLLAMA_VERSION`, `DEFAULT_OLLAMA_IMAGE`, and `DEFAULT_LOCAL_MODEL` to `demo/env-lib.mjs`, and `MOFLUX_OLLAMA_IMAGE` / `MOFLUX_LOCAL_MODEL` to the generated `.env` and `.env.example`. A `.env` written by an earlier release gains both keys on next use rather than failing at compose with an unset-variable error naming a variable the operator never chose to omit.

### Changed

- Bump MoFlux Bench to 0.32.0 and pin the local inference runtime to Ollama 0.12.3 with `qwen3:0.6b` as the default weights. Licensed runs stay on Tyr 0.30.0, Latchflo 0.15.0, async-bulkhead-llm 3.17.0, and async-bulkhead-ts 1.0.1.
- `demo/local-inference.mjs` creates `demo/moflux/.env` only when it is actually starting containers. A `--manage-stack=false` run against an already-running server now writes nothing into the working tree; the previous unconditional call is what made the verification suite leave a file behind that `verify:publication` then refused.

### Fixed

- Fix the intermittent `demo/verify-presenter.mjs` failure that 0.31.0 recorded as a known flake. It was a race that let the presenter measure the wrong server. `arms/replica.mjs` binds `0.0.0.0` and the test's Tyr doubles bind `127.0.0.1`, which the OS treats as different addresses, so a double's `listen` succeeded while a replica was still serving that port — no `EADDRINUSE`, and therefore no retry from a helper called `listenWhenFree`. Connections to `127.0.0.1` then reached the more specific bind. The handoff was triggered by the baseline summary file appearing, which the load generator writes *before* `present.mjs` scrapes replica metrics. `listenWhenFree` now waits until nothing accepts a connection on the address, since reachability rather than `EADDRINUSE` is the property that matters. 6/6 runs pass where 2/5 did before, and `npm run verify` completes at 45/45.
- Assert that a `/metrics` scrape came from the server the caller intended. `readTyrMetricsTexts` and `readLocalAdmissionDecision` request the identical URL on the identical ports and expect different servers, so a URL never established who answered. The replica direction failed loudly because `replica_*` series were missing; the Tyr direction would have found no `tyr_*` series and **aggregated them to zero**, publishing a wrong measurement rather than raising. Both now name the mismatch instead.
- Complete the abandoned `demo/openai/` → `demo/ollama/` rename by reverting it. The three YAML files it moved are OpenAI stack configs, and both callers still resolved `demo/openai/`: `demo/openai-live.mjs` and `demo/openai-overload.mjs` pointed at a compose file that did not exist, so **every live OpenAI demo was broken from 0.31.0 until now**. `verify:publication` had been updated to the new paths and so passed throughout, which is why it went unnoticed. The directory keeps the name matching its contents, and `demo/ollama/` now holds the Ollama stack the name implies.

### Measured

- The benchmark was run end to end against `tyr-admission-controller:0.30.0` and `ollama/ollama:0.12.3` serving `qwen3:0.6b`. Over 20 pairs at 32 maximum output tokens, both arms completed 20/20 requests and **exactly 640 completion tokens each** — `temperature: 0` and a per-pair `seed` make the two arms replay the same decode, which is what makes the comparison a measurement of the proxy rather than of two different completions. Median added latency through Tyr was **+30.09 ms**.
- Median decode rate was 9.09 tok/s direct against 7.72 tok/s proxied. That gap is the cost of the server sharing a machine with the proxy, which no hosted run would show, so it is a property of this topology and is not a general proxy-overhead figure. Nothing from these runs is committed to `results/`.
- The stack publishes Ollama on host port **11435**, not the default 11434. The first end-to-end attempt failed with `address already in use` against the verifying machine's own Ollama. Anyone wanting a local inference benchmark is disproportionately likely to be in that state, and failing is the good outcome: binding the default port could have measured the operator's server, with their concurrency settings and their loaded model, while the summary named the pinned one. The container port is unchanged, so Tyr still reaches `http://ollama:11434`.

### Safety

- The local benchmark has no spend guard, so it has a locality guard instead. `--direct-url` and `--moflux-url` must both resolve to a loopback, private, link-local, or single-label address, checked before the first request and **not overridable by any flag** — `verify-publication` fails the release if such a flag appears. A self-hosted server has no price from which to compute a worst-case bill, so the substitution is only sound while the upstream genuinely cannot bill anyone; pointing this benchmark at a metered provider is refused, and that run is `npm run demo:openai`, which enforces a cost ceiling.
- The locality guard fails closed on addresses it cannot positively classify. A public IPv6 address contains no dot, so the rule admitting single-label container names classified every one of them — a provider's included — as local. IPv6 and dotted-quad literals are now decided entirely by their own range rules and never reach the name-shaped ones; the cost is that an unusually written local address such as an IPv4-mapped `::ffff:7f00:1` is refused rather than admitted.
- `demo/local-inference.mjs` sends no credential in either arm and reads no `OPENAI_API_KEY`. A self-hosted server has none, and inventing a bearer token would give a benchmark with no secret something to leak.
- The local benchmark builds its own request body rather than reusing `buildOpenAIRequestBody`. That builder emits `max_completion_tokens` and `reasoning_effort`, which are hosted-OpenAI spellings; Ollama reads `max_tokens` and silently ignores the others, so the output cap would not have been applied and run length would have been set by the model instead of the flag. Stream parsing stays shared — that half really is compatible.

### Unchanged

- The committed `results/` corpus is untouched. No local inference evidence is published: 0.32.0 ships the benchmark and its verification, not a measured claim about what a local proxy costs.
- The Responses API arm has no local counterpart. Ollama implements only Chat Completions, and `--openai-api=responses` is refused rather than quietly served from the chat surface.


## 0.31.0 - 2026-09-03

### Added

- Add `demo/restoration-contract-lib.mjs`, which builds and validates the per-resource restoration contracts Latchflo 0.15.0 requires. Every rule Latchflo enforces is mirrored locally so a bad split fails before Docker with a message that names the benchmark flag rather than a wire path.
- Add `demo/restoration-enforceability-lib.mjs`, the analysis for what a restoration mechanism actually guarantees. It reads Tyr 0.30.0's `tyr.restoration` block, Latchflo 0.15.0's per-resource episodes and unlent-floor gauges, and the load generator's own losses, then pairs each enforceability claim with its bill.
- Add the restoration-enforceability ladder to the tenant-fairness scenario behind `--restoration-ladder` (`npm run demo:restoration`). Two new arms replay the same trace through `sim-unlent` (an allocation-enforced token slice) and `sim-deadline` (that plus Tyr's bounded borrowed-slot deadline), so the release mechanism is the only variable against the existing `sim-adaptive` arm.
- Add `sim-unlent` and `sim-deadline` pools to the four class-scenario Tyr configs, and the `unlent` admission-class policy that withholds exactly half of each protected token floor from borrowing.
- Add `borrowedDeadlineAbandoned`, per-request abandonment snapshots, and `bench_borrowed_deadline_abandoned_total` to the load generator, plus `demo/verify-restoration-enforceability.mjs` covering contract shapes, unlent-slice rules, stats parsing, episode evidence, gauge scoping, and cost accounting.
- Add `demo/version-lib.mjs` so runtime capability gating is shared rather than duplicated per analysis module, and move `admission-timing-lib`'s private copy of the comparator onto it.

### Changed

- Bump MoFlux Bench to 0.31.0 and pin new licensed runs to Tyr 0.30.0, Latchflo 0.15.0, async-bulkhead-llm 3.17.0, and async-bulkhead-ts 1.0.1.
- **Breaking against Latchflo 0.15.0**: every enabled lending policy this benchmark writes now carries a `restoration` contract. Latchflo rejects an enabled `demandPolicy` or `admissionClassDemandPolicy` without one with `400 ... restoration is required when lending is enabled`, so the demand-aware capacity group and the tenant-fairness adaptive arm could not have started at all before this change. Callers that say nothing get the contract Latchflo itself migrates a pre-0.14 policy to, keeping historical non-preemptive behavior reproducible by default.
- Correct the recorded `async-bulkhead-ts` runtime version from 1.0.2 to 1.0.1. The published image vendors 1.0.1; the previous metadata described a dependency the licensed runtime never contained.
- Classify Tyr 0.30.0's `504 borrowed_admission_deadline` as its own outcome rather than a server fault. It is deliberately not folded into `localReject`: the request was admitted and upstream work had already started, so pricing it as a cheap pre-admission refusal would flatter the mechanism.

### Measured

- The borrowed-slot deadline is **unconditional**. Measured directly against `tyr-admission-controller:0.30.0`, a borrowed request is abandoned `deadlineMs` after admission even with zero contention and nothing waiting on the floor. It bounds how long a borrowed slot may be held at all, not how long it may be held after the owner asks for it back. That is what makes the floor owner's worst-case wait enforceable, and the bill is every borrower that legitimately runs longer.
- Deadline abandonment has two client-visible shapes, and they are not equally good. Tyr can only write its `504` while it still owns the response; once a stream has begun it destroys the connection instead. On this benchmark's canonical streaming workload the caller therefore usually gets a truncated body with no error at all, so the summary reports `byOutcome` and `silentTruncationRate` rather than one total.
- Attributing a torn stream to the deadline needs a two-sided bracket, not a single comparison. Tyr starts the deadline at admission, which the client cannot observe; it can only bound it, because admission happens after the request was sent and before its response headers arrived. A first run against the licensed stack made the case for this concretely: Tyr reported 26 deadline releases while a rule comparing only against response-headers-received attributed none of them, leaving all 26 in `transportError` and the mechanism looking free. `cost.clientAttributionGap` now reports the difference between the controller's count and the client's so that failure cannot recur silently.

### Safety

- No configuration this stack can produce claims upstream token reclamation. `unlent_floor` is allocation-enforced — Latchflo will not hand the slice to a borrower — which is strictly weaker than reclaiming tokens already in flight at the provider. Tyr reports its abort signal as `unverified`, and the analysis refuses to summarize a response that claims otherwise.
- Unlent-floor gauges are scoped to the pools of the arm being measured. One Latchflo serves every arm, so an unscoped scrape would credit a `non_preemptive` arm with a neighbouring arm's withheld capacity; that now raises rather than inflating a result.
- A capacity group whose unlent floors cover the entire guarantee is refused. It is a static split wearing a lending policy's clothes, and would publish a null result as though the mechanism had been tested.

### Unchanged

- The committed `results/` corpus keeps its recorded Tyr 0.17.0 / Latchflo 0.5.1 metadata. New licensed runs on Tyr 0.30.0 / Latchflo 0.15.0 are a new evidence set, not a relabelling of the old one.
- The default four-arm tenant-fairness comparison runs exactly the arms it always has. The ladder is additive and opt-in.

## 0.30.0 - 2026-08-30

### Added

- Add first-class OpenAI Responses API compatibility to the budget-capped live benchmark. `npm run demo:openai` now defaults to `POST /v1/responses`; `demo:openai:responses` makes that choice explicit and `demo:openai:chat` preserves the legacy Chat Completions path.
- Add shared OpenAI request/stream helpers that generate the correct request shape for Responses versus Chat Completions and reconcile Responses usage from semantic lifecycle events such as `response.completed`.
- Extend the deterministic provider simulator with `POST /v1/responses`, including non-streaming response objects, `response.output_text.delta` streaming events, terminal `response.completed` usage, `input`/`instructions` accounting, and `max_output_tokens`.
- Add `sim/verify-openai-responses.mjs` and include it in the bounded verification runner. The verifier covers non-streaming Responses, semantic SSE, and final usage accounting without contacting OpenAI.

### Changed

- Bump MoFlux Bench to 0.30.0 and pin new licensed runs to Tyr 0.29.0, Latchflo 0.13.1, async-bulkhead-llm 3.16.0, and async-bulkhead-ts 1.0.2.
- Keep the published OpenAI overload methodology on Chat Completions for continuity with the reviewed 0.29.0 evidence. Responses support is added to the compatibility path rather than silently changing the historical overload protocol.
- Correct the canonical live-overload defaults to the calibrated 80-RPS profile: 10 interactive RPS plus a 70-RPS batch surge, 36 shared physical concurrency slots, and 8/4 protected interactive/batch floors. The protected floors now leave 24 shared slots instead of consuming the entire cap, preventing the default benchmark from behaving like a rigid static partition when the provider is not overloaded.
- Raise the default live-overload per-run guard to $0.18 so the canonical 1,998-request matched comparison fits beneath its own conservative spend ceiling; the eight-seed sweep uses the same $0.18 per-seed ceiling and still fits under the existing $1.50 aggregate sweep cap.
- Require 99% request/token rate-limit headroom by default before live overload stages/arms, and abort a multi-seed live sweep after the first inconclusive seed because such a sweep cannot satisfy the all-seeds-conclusive publication gate.
- Refresh current-state README, integration, contribution, security, video-demo, tenant-fairness, and results documentation so old runtime pins or release-era wording are either updated or explicitly described as historical. Clarify the curated-evidence README without rewriting retained negative-evidence data.

### Verification

- Expand the live OpenAI harness self-test to run both Responses and Chat Completions against local mock SSE servers, verifying request shape, usage reconciliation, secret hygiene, and hard spend refusal for both protocols.
- Add regression coverage for the canonical live-overload defaults, including positive shared concurrency headroom and a warning when an explicit protected-floor configuration consumes the full physical cap.
- Extend publication verification to require the 0.30.0 runtime pins, Responses commands, shared OpenAI API helper, Responses simulator contract, and Responses regression test.

## 0.29.0 - 2026-08-29

### Added

- Add `npm run demo:openai:overload`, a budget-capped live OpenAI mixed-workload experiment that replays one immutable trace through direct OpenAI, an undifferentiated fail-fast static concurrency cap, and Tyr protected admission classes with the same physical cap.
- Add a separate `demo:openai:overload:calibrate` path for bounded direct-provider calibration. The default establishes a separately sampled baseline and then probes sustained offered-load stages; explicit legacy flags retain the original concurrent-burst mode. Calibration is never combined with matched-arm evidence.
- Add conservative cost and request-count guards for the overload path: the default compare plan is capped at $0.10, explicit per-run spend remains absolutely capped at $1.00, and one invocation may plan at most 2,000 arm-requests.
- Add per-class logical completion, goodput, successful-request TTFT/latency, local rejects, provider 429s, provider-attempt counts, streamed usage, and measured successful-usage cost. Preserve per-request provider rate-limit headers and Tyr admission class/reason/revision attribution.
- Add ephemeral benchmark JWT/JWKS identity so the live Tyr arm can exercise bounded `interactive` and `batch` admission classes without trusting a raw client class header or storing signing material on disk.
- Add `demo/verify-openai-overload.mjs`, which proves matched traces, static-cap contention, Tyr class attribution, calibration pressure detection, per-stage/per-arm rate-limit start isolation (including depleted-bucket recovery), API-key non-disclosure, and fail-before-request spend refusal against local OpenAI-compatible mock servers.
- Add `demo:openai:overload:sweep` and `demo:openai:overload:sweep:dry-run`. The wrapper runs up to eight independently guarded single-seed comparisons sequentially, fixes the arm set to direct/static/MoFlux, counterbalances execution order across a deterministic six-permutation seed cycle, preserves each seed summary, validates identical runtime/workload/policies and conclusive rate-limit-isolated evidence, and emits one pooled `openai-live-overload-sweep` summary from the raw request records with per-seed arm order and first/middle/last position counts.
- Add an aggregate sweep spend ceiling (`--max-sweep-usd`, $1.50 by default, $5 absolute maximum) in addition to the existing per-seed run cap; a sweep is refused before its first child when the reserved per-seed caps exceed that ceiling.
- Add `demo/verify-openai-overload-sweep.mjs` covering the six arm-order permutations and 8-seed position balance, pooled counts/percentiles across differing arm order, per-seed paired deltas, duplicate/mismatch/inconclusive refusal, sequential dry-run orchestration, and aggregate spend refusal.

### Changed

- Replace the default OpenAI overload calibration's two-request-per-worker concurrency bursts with sustained offered-load stages. The default establishes a 24-request / 4 RPS baseline and then probes 10, 20, 30, and 40 RPS for 10 seconds each.
- Detect direct-provider pressure from provider 429/5xx/transport failures, TTFT or end-to-end p95 inflation, or persistent request/token rate-limit headroom exhaustion. Keep the drain-inclusive goodput/offered-rate ratio as a diagnostic only so normal post-stage drain time cannot create a false pressure signal.
- Treat non-overload provider failures as calibration-invalidating evidence instead of misclassifying them as overload.
- Preserve the old concurrent-burst calibration when callers explicitly use `--calibration-steps` or `--calibration-requests-per-worker`; sustained calibration is now the default.
- Reduce default calibration request size/output reservation so the sustained plan remains below the existing $0.10 conservative per-run guard even after reserving bounded rate-limit recovery probes.
- Require at least 95% request and token rate-limit headroom before the sustained calibration baseline, before every calibration stage, and before every comparison arm. Recovery uses provider reset headers plus bounded reprobes; failure to restore headroom or missing rate-limit headers invalidates calibration or makes comparison evidence inconclusive.
- Include the maximum configured recovery probes in request-count and conservative spend guards, and include successful recovery-probe usage in measured cost.
- Bump MoFlux Bench to 0.29.0. Licensed runtime pins remain Tyr 0.28.0, Latchflo 0.13.0, async-bulkhead-llm 3.16.0, and async-bulkhead-ts 1.0.1; the new experiment intentionally isolates single-node protected concurrency before adding token-budget or fleet-coordination variables.
- Keep `npm run demo:openai` as the tiny compatibility/latency path. Live overload work now has separate commands, output under `results/runs/openai-live-overload/`, and an explicit `conclusiveProviderOverloadComparison` interpretation gate.

### Verification

- Extend `demo/verify-openai-overload.mjs` to prove a separately sampled baseline, sustained-RPS provider pressure detection, drain-tail false-positive protection, per-stage/per-arm recovered-headroom gating, an actual depleted-bucket wait/reprobe path, and backward-compatible legacy burst selection against local OpenAI-compatible mock servers.

### Security

- Keep `OPENAI_API_KEY` in the caller process only. The overload Compose file receives only the generated Tyr config path; benchmark JWT signing keys remain in memory, and publication verification rejects any OpenAI key reference in Compose/config files.

## 0.28.0 - 2026-08-28

### Added

- Add `npm run demo:membership`, a local/free Latchflo 0.13.0 fleet-membership churn benchmark covering initial convergence, heartbeat revision stability, timed-out member removal, replacement under a new identity/endpoint, monotonic topology revisions, and bounded propagation timing.
- Add `npm run demo:openai`, a deliberately small live-provider benchmark that alternates paired direct and Tyr requests, records TTFT/latency and provider usage, and reports actual usage-derived spend. The default is 8 requests per arm, 32 maximum output tokens, and `gpt-5.6-luna`.
- Add `demo:openai:dry-run` and a fail-before-request spend guard. The bundled default refuses a conservative worst-case run above $0.01, and the configurable per-run cap cannot exceed $1.00. Unknown models require explicit current input/output prices.
- Add self-tests for both new harnesses; the OpenAI verifier uses local mock SSE servers and proves paired execution, usage accounting, secret hygiene, and preflight refusal without contacting OpenAI.

### Changed

- Pin licensed runs to Tyr 0.28.0 and Latchflo 0.13.0 while retaining async-bulkhead-llm 3.16.0 and async-bulkhead-ts 1.0.1.
- Remove hard-coded Tyr peer lists from managed benchmark configs. Each Tyr now advertises its endpoint to Latchflo and consumes Latchflo's versioned `routingTopology`; the routing shared secret remains local and Latchflo remains off the synchronous request path.
- Rename the old simulator-only OpenAI-shaped protocol replay to `npm run demo:openai:sim`; `npm run demo:openai` now means the budget-capped live provider benchmark.

### Security

- The live OpenAI API key is read only from `OPENAI_API_KEY` in the caller process and is never written into benchmark env files, Compose configuration, logs, or result JSON. The spend guard limits the planned benchmark run, not account-wide monthly usage.

## 0.27.0 - 2026-08-26

- Enable bounded interactive queueing for the licensed MoFlux arm: each `sim-interactive` Tyr replica may hold exactly one waiter, with a 750 ms construction-time queue timeout.
- Keep `sim-batch` fail-fast (`maxQueuePerAgent: 0`) so queueing cannot consume or obscure the protected batch floor.
- Apply the queue ceiling through Latchflo-managed pool limits rather than static Tyr startup capacity. Tyr still starts at `maxQueue: 0` until the authoritative managed grant arrives.
- Reuse Tyr's existing pending-demand heartbeat and Latchflo 0.12.4 pressure policy: persistent interactive queue pressure disables active-demand headroom lending and drives the protected interactive guarantee back into eligibility.
- Add topology, presenter, and publication checks that pin the 1/0 queue split and 750 ms interactive timeout.
- Treat Tyr's bounded-queue expiry response (`504` with `x-admission-reason: timeout`) as an attributable local admission rejection, preserving rejection snapshots and retry hints instead of misclassifying the decision as a harness `serverError`. Unmarked `504` responses remain harness/server faults.

## 0.26.0 - 2026-08-25

- Pin new licensed runs to Tyr 0.27.0, Latchflo 0.12.4, async-bulkhead-llm 3.16.0, and async-bulkhead-ts 1.0.1.
- Measure MoFlux synchronous admission-decision cost directly from Tyr 0.27.0 histogram `_sum`/`_count`, with queue wait kept separate.
- Report admitted and rejected decision means separately for both Redis and MoFlux; no pooled headline mean is produced.
- Baseline Tyr counters before each measured run and fail closed on missing/zero 0.27.0 instrumentation or any timing/admission population mismatch. Historical pre-0.27.0 evidence remains `not-instrumented`.
- Assert the managed benchmark pools are actually in `admissionMode: enforce` at runtime before measuring.
- Record the four-clock instrumentation-overhead diagnostic alongside MoFlux decision timing without subtracting it from the result.
- Bump seed-sweep evidence schema to 9 and coordinator-ladder schema to 7 for per-outcome admission timing.

## 0.25.0 - 2026-08-20

### Changed

- Make `demo:hetero:adaptive` the canonical heterogeneous headroom-aware adaptive benchmark by selecting `adaptive-headroom-28-4`, matching the Latchflo 0.12.4 sustained active-demand lending policy already proven by `demo:headroom:compare`. The blind retry-hint variant now uses the same capacity policy so it continues to isolate only retry-hint handling.
- Bump seed-sweep output to `schemaVersion` 8 and add a top-level `headroomPolicy` proof object. It records whether headroom lending was enabled, the lender pool, the exact configured thresholds/caps (`minConcurrentHeadroom`, `minTokenHeadroom`, `demandingSustainMs`, `maxDemandingConcurrentLend`, `maxDemandingTokenLend`), and controller/data-plane/joint exercised-seed counts.
- Keep `demo:hetero:headroom` as a compatibility alias for the same heterogeneous headroom-aware profile; `demo:handoff` and `demo:coordinator:adaptive` remain on classic `adaptive-28-4` so those focused correctness/distance experiments do not silently change policy.

### Fixed

- Close an experimental-coverage gap where `demo:hetero:adaptive` could be interpreted as validating Latchflo 0.12.4 sustained headroom lending even though it still ran the classic adaptive profile and therefore could report zero headroom evidence by construction.

## 0.24.0 - 2026-08-20

### Added

- Exercise Latchflo 0.12.4 sustained active-demand headroom in `adaptive-headroom-28-4`. Interactive may lend only after 3,000 ms of continuing safe slack, with hard caps of 2 concurrency slots and 10,000 tokens; the control `adaptive-28-4` policy is unchanged.
- Validate and preserve the full active-demand `headroomLending` policy (`demandingSustainMs`, `maxDemandingConcurrentLend`, and `maxDemandingTokenLend`) in capacity-group construction, bootstrap restoration, publication checks, and exact profile acceptance.

### Changed

- Make `demo:headroom:compare` capacity-aware instead of requiring a fixed 8 completions / +4 gain. The default payoff gate now derives the additional funded batch reservations from `maxDemandingConcurrentLend`, `maxDemandingTokenLend`, and the batch `requiredLocalGrant`, then evaluates batch payoff only on seeds where headroom is jointly proven. Explicit CLI threshold overrides remain available.
- Bump seed-sweep output to `schemaVersion` 7 and headroom-policy comparison output to `schemaVersion` 4 for strict in-window demanding-headroom evidence, capacity-derived threshold basis, and exercised-seed payoff aggregates.
- Pin new licensed runs to Tyr 0.26.0 and Latchflo 0.12.4. async-bulkhead-llm 3.15.1 and async-bulkhead-ts 1.0.1 remain unchanged.
- Refresh 0.24.0 to Latchflo 0.12.4 starvation semantics: long-lived pressure-free demand remains `demanding`; `starved` now requires aged demand plus pending or recent rejection pressure. The ordinary heterogeneous/adaptive workloads are unchanged; the paired headroom experiment now uses its own controlled active-but-slack trace so the feature is intentionally exercised instead of depending on stochastic occupancy.
- Keep MoFlux Bench at 0.24.0 while correcting the benchmark around the already-introduced Latchflo 0.12.4 headroom policy. The 28/4 plus 24k/40k nominal entitlements are unchanged; only `demo:headroom:compare` receives a dedicated 3-RPS uniform interactive exercise workload, replayed identically through both paired policies.

### Fixed

- Make `demo/verify-presenter.mjs` clean up its temporary `error`/`listening` listeners on every bind attempt, so a busy fixed port no longer accumulates `Server` listeners and emits `MaxListenersExceededWarning`. Fixed infrastructure ports now fail fast with an actionable `npm run demo:down`/owner-process message; only the Tyr 8101–8104 handoff ports retain wait-and-retry semantics.
- Stop `demo:headroom:compare` from inheriting the ordinary adaptive sweep's idle-occupancy-above-28 prerequisite. The paired 3-RPS exercise now runs both control and headroom sweeps with an explicit `headroom-compare` proof context: idle occupancy remains visible as a diagnostic, while the actual safety gate continues to require per-seed success/floor/handoff/provenance/overallocation correctness and the comparison separately requires majority in-window demanding-headroom evidence. Ordinary `demo:hetero:adaptive` and `demo:hetero:headroom` runs keep the existing occupancy prerequisite.
- Stop treating any temporary Tyr 26/6-style split as data-plane headroom proof. A transfer now counts only when an in-measurement Latchflo interactive-to-batch event reports `demandState=demanding`, `reason=headroom`, stays within the configured active-demand slot/token caps, and precedes a matching bounded Tyr applied-capacity change that is also observed before the measured workload ends. Direction-only and post-workload candidates remain preserved as diagnostics.
- Stop penalizing the headroom policy for zero batch gain on seeds where headroom never executed. The paired outcome report now keeps the all-seed aggregate for transparency but gates payoff on jointly proven headroom-exercised seeds, while the existing >=60% evidence requirement still prevents cherry-picking a single favorable seed.
- Make `demo:headroom:compare` intentionally exercise sustained demanding-state slack: both arms replay the same fixed 3 interactive RPS / uniform-size trace, batch still arrives at 60% of the 45-second phase, and the ordinary `demo:hetero:*` commands keep their existing 6-RPS lognormal workloads. This gives Latchflo more than the configured 3,000 ms sustain window while real batch demand is present, without weakening the 3/5 joint-evidence gate.

## 0.23.0 - 2026-08-19

### Added

- Add exact Tyr 0.26.0 admission-provenance evidence to demand-aware handoff runs. The benchmark establishes a pre-load per-replica provenance sequence baseline, preserves measured-run admissions once, and attributes each successful batch admission to the exact applied Latchflo grant and Tyr limit revision that authorized it.
- Add the fixed `adaptive-headroom-28-4` capacity profile for Latchflo 0.12.2. It keeps the existing 28/4 concurrency and 24,000/40,000-token entitlements while allowing only `sim-interactive` to expose bounded headroom when fresh telemetry is protected/no-current-demand; demanding or starved interactive traffic keeps its full guarantee.
- Add `npm run demo:hetero:headroom` and `npm run demo:headroom:compare`. The paired comparison replays the same seeds and immutable trace hashes through `adaptive-28-4` and `adaptive-headroom-28-4`, reports batch-success deltas together with interactive success, p95, TTFT, local-reject, and upstream-429 changes, and now gates the actual product question: whether headroom-aware lending produces materially more batch completions without giving back interactive protection.
- Record controller-side interactive-to-batch headroom lending and data-plane-observed headroom transfer separately from the existing idle batch-to-interactive lending evidence.

### Changed

- Pin new licensed runs to Tyr 0.26.0 and Latchflo 0.12.2. async-bulkhead-llm 3.15.1 and async-bulkhead-ts 1.0.1 remain unchanged.
- Make exact successor-grant provenance the strict commit-before-admission truth gate. The older sampled admitted-counter/provider-dispatch window remains as a latency diagnostic, but it no longer decides handoff ordering when exact Tyr provenance is available. A measured admission under a predecessor grant is a proved violation; dropped provenance or capture failures make the result explicitly inconclusive.
- Avoid duplicating Tyr's cumulative provenance ring into every 500 ms applied-capacity sample. Exact events are retained once per run while the timeline keeps only bounded provenance counters.
- Bump paired seed-sweep output to `schemaVersion` 5 and extend it with exact-provenance coverage, exact successor-grant proof counts, headroom-controller/data-plane evidence, and additive per-seed MoFlux metrics used by paired policy comparisons.
- Make `demo:headroom:compare` a release-level outcome gate. Defaults require median headroom batch completions >=8, a median gain of >=4 completions over the control policy, joint controller/data-plane headroom evidence on >=60% of seeds, exact admission proof on every seed, zero upstream 429s, no more than a 2 percentage-point median interactive-success regression, and no more than a 10% median interactive-p95 regression. Thresholds are explicit CLI options rather than hidden constants in the report.
- Bump headroom-policy comparison output to `schemaVersion` 2 and preserve absolute control/headroom batch successes and rates alongside paired deltas and the acceptance verdict.

### Fixed

- Bind exact admission-order proof to the restoration handoff that actually precedes the first data-plane-observed batch-floor restoration, rather than the last later handoff whose target happens to include the same floor. Admission provenance is now scoped to that handoff's predecessor/successor grant lineage and to admissions at or after `handoff_prepared`, so a post-workload handoff cannot retroactively turn earlier valid batch admissions into a false `proven_before_commit_by_predecessor_grant` violation.
- Validate `adaptive-headroom-28-4` against the authoritative `capacityGroup.members[].headroomLending` policy instead of the derived `capacity.pools[]` projection, which intentionally omits member-level headroom configuration. This fixes valid Latchflo headroom runs being mislabeled `policyMatches=false`.
- Let `demo:headroom:compare` consume a completed child sweep's preserved `summary.json` even when that sweep exits nonzero because `--require-adaptive-proof` rejected the policy outcome. Missing summaries and signal-terminated children still fail immediately, so an acceptance failure becomes paired evidence rather than a harness crash.
- Pin the licensed stack to Latchflo 0.12.2 so the headroom comparison exercises demand-safe, non-stranding headroom lending: demanding/starved members retain their guarantees, protected no-current-demand members may expose bounded headroom, and unconsumed source-owned headroom remains usable by its lender.
- Make the bootstrap form of `adaptive-headroom-28-4` valid for Latchflo 0.12.2: while measured demand-aware lending is intentionally disabled during fleet enrollment, temporarily omit member-level `headroomLending`, then restore the unchanged live headroom policy when fresh measured demand arms lending. This fixes the HTTP 400 `headroomLending requires capacityGroup.demandPolicy.enabled=true` failure at the start of the headroom sweep.
- Allow the explicit `adaptive-28-4` and `adaptive-headroom-28-4` capacity profiles to run in `--mode=moflux`, which is required by the paired `demo:headroom:compare` experiment. The legacy standalone `--lending` flag remains compare-only.
- Preserve `controllerFloorRestored` and `dataPlaneFloorRestored` in per-arm seed metrics before aggregation. This fixes `aggregate.lending.controllerFloorRestoredSeeds` and `aggregate.lending.dataPlaneFloorRestoredSeeds` incorrectly reporting zero even when every seed proved restoration.

## 0.22.0 - 2026-08-18

### Added

- Preserve one `localRejectSnapshots` evidence record for every local 429 attempt. Each record is joinable to the immutable request trace and records the target replica, attempt, rejection time, Tyr error type/pool/reason, admission class and revision, retry hint, Latchflo grant provenance, and Tyr's complete `error.detail` capacity snapshot without flattening away future fields.
- Aggregate `localRejectConstraints` by Tyr's admission-time capacity layer (`global`, `admission_class`, `admission_class_protection`, `other`, or `unspecified`) while retaining the existing reason/pool and compact token-range diagnostics for compatibility.
- Export `bench_local_reject_constraint_total` so Prometheus can distinguish which capacity layer actually refused work.
- Carry rejection-snapshot coverage and constraint counts into seed-sweep arm aggregates.

### Changed

- Make seed preservation fail if a class reports a local rejection count that does not exactly match the number of preserved rejection snapshots. A published run can no longer silently drop the admission-time evidence for one of its local 429s.
- Bump MoFlux Bench to 0.22.0. Runtime pins remain Tyr 0.25.1, Latchflo 0.11.6, async-bulkhead-llm 3.15.1, and async-bulkhead-ts 1.0.1; this release changes benchmark evidence capture, not runtime admission behavior.

## 0.21.0 - 2026-08-14

### Fixed

- Pin the licensed runtime to Latchflo 0.11.6, whose prepared capacity/class handoff ACKs are idempotent so duplicate reconciliation ACKs no longer move the freshness barrier and starve a ready handoff commit.
- Correct handoff evidence so `capacityAcknowledgedAt` is the first complete unique drain-ACK barrier rather than the last duplicate ACK observed while a handoff remains prepared. Preserve duplicate-ACK diagnostics separately.
- Require post-lending, data-plane-observed restoration of both concurrency and token floors before reporting the protected floor restored; record the first restored Tyr sample and per-replica drain readiness evidence.
- Stop treating the final `/v1/demand` snapshot as historical demand timing when it post-dates the handoff, and stop clamping impossible negative timing intervals to zero.
- Record exact last-attempt and last-local-reject offsets, and avoid sleeping after the final allowed retry.

- Stop calling the load generator's first client-visible 2xx response an
  admission timestamp. Tyr does not send those headers until the upstream
  provider has produced response headers, so the old `admissionGapMs` and
  `commitToFirstBatchAdmissionMs` measurements included provider prefill/TTFT.
  New load-generator results record `firstResponseHeadersAtMs` and
  `responseHeadersGapMs` with the semantics their names actually describe.
- Fix null timestamp coercion in lending evidence. `Number(null) === 0` could
  turn missing load-generator timing into a Unix-epoch timestamp; missing
  timing now remains `null` and has a regression test.
- Replace the false-precision first-admission point with a bounded data-plane
  observation. Lending runs establish a pre-run baseline of Tyr's monotonic
  `llm.admitted` counter, sample it alongside applied capacity, and combine the
  first observed counter increment with the provider simulator's model-scoped
  first request receipt. The resulting `firstBatchAdmissionWindow` reports
  conservative `notBeforeAt` / `notAfterAt` bounds and their width instead of
  folding provider execution into admission latency.
- Separate admission bounds from response-header latency throughout per-seed
  and aggregate evidence. New fields include
  `batchFloorAdmissionGapMinMs`/`MaxMs`,
  `commitToFirstBatchAdmissionMinMs`/`MaxMs`, and
  `batchFloorResponseHeadersGapMs` / `commitToFirstBatchResponseHeadersMs`.
- Make admission ordering three-state evidence: `proven_after_commit`,
  `proven_before_commit`, or `inconclusive`/`unobserved`. The strict adaptive
  proof gate still requires `proven_after_commit`: a proven pre-commit admission
  fails as a violation, while a straddling interval fails explicitly as
  inconclusive evidence rather than being mislabeled as either safety or a
  violation. The protocol-order and no-double-allocation gates remain mandatory.
- Extend applied-capacity samples with fleet `inFlight`, `inFlightTokens`, and
  admitted counters, and take the first sample synchronously before starting
  the load generator so the admission baseline cannot race the workload.
- Record provider request timing by model and make `/admin/reset` preserve
  array/object counter shapes. The simulator verifier now tests the timestamp
  bound and reset behavior.

### Changed

- Bump heterogeneous seed-sweep output to `schemaVersion` 4 and coordinator
  ladder output to `schemaVersion` 6 for the corrected admission, ACK-barrier,
  and data-plane floor-restoration timing semantics.
- Keep MoFlux Bench at 0.21.0 while updating the licensed runtime pin to
  Tyr 0.25.1 / Latchflo 0.11.6, with async-bulkhead-llm 3.15.1 and
  async-bulkhead-ts 1.0.1 unchanged.
- Interpret Latchflo 0.11.6 capacity-group restoration against the controller's
  current handoff safety deadline. Once every restrictive drain grant is ACKed,
  that deadline is the prepared successor expiry rather than the predecessor
  lease expiry. The bench now reads `/v1/grants` to prove predecessor and
  successor deadlines separately; predecessor lease timing remains diagnostic
  while the strict adaptive gate uses the successor safety boundary.

## 0.20.0

- Analyse the coordinator ladder as the paired experiment it runs. Every seed
  replays a byte-identical trace at every rung, so the slope is now fitted
  within each seed and aggregated across seeds, rather than fitted to six
  cross-seed medians.
- Fix the verdict this produced. On the 20260813T054929Z ladder the
  between-seed spread was 194-505ms against a 132ms effect, and the cross-seed
  median landed on seed 2 at every rung except 1ms, where it landed on seed 3.
  That rank swap read as an outlier, r2 collapsed to 0.0487, and
  `isCoordinatorIndependent` returned true because r2 < 0.25 — reporting every
  arm, Redis included, as coordinator-independent. Re-read paired, the same
  data shows positive Redis slopes on 5/5 seeds at a median 1.18 ms/ms and
  +132.2ms across the ladder. The positive-direction t test is p=0.0255, but
  the 95% slope interval still crosses zero and the exact two-sided sign test
  is p=0.0625, so the five-seed verdict is now correctly `inconclusive` rather
  than promoted past its own 0.05 threshold.
- Record why that failure was one-directional: under an r2 gate, noise
  confirms flatness for an arm predicted to be flat and refutes degradation for
  an arm predicted to degrade, so an unpaired fit over noisy medians can only
  ever report "no coordination cost" whichever way the data points.
- Separate "measured as flat" from "could not tell". `pairedVerdict` returns
  `degrades`, `improves`, `insensitive` or `inconclusive`, and `insensitive`
  now requires the interval to lie wholly inside ±0.1 ms/ms rather than being
  the fallback when a fit is poor. The measured MoFlux arm is `inconclusive` at
  five seeds, not `insensitive`: its interval spans ±2.49 ms/ms and cannot
  exclude an effect the size of the one Redis shows.
- Publish `resolutionMsPerMs` and `verdictBasis` so a reader can tell which of
  the verdict rules fired and how small an effect the ladder could have ruled
  out. Five unanimous seeds remain inconclusive when the 95% interval spans
  zero because their exact two-sided sign test is p=0.0625; six reach 0.03125
  and eight reach 0.0078125. Fix the positive-direction t diagnostic so a
  negative mean slope produces a large p-value instead of becoming significant
  through `abs(mean)`.
- Pair the head-to-head as well. A crossover now requires a majority of seeds
  to change hands, be confirmed at at least one subsequent larger rung, and
  keep that majority through every larger tested rung. Isolated majority flips
  — including a lead first seen at the final rung — are retained as transient
  leads rather than reported as a crossover.
- Record Redis admission decision time directly using cumulative sum/count
  metrics from every replica, aggregate them with decision-count weighting,
  and fit that direct overhead within seed alongside TTFT. TTFT remains the
  user-visible consequence; the admission metric is the causal measurement of
  the injected coordinator delay.
- Add `--reanalyze=<ladder-id>` and `npm run demo:coordinator:reanalyze`,
  rebuilding the report from an existing ladder's per-rung run directories
  without running anything. A ladder costs rungs x seeds x arms measured runs —
  the six-rung, five-seed ladder took just over two hours — so an analysis fix
  must not require re-paying for the measurement.
- Guard the per-seed read the same way the aggregate is guarded: a per-seed arm
  file recording a different rung than the one being read now fails rather than
  flattening the fitted slope, and a seed with fewer than two usable rungs is
  dropped by name rather than folded in.
- Add a Student's t implementation and an exact binomial sign test, verified in
  `demo/verify-coordination.mjs` against published critical values rather than
  against themselves.
- Rebuild the coordination fixtures around the real measured matrix. The
  previous ones used ±12ms of scatter on a 40ms signal, a signal-to-noise ratio
  of 3.3, where real ladder noise runs at 0.33 — which is why they passed while
  the verdict was wrong. `verify-coordination.mjs` now reproduces the failure
  from the measured numbers before checking the fix, and asserts the measured
  MoFlux arm is still not reported as degrading.
- Treat rung order as a variable. `--rung-order` accepts `ascending` (default,
  and the pre-0.20.0 behaviour), `alternating`, or `given`, and the report now
  records `rungOrder`, `rungExecutionOrder` and `rungOrderConfounding` — the
  Spearman correlation between rung magnitude and run position, which is 1 for
  an ascending ladder. Ascending order measures the largest rung last, so drift
  across the ladder's runtime is collinear with the effect. On the
  20260813T054929Z ladder the 1ms rung, run second, sits above both its 0ms and
  5ms neighbours in every arm including baseline and static-cap, which never
  receive the coordinator flag; `alternating` drops the confounding to 0.26 for
  six rungs while staying deterministic.
- Add `npm run demo:coordinator:adaptive`: 0/5/20/50ms x 8 seeds under
  `adaptive-28-4` in alternating order, so a ladder is comparable with the
  published sweeps. Eight seeds rather than five because the interval is taken
  over per-seed slopes — five unanimous seeds cannot beat p=0.0625 however
  clean the effect — and four rungs rather than six so the two cost the same
  wall clock.
- Keep `demo:coordinator:adaptive` on the current `adaptive-28-4` policy, but
  do not condition coordinator-latency measurement on the full adaptive outcome
  gate. Batch-floor restoration, handoff commit and batch completions are
  orthogonal outcomes; aborting a rung on them censors valid coordinator data
  and can bias the fitted sample. Every rung records its `adaptiveProof`
  diagnostics, while `demo:coordinator:adaptive:strict` explicitly opts into
  the full gate.
- Add `--resume=<ladder-id>` so a failed multi-hour ladder can reuse completed
  rungs after validating their seed set, capacity profile and rung attribution,
  then continue only the missing measurements.
- Re-read partial ladders. `--reanalyze` now skips and names rungs that never
  completed rather than failing on the first missing one, declares the partial
  fit, and refuses to report a verdict from fewer than two rungs. A ladder is
  hours long and can die between rungs.
- Count seeds in both directions and drop ties from the sign test. A slope of
  exactly zero is neither degrading nor improving; testing direction as "not
  the other side" reads eight motionless seeds as eight seeds agreeing on
  improvement, which clears the sign test at six seeds or more and hands a
  directional verdict to the arm the ladder most wants to characterise as
  flat. `seedsImproving` and `seedsTied` are published, and the sign test runs
  over the seeds that moved — five rising and three tied is a test on five,
  not on eight.
- Test the negligibility band before the interval's sign. An interval of
  [0.02, 0.08] excludes zero but reports a direction of no practical size, and
  tested the other way round an arm measured tightly enough to prove it is flat
  could never earn `insensitive`, because an interval clearing zero by four
  thousandths of a millisecond per millisecond would claim a direction first.
- Assert `adaptiveProof.policyMatches` per rung rather than only recording it.
  Decoupling the ladder from the adaptive *outcome* gate is not a reason to
  stop checking the *configuration*: a rung labelled adaptive-28-4 whose pool
  guarantees had drifted would otherwise be fitted into the trend as though it
  ran the same policy as every other rung.
- Distinguish "not measured" from "measured zero" in the direct
  admission-decision metric. Three states reached the report as a null average:
  the Redis arm times its coordinator round trip, the other local arms are
  instrumented and make no coordinator calls at all, and the MoFlux arm admits
  inside Tyr rather than the local replica proxy so nothing times it — as do
  all runs predating the counters. Printed as a bare dash for all three, an
  absent counter next to MoFlux reads as evidence that MoFlux has no admission
  overhead, which this ladder has not measured. `admissionDecisionSamples` is
  carried through both read paths, each arm records an
  `admissionDecision.status`, and the table prints `measured`, `none made` or
  `not measured` rather than a dash.
- Refuse a run that instruments admission decisions but records none for the
  Redis arm. That arm consults Redis on every admission, so an empty counter
  there is lost instrumentation, and a lost counter reads downstream exactly
  like a free coordinator.
- Bump the ladder report to `schemaVersion` 4.
- Update the publication verifier to require package version 0.20.0 and
  enforce the adaptive ladder/strict-ladder script split.

## 0.19.0 - 2026-08-12

### Fixed

- Fix Node 24/macOS replica forwarding so a completed incoming request body does
  not abort its own provider call. `IncomingMessage.close` is no longer used as
  a post-body client-disconnect signal; a premature `ServerResponse.close` now
  cancels the upstream fetch instead. This preserves cancellation for real
  caller disconnects without turning every admitted request into a transport
  failure.
- Fix provider startup on Node 24/macOS when an HTTP readiness probe can fail
  with `Parse Error: Expected HTTP/, RTSP/ or ICE/` even though provider-sim has
  already bound port 9000. Provider readiness now waits for the startup banner
  emitted from provider-sim's `server.listen()` callback, which is the
  authoritative signal that its listening socket is ready.
- Keep application-level HTTP health checks for Tyr and replica processes; only
  provider-sim uses the listen-callback marker because its health route is
  installed synchronously before `listen()` and has no later initialization
  phase.
- Add regressions for host-process readiness and replica forwarding lifecycle.
- Correct current licensed-run documentation to Tyr 0.25.1 and Latchflo 0.11.4,
  and identify admission-class summaries as schema version 4.
- Refuse a benchmark arm that measured nothing. An arm whose replicas were
  healthy but whose upstream was not the provider simulator previously completed
  and passed every assertion while reporting 0.0% success, zero local rejects,
  zero upstream 429s, `peak active ?/32` and retry amplification pinned at
  `maxAttempts` — then aggregated into a five-seed median. New
  `demo/arm-health-lib.mjs` classifies each attempt as decided (success, local
  reject, upstream 429) or unattributable (transport error, non-2xx), and
  `assertValidRun` now rejects an arm with no successes and no admission
  decisions, or with unattributable failures above 1% of attempts. All 42
  committed arm summaries have zero of either, so the tolerance is headroom
  rather than an allowance the published runs rely on. The counts are recorded
  on every summary as `health` and aggregated as `unattributedFailures`.
- Prove the provider simulator's identity before running an arm. Readiness by
  startup banner (introduced earlier in this release) shows that a socket bound,
  not that the base URL the replicas are given reaches that process — on macOS a
  listener bound to `127.0.0.1:9000` coexists with the simulator's `0.0.0.0`
  bind and wins loopback. provider-sim now emits an instance id in its banner
  and serves `service`/`instance` from `/admin/stats`; each arm probes that
  endpoint over the same global fetch the load generator uses, before spending a
  measured phase. A foreign process, an intercepting proxy, and a stale
  simulator from an earlier arm each fail with a distinct message.
- Stop discarding unknown provider occupancy. `readProviderCounters` swallowed
  every error and returned null, which the presenter rendered as `?/32` and the
  sweep aggregate converted to `peakActive: 0`. It now fails the arm.
- Record coordinator latency only on an arm that consults a coordinator while
  admitting. `attachScenario` stamped `--coordinator-latency-ms` on every arm, so
  at a 30ms ladder rung the uncontrolled baseline, both static arms and MoFlux
  all claimed to have paid 30ms per admission to a service they never call. The
  rung is now carried separately as `coordinatorLadderRungMs`.
- Make `--control-arms=all` mean the same thing to the presenter and the sweep
  wrapper. The wrapper expanded it to arms 2 and 4; the presenter expanded it to
  every registered spec, so it ran the `static-partition` lending control on
  every seed of every sweep and the wrapper then discarded the file. Resolution
  moved to `demo/control-arm-lib.mjs`. `demo:lending` still selects that arm by
  name, and every published `--control-arms=all` sweep was already reporting
  only arms 2 and 4.
- Attribute each coordinator-ladder rung to the run it produced. Each rung now
  writes a named run directory and is read back from it rather than through the
  latest-run pointer, and a rung whose evidence records a different latency
  fails instead of being fitted into the trend. The ladder also stopped passing
  `--keep-stack`, which neither script reads (both keep the stack unless
  `--cleanup` is given), gained `--capacity-profile` passthrough, and states
  which capacity policy it is running under — its default remains the historical
  31/1 profile, which is not the `adaptive-28-4` profile every published sweep
  uses.

## 0.18.0 - 2026-08-11

### Added

- Upgrade the authenticated admission-class benchmark to collect Latchflo 0.11.4
  class-handoff evidence from `/v1/events` and `/v1/grants`, joining each
  restoration handoff to the source grants whose leases would otherwise bound
  reclamation.
- Add a structural proof that every required class drain grant was acknowledged,
  the restoration handoff committed, no matching abort occurred, and commit
  preceded the latest source-grant expiration. Record per-seed lease time avoided
  and aggregate its median in schema-version-4 tenant-fairness summaries.
- Require the Tyr fleet used by `demo:classes` to advertise
  `admissionClassOccupancyAck`, preventing the benchmark from silently falling
  back to the lease-bound Tyr 0.23/Latchflo 0.10 behavior.

### Changed

- Move demand-aware heterogeneous demos from the old 11-second steady grant cadence to a 120-second steady lease and require enough initial runway to cover the measured phase plus a safety margin. Acknowledged handoff is now expected to restore capacity by drain/ACK/fresh-occupancy proof rather than racing rolling lease expiry under long heterogeneous requests.
- Pin active licensed benchmark paths to Tyr 0.25.1 and Latchflo 0.11.4 while
  retaining async-bulkhead-llm 3.15.1 and async-bulkhead-ts 1.0.1.
- Give all four admission-class arms the same 240-second steady grant TTL. The
  adaptive arm no longer uses the old 3-second benchmark-only lease; it must
  demonstrate acknowledged pre-expiry floor restoration under the same lease
  duration as the controls.
- Keep success rate, goodput, TTFT, local rejects, and restoration latency as
  measured outcomes. The new acceptance gate remains structural: matching trace,
  bounded admission, data-plane-applied floors/ceilings, and ordered safe handoff.
- Update current runtime metadata, local image defaults, topology assertions,
  documentation, and publication checks to 0.18.0 / Tyr 0.25.1 / Latchflo 0.11.4.

### Fixed

- Roll the demand-aware heterogeneous benchmark companion controller to Latchflo
  0.11.4. Physical floor-restoration retry is now capacity-group-wide: while any
  demanding member remains below its guarantee, a fresh heartbeat from any group
  member can retrigger reconciliation. This closes the remaining seed-dependent
  liveness gap where the borrower heartbeat made drain evidence fresh but the
  controller waited for another batch heartbeat before preparing the handoff.
  Workload, 120-second lease, and acceptance thresholds are unchanged.
- Roll the class benchmark companion controller to Latchflo 0.11.4. The patch
  retries a pending adaptive class restoration on subsequent same-state Tyr
  heartbeats, closing a lost-reconcile window that could leave a seed with
  `lent=true`, observed noisy demand, and no prepared class handoff. Benchmark
  workload, trace, policy, and proof thresholds are unchanged.
- Fix a seed-dependent class-proof race where Latchflo could commit an acknowledged restoration after the fixed post-run sampler stopped. The adaptive runner now uses a bounded 15-second synchronization phase, actively reconciles, and waits until Tyr itself reports the restored noisy protected floor; controller commit and data-plane application are proven separately.
- Isolate `demo:classes` control-plane state per seed. A restored adaptive grant
  carries the same 240-second steady lease as every other arm, so reusing one
  Latchflo/Tyr stack could leave the noisy floor protected into the next seed and
  make that seed unable to exercise lending. Each seed now recreates the stack
  and explicitly proves the noisy floor is lent before starting the adaptive
  trace.
- Make adaptive lending summaries causal: demand-after-lending, restoration, and
  restoration latency now remain false/null when no lent sample was observed.
  This prevents an impossible `lent=false, restored=true` report.
- Build the final scenario ID from the retained cross-seed class-grant snapshot
  instead of the loop-local `fleet` binding, avoiding a `ReferenceError` after a
  successful multi-seed run.
- Roll the Tyr runtime pin forward to 0.25.1. Tyr 0.25.1 preserves the 0.25
  class-handoff protocol and fixes the source/Docker release bundle by including
  the vendored runtime tarballs required by its lockfile, so local benchmark image
  builds can complete with `npm ci --omit=dev`.
- Replace the class benchmark's dependence on artificially short lease expiry
  with direct source-lease and handoff evidence, so a restored floor can no
  longer pass merely because the benchmark waited long enough for the old grant
  to expire.

## 0.17.2 - 2026-08-11

### Fixed

- Advance the package metadata, publication verifier, and current benchmark
  documentation to 0.17.2 so the release version is consistent everywhere.
- Carry forward the 0.17.1 publication-hygiene fixes without changing benchmark
  policy semantics or relabeling historical evidence.

## 0.17.1 - 2026-08-10

### Changed

- Republish the video seed-sweep evidence (`results/video-seed-sweep.json` and
  `results/video-seed-sweep/*.json`) from a fresh `demo:handoff` run against
  the demand-aware `adaptive-28-4` policy, upgrading the committed dataset
  from schema version 1 to version 2. This replaces the prior
  `interactive-first-static` snapshot with the restoration-handoff and
  admission-timing evidence introduced in 0.17.0.

### Fixed

- Update the publication verifier and current benchmark documentation for
  version 0.17.1 so a clean 0.17.1 source tree passes the release gate.
- Ignore local Claude settings alongside editor/OS state so developer-machine
  configuration does not become release-source noise.

## 0.17.0 - 2026-08-08

### Added

- Add a focused `demo:handoff` five-seed release proof for the demand-aware
  `adaptive-28-4` policy without the additional control arms.
- Record the load generator's wall-clock start and first accepted response per
  class so Latchflo events and request admission share one timeline.
- Collect the Latchflo 0.10.0 restoration handoff chain: demand detection, drain
  preparation, every drain-grant `applied` acknowledgement, commit, lease
  fallback deadline, and the first batch admission.
- Sample Tyr applied pool capacity every 500 ms during lending runs and require
  that aggregate concurrency and token allocations never exceed the physical
  envelope.
- Report per-stage handoff latency, lease time avoided, batch admission delay,
  and first-completion delay separately in seed and aggregate results.

### Changed

- Pin active licensed benchmark paths to Tyr 0.24.0 and Latchflo 0.10.0 while
  retaining async-bulkhead-llm 3.15.1 and the async-bulkhead-ts 1.0.1 runtime
  shipped by Tyr. Historical committed evidence is not relabeled.
- Strengthen `--require-adaptive-proof`: every seed must observe a restoration
  handoff, prove ordered drain ACKs before commit, prove commit before first
  batch admission and before lease fallback, and prove no sampled applied
  capacity over-allocation.
- Bump the heterogeneous seed-sweep result schema to version 2 for the new
  handoff and admission-timing evidence.

### Fixed

- Prevent demand-aware startup from deadlocking on legitimate pre-benchmark idle heartbeats. Adaptive runs now install the 28/4 capacity group with lending temporarily disabled, wait for a simultaneous usable Tyr grant set, and arm the measured demand policy only after a fresh interactive demand report from the running load generator. Slow Docker enrollment can no longer turn an idle pre-run period into zero-token grants such as `sim-interactive on Tyr 8101 received 0 tokens`.
- Stabilize the acknowledged-handoff proof without weakening its safety gate: demand-aware runs now use an 11-second grant TTL and wait for a fresh steady-state grant set with at least 9.5 seconds remaining before load starts. With the default 27-second batch arrival, this leaves at least 4.5 seconds on the contemporaneous lease for the ACK + fresh-occupancy + commit path instead of randomly landing just before expiry.
- Report an observed-but-uncommitted or aborted handoff directly. Missing commit evidence no longer cascades into misleading `batch admitted before handoff commit` and `handoff did not beat lease expiry` diagnostics when those comparisons were never observable.
- Make `batchFloorAdmissionGapMs` end at the first batch 2xx response instead of
  the first fully completed request. Version 0.16.0 mixed provider execution
  time into the admission/reclamation measurement; completion delay is now
  reported separately as `batchFloorFirstSuccessGapMs`.
- Reconcile the capacity group before reading final controller events so a
  handoff committed by that rebalance cannot race the evidence fetch and vanish
  from the proof record.
- Treat any Tyr applied-capacity sampling error as incomplete safety evidence
  instead of allowing a partially observed run to pass the no-double-allocation
  gate.
- Keep ignored local `.env`, macOS metadata, and generated `results/runs/**`
  trees out of the release source so publication verification operates on a
  reproducible repository rather than developer-machine artifacts.

## 0.16.0 - 2026-08-07

### Added

- Extend `demo:classes` to a four-arm matched-trace benchmark: pool-only, class
  ceilings, static protected floors, and demand-aware protected floors.
- Add end-to-end adaptive class-lending proof collection against Tyr 0.23.0 and
  Latchflo 0.9.0. The runner samples both Latchflo class-demand status and the
  class limits actually applied by Tyr.
- Require every adaptive seed to prove that the idle noisy floor was lent, hard
  class ceilings stayed fixed, noisy demand returned after lending, and the
  nominal noisy floor was restored without starving the class or causing an
  upstream 429.
- Add schema-version-3 tenant summaries with adaptive success/goodput/TTFT,
  per-seed lending/restoration evidence, and restoration-latency measurements.

### Changed

- Pin active licensed benchmark paths to Tyr 0.23.0 and Latchflo 0.9.0 while
  retaining async-bulkhead-llm 3.15.1 and the async-bulkhead-ts 1.0.1 runtime
  shipped by Tyr. Historical committed evidence is not relabeled.
- Give only the adaptive class arm a 3-second benchmark grant TTL, 1-second idle
  threshold, and 5-second stale-report bound so lease-safe restoration can be
  observed inside a 30-second seed. The three control arms retain long steady
  leases.
- Treat success rate, goodput, TTFT, and restoration latency as measured
  outcomes rather than acceptance thresholds; the hard gate remains structural
  and safety-oriented.

### Fixed

- Verify adaptive floor changes at the data-plane boundary rather than accepting
  controller intent alone. A seed now fails if Latchflo reports lending or
  restoration but Tyr's aggregate applied class grants do not reflect it.
- Keep adaptive hard ceilings under proof while protected floors are temporarily
  zero, preventing work conservation from being mistaken for relaxed isolation.
- Make simulator-sweep startup and shutdown bounded: allocate a free local port,
  fail if a provider exits before readiness, abort and settle streaming requests,
  and escalate child termination when needed so `npm run sweep` / `verify:all`
  cannot hang on a stale stream or startup-port collision.

## 0.15.0 - 2026-08-06

### Added

- Add a three-arm tenant benchmark that replays each immutable trace through a
  pool-only control, a class-ceiling control, and protected admission-class
  floors.
- Add fleet-wide and per-replica validation for protected concurrency and token
  grants. The runner refuses to start unless every protected replica grant can
  fund at least one noisy request.
- Add schema-version-2 tenant summaries with ceiling and protected outcomes,
  protected-to-control TTFT ratios, noisy contended completions, and separate
  proof checks versus non-gating performance observations.

### Changed

- Pin active licensed paths to Tyr 0.22.0, Latchflo 0.8.0,
  async-bulkhead-llm 3.15.1, and the async-bulkhead-ts 1.0.1 dependency actually
  shipped inside Tyr 0.22.0.
- Replace the former 36,000-character noisy request with a 15,000-character
  shape that can fit one protected per-replica token floor while still allowing
  ceiling-only traffic to exhaust unprotected token headroom.
- Configure managed admission-class tables at zero capacity until Latchflo's
  first Tyr 0.22.0 grant atomically supplies the physical envelope, hard
  ceilings, and protected floors.

### Fixed

- Fail the tenant-fairness proof when the noisy class completes no work. The
  0.14.0 gate accepted classification plus rejection and could therefore report
  fairness while all noisy requests were starved.
- Prevent class-token fragmentation from invalidating the benchmark. The old
  48,000-token noisy ceiling was divided into 12,000-token replica grants, less
  than one approximately 14,000-token noisy reservation.
- Keep active runtime metadata, local-image discovery, topology verification,
  presenter assertions, documentation, and publication checks aligned with the
  Tyr 0.22.0 / Latchflo 0.8.0 release train. Historical committed evidence is
  not relabeled.
- Harden the drain verifier so a missing child-process close event cannot hang
  the repository release gate after a forced timeout.

## 0.14.0 - 2026-08-05

### Added

- Add `npm run demo:classes`, a paired five-seed noisy-neighbor benchmark for
  Tyr 0.21.0 and Latchflo 0.7.2. Every seed replays one immutable trace through
  equal pool-only and identity-aware class-isolated physical envelopes.
- Add an ephemeral HTTPS JWKS fixture with per-run RSA signing keys and a
  generated local CA. Premium and noisy workloads use authenticated tenant
  identities without checking in credentials or disabling TLS verification.
- Add bounded fleet-wide `premium` and `noisy` class policy fixtures: 8/24
  concurrent requests and 16,000/48,000 in-flight tokens beneath a shared
  32-request / 64,000-token physical pool.
- Record `x-admission-class` response attribution in load-generator summaries,
  add per-seed structural proof results, and aggregate premium success,
  contended goodput, TTFT ratios, noisy-class shedding, and upstream 429 totals.
- Add `demo/TENANT-FAIRNESS.md` and verification for class topology, grant
  aggregation, identity-token transport, output redaction, and proof logic.

### Changed

- Pin licensed demo defaults to Tyr 0.21.0, Latchflo 0.7.2,
  async-bulkhead-llm 3.14.0, and async-bulkhead-ts 1.0.2. Existing committed
  benchmark evidence remains byte-for-byte historical and is not relabeled.
- Extend the load generator with optional per-workload identity tokens. Results
  persist only `provided`/empty markers; bearer tokens never enter result JSON.
- Align every active runtime pin, Tyr control-plane metadata field, local-image
  build check, presenter assertion, and publication check with the supported
  Tyr 0.21.0 / Latchflo 0.7.2 release train. Tyr 0.21.0 is the minimum
  runtime that consumes Latchflo-distributed admission-class ceilings.
- Update the benchmark dependency record to async-bulkhead-ts 1.0.2 while
  retaining async-bulkhead-llm 3.14.0.
- Remove local environment state, generated run output, and macOS archive
  metadata from the 0.14.0 source package.

### Fixed

- Fix `npm run demo:classes` hanging and failing with `Tyr /stats returned
  HTTP 401`. The tenant-fairness Tyr fleet requires an authenticated
  `tyr.operator` identity on `/stats`, but the readiness poller sent no
  identity token at all. The ephemeral identity fixture now mints an
  operator token alongside the premium/noisy tenant tokens, and the poller
  sends it.
- Fix every `x-tyr-identity-token` header (the fleet readiness poller and
  the load generator's premium/noisy request traffic) to send `Bearer
  <token>` instead of the raw JWT. Tyr rejects a bare token on that header
  with `identity_invalid`, so no authenticated tenant-fairness request
  could previously be admitted end to end.

## 0.13.1 - 2026-08-04

### Fixed

- Make `demo/verify-full-stack-bootstrap.mjs` use operating-system-assigned
  ephemeral ports for its fake telemetry relay, Prometheus, and Grafana
  services. `npm run verify` no longer waits for hard-coded ports 8200, 9090,
  and 3000 to become free when a real demo stack is already running.
- Add `--telemetry-relay-url` and `--prometheus-url` overrides to
  `demo/run-demo.mjs`, and use the existing `--grafana` override consistently
  for readiness checks. All defaults remain unchanged for normal demo runs.
- Remove local environment state and generated run output from the release
  archive so publication hygiene passes without exposing credentials or
  packaging transient benchmark artifacts.

## 0.13.0

### Added

- Add `npm run demo:hetero:adaptive` and
  `npm run demo:hetero:adaptive:blind` as the canonical mixed-workload
  comparisons. Both combine lognormal request sizes, progressive token
  reconciliation, a demand-aware 28/4 protected capacity profile, and all
  comparison arms on the same five traces.
- Add the named `adaptive-28-4` capacity profile. It fixes the shared envelope
  at 32 concurrency slots and 64,000 in-flight tokens, with 28/4 protected
  concurrency and 24,000/40,000 protected tokens. Conflicting overrides are
  rejected instead of silently changing the policy a result claims to measure.
- Add a per-seed adaptive acceptance record to sweep summaries. It reports
  upstream 429s, batch completions, borrowed slots, controller lending proof,
  floor restoration, restoration duration, and first batch service latency.
- Add the `--require-adaptive-proof` gate with per-seed interactive, batch,
  controller-event, floor-restoration, and upstream-overload checks. The gate
  requires the protected four-slot batch floor to complete at least four
  requests per seed and treats occupancy above 28 as sweep-level corroboration.
  Failed-run evidence remains available for diagnosis.
- Add a preflight check that TCP 9000 is free before a run starts. The provider
  simulator is a host process, so no Compose command and no `npm run demo:down`
  can release that port; an orphan from an interrupted run previously surfaced
  as a startup timeout part-way into an arm. The check tolerates a socket that
  is still being released between seeds.
- Add `demo/host-process-lib.mjs` and `demo/verify-host-supervision.mjs`,
  extracting host child supervision from the presenter so its failure reporting
  is covered by the verification suite without Docker.

### Changed

- Record the selected capacity profile in every new MoFlux result and aggregate
  summary. Historical 31/1 runs are labeled `historical-31-1`; existing
  `--lending` experiments remain available as `custom-demand-aware` policies.
- Keep `demo:hetero` and `demo:hetero:blind` unchanged for historical 31/1
  reproduction. The adaptive commands are additive and do not relabel or
  overwrite reviewed evidence.

### Fixed

- Validate the adaptive batch guarantee using at least four completed batch
  requests per seed rather than a workload-dependent success percentage.
- Treat idle-window occupancy above 28 as sweep-level corroboration while
  retaining Latchflo's `capacity_group.lending_observed` event as the per-seed
  source of truth.
- Remove local `.env`, macOS metadata, scratch arm JSON, and generated run
  directories from the release copy so publication hygiene passes without
  deleting reviewed evidence.
- Keep the slow-drain and full-presenter verification checks bounded while
  allowing enough time for them to complete on slower CI hosts.
- Report why a host process failed to start instead of reporting only that it
  did. The liveness guard tested `child.exitCode !== null`, which stays `null`
  when a process is terminated by a signal, so a killed simulator or replica
  was mistaken for a slow one: the poll ran to its full deadline and reported
  `timed out waiting for <label>; last result: fetch failed`, the same sentence
  a slow start, a crash, and a taken port all produced. Startup failures now
  name the exit code or signal, report elapsed time and whether the process was
  still running, and carry the child's own last output — including the case
  where it produced none.
- Report a bind failure in the provider simulator and the replicas as one line
  naming the port, rather than an unhandled `error` event stack from
  `node:net` that identifies neither component nor collision.
- Route the provider simulator's port through a single constant shared by the
  preflight, the launch arguments, and the replica upstream.

## 0.12.0

### Added

- Add an Anthropic-shaped streaming path across the provider simulator, load
  generator, licensed presenter, Tyr configuration, and verification suite.
  The simulator emits input usage at `message_start` and monotonic cumulative
  output usage during the stream, which gives Tyr 0.19.0 the live usage signal
  required to exercise async-bulkhead-llm 3.13.0 progressive reconciliation.
- Add `npm run demo:progressive` as the explicit progressive benchmark command
  and `npm run demo:openai` as the retained OpenAI-shaped compatibility path.
  The canonical `npm run demo` path now defaults to Anthropic-shaped streams;
  OpenAI-shaped usage still settles at completion and is not represented as
  evidence of early release.
- Record progressive usage reports, applied and coalesced updates, tokens
  released before completion, the early-release share of all refunds, and the
  pinned reconciliation policy in every MoFlux result.
- Add Grafana panels for progressive early-release share and reconciliation
  activity, plus simulator and load-generator contract tests for Anthropic SSE
  usage events.

### Changed

- Pin the licensed stack to Tyr 0.19.0, Latchflo 0.6.1,
  async-bulkhead-llm 3.13.0, and async-bulkhead-ts 1.0.1.
- Enable progressive reconciliation on every benchmark Tyr pool with a
  256-token update step and a 256-token future-output safety margin. Presenter
  startup now rejects a live pool that does not report that exact policy.
- Keep using Latchflo's existing `inFlightTokens` and `availableTokens` demand
  snapshot fields. No benchmark-side control-plane protocol extension is
  required: progressively reduced Tyr occupancy flows through the existing
  authenticated heartbeat.
- Preserve every previously reviewed result at its committed bytes. The
  existing corpus records Tyr 0.17.0 and Latchflo 0.5.1; this release does not
  claim new performance numbers or relabel historical evidence for the new
  runtime.

### Fixed

- Correct the video documentation to describe generated run directories and
  explicit evidence promotion instead of implying normal sweeps overwrite the
  reviewed `results/video-seed-sweep*` paths.
- Correct stale prose that described the reviewed corpus as Tyr 0.16.0 /
  Latchflo 0.5.0 despite the recorded runtime fields reading 0.17.0 / 0.5.1.
- Make the canonical `npm run demo` command explicitly select Anthropic
  streaming rather than relying only on the presenter's default.
- Keep Anthropic requests protocol-shaped by carrying the deterministic replay
  key in `metadata.user_id` instead of an unsupported top-level `seed` field.
- Emit standard Anthropic `event:` lines and parse SSE `data:` lines regardless
  of their position within a frame, preserving both Anthropic and OpenAI stream
  handling.
- Refuse to aggregate a seed sweep when any MoFlux run omits or changes the
  pinned progressive-reconciliation policy.

## 0.11.0

### Fixed

- Bound the load generator's end-of-run drain by lack of progress rather than
  by elapsed time. The drain deadline was a fixed 20 seconds, which is not a
  bound on the slowest request any arm can produce: one batch call carries
  roughly 6,700 prefill tokens and can draw up to `--batch-max-tokens` of
  decode, and the simulator's per-stream rate falls by close to an order of
  magnitude at a full 32-slot envelope, so a late batch request legitimately
  needs tens of seconds to finish. Two runs of the identical seed-5 trace
  drained in 13.2s and 20.0s — same requests, different host load — so which
  side of the constant a run landed on was decided by the machine, not by the
  benchmark. When it landed on the wrong side the whole seed was thrown away,
  and it was thrown away in the uncontrolled baseline first, because that arm
  has the longest tail by construction. The drain now waits while requests are
  completing or streaming, stops on `--drain-idle-ms` (default 20,000) when
  nothing advances, and stops absolutely on `--drain-max-ms` (default 180,000).
  Recorded results are unaffected: a run that previously finished inside 20
  seconds recorded exactly what it records now. Runs that previously crashed
  now complete, and the tail they were hiding lands in the arm's own latency
  percentiles.
- Name the straggler when a drain does fail. The error reported only a count,
  which cannot distinguish a slow decode from a dead socket — the distinction
  that decides whether a run is a bad result or a bad harness. It now reports
  each unfinished request's trace id, class, arrival, attempt, phase, last
  status, size and age.
- Stop sweeps from overwriting reviewed evidence. Every run now writes to
  `results/runs/<sweep>/<run-id>/` and nothing else; `results/<sweep>.json` and
  `results/<sweep>/` are written only by the new `demo/publish-evidence.mjs`.
  Previously `npm run demo:hetero` replaced the published five-seed sweep in
  place, and nothing detected it: the JSON stayed valid, the path stayed
  approved, and only the `runtime.tyr.version` recorded inside each per-seed
  file revealed that a different runtime had produced the numbers.
- Add `scripts/verify-publication.mjs` coverage that reviewed evidence is
  byte-identical to its committed copy, naming the exact paths to restore. This
  is the check that would have caught the overwrite; approving a path is not the
  same as protecting its contents.
- Forward `--honor-retry-hints` from the presenter to the load generator, and
  record the mode in `scenario.workload.honorRetryHints`. The generator has
  parsed the flag since 0.7.0 but nothing ever sent it, so the exact A/B it
  exists for could not be run from any entry point. MoFlux is the only
  local-admission arm that emits `Retry-After` / `x-admission-retry-after-ms`,
  so its measured TTFT carries the cost of hint-imposed waiting that the static
  cap and Redis arms never pay — and until now that contribution could not be
  isolated. `npm run demo:hetero:blind` is the paired blind-backoff run; the
  trace hash is unchanged either way, so the pair is exact.
- Correct two false provenance comments in `.gitignore`. The preserved sweep was
  labelled Tyr 0.16.0 / Latchflo 0.5.0 when the per-seed files it describes
  record 0.17.0 / 0.5.1, and `results/lending.json` was labelled historical
  pre-0.11.0 output when it is generated by this release. Generated lending
  output is no longer unignored or treated as approved evidence; it lands in a
  run directory like everything else.

### Added

- Add `load/verify-drain.mjs` to the verification suite: a slow but streaming
  drain completes and records every request, a stream that goes silent still
  fails the run and names the straggler, and a stream that never ends is
  stopped by the hard cap.
- Add `demo/evidence-paths-lib.mjs` as the single declaration of which paths
  hold reviewed evidence. The sweep, the presenter and the publication check all
  read it, so the guard and the gate cannot drift apart.
- Add `demo/publish-evidence.mjs` (`npm run evidence:publish`,
  `npm run evidence:list`) to promote one completed run to reviewed evidence. It
  refuses to replace an existing copy without `--force`, retargets the per-seed
  pointers in the summary, and repairs `scenario.trace.evidence`, which
  previously named a scratch file the sweep deleted on the way out.
- Add `--publish-as=<name>` to the sweep for the case where promotion is
  intended up front, and `--run-id=<id>` for reproducing a run directory name.
- Add `results/runs/<sweep>/latest.json`, a stable pointer to the newest run.
  `demo/coordinator-ladder.mjs` follows it instead of reading
  `results/video-seed-sweep.json`, which would otherwise have reported whatever
  was last published rather than the rung that just ran.
- Add `demo/verify-evidence-paths.mjs` to the verification suite: the guards
  reject reviewed paths, and the sweep computes its output somewhere else.
- Add a real demand-aware lending path for `npm run demo:lending`. The presenter
  creates a Latchflo 0.6.0 capacity group with protected 28/4 concurrency and
  24,000/40,000-token guarantees, raises both pool ceilings to the shared
  32-slot/64,000-token envelope, and relies on Tyr 0.18.0 demand heartbeats to
  decide when idle guarantees may be lent.
- Add `static-partition`, a dedicated 28/4 local control arm for the lending
  scenario. The lending run no longer compares MoFlux with a generic 32-slot
  static cap and can expose consumption of up to four borrowed slots.
- Add `demo/lending-evidence-lib.mjs` and controller-backed lending evidence.
  A run now requires both idle-window occupancy above the static partition and
  a `capacity_group.lending_observed` audit event before reporting lending as
  proven.
- Record Latchflo demand snapshots, floor-restoration events and deadlines,
  restoration duration, borrowed slots, and per-seed lending proof in the
  aggregate sweep output.

### Changed

- Pin the licensed benchmark path to Tyr 0.18.0 and Latchflo 0.6.0.
- Keep normal comparisons on the existing static 31/1 policy so historical
  benchmark interpretation remains stable. The dedicated lending command now
  uses a fully token-funded 28/4 protected policy. Demand-aware capacity groups
  are enabled only by `--lending` / `npm run demo:lending`.
- Use short renewable leases in the lending scenario so floor restoration is
  observable inside the contended window. Normal benchmark runs retain the
  long grant runway required for a complete phase.
- Keep every pre-0.11.0 JSON result artifact at its committed bytes. Those files
  record Tyr 0.17.0 / Latchflo 0.5.1 in their own `runtime` fields and are not
  relabeled as evidence for Tyr 0.18.0, Latchflo 0.6.0, or demand-aware lending.
  This is no longer a convention a run could break by accident: sweeps cannot
  write those paths, and `npm run verify:publication` fails if their bytes
  differ from the committed copy. Numbers measured under 0.18.0 / 0.6.0 belong
  in a run directory until they are deliberately published.

### Fixed

- Stop treating run-long peak occupancy as proof of lending. A 32/32 peak after
  batch arrives is compatible with a static 28/4 split; the benchmark now
  measures the interactive-only window against the exact static partition.
- Stop treating configuration alone as proof that the batch floor returned.
  Floor restoration now requires controller evidence and observed batch
  service after demand appears.

## 0.10.0

### Added

- Add heterogeneous request sizes: `--size-distribution=lognormal` draws an
  input size and a max-token count per request instead of using one constant
  per class. Exposed as `npm run demo:hetero`. Spread is controlled by
  `--interactive-size-sigma` (default 0.75) and `--batch-size-sigma`
  (default 0).
- Add `bindingConstraint` to every class summary: how many local rejections
  came from the token budget versus concurrency, and `exercisedTokenAwareness`.
  This is the instrument that says whether a run tested token-aware admission
  at all.
- Add `requestSizes` to every class summary — the realised min, p50, p95, max,
  and spread of the replayed trace.
- Aggregate both across seeds. The sweep summary now carries
  `budgetLimitedRejects`, `concurrencyLimitedRejects`, `tokenBoundShare`, and
  the realised request sizes per arm, plus a top-level `tokenAwareness` block
  reporting how many seeds each arm's token budget actually refused work on.
  Recording these per seed but not aggregating them meant answering "did the
  token budget decide anything" required opening five files by hand — and
  until that is answered, a comparison between a token-aware arm and a
  concurrency-only one cannot be read at all. The sweep prints the verdict
  above the head-to-head table, and warns by name about any arm whose budget
  refused nothing.
- Add the coordinator-distance ladder: `--coordinator-latency-ms` simulates
  network distance to the coordination service, applied to every Redis command
  round trip. `npm run demo:coordinator` runs a full paired sweep at each rung
  and reports a per-arm sensitivity slope with an r², plus the crossover
  between per-request and lease-based coordination. Only the Redis arm receives
  the flag, since only it consults a coordinator while admitting.
- Add `demo/coordination-lib.mjs` and `demo/verify-coordination.mjs`. The
  crossover is reported only when observed inside the tested ladder; a ladder
  that never crosses does not license a claim that it would.
- Add `load/verify-trace-sizes.mjs` and `demo/verify-loadgen-args.mjs` to the
  `verify` chain. The second derives the flags the load generator must receive
  from `traceWorkload()` rather than from a hand-written list, so a key added
  to the trace in future is covered without anyone remembering to update it,
  and checks that the generator actually parses each forwarded flag — an
  unknown argument is ignored rather than rejected, so forwarding a flag the
  generator never reads would fail the same way and just as quietly. It also
  asserts both sides declare the same `size-distribution` default, and that the
  default is `uniform`.

### Changed

- Pin the licensed benchmark path to Tyr 0.17.0 and Latchflo 0.5.1.
- Enable Tyr 0.17.0 capacity-aware one-hop routing across the four benchmark
  replicas. Each replica polls the private capacity snapshots of its three peers
  and can forward a request to the replica with better request-specific
  concurrency and token headroom.
- Generate one local-only `TYR_ROUTING_SECRET` for the demo fleet and pass it to
  every Tyr container. Latchflo remains responsible for grants and lease safety;
  this release does not make Latchflo distribute Tyr topology or routing secrets.
- Preserve the committed result corpus byte for byte. Existing JSON evidence
  retains its recorded Tyr 0.16.0 and Latchflo 0.5.0 provenance; rerunning the
  licensed arms produces new evidence under Tyr 0.17.0 and Latchflo 0.5.1.
- Treat the named `results/video-seed-sweep` corpus as reviewed published
  evidence while continuing to reject arbitrary generated JSON elsewhere under
  `results/`.
- Trace format is now versioned by distribution. A uniform trace remains
  **version 1 and hashes exactly as before**; a heterogeneous trace is version
  2. Sizes are drawn from a separate seeded stream, so arrival times and retry
  jitter are byte-identical between a v1 trace and its v2 counterpart — only
  the sizes are new.
- A version-1 trace cannot be replayed under a heterogeneous configuration, or
  the reverse. Mixing them would offer different work to the two arms of a
  pair while both reported a matching scenario.
- Under `lognormal`, the capacity plan no longer requires every concurrency
  slot to be funded for a worst-case request. Provisioning every slot for a
  tail most requests never reach would defeat the point; tokens are expected to
  bind sometimes, and that is the property being measured. The floor still
  holds: a grant must fund at least one worst-case request.

### Notes

- The presenter forwards `--size-distribution`, `--interactive-size-sigma`, and
  `--batch-size-sigma` to the load generator. Without them the generator parses
  its own configuration as uniform, rebuilds the expected workload from that,
  and rejects the version-2 trace the presenter just wrote — both files
  individually correct, only the handshake between them missing. Anything
  included in `traceWorkload()` has to be forwarded, which is what
  `demo/verify-loadgen-args.mjs` enforces.
- **On loopback, a per-request coordinator looks free.** A Redis round trip on
  localhost is a few hundred microseconds, so consulting it on every admission
  costs almost nothing — the most favourable condition that design can be given
  and one that does not exist in production. Every comparison here was run that
  way before 0.10.0, which quietly assumed the answer to the question that
  actually separates the two designs.
- **Why this matters.** With one fixed size per class, token-aware admission
  and a concurrency semaphore are the same algorithm: N slots times a constant
  is a fixed token ceiling, so there is no decision token accounting can make
  that a counter cannot. Every result previously attributed to token awareness
  was unattributable, and a static per-replica cap was expected to match it.
  Real traffic in one class spans one to two orders of magnitude.
- **Version-1 results are preserved, not archived.** `--size-distribution`
  defaults to `uniform`, so `npm run demo` and every existing script reproduce
  the previous traces bit for bit. Seed 3 still hashes to `14745a76…`, which is
  asserted on every verify run.
- Drawn sizes are clamped to a bounded multiple of the class median. An
  unclamped tail would produce requests whose reservation exceeds any single
  grant, reproducing the stranded-capacity failure through the workload rather
  than the configuration.

## 0.9.0

### Added

- Add arms 2 and 4 to the paired seed sweep via `--control-arms=static-cap,redis`
  (or `all`), exposed as `npm run demo:arms`. Every arm replays the same
  immutable trace in the same request-path position; only the admission policy
  differs. Tyr is stopped for each control arm and Redis keys are flushed
  before arm 4, so no managed-path grant or stale lease can leak into a control
  measurement.
- Add `aggregate.versusBaseline` and `aggregate.mofluxVersus` to the sweep
  summary. The second is the comparison that decides deployment: MoFlux against
  each alternative, paired per seed and then medianed.
- Add `results/arm-comparisons.json` with pairwise deltas for every arm.
  `video-comparison.json` keeps its exact baseline-versus-MoFlux shape, so
  existing consumers are unaffected.
- Add the capacity-lending benchmark: `--lending`, exposed as
  `npm run demo:lending`. Widens the idle batch window, splits the run at the
  configured batch arrival, and reports whether interactive borrowed the idle
  floor, whether the floor was reasserted when batch arrived, and what the
  handover cost. Written to `results/lending.json`.
- Add `demo/lending-lib.mjs` with the pure window arithmetic, plus
  `demo/verify-lending.mjs`, `demo/verify-control-arms.mjs`, and
  `demo/verify-arm-services.mjs` to the `verify` chain.
- Start `redis` from the paired presenter, and wait for it to answer `PING`,
  whenever a selected control arm needs it. The service is only brought up when
  arm 4 is actually in the run, so the two-arm demo is unchanged.
- Record per-class `firstAttemptAtMs`, `firstSuccessAtMs`, `admissionGapMs`,
  and a `windows` phase split in every load-generator summary.
- Record `peakActiveBySecond` in the provider simulator so occupancy can be
  scored over a window rather than only as a run-long high-water mark.

### Fixed

- **Arm 2 no longer launches with a `NaN` concurrency ceiling.** The paired
  presenter divided the provider envelope by `OPT.replicas`, but that option
  does not exist in the presenter path. Every semaphore comparison against
  `NaN` was false, so the arm rejected every attempt and produced a misleading
  all-zero result. Arm 2 now derives its replica count from the actual four
  configured replica endpoints, yielding an 8-slot local cap for a 32-slot
  envelope. The replica process also rejects non-finite or non-positive caps
  before traffic starts, and a dedicated regression covers the exact failure.

- **Phase windows are no longer derived from the pruned sample array.**
  `pruneWindows()` trims `samples` to `windowMs` on every metrics scrape, so on
  a 45-second run with batch arriving at 27 seconds the entire idle window was
  discarded before the summary was written. The generator now keeps a separate
  unpruned record and emits the split itself; the previous path reported zero
  idle goodput instead of failing.
- **Occupancy is no longer recorded as zero for seconds with no admission
  event.** A full pool can pass a whole second without an admission or a
  completion; those seconds were being backfilled with 0, claiming the provider
  had gone idle. Gaps now carry the occupancy that actually held, occupancy is
  recorded on completion as well as admission, and a 200ms sampler covers the
  rest.
- Reject an `interactiveCeiling` above the provider envelope. Passing a
  per-replica `maxConcurrent` where the fleet-wide slot count is required made
  a static cap report borrowing that never happened.
- **The Redis-coordinated arm could not run from the paired presenter.**
  `redis` is defined in `demo/compose.yaml` and was started by the standalone
  research walkthrough, but the paired presenter had never needed it and so
  never brought it up. Arm 4 failed at its first state flush. It is now started
  on demand and awaited with a real command rather than a socket connect,
  because a fresh container accepts TCP before it serves. Readiness failure and
  flush failure are also reported as distinct faults; previously a genuine
  flush error was indistinguishable from a missing container.
- Fail Redis readiness during startup rather than mid-sweep, so a missing
  container costs seconds instead of several minutes of completed arms.

### Notes

- A static split and a lending split both reach full occupancy over a whole
  run, so a cumulative peak cannot distinguish them. That case is a named test
  in `verify-lending.mjs`.
- The canonical `npm run demo` remains the two-arm sweep. The four-arm and
  lending runs are separate commands because they cost materially more wall
  clock.
- `demo/verify-arm-services.mjs` checks statically that every arm's declared
  infrastructure is actually started, awaited, and flushed. The rest of this
  chain is pure-function tests that never launch Docker, which is precisely why
  the missing Redis service was not caught before it shipped. It strips
  whole-line comments before checking call sites, so a commented-out call
  cannot pass as a live one.

## 0.8.2

### Changed

- Make `npm run demo:full` start and validate the public telemetry, Prometheus, Grafana, and Redis support stack automatically.
- Increase the support-stack readiness window to 45 seconds for cold Docker Desktop starts.
- Start the support stack before the first narrated phase, wait for the provisioned `moflux-bench` Grafana dashboard, and open its direct URL automatically.
- Add `--no-open-grafana` for headless or externally managed browser sessions.

### Fixed

- Prevent the narrated public walkthrough from failing at `http://127.0.0.1:8200` when users did not manually run `npm run stack:up` first.
- Include Docker Compose status, telemetry-relay logs, and Grafana logs when the support stack genuinely fails to start or provision the dashboard.
- Allow the public walkthrough results directory to be overridden for isolated verification runs.

## 0.8.1

### Changed

- Pin the licensed integration path and local image auto-build to Latchflo 0.5.0 while retaining Tyr 0.16.0.
- Update the example environment, runtime guard, documentation, publication checks, and mocked image-build fixtures to the new Latchflo release.

### Fixed

- Accept `latchflo-control-plane:0.5.0` as the canonical image instead of failing with the stale 0.4.2 compatibility guard.
- Migrate generated local default image tags when the benchmark runtime baseline changes, while preserving custom registry-qualified image references and credentials.
- Remove local environment, macOS metadata, and generated trace output from the publishable archive.

## 0.8.0

### Added

- Add exact `--batch-concurrency-slots` control and make one funded batch slot
  the canonical policy.
- Build missing Tyr 0.16.0 and Latchflo 0.4.2 images automatically from
  matching local source directories before falling back to a registry pull.
- Add regression coverage for local image builds and exact policy propagation.

### Changed

- **Breaking benchmark default.** Replace the nominal 24-interactive / 8-batch
  split with a fully funded 31-interactive / 1-batch split. Token budgets remain
  30,000 / 10,000, so all 32 provider slots can now be exercised.
- Make `npm run demo` fully automatic across seeds 1-5. The prior step-through
  behavior is available as `npm run demo:record`.
- Record exact interactive and batch slot counts, token-funded concurrency, and
  stranded concurrency in every MoFlux result and sweep summary.

### Fixed

- Reject policies whose token allocation funds fewer requests than their
  configured concurrency. The old 24/8 policy now fails preflight with seven
  stranded batch slots instead of silently capping provider occupancy at 25.
- Remove generated sweep output, local credentials, and macOS metadata from the
  publishable tree.

## 0.7.0

### Added

- Pin the licensed integration path to Tyr 0.16.0 and Latchflo 0.4.2.
- Generate the ignored local demo environment automatically on first
  `npm run demo`, using random credentials and the pinned image tags. Existing
  environment files are never overwritten.
- Add release-hygiene, bounded verification, and demo-environment regressions
  to the public CI path.
- Honor admission retry hints in the load generator. A rejection carrying
  `x-admission-retry-after-ms` (preferred) or `Retry-After` now sets the wait
  before the next attempt, instead of the client guessing on a blind
  exponential schedule. Pairs with Tyr 0.16.0, which emits both.
- Add `--honor-retry-hints` (default `true`). Setting it `false` forces blind
  backoff over the identical trace, so the hint's contribution can be measured
  in isolation as an exact A/B rather than inferred.
- Report `retryHints` per traffic class in the result summary: hints received,
  hints that moved the wait off blind backoff, and time spent waiting under
  each policy. `config.honorRetryHints` records the setting in every result.
- Add `load/verify-retry-hints.mjs` to the `verify` chain, covering both header
  forms, the absent-header case, the ignored HTTP-date form, the A/B switch,
  and trace stability.

### Changed

- Send Latchflo 0.4.2 `minimumGrantMaxConcurrent` and
  `minimumGrantTokenBudget` invariants whenever the presenter creates or
  promotes a pool. The values are derived from the same reservation bounds
  used by live-grant validation: 755 tokens for interactive and 9,942 for
  batch.
- Require configured image tags to identify Tyr 0.16.0 and Latchflo 0.4.2 by
  default. Registry-qualified tags are supported; digest-pinned custom names
  require the explicit `MOFLUX_ALLOW_UNPINNED_IMAGES=true` escape hatch.
- Move reviewed historical evidence under `results/curated/`; keep generated
  benchmark output ignored.
- A hint is treated as a floor, never a licence to retry sooner: the wait is
  the larger of the blind backoff and the server's estimate, spread by a
  fraction of itself so replicas do not wake together. This matches how Tyr
  itself consumes `Retry-After` from Latchflo, so the harness measures a
  well-behaved client rather than a bespoke one.

### Fixed

- Remove the committed local `.env`, macOS metadata, machine-specific result
  paths, and stale generated result files from the publishable tree.
- Align `package-lock.json` with package version 0.7.0 and restore repository
  metadata and bounded verification so the advertised release checks finish
  deterministically.
- Update all four Tyr runtime metadata declarations from 0.15.1 to 0.16.0.
- Make load-generator shutdown explicit and lossless: outstanding requests are
  aborted and awaited if the drain deadline is exceeded, the metrics server is
  closed deliberately, and the CLI no longer relies on `process.exit()` to hide
  open HTTP handles.

### Notes

- The hint spread reuses the trace's pre-drawn `retryJitter` rather than
  drawing fresh randomness. Any new draw would shift the PRNG sequence and
  change the trace hash; reusing it keeps hint-aware runs directly comparable
  to existing results. Verified: seed 3 still hashes to `14745a76...`.
- Expect completion rate to rise and tail latency to look worse. Requests that
  previously exhausted their attempts contributed no latency sample at all;
  when they start succeeding they contribute slow ones. A p95 increase
  alongside a completion increase is the fix working, not failing.

## 0.6.1

### Fixed

- Prevent first-registration lease skew from leaving later Tyr replicas without grants until the full steady-state TTL expires.
- Bootstrap Tyr enrollment with a short 5-second grant, promote both pools to the configured steady-state TTL only after all four agents are registered, and then wait for the safe rebalance.
- Validate readiness and live capacity across the entire Tyr fleet simultaneously, including a second readiness check after stats are read, so an early replica cannot expire unnoticed while later replicas become ready.
- Require every accepted grant to retain enough lease runway to finish the benchmark phase; a still-valid 5-second enrollment grant can no longer be mistaken for the promoted steady-state grant.
- Give the long fault-demo phase a 240-second lease so it cannot expire mid-run.
- Add a presenter regression that recreates the observed `sim-interactive on Tyr 8101 received 0 tokens` race and the brief all-ready overlap with a nearly expired batch enrollment grant.

## 0.6.0

### Added

- Generate and preserve one immutable request trace per seed, including logical arrival times, retry jitter, deterministic target choices, and request-level provider sample keys.
- Record exact local rejection reasons and pools, plus requested/available/budget token ranges from Tyr rejection details.
- Validate both the planned capacity split and the live Tyr grants against the initial and bounded adaptive reservation required by one request.
- Add regressions for token-fragmentation detection, trace replay, rejection diagnostics, request-keyed provider sampling, and the topology-aware pool registration.
- Preserve the original five-seed failure under `results/negative-fragmented-batch-floor*`, clearly separated from current canonical output.

### Changed

- **Breaking.** Keep `sim-interactive` on all four Tyr replicas, but register `sim-batch` only on replica 4; the no-control arm uses the same class-specific routing.
- Preserve the 32-concurrency/40,000-token fleet envelope while preventing the 10,000-token batch floor from being fragmented into four unusable 2,500-token grants.
- Decouple the batch concurrency share from the batch token share through `--batch-concurrency-percent` and `--batch-token-percent`; `--batch-floor-percent` remains a compatibility shortcut that sets both.
- Key provider input jitter, output length, and injected fault draws to the trace request seed rather than a shared arrival-order PRNG.
- Require both arms to replay the same trace hash and exact logical request counts before a paired result can be accepted.

### Fixed

- Fix the batch floor preflight, which compared a fleet-wide budget to one request instead of comparing the minimum per-agent grant.
- Fix seeded runs whose realized logical request counts and provider random draws changed with event-loop ordering.
- Isolate the presenter integration test in temporary result and environment files so an interrupted test cannot overwrite the local demo configuration.

## 0.5.0

### Added

- Add `--batch-floor-percent` to partition the fleet envelope between an interactive and a batch pool, giving batch capacity it always has regardless of interactive demand.
- Record the resolved capacity policy (`capacity.batchFloorPercent` and per-pool concurrency and token budgets) in every MoFlux arm result, so runs at different floors cannot be silently compared.
- Reject a batch floor smaller than one batch reservation at startup, rather than reporting a zero batch success rate that looks like starvation but is a misconfiguration.
- Assert fleet-wide token accounting exactly in the presenter regression, so a summary that reads one pool and omits another now fails instead of reporting a partial total.

### Changed

- **Breaking.** Replace the single shared `sim-openai` pool with partitioned `sim-interactive` and `sim-batch` pools across all four Tyr replica configs. Existing `sim-openai` state is not migrated.
- **Breaking.** The load generator now sends `sim-model-interactive` and `sim-model-batch` instead of `sim-model`, because Tyr routes to pools by model prefix only. Override with `--interactive-model` / `--batch-model`.
- Partitioned capacity is not work-conserving: an idle batch pool no longer lends capacity back to interactive. This is the cost of the floor and is stated in the narration.

### Fixed

- Token accounting summed only the single configured pool. With more than one pool it under-reported reservations, consumption, refunds, and overrun.

## 0.4.1

### Added

- Add a persistent benchmark telemetry relay inside the Compose network.
- Label client-side benchmark metrics by both arm and seed.
- Add Grafana health panels for relay scrape status, retained arms, and failed telemetry pushes.
- Add an end-to-end regression that proves baseline and MoFlux interactive p99 latency and TTFT remain exposed together after both load generators exit.
- Make the presenter verify Prometheus target health and arm-specific p99 latency/TTFT ingestion before reporting success.

### Changed

- Have the load generator push snapshots to the relay while retaining its standalone `/metrics` mode for non-demo use.
- Make Prometheus scrape the stable relay service rather than racing an ephemeral host process on port 8200.
- Show the arm and seed in the p99 latency and TTFT panel legends.

### Fixed

- Preserve MoFlux client-observed latency and TTFT telemetry in Grafana after the MoFlux load-generator process exits.

## 0.4.0

### Added

- Add `demo/seed-sweep.mjs` as the canonical licensed presentation path.
- Run fresh same-configured-scenario baseline/MoFlux pairs across seeds 1–5 by
  default, while supporting explicit lists and ranges through `--seeds`.
- Preserve raw baseline, MoFlux, and paired comparison evidence for every seed.
- Write an aggregate JSON report with medians, min/max spread, and sample counts
  for arm metrics, paired deltas, and token reconciliation.
- Add pure aggregation helpers and regression coverage for seed parsing and
  summary calculations.

### Changed

- Make `npm run demo` report a five-seed aggregate instead of a single seed-7
  observation.
- Keep `demo/present.mjs` as the verified single-pair primitive and expose it as
  `npm run demo:single`.
- Update the recording guide and results contract around paired seed sweeps.

### Fixed

- Wait for simulator self-test child processes to exit after termination so the
  next regression cannot inherit a briefly occupied benchmark port.

## 0.3.0

### Added

- Run the no-control benchmark directly inside the video presenter instead of
  delegating to the longer research walkthrough.
- Define the workload once and pass the exact same arrival schedule, request
  sizes, retry policy, provider settings, and seed to both benchmark arms.
- Stamp both result files with a shared scenario fingerprint and fail the
  comparison if the fingerprints differ.
- Report interactive goodput, p50, p95, p95/p50 tail ratio, TTFT, local rejects,
  upstream 429s, provider occupancy, and batch success in video-friendly tables.
- Write `results/video-comparison.json` with calculated same-run deltas.
- Add `npm run demo:baseline` and an end-to-end comparison regression.

### Changed

- `npm run demo` is now the canonical one-command recording path: uncontrolled
  baseline, Tyr + Latchflo enforcement, then an observed comparison.

## 0.2.2

- Reset benchmark-local Latchflo and Tyr volumes before each presenter run so stale unexpired grants cannot block successor grants.
- Add `npm run demo:reset` for explicit recovery from stale local demo state.
- Preserve state only when the presenter is deliberately invoked with `--reuse-state`.

## 0.2.1

- Scrape Tyr directly through Compose service DNS instead of host-loopback port publications that Prometheus could not reliably reach.
- Force-recreate Prometheus and Grafana at presenter startup so updated scrape and dashboard configuration is always loaded.
- Clarify that panels remain blank until a workload phase begins.

## 0.2.0

### Added

- Add a one-command presenter flow: `npm run demo` now runs a short uncontrolled
  baseline, initializes Latchflo, starts four Tyr instances, waits for active
  grants, runs the identical workload, and prints a comparison plus token
  recovery.
- Add `demo:moflux`, `demo:fault`, `demo:doctor`, `demo:full`, and `demo:down`
  commands.
- Add Tyr-native Grafana panels for in-flight requests, in-flight tokens, token
  reconciliation, capacity recovery, and grant revisions.
- Add a video-specific runbook and narration in `demo/VIDEO-DEMO.md`.

### Fixed

- Classify Tyr responses containing `x-admission-reason` as local admission
  rejections rather than upstream provider 429s.
- Create or update the Latchflo pool before starting Tyr, eliminating the
  permanent `unknown pool` registration failure.
- Default the local video overlay to a writable Tyr runtime user so a fresh
  named volume does not fail to persist the rotated Latchflo agent token.
- Measure token recovery as a per-run delta rather than reporting lifetime
  counters left by earlier presentations.

## 0.1.1

### Fixed

- Treat an SSE response that terminates after headers as a retryable transport
  failure. Killing a replica during a fault-injection phase no longer crashes
  the load generator with Undici's `TypeError: terminated`.
- Delete an arm's previous result before starting it and stop the walkthrough
  when the load generator exits unsuccessfully. A failed run can no longer be
  reported using stale sample JSON.

### Added

- Regression coverage that drops active streaming sockets and verifies that the
  load generator records transport errors, retries, writes its summary, and
  exits normally.

## 0.1.0

- Initial public benchmark harness.
