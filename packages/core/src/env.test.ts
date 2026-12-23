import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { isSecretEnvName, sanitizeAgentEnv } from "./env";
import { fakeSecret } from "./testing";

const FAKE = "fake-value-for-tests";

const NAMED = [
  "HCLOUD_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_EMAIL",
  "CF_API_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "DIGITALOCEAN_TOKEN",
  "DIGITALOCEAN_ACCESS_TOKEN",
  "NAMECHEAP_API_KEY",
  "NAMECHEAP_API_USER",
  "PORKBUN_API_KEY",
  "PORKBUN_SECRET_API_KEY",
  "GODADDY_API_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "TF_ENCRYPTION",
  "OPSCREW_STATE_PASSPHRASE",
  "CNTB_OAUTH2_CLIENT_SECRET",
  "CNTB_OAUTH2_PASS",
];

/** Account names that go with a provider secret: kept from the agent, but not secrets. */
const ACCOUNT_NAMES = ["CLOUDFLARE_EMAIL", "NAMECHEAP_API_USER"];

describe("isSecretEnvName", () => {
  it.each([
    ...NAMED.filter((name) => !ACCOUNT_NAMES.includes(name)),
    "ANTHROPIC_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "DJANGO_SECRET_KEY",
    "SMTP_PASS",
    "OPSCREW_CHECK_WEBHOOK",
  ])("is true for %s", (name) => {
    expect(isSecretEnvName(name)).toBe(true);
    expect(isSecretEnvName(name.toLowerCase())).toBe(true);
  });

  it.each([
    ...ACCOUNT_NAMES,
    "PATH",
    "HOME",
    "TOKENIZERS_PARALLELISM",
    "KEYBOARD_LAYOUT",
    "ANTHROPIC_MODEL",
  ])("is false for %s", (name) => {
    expect(isSecretEnvName(name)).toBe(false);
  });
});

