/**
 * The SSH host key fingerprints the user gives for servers they own (feature 118): `--host-key` for
 * one command and `OPSCREW_HOST_KEY` for a whole job, both a comma-separated list. Read here only;
 * `connectPinnedLogin` is the one place that compares them with what a server presents.
 */
import { OpsCrewError, type ProjectPaths } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudHostTarget,
  isCloudTarget,
  readOptionalArtifact,
  ServerNameSchema,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { HOST_KEY_FINGERPRINT } from "./wait";

/** Holds the fingerprints for every command of a job. */
export const HOST_KEY_VARIABLE = "OPSCREW_HOST_KEY";

/** A fingerprint the user gave for one server, and where: only the flag may replace a pinned key. */
export interface GivenHostKey {
  fingerprint: string;
  origin: "flag" | "variable";
}

/** The given fingerprints by server name (`app`, or an extra server's). */
export type GivenHostKeys = ReadonlyMap<string, GivenHostKey>;

/**
 * A stop over a fingerprint the user gave: never a note beside a command's other results, so a job
 * stops on it.
 */
export class HostKeyStop extends OpsCrewError {}

/** How a message names where a fingerprint was given. */
export const hostKeySource = (origin: GivenHostKey["origin"]): string =>
  origin === "flag" ? "--host-key" : HOST_KEY_VARIABLE;

/** How `server`'s fingerprint is written in the list. */
export const hostKeyEntry = (server: string, fingerprint: string): string =>
  server === APP_SERVER ? fingerprint : `${server}=${fingerprint}`;

function readList(list: string, origin: GivenHostKey["origin"]): Map<string, GivenHostKey> {
  const source = hostKeySource(origin);
  const keys = new Map<string, GivenHostKey>();
  for (const entry of list.split(",").map((text) => text.trim())) {
    const at = entry.indexOf("=");
    const server = at === -1 ? APP_SERVER : entry.slice(0, at);
    const fingerprint = entry.slice(at + 1);
    const named = at === -1 || server === APP_SERVER || ServerNameSchema.safeParse(server).success;
    if (!named || !HOST_KEY_FINGERPRINT.test(fingerprint)) {
      throw new HostKeyStop(
        "INVALID_INPUT",
        `${source} expects a server's SHA-256 host key fingerprint: SHA256: followed by 43 letters, digits, + or /, or a comma-separated list with <server>=SHA256:… for each extra server. The entry "${entry}" is neither.`,
        {
          hint: "Read it on the server itself, for example `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`, and pass the SHA256:… part.",
        },
      );
    }
    if (keys.has(server)) {
      throw new HostKeyStop(
        "INVALID_INPUT",
        `${source} gives two fingerprints for ${server === APP_SERVER ? "the app's server" : `server ${server}`}; the second entry is "${entry}".`,
        { hint: "Keep one fingerprint for each server, the one it has now." },
      );
    }
    keys.set(server, { fingerprint, origin });
  }
  return keys;
}

/**
 * The fingerprints of `--host-key` (`flag`) and `OPSCREW_HOST_KEY` (`variable`, none when empty):
 * for a server both name, the flag's.
 * @throws HostKeyStop `INVALID_INPUT` naming a malformed entry or a server named twice.
 */
export function readHostKeys(
  flag: string | undefined,
  variable: string | undefined,
): GivenHostKeys {
  return new Map([
    ...(variable === undefined || variable.trim() === "" ? [] : readList(variable, "variable")),
    ...(flag === undefined ? [] : readList(flag, "flag")),
  ]);
}

/** What reading the given fingerprints needs from the phase. */
export type HostKeyDeps = Pick<PhaseDeps, "paths" | "env" | "hostKey">;

/** True for a server OpsCrew created, also when another app's project did (`shares`). */
function madeByOpsCrew(target: { provider: string }): boolean {
  if (target.provider === "own") return "shares" in target && target.shares !== undefined;
  return isCloudTarget(target) || isCloudHostTarget(target);
}

