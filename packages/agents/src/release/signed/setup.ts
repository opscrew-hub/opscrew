/**
 * Signed releases on the app's server (`environment.signedReleases`, feature 123, ADR 0048): set up by
 * `opscrew provision`, changed by it or by `opscrew release keys`, and taken off again. What the server
 * may take for a release is only ever changed by a host plan approved by its hash, and every step is found
 * done by the next run, so a run that stopped goes on.
 */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type HostPlan,
  keyFingerprint,
  needsNewDeployment,
  planSignedReleases,
  planSignedReleasesRemoval,
  readSignedReleases,
  type SignedReleasesLook,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PhaseName, RemoteExec } from "@opscrew/contracts";
import {
  errorText,
  listText,
  OpsCrewError,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import {
  IMAGES,
  SIGNED_RELEASE_SCRIPT,
  SIGNED_RELEASE_UNITS,
  signedReleaseFiles,
  signedReleaseState,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, type SigningKey, signingKeyBody } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../../context";
import { notedPipelineKey } from "../../provision/off-pipeline-key";
import type { ServerSecretsServices } from "../../provision/server-secrets";
import type { ProvisionServices } from "../../provision/types";
import { readValidJson } from "../../shared/files";
import {
  applyApprovedHostPlan,
  approveHostPlan,
  boundHostAdapter,
  type HostPlanStep,
} from "../../shared/host-plan";
import { loginShell } from "../../shared/servers";
import { hostKeyFingerprint } from "../../shared/wait";
import { deployShell } from "../../status/certificates";
import { buildInputs } from "../build/values";
import { harmless } from "../show";
import {
  type PinnedHost,
  pinnedHost,
  type RepositoryHost,
  repositoryAddress,
  repositoryHost,
} from "./repository";
import { needsTouch, type TestSignature, testSignature } from "./signing-key";
import { buildValuesText } from "./values";

/** What reaches the server and the Git host: tests give fakes. */
export type SignedReleasesServices = Pick<ProvisionServices, "gitPlatform" | "remote" | "sleep"> &
  Pick<ServerSecretsServices, "host" | "randomBytes">;

export interface SignedReleasesInput {
  services?: SignedReleasesServices | undefined;
  phase: PhaseName;
  /** The command that applies the plan, with the environment's flags. */
  command: string;
  planOnly?: boolean | undefined;
  /**
   * Writes the plan with its record of the signed releases, once the change is approved and before the
   * server has any of it, so that a run that stops leaves nothing there that no plan knows of.
   */
  record?: ((plan: DeployPlan) => Promise<void>) | undefined;
}

export interface SignedReleasesOutcome {
  /** The plan with what it records of the signed releases (`deployment.signedReleases`). */
  plan: DeployPlan;
  /** The host plan's hash, and its approval when it changed something. */
  hash?: string;
  approval?: ApprovalRecord;
}

const appOf = (plan: DeployPlan) => plan.app.name;

/** The read key's title at the Git host, by which OpsCrew finds it again. */
export const readKeyTitle = (plan: DeployPlan): string =>
  `OpsCrew: the server of ${appOf(plan)} (${plan.environment?.name ?? "prod"}) reads signed releases`;

// ---- The id of a deployment whose plan isn't applied yet ------------------------------------------

const PendingSchema = z.strictObject({ id: z.string().regex(/^[a-z0-9]{16,64}$/) });
const pendingFile = (deps: Pick<PhaseDeps, "paths">) =>
  join(deps.paths.files.plansDir, "signed-releases.json");

const LETTERS = "abcdefghijklmnopqrstuvwxyz234567";

/** A new deployment's id, which waits on this computer, so that the same plan keeps its hash. */
async function pendingId(
  deps: Pick<PhaseDeps, "paths">,
  services: SignedReleasesServices | undefined,
): Promise<string> {
  const kept = await readValidJson(pendingFile(deps), PendingSchema);
  if (kept !== undefined) return kept.id;
  const bytes = (services?.randomBytes ?? randomBytes)(26);
  const id = [...bytes].map((byte) => LETTERS[byte % LETTERS.length]).join("");
  await writeFileAtomic(pendingFile(deps), `${JSON.stringify({ id })}\n`);
  return id;
}

// ---- The server ------------------------------------------------------------------------------------

interface Server {
  remote: RemoteExec;
  look: SignedReleasesLook;
}

/** Connects with the login that may become root, and looks. */
export async function signedReleasesServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: SignedReleasesServices | undefined,
): Promise<Server> {
  const { remote } = await loginShell(deps, plan, APP_SERVER, services ?? {});
  return { remote, look: await lookAgain(deps, plan, remote) };
}

