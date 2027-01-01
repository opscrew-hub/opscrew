import {
  appDirs,
  hostPlanHash,
  isTuningStep,
  linuxGsmHomeDir,
  otherActiveApps,
  planTeardown,
} from "@opscrew/connector-ssh-host";
import { listText, plural } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { serverData } from "../../destroy/checks";
import { confirmDeletion } from "../../destroy/deletion";
import {
  applyHostPlanApproved,
  appSnapshots,
  type OwnHost,
  offsiteCopiesStay,
  sharedServerStays,
} from "../../destroy/own";
import { project } from "../../destroy/servers";
import type { DestroyPreview } from "../../destroy/types";
import { requireNoForeignPreviews } from "../../previews/host";
import { edgeSwitch, readEdgeOver } from "../../provision/origin-tls";
import {
  applyOwnHostPlan,
  connectSecondApp,
  type OwnServerRun,
  prepareOwnServer,
  secondAppAdapter,
  sharesOf,
} from "../../provision/own";
import type { ProvisionOptions, ProvisionServices } from "../../provision/types";
import { lazyRepository } from "../../runners";
import {
  adapterBlocked,
  approveAndApplyHostPlan,
  boundHostAdapter,
  type HostPlanOutcome,
  readOldOwnServer,
  readOwnServer,
  recordOldOwnServer,
  recordOwnServer,
  updateServerAddresses,
} from "../../shared";
import {
  connectAndInspectOwnServer,
  ownServerLoginCheck,
  requireOwnServerRecord,
} from "../../shared/own-server";
import { servesWeb } from "../../shares/first-app";
import { removedSiteLines } from "../../status/other-apps";
import { tuningByHand } from "../../tuning";
import { oldPrimaries, oldPrimaryLeftOut } from "../old-primary";
import type { MoveServer } from "../removal";
import { type MoveSession, recordNewServer } from "../session";
import { appliesNow, pendingStop } from "../steps";
import { sideTarget } from ".";
import { sshSide } from "./ssh";
import type { MoveSide, RunnerInstalled, SideStop } from "./types";

/** What an own side reaches the server with: the host adapter and logins (fakes in tests). */
export type OwnSideServices = Pick<
  ProvisionServices,
  "own" | "runnerGitHub" | "gitPlatform" | "askEncryptedKey"
>;

/** A new own side's choices from the command line (a script's `--host-key`, `--password-logins`). */
export type OwnSideOptions = Pick<ProvisionOptions, "hostKey" | "passwordLogins">;

/** Said wherever the app comes off a server the user owns. */
const SERVER_STAYS =
  "Your server itself stays: OpsCrew never deletes, rebuilds or reinstalls it, and leaves its own host settings (Docker, the deploy user, SSH and the firewall) as they are.";

/**
 * Forgets that a second app's own deploy key is on the `which` side's server (the `joined` of
 * `retarget.fromOwn` for the old side, of `own` for the new one) once its teardown finished:
 * nothing of the app, its key line included, is left there. With the server's facts this computer
 * never has the first app's key, so that side's login goes instead.
 */
async function forgetJoined(paths: MoveSession["deps"]["paths"], which: MoveServer): Promise<void> {
  const login = which === "old" ? await readOldOwnServer(paths) : await readOwnServer(paths);
  if (login?.joined !== true) return;
  if (login.shares !== undefined && "facts" in login.shares) {
    await (which === "old"
      ? updateServerAddresses(paths, ({ retarget, ...rest }) => {
          const { fromOwn: _gone, ...move } = retarget ?? {};
          return { ...rest, retarget: move };
        })
      : recordOwnServer(paths, undefined));
    return;
  }
  const { joined: _joined, ...rest } = login;
  await (which === "old" ? recordOldOwnServer(paths, rest) : recordOwnServer(paths, rest));
}

/**
 * A side that is a server the user owns (`which`: the old one or the new one), reached over SSH:
 * as `deploy` with the deploy key for the app, as the user's admin login for its host plans. The
 * new side's login is `.opscrew/server.json`'s `own`, the old side's `retarget.fromOwn`.
 * - `prepare` connects, inspects and refuses what provision refuses (another app's name or
 *   hostnames, another proxy shared with other apps, foreign previews, the wrong architecture…),
 *   then applies the own host plan by its hash, setting the app up beside any other apps;
 * - `deploy` waits for the app's health route and stops the edge, unless other apps share it;
 * - `remove` takes only the app off the server with a teardown host plan that deletes its data,
 *   after the typed app name, approved with `allowDestroy`. Never the undo host plan.
 *
 * Either side may be a second app on a server OpsCrew created for another app (`shares`, 030):
 * never the last app there, so the edge keeps running for the first app, and its removal is the
 * second-app teardown (its own parts and key lines only). The old side's logs in with the app's own
 * deploy key; the new side's prepare and removal log in as a second app's provision does
 * (`connectSecondApp`: the first app's deploy login until the app's own key is there).
 */
