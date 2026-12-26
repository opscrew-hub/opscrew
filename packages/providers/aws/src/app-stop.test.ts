import type { FetchLike, ManagedStoppedApp } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAwsConnector } from "./connector";

/** ECS with the app's services, and the autoscaling of the web one. */
function fakeEcs(input: { scaled?: boolean; stuck?: boolean } = {}) {
  const services = new Map([
    ["opscrew-shop-prod", 3],
    ["opscrew-shop-prod-mailer", 2],
  ]);
  let suspended = { In: false, Out: false };
  const calls: string[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const target = new Headers(init?.headers).get("x-amz-target") ?? "";
    const body = JSON.parse(String(init?.body));
    const answer = (json: unknown) => new Response(JSON.stringify(json));
    switch (target.split(".")[1]) {
      case "DescribeServices":
        return answer({
          services: (body.services as string[]).flatMap((serviceName) => {
            const desiredCount = services.get(serviceName);
            return desiredCount === undefined
              ? []
              : [
                  {
                    serviceName,
                    status: "ACTIVE",
                    desiredCount,
                    runningCount: input.stuck === true ? 1 : desiredCount,
                  },
                ];
          }),
          failures: (body.services as string[])
            .filter((name) => !services.has(name))
            .map(() => ({ reason: "MISSING" })),
        });
      case "UpdateService":
        calls.push(`${body.service} ${body.desiredCount}`);
        services.set(body.service, body.desiredCount);
        return answer({});
      case "DescribeScalableTargets":
        return answer({
          ScalableTargets: input.scaled
            ? [
                {
                  SuspendedState: {
                    DynamicScalingInSuspended: suspended.In,
                    DynamicScalingOutSuspended: suspended.Out,
                    ScheduledScalingSuspended: false,
                  },
                },
              ]
            : [],
        });
      case "RegisterScalableTarget":
        suspended = {
          In: body.SuspendedState.DynamicScalingInSuspended,
          Out: body.SuspendedState.DynamicScalingOutSuspended,
        };
        calls.push(`${body.ResourceId} ${suspended.Out ? "suspended" : "scales"}`);
        return answer({});
      default:
        throw new Error(target);
    }
  };
  const connector = createAwsConnector({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
    redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
    sleep: async () => undefined,
  });
  const app = {
    region: "eu-central-1",
    appName: "shop",
    environment: "prod",
    computeKind: "ecs-fargate",
    workers: ["mailer", "gone"],
  };
  const notes: ManagedStoppedApp[] = [];
  const stop = (more: object = {}) =>
    connector.stopApp?.({
      ...app,
      ...more,
      note: async (ran) => {
        calls.push("noted");
        notes.push(ran);
      },
    });
  const start = (stopped: ManagedStoppedApp) => connector.startApp?.({ ...app, stopped });
  return { calls, notes, services, start, stop };
}

describe("stopping an app on ECS and starting it again (feature 104)", () => {
  it("suspends the autoscaling first, and puts both back as they were", async () => {
    const ecs = fakeEcs({ scaled: true });
    await ecs.stop();
    expect(ecs.calls).toEqual([
      "noted",
      "service/opscrew-shop-prod/opscrew-shop-prod suspended",
      "opscrew-shop-prod 0",
      "opscrew-shop-prod-mailer 0",
    ]);
    // Asked again it changes nothing: a change of the scaling alone would raise the count.
    ecs.calls.length = 0;
    await ecs.stop();
    expect(ecs.calls).toEqual([]);
    const [ran] = ecs.notes;
    expect(ran).toMatchObject({
      web: { desiredCount: 3 },
      workers: { mailer: { desiredCount: 2 } },
    });
    await ecs.start(ran ?? {});
    expect(ecs.calls).toEqual([
      "opscrew-shop-prod-mailer 2",
      "opscrew-shop-prod 3",
      "service/opscrew-shop-prod/opscrew-shop-prod scales",
    ]);
  });

  it("stops and starts the workers alone", async () => {
    const ecs = fakeEcs();
    await ecs.stop({ keepWeb: true });
    expect(ecs.notes).toEqual([{ workers: { mailer: { desiredCount: 2 } } }]);
    expect(Object.fromEntries(ecs.services)).toEqual({
      "opscrew-shop-prod": 3,
      "opscrew-shop-prod-mailer": 0,
    });
    await ecs.start(ecs.notes[0] ?? {});
    expect(ecs.services.get("opscrew-shop-prod-mailer")).toBe(2);
  });

  it("says which service still runs, and which compute it can't stop", async () => {
    await expect(fakeEcs({ stuck: true }).stop()).rejects.toThrow(
      "still runs tasks of opscrew-shop-prod and opscrew-shop-prod-mailer",
    );
    await expect(fakeEcs().stop({ computeKind: "ec2-compose" })).rejects.toThrow("only one on ECS");
  });
});

