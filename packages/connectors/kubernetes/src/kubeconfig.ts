import { createHash, X509Certificate } from "node:crypto";
import { readFile as fsReadFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import { dirname, isAbsolute, join, delimiter as pathDelimiter, resolve } from "node:path";
import { OpsCrewError, zodIssues } from "@opscrew/core";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { K8sAuth, K8sConnectionConfig } from "./types";

/** Direct environment variables for authenticating without a kubeconfig file (DOKS/k3s/CI). */
export const K8S_ENV_SERVER = "OPSCREW_K8S_SERVER";
export const K8S_ENV_CA_DATA = "OPSCREW_K8S_CA_DATA";
export const K8S_ENV_TOKEN = "OPSCREW_K8S_TOKEN";
export const K8S_ENV_NAMESPACE = "OPSCREW_K8S_NAMESPACE";

const SUPPORTED_EXEC_API_VERSIONS = [
  "client.authentication.k8s.io/v1",
  "client.authentication.k8s.io/v1beta1",
] as const;

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** Dependency injection hooks for offline kubeconfig loading tests. */
export interface LoadK8sConfigOptions {
  /** Explicit path to a kubeconfig file (overrides `KUBECONFIG` and `~/.kube/config`). */
  kubeconfigPath?: string;
  /** Explicit context name (overrides `current-context`). */
  context?: string;
  /** Environment variables (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** File reader returning UTF-8 text (defaults to `fs.readFile`). */
  readFile?: (filePath: string) => Promise<string>;
  /** Home directory resolver (defaults to `os.homedir`). */
  homedir?: () => string;
  /** Path delimiter for splitting `KUBECONFIG` (defaults to `path.delimiter`). */
  pathDelimiter?: string;
}

/** Result of inspecting a bearer token's JWT `exp` claim (never includes the token itself). */
export interface TokenExpiryInfo {
  readonly isJwt: boolean;
  readonly expiresAt?: string;
  readonly remainingSeconds?: number;
  readonly expired?: boolean;
  readonly expiringSoon?: boolean;
  readonly warning?: string;
}

const KubeconfigExecEnvSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
});

const KubeconfigExecSchema = z.object({
  apiVersion: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).nullable().optional(),
  env: z.array(KubeconfigExecEnvSchema).nullable().optional(),
});

const KubeconfigClusterEntrySchema = z.object({
  name: z.string().min(1),
  cluster: z.object({
    server: z.string().min(1),
    "certificate-authority-data": z.string().optional(),
    "certificate-authority": z.string().optional(),
    "insecure-skip-tls-verify": z.boolean().optional(),
  }),
});

const KubeconfigContextEntrySchema = z.object({
  name: z.string().min(1),
  context: z.object({
    cluster: z.string().min(1),
    user: z.string().min(1),
    namespace: z.string().optional(),
  }),
});

const KubeconfigUserEntrySchema = z.object({
  name: z.string().min(1),
  user: z.object({
    token: z.string().optional(),
    tokenFile: z.string().optional(),
    "client-certificate-data": z.string().optional(),
    "client-certificate": z.string().optional(),
    "client-key-data": z.string().optional(),
    "client-key": z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    exec: KubeconfigExecSchema.optional(),
  }),
});

const KubeconfigSchema = z.object({
  "current-context": z.string().optional(),
  clusters: z.array(KubeconfigClusterEntrySchema).nullable().optional(),
  contexts: z.array(KubeconfigContextEntrySchema).nullable().optional(),
  users: z.array(KubeconfigUserEntrySchema).nullable().optional(),
});

/**
 * Validates and normalizes a Kubernetes API server URL (`https://` only, no credentials, query,
 * or fragment, and no trailing slash).
 */
