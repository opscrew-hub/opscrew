/**
 * The two tokens of a preview gate (feature 113, plan.md D7), each kept from everybody who doesn't
 * need it: GitHub's, which works only at the gate, and the user's GitHub package token, which stays
 * at the gate and which GitHub never gets (`previews.privateImage`).
 */
import { randomBytes } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { OpsCrewError, type ProjectPaths, sha256Hex } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { ensureSecretFile, readSecretFile, type SecretFile } from "../shared/secret-files";

/** `~/.opscrew/projects/<id>/…/preview-gate-token` (0600): what GitHub sends the gate. */
export function previewGateTokenFile(paths: Pick<ProjectPaths, "projectHomeDir">): SecretFile {
  const file = join(paths.projectHomeDir, "preview-gate-token");
  return {
    file,
    valid: (value) => /^[A-Za-z0-9_-]{43}$/.test(value),
    damaged: {
      message: `The preview gate's token (${file}) is damaged, so OpsCrew stopped. Nothing was changed.`,
      hint: "Delete that file, then run the command again: OpsCrew makes a new token and gives it to the gate and to GitHub.",
    },
  };
}

/** The new token of a rotation that isn't done (`opscrew rotate preview-token`), beside the current one. */
function nextPreviewGateTokenFile(paths: Pick<ProjectPaths, "projectHomeDir">): SecretFile {
  const { file, valid } = previewGateTokenFile(paths);
  return {
    file: `${file}.next`,
    valid,
    damaged: {
      message: `The preview gate's new token (${file}.next), from a rotation that isn't done, is damaged, so OpsCrew stopped. Nothing was changed.`,
      hint: "Delete that file, then run the command again: OpsCrew makes another one.",
    },
  };
}

/** A token of the gate's, with its SHA-256, the only trace of it at the gate. */
export interface PreviewGateToken {
  token: string;
  sha256: string;
}

async function gateToken(
  deps: Pick<PhaseDeps, "redactor">,
  secret: SecretFile,
  random: (size: number) => Uint8Array = randomBytes,
): Promise<PreviewGateToken> {
  const token = await ensureSecretFile(secret, () => Buffer.from(random(32)).toString("base64url"));
  deps.redactor.addLiteral(token, "preview-gate-token");
  return { token, sha256: sha256Hex(token) };
}

/** The gate's token, 32 random bytes made once for each preview environment. */
export function ensurePreviewGateToken(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  random?: (size: number) => Uint8Array,
): Promise<PreviewGateToken> {
  return gateToken(deps, previewGateTokenFile(deps.paths), random);
}

/**
 * The gate's token for a run of provision that makes no new one, `compose` being the gate's stack
 * file in Portainer. When a rotation stopped after the gate had its new token's hash and before that
 * token was kept, the run goes on with the new one: the old one would undo the rotation.
 */
export async function currentPreviewGateToken(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  compose: string | undefined,
  random?: (size: number) => Uint8Array,
): Promise<PreviewGateToken & { keep?: () => Promise<void> }> {
  const next = await readSecretFile(nextPreviewGateTokenFile(deps.paths));
  return next !== undefined && compose?.includes(sha256Hex(next)) === true
    ? nextPreviewGateToken(deps)
    : ensurePreviewGateToken(deps, random);
}

/**
 * The token that replaces the gate's. It is kept beside the current one until `keep`, once the gate
 * has its hash: a run again after a refusal or a failure, or a script's with the hash of the plan an
 * earlier run showed, goes on with the same one.
 */
export async function nextPreviewGateToken(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  random?: (size: number) => Uint8Array,
): Promise<PreviewGateToken & { keep: () => Promise<void> }> {
  const next = nextPreviewGateTokenFile(deps.paths);
  return {
    ...(await gateToken(deps, next, random)),
    keep: () => rename(next.file, previewGateTokenFile(deps.paths).file),
  };
}

/** Deletes what this computer keeps of the gate's token. */
export async function forgetPreviewGateToken(
  paths: Pick<ProjectPaths, "projectHomeDir">,
): Promise<void> {
  await rm(previewGateTokenFile(paths).file, { force: true });
  await rm(nextPreviewGateTokenFile(paths).file, { force: true });
}