const lookAgain = (deps: PhaseDeps, plan: DeployPlan, remote: RemoteExec) =>
  readSignedReleases(remote, appOf(plan), {
    rootImage: IMAGES.caddy.ref,
    now: () => deps.clock.now(),
  });

/** Shows the host plan, asks for its approval and, after `approved`, applies it. */
async function change(
  deps: PhaseDeps,
  { remote }: Pick<Server, "remote">,
  hostPlan: HostPlan,
  input: SignedReleasesInput,
  words: Pick<HostPlanStep, "title" | "intro" | "upToDate" | "applying">,
  approved: () => Promise<void> = async () => {},
) {
  const host = boundHostAdapter(input.services?.host);
  const step: HostPlanStep = {
    ...words,
    plan: hostPlan,
    remote,
    apply: (to, applied, options) =>
      host.apply(to, applied, { ...options, rootImage: IMAGES.caddy.ref }),
    // Nothing of SSH or the firewall changes.
    verifyLogin: async () => true,
    server: "the server",
    planOf: "the app's signed releases",
    command: input.command,
    phase: input.phase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
  };
  const approval = await approveHostPlan(deps, step);
  if (approval.approval !== undefined) await approved();
  return applyApprovedHostPlan(deps, step, approval);
}

// ---- The repository --------------------------------------------------------------------------------

interface Repository {
  url: string;
  knownHosts: string[];
  fingerprints: string[];
  from: PinnedHost["from"];
}

/** The repository as it was last approved, which a change of the keys keeps: the host may be off. */
function approvedRepository({ deployment }: DeployPlan): Repository | undefined {
  if (deployment.signedReleases === undefined) return undefined;
  const { repository: url, knownHosts } = deployment.signedReleases;
  return {
    url,
    knownHosts,
    fingerprints: knownHosts.map((line) => hostKeyFingerprint(line.split(" ")[2] ?? "")),
    from: "approved",
  };
}

async function repositoryAtHost(
  deps: PhaseDeps,
  host: RepositoryHost,
  approved: Repository | undefined,
): Promise<Repository> {
  const address = await repositoryAddress(host);
  const { lines, fingerprints, from } = await pinnedHost(
    deps,
    address,
    approved?.knownHosts.join("\n"),
  );
  return { url: address.url, knownHosts: lines, fingerprints, from };
}

// ---- The plan --------------------------------------------------------------------------------------

/** What the approval says of the test signature (FR-12314). */
function testedText(
  tested: TestSignature | undefined,
  keys: readonly SigningKey[],
  added: readonly SigningKey[],
): string[] {
  const untried = added.filter(({ name }) => name !== tested?.name).map(({ name }) => name);
  const soft = keys.filter(({ publicKey }) => !needsTouch(publicKey)).map(({ name }) => name);
  return [
    ...(tested?.name === undefined
      ? []
      : [
          `A test signature that Git made here with the key ${tested.name} passed the check that the server makes.`,
        ]),
    ...(untried.length === 0
      ? []
      : [
          `Not tried from this computer: ${listText(untried)}. Whoever has ${untried.length === 1 ? "it" : "them"} sees with the first release whether it works.`,
        ]),
    ...(added.length === 0 || soft.length === 0
      ? []
      : [
          `${listText(soft)} ${soft.length === 1 ? "needs" : "need"} no touch: a program that takes over the computer with the key can sign a release. A security key (\`ssh-keygen -t ed25519-sk\`) asks for a touch each time.`,
        ]),
  ];
}

/**
 * The test signature before a plan that lets new keys release. An installation needs one that passes; a
 * change of the keys says when there is none, since the key that is added may be another person's.
 */
async function tryKeys(
  deps: PhaseDeps,
  keys: readonly SigningKey[],
  fresh: boolean,
): Promise<TestSignature | undefined> {
  let tested: TestSignature;
  try {
    tested = await testSignature(deps, keys);
  } catch (error) {
    if (fresh || !(error instanceof OpsCrewError)) throw error;
    return undefined;
  }
  if (tested.name !== undefined || !fresh) return tested;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Git on this computer signs with the key ${tested.fingerprint}, which isn't one of the plan's (${listText(keys.map(({ name }) => name))}). The signed releases are set up only once a test signature passed. Nothing was changed.`,
    {
      hint: `Add it to environment.signedReleases.keys in the plan (\`opscrew release keys --add <name>\` does that), or sign with one that is there: \`git config user.signingkey <its .pub file>\`.`,
    },
  );
}