export function ownSide(
  which: MoveServer,
  services: OwnSideServices = {},
  options: OwnSideOptions = {},
): MoveSide {
  const login = which === "new" ? "own" : "fromOwn";
  const own = services.own ?? {};
  const ssh = sshSide({
    which,
    words: () => `your ${which} server`,
    login: async (session) => {
      const connection = await requireOwnServerRecord(session.deps.paths, login);
      return { host: connection.host, port: connection.port };
    },
    sharedEdge: true,
    // The server's record names the app that turned the monitoring stack on.
    ownsMonitoring: async (session) => {
      const { facts } = await connectAndInspectOwnServer(session.deps, {
        services: { ...own, host: boundHostAdapter(own.host) },
        phase: "retarget",
        login,
        detail: "whose the monitoring stack is",
      });
      return facts.record?.addons?.monitoring === session.plan.app.name;
    },
  });
  return {
    kind: "own",
    ...ssh,
    prepare: (session) => prepare(session, services, options),
    ...(which === "new"
      ? {
          installRunner: (session: MoveSession, before: () => Promise<void>) =>
            installRunner(session, services, options, before),
        }
      : {}),
    remove: (session, confirm) => remove(session, which, services, confirm),
  };
}

/** The new server connected, inspected and checked as provision does it, before any change. */
function connect(
  session: MoveSession,
  services: OwnSideServices,
  options: OwnSideOptions,
  runnerLater = false,
): Promise<OwnServerRun> {
  const { deps, plan, command } = session;
  return prepareOwnServer(deps, {
    plan,
    options,
    services: {
      ...services,
      ...(session.services.cloudflare !== undefined
        ? { cloudflare: session.services.cloudflare }
        : {}),
    },
    deployPublicKey: session.deployKey.publicKeyOpenSsh,
    deployKeyFile: session.deployKey.privateKeyFile,
    phase: "retarget",
    command,
    placesServices: true,
    runnerLater,
  });
}

/** The new server's host plan, shown and approved by its hash, or with `planOnly` only shown. */
function applyHere(
  session: MoveSession,
  run: OwnServerRun,
  options: OwnSideOptions,
  planOnly: boolean,
): Promise<HostPlanOutcome> {
  return applyOwnHostPlan(session.deps, run, {
    plan: session.plan,
    outputs: {},
    deployPublicKey: session.deployKey.publicKeyOpenSsh,
    ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
    phase: "retarget",
    command: session.command,
    planOnly,
    shown: (hash) => {
      if (session.approve === hash) session.approve = undefined;
    },
  });
}

/** The app's runner on the user's own new server: the same host plan again, now with the runner. */
async function installRunner(
  session: MoveSession,
  services: OwnSideServices,
  options: OwnSideOptions,
  before: () => Promise<void>,
): Promise<RunnerInstalled> {
  const run = await connect(session, services, options);
  // A script sees the plan first, and goes on only when `--approve` names it: no label moves before.
  if (!session.deps.interactive) {
    const given = session.approve;
    const shown = await applyHere(session, run, options, true);
    if (shown.plan.steps.some((step) => step.state === "change") && shown.hash !== given) {
      return { stop: pendingStop(session, shown.hash) };
    }
    // Only looked at so far: the hash is used up when the plan is applied below.
    session.approve = given;
  }
  await before();
  const { steps } = await applyHere(session, run, options, false);
  return { newKey: steps.includes("runner-sops") };
}

/**
 * Step `created` on a server the user owns: connected (pinned host key) and inspected, checked as
 * provision checks it before any change, then the own host plan, shown and approved by its hash
 * (`host-apply`). A script stops with the hash. The server's public address becomes the move's new
 * address. The app's runner is not in this host plan: it could take a push before the move's marker
 * is there ({@link installRunner}, #774).
 */
