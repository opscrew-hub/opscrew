/**
 * The app's server as `opscrew release` uses it (feature 123): what it has and runs, and the ways in.
 * Every connection is the deploy user's, over SSH with the pinned host key.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  type RunKind,
  releasedFileScript,
  releaseFactsScript,
  releaseVersionsScript,
} from "@opscrew/iac-templates";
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

/** Seconds since 1970, as ISO 8601. */
const time = z
  .string()
  .regex(/^\d{1,12}$/)
  .transform((seconds) => new Date(Number(seconds) * 1000).toISOString());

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
  /** The last start that succeeded, as the server's history has it; absent before the first release. */
  started: z
    .string()
    .regex(/^\d{1,12} (release|rollback|again) sha256:[0-9a-f]{64}$/)
    .transform((line) => {
      const [at = "", what, id = ""] = line.split(" ");
      return { at: time.parse(at), what: what as RunKind, id };
    })
    .optional()
    .catch(undefined),
  /** The last run there ({@link ReleaseFacts.run}). */
  runId: z
    .string()
    .regex(/^[a-z0-9]{8,64}$/)
    .optional()
    .catch(undefined),
  runCommit: commit.default(""),
  runWhat: z.enum(["release", "rollback", "again"]).catch("release"),
  runImage: z
    .string()
    .regex(/^\S+:sha256-[0-9a-f]{64}$/)
    .optional()
    .catch(undefined),
  runBusy: yes.catch(false),
  runResult: z
    .string()
    .regex(/^\d{1,3}$/)
    .optional()
    .catch(undefined),
  runSeen: yes,
  runAt: time.optional().catch(undefined),
});

/** How a run on the server stands: `cut` when it stopped without leaving a result. */
export type RunState = "running" | "done" | "failed" | "cut";

/** The last release that ran on the server. */
export interface LastRun {
  id: string;
  what: RunKind;
  /** The commit of the version it started; empty for one that doesn't say its commit. */
  commit: string;
  /** The image it started, as the app's folder names it; absent when it didn't get that far. */
  image?: string;
  state: RunState;
  /** Somebody was shown how it ended. */
  seen: boolean;
  /** When it ended, or began while it has no result (ISO 8601). */
  at?: string;
}

/** What the server has and runs. */
export interface ReleaseFacts
  extends Omit<
    z.infer<typeof FactsSchema>,
    "runId" | "runCommit" | "runWhat" | "runImage" | "runBusy" | "runResult" | "runSeen" | "runAt"
  > {
  run?: LastRun;
}

function runState(facts: { runBusy: boolean; runResult?: string | undefined }): RunState {
  if (facts.runResult !== undefined) return facts.runResult === "0" ? "done" : "failed";
  return facts.runBusy ? "running" : "cut";
}

/** The error for a read of `what` that the server didn't answer. */
function unread(what: string, stderr: string): OpsCrewError {
  const reason = harmless(stderr.trim().split("\n").at(-1) ?? "");
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read ${what}${reason === "" ? "" : `: ${reason}`}.`,
    { hint: "Check that the server answers (`opscrew status`), then try again." },
  );
}

/** The `key=value` lines of `stdout`. */
const keyed = (stdout: string) =>
  stdout.split("\n").flatMap((line) => {
    const at = line.indexOf("=");
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1).trim()] as const] : [];
  });

/** Reads {@link ReleaseFacts}. */
export async function releaseFacts(
  server: Pick<ReleaseServer, "shell">,
  plan: DeployPlan,
): Promise<ReleaseFacts> {
  const result = await server.shell.run(releaseFactsScript(plan), { timeoutMs: 120_000 });
  if (result.exitCode !== 0) throw unread("what the app's server runs", result.stderr);
  const { runId, runCommit, runWhat, runImage, runBusy, runResult, runSeen, runAt, ...facts } =
    FactsSchema.parse(Object.fromEntries(keyed(result.stdout)));
  if (runId === undefined) return facts;
  return {
    ...facts,
    run: {
      id: runId,
      what: runWhat,
      commit: runCommit,
      ...(runImage === undefined ? {} : { image: runImage }),
      state: runState({ runBusy, runResult }),
      seen: runSeen,
      ...(runAt === undefined ? {} : { at: runAt }),
    },
  };
}

/** A version the server has started, or once had. */
export interface ReleasedVersion {
  /** The image's id, `sha256:…`. */
  id: string;
  /** Its commit; absent when its label names none. */
  commit?: string;
  /** The first line of the commit's message, when the server has the commit. */
  subject?: string;
  /** When it was last started (ISO 8601). */
  startedAt: string;
  /** When its image was built (ISO 8601); absent once the server no longer has the image. */
  builtAt?: string;
  /** A pipeline deployed it, before the first release. */
  before: boolean;
}

/** What a start without a build goes by: the files that run, and the versions there are. */
export interface ReleasedVersions {
  /**
   * The commit whose deployment files the app runs with, and the SHA-256 of its release script; absent
   * while no release from here started the running version.
   */
  files?: { commit: string; scriptSha256: string };
  /** The running image's id. */
  running?: string;
  /** The newest release first, those whose image is gone too. */
  versions: ReleasedVersion[];
}

const VERSION_LINE =
  /^(sha256:[0-9a-f]{64}) (\d{1,12}) (\w+) (-|[0-9a-f]{40,64}) (-|\d{4}-\d\d-\d\dT\S+)(?: (.*))?$/;

/** Reads {@link ReleasedVersions}. A line that isn't one of the script's own is left out. */
export async function releasedVersions(
  server: Pick<ReleaseServer, "shell">,
  plan: DeployPlan,
): Promise<ReleasedVersions> {
  const result = await server.shell.run(releaseVersionsScript(plan), { timeoutMs: 120_000 });
  if (result.exitCode !== 0) throw unread("which versions the app's server has", result.stderr);
  const lines = keyed(result.stdout);
  const one = (name: string, form: RegExp) => {
    const value = lines.find(([key]) => key === name)?.[1];
    return value !== undefined && form.test(value) ? value : undefined;
  };
  const files = one("files", /^[0-9a-f]{40,64}$/);
  const scriptSha256 = one("script", /^[0-9a-f]{64}$/);
  const running = one("running", /^sha256:[0-9a-f]{64}$/);
  return {
    ...(files === undefined || scriptSha256 === undefined
      ? {}
      : { files: { commit: files, scriptSha256 } }),
    ...(running === undefined ? {} : { running }),
    versions: lines.flatMap(([key, value]) => {
      const found = key === "version" ? VERSION_LINE.exec(value) : null;
      if (found === null) return [];
      const [, id = "", time, kind, named = "-", built = "-", subject = ""] = found;
      return [
        {
          id,
          ...(named === "-" ? {} : { commit: named }),
          ...(subject === "" ? {} : { subject: harmless(subject, 120) }),
          startedAt: new Date(Number(time) * 1000).toISOString(),
          ...(built === "-" ? {} : { builtAt: built }),
          before: kind === "before",
        },
      ];
    }),
  };
}

/** The file `path` of `commit`, as the server's own copy has it; `undefined` when it has none. */
export async function releasedFile(
  server: ReleaseServer,
  plan: DeployPlan,
  commit: string,
  path: string,
): Promise<string | undefined> {
  const result = await server.shell.run(releasedFileScript(plan, commit, path), {
    timeoutMs: 120_000,
  });
  return result.exitCode === 0 ? result.stdout : undefined;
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
