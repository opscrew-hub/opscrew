/**
 * Provision of a server OpsCrew creates on the user's own hardware and then sets up as a server
 * the user owns (ADR 0029 D15; 074 design 5 and 8). Before the infrastructure plan: the root's
 * variables from `.opscrew/server.json` (`created`), never in a file, and a look for a server of
 * the app's that the infrastructure state doesn't know. Once the approved apply created the
 * server: the hand-off to the own-server flow, with its address from the root's outputs, a bounded
 * wait for SSH from this computer, its host key confirmed and pinned as on a first contact, its
 * login recorded as `own` and, at home, its network read and checked. The creator's credential
 * check runs before every engine run (`projectEngine`), and its firewall follows every apply
 * (`planAndApply`'s `syncFirewalls`).
 */
import { readFile } from "node:fs/promises";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import type { PhaseName, ServerSnapshotApi, VpsConnector } from "@opscrew/contracts";
import { durationText, isPpk, OpsCrewError, publicKeyFromPpk, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider, ordersInLocation } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { type CreatedTarget, createdServerUnknown } from "../design/created";
import { designHome, recordHomeDesign } from "../design/home";
import { readHomeNetwork } from "../home/network";
import { ISP_TERMS } from "../home/texts";
import { addressHost } from "../interview/own-server";
import { vpsConnector } from "../providers";
import { stringOutput } from "../shared/engine";
import { credentialsMissing } from "../shared/errors";
import { boundHostAdapter } from "../shared/host-plan";
import {
  connectAndInspectOwnServer,
  type OwnServerSession,
  ownServerKeyFile,
} from "../shared/own-server";
import {
  type AdoptedServer,
  adoptedAnswers,
  adoptsServers,
  type CreatedServer,
  createdAnswers,
  type OwnHome,
  type OwnServerConnection,
  readAdoptedServer,
  readCreatedServer,
  readOwnServer,
  recordCreatedServer,
  recordOwnServer,
  type ServerAddress,
} from "../shared/server-record";
import { pollUntil, scanHostKeys } from "../shared/wait";
import type { OwnServerServices, ProvisionServices } from "./types";

export type { CreatedTarget };

/** The own target's `created`; `undefined` for any other plan. */
export function createdTarget(plan: Pick<DeployPlan, "target">): CreatedTarget | undefined {
  return plan.target.provider === "own" ? plan.target.created : undefined;
}

/**
 * Whether provision still hands the server OpsCrew creates for `plan` off ({@link handOffCreated}):
 * until the infrastructure state (`outputs`) holds it (`server_id`, `created_ipv4`), the recorded
 * login (`own`) is the one to that address, never an earlier server's, and, at home, SSH's sources
 * are recorded (by the hand-off or by design's read of the network). `false` for any other plan.
 */
export function createdHandOffPending(
  plan: Pick<DeployPlan, "target">,
  outputs: Readonly<Record<string, unknown>> | undefined,
  own: Pick<OwnServerConnection, "host" | "home"> | undefined,
): boolean {
  if (createdTarget(plan) === undefined) return false;
  const all = outputs ?? {};
  const address = stringOutput(all, "created_ipv4");
  if (stringOutput(all, "server_id") === undefined || address === undefined) return true;
  if (own?.host !== address) return true;
  const home = plan.target.provider === "own" && plan.target.home !== undefined;
  return home && own.home?.sshFrom === undefined;
}

/**
 * `outputs` (the infrastructure state's) with `created_ipv4` the address the creator reports for
 * the state's server now (`serverAddress`): a DHCP lease can change after OpsCrew created the
 * server, and the state keeps the address it had then. Only for a server on `dhcp` that the state
 * holds (`server_id`), and only when the creator's servers (default: its connector's) read
 * addresses. `outputs` itself otherwise, and while the creator can't tell (said as a warning).
 */