export function normalizeClusterServer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The Kubernetes API server address is not a valid URL.",
      {
        hint: "Provide an https:// API server URL (for example https://cluster.example.com:6443).",
      },
    );
  }
  if (url.protocol !== "https:") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew refuses non-HTTPS Kubernetes API server URLs (got ${url.protocol}).`,
      {
        hint: "Point OpsCrew at the cluster's https:// API server endpoint with a valid CA certificate.",
      },
    );
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The Kubernetes API server URL must not contain credentials, query parameters, or a fragment.",
      {
        hint: "Provide only https://<host>[:<port>][/<path>]; supply credentials via kubeconfig auth or OPSCREW_K8S_TOKEN.",
      },
    );
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${normalizedPath}`;
}

/**
 * Parses and validates every X.509 certificate in a PEM CA bundle and returns its canonical
 * lower-case 64-hex SHA-256 fingerprint. For a single-certificate CA this equals the SHA-256 of
 * the certificate's DER bytes; for a multi-certificate bundle it hashes the concatenated DER bytes
 * in order.
 */
export function computeCaSha256(caPem: string): string {
  const blocks = caPem.match(PEM_CERT_RE);
  if (blocks === null || blocks.length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The Kubernetes cluster CA does not contain any PEM X.509 certificate.",
      {
        hint: "Provide certificate-authority-data (base64 PEM) or certificate-authority pointing to the cluster CA PEM file.",
      },
    );
  }
  const hash = createHash("sha256");
  for (const block of blocks) {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(block);
    } catch (cause) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "The Kubernetes cluster CA contains an unreadable X.509 certificate.",
        {
          hint: "Verify certificate-authority-data / OPSCREW_K8S_CA_DATA is a valid PEM certificate bundle.",
          cause,
        },
      );
    }
    hash.update(cert.raw);
  }
  return hash.digest("hex");
}

/** Decodes a value that may be raw PEM text or base64-encoded PEM text. */
function decodePemOrBase64(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new OpsCrewError("INVALID_INPUT", `${label} is empty.`);
  }
  if (trimmed.includes("-----BEGIN ")) {
    return trimmed;
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (!decoded.includes("-----BEGIN ")) {
    throw new OpsCrewError("INVALID_INPUT", `${label} is neither PEM text nor base64-encoded PEM.`);
  }
  return decoded;
}

/**
 * Loads Kubernetes connection config either from direct environment variables
 * (`OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`, `OPSCREW_K8S_TOKEN`) or from kubeconfig files
 * (`kubeconfigPath` option, `KUBECONFIG` env var, or `~/.kube/config`).
 *
 * Refuses `insecure-skip-tls-verify: true`, missing CA data, and non-HTTPS endpoints.
 */
export async function loadK8sConnectionConfig(
  options: LoadK8sConfigOptions = {},
): Promise<K8sConnectionConfig> {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
  const homedir = options.homedir ?? osHomedir;
  const delim = options.pathDelimiter ?? pathDelimiter;

  // Priority 1: explicit direct env credentials (when kubeconfigPath is not explicitly forced).
  const envServer = env[K8S_ENV_SERVER]?.trim();
  const envCaData = env[K8S_ENV_CA_DATA]?.trim();
  const envToken = env[K8S_ENV_TOKEN]?.trim();
  if (
    options.kubeconfigPath === undefined &&
    (envServer !== undefined || envCaData !== undefined || envToken !== undefined)
  ) {
    const missing: string[] = [];
    if (!envServer) missing.push(K8S_ENV_SERVER);
    if (!envCaData) missing.push(K8S_ENV_CA_DATA);
    if (!envToken) missing.push(K8S_ENV_TOKEN);
    if (missing.length > 0) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `Incomplete Kubernetes environment credentials: missing ${missing.join(", ")}.`,
        {
          hint: `Set ${K8S_ENV_SERVER}, ${K8S_ENV_CA_DATA}, and ${K8S_ENV_TOKEN} together, or unset them to use kubeconfig.`,
        },
      );
    }
    const clusterServer = normalizeClusterServer(envServer as string);
    const caPem = decodePemOrBase64(envCaData as string, K8S_ENV_CA_DATA);
    const clusterCaSha256 = computeCaSha256(caPem);
    const envNamespace = env[K8S_ENV_NAMESPACE]?.trim();
    return {
      clusterServer,
      caPem,
      clusterCaSha256,
      auth: { kind: "bearer", token: envToken as string },
      ...(envNamespace ? { namespace: envNamespace } : {}),
    };
  }

  // Priority 2: kubeconfig file(s).
  const paths = resolveKubeconfigPaths(options.kubeconfigPath, env.KUBECONFIG, homedir, delim);
  return loadFromKubeconfigFiles(paths, options.context, readFile);
}

