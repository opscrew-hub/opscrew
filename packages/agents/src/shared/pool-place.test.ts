// Feature 100, T10012: every text that names what holds a pool's servers alone at their provider says
// it in that provider's words: `controllerToken.place` of its declaration, else "project".
import { parseAutoscaleFacts, poolDropInPath } from "@opscrew/connector-ssh-host";
import { CLOUD_PROVIDER_POOL_TEXTS, type CommandResult, type RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { cloudProvider } from "@opscrew/providers";
import { afterEach, describe, expect, it } from "vitest";
import {
  hetznerTable,
  history,
  reading,
  readingsOf,
  server,
  withServerType,
} from "../advise/rules/__fixtures__/rule-readings";
import { onDemandRules } from "../advise/rules/on-demand";
import { scalingRules } from "../advise/rules/scaling";
import { autoscaleDesignLines } from "../design/scaling";
import { poolProjectDrift } from "../drift/pool";
import { requireNoCopiesElsewhere } from "../move/copies";
import {
  askBeforeToken,
  outsidePoolHint,
  type PoolAccess,
  poolAccess,
  requireListsServers,
  rotateAutoscaleControllerToken,
} from "../provision/autoscale-pool";
import {
  type PoolFromHereInput,
  planAppGone,
  planPoolDeletion,
  readPoolHost,
  readPoolList,
} from "../provision/pool-from-here";
import {
  missingPoolCredential,
  otherPoolTokenHint,
  rehearsalError,
  unlistedServersText,
} from "../provision/pool-install";
import { removeCreatedServers } from "../provision/pool-removal";
import { credentialInventory } from "../rotate/inventory";
import { controllerStatusReport, unreadPoolReport } from "../status/controllers-report";
import {
  createTestPhaseDeps,
  makeRequirements,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import {
  FakeServerPool,
  NO_ANSWER,
  NO_PROGRAM,
  POOL_ID,
  POOL_RECORD,
  recordedApp,
} from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { requireSamePoolId } from "./pool-id";
import { aPoolPlace, poolPlace } from "./pool-place";
import { leftPoolLine, requireNoLeftPool, writePoolRecord } from "./pool-record";

const VARIABLE = "OPSCREW_CONTROLLER_HCLOUD_TOKEN";
const ENV = { [VARIABLE]: fakeSecret("hcloud-token", "pool") };
const COMMAND = "opscrew provision";
const PLAN = withCreatedCopies(testPlan({ deployed: true }), { installed: true });
const OUTSIDE = 'The token reaches the server "db" (id 7).';
const { consoleUrl } = cloudProvider("hetzner");

/** Hetzner declares no text of its own; each test may give it some. */
const texts = CLOUD_PROVIDER_POOL_TEXTS as Record<string, { place?: string; setup?: string }>;

const world = async (env: Record<string, string> = ENV) => {
  const deps = await createTestPhaseDeps({
    env,
    approvalHandler: new ScriptedApprovalHandler(() => true),
  });
  await writePoolRecord(deps.paths, POOL_RECORD);
  return deps;
};

/** What the user reads of a refusal, or of a call that answers with a text. */
async function said(run: () => unknown): Promise<string> {
  try {
    const answer = await run();
    return typeof answer === "string" ? answer : JSON.stringify(answer);
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return `${error.message} ${error.hint}`;
  }
}

const accessOf = async (): Promise<PoolAccess> => {
  const access = poolAccess(await world(), PLAN, POOL_RECORD);
  if (access === undefined) throw new Error("Hetzner has a pool");
  return access;
};

/** A shell that answers everything with `result`. */
const shell = (result: Partial<CommandResult>): RemoteExec => ({
  host: "203.0.113.10",
  run: async () => ({ exitCode: 0, stdout: "", stderr: "", ...result }),
});

/** Takes the pool away from this computer, where `app` answers with `app` and the token sees `probed`. */
async function fromHere(o: { app: Partial<CommandResult>; outside?: boolean; env?: object }) {
  const deps = await world({ ...(o.env ?? ENV) });
  const app = await recordedApp(deps.paths, o.app);
  const pool = new FakeServerPool([]);
  if (o.outside === true) pool.probed = { ok: false, reason: OUTSIDE };
  const input: PoolFromHereInput = {
    plan: testPlan({ deployed: true }),
    record: POOL_RECORD,
    command: COMMAND,
    services: { remote: app.remote, ...(o.env === undefined ? { serverPool: pool.open } : {}) },
  };
  return { deps, input };
}

const advised = async (): Promise<string> => {
  const plan = withServerType(testPlan({ deployed: true }), "cx23");
  const given = readingsOf(plan, {
    servers: {
      app: server(
        reading({ cpus: 2 }),
        history({ loadOverCpus: 0.3, extraCopyHours: 56, extraCopyDays: 10 }),
      ),
    },
    prices: [await hetznerTable()],
    requirements: makeRequirements({ region: "eu-central" }),
  });
  return JSON.stringify(onDemandRules(given, scalingRules(given)).map(({ apply }) => apply));
};

/** An install on a computer whose record names servers that the token doesn't list. */
const unlisted = async (): Promise<string | undefined> =>
  unlistedServersText(
    await world(),
    { plan: PLAN, command: COMMAND },
    {
      access: await accessOf(),
      poolId: POOL_ID,
      credential: "a placeholder",
      api: undefined,
      listed: [],
    },
  );

const rehearsal = (message: string) => () =>
  rehearsalError(new OpsCrewError("COMMAND_FAILED", message), {
    plan: PLAN,
    names: ["web-9"],
    command: COMMAND,
  }).hint;

/** What `status` says when the token reaches more than the pool; `app` answers with `result`. */
const status = async (result: Partial<CommandResult> | Error): Promise<string> => {
  const deps = await world();
  const app = await recordedApp(deps.paths, result instanceof Error ? {} : result);
  const pool = new FakeServerPool([]);
  pool.probed = { ok: false, reason: OUTSIDE };
  const remote = (host: string): RemoteExec =>
    result instanceof Error
      ? {
          host,
          run: async () => {
            throw result;
          },
        }
      : app.remote(host);
  const { lines } = await controllerStatusReport(deps, PLAN, {
    services: { remote, serverPool: pool.open },
  });
  return lines.join("\n");
};

const STATUS_ALERT =
  "Remove the foreign resource(s) from the pool project or rotate the token with `npx opscrew rotate controller-token`.";

/** Each text, and how it names the place at Hetzner: byte for byte what it was before T10012. */
const TEXTS: [what: string, text: () => unknown, hetzner: string][] = [
  [
    "a missing credential",
    async () => {
      throw missingPoolCredential(PLAN, await accessOf(), COMMAND);
    },
    `Make a new project at Hetzner Cloud (${consoleUrl}) for them alone, and in it a token that can create and delete servers. Set ${VARIABLE} to it and run \`${COMMAND}\` again.`,
  ],
  [
    "servers on record that the token doesn't list",
    unlisted,
    "it says the same to a token of another project. So look through your projects at Hetzner Cloud",
  ],
  [
    "the same servers, once they are found",
    unlisted,
    `set ${VARIABLE} to a token of its project and run`,
  ],
  [
    "a token that can only read",
    rehearsal("Hetzner Cloud refused it (HTTP 403)."),
    `the token can only read: make one in the same project that can create and delete servers, and set ${VARIABLE} to it.`,
  ],
  [
    "a server that a try may have left",
    rehearsal("The server never came up."),
    `open the pool's project at Hetzner Cloud (${consoleUrl}) and delete the server`,
  ],
  [
    "a token that reaches more than the pool",
    async () => outsidePoolHint(PLAN, await accessOf(), COMMAND),
    "Another app with the same name and environment needs a project of its own there.",
  ],
  [
    "a new token while app is silent",
    async () =>
      askBeforeToken(
        await world(),
        PLAN,
        await accessOf(),
        shell({ exitCode: 1, stderr: "no" }),
        COMMAND,
      ),
    "it can't tell whether the new token is one for their project: no.",
  ],
  [
    "a new token that lists none of the servers",
    async () =>
      requireListsServers(
        PLAN,
        await accessOf(),
        new FakeServerPool([]).open(POOL_ID),
        {
          poolId: POOL_ID,
          place: { provider: "hetzner", location: "nbg1", names: ["web-9"] },
          slots: [{ name: "web-9", state: "ready", id: "41" }] as never,
        },
        COMMAND,
      ),
    "so it isn't one for their project at Hetzner Cloud. With it OpsCrew would take them for deleted while they cost money. The token on app wasn't changed. Create the token in the project that has these servers,",
  ],
  [
    "a token that is on app beside another computer's pool",
    () => otherPoolTokenHint(PLAN),
    "This run's token is on app already. If it isn't one for the project of the pool there, set the right one",
  ],
  [
    "an app that OpsCrew can't look at",
    async () => {
      const { deps, input } = await fromHere({ app: { exitCode: 1, timedOut: true } });
      return readPoolHost(deps, input);
    },
    `If you can't, open the pool's project at Hetzner Cloud (${consoleUrl}), delete the servers`,
  ],
  [
    "no token on this computer",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM, env: {} });
      return readPoolList(deps, input);
    },
    `If you don't have it any more, create one for the pool's project at ${consoleUrl}.`,
  ],
  [
    "a token of something else, with an empty list",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM, outside: true });
      return readPoolList(deps, input);
    },
    `and it isn't one for the pool's project alone: ${OUTSIDE}`,
  ],
  [
    "what to do about that token",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM, outside: true });
      return readPoolList(deps, input);
    },
    `Set ${VARIABLE} to a token of the pool's project. If Hetzner Cloud refuses the token, create one for the pool's project at ${consoleUrl} and set ${VARIABLE} to it. Then run \`${COMMAND}\` again: it goes on with what is left. If it is a token of that project already, nothing of the pool is left there,`,
  ],
  [
    "the approval of an empty list",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM });
      return (await planPoolDeletion(deps, input)).lines.join("\n");
    },
    "A list covers only the project of the token, so with a token of another project it is empty too.",
  ],
  [
    "where to look before it",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM });
      return (await planPoolDeletion(deps, input)).lines.join("\n");
    },
    `Look in Hetzner Cloud's console (${consoleUrl}), in the project that is the pool's: no server`,
  ],
  [
    "what the typed phrase confirms",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM });
      return (await planPoolDeletion(deps, input)).lines.join("\n");
    },
    "confirms that the pool's project has none of them. Once this is done",
  ],
  [
    "an emptied pool without its token",
    async () => {
      const { deps, input } = await fromHere({ app: NO_PROGRAM });
      return planAppGone(deps, input, undefined).lines.join("\n");
    },
    "confirms that the pool's project has none of them. OpsCrew then forgets the pool.",
  ],
  [
    "an app that is gone for good",
    async () => {
      const { deps, input } = await fromHere({ app: NO_ANSWER });
      return planAppGone(deps, input, "no answer.").lines.join("\n");
    },
    "confirms that app is gone for good and that the pool's project has none of them.",
  ],
  [
    "two ids for one pool",
    async () =>
      requireSamePoolId(await world(), POOL_RECORD, {
        plan: PLAN,
        onApp: "f0e1d2c3b4a5",
        command: COMMAND,
      }),
    `To continue here, look in the pool's project at Hetzner Cloud (${consoleUrl}) and delete`,
  ],
  [
    "a pool that was empty while app was silent",
    async () => {
      const deps = await world();
      await writePoolRecord(deps.paths, { ...POOL_RECORD, emptied: true });
      return requireNoLeftPool(deps, testPlan(), { why: "it does nothing", again: COMMAND });
    },
    "look in the provider's console: once the pool's project has no server, address or disk, delete .opscrew/pool.json.",
  ],
  [
    "the same pool in status and drift",
    async () => {
      const deps = await world();
      await writePoolRecord(deps.paths, { ...POOL_RECORD, emptied: true });
      return leftPoolLine(deps, testPlan());
    },
    "Until then, look at the pool's project in the provider's console now and then.",
  ],
  [
    "a pool that left the plan during a move",
    async () =>
      requireNoCopiesElsewhere(await world(), testPlan(), {
        what: "a move to another server",
        again: "opscrew retarget --finish",
        noWayBack: true,
      } as never),
    "Look in the provider's console: once the pool's project has no server, address or disk, delete .opscrew/pool.json. Then run `opscrew retarget --finish` again.",
  ],
  [
    "an app without a record that can't be asked",
    async () => {
      const deps = await createTestPhaseDeps({ env: ENV });
      const app = await recordedApp(deps.paths, NO_ANSWER);
      await removeCreatedServers(deps, {
        plan: PLAN,
        what: "left",
        command: COMMAND,
        phase: "provision",
        services: { remote: app.remote },
      });
      return deps.reporter.text();
    },
    "look at the pool's project in its provider's console.",
  ],
  [
    "an app whose recipe can't be read",
    async () => {
      const deps = await createTestPhaseDeps({ env: ENV });
      const app = await recordedApp(deps.paths, { stdout: "pool_program:yes\n" });
      await removeCreatedServers(deps, {
        plan: PLAN,
        what: "left",
        command: COMMAND,
        phase: "provision",
        services: { remote: app.remote },
        inspect: async () =>
          parseAutoscaleFacts(`pool ${poolDropInPath("shop")} 644 root ${"a".repeat(64)}`),
      });
      return deps.reporter.text();
    },
    `look at the pool's project in its provider's console, then run \`${COMMAND}\` again.`,
  ],
  [
    "advise's proposal",
    advised,
    `Make a project at Hetzner for these servers alone, with a token that can create and delete servers, set ${VARIABLE} to it,`,
  ],
  [
    "the token in the list of credentials",
    async () => {
      const deployment = { ...PLAN.deployment, firstDeployAt: "2026-12-01T10:00:00.000Z" };
      const list = await credentialInventory(await world(), { ...PLAN, deployment });
      return list.find(({ name }) => name === "controller-token")?.changes ?? "";
    },
    `You make the new token in the project of your servers on demand and set ${VARIABLE} to it;`,
  ],
  [
    "drift with nothing else there",
    () => poolProjectDrift({ status: "ok", place: poolPlace("hetzner") }, ""),
    "The pool's project holds nothing outside this app's pool.",
  ],
  [
    "drift with something else there",
    () =>
      poolProjectDrift({ status: "failed", detail: OUTSIDE, place: poolPlace("hetzner") }, "")
        .difference?.detail,
    "Remove the foreign resource(s) from the pool project or rotate the token with `opscrew rotate controller-token`.",
  ],
  [
    "status that reads app",
    () => status({ stdout: "==opscrew-controllers:paused\n" }),
    STATUS_ALERT,
  ],
  ["status of an app that answers with an error", () => status({ exitCode: 1 }), STATUS_ALERT],
  [
    "status of an app that can't be asked",
    () => status(new OpsCrewError("COMMAND_FAILED", "no answer")),
    STATUS_ALERT,
  ],
  [
    "status without app",
    async () => {
      const pool = new FakeServerPool([]);
      pool.probed = { ok: false, reason: OUTSIDE };
      const { lines } = await unreadPoolReport(await world(), PLAN, { pool: pool.open });
      return lines.join("\n");
    },
    STATUS_ALERT,
  ],
  [
    "design's summary",
    () => autoscaleDesignLines(PLAN).join("\n"),
    "The token of the pool's own project at your provider is on `app` too,",
  ],
  [
    "the approval of a new token",
    async () => {
      const handler = new ScriptedApprovalHandler(() => false);
      const deps = await createTestPhaseDeps({ env: ENV, approvalHandler: handler });
      await writePoolRecord(deps.paths, POOL_RECORD);
      await rotateAutoscaleControllerToken(deps, PLAN, {
        command: "opscrew rotate controller-token",
        phase: "provision",
        remote: shell({ stdout: "==opscrew-pool:program\n==opscrew-pool:end\n" }),
        pool: new FakeServerPool([]).open,
      }).catch(() => undefined);
      return handler.requests[0]?.details ?? "";
    },
    "up to that project's or account's own limits and beyond your monthlyBudgetCap.",
  ],
];

