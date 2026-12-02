# Repository layout

```
sim/provider-sim.ts    simulated provider with the parameterized curve
sim/pool-lib.ts        the simulated pool: admission, the tick, the three API shapes
sim/sampling-lib.ts    request-keyed deterministic draws for sizes and faults
sim/usl-lib.ts         the Universal Scalability Law throughput curve
sim/verify-sim.ts      self-test: curve fidelity, backpressure, output distribution
load/verify-loadgen.ts regression: dropped SSE stream is retried without crashing
demo/verify-telemetry-relay.mjs verifies retained baseline/MoFlux p99 and TTFT
sim/sweep.ts           sweeps σ and κ, fails if any point leaves tolerance
arms/replica.ts        one replica; --arm selects the admission policy
arms/admission-policy-lib.ts passthrough, static-cap and redis admission policies
arms/redis-client.ts   dependency-free RESP client
load/loadgen.ts        open-loop multi-class generator: the run, top to bottom
load/loadgen-config-lib.ts command-line parsing, defaults and validation
load/run-state-lib.ts  per-class counters, clocks and recording helpers
load/request-lib.ts    one logical request and its retries
load/request-body-lib.ts the body and headers of one attempt
load/stream-lib.ts     reads an OpenAI or Anthropic event stream
load/admission-lib.ts  records local rejections, borrowed-slot deadlines and 5xx
load/metrics-lib.ts    Prometheus text metrics and the relay push
load/drain-lib.ts      end-of-run drain: complete, censored or failed
load/summary-lib.ts    percentiles, phase windows and the published summary
load/trace-lib.ts      builds, hashes and validates the immutable request trace
load/burst-replay-lib.ts burst-recovery-v4 setup checkpoint
load/retry-policy.ts   blind and hinted retry backoff
load/rejection-lib.ts  classifies zero-capacity-envelope (no live grant) refusals
load/diagnostics-lib.ts credential redaction for retained diagnostics
types/                 shapes shared between modules, each declared once: the trace,
                       the load summary, the load generator, simulator and replica
                       configurations and state, the samples, engine events,
                       controller grants and clock captures the experiment
                       scripts collect, the arm summaries a seed sweep reads, the
                       vLLM experiment's workload, policy, metrics and results,
                       and the OpenAI experiments' requests, records, rate limits
                       and summaries
test/                  unit tests for the library modules, run by npm test
tsconfig.json          strict type-check settings for npm run check
demo/seed-sweep.ts     canonical paired multi-seed presenter (Tyr + licensed Latchflo)
demo/seed-sweep-lib.ts pure aggregation helpers
demo/seed-sweep-report-lib.ts the tables a sweep prints about its summary
demo/arm-metrics-lib.ts the metrics a sweep takes from one arm's summary
demo/adaptive-proof-lib.ts whether a sweep proves the adaptive 28/4 policy
demo/present.mjs       verified single-pair presenter used by the sweep
demo/run-demo.ts       full narrated public research walkthrough
demo/support-stack-lib.ts the walkthrough's support stack: Compose startup, readiness waits, Grafana, Redis
demo/run-demo-report-lib.ts the walkthrough's per-arm report and closing comparison table
demo/tenant-fairness.ts authenticated admission-class arms and the restoration ladder
demo/tenant-fairness-prerequisites-lib.ts Docker, OpenSSL and the two licensed images, checked before a run
demo/tenant-fairness-fleet-lib.ts Latchflo's pools and agents, Tyr's statistics, the bootstrap for a seed
demo/tenant-fairness-observation-lib.ts the adaptive arm's lending samples, its handoff, the ladder's evidence
demo/tenant-fairness-run-lib.ts the seeds, the lines a seed prints, the sweep's summary
demo/local-inference.ts unmetered self-hosted benchmark against a local Ollama server
demo/local-inference-lib.ts locality guard, Ollama request body, per-arm aggregation
demo/local-contention.ts unmetered workload-isolation benchmark under local contention
demo/local-contention-unlent.ts the same benchmark under the profile that never lends one interactive slot
demo/local-contention-control-lib.ts the model pull, Latchflo's pools, agents and demand, Tyr's statistics, an arm's control-plane evidence
demo/local-contention-sampling-lib.ts one sample of an arm, the sampler of a measured run, the waits for a grant and a floor
demo/local-contention-warmup-lib.ts the warm-up requests before an arm is measured, and what a failed one records
demo/local-contention-run-lib.ts seeds and arms, the load generator's arguments, an arm's entry and evidence, the printed lines
demo/local-contention-summary-lib.ts a sweep's summary and the table printed under it
demo/local-contention-lib.ts contention profile, arms, policy, workload, thresholds, arm order
demo/local-contention-policy-lib.ts the managed arms' Latchflo pools and restoration claims
demo/local-contention-metrics-lib.ts per-class metrics read off a load summary
demo/local-contention-demand-lib.ts what a sample says about a class's demand
demo/local-contention-invariants-lib.ts capacity invariants checked against every sample
demo/local-contention-lending-lib.ts lending episodes and handoff safety
demo/local-contention-timeline-lib.ts the demand-return timeline and its sampled window
demo/local-contention-proof-lib.ts localContentionSeedProof: validity and safety of one seed
demo/local-contention-sweep-proof-lib.ts arm comparison, localContentionProof, cross-seed aggregate
demo/LOCAL-CONTENTION.md contention benchmark: arms, phases, acceptance, claim boundary
demo/vllm-contention.mjs four-arm vLLM contention benchmark on CUDA or native Metal
demo/vllm-contention-lib.ts vLLM arms, workload profiles, thresholds, arm order
demo/vllm-policy-lib.ts vLLM policy profiles, the managed arms' policy and pool
demo/vllm-telemetry-lib.ts vLLM engine metrics, parsed and summarized per arm
demo/vllm-host-telemetry-lib.ts GPU, process and macOS host-pressure telemetry
demo/vllm-proof-lib.ts vllmSeedProof: whether one seed is valid evidence
demo/vllm-sweep-proof-lib.ts arm comparison, vllmSweepProof, the boundary check
demo/VLLM-CONTENTION.md vLLM benchmark: arms, validity gates, claim boundary
demo/vllm/            vLLM CUDA and Metal stacks with Latchflo and two Tyr arms
demo/diagnostics-lib.ts saves logs, grants, events and Tyr stats before cleanup
demo/ollama/          local inference stacks: compatibility, and contention with Latchflo
demo/openai/          live OpenAI stacks for the compatibility and overload paths
demo/openai-overload.ts budget-capped live OpenAI overload comparison, and its calibration
demo/openai-overload-lib.ts the compare trace, the spend estimate, Tyr's configuration, an arm's summary
demo/openai-overload-provider-lib.ts one request: its headers, its stream and the record kept of it
demo/openai-overload-recovery-lib.ts the provider's rate limits, and the wait for them before an arm or a stage
demo/openai-overload-calibration-lib.ts the sustained calibration: options, plan, stages, pressure, summary
demo/openai-overload-burst-lib.ts the legacy burst calibration
demo/openai-overload-compare-lib.ts the comparison: options, plan, an arm's replay, the summary
demo/openai-overload-stack-lib.ts identity tokens for Tyr, the JWKS server, the wait for Tyr
demo/restoration-contract-lib.ts Latchflo 0.21.0 per-resource restoration contracts
demo/restoration-enforceability-lib.ts what a restoration mechanism guarantees, and its bill
demo/restoration-evidence-lib.ts what Tyr and Latchflo recorded about a restoration
demo/version-lib.ts   shared runtime capability gating
demo/compose.yaml      telemetry relay + Prometheus + Grafana + Redis
demo/prometheus/       Prometheus scrape configuration
demo/grafana/          provisioned datasource and dashboard
scripts/replicate.sh   multi-seed runs
scripts/aggregate.ts   medians and spread across seeds
guides/                topical documentation
results/               generated and curated run data
.github/workflows/     Node 22/24 verification in CI
```
