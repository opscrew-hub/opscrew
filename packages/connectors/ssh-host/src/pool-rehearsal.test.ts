// Feature 100 (T10008): the one server that an install tries before it turns scaling on, with every
// script that has a part in it (ADR 0042, amendment of 2026-12-23, point 14).
import type { PoolResource } from "@opscrew/contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import { desiredOf, OnDemandApp, POOL_ID } from "./__fixtures__/on-demand-app";
import { parseAutoscaleFacts, planAutoscale } from "./autoscale";
import { hostPlanHash } from "./hash";
import {
  hasPoolRelease,
  LONGEST_TRY_SEC,
  poolRehearsalStep,
  poolRehearsalStepScripts,
  poolRehearsed,
} from "./pool-rehearsal";
import { poolRemovalStep } from "./pool-removal";
import type { DesiredAutoscale, HostStep } from "./types";

/** Many short programs, which Windows starts slowly. */
const SLOW = 900_000;
const [WEB_8, WEB_9, JOB_8] = ["10.200.4.18", "10.200.4.19", "10.200.4.20"];
const BOTH = [
  { name: "web-8", address: WEB_8, service: "app" },
  { name: "web-9", address: WEB_9, service: "app" },
  { name: "job-8", address: JOB_8, service: "mailer" },
];

function stepOf(desired: DesiredAutoscale, facts?: string): HostStep {
  const step = poolRehearsalStep(
    facts === undefined ? undefined : parseAutoscaleFacts(facts),
    "shop",
    desired,
  );
  if (step === undefined) throw new Error("no step");
  return step;
}

/** An app whose copies on demand can start: its release 1 is on `app`. */
function appOf(slots: Record<string, string>): { app: OnDemandApp; step: HostStep } {
  const app = new OnDemandApp(slots);
  onTestFinished(() => app.dispose());
  app.fleet.release("1");
  return { app, step: stepOf(app.desired) };
}
const web = () => appOf({ "web-8": "app", "web-9": "app" });
const worker = () => appOf({ "job-8": "mailer", "job-9": "mailer" });

/** What is left of a try, on `app` and at the provider. */
const rest = (app: OnDemandApp) => ({
  provider: app.left,
  mark: app.file("pool.rehearsal"),
  wanted: app.file("pool.wanted"),
  rehearsed: app.rehearsed,
});
const NOTHING = { provider: [], mark: undefined, wanted: undefined, rehearsed: undefined };
const REHEARSED = { ...NOTHING, rehearsed: "hetzner nbg1\n" };
/** What marks a server of another project whose app has this one's name and environment. */
const FOREIGN: [string, string | undefined][] = [
  ["no pool's id", undefined],
  ["another pool's id", "ffffffffffff"],
];
const progress = (stdout: string) =>
  stdout.split("\n").flatMap((line) => line.match(/^opscrew\.progress=(.+)$/)?.[1] ?? []);
const notes = (stdout: string) =>
  stdout.split("\n").flatMap((line) => line.match(/^opscrew\.note=(.+)$/)?.[1] ?? []);

