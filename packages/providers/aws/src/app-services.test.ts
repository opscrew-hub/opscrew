import type { FetchLike, ManagedCloudDeployedDatabase } from "@opscrew/contracts";
import type { AwsTarget } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createAwsConnector } from "./connector";
import { AWS_MANAGED_PROVIDER, applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

const PASSWORD = "Synthetic0Password0For0Tests0Only";

function design(
  services: string[],
  preset: "lean" | "balanced" | "production-ha" = "balanced",
  workers?: { name: string }[],
) {
  return designAwsTarget({
    facts: {
      appKind: "fullstack",
      ...(workers === undefined ? {} : { workers: workers as never }),
      languages: ["typescript"],
      services: services.map((kind) => ({ kind, evidence: [kind] })) as never,
      cronJobs: [],
    },
    requirements: {
      region: "eu-central",
      expectedMonthlyUsers: "1k-10k",
      uptime: "standard",
      dataCriticality: "important",
      budgetMonthly: { amount: 100, currency: "USD" },
    },
    preset,
  });
}

function render(
  target: AwsTarget,
  appName = "shop",
  deployedDatabase?: ManagedCloudDeployedDatabase,
) {
  const files = renderAwsHcl({
    appName,
    environment: "prod",
    infraDir: "infra",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    sshAllowedCidrs: ["0.0.0.0/0"],
    ...(deployedDatabase === undefined ? {} : { deployedDatabase }),
  });
  return (name: string) => files.find(({ path }) => path === `infra/${name}`)?.content;
}

describe("the database and cache OpsCrew makes on AWS (#540)", () => {
  it("makes the database with the disk asked for, at its price, and leaves the disk alone since", () => {
    const { target } = design(["postgres"]);
    const priced = (gb: number) =>
      applyAwsOverrides(target, [`database.storageGb=${gb}`]).target.components.database;
    expect(priced(20)?.monthlyCostUsd).toBe(target.components.database?.monthlyCostUsd);
    expect(priced(120)?.monthlyCostUsd).toBeGreaterThan((priced(20)?.monthlyCostUsd ?? 0) + 11);
    const larger = applyAwsOverrides(target, ["database.storageGb=64"]).target;
    const file = render(larger)("database.tf") ?? "";
    expect(file).toMatch(/allocated_storage\s+= 64\n/);
    expect(file).toMatch(/ignore_changes = \[[^\]]*\ballocated_storage/);
    expect(file).toMatch(/ignore_changes = \[[^\]]*\bmax_allocated_storage/);
    expect(render(target)("database.tf")).toMatch(/allocated_storage\s+= 20\n/);
    for (const gb of ["19", "20.5", "70000", "big"]) {
      expect(() => applyAwsOverrides(target, [`database.storageGb=${gb}`])).toThrow(
        /storageGb is .*whole number from 20 to 65536/,
      );
    }
  });

  it.each([
    ["postgres", 5432],
    ["mysql", 3306],
  ] as const)("makes RDS for %s, and no password is in its files", (engine, port) => {
    const { target } = design([engine]);
    expect(AWS_MANAGED_PROVIDER.appServices?.({ target })).toEqual({ database: { engine } });
    const file = render(target);
    const database = file("database.tf") ?? "";
    expect(database).toMatch(/username\s+= "opscrew"/);
    expect(database).toMatch(/db_name\s+= "app"/);
    expect(database).toContain(`from_port       = ${port}`);
    // The first password is AWS's own, and turning that off is OpsCrew's doing, not a drift.
    expect(database).toMatch(/ignore_changes = \[[^\]]*manage_master_user_password/);
    const all = ["database.tf", "outputs.tf", "variables.tf", "compute.tf"].map(file).join("\n");
    const named = all.match(/^\s*\w*(?:password|secret_string|auth_token)\w*\s*=.*$/gm) ?? [];
    expect(named.map((line) => line.trim())).toEqual(["manage_master_user_password = true"]);
    const outputs = file("outputs.tf") ?? "";
    for (const name of ["host", "port", "name", "user", "instance"]) {
      expect(outputs).toContain(`output "database_${name}"`);
    }
    // In the plan, so the approved hash covers it.
    expect(outputs).toMatch(/output "opscrew_after_apply"[\s\S]*sets a password of its own/);
  });

  it("makes one Valkey node with TLS that only the app reaches, and it drops no queued job", () => {
    const { target } = design(["redis", "queue"]);
    expect(AWS_MANAGED_PROVIDER.appServices?.({ target })).toEqual({ cache: { tls: true } });
    const file = render(target);
    const cache = file("cache.tf") ?? "";
    expect(cache).toContain("transit_encryption_enabled = true");
    expect(cache).toContain("num_cache_clusters         = 1");
    expect(cache).toContain('value = "noeviction"');
    expect(cache).toContain("security_groups = [aws_security_group.app.id]");
    expect(file("outputs.tf")).toContain('output "cache_host"');
    expect(file("database.tf")).toBeUndefined();
    expect(render(design(["redis"]).target)("cache.tf")).toContain('value = "volatile-lru"');
  });

  it("makes a cache only for an app that uses Redis or a queue, not for any worker", () => {
    const worker = [{ name: "mailer" }];
    expect(design([], "balanced", worker).target.components.cache).toBeUndefined();
    expect(design(["queue"], "balanced", worker).target.components.cache).toBeDefined();
    // A worker's jobs may be in that Redis.
    expect(design(["redis"], "balanced", worker).target.components.cache?.config).toMatchObject({
      maxmemoryPolicy: "noeviction",
    });
  });

  it("leaves the cache's minor version to AWS, which raises it", () => {
    const cache = render(design(["redis"]).target)("cache.tf") ?? "";
    expect(cache).toMatch(
      /"aws_elasticache_replication_group"[\s\S]*ignore_changes = \[engine_version\]/,
    );
  });

  it.each([
    ["postgres", "rds.force_ssl", "17", "postgres17"],
    ["mysql", "require_secure_transport", "8.4", "mysql8.4"],
  ] as const)("asks %s for TLS as the plan says", (engine, name, version, family) => {
    const { target } = design([engine]);
    const file = (requireTls: boolean) =>
      render(applyAwsOverrides(target, [`database.requireTls=${requireTls}`]).target)(
        "database.tf",
      ) ?? "";
    for (const [requireTls, value] of [
      [true, "1"],
      [false, "0"],
    ] as const) {
      const database = file(requireTls);
      expect(database).toMatch(new RegExp(`family\\s+= "${family}"`));
      expect(database).toMatch(new RegExp(`name\\s+= "${name}"\\s+value\\s+= "${value}"`));
      expect(database).toMatch(new RegExp(`engine_version\\s+= "${version}"`));
      expect(database).toMatch(/parameter_group_name\s+= aws_db_parameter_group\.app\.name/);
      // AWS raises the version itself; that must never undo it.
      expect(database).toMatch(/ignore_changes = \[[^\]]*engine_version/);
    }
    // A database from before keeps AWS's own group: another one takes a restart.
    expect(render(target)("database.tf")).not.toContain("parameter_group");
    expect(() => applyAwsOverrides(target, ["database.requireTls=maybe"])).toThrow(/true or false/);
  });

  it.each([
    ["postgres", "17", undefined, "17", "postgres17"],
    ["postgres", "17", { engine: "postgres", version: "16.4" }, "16", "postgres16"],
    ["mysql", "8.4", undefined, "8.4", "mysql8.4"],
    ["mysql", "8.4", { engine: "mysql", version: "8.0.39" }, "8.0", "mysql8.0"],
    // The plan moves the app to the other engine: a new database.
    ["mysql", "8.4", { engine: "postgres", version: "16.4" }, "8.4", "mysql8.4"],
  ] as const)(
    "makes a new %s database with %s, and one that is there keeps its version (%o)",
    (engine, _new, deployed, version, family) => {
      const { target } = design([engine]);
      for (const sets of [[], ["database.requireTls=true"], ["database.requireTls=false"]]) {
        const file =
          render(applyAwsOverrides(target, sets).target, "shop", deployed)("database.tf") ?? "";
        expect(file).toMatch(new RegExp(`engine_version\\s+= "${version}"`));
        // No later plan upgrades it, whatever the file says.
        expect(file).toMatch(/ignore_changes = \[[^\]]*\bengine_version/);
        const its = /family\s+= "([^"]+)"/.exec(file)?.[1];
        expect(its).toBe(sets.length === 0 ? undefined : family);
      }
    },
  );

  it("keeps the cache's id within AWS's 40 characters, one per app", () => {
    const { target } = design(["redis"]);
    const id = (app: string) =>
      /replication_group_id\s+= "([^"]+)"/.exec(render(target, app)("cache.tf") ?? "")?.[1] ?? "";
    expect(id("shop")).toBe("opscrew-shop-prod");
    const long = "a-shop-with-a-rather-long-name-of-forty";
    expect(id(`${long}1`)).toMatch(/^[a-z][a-z0-9-]{0,39}$/);
    expect(id(`${long}1`)).not.toBe(id(`${long}2`));
  });

  it("leaves an app without them as it was", () => {
    const file = render(design([]).target);
    expect(file("cache.tf")).toBeUndefined();
    expect(file("database.tf")).toBeUndefined();
    expect(file("outputs.tf")).not.toMatch(/database_|cache_|opscrew_after_apply/);
  });

  it("designs nothing it doesn't make, and says what the user gives instead", () => {
    const { target, warnings } = design(["clickhouse", "s3"]);
    expect(target.components).not.toHaveProperty("database");
    expect(target.components).not.toHaveProperty("storage");
    expect(warnings.join("\n")).toMatch(/uses clickhouse[\s\S]*creates no bucket/);
  });

  it.each([
    ["database", "aurora-postgres-serverless-v2"],
    ["database", "documentdb"],
    ["cache", "elasticache-valkey-serverless"],
  ])("refuses a %s sold as %s before anything is planned", (component, service) => {
    const { target } = design(["postgres", "redis"]);
    expect(() => applyAwsOverrides(target, [`${component}.service=${service}`])).toThrow(
      /doesn't set up on AWS/,
    );
    const part = target.components[component];
    if (part === undefined) throw new Error("no such component");
    const components = { ...target.components, [component]: { ...part, service } };
    expect(() => render({ ...target, components })).toThrow(/doesn't set up on AWS/);
  });

  it("moves a lean app from one server to ECS on EC2 on an instance its tasks fit", () => {
    const { target } = design(["postgres"], "lean");
    expect(target.compute).toBe("ec2-compose");
    const moved = applyAwsOverrides(target, ["compute.service=ecs-ec2"]).target;
    expect(moved.components.compute?.config.instanceType ?? "t4g.medium").toBe("t4g.medium");
    const picked = ["compute.instanceType=t4g.large", "compute.service=ecs-ec2"];
    expect(applyAwsOverrides(target, picked).target.components.compute?.config).toMatchObject({
      instanceType: "t4g.large",
    });
  });

  it("refuses a size it has no price for", () => {
    const { target } = design(["postgres", "redis"]);
    for (const set of ["database.instanceClass=db.r8g.large", "cache.nodeType=cache.r7g.large"]) {
      expect(() => applyAwsOverrides(target, [set])).toThrow(/has no price for/);
    }
    const small = applyAwsOverrides(target, ["database.instanceClass=db.t4g.small"]);
    expect(small.deltaMonthlyUsd).toBeGreaterThan(0);
  });
});

