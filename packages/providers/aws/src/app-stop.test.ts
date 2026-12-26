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
    await expect(fakeEcs().stop({ computeKind: "lambda-web" })).rejects.toThrow("only one on ECS");
  });
});