describe("the rehearsal in the plan", () => {
  const ids = (plan: { steps: readonly HostStep[] }) => plan.steps.map((step) => step.id);

  it("comes after the program and before the scaling controller", () => {
    const desired = desiredOf(BOTH);
    const plan = planAutoscale({ app: "shop", desired });
    expect(ids(plan)).toEqual(["pool", "pool-rehearsal", "autoscale"]);
    // The first of the two plans of an install, which makes the servers' keys.
    const first = { app: "shop", desired, only: "pool" as const };
    expect(ids(planAutoscale(first))).toEqual(["pool"]);
    const credential = '{"A":"1"}';
    const both = planAutoscale({ ...first, credential });
    expect(ids(both)).toEqual(["autoscale-pool", "pool"]);
    expect(JSON.stringify(both)).not.toContain(credential);
  });

  it("isn't in the plan of copies on servers that stay, nor in a removal", () => {
    const { pool: _, ...kept } = desiredOf(BOTH);
    expect(poolRehearsalStep(undefined, "shop", kept)).toBeUndefined();
    const removal = planAutoscale({ app: "shop", desired: desiredOf(BOTH), remove: true });
    expect(ids(removal)).not.toContain("pool-rehearsal");
  });

  it("says what it makes, what that costs and that the server is deleted", () => {
    const step = stepOf(desiredOf(BOTH));
    expect(step).toMatchObject({
      state: "change",
      title:
        "Try one server on demand: make it (cpx22 at hetzner in nbg1), start shop there, check it and delete it",
      // A web copy, as it can be checked, and the one that the load asks for last.
      params: { service: "app", servers: `web-9/${WEB_9} web-8/${WEB_8}`, healthPath: "/healthz" },
    });
    // Every wait near its end: 25 minutes and one more run until it runs, 25 minutes and one more round
    // and start until the app does, the health check, then a worker's job and the deletion.
    expect(LONGEST_TRY_SEC).toBeGreaterThan(2 * 3600);
    expect(LONGEST_TRY_SEC).toBeLessThanOrEqual(3 * 3600);
    expect(step.reason).toContain(
      "It costs at least one started hour of that server (0.0136 EUR), and at most 3 (0.0408 EUR) when every wait takes as long as it may. It costs more only if your provider doesn't delete it or app goes off meanwhile.",
    );
    expect(step.reason).toContain("The server is deleted however the try ends");
    const paidBySecond = desiredOf(BOTH);
    paidBySecond.pool.startedHours = false;
    expect(stepOf(paidBySecond).reason).toContain(
      "0.0136 EUR for each hour that it runs, and at most 0.0408 EUR",
    );
  });

  it("tries a worker where no web copy is on demand, and says that it may do jobs", () => {
    const step = stepOf(desiredOf(BOTH.slice(2)));
    expect(step.title).toContain("start shop's worker mailer there");
    expect(step.params).toMatchObject({ service: "mailer", servers: `job-8/${JOB_8}` });
    expect(step.params).not.toHaveProperty("healthPath");
    expect(step.reason).toContain("may do a few of its jobs");
  });

  it("is done once for a provider and a location, whatever else changes", () => {
    const desired = desiredOf(BOTH);
    // The program is there, or nothing else about the pool is read.
    const facts = "pool-timer shop\npool-rehearsed shop hetzner nbg1";
    expect(stepOf(desired, facts).state).toBe("in-place");
    expect(stepOf(desiredOf(BOTH.slice(1)), facts).state).toBe("in-place");
    for (const other of [
      "pool-rehearsed shop hetzner fsn1",
      "pool-rehearsed shop scaleway nbg1",
      "pool-rehearsed blog hetzner nbg1",
      "pool-rehearsed shop hetzner",
    ]) {
      expect([other, stepOf(desired, `pool-timer shop\n${other}`).state]).toEqual([
        other,
        "change",
      ]);
    }
    const read = parseAutoscaleFacts(`${facts}\npool-release shop`);
    expect(poolRehearsed(read, "shop", { provider: "hetzner", location: "nbg1" })).toBe(true);
    expect([hasPoolRelease(read, "shop"), hasPoolRelease(read, "blog")]).toEqual([true, false]);
  });

  it("binds the server it tries to the approved hash, and refuses a step it didn't make", () => {
    const [desired, other] = [desiredOf(BOTH), desiredOf(BOTH.slice(1))];
    const hash = (d: DesiredAutoscale) => hostPlanHash(planAutoscale({ app: "shop", desired: d }));
    expect(hash(desired)).not.toBe(hash(other));
    const step = stepOf(desired);
    const wrong = [
      { ...step.params, app: "../x" },
      { ...step.params, servers: "web-9" },
      { ...step.params, servers: `web-9/${WEB_9};x` },
      { ...step.params, location: "nbg1 x" },
      { ...step.params, service: "mailer" },
    ];
    for (const params of wrong) {
      expect(() => poolRehearsalStepScripts({ ...step, params: { ...params } })).toThrow();
    }
  });
});

