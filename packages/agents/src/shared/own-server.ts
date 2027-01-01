import { access, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type HostFacts, inspectHost, isPublicAddress } from "@opscrew/connector-ssh-host";
import type { CommandResult, PhaseName, RemoteExec } from "@opscrew/contracts";
import {
  errorMessage,
  OpsCrewError,
  readTextIfExists,
  redactOutput,
  upperFirst,
} from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, readOptionalArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import {
  type OwnServerFacts,
  OwnServerFactsSchema,
  type OwnServerLogin,
  sshKeyWords,
} from "../providers";
import type { OwnServerServices } from "../provision/types";
import { restoreCommand } from "../secrets/store";
import {
  type GivenHostKey,
  givenHostKeys,
  HOST_KEY_VARIABLE,
  HostKeyStop,
  hostKeyEntry,
  hostKeySource,
  readHostKeys,
} from "./host-keys";
import { SshRemoteExec } from "./remote";
import { extraLostWay, ownServerReach, type SshReach, TUNNEL_DOWN_HINT } from "./server-address";
import {
  type OwnServerConnection,
  oldConnectionNotRecorded,
  readOldOwnServer,
  readOwnServer,
  readServerAddresses,
  recordOldOwnServer,
  recordOwnServer,
  type ServerAddress,
  type ServerRecordPaths,
  type SshLogin,
  updateServerAddresses,
} from "./server-record";
import { deployKeyMissing } from "./ssh-keys";
import {
  hostKeyFingerprint,
  keyExchangeError,
  keysFor,
  knownHostsName,
  quotePath,
  type ScannedHostKey,
  scanHostKeys,
  writeKnownHost,
} from "./wait";

/**
 * The image a second app's deploy login becomes root in through Docker on a server OpsCrew
 * created (its inspection, and its record's step): the pinned Caddy image, there already when Caddy
 * is the server's edge, and pulled by the first call otherwise.
 */
export const SECOND_APP_ROOT_IMAGE = IMAGES.caddy.ref;

/** What {@link connectOwnServer} needs from the phase. */
export type OwnServerDeps = Pick<
  PhaseDeps,
  "paths" | "runner" | "approvals" | "interactive" | "reporter" | "env" | "redactor" | "hostKey"
>;

/** Options of {@link connectOwnServer}. */
export interface ConnectOwnServerOptions {
  /**
   * `--host-key`: the fingerprint the user checked on the server (in a list, the `SHA256:…` with
   * no server's name); default the command's (`deps.hostKey`), then `OPSCREW_HOST_KEY`. Required on
   * the first connection when nobody can answer a prompt; when the server presents another key,
   * nothing connects. The flag's replaces a pinned key it differs from (after a reinstall).
   */
  hostKey?: string | undefined;
  /**
   * The admin login's shell (default: {@link SshRemoteExec} with the login) and the home directory
   * for `~/` key paths (default: `HOME`, `USERPROFILE`, then the OS's); fakes in tests.
   */
  services?: Pick<OwnServerServices, "remote" | "homeDir"> | undefined;
  /**
   * The recorded login to connect with: `own` (default), the deployment's server; or, during a
   * move away from a server the user owns, `fromOwn`, the old side's (`retarget.fromOwn`). A host
   * key this connection pins is recorded with the same login.
   */
  login?: "own" | "fromOwn";
  /** `--plan-only`: connects as ever and pins nothing ({@link plannedKnownHosts}). */
  planOnly?: boolean | undefined;
}

/** Where a run that only plans keeps the host key it checked, away from the pinned ones. */
export const plannedKnownHosts = (paths: Pick<PhaseDeps["paths"], "files">): string =>
  join(paths.files.plansDir, "known_hosts");

/** A connection to the user's own server whose host key is confirmed and pinned. */
export interface OwnServerSession {
  /** The recorded connection (`.opscrew/server.json` → `own`), with the pinned host key. */
  connection: OwnServerConnection & { hostKey: string };
  /** The admin login's shell (root or passwordless sudo): pinned host key, keys only, no prompts. */
  remote: RemoteExec;
  /** The pinned host key. */
  hostKey: ScannedHostKey;
  /** The project's known_hosts file, which holds the pinned key. */
  knownHostsFile: string;
  /** True when this connection pinned the key (first use, or a new key named with `--host-key`). */
  pinned: boolean;
  /** Where OpsCrew connects when it is not the login's address: the server's private address. */
  reach?: SshReach;
}

/** Plain-English stop when no login is recorded; never mentions an API token. */
export function ownServerNotSetUp(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "OpsCrew does not know how to reach your server on this computer: its address, SSH port, user and key are not recorded.",
    {
      hint: "Run `opscrew interview` and answer the questions about your server (address, SSH port, user, and your key file or `agent`). No API token is needed for your own server.",
    },
  );
}

/**
 * What to do about a damaged `.opscrew/server.json` on a project that deploys to the user's own
 * server. Never "delete it": the file holds the login and the confirmed host key.
 */
export const OWN_SERVER_DAMAGED_HINT =
  "Fix the JSON in .opscrew/server.json and run the command again. Keep the file: it holds how OpsCrew reaches your server and the host key you confirmed. If you cannot fix it, run `opscrew interview` again: it keeps the damaged file as .opscrew/server.json.damaged and records your server's login again, and OpsCrew asks you to confirm the server's host key at the next connection.";

