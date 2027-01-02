/**
 * Signed releases that an app's server picks up by itself (`environment.signedReleases`, feature 123,
 * ADR 0048): the program (`program.ts`), the files the approved plan writes for it, the timer that starts
 * it, and the tag it takes for a release.
 */
import { type DeployPlan, type SigningKey, signingKeyBody } from "@opscrew/plan-schema";
import { BUILD_MEMORY_MB } from "../build";
import { SIGNED_RELEASE_PROGRAM } from "./program";
import { signedRunPath } from "./run";

export { SIGNED_RELEASE_PROGRAM, SIGNED_RELEASE_SCRIPT } from "./program";
export { BUILD_VALUES, renderSignedRunScript, SIGNED_RUN_SCRIPT, signedRunPath } from "./run";

/** The most minutes a signed release's build may take. */
export const SIGNED_BUILD_MINUTES = 60;

/** Root's folder (0700) with what the approved plan says of `app`, the read key and the last number. */
export const signedReleaseDir = (app: string) => `/etc/opscrew/releases/${app}`;

/** The program's folder (root's, 0755) with the record of `app`'s releases, which everyone may read. */
export const signedReleaseState = (app: string) => `/var/lib/opscrew/releases/${app}`;

/** What only the server's setup knows. */
export interface SignedReleaseServer {
  /** The repository's SSH address, `ssh://git@host/owner/repo.git`. */
  repository: string;
  /** The Git host's SSH keys, as `known_hosts` lines. */
  knownHosts: readonly string[];
  /** Random, made anew with each server and each move: 16 to 64 lower-case letters and digits. */
  deployment: string;
}

const REPOSITORY =
  /^ssh:\/\/[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/[A-Za-z0-9._~/-]+$/;
const KNOWN_HOST =
  /^(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[A-Za-z0-9][A-Za-z0-9.-]*\]:\d{1,5}) (?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/;
const DEPLOYMENT = /^[a-z0-9]{16,64}$/;

function signedReleases(plan: DeployPlan) {
  const signed = plan.environment?.signedReleases;
  if (signed === undefined) throw new Error("The plan has no signed releases.");
  return signed;
}

const lines = (all: readonly string[]) => `${all.join("\n")}\n`;

/**
 * Who may release, as OpenSSH's list of allowed signers. `git` is the namespace of Git's signatures: one
 * that the key made for something else is no release.
 */
export const allowedSigners = (keys: readonly SigningKey[]): string =>
  lines(keys.map(({ name, publicKey }) => `${name} namespaces="git" ${signingKeyBody(publicKey)}`));

/**
 * The files of {@link signedReleaseDir} that the approved plan writes, each by its name there. The read
 * key (`read_key`) is made on the server, and the last number (`number`) begins at 0 with each new
 * `deployment`.
 */
export function signedReleaseFiles(
  plan: DeployPlan,
  server: SignedReleaseServer,
): Record<"allowed_signers" | "known_hosts" | "settings", string> {
  const { keys, buildMemoryMb } = signedReleases(plan);
  if (!REPOSITORY.test(server.repository)) throw new Error("not a repository's SSH address");
  if (!DEPLOYMENT.test(server.deployment)) throw new Error("not a deployment's id");
  if (server.knownHosts.length === 0 || !server.knownHosts.every((line) => KNOWN_HOST.test(line))) {
    throw new Error("not a list of SSH host keys");
  }
  return {
    allowed_signers: allowedSigners(keys),
    known_hosts: lines(server.knownHosts),
    settings: lines([
      `repository=${server.repository}`,
      `environment=${plan.environment?.name ?? "prod"}`,
      `deployment=${server.deployment}`,
      `script=${signedRunPath(plan)}`,
      `build-memory=${buildMemoryMb ?? BUILD_MEMORY_MB}`,
      `build-minutes=${SIGNED_BUILD_MINUTES}`,
    ]),
  };
}

/** The timer's and its service's name for `app`: `opscrew-signed-release@<app>.timer`. */
export const signedReleaseUnit = (app: string, kind: "service" | "timer") =>
  `opscrew-signed-release@${app}.${kind}`;

/** The systemd units, the same on every server; each runs the program for the app after its `@`. */
export const SIGNED_RELEASE_UNITS: Readonly<Record<string, string>> = {
  "opscrew-signed-release@.service": `[Unit]
Description=OpsCrew: release what the owner of %i signed
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=${SIGNED_RELEASE_PROGRAM} %i
# The program has limits of its own for each of its steps, and for a release that hangs.
TimeoutStartSec=infinity
`,
  "opscrew-signed-release@.timer": `[Unit]
Description=OpsCrew: look each minute for a signed release of %i

[Timer]
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
`,
};

/** A release as its signed tag says it. */
export interface SignedRelease {
  deployment: string;
  number: number;
  action: "deploy" | "rollback";
  /** When the server no longer takes it. */
  expires: Date;
}

/** The name of a release's tag. */
export function releaseTagName(plan: DeployPlan, number: number): string {
  return `opscrew/${plan.app.name}/${plan.environment?.name ?? "prod"}/${number}`;
}

/** The one line a release's tag says: `git tag -s -m "<this>" <its name> <commit>` signs a release. */
export function releaseTagMessage({ deployment, number, action, expires }: SignedRelease): string {
  const until = `${expires.toISOString().slice(0, 19)}Z`;
  return `opscrew-release deployment=${deployment} number=${number} action=${action} expires=${until}`;
}

const TAG_MESSAGE =
  /^opscrew-release deployment=([a-z0-9]+) number=(\d{1,9}) action=(deploy|rollback) expires=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/;

/** The release that `message` is {@link releaseTagMessage}'s line for; `undefined` for any other text. */
export function parseReleaseTagMessage(message: string): SignedRelease | undefined {
  const [, deployment, number, action, expires] = TAG_MESSAGE.exec(message) ?? [];
  const until = new Date(expires ?? Number.NaN);
  if (deployment === undefined || Number.isNaN(until.getTime())) return undefined;
  return {
    deployment,
    number: Number(number),
    action: action as SignedRelease["action"],
    expires: until,
  };
}