describe("what the provider still has of the pool, from before app was made anew", () => {
  const LISTED = "pool-timer shop\npool-listed shop web-9/41 web-8/-";
  const desired = desiredOf(BOTH);
  const reason = (text: string) => stepOf(desired, text).reason;

  it("is named with its ids where the try deletes it", () => {
    expect(reason(LISTED)).toMatch(
      /^First it deletes what your provider still has of this pool.*: web-9 \(id 41\), what is left of web-8\. It costs/,
    );
    for (const none of [
      "pool-timer shop\npool-listed shop ",
      "pool-timer shop\npool-listed blog web-9/41",
      `${LISTED}\npool-rehearsed shop hetzner nbg1`,
    ]) {
      expect(reason(none)).not.toContain("First it deletes");
    }
  });

  // The program that is installed in the same run has listed nothing yet, or not everything.
  const server = (name: string, id: string): PoolResource => ({
    kind: "server",
    id,
    name,
    serverType: "cpx22",
    location: "nbg1",
    createdAt: "2026-12-23T10:00:00.000Z",
    ready: true,
  });
  const PROVIDERS: PoolResource[] = [
    { kind: "address", id: "42", name: "web-9" },
    server("web-9", "41"),
    { kind: "address", id: "52", name: "web-8" },
  ];

  it("is named from the provider's own list too, whatever app has listed by then", () => {
    const planned = (listed: readonly PoolResource[], text?: string) => {
      const facts = text === undefined ? undefined : parseAutoscaleFacts(text);
      const { steps } = planAutoscale({ app: "shop", desired, facts, listed });
      return steps.find((step) => step.id === "pool-rehearsal")?.reason;
    };
    const both = /First it deletes.*: web-9 \(id 41\), what is left of web-8\. It costs/;
    expect(planned(PROVIDERS)).toMatch(both);
    // In whatever order the two have it, it is the same plan with the same hash.
    expect(planned(PROVIDERS.toReversed(), LISTED)).toBe(planned(PROVIDERS));
    expect(
      planned([server("web-9", "41")], "pool-timer shop\npool-listed shop web-9/41 web-8/61"),
    ).toMatch(/: web-8 \(id 61\), web-9 \(id 41\)\. It costs/);
    expect(planned([])).not.toContain("First it deletes");
  });

  it("isn't deleted, nor named, where the scaling controller uses it", () => {
    const facts = parseAutoscaleFacts(LISTED);
    const timer = { enabled: true, active: true };
    const instance = { app: "shop", dropIn: null, timerDropIn: null, recipe: null, timer };
    const scaling = { ...facts, instances: [instance] };
    const step = poolRehearsalStep(scaling, "shop", desired, PROVIDERS);
    expect(step?.reason).not.toContain("First it deletes");
  });
});