function resolveKubeconfigPaths(
  explicitPath: string | undefined,
  envKubeconfig: string | undefined,
  homedir: () => string,
  delim: string,
): string[] {
  if (explicitPath !== undefined && explicitPath.trim() !== "") {
    return [explicitPath.trim()];
  }
  if (envKubeconfig !== undefined && envKubeconfig.trim() !== "") {
    const parts = envKubeconfig
      .split(delim)
      .map((part) => part.trim())
      .filter((part) => part !== "");
    if (parts.length > 0) return parts;
  }
  return [join(homedir(), ".kube", "config")];
}

interface SourcedEntry<T> {
  readonly baseDir: string;
  readonly value: T;
}

/** The entries of the kubeconfig files, merged by kubectl's rule (the first definition wins). */
interface MergedKubeconfig {
  readonly currentContext: string | undefined;
  readonly clusters: ReadonlyMap<
    string,
    SourcedEntry<z.infer<typeof KubeconfigClusterEntrySchema>["cluster"]>
  >;
  readonly contexts: ReadonlyMap<
    string,
    SourcedEntry<z.infer<typeof KubeconfigContextEntrySchema>["context"]>
  >;
  readonly users: ReadonlyMap<
    string,
    SourcedEntry<z.infer<typeof KubeconfigUserEntrySchema>["user"]>
  >;
}

/** A context of the user's kubeconfig, as {@link listK8sContexts} finds it (never a credential). */
export interface K8sContextInfo {
  readonly name: string;
  /** The API server's address as the kubeconfig has it; absent when its cluster is missing. */
  readonly clusterServer?: string;
  /** The namespace the context selects, when it names one. */
  readonly namespace?: string;
  /** The command its credential plugin runs (`aws`, `gke-gcloud-auth-plugin`), when it has one. */
  readonly execCommand?: string;
}

/**
 * The contexts of the user's kubeconfig (`kubeconfigPath`, `KUBECONFIG` or `~/.kube/config`), in
 * its order, and the one it selects. Reads files only: no request, no credential plugin. None when
 * there is no kubeconfig; a kubeconfig that can't be parsed is an error.
 */
export async function listK8sContexts(
  options: LoadK8sConfigOptions = {},
): Promise<{ readonly contexts: readonly K8sContextInfo[]; readonly current?: string }> {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? ((p: string) => fsReadFile(p, "utf8"));
  const paths = resolveKubeconfigPaths(
    options.kubeconfigPath,
    env.KUBECONFIG,
    options.homedir ?? osHomedir,
    options.pathDelimiter ?? pathDelimiter,
  );
  let merged: MergedKubeconfig;
  try {
    merged = await readKubeconfigFiles(paths, readFile);
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "CREDENTIALS_MISSING") {
      return { contexts: [] };
    }
    throw error;
  }
  const contexts = [...merged.contexts].map(([name, { value }]) => {
    const clusterServer = merged.clusters.get(value.cluster)?.value.server;
    const execCommand = merged.users.get(value.user)?.value.exec?.command;
    return {
      name,
      ...(clusterServer === undefined ? {} : { clusterServer }),
      ...(value.namespace ? { namespace: value.namespace } : {}),
      ...(execCommand === undefined ? {} : { execCommand }),
    };
  });
  const { currentContext } = merged;
  return {
    contexts,
    ...(currentContext !== undefined && merged.contexts.has(currentContext)
      ? { current: currentContext }
      : {}),
  };
}