afterEach(() => {
  delete texts.hetzner;
});

describe("what holds a pool's servers alone", () => {
  it("is a project unless the provider's declaration calls it something else", () => {
    expect(poolPlace("hetzner")).toBe("project");
    expect(aPoolPlace("hetzner")).toBe("a project");
    // A record that can't be read names no provider.
    expect(poolPlace(undefined)).toBe("project");
    expect(aPoolPlace(undefined)).toBe("a project");
    texts.hetzner = { place: "data centre" };
    expect(poolPlace("hetzner")).toBe("data centre");
    expect(aPoolPlace("hetzner")).toBe("a data centre");
    texts.hetzner = { place: "account" };
    expect(poolPlace("hetzner")).toBe("account");
    expect(aPoolPlace("hetzner")).toBe("an account");
    texts.hetzner = { place: "organization" };
    expect(aPoolPlace("hetzner")).toBe("an organization");
  });

  it.each(TEXTS)("%s: Hetzner's text is what it was", async (_what, text, ours) => {
    expect(await said(text)).toContain(ours);
  });

  it.each(TEXTS)("%s: says a declared place, and no project", async (_what, text, ours) => {
    texts.hetzner = { place: "data centre" };
    const read = await said(text);
    expect(read).toContain(ours.replaceAll("project", "data centre"));
    // The console's address is Hetzner's own.
    expect(read.replaceAll(consoleUrl, "")).not.toMatch(/\bprojects?\b/i);
  });

  it.each(TEXTS)("%s: renders clean English for place 'account'", async (_what, text, ours) => {
    texts.hetzner = { place: "account" };
    const read = await said(text);
    const expected = ours
      .replaceAll("a project", "an account")
      .replaceAll("that project's or account's", "that account's")
      .replaceAll("project", "account");
    expect(read).toContain(expected);
    expect(read).not.toMatch(/\ba account\b/i);
    expect(read).not.toContain("account's or account's");
    expect(read.replaceAll(consoleUrl, "")).not.toMatch(/\bprojects?\b/i);
  });

  it("says how to make it as the provider's declaration does", async () => {
    const setup =
      "Make a sub-account for them alone, with no permission of its own. Give it a token that ends after a year.";
    texts.hetzner = { place: "sub-account", setup };
    expect(missingPoolCredential(PLAN, await accessOf(), COMMAND).hint).toBe(
      `Open Hetzner Cloud's console (${consoleUrl}). ${setup} Set ${VARIABLE} to it and run \`${COMMAND}\` again. The token OpsCrew uses for your other servers can't be this one: whoever gets into app could use it on them.`,
    );
  });
});
