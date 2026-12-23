import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAwsConnector, signAwsV4Request } from "./connector";

function makeFakeRedactor(): ProviderRedactor & { literals: string[] } {
  const literals: string[] = [];
  return {
    literals,
    addLiteral(value: string) {
      literals.push(value);
    },
    redact(text: string) {
      let out = text;
      for (const lit of literals) out = out.replaceAll(lit, "[REDACTED]");
      return out;
    },
    redactDeep<T>(value: T): T {
      return value;
    },
  };
}

describe("034 AWS SigV4 connector (T3407)", () => {
  it("computes deterministic AWS4-HMAC-SHA256 Authorization headers with RFC 3986 encoding", () => {
    const headers = signAwsV4Request({
      method: "POST",
      url: "https://sts.us-east-1.amazonaws.com/?Filter=a!b'c(d)e*f",
      service: "sts",
      region: "us-east-1",
      body: "Action=GetCallerIdentity&Version=2011-06-15",
      credentials: { accessKeyId: "test-key", secretAccessKey: "test-secret" },
      now: new Date("2026-11-27T12:00:00.000Z"),
    });
    expect(headers["x-amz-date"]).toBe("20261127T120000Z");
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-key\/20261127\/us-east-1\/sts\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/,
    );
  });

  it("verifies credentials, reads ECS status & redacted CloudWatch logs, lists sorted snapshots, writes secrets out-of-band, and runs honest isolated restore drills", async () => {
    const calls: Array<{ url: string; target?: string; body: string }> = [];
    let drillDeleted = false;
    const fetch: FetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = String(init?.body ?? "");
      calls.push({ url: String(url), target: headers["x-amz-target"], body });

      if (body.includes("Action=GetCallerIdentity")) {
        return new Response(
          "<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:role/deploy</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>",
          { status: 200 },
        );
      }
      if (body.includes("Action=DescribeDBSnapshots")) {
        return new Response(
          `<DescribeDBSnapshotsResponse><DescribeDBSnapshotsResult><DBSnapshots>
            <DBSnapshot><DBSnapshotIdentifier>snap-old</DBSnapshotIdentifier><Engine>postgres</Engine><SnapshotCreateTime>2026-11-25T10:00:00Z</SnapshotCreateTime><Status>available</Status></DBSnapshot>
            <DBSnapshot><DBSnapshotIdentifier>snap-new</DBSnapshotIdentifier><Engine>postgres</Engine><SnapshotCreateTime>2026-11-27T10:00:00Z</SnapshotCreateTime><Status>available</Status></DBSnapshot>
          </DBSnapshots></DescribeDBSnapshotsResult></DescribeDBSnapshotsResponse>`,
          { status: 200 },
        );
      }
      if (body.includes("Action=DeleteDBInstance")) {
        drillDeleted = true;
        return new Response("<DeleteDBInstanceResponse/>", { status: 200 });
      }
      if (body.includes("Action=DescribeDBInstances")) {
        if (drillDeleted) {
          return new Response("<Error><Code>DBInstanceNotFound</Code></Error>", { status: 404 });
        }
        return new Response(
          "<DescribeDBInstancesResponse><DBInstance><DBInstanceStatus>available</DBInstanceStatus></DBInstance></DescribeDBInstancesResponse>",
          { status: 200 },
        );
      }
      if (headers["x-amz-target"]?.includes("DescribeServices")) {
        return new Response(
          JSON.stringify({ services: [{ status: "ACTIVE", desiredCount: 2, runningCount: 2 }] }),
          { status: 200 },
        );
      }
      if (headers["x-amz-target"]?.includes("FilterLogEvents")) {
        return new Response(
          JSON.stringify({
            events: [
              {
                timestamp: 1795780800000,
                logStreamName: "app/web/1",
                message: "Connected with secret-token-value-12345",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (headers["x-amz-target"] !== undefined) {
        return new Response("{}", { status: 200 });
      }
      return new Response("<ok/>", { status: 200 });
    };

    const redactor = makeFakeRedactor();
    const connector = createAwsConnector({
      fetch,
      env: {
        AWS_ACCESS_KEY_ID: "test-access-key",
        AWS_SECRET_ACCESS_KEY: "test-secret-key",
        AWS_ENDPOINT_URL: "http://localhost:4566",
      },
      redactor,
      now: () => new Date("2026-11-27T12:00:00.000Z"),
      sleep: async () => undefined,
      maxPollAttempts: 3,
    });

    // Destructured verifyCredentials must still work (no `this` binding issue).
    const { verifyCredentials } = connector;
    const id = await verifyCredentials();
    expect(id).toEqual({
      ok: true,
      accountId: "123456789012",
      principalArn: "arn:aws:iam::123456789012:role/deploy",
    });
    expect(calls[0]?.url).toBe("http://localhost:4566/");

    const snaps = await connector.listSnapshots({
      region: "us-east-1",
      identifierPrefix: "opscrew-shop-prod",
    });
    expect(snaps.map((s) => s.id)).toEqual(["snap-new", "snap-old"]);

    const status = await connector.readStatus({
      appName: "shop",
      environment: "prod",
      region: "us-east-1",
      computeKind: "ecs-fargate",
    });
    expect(status.healthy).toBe(true);
    expect(status.compute.runningCount).toBe(2);

    await connector.writeSecrets({
      region: "us-east-1",
      secrets: [
        {
          store: "secrets-manager",
          name: "opscrew/shop/prod/app-env",
          value: "secret-token-value-12345",
        },
        { store: "ssm-parameter", name: "/opscrew/shop/prod/app-env", value: "another-secret-val" },
      ],
    });
    expect(redactor.literals).toContain("secret-token-value-12345");

    const logs = await connector.readLogs({
      logGroup: "/opscrew/shop/prod/app",
      region: "us-east-1",
    });
    expect(logs[0]?.message).toBe("Connected with [REDACTED]");

    const drill = await connector.runRestoreDrill({
      region: "us-east-1",
      snapshotId: "snap-new",
      service: "db",
      drillInstanceId: "opscrew-drill-1",
      dbSubnetGroupName: "opscrew-shop-prod-db",
      vpcSecurityGroupIds: ["sg-private-db"],
    });
    expect(drill.verified).toBe(true);
    expect(drill.cleanedUp).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.body.includes("Action=RestoreDBInstanceFromDBSnapshot") &&
          c.body.includes("PubliclyAccessible=false") &&
          c.body.includes("DBSubnetGroupName=opscrew-shop-prod-db"),
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.body.includes("Action=DeleteDBInstance") && c.body.includes("SkipFinalSnapshot=true"),
      ),
    ).toBe(true);
  });

  it("reports verified=false and cleanedUp=false honestly when drill instance stays stuck in creating and delete fails (Blocker #6)", async () => {
    const fetch: FetchLike = async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("Action=RestoreDBInstanceFromDBSnapshot")) {
        return new Response("<RestoreDBInstanceFromDBSnapshotResponse/>", { status: 200 });
      }
      if (body.includes("Action=DescribeDBInstances")) {
        return new Response(
          "<DescribeDBInstancesResponse><DBInstance><DBInstanceStatus>creating</DBInstanceStatus></DBInstance></DescribeDBInstancesResponse>",
          { status: 200 },
        );
      }
      if (body.includes("Action=DeleteDBInstance")) {
        return new Response("<Error><Code>InvalidDBInstanceState</Code></Error>", { status: 400 });
      }
      return new Response("<ok/>", { status: 200 });
    };

    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-11-27T12:00:00.000Z"),
      sleep: async () => undefined,
      maxPollAttempts: 2,
    });

    const drill = await connector.runRestoreDrill({
      region: "us-east-1",
      snapshotId: "snap-1",
      service: "db",
      drillInstanceId: "opscrew-drill-stuck",
    });
    expect(drill.verified).toBe(false);
    expect(drill.cleanedUp).toBe(false);
    expect(drill.detail).toContain("NOT confirmed deleted");
  });

  it("reads a Secrets Manager secret's current value, and registers it with the redactor (#87)", async () => {
    const targets: string[] = [];
    const value = JSON.stringify({ APP_SECRET: "current-app-secret-value" });
    const fetch: FetchLike = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      targets.push(`${headers["x-amz-target"]} ${String(init?.body)}`);
      return new Response(JSON.stringify({ SecretString: value }), { status: 200 });
    };
    const redactor = makeFakeRedactor();
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor,
      now: () => new Date("2026-11-27T12:00:00.000Z"),
    });
    const read = connector.readSecret;
    expect(read).toBeDefined();
    expect(await read?.({ region: "us-east-1", name: "opscrew/shop/prod/app-env" })).toBe(value);
    expect(targets).toEqual([
      'secretsmanager.GetSecretValue {"SecretId":"opscrew/shop/prod/app-env"}',
    ]);
    expect(redactor.literals).toContain(value);
  });

  it("answers undefined for a Secrets Manager secret with no value yet, and fails plainly otherwise (#87)", async () => {
    let type = "ResourceNotFoundException";
    const fetch: FetchLike = async () =>
      new Response(JSON.stringify({ __type: type, message: "synthetic" }), { status: 400 });
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-11-27T12:00:00.000Z"),
    });
    const input = { region: "us-east-1", name: "opscrew/shop/prod/app-env" };
    expect(await connector.readSecret?.(input)).toBeUndefined();
    // Any other error (here, a missing permission) still fails.
    type = "AccessDeniedException";
    await expect(connector.readSecret?.(input)).rejects.toThrow(/returned HTTP 400/);
  });

  it("finds the newest tagged image of an ECR repository across pages, by its digest (#87)", async () => {
    const calls: { url: string; target: string | undefined; body: string }[] = [];
    const pages = [
      {
        imageDetails: [
          {
            registryId: "123456789012",
            repositoryName: "opscrew-shop-prod",
            imageDigest: `sha256:${"1".repeat(64)}`,
            imagePushedAt: 1764835200.5,
          },
        ],
        nextToken: "page-2",
      },
      {
        imageDetails: [
          {
            registryId: "123456789012",
            repositoryName: "opscrew-shop-prod",
            imageDigest: `sha256:${"2".repeat(64)}`,
            imagePushedAt: 1764838800,
          },
          {
            registryId: "123456789012",
            repositoryName: "opscrew-shop-prod",
            imageDigest: `sha256:${"3".repeat(64)}`,
            imagePushedAt: 1764831600,
          },
        ],
      },
    ];
    const fetch: FetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), target: headers["x-amz-target"], body: String(init?.body) });
      return new Response(JSON.stringify(pages[calls.length - 1]), { status: 200 });
    };
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-11-27T12:00:00.000Z"),
    });

    expect(
      await connector.latestImage?.({ region: "eu-central-1", repository: "opscrew-shop-prod" }),
    ).toBe(
      `123456789012.dkr.ecr.eu-central-1.amazonaws.com/opscrew-shop-prod@sha256:${"2".repeat(64)}`,
    );
    expect(calls.map((c) => c.target)).toEqual([
      "AmazonEC2ContainerRegistry_V20150921.DescribeImages",
      "AmazonEC2ContainerRegistry_V20150921.DescribeImages",
    ]);
    expect(calls[0]?.url).toBe("https://api.ecr.eu-central-1.amazonaws.com/");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      repositoryName: "opscrew-shop-prod",
      filter: { tagStatus: "TAGGED" },
      maxResults: 1000,
    });
    expect(JSON.parse(calls[1]?.body ?? "{}")).toMatchObject({ nextToken: "page-2" });
  });

  it("answers undefined for an empty or missing ECR repository, and fails plainly otherwise (#87)", async () => {
    let answer: { status: number; body: unknown } = { status: 200, body: { imageDetails: [] } };
    const fetch: FetchLike = async () =>
      new Response(JSON.stringify(answer.body), { status: answer.status });
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-11-27T12:00:00.000Z"),
    });
    const input = { region: "us-east-1", repository: "opscrew-shop-prod" };
    expect(await connector.latestImage?.(input)).toBeUndefined();
    answer = { status: 400, body: { __type: "RepositoryNotFoundException", message: "synthetic" } };
    expect(await connector.latestImage?.(input)).toBeUndefined();
    answer = { status: 400, body: { __type: "AccessDeniedException", message: "synthetic" } };
    await expect(connector.latestImage?.(input)).rejects.toThrow(/returned HTTP 400/);
  });
});