/** Reads and merges the kubeconfig files; `CREDENTIALS_MISSING` when none of them can be read. */
async function readKubeconfigFiles(
  paths: readonly string[],
  readFile: (filePath: string) => Promise<string>,
): Promise<MergedKubeconfig> {
  let currentContext: string | undefined;
  const clusters = new Map<
    string,
    SourcedEntry<z.infer<typeof KubeconfigClusterEntrySchema>["cluster"]>
  >();
  const contexts = new Map<
    string,
    SourcedEntry<z.infer<typeof KubeconfigContextEntrySchema>["context"]>
  >();
  const users = new Map<string, SourcedEntry<z.infer<typeof KubeconfigUserEntrySchema>["user"]>>();

  let loadedCount = 0;
  for (const filePath of paths) {
    let raw: string;
    try {
      raw = await readFile(filePath);
    } catch (cause) {
      if (paths.length === 1) {
        throw new OpsCrewError(
          "CREDENTIALS_MISSING",
          `Could not read kubeconfig file at ${filePath}.`,
          {
            hint: `Set ${K8S_ENV_SERVER}/${K8S_ENV_CA_DATA}/${K8S_ENV_TOKEN} or point KUBECONFIG to a scoped kubeconfig file.`,
            cause,
          },
        );
      }
      continue;
    }
    loadedCount++;
    let parsedYaml: unknown;
    try {
      parsedYaml = parseYaml(raw);
    } catch (cause) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Could not parse YAML in kubeconfig file ${filePath}.`,
        {
          hint: "Fix the kubeconfig YAML syntax and try again.",
          cause,
        },
      );
    }
    const parsed = KubeconfigSchema.safeParse(parsedYaml ?? {});
    if (!parsed.success) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Kubeconfig file ${filePath} has an unexpected format (${zodIssues(parsed.error)}).`,
      );
    }
    const baseDir = dirname(filePath);
    const doc = parsed.data;
    if (currentContext === undefined && doc["current-context"]) {
      currentContext = doc["current-context"];
    }
    // Standard kubeconfig merge rule: first definition wins across KUBECONFIG files.
    for (const entry of doc.clusters ?? []) {
      if (!clusters.has(entry.name)) clusters.set(entry.name, { baseDir, value: entry.cluster });
    }
    for (const entry of doc.contexts ?? []) {
      if (!contexts.has(entry.name)) contexts.set(entry.name, { baseDir, value: entry.context });
    }
    for (const entry of doc.users ?? []) {
      if (!users.has(entry.name)) users.set(entry.name, { baseDir, value: entry.user });
    }
  }

  if (loadedCount === 0) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `None of the kubeconfig files in KUBECONFIG could be read (${paths.join(", ")}).`,
      {
        hint: `Point KUBECONFIG at an existing scoped kubeconfig file or set ${K8S_ENV_SERVER}/${K8S_ENV_CA_DATA}/${K8S_ENV_TOKEN}.`,
      },
    );
  }

  return { currentContext, clusters, contexts, users };
}