export async function withCurrentAddress(
  deps: Pick<PhaseDeps, "paths" | "env" | "fetch" | "redactor" | "version" | "reporter">,
  input: {
    plan: Pick<DeployPlan, "target">;
    outputs: Readonly<Record<string, unknown>>;
    servers?: Pick<ServerSnapshotApi, "serverAddress">;
  },
): Promise<Readonly<Record<string, unknown>>> {
  const created = createdTarget(input.plan);
  const id = stringOutput(input.outputs, "server_id");
  if (created === undefined || id === undefined) return input.outputs;
  if ((await readCreatedServer(deps.paths))?.address !== "dhcp") return input.outputs;
  const servers = input.servers ?? vpsConnector(created.provider, deps).servers;
  if (servers?.serverAddress === undefined) return input.outputs;
  const address = await servers.serverAddress(id);
  if (address !== undefined) return { ...input.outputs, created_ipv4: address };
  deps.reporter.warn(
    "The guest agent didn't report the VM's address; using the one in the infrastructure state.",
  );
  return input.outputs;
}

/**
 * The created server's words: `the new VM on <its provider>` (`the server you ordered` for one
 * OpsCrew adopts), what OpsCrew did to it, and where the user manages it.
 */
function words(created: CreatedTarget): {
  noun: string;
  on: string;
  console: string;
  done: "created" | "adopted";
} {
  const provider = cloudProvider(created.provider);
  const adopted = adoptsServers(created.provider);
  return {
    noun: adopted ? `${provider.serverNoun} you ordered` : `new ${provider.serverNoun}`,
    on: provider.displayName,
    console: adopted ? provider.texts.runbook.console : provider.texts.destroy.console,
    done: adopted ? "adopted" : "created",
  };
}

/** A key line of a `.pub` file or of `ssh-add -L`; its comment is left out. */
const PUBLIC_KEY_LINE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,3})(?:\s|$)/;

/** Every public key in `text`, one per line, as `<type> <base64>`. */
function publicKeys(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => {
    const match = PUBLIC_KEY_LINE.exec(line.trim());
    return match === null ? [] : [`${match[1]} ${match[2]}`];
  });
}

/** What every stop about the admin key says to do. */
const NAME_THE_KEY =
  "Name the key file in `opscrew interview` (server.key, the path to your private key such as ~/.ssh/id_ed25519), then run the command again.";

/** The variable that gives the admin public key on a runner without the key file or an agent. */
const ADMIN_KEY_VARIABLE = "OPSCREW_ADMIN_SSH_PUBLIC_KEY";

/**
 * The key in {@link ADMIN_KEY_VARIABLE}'s `value`, as `<type> <base64>`. The key is public, but
 * the stop never repeats the value.
 * @throws OpsCrewError `PHASE_PRECONDITION` unless `value` is exactly one public key line of a
 * type OpsCrew accepts.
 */
function variableKey(value: string): string {
  const lines = value.trim().split(/\r?\n/);
  const [key] = publicKeys(value);
  if (lines.length === 1 && key !== undefined) return key;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${ADMIN_KEY_VARIABLE} must hold exactly one OpenSSH public key line, and it holds ${lines.length === 1 ? "no public key of a type OpsCrew accepts" : `${lines.length} lines`}. Nothing was changed.`,
    {
      hint: `Set ${ADMIN_KEY_VARIABLE} to the one line of the admin key's .pub file (ssh-ed25519, ssh-rsa, ecdsa-sha2-nistp256/384/521, sk-ssh-ed25519@openssh.com or sk-ecdsa-sha2-nistp256@openssh.com), then run the command again.`,
    },
  );
}

/**
 * The public half of the login OpsCrew records for the server it creates (074 design 5), which
 * the server gets when it is created: `OPSCREW_ADMIN_SSH_PUBLIC_KEY` when set (a run on the user's
 * own runner, which has neither the key file nor an agent); otherwise the key file's `.pub` beside
 * it, else a PuTTY key file's own public key (any other private key is never used), or with the SSH
 * agent the one key it holds (`ssh-add -L`).
 * @throws OpsCrewError `PHASE_PRECONDITION` before anything changes when the variable holds
 * anything but one public key line, the `.pub` file is missing or holds no key, or the agent holds
 * no key or several; `INVALID_INPUT` for a PuTTY key file OpsCrew can't use (`publicKeyFromPpk`).
 */