/**
 * {@link readOwnServer} for a project on the user's own server (with `login` `fromOwn`, the old
 * side's login of a move): a damaged `.opscrew/server.json` stops with `ARTIFACT_INVALID` and
 * {@link OWN_SERVER_DAMAGED_HINT}.
 */
export async function readOwnServerRecord(
  paths: ServerRecordPaths,
  login: NonNullable<ConnectOwnServerOptions["login"]> = "own",
): Promise<OwnServerConnection | undefined> {
  try {
    return await (login === "own" ? readOwnServer(paths) : readOldOwnServer(paths));
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "ARTIFACT_INVALID") {
      throw new OpsCrewError("ARTIFACT_INVALID", error.message, {
        hint: OWN_SERVER_DAMAGED_HINT,
      });
    }
    throw error;
  }
}

/** The home directory `~/` key paths start from. */
function homeOf(env: Record<string, string | undefined>, override?: string): string {
  return override ?? (env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
}

/** The private key file of a key login, with `~/` expanded; `undefined` for the SSH agent. */
export function ownServerKeyFile(
  connection: Pick<OwnServerConnection, "agent" | "keyPath">,
  env: Record<string, string | undefined>,
  homeDir?: string,
): string | undefined {
  if (connection.agent || connection.keyPath === undefined) return undefined;
  const path = connection.keyPath;
  return path.startsWith("~/") ? join(homeOf(env, homeDir), path.slice(2)) : path;
}

/** How the connector describes the login (for `vpsConnector("own", …, { ownLogin })`). */
export function ownServerLogin(connection: OwnServerConnection): OwnServerLogin {
  return {
    user: connection.user,
    port: connection.port,
    agent: connection.agent,
    ...(connection.keyPath !== undefined ? { keyPath: connection.keyPath } : {}),
  };
}

/** How the messages of {@link connectPinnedLogin} name the machine and the fix for its login. */
export interface LoginWords {
  /** The machine: `your server`, `the runner machine home`. */
  noun: string;
  /** The command that records the login again, in backticks: `` `opscrew interview` ``. */
  fix: string;
  /** What to do when the login's key file is missing: a sentence. */
  missingKey: string;
  /**
   * How a host key that is not the pinned one is said, when it differs from the user's own
   * server's words (a second app's login checks the first app's pin): the message and the hint.
   */
  changedKey?: { message: string; hint: string };
  /** What to do when the machine doesn't answer because it is gone for good: a sentence. */
  gone?: string;
}

/** What to do when the key file of the extra server `name`'s login is missing. */
const extraMissingKey = (name: string): string =>
  `Remove ownServers.${name} from .opscrew/server.json and run \`opscrew design\` again, giving the path of your private key (or \`agent\`).`;

/** The words for the user's own server, whose login the interview records. */
const OWN_SERVER_WORDS: LoginWords = {
  noun: "your server",
  fix: "`opscrew interview`",
  missingKey:
    "Run `opscrew interview` again and give the path of your private key (or `agent` to use the key in your SSH agent), then try again.",
};

/**
 * {@link deployKeyMissing} before a login: OpsCrew `cannot` log in, with the command that restores
 * the key from the app's recovery copy when this computer has one.
 */
export async function deployKeyStop(
  paths: PhaseDeps["paths"],
  cannot: string,
): Promise<OpsCrewError> {
  const plan = await readOptionalArtifact("plan", paths.files.plan).catch(() => undefined);
  const restore = await restoreCommand(paths, plan?.app.name);
  return deployKeyMissing(paths, cannot, "then try again.", restore);
}

/**
 * Stops with a plain message when the login's key file is not on this computer. With the project's
 * `paths`, its own deploy key is said as such, with the way to bring it here: it was never the
 * user's to name. An app on another app's server that hasn't joined it yet needs no key of its own:
 * it logs in with the first app's, and provision makes its own.
 */
export async function requireOwnServerKey(
  connection: Pick<OwnServerConnection, "agent" | "keyPath" | "shares" | "joined">,
  env: Record<string, string | undefined>,
  homeDir?: string,
  words: Pick<LoginWords, "noun" | "missingKey"> = OWN_SERVER_WORDS,
  paths?: PhaseDeps["paths"],
): Promise<void> {
  const file = ownServerKeyFile(connection, env, homeDir);
  if (file === undefined) return;
  try {
    await access(file);
  } catch {
    if (paths !== undefined && resolve(file) === resolve(paths.files.deployKey)) {
      if (connection.shares !== undefined && connection.joined !== true) return;
      throw await deployKeyStop(paths, `cannot log in to ${words.noun}.`);
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The SSH key ${connection.keyPath} that OpsCrew should log in to ${words.noun} with is not on this computer.`,
      {
        hint: `${words.missingKey} OpsCrew never asks for a password or passphrase.`,
      },
    );
  }
}

/**
 * {@link requireOwnServerKey} for the server `name` (`app` or an extra server) the user owns, before
 * a command opens its login's shell without confirming the host key.
 */
export async function requireServerKey(
  connection: Pick<OwnServerConnection, "agent" | "keyPath">,
  deps: Pick<PhaseDeps, "env" | "paths">,
  name: string,
): Promise<void> {
  const words =
    name === APP_SERVER
      ? OWN_SERVER_WORDS
      : { noun: `server ${name}`, missingKey: extraMissingKey(name) };
  await requireOwnServerKey(connection, deps.env, undefined, words, deps.paths);
}

/** The admin login's shell on the server: never reuses a connection, keeps long commands alive. */
function adminRemote(
  deps: Pick<OwnServerDeps, "paths" | "runner" | "env" | "redactor">,
  connection: OwnServerConnection,
  knownHostsFile: string,
  homeDir?: string,
): RemoteExec {
  const keyFile = ownServerKeyFile(connection, deps.env, homeDir);
  return new SshRemoteExec({
    host: connection.host,
    port: connection.port,
    user: connection.user,
    ...(keyFile !== undefined ? { keyFile } : {}),
    userKey: { homeDir: deps.paths.homeDir, redactor: deps.redactor },
    knownHostsFile,
    runner: deps.runner,
    fresh: true,
    keepAliveSeconds: 15,
  });
}

/** How the user reads the host key's fingerprint on the server, after "Check" or "check". */
const ON_SERVER =
  "the fingerprint on the server itself, for example in its provider's web console: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.";
const CHECK_ON_SERVER = `Check ${ON_SERVER}`;

/** Why OpsCrew connects at a private address: before {@link TUNNEL_DOWN_HINT}. */
const OVER_TUNNEL =
  "Public SSH is closed, so OpsCrew connects over the app's private network, through this computer's WireGuard tunnel.";

/** What to do when the server presents another host key than the one the user confirmed. */
const changedKeyHint = (server: string | undefined): string =>
  `If you did not reinstall the server or change its SSH keys, someone may be intercepting the connection: check the server in its provider's console before going on. If you did, check ${ON_SERVER} Then run the command again with --host-key and the new fingerprint${server === undefined || server === APP_SERVER ? "" : ` (${server}=SHA256:…)`}.`;

function keyName(type: string): string {
  if (type === "ssh-ed25519") return "ED25519";
  if (type.startsWith("ecdsa-")) return "ECDSA";
  if (type === "ssh-rsa") return "RSA";
  return type;
}

function describeKey(key: ScannedHostKey): string {
  return `${key.fingerprint} (${keyName(key.type)})`;
}

/**
 * Connects to the server the user owns with the login recorded by the interview
 * (`.opscrew/server.json` → `own`: address, SSH port, user, key file or SSH agent; never a
 * password) and makes sure it is the right server (FR-903), through {@link connectPinnedLogin}:
 * the confirmed key is pinned in the project's known_hosts and in `own.hostKey`. With `login`
 * `fromOwn` it connects with the old side's login of a move instead, and pins its key there.
 */
export async function connectOwnServer(
  deps: OwnServerDeps,
  options: ConnectOwnServerOptions = {},
): Promise<OwnServerSession> {
  const old = options.login === "fromOwn";
  const connection = await requireOwnServerRecord(deps.paths, options.login);
  // A move keeps public SSH open on both sides, and the plan's network describes the new one.
  const reach = old ? undefined : await ownServerReach(deps, APP_SERVER, connection);
  // The command's and the job's fingerprints are the app's servers' as the plan has them, never a
  // move's old side's, which takes only one named for this very connection.
  const given = old
    ? readHostKeys(options.hostKey, undefined)
    : await givenHostKeys(
        { ...deps, hostKey: options.hostKey ?? deps.hostKey },
        connection.shares === undefined ? { connecting: APP_SERVER } : {},
      );
  return connectPinnedLogin(
    deps,
    {
      ...ownPinnedLogin(deps, APP_SERVER, connection),
      ...(old
        ? {
            pin: (hostKey: string) => recordOldOwnServer(deps.paths, { ...connection, hostKey }),
            server: undefined,
          }
        : {}),
      ...(reach !== undefined ? { reach } : {}),
    },
    { given: given.get(APP_SERVER), services: options.services, planOnly: options.planOnly },
  );
}

/** The login of the user's own server `name` (`app` or an extra server) as recorded in `login`. */
function ownPinnedLogin(
  deps: Pick<OwnServerDeps, "paths">,
  name: string,
  login: OwnServerConnection,
): PinnedLogin {
  const common = { connection: login, knownHostsFile: deps.paths.files.knownHosts, server: name };
  if (name === APP_SERVER) {
    return {
      ...common,
      pin: (hostKey) => recordOwnServer(deps.paths, { ...login, hostKey }),
      words: OWN_SERVER_WORDS,
    };
  }
  return {
    ...common,
    pin: async (hostKey) => {
      await updateServerAddresses(deps.paths, (current) => ({
        ...current,
        ownServers: { ...current.ownServers, [name]: { ...login, hostKey } },
      }));
    },
    words: {
      noun: `server ${name}`,
      fix: `\`opscrew design\` (remove ownServers.${name} from .opscrew/server.json first, so it asks again)`,
      missingKey: extraMissingKey(name),
      gone: extraLostWay(name),
    },
  };
}

/** The fingerprints pinned in the known_hosts `file` for a server at any of `places`. */
async function pinnedFingerprints(file: string, places: readonly SshReach[]): Promise<string[]> {
  const text = (await readTextIfExists(file)) ?? "";
  return places
    .flatMap(({ host, port }) => keysFor(text, knownHostsName(host, port)))
    .map((key) => hostKeyFingerprint(key.split(" ")[1] ?? ""));
}

/**
 * Before a shell or tunnel that trusts only the project's known_hosts opens on the server `name`
 * at its login's address (`at`; once public SSH is closed OpsCrew connects at `reach`): when the
 * user owns it and no key is pinned for it there, or they gave another fingerprint, the login is
 * connected through {@link connectPinnedLogin} first, which pins its key or stops. `deploy` is that
 * login's key file when the shell is the deploy user's, not the recorded admin login's.
 * @throws HostKeyStop also for a fingerprint given for a server OpsCrew created.
 */
export async function confirmHostKey(
  deps: OwnServerDeps,
  plan: DeployPlan,
  name: string,
  at: SshReach & { own: boolean },
  options: { reach?: SshReach | undefined; deploy?: string } = {},
): Promise<void> {
  const given = (await givenHostKeys(deps, { plan })).get(name);
  if (!at.own) return;
  const record =
    name === APP_SERVER
      ? await readOwnServerRecord(deps.paths)
      : (await readServerAddresses(deps.paths)).ownServers?.[name];
  // A second app's server takes the key the first app pinned (`secondAppLogin`), or none.
  if (record === undefined || ("shares" in record && record.hostKey === undefined)) return;
  const pinned = await pinnedFingerprints(deps.paths.files.knownHosts, [at]);
  if (pinned.length > 0 && (given === undefined || pinned.includes(given.fingerprint))) return;
  const { reach, deploy } = options;
  const login = ownPinnedLogin(deps, name, record);
  await connectPinnedLogin(
    deps,
    {
      ...login,
      ...(deploy === undefined
        ? {}
        : {
            connection: { ...record, user: "deploy", agent: false, keyPath: deploy },
            words: { ...login.words, fix: "`opscrew provision`" },
          }),
      ...(reach === undefined ? {} : { reach }),
    },
    { given },
  );
}

/**
 * {@link readOwnServerRecord}, stopping in plain words when this computer has no such login:
 * {@link ownServerNotSetUp}, or for a move's old side that its login is not here.
 */
export async function requireOwnServerRecord(
  paths: ServerRecordPaths,
  login: NonNullable<ConnectOwnServerOptions["login"]> = "own",
): Promise<OwnServerConnection> {
  const connection = await readOwnServerRecord(paths, login);
  if (connection !== undefined) return connection;
  throw login === "own" ? ownServerNotSetUp() : oldConnectionNotRecorded("own");
}

/** A machine of the user's that OpsCrew logs in to with their own SSH key ({@link connectPinnedLogin}). */
export interface PinnedLogin {
  /** The recorded login, with the host key confirmed earlier (none before the first connection). */
  connection: OwnServerConnection;
  /** The known_hosts file the pinned key is written to. */
  knownHostsFile: string;
  /** Records the host key this connection confirmed with the login. */
  pin(hostKey: string): Promise<void>;
  /**
   * The app's server this is (`app` or an extra server), whose fingerprint `--host-key` and
   * `OPSCREW_HOST_KEY` can give; absent for another machine.
   */
  server?: string | undefined;
  words: LoginWords;
  /**
   * Where to connect instead of the login's address and port: the server's private address once
   * public SSH is closed (`ownServerReach`). The confirmed host key is pinned under it too.
   */
  reach?: SshReach;
}

/**
 * Connects to a machine of the user's (their own server, a runner machine) with their recorded
 * login (address, SSH port, user, key file or SSH agent; never a password) and makes sure it is the
 * right machine (FR-903):
 *
 * - First connection: shows the host key's SHA-256 fingerprint and asks the user to confirm it
 *   (`remote-exec` approval), or takes the fingerprint `given` with `--host-key` or
 *   `OPSCREW_HOST_KEY` (required when nobody can answer a prompt). The confirmed key is written to
 *   `knownHostsFile` and recorded with `pin`.
 * - Later connections: the machine must present the pinned key; a different key stops everything
 *   with a plain warning and changes nothing. A new key named with `--host-key` (after the user
 *   reinstalled the machine) replaces the pinned one; `OPSCREW_HOST_KEY`, which can outlive the
 *   server it was written for, never does, and stops when it names another key.
 *
 * Then it logs in once (`true`) as the admin login: a host key ssh refuses stops like a changed
 * key, a refused login names the user and key (and `ssh-add` for a key with a passphrase), and an
 * unreachable machine says so; in each case the earlier known_hosts comes back and nothing is
 * recorded. A key this connection pinned is said. Returns the admin login's shell, which only ever
 * talks to the pinned key. With `planOnly` nothing is pinned or recorded: the shell reads the key
 * from {@link plannedKnownHosts}.
 */
export async function connectPinnedLogin(
  deps: OwnServerDeps,
  login: PinnedLogin,
  options: {
    given?: GivenHostKey | undefined;
    services?: ConnectOwnServerOptions["services"];
    planOnly?: boolean | undefined;
  } = {},
): Promise<OwnServerSession> {
  const homeDir = options.services?.homeDir;
  const { connection, words } = login;
  const knownHostsFile =
    options.planOnly === true ? plannedKnownHosts(deps.paths) : login.knownHostsFile;
  const { noun, fix } = words;
  await requireOwnServerKey(connection, deps.env, homeDir, words, deps.paths);

  const at = login.reach ?? connection;
  const where = `${at.host} (SSH port ${at.port})`;
  const pinned = connection.hostKey;
  const { given } = options;
  if (given?.origin === "variable") {
    const held =
      pinned === undefined
        ? await pinnedFingerprints(login.knownHostsFile, [at, connection])
        : [pinned];
    if (held.length > 0 && !held.includes(given.fingerprint)) {
      throw new HostKeyStop(
        "PHASE_PRECONDITION",
        `The SSH host key of ${noun} is pinned on this computer (${held.join(", ")}), and ${HOST_KEY_VARIABLE} names another one (${given.fingerprint}). Only --host-key replaces a pinned key, so OpsCrew did not connect and changed nothing.`,
        {
          hint: `If you did not reinstall the server, take the old value out of ${HOST_KEY_VARIABLE}. If you did, check ${ON_SERVER} Then run a command that takes --host-key once, such as \`opscrew status --host-key\` with ${login.server === undefined || login.server === APP_SERVER ? "the new fingerprint" : `${login.server}= and the new fingerprint`}.`,
        },
      );
    }
  }
  const scan = await scanHostKeys({ host: at.host, port: at.port, runner: deps.runner });
  const keys = scan.keys;
  if (keys.length === 0) {
    if (scan.keyExchangeFailed) throw keyExchangeError(`${noun} at ${where}`);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not reach SSH on ${noun} at ${where}, so it could not read its host key.`,
      {
        hint:
          login.reach !== undefined
            ? `${OVER_TUNNEL} ${TUNNEL_DOWN_HINT}`
            : `Check that ${noun} is on and that this computer can reach it on that port. If the address or port is wrong, fix them with ${fix}, then try again.`,
      },
    );
  }

  const wanted = given?.fingerprint ?? pinned;
  let chosen: ScannedHostKey | undefined;
  if (wanted !== undefined) {
    chosen = keys.find((key) => key.fingerprint === wanted);
    if (chosen === undefined) {
      const presented = keys.map(describeKey).join(", ");
      if (given !== undefined) {
        throw new HostKeyStop(
          "PHASE_PRECONDITION",
          `The server at ${where} presented the host key ${presented}, not the fingerprint you gave with ${hostKeySource(given.origin)} (${given.fingerprint}). OpsCrew did not connect and changed nothing.`,
          {
            hint: `If you are sure this is your server, check ${ON_SERVER} Otherwise someone may be intercepting the connection.`,
          },
        );
      }
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        words.changedKey?.message ??
          `The SSH host key of ${noun} at ${where} changed since you confirmed it (confirmed: ${pinned}; now: ${presented}). OpsCrew stopped and changed nothing.`,
        {
          hint: words.changedKey?.hint ?? changedKeyHint(login.server),
        },
      );
    }
    if (given !== undefined && pinned !== undefined && given.fingerprint !== pinned) {
      deps.reporter.warn(
        `Trusting the new SSH host key you named with --host-key (${given.fingerprint}) instead of the one confirmed earlier (${pinned}).`,
      );
    }
  } else {
    const first = keys[0] as ScannedHostKey;
    if (!deps.interactive) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This is OpsCrew's first connection to ${noun} at ${where}, and its SSH host key must be confirmed before OpsCrew trusts it. The server presents ${describeKey(first)}.`,
        {
          hint:
            login.server === undefined
              ? `${CHECK_ON_SERVER} If it matches, run the command again with --host-key ${first.fingerprint}, or run it in a terminal to confirm it there.`
              : `${CHECK_ON_SERVER} If it matches, run the command again with --host-key ${hostKeyEntry(login.server, first.fingerprint)}, or for every command of a job set ${HOST_KEY_VARIABLE} to it (with several servers, a comma-separated list), or run the command in a terminal to confirm it there.`,
        },
      );
    }
    // The title is audited: it names no address (the details, shown only in the terminal, do).
    const decision = await deps.approvals.request({
      kind: "remote-exec",
      title: `Trust the SSH host key of ${noun}`,
      details: [
        `This is OpsCrew's first connection to ${noun} at ${where}. It presents this host key:`,
        `  ${describeKey(first)}`,
        ...(keys.length > 1
          ? ["Other keys it offers:", ...keys.slice(1).map((key) => `  ${describeKey(key)}`)]
          : []),
        CHECK_ON_SERVER,
        "Approve only if the fingerprints match. OpsCrew then pins the key, and a different key later stops every command.",
      ].join("\n"),
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        "You did not confirm the server's host key, so OpsCrew did not connect. Nothing was changed.",
        {
          hint: `${CHECK_ON_SERVER} Then run the command again and confirm it, or pass it with --host-key.`,
        },
      );
    }
    chosen = first;
  }

  const before = await readFile(knownHostsFile, "utf8").catch(() => undefined);
  // Always (re)write the entry: the known_hosts file may be missing on this computer. Reached at its
  // private address, the server has it under its login's address too, where shells look it up.
  for (const { host, port } of login.reach === undefined ? [at] : [connection, at]) {
    await writeKnownHost(knownHostsFile, knownHostsName(host, port), [chosen]);
  }
  const session = { ...connection, hostKey: chosen.fingerprint };
  const target = { ...session, host: at.host, port: at.port };
  const remote =
    options.services?.remote?.(target) ?? adminRemote(deps, target, knownHostsFile, homeDir);
  try {
    await testLogin(deps, remote, target, {
      where,
      words,
      tunnel: login.reach !== undefined,
      server: login.server,
    });
  } catch (error) {
    // Nothing changes when the login does not work: the earlier known_hosts comes back.
    if (before === undefined) await rm(knownHostsFile, { force: true });
    else await writeFile(knownHostsFile, before, { mode: 0o644 });
    throw error;
  }
  const changed = chosen.fingerprint !== pinned && options.planOnly !== true;
  if (changed) {
    await login.pin(chosen.fingerprint);
    deps.reporter.success(`Pinned ${noun}'s SSH host key ${chosen.fingerprint}.`);
  }
  return {
    connection: session,
    remote,
    hostKey: chosen,
    knownHostsFile,
    pinned: changed,
    ...(login.reach !== undefined ? { reach: login.reach } : {}),
  };
}

/**
 * Inspects the user's own server (or `machine`, another machine of theirs) read-only through the
 * host adapter of `services` (default `inspectHost`: fixed commands that change nothing) and audits
 * it without the address: `detail` says for what, `phase` when the command has one. With
 * `rootImage`, the default inspection also reads as root through Docker in that image (the apps'
 * records on a server OpsCrew created).
 */
export async function inspectOwnHost(
  deps: Pick<PhaseDeps, "reporter" | "audit">,
  session: Pick<OwnServerSession, "remote">,
  options: {
    services?: Pick<OwnServerServices, "host"> | undefined;
    phase?: PhaseName;
    detail?: string;
    /** Another machine than the user's own server: its words, and its audit target (no address). */
    machine?: { noun: string; target: string };
    /** The `docker` privilege's image the default inspection reads as root in. */
    rootImage?: string;
  },
): Promise<HostFacts> {
  deps.reporter.step(`Inspecting ${options.machine?.noun ?? "your server"} (read-only)`);
  const host = options.services?.host;
  const { rootImage } = options;
  const facts = host
    ? await host.inspect(session.remote)
    : await inspectHost(session.remote, rootImage === undefined ? {} : { rootImage });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect host (read-only)",
    ...(options.phase !== undefined ? { phase: options.phase } : {}),
    target: options.machine?.target ?? "own server",
    decision: "allow",
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
  });
  return facts;
}

