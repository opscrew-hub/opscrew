/**
 * Where the app's server reads the repository (feature 123, FR-12316): its address over SSH, as the Git
 * host's API says it, and the host's SSH key, which the plan pins. Only an installation asks the host; a
 * change of the keys goes by what was approved then.
 */

import type {
  GitPlatformClient,
  GitPlatformDefinition,
  GitPlatformRemote,
} from "@opscrew/contracts";
import { errorText, listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import type { ProvisionServices } from "../../provision/types";
import { gitPlatformConnectorFor, requirePlanRemote } from "../../shared/git-platform";
import { hostKeyFingerprint, keysFor, knownHostsName, scanHostKeys } from "../../shared/wait";

const UNCHANGED = "Nothing was changed.";

/** The repository at its Git host. */
export interface RepositoryHost {
  platform: GitPlatformDefinition;
  remote: GitPlatformRemote;
  client: GitPlatformClient;
}

/** @throws OpsCrewError `CREDENTIALS_MISSING` without a token for the plan's Git host. */
export async function repositoryHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "gitPlatform"> = {},
): Promise<RepositoryHost> {
  const { platform, remote } = await requirePlanRemote(deps, plan);
  const client =
    services.gitPlatform ??
    (await gitPlatformConnectorFor(deps, platform, remote.host, remote)).client;
  if (client === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `No ${platform.displayName} token found: set ${platform.credentials.envVars.join(" or ")}.`,
      { hint: platform.texts.tokenFixHint },
    );
  }
  return { platform, remote, client };
}

/** A repository's SSH address, and the machine it is on. */
export interface SshAddress {
  /** `ssh://git@host[:port]/owner/repo.git`. */
  url: string;
  host: string;
  port: number;
}

const USER = "[A-Za-z0-9_][A-Za-z0-9._-]*";
const HOST = "[A-Za-z0-9][A-Za-z0-9.-]*";
const PATH = "[A-Za-z0-9._~/-]+";
const SSH_URL = new RegExp(`^ssh://(${USER})@(${HOST})(?::(\\d{1,5}))?/(${PATH})$`);
const SCP_LIKE = new RegExp(`^(${USER})@(${HOST}):(${PATH})$`);

/** `text`, a URL or Git's short form `git@host:path`, as an address; `undefined` for any other. */
export function sshAddress(text: string): SshAddress | undefined {
  const url = SSH_URL.exec(text);
  const [, user, host, port, path] = url ?? [];
  const [, shortUser, shortHost, shortPath] = url === null ? (SCP_LIKE.exec(text) ?? []) : [];
  const at = host ?? shortHost;
  if (at === undefined) return undefined;
  const number = port === undefined ? 22 : Number(port);
  return {
    url: `ssh://${user ?? shortUser}@${at}${number === 22 ? "" : `:${number}`}/${(path ?? shortPath ?? "").replace(/^\/+/, "")}`,
    host: at,
    port: number,
  };
}

/** @throws OpsCrewError `PHASE_PRECONDITION` when the host gives the repository no SSH address. */
export async function repositoryAddress({
  platform,
  remote,
  client,
}: RepositoryHost): Promise<SshAddress> {
  const { sshUrl } = await client.getRepo(remote);
  const address = sshUrl === undefined ? undefined : sshAddress(sshUrl);
  if (address !== undefined) return address;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${platform.displayName} names no SSH address for ${remote.fullPath}${sshUrl === undefined ? "" : " that OpsCrew can use"}, and the app's server reads the repository over SSH. ${UNCHANGED}`,
    { hint: "Turn SSH on for Git there, then run the command again." },
  );
}

/** The Git host's SSH keys that the plan pins. */
export interface PinnedHost {
  /** As `known_hosts` lines. */
  lines: string[];
  fingerprints: string[];
  /**
   * Why OpsCrew takes them: they were approved before, this computer's own `known_hosts` has them, or
   * they are the ones the host shows now, which nobody has compared yet.
   */
  from: "approved" | "computer" | "scan";
}

/** The keys this user's own `known_hosts` has for `name`, by `ssh-keygen -F`, hashed names too. */
async function knownKeys(deps: Pick<PhaseDeps, "runner" | "env">, name: string): Promise<string[]> {
  const found = await deps.runner
    .run("ssh-keygen", ["-F", name], { env: deps.env, timeoutMs: 30_000 })
    .catch(() => undefined);
  if (found?.exitCode !== 0) return [];
  return found.stdout.split(/\r?\n/).flatMap((line) => {
    const [at = "", type, key] = line.trim().split(/\s+/);
    return type === undefined || key === undefined || /^[#@]/.test(at) ? [] : [`${type} ${key}`];
  });
}

/**
 * The SSH keys to pin for the Git host at `address`: those that the host shows now and that were approved
 * before (`pinned`, `known_hosts` lines) or this computer knows already. A host nobody knows yet is pinned by its
 * first key, and the plan says to compare it.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it shows others than this computer knows.
 */
export async function pinnedHost(
  deps: Pick<PhaseDeps, "runner" | "env">,
  { host, port }: SshAddress,
  pinned: string | undefined,
): Promise<PinnedHost> {
  const name = knownHostsName(host, port);
  const scan = await scanHostKeys({ host, port, runner: deps.runner }).catch((error: unknown) => {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't read the SSH host key of ${host}: ${errorText(error).replace(/\.$/, "")}. ${UNCHANGED}`,
      { hint: "Install OpenSSH on this computer, then run the command again." },
    );
  });
  const shown = scan.keys.map(({ type, key }) => `${type} ${key}`);
  if (shown.length === 0) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${host} showed this computer no SSH host key${scan.keyExchangeFailed ? ", because this computer's SSH is too old for it" : ""}, so OpsCrew can't pin it. ${UNCHANGED}`,
      {
        hint: scan.keyExchangeFailed
          ? "Update OpenSSH on this computer, then run the command again."
          : `Check that this computer reaches ${host} on port ${port}, then run the command again.`,
      },
    );
  }
  const take = (keys: readonly string[], from: PinnedHost["from"]): PinnedHost => ({
    lines: keys.map((key) => `${name} ${key}`),
    fingerprints: keys.map((key) => hostKeyFingerprint(key.split(" ")[1] ?? "")),
    from,
  });
  const approved = keysFor(pinned ?? "", name);
  // One of them is enough for the server to know the host; the others may be kinds it no longer shows.
  if (approved.some((key) => shown.includes(key))) return take(approved, "approved");
  const known = await knownKeys(deps, name);
  if (known.length === 0) return take(shown.slice(0, 1), "scan");
  const confirmed = shown.filter((key) => known.includes(key));
  if (confirmed.length > 0) return take(confirmed, "computer");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${host} shows other SSH host keys (${listText(take(shown, "scan").fingerprints)}) than this computer knows for it. Either the host has new ones, or someone is between this computer and the host. ${UNCHANGED}`,
    {
      hint: `Compare them with the ones the host publishes. Only when they are the same: \`ssh-keygen -R "${name}"\`, connect once with \`ssh\` and accept the key, then run the command again.`,
    },
  );
}