export async function adminPublicKey(
  deps: Pick<PhaseDeps, "env" | "runner" | "redactor">,
  created: Pick<CreatedServer, "agent" | "keyPath">,
  homeDir?: string,
): Promise<string> {
  const value = deps.env[ADMIN_KEY_VARIABLE];
  if (value !== undefined && value !== "") return variableKey(value);
  if (created.agent) {
    const listed = await deps.runner.run("ssh-add", ["-L"], { timeoutMs: 15_000 });
    const keys = listed.exitCode === 0 ? publicKeys(listed.stdout) : [];
    const [key] = keys;
    if (keys.length === 1 && key !== undefined) return key;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      keys.length === 0
        ? "OpsCrew needs the public half of the SSH key it logs in to the server with, and your SSH agent holds no key (`ssh-add -L` lists none). Nothing was changed."
        : `OpsCrew needs the public half of the SSH key it logs in to the server with, and your SSH agent holds ${keys.length} keys, so OpsCrew can't tell which one. Nothing was changed.`,
      { hint: NAME_THE_KEY },
    );
  }
  const file = `${ownServerKeyFile(created, deps.env, homeDir)}`;
  const [key] = publicKeys(await readFile(`${file}.pub`, "utf8").catch(() => ""));
  if (key !== undefined) return key;
  const ppk = await readFile(file).catch(() => undefined);
  if (ppk !== undefined && isPpk(ppk.toString("latin1"))) {
    return publicKeyFromPpk(ppk, file, deps.redactor);
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew needs the public half of the SSH key it logs in to the server with, ${created.keyPath}.pub, which is not on this computer or holds no public key. Nothing was changed.`,
    {
      hint: `Write it from the key with \`ssh-keygen -y -f ${created.keyPath} > ${created.keyPath}.pub\`, or ${NAME_THE_KEY[0]?.toLowerCase()}${NAME_THE_KEY.slice(1)}`,
    },
  );
}

/** The root variables of a created server (074 design 5), passed only as `TF_VAR_*`. */
export const CREATED_VARIABLES = {
  address: "TF_VAR_created_address",
  gateway: "TF_VAR_created_gateway",
  adminKey: "TF_VAR_admin_ssh_public_key",
} as const;

/**
 * The root variables of a server OpsCrew adopts (ADR 0029, D14), passed only as `TF_VAR_*`: its id
 * in the provider's panel and its addresses as the provider listed them.
 */
export const ADOPTED_VARIABLES = {
  serverId: "TF_VAR_adopted_server_id",
  ipv4: "TF_VAR_adopted_ipv4",
  ipv6: "TF_VAR_adopted_ipv6",
} as const;

/**
 * The root variables of a host-plan server OpsCrew orders in a declared provider location
 * (OVHcloud VPS), passed only as `TF_VAR_*` before the plan so the plan hash holds them.
 */
export const ORDERED_VARIABLES = {
  adminKey: "TF_VAR_admin_ssh_public_key",
  imageId: "TF_VAR_created_image_id",
} as const;

/** Stable SHA-256 fingerprint of an OpenSSH public key line, used to guard against accidental VPS rebuilds. */
export function adminKeyDigest(publicKey: string): string {
  return sha256Hex(publicKey.trim());
}

/**
 * Sets the created server's root variables in `env` from `.opscrew/server.json` → `created`, never
 * in a file (074 design 5): on own hardware, its address with its prefix (or `dhcp`), its gateway
 * (empty with `dhcp`) and the admin login's public key ({@link adminPublicKey}); for a server
 * ordered in a declared provider location (OVHcloud VPS), its admin public key and the cached
 * provider image id (`TF_VAR_created_image_id`, empty on the initial order plan or for a
 * replacement server and populated in `.opscrew/server.json` once resolved for that `server_id`),
 * never calling the provider API here and refusing if the admin SSH key changed after Plan 2
 * rebuilt the VPS; for a server OpsCrew adopts, from `adopted` instead ({@link ADOPTED_VARIABLES}).
 * Returns the record.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has no answers about the server, or
 * provision hasn't read an adopted server's address yet, when the admin key changed after Plan 2,
 * and from {@link adminPublicKey}.
 */