describe("034 AWS GitHub OIDC provider read (issue #87)", () => {
  /** A connector whose IAM answers `answer`, recording each request. */
  function iam(answer: { status: number; body: string }) {
    const calls: Array<{ url: string; body: string; authorization: string }> = [];
    const fetch: FetchLike = async (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(url),
        body: String(init?.body ?? ""),
        authorization: headers.authorization ?? "",
      });
      return new Response(answer.body, { status: answer.status });
    };
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s", AWS_REGION: "eu-central-1" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-12-05T12:00:00.000Z"),
    });
    return { connector, calls };
  }

  const list = (...arns: string[]) =>
    `<ListOpenIDConnectProvidersResponse><ListOpenIDConnectProvidersResult><OpenIDConnectProviderList>${arns
      .map((arn) => `<member><Arn>${arn}</Arn></member>`)
      .join(
        "",
      )}</OpenIDConnectProviderList></ListOpenIDConnectProvidersResult></ListOpenIDConnectProvidersResponse>`;

  it("finds GitHub's provider in the account, asking IAM's global endpoint signed for us-east-1", async () => {
    const { connector, calls } = iam({
      status: 200,
      body: list(
        "arn:aws:iam::123456789012:oidc-provider/accounts.google.com",
        "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com",
      ),
    });
    await expect(connector.githubOidcProviderExists?.()).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://iam.amazonaws.com/");
    expect(calls[0]?.body).toBe("Action=ListOpenIDConnectProviders&Version=2010-05-08");
    expect(calls[0]?.authorization).toContain("/us-east-1/iam/aws4_request");
  });

  it("answers false when the account has no GitHub provider", async () => {
    for (const body of [
      list(),
      list("arn:aws:iam::123456789012:oidc-provider/accounts.google.com"),
    ]) {
      const { connector } = iam({ status: 200, body });
      await expect(connector.githubOidcProviderExists?.()).resolves.toBe(false);
    }
  });

  it("never takes a refused read for a missing provider: it names the permission", async () => {
    const { connector } = iam({
      status: 403,
      body: "<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>",
    });
    await expect(connector.githubOidcProviderExists?.()).rejects.toThrow(
      /iam:ListOpenIDConnectProviders/,
    );
  });
});

