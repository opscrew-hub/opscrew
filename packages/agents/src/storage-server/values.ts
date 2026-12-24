/**
 * The app's values for its storage server of kind `sftp-links` (feature 076, plan design 9): the
 * links' signing key and the SFTP key pair, generated once on this computer and kept with the
 * generated values (FR-7627), and the eight `STORAGE_*` values the app gets (FR-7626).
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { STORAGE_SFTP_USER } from "@opscrew/connector-ssh-host";
import {
  type DeployPlan,
  type ExtraServer,
  networkMemberAddress,
  type StorageServer,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import {
  changeGenerated,
  generatedValuesFile,
  registerStorageValues,
  StorageValuesSchema,
} from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { generateEd25519KeyPair } from "../shared/ssh-keys";

/** The storage server's generated values (`storage` in `generated_values.json`). */
export type StorageValues = z.output<typeof StorageValuesSchema>;

/** A server of the plan that is its storage server of kind `sftp-links`. */
export type LinksServer = ExtraServer & { storage: StorageServer & { kind: "sftp-links" } };

/** The plan's storage server of kind `sftp-links`; undefined without one. */
export function linksServer(plan: Pick<DeployPlan, "servers">): LinksServer | undefined {
  return plan.servers?.find(
    (server): server is LinksServer => server.storage?.kind === "sftp-links",
  );
}

/**
 * The storage server's generated values (FR-7627): those the generated values keep, else made now
 * and kept there (0600): key 1 with 32 bytes of `random` as its secret, and an SFTP key pair made
 * as the deploy key is. Either way the secret and the private key are registered with the
 * redactor; neither is printed.
 * @throws OpsCrewError `ARTIFACT_INVALID` when the generated values are damaged: they are never
 * overwritten ({@link changeGenerated}).
 */
export async function ensureStorageValues(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  random: (size: number) => Buffer = nodeRandomBytes,
): Promise<StorageValues> {
  const raw = await readValidJson(generatedValuesFile(deps), z.looseObject({}));
  let values = StorageValuesSchema.safeParse(raw?.storage).data;
  if (values === undefined) {
    const secret = random(32).toString("hex");
    const pair = generateEd25519KeyPair(`opscrew-sftp@${deps.paths.projectId}`, random);
    const made: StorageValues = {
      key: 1,
      secret,
      sftpPrivateKey: pair.privateKeyOpenSsh,
      sftpPublicKey: pair.publicKeyOpenSsh,
    };
    await changeGenerated(deps, (file) => ({ ...file, storage: made }));
    values = made;
  }
  registerStorageValues(deps.redactor, values);
  return values;
}

/** Where the app reaches its storage server's SFTP, besides the server's private address. */
export interface StorageSftpReach {
  /** The port the storage server's sshd listens on, over the private network. */
  port: number;
  /** The storage server's pinned host key, as the join recorded it: known_hosts lines. */
  knownHosts: string;
}

/**
 * The `<type> <base64>` of the host key `knownHosts` pins: the Ed25519 key when there is one, else
 * the first.
 */
function pinnedHostKey(knownHosts: string): string | undefined {
  const keys = knownHosts
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 3 && !fields[0]?.startsWith("#"))
    .map((fields) => `${fields[1]} ${fields[2]}`);
  return keys.find((key) => key.startsWith("ssh-ed25519 ")) ?? keys[0];
}

/** The names of the app's eight `STORAGE_*` values ({@link storageServerValues}). */
export const STORAGE_SERVER_NAMES = [
  "STORAGE_URL",
  "STORAGE_SIGNING_KEY_ID",
  "STORAGE_SIGNING_SECRET",
  "STORAGE_SFTP_HOST",
  "STORAGE_SFTP_PORT",
  "STORAGE_SFTP_USER",
  "STORAGE_SFTP_PRIVATE_KEY",
  "STORAGE_SFTP_HOST_KEY",
] as const;

/**
 * The app's eight `STORAGE_*` values for the plan's storage server of kind `sftp-links`, by name
 * (plan, "The app's values"): its URL, the signing key's id and secret, and its SFTP login (the
 * server's private address, `sftp`'s port, the user, the private key and the pinned host key).
 * `STORAGE_SIGNING_SECRET` and `STORAGE_SFTP_PRIVATE_KEY` are secrets.
 */
export function storageServerValues(
  plan: DeployPlan,
  values: StorageValues,
  sftp: StorageSftpReach,
): Record<(typeof STORAGE_SERVER_NAMES)[number], string> {
  const server = linksServer(plan);
  if (server === undefined) throw new Error("The plan has no storage server of kind sftp-links.");
  const host = networkMemberAddress(plan.network, server.name);
  if (host === undefined) {
    throw new Error(`Server ${server.name} has no address on the app's private network.`);
  }
  const hostKey = pinnedHostKey(sftp.knownHosts);
  if (hostKey === undefined) throw new Error(`No host key of server ${server.name} is pinned.`);
  return {
    STORAGE_URL: `https://${server.storage.hostname}`,
    STORAGE_SIGNING_KEY_ID: `k${values.key}`,
    STORAGE_SIGNING_SECRET: values.secret,
    STORAGE_SFTP_HOST: host,
    STORAGE_SFTP_PORT: String(sftp.port),
    STORAGE_SFTP_USER,
    STORAGE_SFTP_PRIVATE_KEY: values.sftpPrivateKey,
    STORAGE_SFTP_HOST_KEY: hostKey,
  };
}