export async function setCreatedVariables(
  deps: Pick<PhaseDeps, "paths" | "env" | "runner" | "redactor">,
  created: CreatedTarget,
  env: Record<string, string | undefined>,
  options?: { serverId?: string; destroying?: boolean },
): Promise<CreatedServer | (AdoptedServer & { ipv4: string })> {
  if (adoptsServers(created.provider)) {
    const adopted = await readAdoptedServer(deps.paths);
    if (adopted === undefined) throw createdServerUnknown(created.provider);
    const { ipv4, ipv6 } = adopted;
    if (ipv4 === undefined) {
      const { serverNoun, displayName } = cloudProvider(created.provider);
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew hasn't read the address of the ${serverNoun} you ordered at ${displayName} yet. Nothing was changed.`,
        {
          hint: `Run \`opscrew provision\`: it reads it from ${displayName} before anything changes.`,
        },
      );
    }
    for (const address of [ipv4, ipv6]) {
      if (address !== undefined) deps.redactor.addName(address, "server-address");
    }
    env[ADOPTED_VARIABLES.serverId] = adopted.serverId;
    env[ADOPTED_VARIABLES.ipv4] = ipv4;
    env[ADOPTED_VARIABLES.ipv6] = ipv6;
    return { ...adopted, ipv4 };
  }
  const record = await readCreatedServer(deps.paths);
  if (record === undefined) throw createdServerUnknown(created.provider);
  if (ordersInLocation(created.provider)) {
    const definition = cloudProvider(created.provider);
    if (created.location === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `opscrew/plan.yaml has no target.created.location for the ${definition.displayName} ${definition.serverNoun}. Nothing was changed.`,
        { hint: "Run `opscrew design` again, which records the location." },
      );
    }
    const key = options?.destroying
      ? await adminPublicKey(deps, record).catch(() => "")
      : await adminPublicKey(deps, record);
    const sameServer =
      options?.serverId === undefined ||
      record.imageServerId === undefined ||
      record.imageServerId === options.serverId;
    if (
      !options?.destroying &&
      record.adminKeyFingerprint !== undefined &&
      sameServer &&
      adminKeyDigest(key) !== record.adminKeyFingerprint
    ) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The admin SSH key changed after the ${definition.displayName} ${definition.serverNoun} was rebuilt with your earlier key. Updating public_ssh_key on ${definition.displayName} rebuilds and wipes the ${definition.serverNoun}'s disk as an in-place update. Nothing was changed.`,
        {
          hint: `Restore the original admin SSH key (or unset ${ADMIN_KEY_VARIABLE}), or run \`opscrew destroy\` before replacing the ${definition.serverNoun}.`,
        },
      );
    }
    env[ORDERED_VARIABLES.adminKey] = key;
    env[ORDERED_VARIABLES.imageId] = sameServer ? (record.imageId ?? "") : "";
    return record;
  }
  if (record.address === undefined) {
    throw createdServerUnknown(created.provider);
  }
  const values = {
    [CREATED_VARIABLES.address]: record.address,
    [CREATED_VARIABLES.gateway]: record.gateway ?? "",
    [CREATED_VARIABLES.adminKey]: await adminPublicKey(deps, record),
  };
  for (const address of [addressHost(record.address), record.gateway]) {
    if (address !== undefined) deps.redactor.addName(address, "server-address");
  }
  Object.assign(env, values);
  return record;
}

/**
 * Resolves the provider's OS image UUID once for a newly ordered server (`server_id` from plan 1's
 * outputs), stores it in `.opscrew/server.json` → `created.imageId`, and returns it for plan 2
 * (rebuild with `image_id` + `public_ssh_key`). Fails closed when the provider connector does not
 * implement `resolveServerImageId`.
 */
