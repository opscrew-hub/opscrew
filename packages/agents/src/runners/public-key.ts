/**
 * The public half of the key a runner made to open the repository's encrypted files (features 116
 * and 127), as `status` shows it again after `provision` printed it. Nothing here reads a private key.
 */
import {
  parseRunnerAgeRecipient,
  parseRunnerGpgKey,
  type RunnerGpgKey,
  runnerKeyPaths,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { ENCRYPTION_TOOLS, type EncryptionTool, listText } from "@opscrew/core";
import { asAdmin } from "../shared/server-output";

export type RunnerPublicKey = { kind: "age"; recipient: string } | ({ kind: "gpg" } & RunnerGpgKey);

/**
 * Reads the key that opens files of `tool` on the runner of `app`, through `shell`; undefined when
 * it isn't there or can't be read, and for a key the user gave, which has no half to show.
 */
export async function readRunnerPublicKey(
  shell: RemoteExec,
  app: string,
  tool: EncryptionTool,
): Promise<RunnerPublicKey | undefined> {
  const { key, opensWith } = ENCRYPTION_TOOLS[tool];
  if (key === "shared") return undefined;
  const { agePub, gpgId, gpgPub } = runnerKeyPaths(app);
  const gpg = opensWith === "gpg";
  const read = gpg
    ? `[ -s '${gpgPub}' ] && echo "runner.gpgKey=$(head -n 1 '${gpgId}') $(base64 < '${gpgPub}' | tr -d '\\n')"`
    : `[ -s '${agePub}' ] && echo "runner.ageRecipient=$(head -n 1 '${agePub}')"`;
  try {
    const { stdout } = await shell.run(asAdmin(`{ ${read}; } 2>/dev/null || true`), {
      timeoutMs: 15_000,
    });
    if (gpg) {
      const found = parseRunnerGpgKey(stdout);
      return found === undefined ? undefined : { kind: "gpg", ...found };
    }
    const recipient = parseRunnerAgeRecipient(stdout);
    return recipient === undefined ? undefined : { kind: "age", recipient };
  } catch {
    return undefined;
  }
}

/** A file that `key` has to open, and what encrypted it. */
export interface KeyedFile {
  file: string;
  tool: EncryptionTool;
}

/** The lines of `status` for `key`: its public half, and how each of `files` gets open to it. */
export function publicKeyLines(key: RunnerPublicKey, files: readonly KeyedFile[]): string[] {
  const [first, ...others] = files;
  const email = key.kind === "gpg" ? key.email : undefined;
  const open: string[] = [];
  if (first !== undefined) {
    const step = ENCRYPTION_TOOLS[first.tool].addKey(first.file, email);
    const rest =
      others.length === 0
        ? ""
        : ` Do it for ${listText(others.map(({ file }) => file))} too, each the way its tool does.`;
    open.push(
      `  if it can't open ${first.file} yet: ${step.charAt(0).toLowerCase()}${step.slice(1)}.${rest}`,
    );
  }
  if (key.kind === "age") return [`  runner age public key: ${key.recipient}`, ...open];
  return [
    `  runner GnuPG public key (${key.email}, fingerprint ${key.fingerprint}):`,
    // As it is, so that it can be copied into `gpg --import`.
    ...key.publicKey.split("\n"),
    ...open,
  ];
}