/**
 * Connects to the extra server `name` the user owns with its `login` (`.opscrew/server.json` →
 * `ownServers`, or the one design just asked for), once public SSH is closed at its private
 * address: the first connection confirms and pins its host key, which is recorded with the login.
 * Then inspects it read-only through the host adapter of `services` (default `inspectHost`),
 * audited under `phase`.
 */
export async function connectExtraServer(
  deps: OwnServerDeps & Pick<PhaseDeps, "audit">,
  name: string,
  login: SshLogin,
  options: {
    services: Pick<OwnServerServices, "remote" | "homeDir" | "host"> | undefined;
    phase: PhaseName;
  },
): Promise<{ session: OwnServerSession; facts: HostFacts }> {
  const reach = await ownServerReach(deps, name, login);
  const given = await givenHostKeys(deps, { connecting: name });
  const session = await connectPinnedLogin(
    deps,
    { ...ownPinnedLogin(deps, name, login), ...(reach !== undefined ? { reach } : {}) },
    { given: given.get(name), services: options.services },
  );
  const facts = await inspectOwnHost(deps, session, {
    services: options.services,
    phase: options.phase,
    machine: { noun: `server ${name}`, target: `own server ${name}` },
  });
  return { session, facts };
}

/**
 * "Connecting to your server": {@link connectOwnServer} (the pinned host key, the login checked;
 * with `login` `fromOwn`, a move's old side), then {@link inspectOwnHost}. A second app's login
 * (`own.shares`) reads the apps' records as root through Docker, in the edge's pinned image.
 */