export async function resolveOrderedServerImage(
  deps: Pick<PhaseDeps, "paths" | "env" | "fetch" | "redactor" | "version" | "reporter">,
  input: {
    plan: Pick<DeployPlan, "target">;
    outputs: Readonly<Record<string, unknown>>;
    connector?: Pick<VpsConnector, "resolveServerImageId">;
  },
): Promise<string> {
  const created = createdTarget(input.plan);
  if (
    created === undefined ||
    !ordersInLocation(created.provider) ||
    adoptsServers(created.provider)
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Only a server ordered in a declared provider location resolves an image id after creation.",
    );
  }
  const record = await readCreatedServer(deps.paths);
  if (record === undefined) throw createdServerUnknown(created.provider);
  const definition = cloudProvider(created.provider);
  const serverId = stringOutput(input.outputs, "server_id");
  if (serverId === undefined) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The ${definition.displayName} ${definition.serverNoun} was ordered, but the infrastructure state has no server_id output to look up its available images.`,
      { hint: "Run `opscrew provision` again after checking the server in the provider console." },
    );
  }
  if (record.imageId !== undefined && record.imageServerId === serverId) {
    return record.imageId;
  }
  const resolve =
    input.connector !== undefined
      ? input.connector.resolveServerImageId
      : vpsConnector(created.provider, deps).resolveServerImageId;
  if (resolve === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${definition.displayName} does not expose an image resolver for its ordered ${definition.serverNoun}s, so OpsCrew cannot rebuild it with your SSH key.`,
      {
        hint: `Check the ${definition.displayName} provider connector or upgrade OpsCrew, then run \`opscrew provision\` again.`,
      },
    );
  }
  const image = created.image ?? definition.offering.defaultImage;
  deps.reporter.step(`Resolving ${definition.displayName} image id for "${image}" on ${serverId}`);
  const imageId = await resolve(serverId, image);
  await recordCreatedServer(deps.paths, {
    ...record,
    provider: created.provider,
    imageId,
    imageServerId: serverId,
    ...(record.imageServerId === serverId && record.adminKeyFingerprint !== undefined
      ? { adminKeyFingerprint: record.adminKeyFingerprint }
      : {}),
  });
  return imageId;
}

/**
 * Records the admin SSH key fingerprint installed on `serverId` after Plan 2 (rebuild) succeeds,
 * so any later run with a different key is refused before Terraform would silently rebuild the VPS.
 */
export async function recordOrderedAdminKey(
  deps: Pick<PhaseDeps, "paths">,
  serverId: string,
  publicKey: string,
): Promise<void> {
  const record = await readCreatedServer(deps.paths);
  if (record === undefined || publicKey.trim() === "") return;
  await recordCreatedServer(deps.paths, {
    ...record,
    imageServerId: serverId,
    adminKeyFingerprint: adminKeyDigest(publicKey),
  });
}

/**
 * Before the infrastructure plan: stops when the creator lists a server with the app's tag that
 * the infrastructure state doesn't know (`known`, the state's `server_id` output; none before the
 * first apply), so OpsCrew never creates a second one or takes one over silently. The server the
 * interview named for OpsCrew to adopt is no such server: an adoption that stopped before its apply
 * tagged it. A read only.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the servers, before anything changes;
 * `CREDENTIALS_MISSING` when the creator can't be reached.
 */
export async function requireNoUnknownServer(
  deps: Pick<PhaseDeps, "paths" | "env" | "fetch" | "redactor" | "version">,
  input: {
    plan: DeployPlan;
    /** The infrastructure state's outputs; `undefined` without a state. */
    outputs: Readonly<Record<string, unknown>> | undefined;
    /** The creator's servers (default: its connector's). */
    servers?: Pick<ServerSnapshotApi, "findAppServers">;
    command: string;
  },
): Promise<void> {
  const created = createdTarget(input.plan);
  if (created === undefined) return;
  const servers = input.servers ?? vpsConnector(created.provider, deps).servers;
  if (servers === undefined) throw credentialsMissing(created.provider);
  const known = stringOutput(input.outputs ?? {}, "server_id");
  const named = adoptsServers(created.provider)
    ? (await readAdoptedServer(deps.paths))?.serverId
    : undefined;
  const app = input.plan.app.name;
  const unknown = (await servers.findAppServers(app)).filter(
    (server) => server.id !== known && server.id !== named,
  );
  if (unknown.length === 0) return;
  const { noun, on, console, done } = words(created);
  const ids = unknown.map((server) => `${server.name} (id ${server.id})`).join(", ");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    deps.redactor.redact(
      `${on} has ${unknown.length === 1 ? "a server" : `${unknown.length} servers`} tagged for ${app} that the infrastructure state doesn't know: ${ids}. OpsCrew stopped instead of ${done === "adopted" ? "adopting" : "creating"} the ${noun} again or taking ${unknown.length === 1 ? "it" : "one"} over. Nothing was changed.`,
    ),
    {
      hint: `If it is the app's server from a run on another computer, bring that computer's infrastructure state and .opscrew/server.json here (\`opscrew secrets restore\` brings them from your recovery copy). Otherwise remove it, or its tag, in ${console}. Then run \`${input.command}\` again.`,
    },
  );
}

