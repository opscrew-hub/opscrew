import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { dockerFrames, fakePortainer } from "./__fixtures__/fake-portainer";
import { answerLost, PortainerApiError, portainerClient } from "./client";
import { sinceAfter } from "./docker";
import { PortainerCertificateError, PortainerNoAnswerError } from "./pinned";
import { valueFingerprint, valueFingerprints } from "./values";

describe("valueFingerprints", () => {
  it("is HMAC-SHA256(key, name NUL value) in hex, per entry", () => {
    const key = randomBytes(32);
    const value = fakeSecret("generic-password", "hmac");
    const expected = createHmac("sha256", key).update(`DB_PASSWORD\0${value}`).digest("hex");
    expect(valueFingerprints(key, { DB_PASSWORD: value })).toEqual({ DB_PASSWORD: expected });
    // The name is part of it: the same value under another name differs.
    expect(valueFingerprints(key, { OTHER: value }).OTHER).not.toBe(expected);
    // One value alone gives the same fingerprint, and needs the same key.
    expect(valueFingerprint(key, "DB_PASSWORD", value)).toBe(expected);
    expect(() => valueFingerprint(randomBytes(8), "DB_PASSWORD", value)).toThrow(/16 bytes/);
  });
});

const endpoint = { url: "https://nas.lan:9443", certFingerprint: `SHA256:${"AB".repeat(32)}` };

function setup(
  options: Parameters<typeof fakePortainer>[0] = {},
  role: "admin" | "limited" = "admin",
) {
  const fake = fakePortainer(options);
  const redactor = new Redactor();
  const token = role === "admin" ? fake.tokens.admin : fake.tokens.limited;
  const client = portainerClient(endpoint, token, { request: fake.request, redactor });
  return { fake, client, redactor, token };
}