export async function connectAndInspectOwnServer(
  deps: OwnServerDeps & Pick<PhaseDeps, "audit">,
  options: Pick<ConnectOwnServerOptions, "hostKey" | "login"> & {
    services?: Pick<OwnServerServices, "remote" | "homeDir" | "host"> | undefined;
    phase?: PhaseName;
    detail?: string;
  },
): Promise<{ session: OwnServerSession; facts: HostFacts }> {
  deps.reporter.step("Connecting to your server");
  const session = await connectOwnServer(deps, options);
  const second = session.connection.shares !== undefined;
  return {
    session,
    facts: await inspectOwnHost(deps, session, {
      ...options,
      ...(second ? { rootImage: SECOND_APP_ROOT_IMAGE } : {}),
    }),
  };
}

/** ssh's own words about a failed login: the last lines of its redacted output, for a hint. */
function sshSaid(deps: Pick<OwnServerDeps, "redactor">, stderr: string): string {
  const lines = redactOutput(stderr, deps.redactor.redact)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("**") && !/^@+$/.test(line));
  const text = lines.slice(-3).join(" / ").slice(0, 400);
  return text === "" ? "" : ` (ssh said: ${text})`;
}

const HOST_KEY_FAILED = /host key verification failed|remote host identification has changed/i;
const LOGIN_REFUSED = /permission denied|too many authentication failures/i;
/**
 * The key worked, but the account must set a new password first. Only sshd's own line, printed
 * after the login: PAM's "You are required to change your password" can precede a refusal.
 */