/** A Lambda function with `reserved` of its own, or a Lightsail service, and what was asked of it. */
function fakeSingle(computeKind: "lambda-web" | "lightsail-containers", reserved?: number) {
  let limit = reserved;
  let state = "RUNNING";
  const asked: string[] = [];
  const waits: number[] = [];
  const fetch: FetchLike = async (url, init) => {
    const { pathname } = new URL(String(url));
    const { method = "GET", body } = init ?? {};
    const answer = (json: unknown) => new Response(JSON.stringify(json));
    if (computeKind === "lambda-web") {
      const configuration = pathname.endsWith("/functions/opscrew-shop-prod/configuration");
      if (configuration) return answer({ Timeout: 30 });
      if (!pathname.endsWith("/functions/opscrew-shop-prod/concurrency")) throw new Error(pathname);
      if (method === "GET") {
        return answer(limit === undefined ? {} : { ReservedConcurrentExecutions: limit });
      }
      limit =
        method === "DELETE" ? undefined : JSON.parse(String(body)).ReservedConcurrentExecutions;
      asked.push(`${method} ${limit}`);
      return method === "DELETE" ? new Response(null, { status: 204 }) : answer({});
    }
    const target = new Headers(init?.headers).get("x-amz-target") ?? "";
    if (target.endsWith("GetContainerServices")) {
      const now = state;
      if (state === "UPDATING") state = "DISABLED";
      const isDisabled = now === "UPDATING" || now === "DISABLED";
      return answer({ containerServices: [{ state: now, isDisabled }] });
    }
    const { isDisabled } = JSON.parse(String(body));
    asked.push(`disabled ${isDisabled}`);
    state = isDisabled ? "UPDATING" : "RUNNING";
    return answer({});
  };
  const connector = createAwsConnector({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
    redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
    sleep: async (ms) => void waits.push(ms),
  });
  const app = { region: "eu-central-1", appName: "shop", environment: "prod", computeKind };
  const notes: ManagedStoppedApp[] = [];
  return {
    asked,
    notes,
    waits,
    stop: (more: object = {}) =>
      connector.stopApp?.({
        ...app,
        ...more,
        note: async (ran) => {
          asked.push("noted");
          notes.push(ran);
        },
      }),
    start: (stopped: ManagedStoppedApp) => connector.startApp?.({ ...app, stopped }),
  };
}

describe("stopping a Lambda function and a Lightsail service (feature 104)", () => {
  it.each([
    [undefined, {}, "DELETE undefined"],
    [25, { reserved: 25 }, "PUT 25"],
  ])(
    "lets a function with the limit %s run none, waits out its timeout, and back",
    async (reserved, web, back) => {
      const lambda = fakeSingle("lambda-web", reserved);
      await lambda.stop();
      expect(lambda.asked).toEqual(["noted", "PUT 0"]);
      expect(lambda.waits).toEqual([30_000]);
      expect(lambda.notes).toEqual([{ web }]);
      // Asked again it only waits: the first run may have been cut while it did.
      await lambda.stop();
      expect(lambda.asked).toEqual(["noted", "PUT 0"]);
      expect(lambda.waits).toHaveLength(2);
      // Right after a stop that returned, nothing it stopped still runs.
      await lambda.stop({ again: true });
      expect(lambda.waits).toHaveLength(2);
      await lambda.start(lambda.notes[0] ?? {});
      expect(lambda.asked.at(-1)).toBe(back);
    },
  );

  it("disables a Lightsail service, waits until it is, and enables it", async () => {
    const lightsail = fakeSingle("lightsail-containers");
    await lightsail.stop();
    expect(lightsail.asked).toEqual(["noted", "disabled true"]);
    expect(lightsail.waits).toHaveLength(1);
    await lightsail.stop();
    expect(lightsail.notes).toEqual([{ web: {} }]);
    await lightsail.start({ web: {} });
    expect(lightsail.asked.at(-1)).toBe("disabled false");
  });

  it("has no workers to stop alone, and starts nothing that it didn't stop", async () => {
    const lambda = fakeSingle("lambda-web");
    await lambda.stop({ keepWeb: true });
    await lambda.start({});
    expect(lambda.asked).toEqual([]);
  });
});