/** How long OpsCrew waits for SSH on the server it created, and how often it looks. */
export const CREATED_SSH_WAIT = { timeoutMs: 5 * 60_000, intervalMs: 5_000 } as const;

/** The created server's address, id and admin login, from the root's outputs by name (T7410). */
function createdOutputs(
  created: CreatedTarget,
  outputs: Readonly<Record<string, unknown>>,
  command: string,
): { address: string; id: string; user: string } {
  const { noun, on } = words(created);
  const address = stringOutput(outputs, "created_ipv4");
  const id = stringOutput(outputs, "server_id");
  const user = stringOutput(outputs, "created_admin_user");
  if (address === undefined) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The ${noun} was created, but the infrastructure state has no address for it: with dhcp, its guest agent reported none to ${on} in time.`,
      {
        hint: `Check that the template has the guest agent installed and turned on (the guide's DHCP step), then run \`${command}\` again: it reads the address again and goes on.`,
      },
    );
  }
  if (id === undefined || user === undefined) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The infrastructure state has no ${id === undefined ? "id" : "admin login"} for the ${noun}, so OpsCrew can't set it up.`,
      { hint: `Run \`${command}\` again; it plans what is missing.` },
    );
  }
  return { address, id, user };
}

/**
 * Waits (bounded by {@link CREATED_SSH_WAIT}) until the created server at `address` answers SSH on
 * port 22 from this computer: it presents a host key, or answers with a key exchange this
 * computer's client can't run (the connection says so plainly).
 * @throws OpsCrewError `PHASE_PRECONDITION` when it never answers: run OpsCrew where it can.
 */
async function waitForSsh(
  deps: Pick<PhaseDeps, "runner" | "reporter">,
  created: CreatedTarget,
  input: {
    address: string;
    command: string;
    services: Pick<ProvisionServices, "sleep" | "now">;
  },
): Promise<void> {
  const { noun, on, console, done } = words(created);
  deps.reporter.step(
    `Waiting for SSH on the ${noun} (at most ${durationText(CREATED_SSH_WAIT.timeoutMs)})`,
  );
  const answered = await pollUntil(
    async () => {
      const scan = await scanHostKeys({ host: input.address, port: 22, runner: deps.runner });
      return scan.keys.length > 0 || scan.keyExchangeFailed ? true : undefined;
    },
    {
      ...CREATED_SSH_WAIT,
      ...(input.services.sleep !== undefined ? { sleep: input.services.sleep } : {}),
      ...(input.services.now !== undefined ? { now: input.services.now } : {}),
    },
  );
  if (answered) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew ${done} the ${noun} on ${on}, but it is not reachable from here: SSH at ${input.address} didn't answer this computer within ${durationText(CREATED_SSH_WAIT.timeoutMs)}. OpsCrew didn't set it up yet.`,
    {
      hint:
        done === "adopted"
          ? `Check in ${console} that the ${noun} runs and its SSH server answers on port 22, then run \`${input.command}\` again: it finds the ${noun} in the infrastructure state and goes on.`
          : `Run OpsCrew on a computer in the ${noun}'s network, or on a runner there, then run \`${input.command}\` again: it finds the ${noun} in the infrastructure state and goes on. If this computer is in that network, check in ${console} that the ${noun} started and its SSH server runs.`,
    },
  );
}

/** What {@link handOffCreated} leaves for the own-server flow. */
export interface CreatedHandOff {
  /** The connection to the created server (its host key pinned) and what inspection found. */
  session: OwnServerSession;
  facts: HostFacts;
  /** Its address on its network, as the root's outputs give it (DHCP's, or the one given). */
  address: ServerAddress;
}