const PASSWORD_CHANGE = /password change required but no tty available/i;

/**
 * A key file's path in a command to copy: quoted only when a shell would split or change it, with
 * a leading `~/` left out of the quotes so the shell still expands it.
 */
function keyPathArg(path: string): string {
  if (/^[\w./~:-]+$/.test(path)) return path;
  return path.startsWith("~/") ? `~/${quotePath(path.slice(2))}` : quotePath(path);
}
const UNREACHABLE =
  /connection refused|timed out|no route to host|could not resolve|name or service not known|network is unreachable|connection closed|connection reset|kex_exchange_identification/i;

/**
 * Logs in once as the admin login (`true`, 30 seconds) and turns a failure into plain words: a
 * host key ssh refuses (the changed-key stop), a refused login (naming the user and key, and
 * `ssh-add` for a key with a passphrase), an account that must change its password first (the
 * user's to do, in a terminal), or a server that cannot be reached.
 */
async function testLogin(
  deps: Pick<OwnServerDeps, "redactor">,
  remote: RemoteExec,
  connection: OwnServerConnection & { hostKey: string },
  {
    where,
    words,
    tunnel,
    server,
  }: { where: string; words: LoginWords; tunnel: boolean; server: string | undefined },
): Promise<void> {
  const { noun, fix } = words;
  const gone = words.gone === undefined ? "" : ` ${words.gone}`;
  const unreachable = (detail: string) =>
    new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not reach SSH on ${noun} at ${where}. Nothing was changed.`,
      {
        hint: tunnel
          ? `${OVER_TUNNEL} ${TUNNEL_DOWN_HINT}${gone}${detail}`
          : `Check that ${noun} is on and that this computer can reach it on that port (a firewall or router may block it). If the address or port is wrong, fix them with ${fix}, then try again.${gone}${detail}`,
      },
    );
  let result: CommandResult;
  try {
    result = await remote.run("true", { timeoutMs: 30_000 });
  } catch (error) {
    // A key file OpsCrew can't use says so itself: nothing was sent to the server.
    if (error instanceof OpsCrewError && error.code !== "COMMAND_FAILED") throw error;
    throw unreachable(sshSaid(deps, errorMessage(error)));
  }
  if (result.exitCode === 0) return;
  const detail = sshSaid(deps, result.stderr);
  const key =
    connection.agent || connection.keyPath === undefined
      ? ""
      : `-i ${keyPathArg(connection.keyPath)} `;
  if (HOST_KEY_FAILED.test(result.stderr)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      words.changedKey?.message ??
        `The SSH host key of ${noun} at ${where} is not the one you confirmed (${connection.hostKey}), so ssh refused to log in. OpsCrew stopped and changed nothing.`,
      {
        hint: `${words.changedKey?.hint ?? changedKeyHint(server)}${detail}`,
      },
    );
  }
  if (LOGIN_REFUSED.test(result.stderr)) {
    const add =
      connection.agent || connection.keyPath === undefined
        ? "Make sure your SSH agent holds the key (`ssh-add -l` lists them; `ssh-add <your key file>` adds one, also a key with a passphrase)."
        : `If the key has a passphrase, add it to your SSH agent first (\`ssh-add ${keyPathArg(connection.keyPath)}\`): OpsCrew never asks for a passphrase.`;
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `${upperFirst(noun)} at ${where} refused the login as ${connection.user} with ${sshKeyWords(connection)}. Nothing was changed.`,
      {
        hint: `Check that ${connection.user} may log in with this key (its public key must be in that user's ~/.ssh/authorized_keys on ${noun}). ${add} If the user or key is wrong, fix them with ${fix}.${detail}`,
      },
    );
  }
  if (PASSWORD_CHANGE.test(result.stderr)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${upperFirst(noun)} at ${where} accepted the login as ${connection.user} with ${sshKeyWords(connection)}, but the account must change its password before it can run anything. Nothing was changed.`,
      {
        hint: `The key works, so another key or another try won't help. Run \`ssh ${key}-p ${connection.port} ${connection.user}@${connection.host}\` in your own terminal, set the new password there (it may ask for the current one first, usually the temporary one your provider gave you), then run the command again. OpsCrew never asks for or stores either password.${detail}`,
      },
    );
  }
  if (result.timedOut === true || UNREACHABLE.test(result.stderr)) throw unreachable(detail);
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The test login to ${noun} at ${where} as ${connection.user} failed (exit code ${result.exitCode}). Nothing was changed.`,
    {
      hint: `Try \`ssh ${key}-p ${connection.port} ${connection.user}@${connection.host} true\` yourself to see what goes wrong, fix it, then run the command again.${detail}`,
    },
  );
}