async function prepare(
  session: MoveSession,
  services: OwnSideServices,
  options: OwnSideOptions,
): Promise<SideStop> {
  const { deps, plan, command } = session;
  const run = await connect(session, services, options, true);
  await requireNoForeignPreviews(deps.paths, plan, run.facts, command);
  // The proxy every OpsCrew app on the server shares: another one is refused while others are there.
  const others = otherActiveApps(run.facts.apps, plan.app.name).map((record) => record.app);
  // An app without a website shares none of it (108).
  const edgeNote = servesWeb(plan)
    ? edgeSwitch(plan, await readEdgeOver(deps, run.session.remote, plan.app.name), others)
    : undefined;
  if (edgeNote !== undefined) deps.reporter.warn(edgeNote);

  // A script without `--approve` only sees the plan; `--approve` naming it is used up here.
  const planOnly = !deps.interactive && session.approve === undefined;
  const outcome = await applyHere(session, run, options, planOnly);
  if (planOnly && outcome.plan.steps.some((step) => step.state === "change")) {
    return pendingStop(session, outcome.hash);
  }
  // Public mode always has the address DNS points to (prepareOwnServer stops without one). It goes
  // to OpsCrew's local state, beside the old side's set-aside login.
  if (run.address !== undefined) {
    await recordNewServer(session, run.address);
  }
  return undefined;
}

/**
 * `--finish` (the old side) and `--abort` (the new side) on a server the user owns: the teardown
 * host plan of the app with its data, after the typed app name, approved by its hash with
 * `allowDestroy`. Only the app's own parts go (with the last OpsCrew app on the server, the shared
 * edge too); the server and OpsCrew's host settings stay. A script stops with the hash. A second
 * app's side goes with the second-app teardown, as its destroy does; once that finished, its login
 * is no longer joined (with the server's facts, the login goes). A later `--finish` then finds
 * nothing left without logging in; the new side, at `--abort`, logs in with the first app's deploy
 * login again and finds nothing left there.
 */