/** The SHA-256 of the gate's token, when this computer has it. */
export async function readPreviewGateTokenSha256(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
): Promise<string | undefined> {
  const token = await readSecretFile(previewGateTokenFile(deps.paths));
  if (token === undefined) return undefined;
  deps.redactor.addLiteral(token, "preview-gate-token");
  return sha256Hex(token);
}

/** The one scope the package token may have. */
const PACKAGE_SCOPE = "read:packages";

const NEW_TOKEN = `https://github.com/settings/tokens/new?scopes=${PACKAGE_SCOPE}`;

/** What the user takes on with `previews.privateImage`, said before each approval. */
export const PACKAGE_TOKEN_WARNING =
  "Your GitHub package token stays at the preview gate (environment.previews.privateImage). Whoever broke into the gate could read every package that token's account can read, private ones of other repositories and organizations too. GitHub can't limit such a token to one package or list what it reaches, so OpsCrew can't check that. Use an account that can read only this app's package. Docker Swarm also keeps the token with each preview that runs, until that preview is updated or removed, even after you replace the token or turn this off: revoke the old one on GitHub then.";

/** Said once the gate has another package token, or none any more. */
export const OLD_PACKAGE_TOKEN =
  "Docker Swarm still keeps the old GitHub package token with every preview that runs now, until that preview is updated or removed. Revoke it on GitHub (https://github.com/settings/tokens), so that it opens nothing any more.";

/**
 * The user's package token for the gate, from `OPSCREW_GHCR_READ_TOKEN`, once GitHub says that it
 * may read packages and nothing else.
 * @throws OpsCrewError `CREDENTIALS_MISSING` without one, `CREDENTIALS_INVALID` for any other.
 */
export async function requirePackageToken(
  deps: Pick<PhaseDeps, "env" | "redactor" | "fetch">,
  again: string,
): Promise<string> {
  const make = `Create a classic token with only the ${PACKAGE_SCOPE} scope at ${NEW_TOKEN}, set ${REGISTRY_TOKEN_VAR} to it and run \`${again}\` again.`;
  const token = deps.env[REGISTRY_TOKEN_VAR]?.trim() ?? "";
  if (token === "") {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `The preview gate pulls the app's private image with a GitHub token that only reads packages (environment.previews.privateImage), and ${REGISTRY_TOKEN_VAR} is not set. Nothing was changed.`,
      { hint: make },
    );
  }
  deps.redactor.addLiteral(token, REGISTRY_TOKEN_VAR);
  const refuse = (why: string) =>
    new OpsCrewError("CREDENTIALS_INVALID", `${why} Nothing was changed.`, { hint: make });
  let response: Response;
  try {
    response = await deps.fetch("https://api.github.com/user", {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "opscrew",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `OpsCrew couldn't ask GitHub what the token in ${REGISTRY_TOKEN_VAR} may do, so it doesn't give it to the preview gate. Nothing was changed.`,
      { hint: `Check this computer's connection, then run \`${again}\` again.` },
    );
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401) throw refuse(`GitHub refuses the token in ${REGISTRY_TOKEN_VAR}.`);
  if (!response.ok) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `GitHub didn't say what the token in ${REGISTRY_TOKEN_VAR} may do (HTTP ${response.status}), so OpsCrew doesn't give it to the preview gate. Nothing was changed.`,
      { hint: `Try \`${again}\` again in a few minutes.` },
    );
  }
  // Only a classic token has scopes, and only a classic token can read packages.
  const listed = response.headers.get("x-oauth-scopes");
  if (listed === null) {
    throw refuse(
      `The token in ${REGISTRY_TOKEN_VAR} is not a classic GitHub token, the only kind that GitHub Container Registry takes.`,
    );
  }
  const scopes = listed
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope !== "");
  if (scopes.length !== 1 || scopes[0] !== PACKAGE_SCOPE) {
    throw refuse(
      `The token in ${REGISTRY_TOKEN_VAR} has ${scopes.length === 0 ? "no scope" : `the scope${scopes.length === 1 ? "" : "s"} ${scopes.join(", ")}`}, and the preview gate takes only a token whose one scope is ${PACKAGE_SCOPE}.`,
    );
  }
  return token;
}