const redactor = (literals: string[] = []) => ({
  addLiteral: (value: string) => void literals.push(value),
  redact: (text: string) => text,
  redactDeep: <T>(value: T) => value,
});

const env = { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "synthetic" };

const answer = (text: string) =>
  ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  }) as never;

describe("the RDS user's password (#540)", () => {
  /** An RDS whose answers follow the change OpsCrew asks for. */
  function rds(managed: boolean) {
    const bodies: string[] = [];
    const literals: string[] = [];
    const state = { managed, changing: 0 };
    const fetch: FetchLike = async (_url, init) => {
      const body = String(init?.body ?? "");
      bodies.push(body);
      if (body.includes("Action=ModifyDBInstance")) {
        Object.assign(state, { managed: false, changing: 2 });
        return answer("<R></R>");
      }
      const { changing } = state;
      if (changing > 0) state.changing -= 1;
      const status = changing === 1 ? "modifying" : "available";
      const secret = state.managed
        ? "<MasterUserSecret><SecretArn>a</SecretArn></MasterUserSecret>"
        : "";
      const pending = changing > 0 ? "<MasterUserPassword>****</MasterUserPassword>" : "";
      return answer(
        `<R><DBInstance><DBInstanceStatus>${status}</DBInstanceStatus>${secret}<PendingModifiedValues>${pending}</PendingModifiedValues></DBInstance></R>`,
      );
    };
    const connector = createAwsConnector({
      fetch,
      env,
      redactor: redactor(literals),
      sleep: async () => undefined,
    });
    const set = () =>
      connector.setDatabasePassword?.({
        region: "eu-central-1",
        instance: "opscrew-shop-prod",
        user: "opscrew",
        password: PASSWORD,
      });
    const change = () =>
      new URLSearchParams(bodies.find((body) => body.includes("ModifyDBInstance")));
    return { bodies, literals, set, change };
  }

  it("replaces the one AWS keeps, and waits until RDS has it", async () => {
    const { bodies, literals, set, change } = rds(true);
    await set();
    expect(change().get("ManageMasterUserPassword")).toBe("false");
    expect(change().get("MasterUserPassword")).toBe(PASSWORD);
    expect(change().get("ApplyImmediately")).toBe("true");
    expect(literals).toContain(PASSWORD);
    // One look before the change, then until neither the change nor its status is pending.
    expect(bodies.filter((body) => body.includes("DescribeDBInstances"))).toHaveLength(4);
  });

  it("sets its own again without a word about who keeps it", async () => {
    const { set, change } = rds(false);
    await set();
    expect(change().has("ManageMasterUserPassword")).toBe(false);
  });
});