/**
 * `error` after the apply created the server of `plan`: never "nothing was changed", which is no
 * longer true, and the server said to be there but not set up yet.
 */
export function createdStop(plan: Pick<DeployPlan, "target">, error: unknown): unknown {
  const created = createdTarget(plan);
  return created === undefined ? error : afterCreation(error, words(created));
}

/**
 * `error` after the server was created (or adopted): never "nothing was changed", which is no
 * longer true.
 */
function afterCreation(
  error: unknown,
  { noun, done }: Pick<ReturnType<typeof words>, "noun" | "done">,
): unknown {
  if (!(error instanceof OpsCrewError)) return error;
  const said = error.message.replace(/\s*Nothing was changed\./g, "");
  return new OpsCrewError(
    error.code,
    `${said} The ${noun} is ${done}; OpsCrew didn't set it up yet.`,
    { ...(error.hint !== undefined ? { hint: error.hint } : {}), cause: error },
  );
}

/**
 * After the approved apply created the server (074 design 8, steps 3 and 4): reads its address
 * (as given, or DHCP's, as the creator reports it now: {@link withCurrentAddress}), id and admin
 * login from the root's outputs by name, waits for SSH from this computer within a bound, records
 * `.opscrew/server.json` → `own` from `created` (`adopted` for a server OpsCrew adopts: the
 * address, port 22, the admin login, the key or the agent, how it is reached), then connects as on a first
 * contact (its host key confirmed, or named with `--host-key`, and pinned; a run going on at the
 * same address, or with the same server at a new address (`known`, the state's outputs before
 * this run's apply), keeps the key it pinned) and inspects it read-only. A server at home
 * ({@link checkCreatedHome}) then has its network read and checked.
 * The own-server flow goes on from the result (`prepareOwnServer`'s `inspected`).
 * @throws OpsCrewError when the outputs lack the server, it is not reachable from here, the
 * connection or the home's checks stop; each says the server is created but not set up yet.
 */
export async function handOffCreated(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    outputs: Readonly<Record<string, unknown>>;
    /** The infrastructure state's outputs before this run's apply; none without a state. */
    known?: Readonly<Record<string, unknown>> | undefined;
    hostKey: string | undefined;
    services: Pick<ProvisionServices, "sleep" | "now" | "provider"> & { own?: OwnServerServices };
    phase: PhaseName;
    command: string;
  },
): Promise<CreatedHandOff> {
  const { plan, command } = input;
  const created = createdTarget(plan);
  if (created === undefined) throw new Error("Only a server OpsCrew creates is handed off.");
  const named = words(created);
  const servers = input.services.provider?.servers;
  const outputs = await withCurrentAddress(deps, {
    plan,
    outputs: input.outputs,
    ...(servers !== undefined ? { servers } : {}),
  });
  const { address, id, user } = createdOutputs(created, outputs, command);
  const answers = await loginAnswers(deps, created);
  await waitForSsh(deps, created, { address, command, services: input.services });
  // Its login comes from the answers. A run going on at the same address keeps the host key it
  // pinned and what it read at home; at another address they are gone.
  const earlier = await readOwnServer(deps.paths);
  const same = earlier?.host === address && earlier.port === 22;
  // The same VM at a new address (its DHCP lease changed): the login was to the address the state
  // held before this run, for the server the state still holds. Unlike the same-address rule
  // above, only the host key goes along, and the VM must present it at its new address, so another
  // machine answering there stops as a changed key; what was read at home is read again.
  const known = input.known ?? {};
  const moved =
    !same &&
    earlier?.port === 22 &&
    earlier.host === stringOutput(known, "created_ipv4") &&
    stringOutput(known, "server_id") === id;
  await recordOwnServer(deps.paths, {
    host: address,
    port: 22,
    user,
    ...answers(same ? earlier.home : undefined),
    ...((same || moved) && earlier.hostKey !== undefined ? { hostKey: earlier.hostKey } : {}),
  });
  const own = input.services.own ?? {};
  try {
    const { session, facts } = await connectAndInspectOwnServer(deps, {
      hostKey: input.hostKey,
      services: { ...own, host: boundHostAdapter(own.host) },
      phase: input.phase,
    }).catch(async (error: unknown) => {
      // Refused or not reached at the new address: the login to the old one comes back, its key
      // still pinned, so one wrong read of the address can't drop the pin.
      if (moved) await recordOwnServer(deps.paths, earlier);
      throw error;
    });
    const home = await checkCreatedHome(deps, {
      plan,
      session,
      host: own.host,
      phase: input.phase,
    });
    return {
      session:
        home === undefined ? session : { ...session, connection: { ...session.connection, home } },
      facts,
      address: { ipv4: address },
    };
  } catch (error) {
    throw afterCreation(error, named);
  }
}

