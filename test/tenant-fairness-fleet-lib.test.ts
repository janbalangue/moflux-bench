import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { assertProviderIdentity, classGrantRows, jsonRequest, poolSpecs, tenantFleet } from "../demo/tenant-fairness-fleet-lib.ts";
import type { TenantFleetOptions } from "../demo/tenant-fairness-fleet-lib.ts";
import { TENANT_FAIRNESS_POLICY, tenantPoolDefinition } from "../demo/tenant-fairness-lib.ts";
import { dig } from "../load/json-lib.ts";
import { ADMIN_TOKEN, agents, demandStatus, lentLimits, listening, poolStats, replicaLimits, standInFleet } from "./tenant-fairness-support.ts";
import type { Asked, FleetStandIn } from "./tenant-fairness-support.ts";

// Every expected value, message and request here was recorded from the code as it stood in the JavaScript tenant-fairness script at v0.54.0.
// The stand-ins are on ports of their own, so the addresses in a message are theirs where the script's were fixed.

/** A server that answers every request the same way, and notes what it was asked. */
async function answering(t: TestContext, answer: { status?: number; body?: string }) {
  const seen: Omit<Asked, "to" | "identityToken">[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { text += chunk; });
    request.on("end", () => {
      seen.push({ method: request.method ?? "", path: request.url ?? "", authorization: request.headers.authorization, contentType: request.headers["content-type"], body: text });
      response.writeHead(answer.status ?? 200, { "content-type": "text/plain", connection: "close" }).end(answer.body ?? "");
    });
  });
  const port = await listening(t, server);
  return { port, url: `http://127.0.0.1:${port}`, seen, answer };
}
/** A port nothing listens on: a stand-in's, once it has been closed. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  return address.port;
}
const message = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); } catch (error) { assert.ok(error instanceof Error); return error.message; }
  return assert.fail("expected a rejection");
};

describe("assertProviderIdentity", () => {
  const ID = "11111111-2222-3333-4444-555555555555";
  const simulator = (t: TestContext, body: unknown, status = 200) => answering(t, { status, body: typeof body === "string" ? body : JSON.stringify(body) });

  test("accepts the simulator that announced itself, and any simulator when the line names no instance", async (t) => {
    const { port } = await simulator(t, { service: "moflux-provider-sim", instance: ID });
    await assertProviderIdentity(`provider-sim :9000 instance=${ID} ready`, port);
    await assertProviderIdentity("provider-sim :9000", port);
    await assertProviderIdentity(undefined, port);
    await assertProviderIdentity(null, port);
  });

  test("refuses a simulator that is not the one that announced itself", async (t) => {
    const { port, url } = await simulator(t, { service: "moflux-provider-sim", instance: ID });
    const other = "99999999-2222-3333-4444-555555555555";
    assert.equal(await message(() => assertProviderIdentity(`provider-sim :9000 instance=${other}`, port)),
      `${url}/admin/stats is a provider simulator, but not the one this seed started (expected ${other}, reached ${ID})`);
  });

  test("refuses an answer that is not the simulator's", async (t) => {
    for (const body of [{ service: "something-else" }, null, [], {}]) {
      const { port, url } = await simulator(t, body);
      assert.equal(await message(() => assertProviderIdentity(`instance=${ID}`, port)), `${url}/admin/stats is answering, but it is not provider-sim`);
    }
  });

  test("an address that does not answer as the simulator is reported with how to find who holds the port", async (t) => {
    const hint = (port: number) => `Check \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` and HTTP_PROXY/HTTPS_PROXY/NO_PROXY.`;
    const failing = await simulator(t, "busy", 503);
    assert.equal(await message(() => assertProviderIdentity(`instance=${ID}`, failing.port)),
      `provider simulator announced itself on port ${failing.port} but ${failing.url}/admin/stats did not answer as the simulator (HTTP 503). ${hint(failing.port)}`);
    const html = await simulator(t, "<html>busy</html>");
    const unreadable = await message(() => assertProviderIdentity(`instance=${ID}`, html.port));
    assert.ok(unreadable.startsWith(`provider simulator announced itself on port ${html.port} but ${html.url}/admin/stats did not answer as the simulator (`), unreadable);
    assert.ok(unreadable.endsWith(`JSON). ${hint(html.port)}`), unreadable);
    const port = await closedPort();
    assert.equal(await message(() => assertProviderIdentity(`instance=${ID}`, port)),
      `provider simulator announced itself on port ${port} but http://127.0.0.1:${port}/admin/stats did not answer as the simulator (fetch failed). ${hint(port)}`);
  });
});

describe("jsonRequest", () => {
  test("asks with GET and no headers of its own, and returns the status and the parsed answer", async (t) => {
    const { url, seen } = await answering(t, { body: '{"a":1,"b":[2]}' });
    assert.deepEqual(await jsonRequest(`${url}/v1/x?y=1`), { status: 200, body: { a: 1, b: [2] } });
    assert.deepEqual(seen, [{ method: "GET", path: "/v1/x?y=1", authorization: undefined, contentType: undefined, body: "" }]);
  });

  test("sends a token as a bearer, and a body as JSON", async (t) => {
    const { url, seen, answer } = await answering(t, { status: 201, body: '{"created":true}' });
    assert.deepEqual(await jsonRequest(`${url}/v1/pools`, { method: "POST", token: "secret", body: { name: "p", n: 1 }, allowed: [200, 201] }), { status: 201, body: { created: true } });
    answer.status = 200;
    await jsonRequest(`${url}/v1/pools/p`, { method: "PUT", body: null });
    assert.deepEqual(seen, [
      { method: "POST", path: "/v1/pools", authorization: "Bearer secret", contentType: "application/json", body: '{"name":"p","n":1}' },
      { method: "PUT", path: "/v1/pools/p", authorization: undefined, contentType: "application/json", body: "null" },
    ]);
  });

  test("an answer of any JSON value is returned as it is, and an empty one as null", async (t) => {
    const { url, answer } = await answering(t, {});
    for (const [body, parsed] of [["[1,2]", [1, 2]], ['"text"', "text"], ["null", null], ["", null], ["  \n", null]] as const) {
      answer.body = body;
      assert.deepEqual(await jsonRequest(url), { status: 200, body: parsed }, JSON.stringify(body));
    }
  });

  test("an answer that is not JSON is null where its status is allowed", async (t) => {
    const { url } = await answering(t, { status: 404, body: "no such pool" });
    assert.deepEqual(await jsonRequest(url, { allowed: [200, 404, 405] }), { status: 404, body: null });
  });

  test("a status that is not allowed is an error with the request and the answer's text", async (t) => {
    const { url, answer } = await answering(t, { status: 500, body: "it broke" });
    assert.equal(await message(() => jsonRequest(`${url}/v1/x`)), `GET ${url}/v1/x returned HTTP 500: it broke`);
    answer.body = "";
    assert.equal(await message(() => jsonRequest(`${url}/v1/x`, { method: "POST" })), `POST ${url}/v1/x returned HTTP 500: <empty>`);
    Object.assign(answer, { status: 201, body: '{"x":1}' });
    assert.equal(await message(() => jsonRequest(url, { allowed: [200, 202] })), `GET ${url} returned HTTP 201: {"x":1}`);
  });
});

describe("poolSpecs and classGrantRows", () => {
  test("the six pools are the four arms' and the ladder's two, each under its class policy, with the lifetime given", () => {
    const specs = poolSpecs(3000);
    assert.deepEqual(specs.map((spec) => spec.name), ["sim-shared", "sim-ceilings", "sim-protected", "sim-adaptive", "sim-unlent", "sim-deadline"]);
    assert.deepEqual(specs, [
      tenantPoolDefinition("sim-shared", 3000),
      tenantPoolDefinition("sim-ceilings", 3000, { classPolicy: "ceilings" }),
      tenantPoolDefinition("sim-protected", 3000, { classPolicy: "protected" }),
      tenantPoolDefinition("sim-adaptive", 3000, { classPolicy: "adaptive" }),
      tenantPoolDefinition("sim-unlent", 3000, { classPolicy: "unlent" }),
      tenantPoolDefinition("sim-deadline", 3000, { classPolicy: "unlent" }),
    ]);
    assert.deepEqual([...new Set(poolSpecs(240_000).map((spec) => spec.grantTtlMs))], [240_000]);
  });

  test("a replica's statistics become the pool and each class's four limits, as numbers", () => {
    const stats = [{ "sim-a": poolStats(replicaLimits("protected")) }, { "sim-a": { admissionClasses: { classes: { noisy: { limits: { maxConcurrent: "6" } }, premium: null, odd: {} } } } }];
    assert.deepEqual(classGrantRows(stats, "sim-a"), [
      { pool: "sim-a", limits: { admissionClasses: {
        premium: { protectedConcurrent: 1, maxConcurrent: 2, protectedInFlightTokens: 2000, maxInFlightTokens: 16_000 },
        noisy: { protectedConcurrent: 1, maxConcurrent: 6, protectedInFlightTokens: 9000, maxInFlightTokens: 16_000 },
      } } },
      { pool: "sim-a", limits: { admissionClasses: {
        noisy: { protectedConcurrent: 0, maxConcurrent: 6, protectedInFlightTokens: 0, maxInFlightTokens: 0 },
        premium: { protectedConcurrent: 0, maxConcurrent: 0, protectedInFlightTokens: 0, maxInFlightTokens: 0 },
        odd: { protectedConcurrent: 0, maxConcurrent: 0, protectedInFlightTokens: 0, maxInFlightTokens: 0 },
      } } },
    ]);
  });

  test("a replica without the pool, or without classes in it, has a row with no classes", () => {
    const empty = { pool: "sim-a", limits: { admissionClasses: {} } };
    assert.deepEqual(classGrantRows([null, undefined, {}, { "sim-b": poolStats(replicaLimits("protected")) }, { "sim-a": {} }, { "sim-a": { admissionClasses: null } }], "sim-a"),
      [empty, empty, empty, empty, empty, empty]);
    assert.deepEqual(classGrantRows([], "sim-a"), []);
  });
});

describe("tenantFleet", () => {
  const SERVICES = ["tyr-r1", "tyr-r2", "tyr-r3", "tyr-r4"];
  const POOLS = ["sim-shared", "sim-ceilings", "sim-protected", "sim-adaptive", "sim-unlent", "sim-deadline"];
  /** The fleet as the runner builds it, at the stand-ins, with waits short enough for a test. `docker compose` is noted among the requests. */
  function fleetOf(stand: FleetStandIn, change: Partial<TenantFleetOptions> = {}) {
    let minted = 0;
    return tenantFleet({
      latchfloUrl: stand.latchfloUrl,
      tyrPorts: stand.tyrPorts,
      tyrServices: SERVICES,
      operatorToken: () => { minted += 1; return `operator-token-${minted}`; },
      compose: (...args) => { stand.asked.push({ to: "docker", method: "compose", path: args.join(" "), authorization: undefined, identityToken: undefined, contentType: undefined, body: undefined }); },
      enrollmentTtlMs: 3000,
      steadyTtlMs: 240_000,
      readinessTimeoutMs: 300,
      agentsTimeoutMs: 300,
      fleetTimeoutMs: 300,
      ...change,
    });
  }
  const totals = {
    ceilings: {
      premium: { protectedConcurrent: 0, maxConcurrent: 8, protectedInFlightTokens: 0, maxInFlightTokens: 64_000 },
      noisy: { protectedConcurrent: 0, maxConcurrent: 24, protectedInFlightTokens: 0, maxInFlightTokens: 64_000 },
    },
    protected: {
      premium: { protectedConcurrent: 4, maxConcurrent: 8, protectedInFlightTokens: 8000, maxInFlightTokens: 64_000 },
      noisy: { protectedConcurrent: 4, maxConcurrent: 24, protectedInFlightTokens: 36_000, maxInFlightTokens: 64_000 },
    },
  };

  describe("configurePools", () => {
    test("creates each pool Latchflo does not have, with its whole definition", async (t) => {
      const stand = await standInFleet(t);
      await fleetOf(stand).configurePools(ADMIN_TOKEN, 3000, { allowCreate: true });
      assert.deepEqual(stand.routes(), POOLS.flatMap((pool) => [`latchflo PUT /v1/pools/${pool}`, "latchflo POST /v1/pools"]));
      const [update, create] = stand.asked;
      const { name, ...settings } = tenantPoolDefinition("sim-shared", 3000);
      assert.deepEqual([update.body, update.authorization, update.contentType], [settings, `Bearer ${ADMIN_TOKEN}`, "application/json"]);
      assert.deepEqual([create.body, create.authorization], [{ name, ...settings }, `Bearer ${ADMIN_TOKEN}`]);
      assert.deepEqual([...stand.answers.pools], POOLS);
    });

    test("updates a pool Latchflo has, without its name, and creates one it refuses to update that way", async (t) => {
      const stand = await standInFleet(t);
      for (const pool of POOLS) stand.answers.pools.add(pool);
      await fleetOf(stand).configurePools(ADMIN_TOKEN, 240_000, { allowCreate: false });
      assert.deepEqual(stand.routes(), POOLS.map((pool) => `latchflo PUT /v1/pools/${pool}`));
      assert.deepEqual(stand.asked.map((request) => request.body), poolSpecs(240_000).map(({ name, ...settings }) => settings));
      stand.asked.length = 0;
      stand.answers.updateStatus = 405;
      await fleetOf(stand).configurePools(ADMIN_TOKEN, 3000, { allowCreate: true });
      assert.equal(stand.routes().filter((route) => route === "latchflo POST /v1/pools").length, 6);
    });

    test("a pool that cannot be updated is an error where creating is not allowed, and so is one that cannot be created", async (t) => {
      const stand = await standInFleet(t);
      assert.equal(await message(() => fleetOf(stand).configurePools(ADMIN_TOKEN, 240_000, { allowCreate: false })), "Latchflo could not update pool sim-shared");
      assert.deepEqual(stand.routes(), ["latchflo PUT /v1/pools/sim-shared"]);
      stand.answers.createFailure = { status: 500, text: "it could not" };
      assert.equal(await message(() => fleetOf(stand).configurePools(ADMIN_TOKEN, 3000, { allowCreate: true })),
        `POST ${stand.latchfloUrl}/v1/pools returned HTTP 500: it could not`);
      stand.answers.updateStatus = 409;
      assert.equal(await message(() => fleetOf(stand).configurePools(ADMIN_TOKEN, 3000, { allowCreate: true })),
        `PUT ${stand.latchfloUrl}/v1/pools/sim-shared returned HTTP 409: no such pool`);
    });
  });

  describe("waitForAgents", () => {
    test("asks until Latchflo lists an agent for every replica, and returns them", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.agents = (call) => ({ agents: call === 1 ? agents(2) : agents() });
      assert.deepEqual(await fleetOf(stand, { agentsTimeoutMs: 3000 }).waitForAgents(ADMIN_TOKEN), agents());
      assert.deepEqual(stand.routes(), ["latchflo GET /v1/agents", "latchflo GET /v1/agents"]);
      assert.equal(stand.asked[0].authorization, `Bearer ${ADMIN_TOKEN}`);
    });

    test("an agent without one of the three capabilities stops the wait, by its name", async (t) => {
      const stand = await standInFleet(t);
      for (const capability of ["admissionClasses", "admissionClassDemand", "admissionClassOccupancyAck"]) {
        stand.answers.agents = () => ({ agents: agents(4, (index) => (index === 2 ? { [capability]: false } : {})) });
        assert.equal(await message(() => fleetOf(stand).waitForAgents(ADMIN_TOKEN)), `tyr-r3 did not advertise ${capability} capability`);
      }
      stand.answers.agents = () => ({ agents: [{ capabilities: {} }, {}, {}, {}] });
      assert.equal(await message(() => fleetOf(stand).waitForAgents(ADMIN_TOKEN)), "unknown agent did not advertise admissionClasses capability");
    });

    test("a fleet that never lists every replica times out with how many it listed", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.agents = () => ({ agents: agents(3) });
      assert.equal(await message(() => fleetOf(stand).waitForAgents(ADMIN_TOKEN)), "Latchflo saw only 3/4 Tyr agents");
      stand.answers.agents = () => ({ agents: "none" });
      assert.equal(await message(() => fleetOf(stand).waitForAgents(ADMIN_TOKEN)), "Latchflo saw only 0/4 Tyr agents");
      stand.answers.agents = () => "";
      assert.equal(await message(() => fleetOf(stand, { agentsTimeoutMs: 0 }).waitForAgents(ADMIN_TOKEN)), "Latchflo saw only 0/4 Tyr agents");
    });
  });

  describe("readTyrStats", () => {
    test("reads every replica's statistics, in replica order, with a token asked for each time", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.tyrPools = (index) => ({ replica: index + 1 });
      const fleet = fleetOf(stand);
      assert.deepEqual(await fleet.readTyrStats(), [{ replica: 1 }, { replica: 2 }, { replica: 3 }, { replica: 4 }]);
      assert.deepEqual(stand.routes().sort(), ["tyr-1 GET /stats", "tyr-2 GET /stats", "tyr-3 GET /stats", "tyr-4 GET /stats"]);
      await fleet.readTyrStats();
      assert.deepEqual(stand.asked.map((request) => request.identityToken).sort(), [1, 2, 3, 4, 5, 6, 7, 8].map((minted) => `Bearer operator-token-${minted}`));
    });

    test("a replica that refuses is an error that names its port", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.tyrStatsStatus[1] = 401;
      assert.equal(await message(() => fleetOf(stand).readTyrStats()), `Tyr ${stand.tyrPorts[1]} /stats returned HTTP 401`);
    });
  });

  describe("waitForUsableFleet", () => {
    test("returns the replicas' statistics, the class grants they add up to, and Latchflo's demand status", async (t) => {
      const stand = await standInFleet(t);
      const usable = await fleetOf(stand).waitForUsableFleet(ADMIN_TOKEN);
      assert.deepEqual(usable.aggregate, { ...totals, adaptive: totals.ceilings, adaptiveDemandPolicy: TENANT_FAIRNESS_POLICY.adaptive });
      assert.deepEqual(Object.keys(usable.aggregate), ["ceilings", "protected", "adaptive", "adaptiveDemandPolicy"]);
      assert.deepEqual(usable.stats, [0, 1, 2, 3].map((index) => stand.answers.tyrPools(index)));
      assert.deepEqual(usable.adaptiveStatus, demandStatus("lent"));
      assert.deepEqual(stand.routes((request) => request.to === "latchflo"), ["latchflo GET /v1/admission-class-demand?pool=sim-adaptive"]);
      assert.equal(stand.asked.at(-1)?.authorization, `Bearer ${ADMIN_TOKEN}`);
    });

    test("the adaptive pool is held to its ceilings only, so its floors may be lent or not", async (t) => {
      const stand = await standInFleet(t);
      const pools = stand.answers.tyrPools;
      stand.answers.tyrPools = (index) => ({ ...pools(index), "sim-adaptive": poolStats(replicaLimits("adaptive")) });
      assert.deepEqual((await fleetOf(stand).waitForUsableFleet(ADMIN_TOKEN)).aggregate.adaptive, totals.protected);
    });

    test("a demand status Latchflo cannot give is null, and does not stop the fleet from being usable", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.status = new Error("demand unavailable");
      assert.equal((await fleetOf(stand).waitForUsableFleet(ADMIN_TOKEN)).adaptiveStatus, null);
      stand.answers.status = undefined;
      assert.equal((await fleetOf(stand).waitForUsableFleet(ADMIN_TOKEN)).adaptiveStatus, null);
    });

    test("waits for a replica that is not ready yet", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.tyrReady[1] = 503;
      setTimeout(() => { stand.answers.tyrReady[1] = 200; }, 200);
      await fleetOf(stand, { fleetTimeoutMs: 5000 }).waitForUsableFleet(ADMIN_TOKEN);
      assert.equal(stand.routes((request) => request.to === "tyr-2" && request.path === "/readyz").length, 2);
    });

    test("a fleet that never becomes usable times out with what was last wrong", async (t) => {
      const stand = await standInFleet(t);
      const wrong = async (change: () => void) => { change(); return message(() => fleetOf(stand).waitForUsableFleet(ADMIN_TOKEN)); };
      const pools = stand.answers.tyrPools;
      const TIMED_OUT = "timed out waiting for usable tenant-fairness fleet: ";
      assert.equal(await wrong(() => { stand.answers.tyrReady[1] = 503; }), `${TIMED_OUT}readiness statuses 200,503,200,200`);
      stand.answers.tyrReady[1] = 200;
      assert.equal(await wrong(() => { stand.answers.tyrStatsStatus[3] = 401; }), `${TIMED_OUT}Tyr ${stand.tyrPorts[3]} /stats returned HTTP 401`);
      stand.answers.tyrStatsStatus[3] = 200;
      const replica = (index: number, change: object) => { stand.answers.tyrPools = (at) => (at === index ? { ...pools(at), ...change } : pools(at)); };
      assert.equal(await wrong(() => replica(2, { "sim-shared": { limits: { maxConcurrent: 0 }, tokenBudget: { budget: 16_000 } } })), `${TIMED_OUT}sim-shared has no usable concurrency on one replica`);
      assert.equal(await wrong(() => replica(0, { "sim-ceilings": { ...poolStats(replicaLimits("ceilings")), tokenBudget: { budget: 749 } } })), `${TIMED_OUT}sim-ceilings has no viable token grant on one replica`);
      assert.equal(await wrong(() => replica(1, { "sim-protected": undefined })), `${TIMED_OUT}sim-protected has no usable concurrency on one replica`);
      assert.equal(await wrong(() => replica(1, { "sim-protected": poolStats(replicaLimits("ceilings")) })), `${TIMED_OUT}sim-protected premium protectedConcurrent sums to 3; expected 4`);
      assert.equal(await wrong(() => replica(3, { "sim-adaptive": poolStats({ ...lentLimits(), noisy: { ...lentLimits().noisy, maxInFlightTokens: 7000 } }) })),
        `${TIMED_OUT}sim-adaptive noisy maxInFlightTokens sums to 55000; expected 64000`);
      stand.answers.tyrPools = pools;
      assert.equal(await message(() => fleetOf(stand, { fleetTimeoutMs: 0 }).waitForUsableFleet(ADMIN_TOKEN)), `${TIMED_OUT}no observation`);
    });
  });

  describe("bootstrapTenantStack", () => {
    test("resets the stack, creates the pools for enrollment, starts the replicas, lengthens the grants, rebalances and waits for the fleet", async (t) => {
      const stand = await standInFleet(t);
      const usable = await fleetOf(stand).bootstrapTenantStack(ADMIN_TOKEN);
      const rebalanced = stand.routes().lastIndexOf("latchflo POST /v1/pools/sim-adaptive/rebalance");
      assert.deepEqual(stand.routes().slice(0, rebalanced + 1), [
        "docker compose down --volumes --remove-orphans",
        "docker compose up -d --force-recreate latchflo",
        "latchflo GET /readyz",
        ...POOLS.flatMap((pool) => [`latchflo PUT /v1/pools/${pool}`, "latchflo POST /v1/pools"]),
        "docker compose up -d --force-recreate tyr-r1 tyr-r2 tyr-r3 tyr-r4",
        "tyr-1 GET /healthz", "tyr-2 GET /healthz", "tyr-3 GET /healthz", "tyr-4 GET /healthz",
        "latchflo GET /v1/agents",
        ...POOLS.map((pool) => `latchflo PUT /v1/pools/${pool}`),
        "latchflo POST /v1/pools/sim-shared/rebalance", "latchflo POST /v1/pools/sim-ceilings/rebalance", "latchflo POST /v1/pools/sim-protected/rebalance",
        "latchflo POST /v1/pools/sim-adaptive/rebalance",
      ]);
      // The fleet is then read side by side, so the order of those requests is not fixed.
      assert.deepEqual(stand.routes().slice(rebalanced + 1).sort(), [
        "latchflo GET /v1/admission-class-demand?pool=sim-adaptive",
        ...[1, 2, 3, 4].flatMap((replica) => [`tyr-${replica} GET /readyz`, `tyr-${replica} GET /stats`]),
      ].sort());
      const lifetimes = stand.asked.filter((request) => request.method === "PUT" || request.path === "/v1/pools").map((request) => dig(request.body, "grantTtlMs"));
      assert.deepEqual(lifetimes, [...Array.from({ length: 12 }, () => 3000), ...Array.from({ length: 6 }, () => 240_000)]);
      assert.deepEqual(usable.aggregate.protected, totals.protected);
    });

    test("a Latchflo that does not become ready stops the bootstrap after the stack was reset and Latchflo started", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.latchfloReady = 503;
      assert.match(await message(() => fleetOf(stand).bootstrapTenantStack(ADMIN_TOKEN)), /^timed out waiting for Latchflo readiness after \d+ms; last result: HTTP 503$/);
      assert.deepEqual(stand.routes((request) => request.to === "docker"), ["docker compose down --volumes --remove-orphans", "docker compose up -d --force-recreate latchflo"]);
    });

    test("a replica that does not become healthy is named by its port", async (t) => {
      const stand = await standInFleet(t);
      stand.answers.tyrHealth[2] = 503;
      const failed = await message(() => fleetOf(stand).bootstrapTenantStack(ADMIN_TOKEN));
      assert.match(failed, /^timed out waiting for Tyr \d+ health after \d+ms; last result: HTTP 503$/);
      assert.ok(failed.includes(`Tyr ${stand.tyrPorts[2]} health`));
      assert.equal(stand.routes().includes("latchflo GET /v1/agents"), false);
    });
  });
});