async function loadFromKubeconfigFiles(
  paths: readonly string[],
  requestedContext: string | undefined,
  readFile: (filePath: string) => Promise<string>,
): Promise<K8sConnectionConfig> {
  const { currentContext, clusters, contexts, users } = await readKubeconfigFiles(paths, readFile);
  const contextName = requestedContext ?? currentContext;
  if (!contextName) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "No Kubernetes context was selected and kubeconfig has no current-context.",
      {
        hint: "Select a context explicitly or set current-context in your kubeconfig.",
      },
    );
  }

  const contextEntry = contexts.get(contextName);
  if (contextEntry === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Kubernetes context "${contextName}" was not found in kubeconfig.`,
      {
        hint: `Available contexts: ${[...contexts.keys()].sort().join(", ") || "(none)"}.`,
      },
    );
  }

  const clusterEntry = clusters.get(contextEntry.value.cluster);
  if (clusterEntry === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Cluster "${contextEntry.value.cluster}" referenced by context "${contextName}" was not found in kubeconfig.`,
    );
  }

  if (clusterEntry.value["insecure-skip-tls-verify"] === true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cluster "${contextEntry.value.cluster}" sets insecure-skip-tls-verify: true, which OpsCrew refuses.`,
      {
        hint: "Configure certificate-authority-data or certificate-authority for the cluster and remove insecure-skip-tls-verify.",
      },
    );
  }

  const clusterServer = normalizeClusterServer(clusterEntry.value.server);
  const caPem = await loadPemField(
    clusterEntry.value["certificate-authority-data"],
    clusterEntry.value["certificate-authority"],
    clusterEntry.baseDir,
    readFile,
    `cluster "${contextEntry.value.cluster}" certificate-authority`,
  );
  const clusterCaSha256 = computeCaSha256(caPem);

  const userEntry = users.get(contextEntry.value.user);
  if (userEntry === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `User "${contextEntry.value.user}" referenced by context "${contextName}" was not found in kubeconfig.`,
    );
  }

  const auth = await extractAuth(userEntry.value, userEntry.baseDir, readFile, contextName);
  return {
    clusterServer,
    caPem,
    clusterCaSha256,
    auth,
    contextName,
    ...(contextEntry.value.namespace ? { namespace: contextEntry.value.namespace } : {}),
  };
}

async function loadPemField(
  dataB64: string | undefined,
  filePath: string | undefined,
  baseDir: string,
  readFile: (p: string) => Promise<string>,
  label: string,
): Promise<string> {
  if (dataB64 !== undefined && dataB64.trim() !== "") {
    return decodePemOrBase64(dataB64, label);
  }
  if (filePath !== undefined && filePath.trim() !== "") {
    const resolved = isAbsolute(filePath) ? filePath : resolve(baseDir, filePath);
    let content: string;
    try {
      content = await readFile(resolved);
    } catch (cause) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `Could not read ${label} file at ${resolved}.`,
        {
          cause,
        },
      );
    }
    return decodePemOrBase64(content, label);
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Missing ${label}: OpsCrew requires a pinned cluster CA certificate.`,
    {
      hint: "Add certificate-authority-data or certificate-authority to the kubeconfig cluster entry.",
    },
  );
}