/** The key that the old pipeline had, as the app's server notes it. */
export async function pipelineKeys(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: SignedReleasesServices | undefined,
): Promise<string[]> {
  const shell = await deployShell(deps, plan, services ?? {});
  const noted = shell === undefined ? undefined : await notedPipelineKey(plan, shell);
  return noted === undefined ? [] : [noted];
}

/** The one key that may open the login deploy. */
async function deployKeyFingerprint(deps: Pick<PhaseDeps, "paths">): Promise<string> {
  const key = await readTextIfExists(deps.paths.files.deployKeyPub);
  if (key !== undefined) return keyFingerprint(key);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "This computer doesn't have the app's deploy key, so it can't tell which keys belong on the server. Nothing was changed.",
    {
      hint: "Run this on the computer that set the server up, or `opscrew secrets restore` here first.",
    },
  );
}

/**
 * Sets up the signed releases of `plan`, or brings the server in line with it; nothing for a plan without
 * the setting. Asks for one approval, of the host plan, which also names the key that OpsCrew then adds at
 * the Git host. With `host: "approved"` the repository and the Git host's key stay as they were last
 * approved, and the Git host isn't asked anything.
 * @throws OpsCrewError `PHASE_PRECONDITION` while the server shows a way around the signatures, without a
 * test signature that passes, or with `host: "approved"` where nothing is set up; `APPROVAL_REFUSED`.
 */
