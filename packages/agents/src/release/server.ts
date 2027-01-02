/**
 * The app's server as `opscrew release` uses it (feature 123): what it has and runs, and the ways in.
 * Every connection is the deploy user's, over SSH with the pinned host key.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import { releaseFactsScript } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { notAlone } from "../design/no-runner";
import { NOTHING_CHANGED } from "../promote/shared";
import { appServerShell, connectionReach, type SshReach, serverLogin, sshArgs } from "../shared";
import { hostKeyFingerprint, keysFor, knownHostsName } from "../shared/wait";
import { harmless } from "./show";

/** Seconds between two signs of life on a connection that may be quiet for long. */
const KEEP_ALIVE_SECONDS = 15;

/** A connection to the app's server. */
export interface ReleaseServer {
  shell: RemoteExec;
  /** Where ssh connects, for the commands that aren't {@link shell}'s. */
  reach: SshReach;
  /** ssh's arguments for them, the login last. */
  ssh: string[];
  /** The fingerprints of the host key every connection asks for: which server this is. */
  hostKeys: string[];
}

/** Connects as the deploy user, as every deploy does. */
export async function releaseServer(deps: PhaseDeps, plan: DeployPlan): Promise<ReleaseServer> {
  const login = await serverLogin(deps, plan, APP_SERVER);
  const shell = await appServerShell(deps, plan, login, { keepAliveSeconds: KEEP_ALIVE_SECONDS });
  const { host, port } = (await connectionReach(deps, plan, APP_SERVER, login)) ?? login;
  deps.redactor.addName(host, "server-address");
  const ssh = sshArgs({
    host,
    port,
    keyFile: deps.paths.files.deployKey,
    knownHostsFile: deps.paths.files.knownHosts,
    keepAliveSeconds: KEEP_ALIVE_SECONDS,
  });
  const known = (await readTextIfExists(deps.paths.files.knownHosts)) ?? "";
  const hostKeys = keysFor(known, knownHostsName(host, port)).map((key) =>
    hostKeyFingerprint(key.split(" ")[1] ?? ""),
  );
  return { shell, reach: { host, port }, ssh, hostKeys: [...new Set(hostKeys)].sort() };
}

const yes = z
  .literal("yes")
  .optional()
  .transform((value) => value === "yes");
const megabytes = z.coerce.number().int().nonnegative().catch(0);
const commit = z.union([z.literal(""), z.string().regex(/^[0-9a-f]{40,64}$/)]).catch("");

const FactsSchema = z.object({
  folder: yes,
  git: yes,
  flock: yes,
  setsid: yes,
  buildx: yes,
  /** The other apps there. */
  others: z
    .string()
    .default("")
    .transform((names) => names.split(" ").filter((name) => name !== "")),
  /** Megabytes free. */
  memory: megabytes,
  disk: megabytes,
  /** The image the app's folder names; empty before the first release. */
  image: z.string().default(""),
  /** The commit its label says; empty when it has none. */
  running: commit.default(""),
  /** The last run there ({@link ReleaseFacts.run}). */
  runId: z
    .string()
    .regex(/^[a-z0-9]{8,64}$/)
    .optional()
    .catch(undefined),
  runCommit: commit.default(""),
  runBusy: yes.catch(false),
  runResult: z
    .string()
    .regex(/^\d{1,3}$/)
    .optional()
    .catch(undefined),
  runSeen: yes,
});

/** How a run on the server stands: `cut` when it stopped without leaving a result. */
export type RunState = "running" | "done" | "failed" | "cut";

/** The last release that ran on the server. */
export interface LastRun {
  id: string;
  commit: string;
  state: RunState;
  /** Somebody was shown how it ended. */
  seen: boolean;
}

/** What the server has and runs. */
export interface ReleaseFacts
  extends Omit<
    z.infer<typeof FactsSchema>,
    "runId" | "runCommit" | "runBusy" | "runResult" | "runSeen"
  > {
  run?: LastRun;
}

function runState(facts: { runBusy: boolean; runResult?: string | undefined }): RunState {
  if (facts.runResult !== undefined) return facts.runResult === "0" ? "done" : "failed";
  return facts.runBusy ? "running" : "cut";
}

/** Reads {@link ReleaseFacts}. */
export async function releaseFacts(server: ReleaseServer, plan: DeployPlan): Promise<ReleaseFacts> {
  const result = await server.shell.run(releaseFactsScript(plan), { timeoutMs: 120_000 });
  if (result.exitCode !== 0) {
    const reason = harmless(result.stderr.trim().split("\n").at(-1) ?? "");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read what the app's server runs${reason === "" ? "" : `: ${reason}`}.`,
      { hint: "Check that the server answers (`opscrew status`), then try again." },
    );
  }
  const entries = result.stdout.split("\n").flatMap((line) => {
    const at = line.indexOf("=");
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()] as const] : [];
  });
  const { runId, runCommit, runBusy, runResult, runSeen, ...facts } = FactsSchema.parse(
    Object.fromEntries(entries),
  );
  if (runId === undefined) return facts;
  const state = runState({ runBusy, runResult });
  return { ...facts, run: { id: runId, commit: runCommit, state, seen: runSeen } };
}

/** What each tool a release needs on the server is in, for Debian and Ubuntu. */
const PACKAGES = { git: "git", flock: "util-linux", setsid: "util-linux" } as const;

/** @throws OpsCrewError for a server that isn't set up for a release, with what to do there. */
export function requireReleaseServer(
  facts: ReleaseFacts,
  plan: DeployPlan,
  flags: string,
  /** `opscrew env set` for this environment, with the app's flag when it needs one. */
  envSet: string,
): void {
  if (!facts.folder) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The server is not set up for ${plan.app.name} yet, or its disk can't be written. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\` first.` },
    );
  }
  // The plan's own check knows only the apps of the day it was made.
  if (facts.others.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${notAlone(facts.others.map((name) => harmless(name, 100)))} ${NOTHING_CHANGED}`,
      {
        hint: `Give one of them a server of its own, or let a pipeline deploy this one: \`${envSet} --runner server\`.`,
      },
    );
  }
  const missing = (Object.keys(PACKAGES) as (keyof typeof PACKAGES)[]).filter(
    (tool) => !facts[tool],
  );
  if (missing.length === 0) return;
  const packages = [...new Set(missing.map((tool) => PACKAGES[tool]))];
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The server has no ${listText(missing)}, which a release needs there. ${NOTHING_CHANGED}`,
    {
      hint: `Install ${packages.length === 1 ? "it" : "them"} on the server (on Debian and Ubuntu: \`sudo apt-get install -y ${packages.join(" ")}\`), then release again.`,
    },
  );
}