/**
 * A function that opens NEW SSH connections (never a reused one: `ControlMaster=no`,
 * `ControlPath=none`) as the deploy user with the project's deploy key and as the user's own
 * admin login, and resolves true only when both log in. Without `deployKeyFile` (a runner machine,
 * where deploy has no SSH key) only the admin login is checked. The host adapter calls it after an
 * SSH or firewall change and lets the server undo the change on its own otherwise.
 */
export function ownServerLoginCheck(
  deps: Pick<OwnServerDeps, "paths" | "runner" | "env" | "redactor">,
  session: Pick<OwnServerSession, "connection" | "knownHostsFile" | "reach">,
  options: { deployKeyFile?: string; homeDir?: string },
): () => Promise<boolean> {
  const { connection, knownHostsFile } = session;
  const at = session.reach ?? connection;
  const login = async (user: string, keyFile: string | undefined) => {
    const remote = new SshRemoteExec({
      host: at.host,
      port: at.port,
      user,
      ...(keyFile !== undefined ? { keyFile } : {}),
      userKey: { homeDir: deps.paths.homeDir, redactor: deps.redactor },
      knownHostsFile,
      runner: deps.runner,
      fresh: true,
    });
    try {
      return (await remote.run("true", { timeoutMs: 30_000 })).exitCode === 0;
    } catch {
      return false;
    }
  };
  return async () =>
    (options.deployKeyFile === undefined || (await login("deploy", options.deployKeyFile))) &&
    (await login(connection.user, ownServerKeyFile(connection, deps.env, options.homeDir)));
}