export async function ensureSignedReleases(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: SignedReleasesInput & { host: "ask" | "approved" },
): Promise<SignedReleasesOutcome> {
  const signed = plan.environment?.signedReleases;
  if (signed === undefined) return { plan };
  const app = appOf(plan);
  const host = input.host === "ask" ? await repositoryHost(deps, plan, input.services) : undefined;
  if (host !== undefined && host.client.addReadKey === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't add a read-only key on ${host.platform.displayName}, so the app's server can't read the repository. Nothing was changed.`,
      {
        hint: "Remove environment.signedReleases from the plan and release with `opscrew release`.",
      },
    );
  }
  deps.reporter.step(
    "Looking at the signed releases on the app's server, and who can log in there",
  );
  const server = await signedReleasesServer(deps, plan, input.services);
  const { look } = server;
  const fresh = needsNewDeployment(look);
  const approved = approvedRepository(plan);
  if (host === undefined && (fresh || approved === undefined)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The signed releases aren't set up on ${app}'s server yet, or what is there is broken. Nothing was changed.`,
      { hint: "Run `opscrew provision` for this environment: it sets them up." },
    );
  }
  const repository =
    host === undefined ? (approved as Repository) : await repositoryAtHost(deps, host, approved);

  const installed = look.texts.allowedSigners ?? "";
  const added = signed.keys.filter(
    ({ publicKey }) => fresh || !installed.includes(` ${signingKeyBody(publicKey)}\n`),
  );
  const tested = added.length === 0 ? undefined : await tryKeys(deps, signed.keys, fresh);

  const id =
    fresh || look.deployment === undefined
      ? await pendingId(deps, input.services)
      : look.deployment;
  const files = signedReleaseFiles(plan, {
    repository: repository.url,
    knownHosts: repository.knownHosts,
    deployment: id,
  });
  const oldKeys = await pipelineKeys(deps, plan, input.services);
  const hostPlan = planSignedReleases(
    {
      app,
      texts: {
        program: SIGNED_RELEASE_SCRIPT,
        service: SIGNED_RELEASE_UNITS["opscrew-signed-release@.service"] as string,
        timer: SIGNED_RELEASE_UNITS["opscrew-signed-release@.timer"] as string,
        allowedSigners: files.allowed_signers,
        knownHosts: files.known_hosts,
        settings: files.settings,
        buildValues: buildValuesText(await buildInputs(deps, plan, "server")),
      },
      deployment: id,
      keys: signed.keys.map(({ name, publicKey }) => ({
        name,
        fingerprint: keyFingerprint(publicKey),
        touch: needsTouch(publicKey),
      })),
      repository: repository.url,
      hostKeys: repository.fingerprints,
      deployKey: await deployKeyFingerprint(deps),
      oldKeys,
    },
    look,
  );
  const recorded: DeployPlan = {
    ...plan,
    deployment: {
      ...plan.deployment,
      signedReleases: { id, repository: repository.url, knownHosts: repository.knownHosts },
    },
  };
  const words = {
    title: fresh
      ? "Let the app's server release what you sign"
      : "Change who can release to the app's server, or how it does",
    intro: [
      ...(host === undefined || (!fresh && look.readKey !== undefined)
        ? []
        : [
            `After this plan, OpsCrew adds the key that the server makes to ${host.remote.fullPath} on ${host.platform.displayName} as a deploy key that can only read: "${readKeyTitle(plan)}".`,
          ]),
      ...(repository.from === "scan"
        ? [
            `This computer sees the SSH host key of the Git host for the first time: compare ${listText(repository.fingerprints)} with the one the host publishes before you approve. With a false one nobody could start a release, but the server would read nothing new.`,
          ]
        : []),
      ...testedText(tested, signed.keys, added),
    ],
    upToDate: "The signed releases on the server are as the plan says.",
    applying: "Setting up the signed releases on the app's server",
  };
  const outcome = await change(deps, server, hostPlan, input, words, async () =>
    input.record?.(recorded),
  );
  if (input.planOnly === true) return { plan, hash: outcome.hash };
  await rm(pendingFile(deps), { force: true });
  if (host !== undefined) await addReadKey(deps, recorded, host, server, input, outcome.applied);
  return {
    plan: recorded,
    hash: outcome.hash,
    ...(outcome.approval === undefined ? {} : { approval: outcome.approval }),
  };
}

// ---- The key that reads the repository --------------------------------------------------------------

const bodyOf = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(" ");

const auditKey = (deps: PhaseDeps, phase: PhaseName, target: string, action: string) =>
  deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action,
    phase,
    target,
    decision: "approved",
  });

/**
 * Lets the server's own key read the repository, removes the one of a server before it, and waits for the
 * server's first look when something changed.
 */
async function addReadKey(
  deps: PhaseDeps,
  plan: DeployPlan,
  { platform, remote, client }: RepositoryHost,
  server: Server,
  { phase, services, command }: SignedReleasesInput,
  applied: boolean,
): Promise<void> {
  const { readKey } = applied ? await lookAgain(deps, plan, server.remote) : server.look;
  if (readKey === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew couldn't read the public half of the key that the server made for the repository. The server takes no release until it can read it.",
      { hint: `Run \`${command}\` again: it goes on from there.` },
    );
  }
  const title = readKeyTitle(plan);
  let keys = [];
  try {
    keys = (await client.deployKeys?.(remote)) ?? [];
    const here = keys.some(({ key, readOnly }) => readOnly && bodyOf(key) === bodyOf(readKey));
    if (!here) {
      await client.addReadKey?.(remote, { title, publicKey: readKey });
      await auditKey(deps, phase, remote.fullPath, `add read-only deploy key ${title}`);
      deps.reporter.success(
        `The server's key can read ${remote.fullPath} on ${platform.displayName} now, and nothing else.`,
      );
    }
    for (const key of keys) {
      if (key.title !== title || bodyOf(key.key) === bodyOf(readKey)) continue;
      await client.removeDeployKey?.(remote, key.id);
      await auditKey(deps, phase, remote.fullPath, `remove read-only deploy key ${key.id}`);
      deps.reporter.info("Removed the key of the server before this one from the repository.");
    }
    if (here && !applied) return;
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    throw new OpsCrewError(
      error.code,
      `${error.message} The signed releases are set up on the server, but it can't read the repository yet, so it releases nothing.`,
      {
        hint: `${error.hint === undefined ? "" : `${error.hint} `}\`${command}\` goes on from there.`,
        cause: error,
      },
    );
  }
  await waitForLook(deps, plan, server.remote, services?.sleep);
}

const LOOK_EVERY_MS = 5_000;
/** The timer starts the program each minute, and a look may take a while. */
const LOOKS = 30;
const LOOKED = /^(\S+Z) (.+)$/;

