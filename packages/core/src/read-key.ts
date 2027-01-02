import type { GitPlatformDeployKey } from "@opscrew/contracts";
import { OpsCrewError } from "./errors";

/** One Git host's calls for the deploy keys of one repository. */
export interface DeployKeyCalls {
  /** The host's name in a sentence. */
  platform: string;
  /** The repository's path there. */
  repository: string;
  list(): Promise<GitPlatformDeployKey[]>;
  /** Adds the key, asked to only read, and answers what the host made of it. */
  add(): Promise<GitPlatformDeployKey>;
  remove(id: number): Promise<unknown>;
}

/** The type and base64 body of an OpenSSH public key line, without its comment. */
function bodyOf(publicKey: string): string {
  return publicKey.trim().split(/\s+/).slice(0, 2).join(" ");
}

/**
 * Lets `publicKey` read one repository and no more, on every Git host alike: a key that is there
 * already is found again, and one that the host says may write is refused, and removed when it was just
 * added.
 */
export async function ensureReadKey(
  publicKey: string,
  calls: DeployKeyCalls,
): Promise<GitPlatformDeployKey> {
  const { platform, repository } = calls;
  const found = (await calls.list()).find((key) => bodyOf(key.key) === bodyOf(publicKey));
  const key = found ?? (await calls.add());
  if (key.readOnly) return key;
  if (found === undefined) await calls.remove(key.id);
  throw new OpsCrewError(
    found === undefined ? "PROVIDER_ERROR" : "PHASE_PRECONDITION",
    found === undefined
      ? `${platform} made the deploy key "${key.title}" of ${repository} one that can write, though OpsCrew asked for one that only reads. OpsCrew removed it again.`
      : `The deploy key "${key.title}" of ${repository} on ${platform} can write to the repository. The app's server may only read it.`,
    {
      hint:
        found === undefined
          ? `Check whether ${platform}'s settings for ${repository} let deploy keys only read, then run the command again.`
          : `Remove that deploy key in the repository's settings on ${platform}, then run the command again.`,
    },
  );
}