describe("sanitizeAgentEnv", () => {
  it("removes every named provider secret", () => {
    const env = Object.fromEntries(NAMED.map((name) => [name, FAKE]));
    expect(sanitizeAgentEnv({ ...env, PATH: "/usr/bin" })).toEqual({ PATH: "/usr/bin" });
  });

  it.each([
    "TF_VAR_hcloud_token",
    "TF_VAR_region",
    "ARM_CLIENT_ID",
    "ARM_SUBSCRIPTION_ID",
    "AZURE_CLIENT_ID",
    "AWS_ACCESS_KEY_ID",
    "AWS_PROFILE",
    "AWS_BEARER_TOKEN_BEDROCK",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CREDENTIALS",
    "CLOUDSDK_AUTH_ACCESS_TOKEN_FILE",
    "STRIPE_API_KEY",
    "SENTRY_AUTH_TOKEN",
    "SESSION_SECRET",
    "DB_PASSWORD",
    "SMTP_PASSWD",
    "JWT_PRIVATE_KEY",
    "OPENAI_API_KEY",
    // Gemini, Vertex AI (for Gemini) and the OpenAI-compatible server: the model runtimes' own.
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GOOGLE_GENAI_USE_ENTERPRISE",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "OPSCREW_COMPATIBLE_BASE_URL",
    "OPSCREW_COMPATIBLE_API_KEY",
    "OPSCREW_E2E_HCLOUD_TOKEN",
    "STRIPE_SECRET_KEY",
    "CLIENT_SECRET_VALUE",
    "AWS_SECRET_ACCESS_KEY",
    "GITLAB_ACCESS_KEY",
    "NPM_CONFIG__AUTHTOKEN",
    "SSH_AUTH_SOCK",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "VSCODE_GIT_ASKPASS_MAIN",
    "VSCODE_GIT_IPC_HANDLE",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "GOOGLE_GHA_CREDS_PATH",
    "github_token",
    "Hcloud_Token",
  ])("removes %s", (name) => {
    expect(sanitizeAgentEnv({ [name]: FAKE, HOME: "/home/dev" })).toEqual({ HOME: "/home/dev" });
  });

  // Every cloud server provider's variables, by the prefixes its declaration lists (ADR 0041 D5):
  // the parts of its credentials that are not secrets, its API address and its CLI's settings.
  const providerNames = CLOUD_PROVIDER_DECLARATIONS.flatMap(({ credentials }) =>
    credentials.envPrefixes.flatMap((prefix) =>
      ["CLIENT_ID", "API_URL", "REGION", "CLI_CONFIG"].map((rest) => `${prefix}_${rest}`),
    ),
  );

  it.each(providerNames)("removes the cloud provider variable %s", (name) => {
    expect(sanitizeAgentEnv({ [name]: FAKE, HOME: "/home/dev" })).toEqual({ HOME: "/home/dev" });
    expect(sanitizeAgentEnv({ [name.toLowerCase()]: FAKE })).toEqual({});
  });

  it.each([
    // Stripped since ADR 0041 D6: their declarations list the prefixes.
    "HCLOUD_ENDPOINT",
    "DIGITALOCEAN_API_URL",
  ])("removes %s, which only the declarations' prefixes cover", (name) => {
    expect(isSecretEnvName(name)).toBe(false);
    expect(sanitizeAgentEnv({ [name]: "https://api.example.test", PATH: "/usr/bin" })).toEqual({
      PATH: "/usr/bin",
    });
  });

  it.each([
    // What the agent environment lost by prefix before ADR 0041: it may only lose more (D6).
    "CONTABO_CLIENT_ID",
    "CNTB_OAUTH2_CLIENT_ID",
    "CNTB_OAUTH2_USER",
    "OVH_ENDPOINT",
    "OVH_CLIENT_ID",
    "OVH_CLOUD_PROJECT_SERVICE",
    "KAMATERA_API_CLIENT_ID",
    "KAMATERA_API_URL",
    "LINODE_CLI_TOKEN",
    "VULTR_REGION",
    "CLOUDCLI_APICLIENTID",
  ])("still removes %s", (name) => {
    expect(sanitizeAgentEnv({ [name]: FAKE, HOME: "/home/dev" })).toEqual({ HOME: "/home/dev" });
  });

  it("keeps model credentials and ordinary variables", () => {
    const env = {
      ANTHROPIC_API_KEY: "sk-ant-api03-FAKE",
      ANTHROPIC_AUTH_TOKEN: "fake-auth-token",
      ANTHROPIC_BASE_URL: "https://example.test",
      ANTHROPIC_MODEL: "claude-opus-5-5",
      PATH: "/usr/bin",
      HOME: "/home/dev",
      NODE_ENV: "test",
      LANG: "en_US.UTF-8",
      CI: "1",
      TOKENIZERS_PARALLELISM: "false",
      KEYBOARD_LAYOUT: "us",
      OPSCREW_DEBUG: "1",
    };
    expect(sanitizeAgentEnv(env)).toEqual(env);
  });

  it("keeps AWS_* only when Bedrock is enabled", () => {
    const env = {
      AWS_REGION: "eu-central-1",
      AWS_ACCESS_KEY_ID: "AKIAFAKEFAKEFAKE",
      AWS_SECRET_ACCESS_KEY: FAKE,
      AWS_SESSION_TOKEN: FAKE,
      AWS_BEARER_TOKEN_BEDROCK: FAKE,
    };
    expect(sanitizeAgentEnv({ ...env, CLAUDE_CODE_USE_BEDROCK: "1" })).toEqual({
      ...env,
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(sanitizeAgentEnv({ ...env, CLAUDE_CODE_USE_BEDROCK: "0" })).toEqual({
      CLAUDE_CODE_USE_BEDROCK: "0",
    });
    expect(sanitizeAgentEnv({ ...env, CLAUDE_CODE_USE_BEDROCK: "true" })).toEqual({
      CLAUDE_CODE_USE_BEDROCK: "true",
    });
  });

  it("keeps Google credentials only when Vertex is enabled", () => {
    const env = {
      GOOGLE_APPLICATION_CREDENTIALS: "/home/dev/fake-sa.json",
      GOOGLE_CREDENTIALS: FAKE,
      CLOUDSDK_CORE_PROJECT: "demo",
      ANTHROPIC_VERTEX_PROJECT_ID: "demo",
      CLOUD_ML_REGION: "us-east5",
    };
    expect(sanitizeAgentEnv({ ...env, CLAUDE_CODE_USE_VERTEX: "1" })).toEqual({
      ...env,
      CLAUDE_CODE_USE_VERTEX: "1",
    });
    expect(sanitizeAgentEnv(env)).toEqual({
      ANTHROPIC_VERTEX_PROJECT_ID: "demo",
      CLOUD_ML_REGION: "us-east5",
    });
  });

  it("keeps the Google Cloud project and location for Claude on Vertex, never Gemini's variables", () => {
    const vertex = { GOOGLE_CLOUD_PROJECT: "demo", GOOGLE_CLOUD_LOCATION: "global" };
    const gemini = {
      GEMINI_API_KEY: FAKE,
      GOOGLE_API_KEY: FAKE,
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      OPSCREW_COMPATIBLE_BASE_URL: "http://localhost:11434/v1",
    };
    expect(sanitizeAgentEnv({ ...vertex, ...gemini, CLAUDE_CODE_USE_VERTEX: "1" })).toEqual({
      ...vertex,
      CLAUDE_CODE_USE_VERTEX: "1",
    });
    expect(sanitizeAgentEnv({ ...vertex, ...gemini, PATH: "/usr/bin" })).toEqual({
      PATH: "/usr/bin",
    });
  });

  it("keeps AZURE_* and the Foundry key only when Foundry is enabled", () => {
    const env = {
      AZURE_CLIENT_ID: "fake-id",
      AZURE_TENANT_ID: "fake-tenant",
      AZURE_FEDERATED_TOKEN_FILE: "/tmp/azure-federated-token",
      AZURE_AUTHORITY_HOST: "https://login.microsoftonline.com/",
      AZURE_CLIENT_SECRET: FAKE,
      ANTHROPIC_FOUNDRY_API_KEY: FAKE,
      ANTHROPIC_FOUNDRY_RESOURCE: "demo",
    };
    expect(sanitizeAgentEnv({ ...env, CLAUDE_CODE_USE_FOUNDRY: "1" })).toEqual({
      ...env,
      CLAUDE_CODE_USE_FOUNDRY: "1",
    });
    expect(sanitizeAgentEnv(env)).toEqual({ ANTHROPIC_FOUNDRY_RESOURCE: "demo" });
  });

  it("keeps AWS web-identity OIDC credentials only when Bedrock is enabled", () => {
    const env = {
      AWS_REGION: "us-east-1",
      AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/opscrew-bedrock",
      AWS_WEB_IDENTITY_TOKEN_FILE: "/tmp/aws-oidc-token",
      AWS_ACCESS_KEY_ID: fakeSecret("aws-access-key-id"),
      AWS_SECRET_ACCESS_KEY: FAKE,
      AWS_SESSION_TOKEN: FAKE,
    };
    expect(sanitizeAgentEnv({ ...env, CLAUDE_CODE_USE_BEDROCK: "1" })).toEqual({
      ...env,
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(sanitizeAgentEnv(env)).toEqual({});
  });

  it("keeps ANTHROPIC_IDENTITY_TOKEN_FILE, CLAUDE_CODE_FEDERATION_CACHE_DIR and federation IDs for the Claude subprocess", () => {
    const env = {
      ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/runner/opscrew-anthropic-oidc-1234.jwt",
      CLAUDE_CODE_FEDERATION_CACHE_DIR: "/tmp/runner/opscrew-anthropic-oidc-cache-1234",
      ANTHROPIC_FEDERATION_RULE_ID: "fed_123",
      ANTHROPIC_ORGANIZATION_ID: "org_123",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: FAKE,
    };
    expect(sanitizeAgentEnv(env)).toEqual({
      ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/runner/opscrew-anthropic-oidc-1234.jwt",
      CLAUDE_CODE_FEDERATION_CACHE_DIR: "/tmp/runner/opscrew-anthropic-oidc-cache-1234",
      ANTHROPIC_FEDERATION_RULE_ID: "fed_123",
      ANTHROPIC_ORGANIZATION_ID: "org_123",
    });
  });

  it("strips GOOGLE_APPLICATION_CREDENTIALS, GOOGLE_GHA_CREDS_PATH and CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE unless Claude uses Vertex", () => {
    const ghaVertexEnv = {
      GOOGLE_APPLICATION_CREDENTIALS: "/work/repo/gha-creds-0123456789abcdef.json",
      GOOGLE_GHA_CREDS_PATH: "/work/repo/gha-creds-0123456789abcdef.json",
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "/work/repo/gha-creds-0123456789abcdef.json",
      PATH: "/usr/bin",
    };
    // Without CLAUDE_CODE_USE_VERTEX=1 (e.g. Gemini on Vertex AI), all three are stripped.
    expect(sanitizeAgentEnv({ ...ghaVertexEnv, GOOGLE_GENAI_USE_VERTEXAI: "true" })).toEqual({
      PATH: "/usr/bin",
    });
    // With CLAUDE_CODE_USE_VERTEX=1, Claude receives GOOGLE_APPLICATION_CREDENTIALS and CLOUDSDK_*,
    // while GOOGLE_GHA_CREDS_PATH is still stripped.
    expect(sanitizeAgentEnv({ ...ghaVertexEnv, CLAUDE_CODE_USE_VERTEX: "1" })).toEqual({
      GOOGLE_APPLICATION_CREDENTIALS: "/work/repo/gha-creds-0123456789abcdef.json",
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "/work/repo/gha-creds-0123456789abcdef.json",
      CLAUDE_CODE_USE_VERTEX: "1",
      PATH: "/usr/bin",
    });
  });

  it("never keeps provider secrets, TF_VAR_* or ARM_* even with a cloud model provider enabled", () => {
    const result = sanitizeAgentEnv({
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      HCLOUD_TOKEN: FAKE,
      GITHUB_TOKEN: FAKE,
      TF_VAR_token: FAKE,
      ARM_CLIENT_SECRET: FAKE,
      CONTABO_CLIENT_SECRET: FAKE,
      DB_PASSWORD: FAKE,
    });
    expect(result).toEqual({
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
    });
  });

  it("drops undefined values and returns a new object without mutating the input", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      EMPTY: "",
      MISSING: undefined,
      GITHUB_TOKEN: FAKE,
    };
    const result = sanitizeAgentEnv(env);
    expect(result).toEqual({ PATH: "/usr/bin", EMPTY: "" });
    expect(Object.hasOwn(result, "MISSING")).toBe(false);
    expect(result).not.toBe(env);
    expect(env.GITHUB_TOKEN).toBe(FAKE);
  });

  it("does not let a crafted __proto__ key change the result's prototype", () => {
    const env = JSON.parse('{"__proto__": "x", "PATH": "/usr/bin"}') as Record<string, string>;
    const result = sanitizeAgentEnv(env);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result.PATH).toBe("/usr/bin");
  });
});