/** What {@link inspectOwnServer} found. */
export interface InspectedOwnServer {
  /** Everything inspection read (host adapter facts). */
  facts: HostFacts;
  /** The facts design needs (architecture, CPUs, memory, free disk, OS). */
  server: OwnServerFacts;
}

const GIB = 1024 ** 3;

/** `x` GB with one decimal, rounded down (a server never seems bigger than it is). */
function gigabytes(bytes: number): number {
  return Math.floor((bytes / GIB) * 10) / 10;
}

/**
 * Design's view of the inspected server ({@link OwnServerFacts}): architecture, CPUs, memory and
 * free disk in GB (GiB, as providers label sizes) and the operating system's name.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the architecture is neither amd64 nor arm64.
 */
export function ownServerFacts(facts: HostFacts): OwnServerFacts {
  if (facts.arch !== "amd64" && facts.arch !== "arm64") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your server's processor architecture is ${facts.arch || facts.machine || "unknown"}; OpsCrew supports amd64 and arm64.`,
      { hint: "Use a 64-bit server (x86-64 or ARM64). On a Raspberry Pi, install the 64-bit OS." },
    );
  }
  const os = facts.os.prettyName.trim().slice(0, 100);
  return OwnServerFactsSchema.parse({
    arch: facts.arch,
    vcpus: Math.max(1, facts.cpus),
    memoryGb: gigabytes(facts.memoryBytes),
    diskFreeGb: gigabytes(facts.diskFreeBytes),
    ...(os !== "" ? { os } : {}),
  });
}

