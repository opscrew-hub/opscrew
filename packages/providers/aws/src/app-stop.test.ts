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

const TARGET = {
  Arn: "arn:aws:ecs:eu-central-1:123456789012:cluster/opscrew-shop-prod",
  RoleArn: "arn:aws:iam::123456789012:role/opscrew-shop-prod-cron",
  EcsParameters: { TaskDefinitionArn: "arn:aws:ecs:x:1:task-definition/report:4" },
  RetryPolicy: { MaximumRetryAttempts: 0 },
};

/** AWS with the schedules of the app's jobs, a run of one, and its web process on `computeKind`. */
function fakeJobs(computeKind: string, runs = 0) {
  const schedules: Record<string, Record<string, unknown>> = Object.fromEntries(
    Object.entries({ report: "ENABLED", tick: "DISABLED" }).map(([name, State]) => [
      name,
      {
        Arn: `arn:aws:scheduler:eu-central-1:123456789012:schedule/opscrew-shop-prod/${name}`,
        CreationDate: 1,
        Name: name,
        GroupName: "opscrew-shop-prod",
        ScheduleExpression: "cron(0 0 * * ? *)",
        ScheduleExpressionTimezone: "UTC",
        FlexibleTimeWindow: { Mode: "OFF" },
        State,
        Target: TARGET,
      },
    ]),
  );
  let count = 2;
  let limit: number | undefined;
  let under = runs;
  let ending = 0;
  const calls: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const { pathname, host, searchParams } = new URL(String(input));
    const answer = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (host.startsWith("scheduler.")) {
      const name = pathname.split("/").at(-1) ?? "";
      if (init?.method === "PUT") {
        calls.push(`${name} ${body.State}`);
        const { Arn, CreationDate, Name } = schedules[name] ?? {};
        // All that it doesn't name goes back to a default of AWS's.
        schedules[name] = { Arn, CreationDate, Name, ...body };
        return answer({ ScheduleArn: Arn });
      }
      expect(searchParams.get("groupName")).toBe("opscrew-shop-prod");
      return schedules[name] === undefined ? answer({}, 404) : answer(schedules[name]);
    }
    if (host.startsWith("lambda.")) {
      if (pathname.endsWith("/configuration")) return answer({ Timeout: 1, CodeSha256: "c1" });
      if (init?.method === "PUT") {
        limit = body.ReservedConcurrentExecutions;
        calls.push(`web ${limit}`);
      } else if (init?.method === "DELETE") {
        limit = undefined;
        calls.push("web back");
        return new Response(null, { status: 204 });
      }
      return answer(limit === undefined ? {} : { ReservedConcurrentExecutions: limit });
    }
    const action = (new Headers(init?.headers).get("x-amz-target") ?? "").split(".")[1];
    if (action === "DescribeScalableTargets") return answer({ ScalableTargets: [] });
    if (action === "UpdateService") {
      count = body.desiredCount;
      calls.push(`web ${count}`);
      return answer({});
    }
    if (action === "DescribeServices") {
      const [serviceName] = body.services;
      const service = { serviceName, desiredCount: count, runningCount: count };
      return answer({ services: [{ ...service, status: "ACTIVE", taskDefinition: "app:7" }] });
    }
    if (action === "ListTasks") {
      const mine = body.family === "opscrew-shop-prod_job_report";
      const left = body.desiredStatus === "RUNNING" ? under : ending;
      return answer({ taskArns: mine ? Array.from({ length: left }, (_, at) => `t${at}`) : [] });
    }
    if (action === "StopTask") {
      calls.push(`stops ${body.task}`);
      [under, ending] = [under - 1, ending + 1];
      return answer({});
    }
    if (action !== "DescribeTasks") throw new Error(action);
    ending = 0;
    return answer({ tasks: [{ lastStatus: "STOPPING" }] });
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
    computeKind,
    jobs: ["report", "tick"],
  };
  return { calls, connector, app, schedules };
}

describe("the scheduled jobs of an app that stops on AWS (feature 110)", () => {
  it("turns the schedules off first, stops a run, and turns them on last", async () => {
    const { calls, connector, app, schedules } = fakeJobs("ecs-fargate", 1);
    const before = structuredClone(schedules.report);
    const notes: ManagedStoppedApp[] = [];
    await connector.stopApp?.({ ...app, note: async (ran) => void notes.push(ran) });
    expect(calls).toEqual(["report DISABLED", "web 0", "stops t0"]);
    // The one that somebody had turned off isn't turned on by the way back.
    expect(notes).toEqual([{ web: { desiredCount: 2 }, jobs: { report: {} } }]);
    // Its times, its target and its rights are still there.
    expect(schedules.report).toEqual({ ...before, State: "DISABLED" });
    expect((await connector.appParts?.(app))?.map(({ state }) => state)).toEqual([
      "off",
      "off",
      "off",
    ]);
    calls.length = 0;
    await connector.startApp?.({ ...app, stopped: notes[0] ?? {} });
    expect(calls).toEqual(["web 2", "report ENABLED"]);
    expect(schedules.report).toEqual(before);
    calls.length = 0;
    // Without a note: as many as the plan has.
    await connector.startApp?.({ ...app, stopped: { web: { copies: 3 } } });
    expect(calls).toEqual(["web 3"]);
  });

  it("says that a run is still under way after a stop that was cut off", async () => {
    const { calls, connector, app, schedules } = fakeJobs("ecs-fargate", 1);
    const left = async () => (await connector.appParts?.(app))?.map((part) => part.left);
    // While its times count, a run is only what is due.
    expect(await left()).toEqual([undefined, undefined, undefined]);
    schedules.report = { ...schedules.report, State: "DISABLED" };
    expect(await left()).toEqual([undefined, "a run of it is still under way", undefined]);
    // To look ends none.
    expect(calls).toEqual([]);
    await connector.stopApp?.({ ...app, note: async () => undefined });
    expect(await left()).toEqual([undefined, undefined, undefined]);
  });

  it("does the same for a job that calls a route on Lambda", async () => {
    const { calls, connector, app } = fakeJobs("lambda-web");
    const notes: ManagedStoppedApp[] = [];
    await connector.stopApp?.({ ...app, note: async (ran) => void notes.push(ran) });
    await connector.startApp?.({ ...app, stopped: notes[0] ?? {} });
    expect(calls).toEqual(["report DISABLED", "web 0", "web back", "report ENABLED"]);
  });

  it("says what isn't there, and never takes a refusal for a stop", async () => {
    const { connector, app } = fakeJobs("ecs-fargate");
    const parts = await connector.appParts?.({ ...app, jobs: ["report", "gone"] });
    expect(parts).toMatchObject([
      { kind: "web", state: "on", detail: "app:7" },
      { kind: "job", name: "report", state: "on" },
      { kind: "job", name: "gone", state: "missing" },
    ]);
    const start = connector.startApp?.({ ...app, stopped: { jobs: { gone: {} } } });
    await expect(start).rejects.toThrow("no schedule for the job gone");
    const silent = createAwsConnector({
      fetch: async () => new Response("no", { status: 503 }),
      env: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
      redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
      sleep: async () => undefined,
    });
    await expect(silent.appParts?.(app)).rejects.toThrow("HTTP 503");
  });
});
