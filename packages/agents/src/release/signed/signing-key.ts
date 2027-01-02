/**
 * The key that Git on this computer signs with (feature 123, FR-12314). Git says it itself: it signs a tag
 * in a throwaway repository with the project's own settings, and the signature holds the public key. So a
 * key file, an SSH agent, a password manager and a security key all work, and what was tried is what a
 * release does later. OpsCrew never sees the private key.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFingerprint } from "@opscrew/connector-ssh-host";
import type { CommandResult, CommandRunner } from "@opscrew/contracts";
import { errorText, NodeCommandRunner, OpsCrewError } from "@opscrew/core";
import { allowedSigners } from "@opscrew/iac-templates";
import { type SigningKey, signingKeyBody } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { harmless } from "../show";

/** As long as a person may take to find the security key, or to type a passphrase. */
const SIGN_MS = 180_000;

/** The tag's message, which is no release's. */
const MESSAGE = "OpsCrew's test of this computer's signing key. It releases nothing.";
const TEST = "a test tag";

/** What a test signature showed. */
export interface TestSignature {
  /** The key as OpenSSH writes it, without a comment. */
  publicKey: string;
  fingerprint: string;
  /** Its name in the plan; absent when the plan doesn't have it. */
  name?: string;
}

/** Whether a key is in a security key's chip, which asks for a touch before it signs. */
export const needsTouch = (publicKey: string): boolean => publicKey.startsWith("sk-");

type KeyDeps = Pick<PhaseDeps, "paths" | "runner" | "terminal" | "env" | "reporter">;

/** Runs Git for a signature: it may ask for a passphrase in the terminal. */
export const terminalOf = (deps: Pick<PhaseDeps, "terminal">): CommandRunner =>
  deps.terminal ?? new NodeCommandRunner({ terminal: true });

/** Git's environment variables for these settings, which win over every file's. */
export function settingsEnv(
  settings: readonly (readonly [string, string])[],
): Record<string, string> {
  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], at) => [
      [`GIT_CONFIG_KEY_${at}`, key],
      [`GIT_CONFIG_VALUE_${at}`, value],
    ]),
  ]);
}

/** How to get a signing key, for a computer whose Git has none. */
export const MAKE_A_KEY = [
  "Make a key for it once:",
  "  1. `ssh-keygen -t ed25519-sk -f ~/.ssh/opscrew-release` for a security key such as a YubiKey. OpsCrew recommends it: each release then needs a touch, so no program on this computer can sign one without you. Without such a key: `ssh-keygen -t ed25519 -f ~/.ssh/opscrew-release`, with a passphrase.",
  "  2. `git config gpg.format ssh`",
  "  3. `git config user.signingkey ~/.ssh/opscrew-release.pub`",
  "Then run the command again. Keep the key on this computer: whoever has it can run any code on your server.",
].join("\n");

const UNCHANGED = "Nothing was changed.";

/** The project's settings for signatures and for who signs, as Git reads them. */
async function signingSettings(deps: KeyDeps): Promise<[string, string][]> {
  const { stdout } = await deps.runner.run(
    "git",
    ["config", "--null", "--get-regexp", "^(gpg|user)[.]"],
    { cwd: deps.paths.root, env: deps.env, timeoutMs: 30_000 },
  );
  return stdout.split("\0").flatMap((entry): [string, string][] => {
    const end = entry.indexOf("\n");
    return end > 0 ? [[entry.slice(0, end), entry.slice(end + 1)]] : [];
  });
}

const last = (settings: readonly (readonly [string, string])[], name: string) =>
  settings.filter(([key]) => key === name).at(-1)?.[1];

/** Why Git made no signature of `what`, in its own last words. */
function notSigned(result: CommandResult, what: string): OpsCrewError {
  if (result.timedOut === true) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `Git waited ${SIGN_MS / 60_000} minutes for your signing key and got no signature. ${UNCHANGED}`,
      { hint: "Have the security key or the passphrase at hand, then run the command again." },
    );
  }
  const said = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const why = said.find((line) => line.startsWith("error:")) ?? said.at(-1) ?? "it gave no reason";
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `Git on this computer couldn't sign ${what}: ${harmless(why.replace(/^(error|fatal): /, ""))}. ${UNCHANGED}`,
    {
      hint: `Make \`git tag -s\` work here first. \`git config --get user.signingkey\` names the key.\n${MAKE_A_KEY}`,
    },
  );
}

/** The public key in an SSH signature (OpenSSH's PROTOCOL.sshsig): after the magic and the version. */
export function keyInSignature(tag: string): string | undefined {
  const armored = /-----BEGIN SSH SIGNATURE-----([\s\S]+?)-----END SSH SIGNATURE-----/.exec(
    tag,
  )?.[1];
  const blob = Buffer.from((armored ?? "").replace(/\s/g, ""), "base64");
  const field = (at: number) => {
    if (at + 4 > blob.length) return undefined;
    const end = at + 4 + blob.readUInt32BE(at);
    return end > blob.length ? undefined : blob.subarray(at + 4, end);
  };
  if (blob.subarray(0, 6).toString("latin1") !== "SSHSIG") return undefined;
  const key = field(10);
  const length = key !== undefined && key.length >= 4 ? key.readUInt32BE(0) : undefined;
  if (key === undefined || length === undefined || 4 + length > key.length) return undefined;
  return `${key.subarray(4, 4 + length).toString("latin1")} ${key.toString("base64")}`;
}