/**
 * Inspects the server through the host adapter (`inspectHost`: fixed, read-only commands; it never
 * changes anything) and maps the facts to design's {@link OwnServerFacts}. Callers connect first
 * with {@link connectOwnServer}.
 */
export async function inspectOwnServer(
  session: Pick<OwnServerSession, "remote">,
  options: { inspect?: (remote: RemoteExec) => Promise<HostFacts> } = {},
): Promise<InspectedOwnServer> {
  const facts = await (options.inspect ?? inspectHost)(session.remote);
  return { facts, server: ownServerFacts(facts) };
}

/** `value` when it is a public address of the family (`isPublicAddress`, as inspection judges it). */
function publicAddress(value: string | undefined, family: "ipv4" | "ipv6"): string | undefined {
  if (value === undefined || !(family === "ipv4" ? z.ipv4() : z.ipv6()).safeParse(value).success) {
    return undefined;
  }
  return isPublicAddress(value) ? value : undefined;
}

/**
 * The public addresses DNS points to when the internet reaches the server directly: the ones
 * recorded earlier (`own.publicIpv4/6`), else the address OpsCrew connects to when it is a public
 * IP, else the public addresses inspection found on the server's interfaces. `undefined` without a
 * public IPv4 address. Local state only: never write them to committed files.
 */
export function ownServerPublicAddress(
  connection: Pick<OwnServerConnection, "host" | "publicIpv4" | "publicIpv6">,
  facts?: Pick<HostFacts, "addresses">,
): ServerAddress | undefined {
  const found = (family: "ipv4" | "ipv6") =>
    facts?.addresses.find((a) => a.family === family && a.public)?.address;
  const ipv4 =
    connection.publicIpv4 ??
    publicAddress(connection.host, "ipv4") ??
    publicAddress(found("ipv4"), "ipv4");
  if (ipv4 === undefined) return undefined;
  const ipv6 =
    connection.publicIpv6 ??
    publicAddress(connection.host, "ipv6") ??
    publicAddress(found("ipv6"), "ipv6");
  return { ipv4, ...(ipv6 !== undefined ? { ipv6 } : {}) };
}