/** Why `plan` takes no fingerprint for `server`: undefined when it does. */
function refusal(
  plan: DeployPlan | undefined,
  server: string,
  { fingerprint, origin }: GivenHostKey,
): HostKeyStop | undefined {
  const source = hostKeySource(origin);
  const entry = hostKeyEntry(server, fingerprint);
  const stop = (message: string, hint: string) =>
    new HostKeyStop("INVALID_INPUT", `${message} OpsCrew did not connect.`, { hint });
  const extra = plan?.servers?.find(({ name }) => name === server);
  if (server !== APP_SERVER && extra === undefined) {
    const names = [APP_SERVER, ...(plan?.servers ?? []).map(({ name }) => name)];
    return stop(
      `${source} has the entry "${entry}", but the app has no server named ${server}.`,
      `The app's servers are: ${names.join(", ")}. Fix the name, or take the entry out.`,
    );
  }
  // During a move the app has two servers, and either may be the user's.
  const targets = (
    extra === undefined ? [plan?.target, plan?.retarget?.from.target] : [extra.target]
  ).filter((target) => target !== undefined);
  if (targets.length === 0 || !targets.every(madeByOpsCrew)) return undefined;
  return stop(
    `${source} gives the fingerprint ${fingerprint} for ${server === APP_SERVER ? "the app's server" : `server ${server}`}, but OpsCrew created that server and pins its SSH host key itself, so it takes none from you.`,
    `Take that entry out of ${source}.${server === APP_SERVER ? " To move the app to a server of your own, give the new server's fingerprint with `opscrew retarget --host-key`." : ""}`,
  );
}

/**
 * The given fingerprints ({@link readHostKeys}), each for a server the user owns in `plan` (default:
 * the project's). `connecting` is a server of theirs the command connects to now that the plan may
 * not have yet (design, a move's new side).
 * @throws HostKeyStop `INVALID_INPUT` naming the entry the plan has no such server for.
 */
export async function givenHostKeys(
  deps: HostKeyDeps,
  options: { plan?: DeployPlan; connecting?: string } = {},
): Promise<GivenHostKeys> {
  const given = readHostKeys(deps.hostKey, deps.env[HOST_KEY_VARIABLE]);
  if (given.size === 0) return given;
  let { plan } = options;
  if (plan === undefined) {
    try {
      plan = await readOptionalArtifact("plan", deps.paths.files.plan);
    } catch {
      // A plan being edited: design completes it, and any other command says what is wrong with it.
      return given;
    }
  }
  for (const [server, key] of given) {
    const stop = server === options.connecting ? undefined : refusal(plan, server, key);
    if (stop !== undefined) throw stop;
  }
  return given;
}

/**
 * `deps` for a command that takes `--host-key` (`flag`): every connection it makes to a server the
 * user owns takes the flag's fingerprints. Both the flag's and the variable's are checked first,
 * before anything connects.
 * @throws HostKeyStop as {@link givenHostKeys}.
 */
export async function withHostKey<D extends HostKeyDeps>(
  deps: D,
  flag: string | undefined,
): Promise<D> {
  const given = flag === undefined ? deps : { ...deps, hostKey: flag };
  await givenHostKeys(given);
  return given;
}

/**
 * `deps` for a move. In its `--host-key` (`flag`) the app's entry is the new server's, which the
 * start alone connects to with it, and it wins over the variable's entry for the app; the extra
 * servers' entries go along as in {@link withHostKey}.
 * @throws HostKeyStop as {@link givenHostKeys}.
 */
export async function withMoveHostKeys<D extends HostKeyDeps>(
  deps: D,
  flag: string | undefined,
): Promise<D> {
  const keys = [...readHostKeys(flag, deps.env[HOST_KEY_VARIABLE])];
  const list = (origin: GivenHostKey["origin"], leaveOut?: string) =>
    keys
      .filter(([server, key]) => key.origin === origin && server !== leaveOut)
      .map(([server, key]) => hostKeyEntry(server, key.fingerprint))
      .join(",") || undefined;
  const given = {
    ...deps,
    hostKey: list("flag", APP_SERVER),
    env: { ...deps.env, [HOST_KEY_VARIABLE]: list("variable") },
  };
  await givenHostKeys(given);
  return given;
}

/**
 * `deps` with another environment's or app's `paths`, to reach a server of its own (a shared
 * monitoring server). The given fingerprints name the servers of the command's own environment, so
 * they don't go along.
 */
export function elsewhere<D extends HostKeyDeps>(deps: D, paths: ProjectPaths): D {
  if (paths.environment === deps.paths.environment && paths.app === deps.paths.app) {
    return { ...deps, paths };
  }
  return {
    ...deps,
    paths,
    hostKey: undefined,
    env: { ...deps.env, [HOST_KEY_VARIABLE]: undefined },
  };
}