describe("portainerClient", () => {
  it("validates the endpoint even with an injected request function", () => {
    const fake = fakePortainer();
    expect(() =>
      portainerClient({ url: "http://nas.lan:9000" }, fake.tokens.admin, { request: fake.request }),
    ).toThrow(/plain HTTP/);
    expect(() =>
      portainerClient({ url: "https://nas.lan:9443" }, fake.tokens.admin, {
        request: fake.request,
      }),
    ).toThrow(/certificate/);
    expect(() => portainerClient(endpoint, "", { request: fake.request })).toThrow(
      /PORTAINER_API_KEY/,
    );
  });

  it("sends X-API-Key on every authenticated call and registers the token", async () => {
    const { fake, client, redactor, token } = setup();
    await client.systemStatus();
    await client.systemVersion();
    await client.currentUser();
    await client.listEnvironments();
    expect(fake.calls[0]?.headers["X-API-Key"]).toBeUndefined();
    for (const call of fake.calls.slice(1)) expect(call.headers["X-API-Key"]).toBe(token);
    expect(redactor.redact(`token ${token}`)).toBe("token [REDACTED:PORTAINER_API_KEY]");
  });

  it("says of a Swarm's network whether it is encrypted (FR-11304)", async () => {
    const options: Record<string, unknown> = {
      edge: { "com.docker.network.driver.overlay.vxlanid_list": "4097" },
      internal: { encrypted: "" },
      status: null,
    };
    const client = portainerClient(endpoint, fakeSecret("generic-password", "token"), {
      request: async ({ path }) => {
        const name = path.slice(path.lastIndexOf("/") + 1);
        const body = { Name: name, Internal: false, Options: options[name] };
        return { status: 200, body: JSON.stringify(body) };
      },
    });
    expect(await client.networkInspect(3, "edge", undefined)).toEqual({
      name: "edge",
      internal: false,
    });
    expect(await client.networkInspect(3, "internal", undefined)).toEqual({
      name: "internal",
      internal: false,
      encrypted: true,
    });
    expect(await client.networkInspect(3, "status", undefined)).toEqual({
      name: "status",
      internal: false,
    });
  });

  it("parses version, user and environments", async () => {
    const { client } = setup();
    expect(await client.systemStatus()).toEqual({ version: "2.45.2" });
    const version = await client.systemVersion();
    expect(version).toEqual({
      version: "2.45.2",
      composeVersion: "2.39.1",
      dockerVersion: "29.0.0",
    });
    expect(JSON.stringify(version)).not.toContain("PORTAINER_INTERNAL");
    expect(await client.currentUser()).toEqual({ id: 1, username: "admin", role: "admin" });
    expect(await client.listEnvironments()).toEqual([
      { id: 3, name: "nas", type: 1, status: 1, swarm: false },
    ]);
    expect(await client.dockerInfo(3)).toEqual({
      architecture: "x86_64",
      serverVersion: "29.9.1",
      swarmActive: false,
      cpus: 4,
      memoryBytes: 8 * 1024 ** 3,
    });
  });

  it("keeps only env keys, never values, the webhook id or a Git password", async () => {
    const secretValue = fakeSecret("stripe-live-key", "env");
    const gitPassword = fakeSecret("github-pat", "repo");
    const webhook = randomUUID();
    const { client } = setup({
      stacks: [
        {
          Id: 7,
          Name: "opscrew-shop",
          Type: 2,
          EndpointId: 3,
          Env: [
            { name: "STRIPE_KEY", value: secretValue },
            { name: "A_FIRST", value: "x" },
          ],
          Status: 1,
          DeploymentStatus: [{ Status: 1, Time: 1 }],
          AutoUpdate: { Webhook: webhook, ForcePullImage: false },
          GitConfig: {
            URL: `https://user:${gitPassword}@github.com/acme/shop.git`,
            ReferenceName: "refs/heads/opscrew-deploy",
            ConfigFilePath: "compose.yaml",
            Authentication: { Username: "x-access-token", Password: gitPassword },
          },
          file: "services: {}\n",
          ownerId: 1,
          containers: "running",
          ports: [],
          deploys: 1,
        },
      ],
    });
    const [stack] = await client.listStacks(3);
    const single = await client.getStack(7);
    for (const value of [stack, single]) {
      const text = JSON.stringify(value);
      expect(text).not.toContain(secretValue);
      expect(text).not.toContain(gitPassword);
      expect(text).not.toContain(webhook);
    }
    expect(stack).toEqual({
      id: 7,
      name: "opscrew-shop",
      type: 2,
      environmentId: 3,
      status: 1,
      deploymentStatus: [{ status: 1, time: 1 }],
      envKeys: ["A_FIRST", "STRIPE_KEY"],
      autoUpdate: { webhook: true, forcePullImage: false, forceUpdate: false },
      gitConfig: {
        url: "https://github.com/acme/shop.git",
        referenceName: "refs/heads/opscrew-deploy",
        configFilePath: "compose.yaml",
        authenticated: true,
      },
    });
    expect(await client.getStack(999)).toBeUndefined();
  });

  it("with a value key, keeps keyed fingerprints of the values and the webhook, never them", async () => {
    const key = randomBytes(32);
    const secretValue = fakeSecret("stripe-live-key", "fingerprinted");
    const webhook = randomUUID();
    const fake = fakePortainer({
      stacks: [
        {
          Id: 7,
          Name: "opscrew-shop",
          Type: 2,
          EndpointId: 3,
          Env: [{ name: "STRIPE_KEY", value: secretValue }],
          Status: 1,
          DeploymentStatus: [],
          AutoUpdate: { Webhook: webhook, ForcePullImage: false },
          GitConfig: null,
          file: "services: {}\n",
          ownerId: 1,
          containers: "running",
          ports: [],
          deploys: 1,
        },
      ],
    });
    const client = portainerClient(endpoint, fake.tokens.admin, {
      request: fake.request,
      valueKey: key,
    });
    const stack = await client.getStack(7);
    expect(stack?.envFingerprints).toEqual(valueFingerprints(key, { STRIPE_KEY: secretValue }));
    expect(stack?.autoUpdate?.webhookFingerprint).toBe(valueFingerprints(key, { webhook }).webhook);
    const text = JSON.stringify(stack);
    expect(text).not.toContain(secretValue);
    expect(text).not.toContain(webhook);
    // Another key gives other fingerprints: they say nothing without the local key.
    expect(valueFingerprints(randomBytes(32), { STRIPE_KEY: secretValue }).STRIPE_KEY).not.toBe(
      stack?.envFingerprints?.STRIPE_KEY,
    );
    expect(() =>
      portainerClient(endpoint, fake.tokens.admin, {
        request: fake.request,
        valueKey: new Uint8Array(4),
      }),
    ).toThrow(/at least 16 bytes/);
  });

  it("names a Swarm container's stack, service and node by its labels (#631)", async () => {
    const labels = {
      "com.docker.stack.namespace": "opscrew-shop",
      "com.docker.swarm.service.name": "opscrew-shop_db",
      "com.docker.swarm.node.id": "n0de1d0f7hemanager0000001",
    };
    const { "com.docker.stack.namespace": _stack, ...alone } = labels;
    const client = portainerClient(endpoint, fakeSecret("generic-password", "token"), {
      request: async () => ({
        status: 200,
        body: JSON.stringify([
          { Id: "c1", Labels: labels, State: "running" },
          { Id: "c2", Labels: labels, State: "exited" },
          // `docker service create`: a Swarm service of no stack.
          { Id: "c3", Labels: alone, State: "running" },
        ]),
      }),
    });
    const swarm = {
      stack: "opscrew-shop",
      service: "opscrew-shop_db",
      node: "n0de1d0f7hemanager0000001",
    };
    expect(await client.listContainers(3)).toEqual([
      { id: "c1", swarm, running: true, publishedPorts: [] },
      { id: "c2", swarm, running: false, publishedPorts: [] },
      { id: "c3", running: true, publishedPorts: [] },
    ]);
  });

  it("reads how a Swarm stack's services do, and never answers a value of theirs (#631)", async () => {
    const password = fakeSecret("generic-password", "swarm-state");
    const other = fakeSecret("stripe-live-key", "swarm-state");
    const settings = {
      Image: "postgres:17",
      Env: [`URL=postgres://a:${password}@db`, `K=${other}`],
    };
    const paths: string[] = [];
    const redactor = new Redactor();
    const client = portainerClient(endpoint, fakeSecret("generic-password", "token"), {
      redactor,
      request: async ({ path }) => {
        paths.push(decodeURIComponent(path));
        const body = path.includes("/docker/services")
          ? [
              {
                ID: "s1",
                Spec: {
                  Name: "opscrew-shop_app",
                  TaskTemplate: { ContainerSpec: settings, Runtime: "container" },
                  Mode: { Replicated: { Replicas: 2 } },
                },
              },
            ]
          : [
              {
                ID: "t1",
                ServiceID: "s1",
                Spec: { ContainerSpec: settings },
                Status: { State: "failed", Err: `no such user ${password}` },
              },
            ];
        return { status: 200, body: JSON.stringify(body) };
      },
    });
    const state = await client.swarmStackState(3, "opscrew-shop", { "db/password": password });
    expect(paths).toEqual([
      '/api/endpoints/3/docker/services?filters={"label":["com.docker.stack.namespace=opscrew-shop"]}',
      '/api/endpoints/3/docker/tasks?filters={"label":["com.docker.stack.namespace=opscrew-shop"]}',
    ]);
    expect(state).toEqual([
      {
        name: "opscrew-shop_app",
        replicas: 2,
        holds: ["db/password"],
        tasks: [
          {
            id: "t1",
            state: "failed",
            error: "no such user [REDACTED:db/password]",
            current: true,
          },
        ],
      },
    ]);
    for (const value of [password, other]) expect(JSON.stringify(state)).not.toContain(value);
  });

  it("reduces containers to their project, service and published ports, volumes to name and project", async () => {
    const { client } = setup({
      containers: [
        { EndpointId: 3, project: "media", running: true, ports: [8096] },
        { EndpointId: 3, running: true, ports: [80, 443] },
        { EndpointId: 3, project: "old", running: false, ports: [8080] },
        { EndpointId: 3, project: "opscrew-shop", service: "worker", running: true, ports: [] },
        {
          EndpointId: 3,
          project: "opscrew-shop",
          service: "release",
          oneOff: true,
          running: false,
          ports: [],
        },
      ],
      volumes: [
        { EndpointId: 3, Name: "opscrew-shop_db-data", project: "opscrew-shop" },
        { EndpointId: 3, Name: "media_config", project: "media" },
      ],
    });
    const containers = await client.listContainers(3);
    expect(containers).toEqual([
      {
        id: "c0",
        project: "media",
        running: true,
        publishedPorts: [8096],
        publishedPortSpecs: [{ port: 8096, protocol: "tcp" }],
      },
      {
        id: "c1",
        running: true,
        publishedPorts: [80, 443],
        publishedPortSpecs: [
          { port: 80, protocol: "tcp" },
          { port: 443, protocol: "tcp" },
        ],
      },
      { id: "c2", project: "old", running: false, publishedPorts: [] },
      // The Compose service, except for a one-off container.
      { id: "c3", project: "opscrew-shop", service: "worker", running: true, publishedPorts: [] },
      { id: "c4", project: "opscrew-shop", running: false, publishedPorts: [] },
    ]);
    expect(JSON.stringify(containers)).not.toContain("basicauth");
    expect(await client.listVolumes(3)).toEqual([
      { name: "opscrew-shop_db-data", project: "opscrew-shop" },
      { name: "media_config", project: "media" },
    ]);
  });

  it("names the missing access on 401 and 403, and never the token", async () => {
    const fake = fakePortainer();
    const wrong = fakeSecret("hcloud-token", "wrong-portainer-token");
    const client = portainerClient(endpoint, wrong, { request: fake.request });
    const error = (await client
      .currentUser()
      .catch((caught: unknown) => caught)) as PortainerApiError;
    expect(error).toBeInstanceOf(PortainerApiError);
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/rejected the access token \(PORTAINER_API_KEY\)/);
    expect(`${error.message}${error.hint}`).not.toContain(wrong);

    const limited = setup({}, "limited").client;
    const refused = (await limited
      .listRegistries()
      .catch((caught: unknown) => caught)) as PortainerApiError;
    expect(refused.status).toBe(403);
    expect(refused.message).toMatch(/may not manage registries \(administrators only\)/);
  });

  it("names the conflicting stack on 409", async () => {
    const { client } = setup({
      git: {
        "https://github.com/acme/shop#refs/heads/opscrew-deploy": { commit: "c1", file: "x" },
      },
    });
    await client.createStringStack(3, { name: "opscrew-shop", compose: "services: {}", env: [] });
    const error = (await client
      .createStringStack(3, { name: "opscrew-shop", compose: "services: {}", env: [] })
      .catch((caught: unknown) => caught)) as PortainerApiError;
    expect(error.status).toBe(409);
    expect(error.message).toContain("opscrew-shop");
  });

  it("keeps the variables an update names as the stack has them, inside the client", async () => {
    const { fake, client, redactor } = setup();
    const kept = fakeSecret("generic-password", "kept");
    const { id } = await client.createStringStack(3, {
      name: "opscrew-gitea",
      compose: "services: {}",
      env: [
        { name: "KEY", value: kept },
        { name: "ADDRESS", value: "https://old.example.com/" },
      ],
    });
    const env = [{ name: "ADDRESS", value: "https://new.example.com/" }];
    await client.updateStringStack(id, 3, { compose: "services: {}", env, keepEnv: ["KEY"] });
    const now = fake.state.stacks.find((stack) => stack.Id === id)?.Env;
    expect(now).toEqual([...env, { name: "KEY", value: kept }]);
    expect(redactor.redact(`it is ${kept}`)).not.toContain(kept);
    await expect(
      client.updateStringStack(id, 3, { compose: "services: {}", env, keepEnv: ["GONE"] }),
    ).rejects.toThrow(/no value for GONE any more/);
    expect(fake.state.stacks.find((stack) => stack.Id === id)?.Env).toEqual(now);
  });

  it("redacts the token and registered secrets if Portainer echoes them", async () => {
    const repoToken = fakeSecret("github-pat", "echo");
    const fake = fakePortainer({
      override: (call) =>
        call.method === "PUT"
          ? {
              status: 500,
              body: {
                message: "Unable to clone",
                details: `https://x-access-token:${repoToken}@github.com/acme/shop ${call.headers["X-API-Key"]}`,
              },
            }
          : undefined,
    });
    const client = portainerClient(endpoint, fake.tokens.admin, { request: fake.request });
    client.registerSecret(repoToken, "repository-token");
    const error = (await client
      .updateStringStack(1, 3, { compose: "x", env: [] })
      .catch((caught: unknown) => caught)) as OpsCrewError;
    expect(error.message).not.toContain(repoToken);
    expect(error.message).not.toContain(fake.tokens.admin);
    expect(client.redact(repoToken)).toBe("[REDACTED:repository-token]");
  });

  it("masks the token in a failed request's error, and passes a changed certificate on as it is", async () => {
    const token = fakePortainer().tokens.admin;
    const thrown = new OpsCrewError("PROVIDER_ERROR", `The proxy refused ${token}.`, {
      hint: `Retry without ${token}.`,
    });
    const leaky = portainerClient(endpoint, token, {
      request: async () => {
        throw thrown;
      },
    });
    const error = (await leaky.currentUser().catch((caught: unknown) => caught)) as OpsCrewError;
    // A new error: the one the request threw is left as it was.
    expect(error).not.toBe(thrown);
    expect(thrown.hint).toContain(token);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toBe("The proxy refused [REDACTED:PORTAINER_API_KEY].");
    expect(error.hint).toBe("Retry without [REDACTED:PORTAINER_API_KEY].");

    const changed = new PortainerCertificateError(
      `SHA256:${"AB".repeat(32)}`,
      `SHA256:${"CD".repeat(32)}`,
    );
    const pinned = portainerClient(endpoint, token, {
      request: async () => {
        throw changed;
      },
    });
    await expect(pinned.currentUser()).rejects.toBe(changed);
  });

  it("refuses ids and volume names that are not valid, before sending anything", async () => {
    const { fake, client } = setup();
    await expect(client.getStack(Number.NaN)).rejects.toThrow(/positive whole numbers/);
    await expect(client.removeStack(-1, 3)).rejects.toThrow(/positive whole numbers/);
    await expect(client.removeVolume(3, "../../containers", undefined)).rejects.toThrow(
      /volume name/,
    );
    expect(fake.calls).toEqual([]);
  });

  it("reports an unexpected answer plainly", async () => {
    const fake = fakePortainer({
      override: (call) =>
        call.path === "/api/users/me" ? { status: 200, body: { Id: "one" } } : undefined,
    });
    const client = portainerClient(endpoint, fake.tokens.admin, { request: fake.request });
    await expect(client.currentUser()).rejects.toThrow(/unexpected answer.*Id/);
    const invalid = fakePortainer({
      override: () => ({ status: 200 }),
    });
    const other = portainerClient(endpoint, invalid.tokens.admin, { request: invalid.request });
    await expect(other.systemVersion()).rejects.toThrow(/invalid JSON/);
  });

  it("creates a volume as a Swarm stack's, and leaves one that exists as it is (#758)", async () => {
    const { client } = setup();
    const input = { name: "opscrew-shop_cache_data", stack: "opscrew-shop", node: "swarm-1" };
    await client.createStackVolume(3, input);
    expect(await client.listVolumes(3)).toContainEqual({
      name: "opscrew-shop_cache_data",
      project: "opscrew-shop",
    });
    await client.createStackVolume(3, { ...input, stack: "another" });
    expect(await client.listVolumes(3)).toHaveLength(1);
    await expect(client.createStackVolume(3, { ...input, name: "../x" })).rejects.toThrow(
      /volume name/,
    );
  });

  describe("on a Swarm whose nodes each run Portainer's agent (#758)", () => {
    const DATA = "datanode00000000000000001";
    const swarm = (nodes: { ID: string; name: string; down?: true }[], over = {}) => {
      const fake = fakePortainer({
        environments: [
          {
            Id: 3,
            Name: "swarm",
            Type: 2,
            Status: 1,
            swarm: true,
            // The agent Portainer happens to reach is another node's.
            swarmNodeId: "othernode0000000000000001",
            nodes,
            arch: "x86_64",
            dockerVersion: "29.9.1",
            users: [],
            ...over,
          },
        ],
        containers: [
          {
            EndpointId: 3,
            id: "a1b2c3",
            swarm: { stack: "opscrew-shop", service: "opscrew-shop_db" },
            running: true,
            ports: [],
            stats: { cpu_stats: {}, precpu_stats: {}, memory_stats: {} },
            inspect: { RestartCount: 0, State: { StartedAt: "2026-10-15T00:00:00Z" } },
            node: "data",
          },
        ],
        volumes: [
          { EndpointId: 3, Name: "opscrew-shop_cache_data", node: "other" },
          { EndpointId: 3, Name: "opscrew-shop_db_data", node: "data" },
        ],
      });
      return {
        fake,
        client: portainerClient(endpoint, fake.tokens.admin, { request: fake.request }),
      };
    };
    const NODES = [
      { ID: "othernode0000000000000001", name: "other" },
      { ID: DATA, name: "data" },
    ];

    it("sends every call about a container, a volume or a network to the node it names", async () => {
      const { client, fake } = swarm(NODES);
      const node = await client.swarmNodeName(3, DATA);
      expect(node).toBe("data");
      const [container] = await client.listContainers(3);
      expect(container?.nodeName).toBe("data");

      const from = fake.calls.length;
      const volume = { name: "opscrew-shop_cache_data", stack: "opscrew-shop", node };
      await client.createStackVolume(3, volume);
      await client.containerLogs(3, "a1b2c3", { tail: 5, node });
      await client.containerStats(3, "a1b2c3", node);
      await client.containerInspect(3, "a1b2c3", node);
      await client.containerExec(3, "a1b2c3", { command: ["true"], env: {}, node });
      await client.containerExecOutput(3, "a1b2c3", { command: ["true"], node });
      await client.networkInspect(3, "opscrew-shop_internal", node);
      const calls = fake.calls.slice(from);
      // An exec is three calls: it exists on the container's node alone.
      expect(calls).toHaveLength(11);
      expect(new Set(calls.map(({ headers }) => headers["X-PortainerAgent-Target"]))).toEqual(
        new Set(["data"]),
      );
      const cache = async () =>
        (await client.listVolumes(3))
          .filter(({ name }) => name === volume.name)
          .map(({ nodeName }) => nodeName);
      expect(await cache()).toEqual(["other", "data"]);
      expect(await client.removeVolume(3, volume.name, node)).toBe("removed");
      expect(await cache()).toEqual(["other"]);
      expect(await client.removeVolume(3, volume.name, node)).toBe("absent");
    });

    it("stops rather than guess when the node is gone, unreachable or has another's name", async () => {
      const plain = { code: "PHASE_PRECONDITION" };
      await expect(swarm(NODES.slice(0, 1)).client.swarmNodeName(3, DATA)).rejects.toMatchObject({
        ...plain,
        message: `Your app's data is on the Swarm node ${DATA}, but the Docker Swarm in Portainer has no such node now. OpsCrew never guesses which node has it.`,
      });
      // Its replacement may have its host name.
      const down = [
        { ID: DATA, name: "data", down: true as const },
        { ID: "twin", name: "data" },
      ];
      await expect(swarm(down).client.swarmNodeName(3, DATA)).rejects.toMatchObject({
        ...plain,
        message: expect.stringContaining(`the Swarm node data (${DATA}), but that node is down`),
      });

      // Portainer on Docker's socket reaches one node only, whatever a call names.
      const socket = swarm(NODES, { Type: 1 }).client;
      await expect(socket.swarmNodeName(3, DATA)).rejects.toMatchObject({
        ...plain,
        message: expect.stringContaining("your Portainer reaches another node only"),
      });
      expect(await socket.swarmNodeName(3, "othernode0000000000000001")).toBe("other");
      // So does an agent on its own, which says of no container which node it is on.
      const { client: alone, fake } = swarm(NODES);
      fake.state.containers = [];
      await expect(alone.swarmNodeName(3, DATA)).rejects.toMatchObject(plain);
    });

    it("counts another node of its name only when an agent answers there", async () => {
      const { client, fake } = swarm([...NODES, { ID: "twin", name: "data" }]);
      expect(await client.swarmNodeName(3, DATA)).toBe("data");
      // The agent as a global service, which has no stack.
      fake.state.containers.push(
        ...[DATA, "twin"].map((nodeId) => ({
          EndpointId: 3,
          running: true,
          ports: [],
          node: "data",
          nodeId,
        })),
      );
      await expect(client.swarmNodeName(3, DATA)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("2 nodes of your Docker Swarm have its host name, data"),
      });
    });

    it("says when the agent of the node doesn't answer, never that nothing is there", async () => {
      const { client, fake } = swarm(NODES);
      const node = await client.swarmNodeName(3, DATA);
      const environment = fake.state.environments[0];
      if (environment !== undefined) {
        environment.nodes = NODES.map((each) => ({ ...each, down: true as const }));
      }
      await expect(client.removeVolume(3, "opscrew-shop_db_data", node)).rejects.toMatchObject({
        status: 500,
        hint: expect.stringContaining("Portainer's agent on the node data doesn't answer"),
      });
    });
  });

  it("treats 404 on removals as already gone", async () => {
    const { client } = setup();
    expect(await client.removeStack(55, 3)).toBe("absent");
    expect(await client.removeRegistry(55)).toBe("absent");
    expect(await client.removeVolume(3, "missing", undefined)).toBe("absent");
  });

  it("sends a registry entry's login again, keeping its grants, never echoing the token", async () => {
    const { client, fake } = setup();
    const first = fakeSecret("github-token", "packages-first");
    const next = fakeSecret("github-token", "packages-next");
    const { id } = await client.createRegistry({
      name: "opscrew-shop",
      url: "ghcr.io",
      username: "acme",
      password: first,
    });
    await client.grantRegistry(3, id, 1);
    await client.updateRegistry(id, {
      name: "opscrew-shop",
      url: "ghcr.io",
      username: "acme",
      password: next,
    });
    const call = fake.calls.at(-1);
    expect(`${call?.method} ${call?.path}`).toBe(`PUT /api/registries/${id}`);
    expect(call?.body).toEqual({
      Name: "opscrew-shop",
      URL: "ghcr.io",
      Authentication: true,
      Username: "acme",
      Password: next,
    });
    const entry = fake.state.registries.find((registry) => registry.Id === id);
    expect(entry?.Password).toBe(next);
    expect(entry?.accesses).toEqual({ 3: [1] });

    const limited = setup({ registries: fake.state.registries }, "limited").client;
    const refused = (await limited
      .updateRegistry(id, {
        name: "opscrew-shop",
        url: "ghcr.io",
        username: "acme",
        password: next,
      })
      .catch((caught: unknown) => caught)) as PortainerApiError;
    expect(refused.status).toBe(403);
    expect(refused.message).toMatch(/replace the token of the registry entry opscrew-shop/);
    expect(`${refused.message}${refused.hint}`).not.toContain(next);
  });
});