describe.runIf(SH_AVAILABLE)("the rehearsal on app", () => {
  it("is plain sh", () => {
    for (const desired of [desiredOf(BOTH), desiredOf(BOTH.slice(2))]) {
      const { check, apply, verify } = poolRehearsalStepScripts(stepOf(desired));
      for (const text of [check, apply, verify]) {
        expect(shSyntax(text)).toEqual({ ok: true, stderr: "" });
      }
    }
  });

  it(
    "makes a server, starts the web copy there, checks it and deletes it, while the user watches",
    () => {
      const { app, step } = web();
      expect(app.run(step, "check").stdout).toContain("state=change");
      let result: ReturnType<OnDemandApp["run"]> | undefined;
      const calls = app.calls(() => {
        result = app.run(step);
      });
      expect([result?.stderr, result?.status]).toEqual(["", 0]);
      expect(calls).toEqual([
        "cloud: made web-9",
        "web-9 load",
        "web-9 put",
        "web-9 use start",
        `curl http://${WEB_9}:18090/healthz`,
        "web-9 stop",
        "cloud: deleted web-9",
      ]);
      expect(rest(app)).toEqual(REHEARSED);
      // It never was in the traffic.
      expect(app.file("active-copies")).toBeUndefined();
      expect(progress(result?.stdout ?? "")).toEqual([
        "Asking your provider for the server web-9.",
        "web-9 runs. It installs Docker and joins the private network, then it gets the app's image.",
        "The app works on web-9. Now it is stopped, and the server is deleted.",
      ]);
      expect(notes(result?.stdout ?? "")).toEqual([
        "web-9 was made, ran the app and is deleted. The hour paid for it counts until 11:59 UTC, and only then OpsCrew makes the next server of that name.",
      ]);
      expect(app.run(step, "check").stdout).toContain("state=in-place");
      expect(app.run(step, "verify").status).toBe(0);
      expect(app.facts?.pool).toMatchObject({
        rehearsed: { shop: "hetzner nbg1" },
        releases: ["shop"],
      });
      expect(poolRehearsalStep(app.facts, "shop", app.desired)?.state).toBe("in-place");
    },
    SLOW,
  );

  it(
    "lets a worker end its job before its server goes, and asks it for no health check",
    () => {
      const { app, step } = worker();
      app.fleet.server("job-9").is("long");
      let result: ReturnType<OnDemandApp["run"]> | undefined;
      const calls = app.calls(() => {
        result = app.run(step);
      });
      expect([result?.stderr, result?.status]).toEqual(["", 0]);
      expect(calls.filter((call) => !call.endsWith("worker-stop"))).toEqual([
        "cloud: made job-9",
        "job-9 load",
        "job-9 put",
        "job-9 use start",
        "cloud: deleted job-9",
      ]);
      expect(calls.indexOf("job-9 worker-stop")).toBeLessThan(
        calls.indexOf("cloud: deleted job-9"),
      );
      expect(notes(result?.stdout ?? "").join("\n")).toContain("still finishes what it was doing");
      expect(rest(app)).toEqual(REHEARSED);
    },
    SLOW,
  );

  it(
    "catches a token that can only read, and leaves nothing",
    () => {
      const { app, step } = web();
      app.refuse("POST", "token_readonly", "the token is only allowed to perform GET requests");
      const result = app.run(step);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scaling isn't on. Your provider lists nothing of it now");
      expect(result.stderr).toContain("only allowed to perform GET requests");
      expect(result.stderr).not.toContain("tries again");
      expect(rest(app)).toEqual(NOTHING);
      // With a token that can, the next try works, on another server while that name waits.
      app.refuse("POST");
      expect(app.run(step).status).toBe(0);
      expect(rest(app)).toEqual(REHEARSED);
    },
    SLOW,
  );

  it.each([
    [
      "the app doesn't start",
      (app: OnDemandApp) => app.fleet.server("web-9").is("broken"),
      /didn't start on web-9: The new version did not pass its health check/,
    ],
    [
      "its health check doesn't answer app's server",
      (app: OnDemandApp) => app.mark("unhealthy"),
      /health check \(\/healthz\) didn't answer app's server/,
    ],
    [
      "the server never answers",
      (app: OnDemandApp) => {
        app.cloud = { ...app.cloud, answersAfter: 1e6 };
      },
      /within 25 minutes.*private network.*WireGuard port \(UDP\)/,
    ],
    [
      "the server never runs",
      (app: OnDemandApp) => {
        app.cloud = { ...app.cloud, runsAfter: 1e6 };
      },
      /web-9/,
    ],
    [
      "a disk is full",
      (app: OnDemandApp) => app.fleet.server("web-9").is("full"),
      /the app's image or its files didn't get there/,
    ],
  ])(
    "deletes the server and says why when %s",
    (_what, breaks, why) => {
      const { app, step } = web();
      breaks(app);
      const calls = app.calls(() => {
        const result = app.run(step);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(why);
        expect(result.stderr).toContain("Nothing of it is left at your provider");
      });
      expect(calls).toContain("cloud: made web-9");
      expect(calls.at(-1)).toBe("cloud: deleted web-9");
      expect(rest(app)).toEqual(NOTHING);
      expect(app.run(step, "verify").status).toBe(5);
    },
    SLOW,
  );

  it(
    "deletes a server that comes after its create got no answer and its address was deleted",
    () => {
      const { app, step } = web();
      app.cloud = { ...app.cloud, late: 200 };
      const calls = app.calls(() => {
        const result = app.run(step);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Nothing of it is left at your provider");
      });
      expect(calls).toEqual(["cloud: made web-9", "cloud: deleted web-9"]);
      app.minutes(10);
      expect(rest(app)).toEqual(NOTHING);
    },
    SLOW,
  );

  it(
    "doesn't say that nothing is left when a create got no answer and its server comes later",
    () => {
      const { app, step } = web();
      app.cloud = { ...app.cloud, late: 1000 };
      const result = app.run(step);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "scaling isn't on. Your provider lists nothing of it now, and app looks again every minute.",
      );
      expect(result.stderr).not.toContain("Nothing of it is left");
      expect(app.left).toEqual([]);
      app.minutes(20);
      expect(app.left).toEqual(["shop-web-9"]);
      // The next try's approval names it, and it goes first.
      app.cloud = { ...app.cloud, late: undefined };
      const next = poolRehearsalStep(app.facts, "shop", app.desired) as HostStep;
      expect(next.reason).toMatch(/^First it deletes.*web-9 \(id \d+\)/);
      const calls = app.calls(() => expect(app.run(next).stderr).toBe(""));
      expect(calls.find((call) => call.startsWith("cloud:"))).toBe("cloud: deleted web-9");
      expect(rest(app)).toEqual(REHEARSED);
    },
    SLOW,
  );

  it(
    "says that nothing is left when app asked for no server at all",
    () => {
      const { app, step } = web();
      app.cloud = { ...app.cloud, price: "0.5" };
      const result = app.run(step);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Nothing of it is left at your provider\..*you approved/);
      expect(rest(app)).toEqual(NOTHING);
    },
    SLOW,
  );

  it(
    "names a server that can't be deleted, and app goes on until it is",
    () => {
      const { app, step } = web();
      app.refuse("DELETE", "locked_out", "deletes are off");
      const result = app.run(step);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /web-9 couldn't be deleted at your provider and costs money.*app tries it again every minute/,
      );
      expect(result.stderr).toContain("deletes are off");
      expect(app.left).toEqual(["shop-web-9", "shop-web-9"]);
      expect(rest(app)).toMatchObject({
        mark: "",
        wanted: expect.stringMatching(/^remove 1 /),
        rehearsed: undefined,
      });
      expect(app.facts?.pool?.going).toBeUndefined();
      app.minutes(1);
      expect(app.left).toHaveLength(2);
      app.refuse("DELETE");
      app.minutes(2);
      expect(rest(app)).toEqual(NOTHING);
      expect(app.run(step).status).toBe(0);
      expect(rest(app)).toEqual(REHEARSED);
    },
    SLOW,
  );

  it(
    "cleans up first what an earlier try couldn't delete",
    () => {
      const { app, step } = web();
      app.refuse("DELETE", "locked_out", "deletes are off");
      expect(app.run(step).status).toBe(1);
      app.refuse("DELETE");
      const calls = app.calls(() => expect(app.run(step).status).toBe(0));
      expect(calls[0]).toBe("cloud: deleted web-9");
      expect(calls).toContain("cloud: made web-8");
      expect(rest(app)).toEqual(REHEARSED);
    },
    SLOW,
  );

  it.each([
    [
      "before the first deploy with the pool",
      (app: OnDemandApp) => app.fleet.noRelease(),
      /no release for one yet\. Merge OpsCrew's pull request/,
    ],
    [
      "while the app is stopped",
      (app: OnDemandApp) => app.fleet.app.write("/srv/apps/shop/.stopped", "{}\n"),
      /the app is stopped/,
    ],
    [
      "while the app is closed",
      (app: OnDemandApp) => app.fleet.app.write("/srv/apps/shop/.maintenance", "{}\n"),
      /the app is closed for maintenance/,
    ],
    [
      "while its deploys are paused",
      (app: OnDemandApp) => app.put("paused", "x\n"),
      /deploys are paused/,
    ],
    [
      "during a rotation",
      (app: OnDemandApp) => app.fleet.app.write("/srv/apps/shop/.snapshots/.held", "rotation 1\n"),
      /holds the app/,
    ],
    [
      "while a deploy is at work",
      (app: OnDemandApp) => app.mark("locked-9"),
      /a deploy, a snapshot or another command is at work/,
    ],
    [
      "while another run tries one",
      (app: OnDemandApp) => app.mark("locked-6"),
      /Another run of OpsCrew is trying/,
    ],
    [
      "when the provider can't be asked",
      (app: OnDemandApp) => app.refuse("GET", "unavailable", "maintenance"),
      /couldn't ask your provider.*maintenance/,
    ],
  ])(
    "makes no server %s",
    (_when, blocks, why) => {
      const { app, step } = web();
      blocks(app);
      const calls = app.calls(() => {
        const result = app.run(step);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(why);
      });
      expect(calls).toEqual([]);
      expect(app.cloud.servers).toEqual([]);
      expect(app.file("pool.wanted")).toBeUndefined();
    },
    SLOW,
  );

  it(
    "starts nothing once the app is stopped meanwhile, and deletes the server",
    () => {
      const { app, step } = web();
      // It waits for the app's lock to start the copy, and `opscrew stop` has it.
      app.mark(
        "on-lock-2.sh",
        true,
        `echo '{}' > '${app.fleet.app.posix("/srv/apps/shop")}/.stopped'\n`,
      );
      const calls = app.calls(() => {
        const result = app.run(step);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("It ended early, as the app is stopped");
      });
      expect(calls).toEqual(["cloud: made web-9", "cloud: deleted web-9"]);
      expect(rest(app)).toEqual(NOTHING);
    },
    SLOW,
  );

  it(
    "says when it can be tried again while each name waits for its paid hour",
    () => {
      const { app, step } = appOf({ "web-9": "app" });
      app.fleet.server("web-9").is("broken");
      expect(app.run(step).status).toBe(1);
      expect(app.state("web-9")).toBe("waiting");
      const calls = app.calls(() => {
        const again = app.run(step);
        expect(again.status).toBe(1);
        expect(again.stderr).toContain("Run this again after 11:59 UTC");
      });
      expect(calls).toEqual([]);
      expect(rest(app)).toEqual(NOTHING);
      app.fleet.server("web-9").is("broken", false);
      app.minutes(61);
      expect(app.run(step).status).toBe(0);
    },
    SLOW,
  );

  it.each(FOREIGN)(
    "neither lists nor deletes a server with %s, in the try, the rounds and the removal",
    (_what, poolId) => {
      const { app } = web();
      app.add("web-8", 41, { poolId });
      const theirs = ["shop-web-8", "shop-web-8"];
      app.minutes(1);
      expect(app.state("web-8")).toBe("none");
      expect(app.facts?.pool?.listed).toBeUndefined();
      expect(app.facts?.pool?.recipes?.shop).toEqual({
        poolId: POOL_ID,
        provider: "hetzner",
        location: "nbg1",
        slots: ["web-8", "web-9"],
      });
      const step = poolRehearsalStep(app.facts, "shop", app.desired) as HostStep;
      expect(step.reason).not.toContain("web-8 (id 41)");
      const tried = app.calls(() => expect(app.run(step).stderr).toBe(""));
      expect(tried[0]).toBe("cloud: made web-9");
      expect(tried).not.toContain("cloud: deleted web-8");
      expect(rest(app)).toEqual({ ...REHEARSED, provider: theirs });
      app.minutes(1);
      const removal = poolRemovalStep(app.facts, "shop") as HostStep;
      const removed = app.calls(() => expect(app.run(removal).stderr).toBe(""));
      expect(removed).toEqual(["scaling: stops"]);
      expect(app.left).toEqual(theirs);
    },
    SLOW,
  );

  it.each(FOREIGN)(
    "fails when a server with %s has the name, and leaves that one alone",
    (_what, poolId) => {
      const { app, step } = web();
      app.add("web-9", 41, { poolId });
      const calls = app.calls(() => {
        const result = app.run(step);
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(
          /scaling isn't on\. Your provider lists nothing of it now.*name is already used/,
        );
      });
      expect(calls).toEqual([]);
      app.minutes(2);
      expect(rest(app)).toEqual({ ...NOTHING, provider: ["shop-web-9", "shop-web-9"] });
    },
    SLOW,
  );

  it(
    "deletes first what the lost app left, which has the pool's id, and names it before",
    () => {
      const { app } = web();
      app.add("web-9", 41, { poolId: POOL_ID });
      app.minutes(1);
      expect(app.facts?.pool?.listed).toEqual({ shop: [{ name: "web-9", id: "41" }] });
      const step = poolRehearsalStep(app.facts, "shop", app.desired) as HostStep;
      expect(step.reason).toMatch(/^First it deletes.*web-9 \(id 41\)/);
      const calls = app.calls(() => {
        const result = app.run(step);
        expect([result.stderr, result.status]).toEqual(["", 0]);
      });
      expect(calls[0]).toBe("cloud: deleted web-9");
      expect(calls).toContain("cloud: made web-8");
      expect(rest(app)).toEqual(REHEARSED);
    },
    SLOW,
  );

  it(
    "has the removal of the pool delete what the lost app left",
    () => {
      const { app } = web();
      app.add("web-9", 41, { poolId: POOL_ID });
      app.minutes(1);
      const step = poolRemovalStep(app.facts, "shop") as HostStep;
      const calls = app.calls(() => expect(app.run(step).stderr).toBe(""));
      expect([calls, app.left]).toEqual([["scaling: stops", "cloud: deleted web-9"], []]);
    },
    SLOW,
  );

  it.each([
    ["works", () => undefined, "0", REHEARSED],
    ["fails", (app: OnDemandApp) => app.mark("unhealthy"), "1", NOTHING],
  ])(
    "goes on when the connection is lost, and deletes the server when the try %s",
    (_what, given, status, left) => {
      const { app, step } = web();
      given(app);
      const calls = app.calls(() =>
        expect(app.lost(step)).toEqual({
          said: "opscrew.progress=Asking your provider for the server web-9.\n",
          status,
        }),
      );
      expect(calls[0]).toBe("cloud: made web-9");
      expect(calls.at(-1)).toBe("cloud: deleted web-9");
      expect(rest(app)).toEqual(left);
    },
    SLOW,
  );

  it(
    "makes none where the scaling controller already has servers from that credential",
    () => {
      const { app, step } = web();
      expect(app.run(step).status).toBe(0);
      app.fleet.app.write("/etc/opscrew/controllers/shop/rehearsed", "hetzner fsn1\n");
      app.fleet.wanted("web-8 used");
      app.mark("scaling");
      app.minutes(2);
      expect(app.left).toHaveLength(2);
      const calls = app.calls(() => expect(app.run(step).status).toBe(0));
      expect(calls).toEqual(["scaling: stops", "scaling: goes on"]);
      expect(app.left).toHaveLength(2);
      expect([app.rehearsed, app.file("pool.rehearsal")]).toEqual(["hetzner nbg1\n", undefined]);
      expect(app.file("pool.wanted")).toContain("web-8 used");
    },
    SLOW,
  );

  it(
    "leaves everything to a removal of the pool that starts meanwhile",
    () => {
      const { app, step } = web();
      const ctrl = app.fleet.app.posix("/srv/apps/shop/.controllers");
      // Right before the copy starts, the removal said that the pool goes.
      const boot = app.file("pool.slots")?.split(" ")[3];
      app.mark(
        "on-lock-2.sh",
        true,
        `printf 'remove 1 ${boot}\\nend\\n' > '${ctrl}/pool.wanted'; rm -f '${ctrl}/pool.rehearsal'\n`,
      );
      app.mark("unhealthy");
      const result = app.run(step);
      expect(result.status).toBe(1);
      expect([app.file("pool.rehearsal"), app.rehearsed]).toEqual([undefined, undefined]);
      app.minutes(2);
      expect(app.left).toEqual([]);
      // What the removal asked for stays its own, until the pool's step takes it back.
      expect(app.file("pool.wanted")).toMatch(/^remove 1 /);
      expect(app.facts?.pool?.going).toEqual(["shop"]);
    },
    SLOW,
  );
});