/** Runs Git for these functions, in the repository the tag is in. */
export type RunGit = (
  args: string[],
  options?: {
    runner?: CommandRunner;
    env?: Record<string, string>;
    input?: string;
    timeoutMs?: number;
  },
) => Promise<CommandResult>;

/**
 * The settings Git here signs with.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it doesn't sign with an SSH key, with how to make one.
 */
export async function requireSshSigning(deps: KeyDeps): Promise<[string, string][]> {
  const settings = await signingSettings(deps);
  const format = last(settings, "gpg.format") ?? "openpgp";
  if (format === "ssh") return settings;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Git on this computer doesn't sign with an SSH key (its gpg.format is ${harmless(format, 40)}), and the app's server checks only those. ${UNCHANGED}`,
    { hint: MAKE_A_KEY },
  );
}

/** Has Git sign the tag `name` of `commit`. @throws OpsCrewError when there is no signature. */
export async function signTagOf(
  deps: KeyDeps,
  git: RunGit,
  tag: { name: string; message: string; commit: string; what: string },
): Promise<void> {
  deps.reporter.step(
    `Signing ${tag.what} with the key Git signs with here. Touch your security key if it blinks, or type the key's passphrase if you are asked`,
  );
  const signed = await git(["tag", "-s", "-m", tag.message, tag.name, tag.commit], {
    runner: terminalOf(deps),
    timeoutMs: SIGN_MS,
  }).catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: errorText(error) }));
  if (signed.exitCode !== 0) throw notSigned(signed, tag.what);
}

/**
 * Checks the signature of `tag` as the program on the server does: with the list of `keys`, and no setting
 * of this computer's or the project's. Returns the name of the key, or what Git said without one.
 */
export async function signerOf(
  git: RunGit,
  tag: string,
  keys: readonly SigningKey[],
): Promise<{ name: string } | { said: string }> {
  const folder = await mkdtemp(join(tmpdir(), "opscrew-signers-"));
  try {
    const [list, none] = [join(folder, "allowed_signers"), join(folder, "no-settings")];
    await writeFile(list, allowedSigners(keys));
    await writeFile(none, "");
    const checked = await git(["verify-tag", tag], {
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: none,
        LC_ALL: "C",
        ...settingsEnv([
          ["gpg.ssh.allowedSignersFile", list],
          ["gpg.minTrustLevel", "fully"],
          ["gpg.ssh.program", "ssh-keygen"],
          ["gpg.program", "false"],
          ["gpg.openpgp.program", "false"],
          ["gpg.x509.program", "false"],
        ]),
      },
    });
    const name = /^Good "git" signature for ([a-z0-9-]+) with /m.exec(
      `${checked.stdout}\n${checked.stderr}`,
    )?.[1];
    if (checked.exitCode === 0 && name !== undefined) return { name };
    return { said: harmless(checked.stderr.trim().split("\n").at(-1) ?? "") };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * Signs a tag that is no release with the key Git uses here, and checks it as the app's server does, with
 * the list of `keys` and the same settings.
 * @throws OpsCrewError `PHASE_PRECONDITION` when Git here doesn't sign with an SSH key, with how to make one.
 */
export async function testSignature(
  deps: KeyDeps,
  keys: readonly SigningKey[],
): Promise<TestSignature> {
  const settings = await requireSshSigning(deps);
  const folder = await mkdtemp(join(tmpdir(), "opscrew-signature-"));
  try {
    const repository = `--git-dir=${join(folder, "repo")}`;
    const git: RunGit = async (args, options = {}) => {
      const { runner = deps.runner, env, input, timeoutMs = 60_000 } = options;
      return runner.run("git", args[0] === "init" ? args : [repository, ...args], {
        // A key's path may be relative to the project, as it is when Git signs a release there.
        cwd: deps.paths.root,
        env: { ...deps.env, ...(env ?? settingsEnv(settings)) },
        timeoutMs,
        ...(input === undefined ? {} : { input }),
      });
    };
    const made = async (args: string[], input?: string) => {
      const result = await git(args, input === undefined ? {} : { input });
      if (result.exitCode !== 0) throw notSigned(result, TEST);
      return result.stdout.trim();
    };
    await made(["init", "--quiet", "--bare", "--template=", join(folder, "repo")]);
    const tree = await made(["hash-object", "-t", "tree", "-w", "--stdin"], "");
    const commit = await made(["commit-tree", "-m", "test", tree]);
    await signTagOf(deps, git, { name: "opscrew-test", message: MESSAGE, commit, what: TEST });
    const publicKey = keyInSignature(await made(["cat-file", "tag", "opscrew-test"]));
    if (publicKey === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Git on this computer made no SSH signature that OpsCrew can read. ${UNCHANGED}`,
        { hint: MAKE_A_KEY },
      );
    }
    const found = { publicKey, fingerprint: keyFingerprint(publicKey) };
    if (!keys.some((key) => signingKeyBody(key.publicKey) === publicKey)) return found;

    const signer = await signerOf(git, "opscrew-test", keys);
    if (!("name" in signer)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The test signature didn't pass the check that the app's server makes: ${signer.said}. ${UNCHANGED}`,
        { hint: "The check needs Git 2.34 and OpenSSH 8.2 or newer on this computer too." },
      );
    }
    return { ...found, name: signer.name };
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}