describe("container reads", () => {
  const T1 = "2026-10-28T09:00:01.000000001Z";
  const T2 = "2026-10-28T09:00:02.000000002Z";
  const stack = (ownerId: number) => ({
    Id: 7,
    Name: "opscrew-shop",
    Type: 2 as const,
    EndpointId: 3,
    Env: [],
    Status: 1 as const,
    DeploymentStatus: [],
    AutoUpdate: null,
    GitConfig: null,
    file: "services: {}",
    ownerId,
    containers: "none" as const,
    ports: [],
    deploys: 1,
  });
  const app = {
    EndpointId: 3,
    project: "opscrew-shop",
    service: "app",
    running: true,
    ports: [],
    id: "a1b2c3",
  };

  it("reads a container's log lines with the fixed query, since in nanoseconds", async () => {
    const { client, fake } = setup({
      stacks: [stack(1)],
      containers: [
        {
          ...app,
          logs: dockerFrames([1, `${T1} up\n${T2} GET /`], [2, `${T2} oops\n`], [1, " 200\n"]),
        },
      ],
    });
    const since = sinceAfter(T1);
    expect(await client.containerLogs(3, "a1b2c3", { tail: 50, since, node: undefined })).toEqual([
      { stream: "stdout", time: T1, line: "up" },
      { stream: "stderr", time: T2, line: "oops" },
      { stream: "stdout", time: T2, line: "GET / 200" },
    ]);
    await client.containerLogs(3, "a1b2c3", { tail: 200, since: 1_761_642_000, node: undefined });
    await client.containerLogs(3, "a1b2c3", { tail: 200, node: undefined });
    const logs = "/api/endpoints/3/docker/containers/a1b2c3/logs";
    expect(fake.calls.map((call) => [call.path, call.query.toString()])).toEqual([
      [logs, `stdout=1&stderr=1&timestamps=1&tail=50&since=${since}`],
      [logs, "stdout=1&stderr=1&timestamps=1&tail=200&since=1761642000"],
      [logs, "stdout=1&stderr=1&timestamps=1&tail=200"],
    ]);
    // Nothing but whole seconds or <seconds>.<nanoseconds> reaches the query.
    for (const bad of ["1&follow=1", "-5", "1.1234567890", "", -1, 1.5]) {
      await expect(
        client.containerLogs(3, "a1b2c3", { tail: 10, since: bad, node: undefined }),
        String(bad),
      ).rejects.toThrow(/since/);
    }
    await expect(client.containerLogs(3, "a1b2c3", { tail: 0, node: undefined })).rejects.toThrow(
      /tail/,
    );
    await expect(
      client.containerLogs(3, "../../info", { tail: 10, node: undefined }),
    ).rejects.toThrow(/container/);
    expect(fake.calls).toHaveLength(3);
  });

  it("passes a TTY container's raw stream as stdout", async () => {
    const { client } = setup({
      containers: [{ ...app, project: "other", logs: Buffer.from(`${T1} one\r\n${T2} two\r\n`) }],
    });
    expect(await client.containerLogs(3, "a1b2c3", { tail: 10, node: undefined })).toEqual([
      { stream: "stdout", time: T1, line: "one" },
      { stream: "stdout", time: T2, line: "two" },
    ]);
  });

  it("redacts Docker's error frame", async () => {
    const secret = fakeSecret("stripe-live-key", "frame");
    const { client } = setup({
      containers: [{ ...app, logs: dockerFrames([3, `log driver failed near ${secret}`]) }],
    });
    client.registerSecret(secret, "STRIPE_KEY");
    const error = (await client
      .containerLogs(3, "a1b2c3", { tail: 10, node: undefined })
      .catch((caught: unknown) => caught)) as Error;
    expect(error.message).toMatch(/Docker could not read the container's logs: log driver failed/);
    expect(error.message).toContain("[REDACTED:STRIPE_KEY]");
    expect(error.message).not.toContain(secret);
  });

  it("reads one stats sample without one-shot, and nothing else", async () => {
    const { client, fake } = setup({
      containers: [
        {
          ...app,
          stats: {
            read: "2026-10-28T09:00:02Z",
            cpu_stats: {
              cpu_usage: { total_usage: 3_000_000_000 },
              system_cpu_usage: 200_000_000_000,
              online_cpus: 2,
            },
            precpu_stats: {
              cpu_usage: { total_usage: 2_000_000_000 },
              system_cpu_usage: 190_000_000_000,
              online_cpus: 2,
            },
            memory_stats: {
              usage: 500_000_000,
              limit: 8 * 1024 ** 3,
              stats: { inactive_file: 200_000_000 },
            },
            networks: { eth0: { rx_bytes: 1 } },
          },
        },
      ],
    });
    const figures = await client.containerStats(3, "a1b2c3", undefined);
    // (1e9 / 10e9) × 2 × 100
    expect(figures.cpuPercent).toBeCloseTo(20, 10);
    expect(figures).toEqual({ cpuPercent: figures.cpuPercent, memoryUsedBytes: 300_000_000 });
    expect(fake.calls.map((call) => [call.path, call.query.toString()])).toEqual([
      ["/api/endpoints/3/docker/containers/a1b2c3/stats", "stream=false"],
    ]);
  });

  it("keeps only the restart count, start time, state and memory limit: never Config.Env", async () => {
    const secret = fakeSecret("stripe-live-key", "inspect");
    const inspect = (memory: number) => ({
      Id: "a1b2c3",
      RestartCount: 2,
      State: { Status: "running", StartedAt: "2026-10-28T08:00:00.123456789Z", Pid: 42 },
      HostConfig: { Memory: memory, Binds: ["/srv:/srv"] },
      Config: { Env: [`STRIPE_KEY=${secret}`], Image: "ghcr.io/acme/shop" },
    });
    const { client } = setup({
      containers: [
        { ...app, inspect: inspect(536_870_912) },
        { ...app, id: "unlimited", inspect: inspect(0) },
      ],
    });
    const details = await client.containerInspect(3, "a1b2c3", undefined);
    expect(details).toEqual({
      restartCount: 2,
      startedAt: "2026-10-28T08:00:00.123456789Z",
      memoryLimitBytes: 536_870_912,
      state: "running",
    });
    expect(JSON.stringify(details)).not.toContain(secret);
    expect(await client.containerInspect(3, "unlimited", undefined)).toEqual({
      restartCount: 2,
      startedAt: "2026-10-28T08:00:00.123456789Z",
      state: "running",
    });
  });

  it("keeps the command and entrypoint a container started with", async () => {
    const { client } = setup({
      containers: [
        {
          ...app,
          inspect: {
            RestartCount: 0,
            State: { StartedAt: "2026-10-28T08:00:00Z" },
            Config: { Cmd: ["sh", "-c", "exec server"], Entrypoint: ["/entry"], Env: ["A=1"] },
          },
        },
      ],
    });
    expect(await client.containerInspect(3, "a1b2c3", undefined)).toEqual({
      restartCount: 0,
      startedAt: "2026-10-28T08:00:00Z",
      command: ["sh", "-c", "exec server"],
      entrypoint: ["/entry"],
    });
  });

  it("says on 403 that a standard user's token sees only that user's stacks", async () => {
    const { client } = setup({ stacks: [stack(1)], containers: [app] }, "limited");
    for (const read of [
      () => client.containerLogs(3, "a1b2c3", { tail: 10, node: undefined }),
      () => client.containerStats(3, "a1b2c3", undefined),
      () => client.containerInspect(3, "a1b2c3", undefined),
    ]) {
      const error = (await read().catch((caught: unknown) => caught)) as PortainerApiError;
      expect(error).toBeInstanceOf(PortainerApiError);
      expect(error.status).toBe(403);
      expect(error.message).toMatch(/may not read this container/);
      expect(error.message).toMatch(
        /a standard user's token sees only the containers of that user's own stacks/,
      );
      expect(error.hint).toMatch(/administrator's access token/);
    }
    // The stack's owner reads them.
    const owner = setup(
      { stacks: [stack(2)], containers: [{ ...app, logs: new Uint8Array() }] },
      "limited",
    );
    expect(await owner.client.containerLogs(3, "a1b2c3", { tail: 10, node: undefined })).toEqual(
      [],
    );
  });

  it("runs a command through Docker's exec with the values only in its environment", async () => {
    const old = fakeSecret("generic-password", "exec-old");
    const next = fakeSecret("generic-password", "exec-new");
    const { client, fake, redactor } = setup({
      containers: [
        {
          ...app,
          // The output may quote a value: the client drops it.
          exec: (_command, env) => ({ exitCode: 3, output: `changed to ${env.OPSCREW_NEW}\n` }),
        },
      ],
    });
    const command = ["sh", "-c", 'test -n "$OPSCREW_NEW"'];
    expect(
      await client.containerExec(3, "a1b2c3", {
        command,
        env: { OPSCREW_OLD: old, OPSCREW_NEW: next },
        node: undefined,
      }),
    ).toBe(3);
    expect(fake.execs).toMatchObject([
      {
        container: "a1b2c3",
        command,
        env: { OPSCREW_OLD: old, OPSCREW_NEW: next },
        exitCode: 3,
      },
    ]);
    const [create, start, read] = fake.calls;
    expect(create).toMatchObject({
      method: "POST",
      path: "/api/endpoints/3/docker/containers/a1b2c3/exec",
      body: { AttachStdin: false, Tty: false, Cmd: command },
    });
    expect(start).toMatchObject({
      method: "POST",
      path: `/api/endpoints/3/docker/exec/${fake.execs[0]?.id}/start`,
      body: { Detach: false, Tty: false },
    });
    expect(read).toMatchObject({
      method: "GET",
      path: `/api/endpoints/3/docker/exec/${fake.execs[0]?.id}/json`,
    });
    // No value is ever in a path or the command, and both are registered with the redactor.
    for (const call of fake.calls) {
      expect(
        `${call.path} ${JSON.stringify((call.body as { Cmd?: unknown })?.Cmd ?? "")}`,
      ).not.toMatch(new RegExp(`${old}|${next}`));
    }
    expect(redactor.redact(`${old} ${next}`)).not.toMatch(new RegExp(`${old}|${next}`));
  });

  it("waits up to two minutes for an exec, and pauses between reads of how it ended", async () => {
    let reads = 0;
    const fake = fakePortainer({
      containers: [{ ...app, exec: () => ({ exitCode: 0 }) }],
      // The first read still shows it running, as Docker may right after its stream ended.
      override: (call) =>
        call.path.endsWith("/json") && call.path.includes("/exec/") && reads++ === 0
          ? { status: 200, body: { Running: true, ExitCode: null } }
          : undefined,
    });
    const timeouts: Record<string, number> = {};
    const sleeps: number[] = [];
    const client = portainerClient(endpoint, fake.tokens.admin, {
      request: (init) => {
        timeouts[`${init.method} ${init.path.split("/").at(-1)}`] = init.timeoutMs;
        return fake.request(init);
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(
      await client.containerExec(3, "a1b2c3", { command: ["true"], env: {}, node: undefined }),
    ).toBe(0);
    expect(timeouts["POST start"]).toBe(120_000);
    expect(timeouts["POST exec"]).toBe(30_000);
    expect(sleeps).toEqual([200]);
  });

  it("gives a stack's start and stop ten minutes: Portainer answers once Compose is done", async () => {
    const fake = fakePortainer({ stacks: [stack(1)] });
    const timeouts: Record<string, number> = {};
    const client = portainerClient(endpoint, fake.tokens.admin, {
      request: (init) => {
        timeouts[init.path.split("?")[0]?.split("/").at(-1) ?? ""] = init.timeoutMs;
        return fake.request(init);
      },
    });
    // What Portainer answers doesn't matter here.
    await Promise.allSettled([client.stopStack(1, 3), client.startStack(1, 3)]);
    expect(timeouts).toEqual({ stop: 600_000, start: 600_000 });
  });

  it("tells an answer that a proxy ended, or that never came, from Portainer's own refusal", async () => {
    const token = fakeSecret("generic-password", "lost");
    const caught = async (request: () => Promise<{ status: number; body: string }>) => {
      const client = portainerClient(endpoint, token, { request });
      return client.stopStack(1, 3).catch((error: unknown) => error);
    };
    for (const status of [502, 503, 504, 524]) {
      expect(answerLost(await caught(async () => ({ status, body: "<html>" })))).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 409, 500]) {
      expect(answerLost(await caught(async () => ({ status, body: "{}" })))).toBe(false);
    }
    // Still told apart once a secret in it is hidden.
    const silent = await caught(async () => {
      throw new PortainerNoAnswerError(`No answer to ${token}.`, "Check it.");
    });
    expect((silent as Error).message).not.toContain(token);
    expect(answerLost(silent)).toBe(true);
    const unreachable = await caught(async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "Could not reach Portainer.");
    });
    expect(answerLost(unreachable)).toBe(false);
  });

  it("refuses an exec with plain words: a stopped container, a standard user's token", async () => {
    const stopped = setup({ containers: [{ ...app, running: false }] });
    await expect(
      stopped.client.containerExec(3, "a1b2c3", { command: ["true"], env: {}, node: undefined }),
    ).rejects.toMatchObject({ status: 409 });
    const limited = setup({ stacks: [stack(1)], containers: [app] }, "limited");
    const error = (await limited.client
      .containerExec(3, "a1b2c3", { command: ["true"], env: {}, node: undefined })
      .catch((caught: unknown) => caught)) as PortainerApiError;
    expect(error.status).toBe(403);
    expect(error.message).toMatch(/may not run a command in this container/);
    expect(error.hint).toMatch(/administrator's access token/);
    expect(limited.fake.execs).toEqual([]);
  });
});

describe("portainerClient: a secret at the cut of an error text", () => {
  it("is masked before the message is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(387)} ${secret} end`;
    const client = portainerClient(endpoint, fakeSecret("generic-password", "portainer"), {
      request: async () => ({ status: 500, body: JSON.stringify({ message: text }) }),
      redactor: new Redactor(),
    });
    const error = await client.currentUser().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });

  it("is masked before Docker's error frame is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(387)} ${secret} end`;
    const { client } = setup({
      containers: [
        {
          EndpointId: 3,
          id: "a1b2c3",
          project: "opscrew-shop",
          service: "app",
          running: true,
          ports: [],
          logs: dockerFrames([3, text]),
        },
      ],
    });
    const error = await client
      .containerLogs(3, "a1b2c3", { tail: 10, node: undefined })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});

describe("Swarm service log reads (#619)", () => {
  const T1 = "2026-10-28T09:00:01.000000001Z";
  const T2 = "2026-10-28T09:00:02.000000002Z";
  const swarmEnv = {
    Id: 3,
    Name: "swarm-prod",
    Type: 2,
    Status: 1 as const,
    swarm: true,
    swarmId: "jpofkc0i9uo9wtx1zesuk649w",
    swarmNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
    swarmManager: true,
    arch: "x86_64",
    dockerVersion: "29.0.0",
    users: [2],
  };
  const swarmStack = (ownerId: number) => ({
    Id: 7,
    Name: "opscrew-shop",
    Type: 1 as const,
    EndpointId: 3,
    Env: [],
    Status: 1 as const,
    DeploymentStatus: [],
    AutoUpdate: null,
    GitConfig: null,
    file: "services: {}",
    ownerId,
    containers: "none" as const,
    ports: [],
    deploys: 1,
    swarmId: swarmEnv.swarmId,
  });

  it("lists the environment's own stacks, a Swarm's too", async () => {
    const { swarmId: _none, ...stack } = swarmStack(1);
    const compose = { ...stack, Id: 8, Name: "blog", Type: 2 as const };
    const elsewhere = { ...swarmStack(1), Id: 9, Name: "far", EndpointId: 4 };
    const { client, fake, token } = setup({
      environments: [swarmEnv, { ...swarmEnv, Id: 4, Name: "other" }],
      stacks: [swarmStack(1), compose, elsewhere],
    });
    expect((await client.listStacks(3)).map(({ name }) => name)).toEqual(["opscrew-shop", "blog"]);
    expect((await client.listStacks(4)).map(({ name }) => name)).toEqual(["far"]);
    // Portainer answers a filter on the environment without its Swarm stacks.
    const filters = encodeURIComponent(JSON.stringify({ EndpointID: 3 }));
    const { body } = await fake.request({
      method: "GET",
      path: `/api/stacks?filters=${filters}`,
      headers: { "X-API-Key": token },
      timeoutMs: 1_000,
    });
    expect((JSON.parse(body) as { Name: string }[]).map(({ Name }) => Name)).toEqual(["blog"]);
  });

  it("reads a Swarm service's log lines with the fixed query, since in nanoseconds", async () => {
    const { client, fake } = setup({
      environments: [swarmEnv],
      stacks: [swarmStack(1)],
      swarmServices: [
        {
          EndpointId: 3,
          id: "svc-app-1",
          name: "opscrew-shop_app",
          stack: "opscrew-shop",
          ports: [],
          logs: dockerFrames(
            [1, `${T1} task-1 up\n${T2} task-2 GET /`],
            [2, `${T2} slow\n`],
            [1, " 200\n"],
          ),
        },
      ],
    });
    const since = sinceAfter(T1);
    expect(await client.serviceLogs(3, "svc-app-1", { tail: 50, since })).toEqual({
      lines: [
        { stream: "stdout", time: T1, line: "task-1 up" },
        { stream: "stderr", time: T2, line: "slow" },
        { stream: "stdout", time: T2, line: "task-2 GET / 200" },
      ],
    });
    await client.serviceLogs(3, "svc-app-1", { tail: 200, since: 1_761_642_000 });
    await client.serviceLogs(3, "svc-app-1", { tail: 200 });
    const logs = "/api/endpoints/3/docker/services/svc-app-1/logs";
    expect(fake.calls.map((call) => [call.path, call.query.toString()])).toEqual([
      [logs, `stdout=1&stderr=1&timestamps=1&tail=50&since=${since}`],
      [logs, "stdout=1&stderr=1&timestamps=1&tail=200&since=1761642000"],
      [logs, "stdout=1&stderr=1&timestamps=1&tail=200"],
    ]);
    for (const bad of ["1&follow=1", "-5", "1.1234567890", "", -1, 1.5]) {
      await expect(
        client.serviceLogs(3, "svc-app-1", { tail: 10, since: bad }),
        String(bad),
      ).rejects.toThrow(/since/);
    }
    await expect(client.serviceLogs(3, "svc-app-1", { tail: 0 })).rejects.toThrow(/tail/);
    await expect(client.serviceLogs(3, "../../info", { tail: 10 })).rejects.toThrow(/service id/);
    expect(fake.calls).toHaveLength(3);
  });

  it("redacts Docker's error frame and says on 403 that a standard token sees only its own stacks", async () => {
    const secret = fakeSecret("stripe-live-key", "swarm-frame");
    const { client } = setup({
      environments: [swarmEnv],
      swarmServices: [
        {
          EndpointId: 3,
          id: "svc-rel-1",
          name: "opscrew-shop_release",
          stack: "opscrew-shop",
          ports: [],
          logs: dockerFrames([3, `log driver failed near ${secret}`]),
        },
      ],
    });
    client.registerSecret(secret, "STRIPE_KEY");
    const error = (await client
      .serviceLogs(3, "svc-rel-1", { tail: 10 })
      .catch((caught: unknown) => caught)) as Error;
    expect(error.message).toMatch(/Docker could not read the Swarm service's logs: log driver/);
    expect(error.message).toContain("[REDACTED:STRIPE_KEY]");
    expect(error.message).not.toContain(secret);

    // An incomplete log stream frame returns the lines already parsed plus a redacted warning.
    const partial = setup({
      environments: [swarmEnv],
      swarmServices: [
        {
          EndpointId: 3,
          id: "svc-part-1",
          name: "opscrew-shop_worker",
          stack: "opscrew-shop",
          ports: [],
          logs: dockerFrames(
            [1, `${T1} node-a ok\n`],
            [
              3,
              `warning: incomplete log stream. some logs could not be retrieved for the following reasons: node ${secret} is not available`,
            ],
          ),
        },
      ],
    });
    partial.client.registerSecret(secret, "STRIPE_KEY");
    const got = await partial.client.serviceLogs(3, "svc-part-1", { tail: 10 });
    expect(got).toEqual({
      lines: [{ stream: "stdout", time: T1, line: "node-a ok" }],
      warning: "Some lines are missing: node [REDACTED:STRIPE_KEY] is not available.",
    });
    expect(JSON.stringify(got)).not.toContain(secret);

    const limited = setup(
      {
        environments: [swarmEnv],
        stacks: [swarmStack(1)],
        swarmServices: [
          {
            EndpointId: 3,
            id: "svc-app-1",
            name: "opscrew-shop_app",
            stack: "opscrew-shop",
            ports: [],
          },
        ],
      },
      "limited",
    );
    const denied = (await limited.client
      .serviceLogs(3, "svc-app-1", { tail: 10 })
      .catch((caught: unknown) => caught)) as PortainerApiError;
    expect(denied.status).toBe(403);
    expect(denied.message).toMatch(/may not read this Swarm service/);
    expect(denied.message).toMatch(
      /a standard user's token sees only the services of that user's own stacks/,
    );
    expect(denied.hint).toMatch(/administrator's access token/);
  });
});