describe.runIf(SH_AVAILABLE)("a try that is cut off", () => {
  // Another project of the user has a server for a copy of the same name, app and environment.
  const THEIRS = ["theirs", "theirs"];
  it.each([
    ["a web copy", web, "web-9"],
    ["a worker's copy", worker, "job-9"],
  ])(
    "leaves no server of %s behind and another project's alone, wherever it was killed, and the next one goes on",
    (_what, make, tried) => {
      let cuts = 0;
      let paid = 0;
      for (; ; cuts += 1) {
        const { app, step } = make();
        app.cloud = { ...app.cloud, runsAfter: 5, answersAfter: 12 };
        app.add(tried, 41, { called: "theirs" });
        if (!app.cut(step, cuts + 1)) break;
        if (app.cloud.servers.length > 1) paid += 1;
        // Nobody runs anything: app does it by itself.
        app.minutes(4);
        const { rehearsed } = app;
        expect([cuts, rest(app)]).toEqual([cuts, { ...NOTHING, provider: THEIRS, rehearsed }]);
        const again = app.run(step);
        expect([cuts, again.stderr, again.status]).toEqual([cuts, "", 0]);
        expect([cuts, rest(app)]).toEqual([cuts, { ...REHEARSED, provider: THEIRS }]);
      }
      expect(cuts).toBeGreaterThan(10);
      expect(paid).toBeGreaterThan(5);
    },
    SLOW,
  );

  it(
    "lets a worker's copy end its job first, but not for longer than eleven minutes",
    () => {
      for (let at = 1; ; at += 1) {
        const { app, step } = worker();
        app.fleet.server("job-9").is("long");
        expect(app.cut(step, at)).toBe(true);
        if (app.fleet.server("job-9").runs.length === 0) continue;
        app.minutes(5);
        expect(app.left).toHaveLength(2);
        expect(app.file("pool.rehearsal")).toBe("");
        // It takes no new job in that time.
        expect(app.fleet.app.calls()).toContain("job-9 worker-stop");
        app.minutes(9);
        expect(rest(app)).toEqual(NOTHING);
        return;
      }
    },
    SLOW,
  );

  it(
    "is cleaned up after a restart of app too, also when the provider can't be asked at first",
    () => {
      const { app, step } = web();
      // Right after the create.
      let at = 1;
      while (app.cut(step, at) && app.cloud.servers.length === 0) {
        app.minutes(14);
        at += 1;
      }
      expect(app.left).toHaveLength(2);
      const boot = "/proc/sys/kernel/random/boot_id";
      app.fleet.app.write(boot, `${app.fleet.app.read(boot)?.trim().replace(/.$/, "7")}\n`);
      app.refuse("GET", "unavailable", "maintenance");
      app.minutes(2);
      expect(rest(app)).toMatchObject({ mark: "" });
      app.refuse("GET");
      app.minutes(14);
      expect(rest(app)).toEqual(NOTHING);
    },
    SLOW,
  );
});