/** Waits until the server has looked at the repository once more, and says how that went. */
async function waitForLook(
  deps: PhaseDeps,
  plan: DeployPlan,
  remote: RemoteExec,
  sleep: ((ms: number) => Promise<void>) | undefined,
): Promise<void> {
  const wait = sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const command = `date -u +%Y-%m-%dT%H:%M:%SZ; cat ${signedReleaseState(appOf(plan))}/looked 2>/dev/null`;
  deps.reporter.step("Waiting for the server to look at the repository, which it does each minute");
  let since: string | undefined;
  for (let at = 0; at < LOOKS; at++) {
    const { stdout } = await remote.run(command, { timeoutMs: 30_000 });
    const [now = "", line = ""] = stdout.split("\n");
    since ??= now;
    const [, when = "", text = ""] = LOOKED.exec(line) ?? [];
    if (when > since) {
      // The program's own words; it says so when it couldn't read the repository.
      if (text.startsWith("Nothing new") || text.startsWith("Release ")) {
        deps.reporter.success(`The server read the repository: ${harmless(text)}`);
      } else deps.reporter.warn(`The server looked at the repository: ${harmless(text)}`);
      return;
    }
    await wait(LOOK_EVERY_MS);
  }
  deps.reporter.warn(
    `The server didn't look at the repository within ${(LOOKS * LOOK_EVERY_MS) / 60_000} minutes. On the server, \`systemctl status opscrew-signed-release@${appOf(plan)}.timer\` says why.`,
  );
}

/**
 * Takes the read keys of `plan`'s server off the repository. What the Git host doesn't do now is warned of
 * and isn't an error: the server's half is gone.
 * @returns whether none is left.
 */
export async function removeReadKeys(
  deps: PhaseDeps,
  plan: DeployPlan,
  { phase, services }: Pick<SignedReleasesInput, "phase" | "services">,
  {
    readKey,
    last = false,
  }: {
    /** The public half that the server had, for a key that somebody renamed at the host. */
    readKey?: string | undefined;
    /** No later command tries again: the app is removed. */
    last?: boolean;
  } = {},
): Promise<boolean> {
  const title = readKeyTitle(plan);
  try {
    const { remote, client } = await repositoryHost(deps, plan, services);
    for (const key of (await client.deployKeys?.(remote)) ?? []) {
      const ours = readKey !== undefined && bodyOf(key.key) === bodyOf(readKey);
      if (!ours && key.title !== title) continue;
      await client.removeDeployKey?.(remote, key.id);
      await auditKey(deps, phase, remote.fullPath, `remove read-only deploy key ${key.id}`);
      deps.reporter.success(`Removed the server's read-only key from ${remote.fullPath}.`);
    }
    return true;
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `The server's read-only key may still be at the Git host (${errorText(error).replace(/\.$/, "")}). Its private half is deleted, so it opens nothing. ${last ? "Delete" : "`opscrew provision` removes it, or delete"} the deploy key "${title}" there yourself.`,
      ),
    );
    return false;
  }
}

// ---- Turning it off --------------------------------------------------------------------------------

/**
 * Takes the signed releases off the server and the repository when `plan` no longer has the setting and
 * still records them. The running version stays, and `opscrew release` works on.
 * @throws OpsCrewError `APPROVAL_REFUSED`; the server still releases what the old keys sign.
 */
export async function endSignedReleases(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: SignedReleasesInput,
): Promise<SignedReleasesOutcome> {
  if (plan.environment?.signedReleases !== undefined) return { plan };
  if (plan.deployment.signedReleases === undefined) return { plan };
  const server = await signedReleasesServer(deps, plan, input.services);
  const outcome = await change(
    deps,
    server,
    planSignedReleasesRemoval(appOf(plan), server.look),
    input,
    {
      title: "Stop releasing what is signed to the app's server",
      intro: [
        `The server's key for the repository goes at the Git host too ("${readKeyTitle(plan)}").`,
      ],
      upToDate: "Nothing of the signed releases is on the server.",
      applying: "Taking the signed releases off the app's server",
    },
    async () => input.record?.(plan),
  );
  if (input.planOnly === true) return { plan, hash: outcome.hash };
  await rm(pendingFile(deps), { force: true });
  const approved = {
    hash: outcome.hash,
    ...(outcome.approval === undefined ? {} : { approval: outcome.approval }),
  };
  // Kept in the plan while a key may be left at the Git host: the next provision tries again.
  if (!(await removeReadKeys(deps, plan, input, { readKey: server.look.readKey })))
    return { plan, ...approved };
  const { signedReleases: _ended, ...deployment } = plan.deployment;
  return { plan: { ...plan, deployment }, ...approved };
}