describe("034 AWS GitHub OIDC provider read, ARN whitespace (issue #87)", () => {
  it("finds the provider when IAM pads the ARN with whitespace", async () => {
    const fetch: FetchLike = async () =>
      new Response(
        "<ListOpenIDConnectProvidersResponse><ListOpenIDConnectProvidersResult><OpenIDConnectProviderList><member><Arn>\n  arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com\n</Arn></member></OpenIDConnectProviderList></ListOpenIDConnectProvidersResult></ListOpenIDConnectProvidersResponse>",
        { status: 200 },
      );
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" },
      redactor: makeFakeRedactor(),
    });
    await expect(connector.githubOidcProviderExists?.()).resolves.toBe(true);
  });
});

describe("034 AWS GitHub OIDC provider read, other failures (issue #87)", () => {
  it("names the permission only when AWS refused the read", async () => {
    const connector = createAwsConnector({
      fetch: async () =>
        new Response("<Error><Code>ServiceUnavailable</Code></Error>", { status: 503 }),
      env: { AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" },
      redactor: makeFakeRedactor(),
    });
    const failure = connector.githubOidcProviderExists?.();
    await expect(failure).rejects.toThrow(/Check your connection to AWS/);
    await expect(failure).rejects.not.toThrow(/iam:ListOpenIDConnectProviders/);
  });
});

describe("AWS log lines (issue #531)", () => {
  it("asks for the newest first, and goes on past an empty page", async () => {
    const payloads: Record<string, unknown>[] = [];
    const pages = [
      { events: [], nextToken: "page-2" },
      { events: [{ timestamp: 1795780800000, logStreamName: "app/app/1", message: "newest" }] },
    ];
    const fetch: FetchLike = async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(pages[payloads.length - 1]), { status: 200 });
    };
    const connector = createAwsConnector({
      fetch,
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-11-27T12:00:00.000Z"),
    });
    const since = new Date("2026-11-27T11:00:00.000Z");
    const lines = await connector.readLogs({
      logGroup: "/opscrew/shop/prod/app",
      region: "us-east-1",
      since,
      limit: 5,
    });
    expect(lines.map((line) => line.message)).toEqual(["newest"]);
    expect(payloads).toEqual([
      expect.objectContaining({ startFromHead: false, startTime: since.getTime(), limit: 5 }),
      expect.objectContaining({ nextToken: "page-2" }),
    ]);
  });
});