describe.runIf(SH_AVAILABLE)("the whole life of a server on demand", () => {
  it.each([
    ["web copy", "web-8", web, "stop"],
    ["worker's copy", "job-8", worker, "worker-stop"],
  ])(
    "of a %s: the try, more load, a deploy, a rotation, less load, and the pool's removal",
    (_what, name, make, stop) => {
      const { app, step } = make();
      const { fleet } = app;
      expect(app.run(step).status).toBe(0);

      // The scaling controller asks for the first server, and starts the copy once it answers.
      fleet.wanted(`${name} new`);
      app.minutes(3);
      expect([app.state(name), app.left]).toEqual(["ready", [`shop-${name}`, `shop-${name}`]]);
      fleet.wanted(`${name} used`);
      expect(fleet.run(["round"]).status).toBe(0);
      expect(fleet.run(["start", name]).status).toBe(0);
      const web = stop === "stop";
      if (web) fleet.active(name);

      // A deploy, then a rotation, reach it in place.
      fleet.release("2");
      expect(fleet.run(["bring-all", "900"]).said.join("\n")).toContain("runs this release now");
      expect(fleet.server(name).runs[0]).toContain("2".repeat(64));
      fleet.release("2", "KEY=rotated");
      expect(fleet.run(["bring-all", "900", "out-first"]).status).toBe(0);
      expect(fleet.server(name).runs[1]).toBe("KEY=rotated");
      app.minutes(5);
      expect(app.left).toHaveLength(2);

      // Less load: the copy stops, and its server goes at the end of the paid hour.
      // A worker ends in the background.
      for (let i = 0; i < 50 && fleet.server(name).runs.length > 0; i += 1) fleet.run(["stop-all"]);
      expect(fleet.server(name).runs).toEqual([]);
      if (web) fleet.active();
      fleet.wanted();
      app.minutes(1);
      expect(app.state(name)).toBe("spare");
      app.minutes(60);
      expect([app.state(name), app.left]).toEqual(["none", []]);

      // More load again, and then the pool leaves the plan.
      fleet.wanted(`${name} new`);
      app.minutes(3);
      fleet.wanted(`${name} used`);
      fleet.run(["round"]);
      expect(fleet.run(["start", name]).status).toBe(0);
      const removal = poolRemovalStep(app.facts, "shop") as HostStep;
      expect(removal).toBeDefined();
      const calls = app.calls(() => expect(app.run(removal).stderr).toBe(""));
      const ends = calls.filter((c) => c === `${name} ${stop}` || c.startsWith("cloud"));
      expect([...new Set(ends)]).toEqual([`${name} ${stop}`, `cloud: deleted ${name}`]);
      expect(app.left).toEqual([]);
      expect(app.rehearsed).toBeUndefined();
      expect(poolRemovalStep(app.facts, "shop")).toBeUndefined();
    },
    SLOW,
  );
});
