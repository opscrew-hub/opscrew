/**
 * Environment variable names that hold secrets, and the sanitiser for the agent subprocess (plan
 * decision 7, constitution IV).
 *
 * The agent receives the parent environment minus provider credentials and anything that looks
 * like a secret. Model credentials the agent SDK needs are kept. Names are compared
 * case-insensitively because Windows environment variables are case-insensitive.
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";

/** Secrets whose names have no secret-looking suffix, matched by name. */
const SECRET_NAMES = new Set([
  "TF_ENCRYPTION",
  "OPSCREW_STATE_PASSPHRASE",
  "OPSCREW_RECOVERY_KEY",
  // A Slack or Discord webhook address: whoever has it can post to the channel.
  "OPSCREW_CHECK_WEBHOOK",
]);

const SECRET_SUFFIXES = [
  "_TOKEN",
  "_SECRET",
  "_PASSWORD",
  "_PASSWD",
  "_PASS",
  "_PRIVATE_KEY",
  "_API_KEY",
  "_SECRET_KEY",
  "_ACCESS_KEY",
  "_AUTHTOKEN",
];
const SECRET_INFIXES = ["_TOKEN_", "_SECRET_", "_PASSWORD_", "_PRIVATE_KEY_"];

/**
 * True when the variable `name` holds a secret (compared case-insensitively): `TF_ENCRYPTION`,
 * `OPSCREW_STATE_PASSPHRASE`, and names ending in `_TOKEN`, `_SECRET`, `_PASSWORD`, `_PASSWD`,
 * `_PASS`, `_PRIVATE_KEY`, `_API_KEY`, `_SECRET_KEY`, `_ACCESS_KEY` or `_AUTHTOKEN` or containing
 * `_TOKEN_`, `_SECRET_`, `_PASSWORD_` or `_PRIVATE_KEY_`. The redactor masks the values of these variables
 * and the agent environment leaves them out.
 */
export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    SECRET_NAMES.has(upper) ||
    SECRET_SUFFIXES.some((suffix) => upper.endsWith(suffix)) ||
    SECRET_INFIXES.some((infix) => upper.includes(infix))
  );
}

/**
 * Never given to the agent although they are not secrets: the account half of a provider
 * credential, and variables that hand out credentials indirectly (SSH agent, credential prompts).
 */
const CREDENTIAL_PARTS = new Set([
  "CLOUDFLARE_EMAIL",
  "NAMECHEAP_API_USER",
  "SSH_AUTH_SOCK",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "VSCODE_GIT_IPC_HANDLE",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "GOOGLE_GHA_CREDS_PATH",
]);

/**
 * Always removed, whatever model provider is configured: Terraform's variables, Azure Resource
 * Manager's credentials, the editor's credential prompt, and the model runtimes that run in
 * OpsCrew's own process. The cloud server providers' prefixes follow, from their declarations.
 */
const ALWAYS_PREFIXES = [
  "TF_VAR_",
  "ARM_",
  "VSCODE_GIT_ASKPASS_",
  // The Gemini and OpenAI-compatible runtimes run in OpsCrew's own process, never in the agent's.
  "GEMINI_",
  "GOOGLE_GENAI_",
  "OPSCREW_COMPATIBLE_",
  // Each cloud server provider's variables, by its declaration's prefixes (ADR 0041 D5).
  ...CLOUD_PROVIDER_DECLARATIONS.flatMap((declaration) =>
    declaration.credentials.envPrefixes.map((prefix) => `${prefix}_`),
  ),
];

/** Model credentials the agent SDK needs; never removed. */
const MODEL_CREDENTIALS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_FEDERATION_CACHE_DIR",
]);

interface CloudFamily {
  /** Opt-in flag that routes the model through this cloud; its credentials are then kept. */
  flag: string;
  matches(name: string): boolean;
}

const CLOUD_FAMILIES: CloudFamily[] = [
  { flag: "CLAUDE_CODE_USE_BEDROCK", matches: (n) => n.startsWith("AWS_") },
  {
    flag: "CLAUDE_CODE_USE_VERTEX",
    matches: (n) =>
      n === "GOOGLE_APPLICATION_CREDENTIALS" ||
      n === "GOOGLE_CREDENTIALS" ||
      n === "GOOGLE_CLOUD_PROJECT" ||
      n === "GOOGLE_CLOUD_LOCATION" ||
      n.startsWith("CLOUDSDK_"),
  },
  {
    flag: "CLAUDE_CODE_USE_FOUNDRY",
    matches: (n) => n.startsWith("AZURE_") || n === "ANTHROPIC_FOUNDRY_API_KEY",
  },
];

function isRemoved(name: string, env: Record<string, string | undefined>): boolean {
  const upper = name.toUpperCase();
  if (CREDENTIAL_PARTS.has(upper)) return true;
  if (ALWAYS_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (MODEL_CREDENTIALS.has(upper)) return false;
  for (const family of CLOUD_FAMILIES) {
    if (family.matches(upper)) return env[family.flag] !== "1";
  }
  return isSecretEnvName(upper);
}

/**
 * Returns a new environment for the agent subprocess without secrets ({@link isSecretEnvName}),
 * `TF_VAR_*`, `ARM_*`, every variable under a cloud server provider's declared prefixes (its
 * credentials, API address and CLI settings), the account names of provider credentials
 * (`CLOUDFLARE_EMAIL`, `NAMECHEAP_API_USER`), credential channels such as `SSH_AUTH_SOCK`, and the Gemini and
 * OpenAI-compatible runtimes' variables (`GEMINI_*`, `GOOGLE_GENAI_*`, `OPSCREW_COMPATIBLE_*`).
 * `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are kept; `AWS_*`, Google
 * credentials/`GOOGLE_CLOUD_PROJECT`/`GOOGLE_CLOUD_LOCATION`/`CLOUDSDK_*` and `AZURE_*` (plus
 * `ANTHROPIC_FOUNDRY_API_KEY`) are kept only when
 * `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_USE_FOUNDRY` is `1`.
 * Undefined values are dropped. The input is not modified.
 */
export function sanitizeAgentEnv(env: Record<string, string | undefined>): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (isRemoved(name, env)) continue;
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}