async function remove(
  session: MoveSession,
  which: MoveServer,
  services: OwnSideServices,
  confirm: (preview: DestroyPreview) => Promise<boolean>,
): Promise<SideStop> {
  const { deps, plan, command } = session;
  const app = plan.app.name;
  const shares = sharesOf({ target: sideTarget(session, which) });
  // A second app's server is the first app's.
  const words = shares === undefined ? `your ${which} server` : `the server of "${shares.app}"`;
  if (
    shares !== undefined &&
    which === "old" &&
    (await readOldOwnServer(deps.paths))?.joined !== true
  ) {
    deps.reporter.info(`Nothing of ${app} is left on ${words}.`);
    return undefined;
  }
  const own = services.own ?? {};
  // A second app's deploy login reads the records and writes its own as root through Docker.
  const adapter = shares === undefined ? boundHostAdapter(own.host) : secondAppAdapter(own.host);
  const { session: ssh, facts } =
    shares !== undefined && which === "new"
      ? await connectSecondApp(deps, plan, {
          services: { ...own, host: adapter },
          phase: "retarget",
        })
      : await connectAndInspectOwnServer(deps, {
          services: { ...own, host: adapter },
          phase: "retarget",
          login: which === "new" ? "own" : "fromOwn",
        });
  const teardown = planTeardown(
    facts,
    {
      deleteData: true,
      // The move copies the app's data folders only: a LinuxGSM game's files stay where they are.
      keepGameFiles: true,
      app,
      projectId: deps.paths.projectId,
      ...(await project(deps)),
      // A second app is never the last one, and removes only its own key lines.
      ...(shares === undefined
        ? {}
        : {
            shares: true as const,
            image: IMAGES.busybox.ref,
            deployKey: session.deployKey.publicKeyOpenSsh,
            firstApp: shares.app,
          }),
    },
    command,
  );
  const blocked = teardown.steps.filter((step) => step.state === "blocked");
  if (teardown.findings.length > 0 || blocked.length > 0) {
    throw adapterBlocked({
      cannot: `OpsCrew cannot remove ${app} from ${words}`,
      nothing: "changed nothing there",
      findings: teardown.findings,
      blocked,
      fallbackHint: `Fix what blocks these steps on the server, then run \`${command}\` again.`,
    });
  }
  // Read before the removal forgets the first app: what its plan still limits after it (108).
  const login = which === "old" ? readOldOwnServer : readOwnServer;
  const siteLeft =
    shares === undefined
      ? []
      : await removedSiteLines(
          deps,
          { ...plan, target: sideTarget(session, which) },
          facts,
          (await login(deps.paths))?.shares,
        );
  const changes = teardown.steps.filter((step) => step.state === "change");
  // The plan points, or will point, at the other side, so no command puts these back here.
  for (const step of teardown.steps) {
    if (isTuningStep(step) && step.params.keep === true) {
      deps.reporter.warn(`${step.reason} ${tuningByHand(app)}`);
    }
  }
  if (changes.length === 0) {
    deps.reporter.info(`Nothing of ${app} is left on ${words}.`);
    return undefined;
  }
  // Its snapshots there (D17) go with it: the teardown deletes its data.
  const snapshots = appSnapshots(facts, app);
  const data = [
    ...serverData(plan),
    `what it stored in ${appDirs(app).data} and in its volumes`,
    ...(snapshots === undefined ? [] : [`its snapshots in ${snapshots}`]),
  ];
  // The teardown stops a LinuxGSM game server there but keeps its files (`keepGameFiles`).
  const gameFiles = facts.linuxGsm?.some((item) => item.app === app && item.home) === true;
  const gameKept = gameFiles
    ? ` The game server's files in ${linuxGsmHomeDir(app)} stay there: the move does not copy them.`
    : "";
  // A server left in a second move never had the old primary.
  const primaries = oldPrimaries(plan).filter(({ name }) =>
    facts.containers.some((one) => one.project === app && one.name === `${app}-${name}-1`),
  );
  const copied =
    plan.retarget?.lost === undefined
      ? `The move copied it to the new side${oldPrimaryLeftOut(primaries)}, where the app runs now`
      : "The server counted as lost, so the move copied none of it: copy what you still need off it first";
  const dataWarning =
    which === "old"
      ? `Removing the app from ${words} deletes its data there: ${listText(data)}.${offsiteCopiesStay(plan)} ${copied}${shares === undefined ? "; OpsCrew takes no snapshot of your own server" : ""}.${gameKept}`
      : `Removing the app from ${words} deletes its data there: ${listText(data)}.${offsiteCopiesStay(plan)} ${session.gaveUp === undefined ? "That is the move's copy; the app and its data stay on the old side." : "That is what the move had copied; the old side is lost."}${gameKept}`;
  const hostSteps = changes.map((step) => step.title);
  deps.reporter.info(
    [`This removes ${app} from ${words}:`, ...hostSteps.map((title) => `  - ${title}`)].join("\n"),
  );
  deps.reporter.warn(dataWarning);
  await confirmDeletion(
    {
      deps,
      provider: "own",
      app,
      command,
      what: `removal of ${app} from ${words}`,
      phase: "retarget",
    },
    {
      name: app,
      provider: "own",
      deleteProtection: false,
      resources: [],
      snapshot: false,
      dataWarning,
      hostSteps,
    },
    confirm,
  );

  const host: OwnHost = {
    session: ssh,
    apply: adapter.apply,
    verifyLogin:
      own.verifyLogin ??
      ownServerLoginCheck(deps, ssh, {
        deployKeyFile: session.deployKey.privateKeyFile,
        ...(own.homeDir !== undefined ? { homeDir: own.homeDir } : {}),
      }),
    repository: lazyRepository(deps, services),
  };
  const title = `Remove ${app} from ${words} with its data (${plural(changes.length, "change")})`;
  const intro = [
    `This removes ${app} from ${words}, including its data.`,
    dataWarning,
    shares === undefined ? SERVER_STAYS : sharedServerStays(shares.app),
  ];
  if (
    teardown.steps.some((step) => step.state === "change") &&
    !appliesNow(session, hostPlanHash(teardown))
  ) {
    // Shown and saved for `--approve <hash>`; the typed name comes with `--confirm`.
    const shown = await approveAndApplyHostPlan(deps, {
      plan: teardown,
      remote: ssh.remote,
      apply: host.apply,
      verifyLogin: host.verifyLogin,
      title,
      server: words,
      upToDate: `Nothing on ${words} needs to change.`,
      command,
      phase: "retarget",
      allowDestroy: true,
      confirmPhrase: app,
      intro,
      planOnly: true,
      secrets: async () => ({}),
    });
    return pendingStop(session, shown.hash, ["--confirm", app]);
  }
  const outcome = await applyHostPlanApproved(deps, host, teardown, {
    deployPlan: plan,
    name: app,
    title,
    intro,
    refused: `The removal of ${app} from ${words} was not approved, so nothing on it was changed.`,
    command,
  });
  if (shares !== undefined) await forgetJoined(deps.paths, which);
  deps.reporter.success(
    `Removed ${app} from ${words} (${plural(outcome.steps.length, "change")}).`,
  );
  for (const line of siteLeft) deps.reporter.info(line);
  return undefined;
}