/**
 * The interview's answers the login to the server `created` is recorded with: `created`'s, with
 * `home` over what was read at home before (`createdAnswers`), or for a server OpsCrew adopts
 * `adopted`'s (`adoptedAnswers`).
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has no answers about the server.
 */
async function loginAnswers(
  deps: Pick<PhaseDeps, "paths">,
  created: CreatedTarget,
): Promise<(home: OwnHome | undefined) => ReturnType<typeof createdAnswers>> {
  if (adoptsServers(created.provider)) {
    const adopted = await readAdoptedServer(deps.paths);
    if (adopted === undefined) throw createdServerUnknown(created.provider);
    return () => adoptedAnswers(adopted);
  }
  const record = await readCreatedServer(deps.paths);
  if (record === undefined) throw createdServerUnknown(created.provider);
  return (home) => createdAnswers(record, home);
}

/**
 * A created server at home (design planned `target.home` before it existed), once it answers SSH
 * and before its host plan: reads the network on it (read-only), runs design's checks for a
 * server at home with that read and the plan as the previous plan, stops when they serve the site
 * over another address family than the plan's `target.home.ipv4` (design decides again), records
 * SSH's sources and the network's classification (`own.home`) and says what the home's address,
 * its carrier-grade NAT signs and the router's forwards are. `undefined` for any other server.
 * @throws OpsCrewError `PHASE_PRECONDITION` from design's checks, and when design must run again.
 */
async function checkCreatedHome(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    session: OwnServerSession;
    host: OwnServerServices["host"];
    phase: PhaseName;
  },
): Promise<NonNullable<OwnServerSession["connection"]["home"]> | undefined> {
  const { plan } = input;
  if (plan.target.provider !== "own" || plan.target.home === undefined) return undefined;
  const serving = input.session.connection.serve ?? "tunnel";
  const proxied = plan.dns.provider === "cloudflare" && plan.dns.proxied;
  deps.reporter.step("Reading your home network from the new server (read-only)");
  const network = await readHomeNetwork(deps, input.session, {
    host: input.host,
    proxied,
    phase: input.phase,
    detail: "the new server's home network",
  });
  const design = await designHome(deps, {
    serving,
    network,
    previous: plan,
    requirements: {
      // Only a domain on Cloudflare changes what design says (the address updater's token).
      dnsProvider: plan.dns.provider === "cloudflare" ? "cloudflare" : "other",
      ...(plan.dns.domain !== undefined ? { domain: plan.dns.domain } : {}),
    },
  });
  if (design === undefined) return undefined;
  if (design.ipv4 !== plan.target.home.ipv4) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Your new server at home serves the site over ${design.ipv4 ? "IPv4" : "IPv6"} on the network it has, but ${design.planFile} serves it over ${plan.target.home.ipv4 ? "IPv4" : "IPv6"} (target.home.ipv4: ${plan.target.home.ipv4}).`,
      {
        hint: `Run \`opscrew design${design.flags}\` again: it decides how your server at home serves the site now. Then run \`opscrew provision${design.flags}\` again.`,
      },
    );
  }
  await recordHomeDesign(deps.paths, design.record);
  // What design would have said had the server existed: the address, the carrier-grade NAT signs
  // and the router's forwards (the provider's terms and the updater's token were said then).
  const terms = design.lines.indexOf(ISP_TERMS);
  for (const line of terms < 0 ? design.lines : design.lines.slice(0, terms)) {
    deps.reporter.info(line);
  }
  return design.record;
}