describe("AWS autoscaling at its most copies (issue #531)", () => {
  const seconds = (at: string) => Date.parse(at) / 1000;
  const scaling = async (input: {
    running?: number;
    targets?: unknown[];
    activities?: unknown[];
  }) => {
    const answers: Record<string, unknown> = {
      DescribeScalableTargets: {
        ScalableTargets: input.targets ?? [{ CreationTime: seconds("2026-11-01T00:00:00.000Z") }],
      },
      DescribeServices: {
        services: [{ status: "ACTIVE", desiredCount: 4, runningCount: input.running ?? 4 }],
      },
      DescribeScalingActivities: { ScalingActivities: input.activities ?? [] },
    };
    const asked: { target: string; url: string; body: unknown }[] = [];
    const connector = createAwsConnector({
      fetch: async (url, init) => {
        const target = String(new Headers(init?.headers).get("x-amz-target")).split(".")[1] ?? "";
        asked.push({ target, url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify(answers[target]), { status: 200 });
      },
      env: { AWS_ACCESS_KEY_ID: "test-access-key", AWS_SECRET_ACCESS_KEY: "test-secret-key" },
      redactor: makeFakeRedactor(),
      now: () => new Date("2026-11-27T12:00:00.000Z"),
    });
    const found = await connector.readScaling?.({
      appName: "shop",
      environment: "prod",
      region: "us-east-1",
      computeKind: "ecs-fargate",
      most: 4,
    });
    return { found, asked };
  };
  const set = (count: number, at: string) => ({
    StatusCode: "Successful",
    Description: `Setting desired count to ${count}.`,
    StartTime: seconds(at),
    EndTime: seconds(at),
  });

  it("counts from the change that set the most", async () => {
    const { found, asked } = await scaling({
      activities: [set(2, "2026-11-20T00:00:00.000Z"), set(4, "2026-11-25T08:00:00.000Z")],
    });
    expect(found).toEqual({ atMostSince: "2026-11-25T08:00:00.000Z" });
    expect(asked.map((call) => call.target)).toEqual([
      "DescribeScalableTargets",
      "DescribeServices",
      "DescribeScalingActivities",
    ]);
    expect(asked[0]?.url).toContain("application-autoscaling.us-east-1.");
    expect(asked[2]?.body).toEqual({
      ServiceNamespace: "ecs",
      ScalableDimension: "ecs:service:DesiredCount",
      ResourceId: "service/opscrew-shop-prod/opscrew-shop-prod",
    });
  });

  it("claims nothing without a change of its own: when the count was raised is not known", async () => {
    expect((await scaling({})).found).toEqual({});
    const old = [{ CreationTime: seconds("2026-01-01T00:00:00.000Z") }];
    expect((await scaling({ targets: old })).found).toEqual({});
  });

  it("claims nothing with fewer copies, a count something else set, or no recipe", async () => {
    expect((await scaling({ running: 3 })).found).toEqual({});
    expect((await scaling({ activities: [set(2, "2026-11-20T00:00:00.000Z")] })).found).toEqual({});
    expect((await scaling({ targets: [] })).found).toBeUndefined();
  });
});

/** A connector whose requests `answer` answers, with the bodies sent and the warnings. */
function connectorWith(answer: (body: string, target: string) => Response | Promise<Response>) {
  const redactor = makeFakeRedactor();
  const sent: { target: string; body: string }[] = [];
  const warnings: string[] = [];
  const connector = createAwsConnector({
    fetch: async (_url, init) => {
      const target = String(new Headers(init?.headers).get("x-amz-target"));
      const body = String(init?.body ?? "");
      sent.push({ target, body });
      return answer(body, target);
    },
    env: { AWS_ACCESS_KEY_ID: "test-key-id", AWS_SECRET_ACCESS_KEY: "test-key-value" },
    redactor,
    now: () => new Date("2026-11-27T12:00:00.000Z"),
    warn: (message) => warnings.push(message),
  });
  return { connector, redactor, sent, warnings };
}

describe("AWS errors (issue #531, review of #539)", () => {
  it("redacts what AWS answered before cutting it, so no part of a secret is left", async () => {
    const secret = "hidden-value-of-the-app";
    const { connector, redactor } = connectorWith(
      () => new Response(`${"x".repeat(190)}${secret}`, { status: 500 }),
    );
    redactor.addLiteral(secret);
    for (const call of [
      () => connector.readLogs({ logGroup: "g", region: "us-east-1" }),
      () => connector.listSnapshots({ region: "us-east-1", identifierPrefix: "db" }),
    ]) {
      const error = await call().then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
      expect(error?.message).toContain("HTTP 500");
      expect(error?.message).not.toContain("hidden");
    }
  });

  it("says which secrets were written when a write stops halfway, a lost connection included", async () => {
    const writes = ["ONE", "TWO", "THREE"].map((name) => ({
      store: "ssm-parameter" as const,
      name,
      value: `value-of-${name}`,
    }));
    for (const stop of [
      () => new Response("denied", { status: 400 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { connector } = connectorWith((body) =>
        body.includes('"TWO"') ? stop() : new Response("{}", { status: 200 }),
      );
      await expect(
        connector.writeSecrets({ region: "us-east-1", secrets: writes }),
      ).rejects.toMatchObject({ code: "PROVIDER_ERROR", written: ["ONE"] });
    }
  });
});

describe("AWS lists of more than one page (issue #531, review of #539)", () => {
  const page = (id: number, marker?: string) =>
    new Response(
      `<DescribeDBSnapshotsResponse><DescribeDBSnapshotsResult>${marker === undefined ? "" : `<Marker>${marker}</Marker>`}<DBSnapshots>
        <DBSnapshot><DBSnapshotIdentifier>snap-${id}</DBSnapshotIdentifier><SnapshotCreateTime>2026-11-${10 + id}T10:00:00Z</SnapshotCreateTime></DBSnapshot>
      </DBSnapshots></DescribeDBSnapshotsResult></DescribeDBSnapshotsResponse>`,
      { status: 200 },
    );

  it("reads every page of the backups", async () => {
    const { connector, sent, warnings } = connectorWith((body) =>
      body.includes("Marker=next%2B1") ? page(2) : page(1, "next+1"),
    );
    const found = await connector.listSnapshots({ region: "us-east-1", identifierPrefix: "db" });
    expect(found.map((entry) => entry.id)).toEqual(["snap-2", "snap-1"]);
    expect(sent).toHaveLength(2);
    expect(warnings).toEqual([]);
  });

  it("stops at its page limit and says so, for the backups and the log lines", async () => {
    const backups = connectorWith(() => page(1, "more"));
    await backups.connector.listSnapshots({ region: "us-east-1", identifierPrefix: "db" });
    expect(backups.sent).toHaveLength(20);
    expect(backups.warnings).toEqual([expect.stringMatching(/first 20 pages.*may be missing/)]);

    const logs = connectorWith(
      () => new Response(JSON.stringify({ events: [], nextToken: "more" }), { status: 200 }),
    );
    await logs.connector.readLogs({ logGroup: "g", region: "us-east-1" });
    expect(logs.sent).toHaveLength(20);
    expect(logs.warnings).toEqual([expect.stringContaining("--since")]);
  });
});

describe("AWS ECS status with workers (issue #531, review of #539)", () => {
  const status = async (running: Record<string, number>, workers: string[]) => {
    const { connector, sent } = connectorWith((body) => {
      if (body.includes("GetCallerIdentity")) return new Response("<Account>1</Account>");
      const { services } = JSON.parse(body) as { services: string[] };
      return new Response(
        JSON.stringify({
          services: services
            .filter((name) => running[name] !== undefined)
            .map((serviceName) => ({
              serviceName,
              status: "ACTIVE",
              desiredCount: 1,
              runningCount: running[serviceName],
            })),
        }),
        { status: 200 },
      );
    });
    const read = await connector.readStatus({
      appName: "shop",
      environment: "staging",
      region: "us-east-1",
      computeKind: "ecs-fargate",
      workers,
    });
    return { read, asked: sent.filter((call) => call.target.includes("DescribeServices")) };
  };

  it("reads each worker's own service, and is healthy only when all run", async () => {
    const { read } = await status(
      { "opscrew-shop-staging": 1, "opscrew-shop-staging-mail": 1, "opscrew-shop-staging-jobs": 0 },
      ["mail", "jobs", "gone"],
    );
    expect(read.healthy).toBe(false);
    expect(read.compute).toMatchObject({ status: "ACTIVE", runningCount: 1 });
    expect(read.services).toEqual([
      { name: "mail", service: "ecs-worker", status: "ACTIVE", detail: "1/1 running" },
      { name: "jobs", service: "ecs-worker", status: "ACTIVE", detail: "0/1 running" },
      { name: "gone", service: "ecs-worker", status: "MISSING", detail: "0/0 running" },
    ]);
    expect((await status({ "opscrew-shop-staging": 1 }, [])).read.healthy).toBe(true);
  });

  it("asks for at most ten services at once, ECS's limit", async () => {
    const workers = Array.from({ length: 12 }, (_, i) => `w${i}`);
    const names = ["opscrew-shop-staging", ...workers.map((w) => `opscrew-shop-staging-${w}`)];
    const { read, asked } = await status(Object.fromEntries(names.map((n) => [n, 1])), workers);
    expect(
      asked.map((call) => (JSON.parse(call.body) as { services: [] }).services.length),
    ).toEqual([10, 3]);
    expect(read.healthy).toBe(true);
  });
});