async function extractAuth(
  user: z.infer<typeof KubeconfigUserEntrySchema>["user"],
  baseDir: string,
  readFile: (p: string) => Promise<string>,
  contextName: string,
): Promise<K8sAuth> {
  if (user.exec !== undefined) {
    const apiVersion = user.exec.apiVersion;
    if (!(SUPPORTED_EXEC_API_VERSIONS as readonly string[]).includes(apiVersion)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Unsupported kubeconfig exec credential apiVersion "${apiVersion}" in context "${contextName}".`,
        {
          hint: `Supported ExecCredential apiVersions are ${SUPPORTED_EXEC_API_VERSIONS.join(" and ")}.`,
        },
      );
    }
    if (user.exec.command.includes("\0")) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Invalid exec credential command in context "${contextName}".`,
      );
    }
    const envRecord: Record<string, string> = {};
    for (const item of user.exec.env ?? []) {
      envRecord[item.name] = item.value;
    }
    return {
      kind: "exec",
      apiVersion: apiVersion as K8sAuth & { kind: "exec" } extends { apiVersion: infer V }
        ? V
        : never,
      command: user.exec.command,
      args: [...(user.exec.args ?? [])],
      ...(Object.keys(envRecord).length > 0 ? { env: envRecord } : {}),
    };
  }

  if (user.token !== undefined && user.token.trim() !== "") {
    return { kind: "bearer", token: user.token.trim() };
  }

  if (user.tokenFile !== undefined && user.tokenFile.trim() !== "") {
    const resolved = isAbsolute(user.tokenFile) ? user.tokenFile : resolve(baseDir, user.tokenFile);
    let content: string;
    try {
      content = (await readFile(resolved)).trim();
    } catch (cause) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `Could not read kubeconfig tokenFile at ${resolved}.`,
        { cause },
      );
    }
    if (content === "") {
      throw new OpsCrewError("CREDENTIALS_MISSING", `Kubeconfig tokenFile ${resolved} is empty.`);
    }
    return { kind: "bearer", token: content };
  }

  const hasClientCert =
    Boolean(user["client-certificate-data"]) || Boolean(user["client-certificate"]);
  const hasClientKey = Boolean(user["client-key-data"]) || Boolean(user["client-key"]);
  if (hasClientCert || hasClientKey) {
    if (!hasClientCert || !hasClientKey) {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `Context "${contextName}" must provide both a client certificate and a client private key for mTLS.`,
      );
    }
    const clientCertPem = await loadPemField(
      user["client-certificate-data"],
      user["client-certificate"],
      baseDir,
      readFile,
      `context "${contextName}" client-certificate`,
    );
    const clientKeyPem = await loadPemField(
      user["client-key-data"],
      user["client-key"],
      baseDir,
      readFile,
      `context "${contextName}" client-key`,
    );
    return { kind: "mtls", clientCertPem, clientKeyPem };
  }

  if (user.username !== undefined || user.password !== undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Context "${contextName}" uses HTTP Basic authentication, which OpsCrew does not support.`,
      {
        hint: "Use a namespace-scoped ServiceAccount bearer token, mTLS client certificate, or ExecCredential plugin.",
      },
    );
  }

  throw new OpsCrewError(
    "CREDENTIALS_MISSING",
    `Context "${contextName}" has no supported Kubernetes credentials (bearer token, mTLS certificate, or ExecCredential plugin).`,
    {
      hint: "Configure a namespace-scoped opscrew-deployer token or OIDC ExecCredential plugin.",
    },
  );
}

const DEFAULT_EXPIRY_WARN_DAYS = 14;

/**
 * Inspects a Kubernetes bearer token's JWT `exp` claim (if the token is a JWT) without ever
 * returning or logging the token itself, so OpsCrew can warn before a time-bounded ServiceAccount
 * token expires (`FR-11102`).
 */
export function inspectTokenExpiry(
  token: string,
  options?: { now?: Date; warnWithinDays?: number; namespace?: string },
): TokenExpiryInfo {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return { isJwt: false };
  }
  let payload: unknown;
  try {
    const decoded = Buffer.from(parts[1] as string, "base64url").toString("utf8");
    payload = JSON.parse(decoded);
  } catch {
    return { isJwt: false };
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { isJwt: false };
  }
  const exp = (payload as Record<string, unknown>).exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return { isJwt: true };
  }

  const nowMs = (options?.now ?? new Date()).getTime();
  const expMs = Math.floor(exp * 1000);
  const expiresAt = new Date(expMs).toISOString();
  const remainingSeconds = Math.floor((expMs - nowMs) / 1000);
  const warnSeconds = (options?.warnWithinDays ?? DEFAULT_EXPIRY_WARN_DAYS) * 86_400;
  const nsHint = options?.namespace ?? "<namespace>";
  const renewCmd = `kubectl create token opscrew-deployer -n ${nsHint} --duration=2160h`;

  if (remainingSeconds <= 0) {
    return {
      isJwt: true,
      expiresAt,
      remainingSeconds,
      expired: true,
      expiringSoon: true,
      warning: `The Kubernetes ServiceAccount token expired at ${expiresAt}. Issue a fresh scoped token (${renewCmd}) and update OPSCREW_K8S_TOKEN or run \`opscrew credentials set\`.`,
    };
  }

  if (remainingSeconds <= warnSeconds) {
    const remainingDays = Math.max(1, Math.ceil(remainingSeconds / 86_400));
    return {
      isJwt: true,
      expiresAt,
      remainingSeconds,
      expired: false,
      expiringSoon: true,
      warning: `The Kubernetes ServiceAccount token expires in about ${remainingDays} day${remainingDays === 1 ? "" : "s"} (${expiresAt}). Renew it with \`${renewCmd}\` and update OPSCREW_K8S_TOKEN or run \`opscrew credentials set\`.`,
    };
  }

  return {
    isJwt: true,
    expiresAt,
    remainingSeconds,
    expired: false,
    expiringSoon: false,
  };
}