describe("which values SSM holds (#540)", () => {
  it("reads the names of every page, and asks for no value", async () => {
    const asked: Record<string, unknown>[] = [];
    const named = (names: string[]) =>
      names.map((name) => ({ Name: `/opscrew/shop/prod/${name}`, Value: "encrypted" }));
    const fetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      asked.push(body);
      return answer(
        JSON.stringify(
          body.NextToken === undefined
            ? { Parameters: named(["A"]), NextToken: "more" }
            : { Parameters: named(["B", "OTHER"]) },
        ),
      );
    };
    const connector = createAwsConnector({ fetch, env, redactor: redactor() });
    const input = { region: "eu-central-1", appName: "shop", environment: "prod" };
    expect(await connector.storedSecrets?.({ ...input, names: ["A", "B", "C"] })).toEqual([
      "A",
      "B",
    ]);
    expect(asked.map((body) => body.WithDecryption)).toEqual([false, false]);
  });
});

describe("the variables of the running app on AWS (#540)", () => {
  const app = { region: "eu-central-1", appName: "shop", environment: "prod" };
  const set = { settings: {}, former: {} };

  /** AWS as `answers` has it: by the API's operation, or by the path of a GET. */
  function running(answers: (operation: string, body: Record<string, unknown>) => unknown) {
    const literals: string[] = [];
    const asked: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const target = new Headers(init?.headers as Record<string, string>).get("x-amz-target");
      const operation = target?.split(".").at(-1) ?? new URL(url).pathname;
      asked.push(operation);
      const found = answers(operation, JSON.parse(String(init?.body ?? "") || "{}"));
      return typeof found === "string"
        ? new Response(JSON.stringify({ __type: found }), {
            // Lambda's API says it by the status alone.
            status: found === "ResourceNotFoundException" ? 404 : 400,
          })
        : answer(JSON.stringify(found));
    };
    const connector = createAwsConnector({ fetch, env, redactor: redactor(literals) });
    return { connector, literals, asked };
  }

  it("come from the task definitions of the web service and the workers on ECS", async () => {
    // A revision made by hand in the console, over the one 0.2.17's deploy registered.
    const web = {
      environment: [
        { name: "DATABASE_URL", value: PASSWORD },
        { name: "MAIL_KEY", value: "not-asked-for" },
        { name: "QUEUE", value: "web" },
        { name: "EMPTY", value: "" },
      ],
      secrets: [
        {
          name: "APP_SECRET",
          valueFrom: "arn:aws:ssm:eu-central-1:1:parameter/opscrew/shop/prod/APP_SECRET",
        },
        { name: "MINE", valueFrom: "arn:aws:ssm:eu-central-1:1:parameter/mine" },
      ],
    };
    const worker = { environment: [{ name: "QUEUE", value: "worker" }] };
    const { connector, literals } = running((operation, body) =>
      operation === "DescribeServices"
        ? {
            services: (body.services as string[]).map((serviceName) => ({
              serviceName,
              status: "ACTIVE",
              taskDefinition: `arn:${serviceName}:7`,
            })),
          }
        : {
            taskDefinition: {
              containerDefinitions: [String(body.taskDefinition).includes("mailer") ? worker : web],
            },
          },
    );
    const where = { ...app, computeKind: "ecs-fargate", workers: ["mailer"] };
    expect(await connector.runningVariables?.({ ...where, ...set })).toEqual(
      ["DATABASE_URL", "MAIL_KEY", "QUEUE", "MINE"].map((name) => ({ name, state: "only-there" })),
    );
    // The web process and the worker disagree on QUEUE, so neither is the app's value.
    const names = ["QUEUE", "MINE", "EMPTY", "DATABASE_URL"];
    expect(await connector.earlierSecrets?.({ ...where, names })).toEqual([
      { name: "DATABASE_URL", value: PASSWORD },
    ]);
    expect(literals).toContain(PASSWORD);
  });

  it.each(["ssm", "secretsmanager"])("are compared here with the store in %s", async (store) => {
    const values = { SAME: "kept-in-the-store", CHANGED: "newer-in-the-store" };
    const { connector, literals, asked } = running((operation) => {
      if (operation === "DescribeServices") return { services: [{ taskDefinition: "arn:shop:7" }] };
      if (operation === "GetSecretValue") return { SecretString: JSON.stringify(values) };
      if (operation === "GetParametersByPath") {
        const path = "/opscrew/shop/prod/";
        return {
          Parameters: Object.entries(values).map(([name, Value]) => ({
            Name: `${path}${name}`,
            Value,
          })),
        };
      }
      const environment = {
        ...{ SAME: "kept-in-the-store", CHANGED: "older-on-the-service", MINE: "x" },
        ...{ APP_ENV: "staging", LOG_CHANNEL: "stderr", OCTANE_SERVER: "swoole" },
      };
      const list = Object.entries(environment).map(([name, value]) => ({ name, value }));
      return { taskDefinition: { containerDefinitions: [{ environment: list }] } };
    });
    const found = await connector.runningVariables?.({
      ...app,
      computeKind: "ecs-fargate",
      settings: { APP_ENV: "production", LOG_CHANNEL: "stderr" },
      former: { OCTANE_SERVER: ["frankenphp", "swoole"] },
      ...(store === "ssm" ? {} : { bundle: "opscrew/shop/prod/app-env" }),
    });
    expect(found).toEqual([
      { name: "SAME", state: "stored" },
      { name: "CHANGED", state: "differs" },
      { name: "MINE", state: "only-there" },
      { name: "APP_ENV", state: "differs" },
      { name: "OCTANE_SERVER", state: "former" },
    ]);
    expect(literals).toEqual(expect.arrayContaining(["newer-in-the-store"]));
    expect(asked.at(-1)).toBe(store === "ssm" ? "GetParametersByPath" : "GetSecretValue");
  });

  it("are read whole from SSM for an app whose values leave it", async () => {
    const { connector, literals } = running(() => ({
      Parameters: [{ Name: "/opscrew/shop/prod/A", Value: "of-the-parameter" }],
    }));
    expect(await connector.storedValues?.(app)).toEqual([{ name: "A", value: "of-the-parameter" }]);
    expect(literals).toContain("of-the-parameter");
    expect(await running(() => ({ Parameters: [] })).connector.storedValues?.(app)).toEqual([]);
    // What AWS doesn't show is never "none".
    const refused = running(() => "AccessDeniedException").connector;
    await expect(refused.storedValues?.(app)).rejects.toThrow(/HTTP 400/);
  });

  it("can't be named when a task definition reads them from a file", async () => {
    const { connector } = running((operation) =>
      operation === "DescribeServices"
        ? { services: [{ taskDefinition: "arn:shop:7" }] }
        : {
            taskDefinition: {
              containerDefinitions: [
                { environmentFiles: [{ value: "arn:aws:s3:::mine/app.env", type: "s3" }] },
              ],
            },
          },
    );
    await expect(
      connector.runningVariables?.({ ...app, ...set, computeKind: "ecs-fargate" }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/file in S3.*can't read the names/s),
      hint: expect.stringMatching(/app\.env/),
    });
  });

  it("come from the running deployment on Lightsail, whose stored ones are the deploy's", async () => {
    const { connector } = running((operation) =>
      operation === "GetParametersByPath"
        ? { Parameters: [{ Name: "/opscrew/shop/prod/B", Value: "2" }] }
        : {
            containerServices: [
              { currentDeployment: { containers: { app: { environment: { A: "1", B: "2" } } } } },
            ],
          },
    );
    const where = { ...app, computeKind: "lightsail-containers" };
    expect(await connector.runningVariables?.({ ...where, ...set })).toEqual([
      { name: "A", state: "only-there" },
      { name: "B", state: "stored" },
    ]);
    expect(await connector.earlierSecrets?.({ ...where, names: ["A"] })).toEqual([
      { name: "A", value: "1" },
    ]);
  });

  it("come from the function's settings on Lambda, without where it reads its secrets", async () => {
    const { connector, asked } = running(() => ({
      Environment: { Variables: { OPSCREW_SSM_PARAMETER_PATH: "/opscrew/shop/prod", A: "1" } },
    }));
    const where = { ...app, ...set, computeKind: "lambda-web" };
    expect(await connector.runningVariables?.(where)).toEqual([{ name: "A", state: "only-there" }]);
    expect(asked[0]).toBe("/2015-03-31/functions/opscrew-shop-prod/configuration");
  });

  it.each([
    ["ecs-ec2", "ClusterNotFoundException", "ecs:DescribeServices"],
    ["lightsail-containers", "NotFoundException", "lightsail:GetContainerServices"],
    ["lambda-web", "ResourceNotFoundException", "lambda:GetFunctionConfiguration"],
  ])(
    "aren't read as none on %s: not found and refused are said",
    async (computeKind, missing, permission) => {
      const where = { ...app, ...set, computeKind };
      expect(await running(() => missing).connector.runningVariables?.(where)).toBeUndefined();
      await expect(
        running(() => "AccessDeniedException").connector.runningVariables?.(where),
      ).rejects.toMatchObject({
        message: expect.stringMatching(/HTTP 400/),
        hint: expect.stringMatching(new RegExp(`${permission}.*IAM user or role`)),
      });
      // Expired credentials aren't a missing permission.
      await expect(
        running(() => "ExpiredTokenException").connector.runningVariables?.(where),
      ).rejects.not.toMatchObject({ hint: expect.stringContaining(permission) });
    },
  );

  it("aren't read as none when only the app's service is gone from its cluster", async () => {
    const where = { ...app, ...set, computeKind: "ecs-fargate", workers: ["mailer"] };
    const gone = [{ serviceName: "opscrew-shop-prod", status: "INACTIVE" }];
    const worker = { serviceName: "opscrew-shop-prod-mailer", status: "ACTIVE" };
    for (const services of [[], gone, [...gone, worker]]) {
      const { connector } = running(() => ({ services }));
      expect(await connector.runningVariables?.(where)).toBeUndefined();
    }
  });
});
