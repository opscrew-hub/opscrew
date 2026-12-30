import { execFile as nodeExecFile } from "node:child_process";
import https from "node:https";
import { isIP } from "node:net";
import { durationText, OpsCrewError, Redactor, zodIssues } from "@opscrew/core";
import { z } from "zod";
import {
  compareResourceKeys,
  K8sApiError,
  type K8sApplyOptions,
  type K8sAuth,
  type K8sClient,
  type K8sConnectionConfig,
  type K8sList,
  type K8sResource,
  type K8sResourceRef,
  type K8sStatusCause,
  type K8sTransport,
  type K8sTransportRequest,
  type K8sTransportResponse,
  type K8sTransportStreamResponse,
  resourceCollectionPath,
  resourceItemPath,
} from "./types";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
/** Refresh cached ExecCredential tokens this many milliseconds before expirationTimestamp. */
const EXEC_EXPIRY_SKEW_MS = 60_000;

/**
 * Minimal allowlist of process environment variables forwarded to kubeconfig `ExecCredential`
 * plugins (AWS EKS, GCP GKE, Azure AKS). Arbitrary application secrets (such as `DATABASE_URL` or
 * `STRIPE_SECRET_KEY`) are never passed to exec plugins.
 */
export const EXEC_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_STS_REGIONAL_ENDPOINTS",
  "CLOUDSDK_CONFIG",
  "CLOUDSDK_CORE_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_CONFIG_DIR",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_FEDERATED_TOKEN_FILE",
  "AZURE_AUTHORITY_HOST",
  "KUBECONFIG",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

/** Injectable child process executor matching `execFile` (no shell). */
export type ExecFileRunner = (
  command: string,
  args: readonly string[],
  options: {
    env: Record<string, string>;
    timeoutMs: number;
    maxBuffer: number;
  },
) => Promise<{ stdout: string; stderr: string }>;

/** Injectable dependencies for {@link createK8sTransport}. */
export interface K8sTransportDeps {
  execFile?: ExecFileRunner;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  execTimeoutMs?: number;
  redactor?: Redactor;
}

const ExecCredentialSchema = z.object({
  apiVersion: z.enum(["client.authentication.k8s.io/v1", "client.authentication.k8s.io/v1beta1"]),
  kind: z.literal("ExecCredential"),
  status: z
    .object({
      token: z.string().min(1).optional(),
      clientCertificateData: z.string().min(1).optional(),
      clientKeyData: z.string().min(1).optional(),
      expirationTimestamp: z.string().optional(),
    })
    .optional(),
});

interface ResolvedAuthMaterial {
  readonly bearerToken?: string;
  readonly clientCertPem?: string;
  readonly clientKeyPem?: string;
  readonly expiresAtMs?: number;
}

/** Default `execFile` runner with `shell: false` (never spawns a shell). */
export function defaultExecFileRunner(
  command: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeoutMs: number; maxBuffer: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(
      command,
      [...args],
      {
        shell: false,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const err = error as Error & { stderr?: string; stdout?: string; killed?: boolean };
          err.stderr = typeof stderr === "string" ? stderr : String(stderr ?? "");
          err.stdout = typeof stdout === "string" ? stdout : String(stdout ?? "");
          rejectPromise(err);
          return;
        }
        resolvePromise({
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
}

/** Builds the minimal allowlisted environment passed to an `ExecCredential` plugin. */
export function buildExecEnv(
  processEnv: Readonly<Record<string, string | undefined>>,
  pluginEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const allowed = new Set(EXEC_ENV_ALLOWLIST.map((key) => key.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined && allowed.has(key.toUpperCase())) {
      out[key] = value;
    }
  }
  if (pluginEnv !== undefined) {
    for (const [key, value] of Object.entries(pluginEnv)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Resolves a kubeconfig `ExecCredential` plugin (`v1` or `v1beta1`) using `execFile` (no shell),
 * a minimal allowlisted environment, a strict timeout, and redacted output.
 */
export async function resolveExecCredential(
  auth: Extract<K8sAuth, { kind: "exec" }>,
  deps: {
    execFile?: ExecFileRunner;
    env?: Readonly<Record<string, string | undefined>>;
    timeoutMs?: number;
    redactor?: Redactor;
  } = {},
): Promise<ResolvedAuthMaterial> {
  const execFile = deps.execFile ?? defaultExecFileRunner;
  const redactor = deps.redactor ?? new Redactor();
  const timeoutMs = deps.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const env = buildExecEnv(deps.env ?? process.env, auth.env);

  let stdout: string;
  try {
    const result = await execFile(auth.command, auth.args, {
      env,
      timeoutMs,
      maxBuffer: MAX_EXEC_OUTPUT_BYTES,
    });
    stdout = result.stdout;
  } catch (error) {
    const err = error as Error & { stderr?: string; killed?: boolean; code?: string };
    const stderrText = redactor.redact((err.stderr ?? "").trim());
    const detail = err.killed
      ? `timed out after ${durationText(timeoutMs)}`
      : stderrText !== ""
        ? stderrText
        : redactor.redact(err.message);
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Kubernetes exec credential plugin "${auth.command}" failed (${detail}).`,
      {
        hint: "Verify your cloud CLI login (for example `aws sso login`, `gcloud auth login`, or `az login`) and that the plugin is on PATH.",
      },
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout);
  } catch {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Kubernetes exec credential plugin "${auth.command}" returned non-JSON output.`,
      {
        hint: "Check that the exec plugin in your kubeconfig outputs a valid client.authentication.k8s.io ExecCredential JSON object.",
      },
    );
  }

  const parsed = ExecCredentialSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Kubernetes exec credential plugin "${auth.command}" returned an invalid ExecCredential (${redactor.redact(zodIssues(parsed.error))}).`,
    );
  }

  const status = parsed.data.status;
  if (
    status === undefined ||
    (status.token === undefined &&
      (status.clientCertificateData === undefined || status.clientKeyData === undefined))
  ) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Kubernetes exec credential plugin "${auth.command}" returned neither a bearer token nor a client certificate/key pair.`,
    );
  }

  if (status.token !== undefined) redactor.addLiteral(status.token, "k8s-exec-token");
  if (status.clientKeyData !== undefined) {
    redactor.addLiteral(status.clientKeyData, "k8s-exec-client-key");
  }

  let expiresAtMs: number | undefined;
  if (status.expirationTimestamp !== undefined) {
    const ms = Date.parse(status.expirationTimestamp);
    if (Number.isFinite(ms)) expiresAtMs = ms;
  }

  return {
    ...(status.token !== undefined && { bearerToken: status.token }),
    ...(status.clientCertificateData !== undefined && {
      clientCertPem: status.clientCertificateData,
    }),
    ...(status.clientKeyData !== undefined && { clientKeyPem: status.clientKeyData }),
    ...(expiresAtMs !== undefined && { expiresAtMs }),
  };
}

/** Formats a request path and query string cleanly. */
export function buildRequestPath(
  basePath: string,
  path: string,
  query?: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  if (!path.startsWith("/")) {
    throw new OpsCrewError("INTERNAL", `Kubernetes API path must start with '/': ${path}`);
  }
  const params = new URLSearchParams();
  if (query !== undefined) {
    for (const key of Object.keys(query).sort()) {
      const value = query[key];
      if (value !== undefined) params.set(key, String(value));
    }
  }
  const qs = params.toString();
  return `${basePath}${path}${qs ? `?${qs}` : ""}`;
}

/**
 * Creates a TLS-verified, CA-pinned HTTPS {@link K8sTransport} backed by Node's built-in
 * `node:https` module (zero third-party runtime dependencies).
 */
export function createK8sTransport(
  config: K8sConnectionConfig,
  deps: K8sTransportDeps = {},
): K8sTransport {
  const redactor = deps.redactor ?? new Redactor();
  const now = deps.now ?? Date.now;
  const parsedUrl = new URL(config.clusterServer);
  const host = parsedUrl.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = parsedUrl.port === "" ? 443 : Number(parsedUrl.port);
  const basePath = parsedUrl.pathname.replace(/\/+$/, "");
  const servername = isIP(host) === 0 ? host : undefined;

  if (config.auth.kind === "bearer") {
    redactor.addLiteral(config.auth.token, "k8s-token");
  } else if (config.auth.kind === "mtls") {
    redactor.addLiteral(config.auth.clientKeyPem, "k8s-client-key");
  }

  let cachedExec: ResolvedAuthMaterial | undefined;

  async function resolveAuth(): Promise<ResolvedAuthMaterial> {
    if (config.auth.kind === "bearer") {
      return { bearerToken: config.auth.token };
    }
    if (config.auth.kind === "login") {
      const token = config.auth.token();
      redactor.addLiteral(token, "k8s-token");
      return { bearerToken: token };
    }
    if (config.auth.kind === "mtls") {
      return {
        clientCertPem: config.auth.clientCertPem,
        clientKeyPem: config.auth.clientKeyPem,
      };
    }
    if (
      cachedExec !== undefined &&
      cachedExec.expiresAtMs !== undefined &&
      now() + EXEC_EXPIRY_SKEW_MS < cachedExec.expiresAtMs
    ) {
      return cachedExec;
    }
    const resolved = await resolveExecCredential(config.auth, {
      ...(deps.execFile !== undefined && { execFile: deps.execFile }),
      ...(deps.env !== undefined && { env: deps.env }),
      ...(deps.execTimeoutMs !== undefined && { timeoutMs: deps.execTimeoutMs }),
      redactor,
    });
    cachedExec = resolved;
    return resolved;
  }

  function buildHttpsOptions(
    req: K8sTransportRequest,
    auth: ResolvedAuthMaterial,
  ): https.RequestOptions {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...req.headers,
      Host: parsedUrl.host,
      Connection: "close",
    };
    if (auth.bearerToken !== undefined) {
      headers.Authorization = `Bearer ${auth.bearerToken}`;
    }
    if (req.body !== undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(req.body, "utf8"));
    }
    return {
      host,
      port,
      method: req.method,
      path: buildRequestPath(basePath, req.path, req.query),
      headers,
      ca: config.caPem,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      agent: false,
      ...(servername !== undefined && { servername }),
      ...(auth.clientCertPem !== undefined && { cert: auth.clientCertPem }),
      ...(auth.clientKeyPem !== undefined && { key: auth.clientKeyPem }),
      ...(req.signal !== undefined && { signal: req.signal }),
    };
  }

  async function request(req: K8sTransportRequest): Promise<K8sTransportResponse> {
    const auth = await resolveAuth();
    const timeoutMs = req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const options = buildHttpsOptions(req, auth);

    return new Promise<K8sTransportResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (error: unknown, response?: K8sTransportResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error !== undefined) rejectPromise(toTransportError(error, redactor, timeoutMs));
        else resolvePromise(response as K8sTransportResponse);
      };

      const clientReq = https.request(options, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            clientReq.destroy(
              new OpsCrewError("PROVIDER_ERROR", "Kubernetes API response exceeded 16 MiB limit."),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const flatHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
          finish(undefined, {
            status: res.statusCode ?? 0,
            headers: flatHeaders,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => finish(err));
      });

      const timer = setTimeout(() => {
        clientReq.destroy(new TimeoutError(timeoutMs));
      }, timeoutMs);

      clientReq.on("error", (err) => finish(err));
      clientReq.end(req.body);
    });
  }

  async function stream(req: K8sTransportRequest): Promise<K8sTransportStreamResponse> {
    const auth = await resolveAuth();
    const options = buildHttpsOptions(req, auth);

    return new Promise<K8sTransportStreamResponse>((resolvePromise, rejectPromise) => {
      const clientReq = https.request(options, (res) => {
        const flatHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        }
        async function* readChunks(): AsyncIterable<string> {
          res.setEncoding("utf8");
          for await (const chunk of res) {
            yield typeof chunk === "string" ? chunk : String(chunk);
          }
        }
        resolvePromise({
          status: res.statusCode ?? 0,
          headers: flatHeaders,
          chunks: readChunks(),
        });
      });
      clientReq.on("error", (err) =>
        rejectPromise(
          req.signal?.aborted
            ? err
            : toTransportError(err, redactor, req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
        ),
      );
      clientReq.end(req.body);
    });
  }

  return {
    clusterServer: config.clusterServer,
    clusterCaSha256: config.clusterCaSha256,
    request,
    stream,
    registerSecret: (value, label) => redactor.addLiteral(value, label),
    redact: (text) => redactor.redact(text),
  };
}

class TimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`timeout after ${ms}ms`);
  }
}

function toTransportError(error: unknown, redactor: Redactor, timeoutMs: number): OpsCrewError {
  if (error instanceof OpsCrewError) return error;
  if (error instanceof TimeoutError) {
    return new OpsCrewError(
      "PROVIDER_ERROR",
      `The Kubernetes API server did not respond within ${durationText(timeoutMs)}.`,
      {
        hint: "Check that the cluster API endpoint is reachable and try again.",
      },
    );
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? redactor.redact(error.message) : String(error);
  if (
    typeof code === "string" &&
    (code.startsWith("ERR_TLS") ||
      code.includes("CERT") ||
      code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
      code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
      code === "SELF_SIGNED_CERT_IN_CHAIN")
  ) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `TLS verification failed against the pinned Kubernetes cluster CA (${code}: ${message}).`,
      {
        hint: "Verify certificate-authority-data / OPSCREW_K8S_CA_DATA matches the cluster's current CA certificate.",
      },
    );
  }
  return new OpsCrewError(
    "PROVIDER_ERROR",
    `Could not reach the Kubernetes API server${typeof code === "string" ? ` (${code})` : ""}: ${message}.`,
    {
      hint: "Check cluster connectivity, firewall/VPN access, and your kubeconfig or OPSCREW_K8S_SERVER.",
    },
  );
}

/** Parses a Kubernetes `Status` error response into a redacted {@link K8sApiError}. */
function parseApiError(
  status: number,
  body: string,
  method: string,
  path: string,
  redact: (text: string) => string,
): K8sApiError {
  let reason: string | undefined;
  let apiMessage: string | undefined;
  let causes: K8sStatusCause[] = [];

  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (typeof parsed.reason === "string") reason = parsed.reason;
    if (typeof parsed.message === "string") apiMessage = redact(parsed.message);
    const details = parsed.details as Record<string, unknown> | undefined;
    if (Array.isArray(details?.causes)) {
      causes = details.causes
        .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
        .map((c) => ({
          ...(typeof c.reason === "string" && { reason: c.reason }),
          ...(typeof c.message === "string" && { message: redact(c.message) }),
          ...(typeof c.field === "string" && { field: c.field }),
        }));
    }
  } catch {
    // Non-JSON body; fall back to redacted snippet.
  }

  const fallback = redact(body.trim().slice(0, 300));
  const detail = apiMessage ?? (fallback || `HTTP ${status}`);
  const hint =
    status === 401
      ? "Your Kubernetes credential was rejected or expired. Refresh your token or cloud CLI login and retry."
      : status === 403
        ? "Your Kubernetes credential lacks permission for this namespace action. Apply the bootstrap-rbac.yaml file `opscrew design` wrote and retry."
        : status === 409
          ? "Another field manager owns one or more fields on this resource. Run a fresh plan to inspect the conflict."
          : undefined;

  return new K8sApiError(
    status,
    `Kubernetes API ${method} ${path} failed with HTTP ${status}${reason ? ` (${reason})` : ""}: ${detail}`,
    {
      ...(hint !== undefined && { hint }),
      ...(reason !== undefined && { reason }),
      causes,
    },
  );
}

/**
 * Creates a typed {@link K8sClient} over an injectable {@link K8sTransport}.
 */
export function createK8sClient(
  transport: K8sTransport,
  options?: { redactor?: Redactor },
): K8sClient {
  const redactor = options?.redactor ?? new Redactor();

  const registerSecret = (value: string, label?: string) => {
    redactor.addLiteral(value, label);
    transport.registerSecret?.(value, label);
  };

  const redact = (text: string): string => {
    const first = transport.redact ? transport.redact(text) : text;
    return redactor.redact(first);
  };

  async function requestJson<T>(req: K8sTransportRequest): Promise<T> {
    const res = await transport.request(req);
    if (res.status < 200 || res.status >= 300) {
      throw parseApiError(res.status, res.body, req.method, req.path, redact);
    }
    try {
      return JSON.parse(res.body) as T;
    } catch (cause) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Kubernetes API ${req.method} ${req.path} returned invalid JSON.`,
        { cause },
      );
    }
  }

  /**
   * What a request for a pod's log accepts, as `kubectl logs` sends it: the API server answers a
   * plain `text/plain` with 406, since it must be able to answer an error as JSON.
   */
  const LOG_ACCEPT = "application/json, */*";

  async function requestText(req: K8sTransportRequest): Promise<string> {
    const res = await transport.request({
      ...req,
      headers: { Accept: LOG_ACCEPT, ...req.headers },
    });
    if (res.status < 200 || res.status >= 300) {
      throw parseApiError(res.status, res.body, req.method, req.path, redact);
    }
    return res.body;
  }

  async function streamText(req: K8sTransportRequest): Promise<AsyncIterable<string>> {
    if (transport.stream !== undefined) {
      const res = await transport.stream({
        ...req,
        headers: { Accept: LOG_ACCEPT, ...req.headers },
      });
      if (res.status < 200 || res.status >= 300) {
        let body = "";
        for await (const chunk of res.chunks) {
          body += chunk;
          if (body.length > 4096) break;
        }
        throw parseApiError(res.status, body, req.method, req.path, redact);
      }
      return res.chunks;
    }
    const text = await requestText(req);
    return (async function* () {
      if (text.length > 0) yield text;
    })();
  }

  async function getResource(
    namespace: string,
    ref: K8sResourceRef,
  ): Promise<K8sResource | undefined> {
    const path = resourceItemPath(namespace, ref);
    const res = await transport.request({ method: "GET", path });
    if (res.status === 404) return undefined;
    if (res.status < 200 || res.status >= 300) {
      throw parseApiError(res.status, res.body, "GET", path, redact);
    }
    return JSON.parse(res.body) as K8sResource;
  }

  async function listResources(
    namespace: string,
    apiVersion: string,
    kind: string,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
  ): Promise<K8sResource[]> {
    const path = resourceCollectionPath(namespace, apiVersion, kind);
    const list = await requestJson<K8sList>({ method: "GET", path, ...(query && { query }) });
    const items = Array.isArray(list.items) ? list.items : [];
    return items
      .map((item) => ({
        ...item,
        apiVersion: item.apiVersion ?? apiVersion,
        kind: item.kind ?? kind,
      }))
      .sort((a, b) =>
        compareResourceKeys(
          { apiVersion: a.apiVersion, kind: a.kind, name: a.metadata.name },
          { apiVersion: b.apiVersion, kind: b.kind, name: b.metadata.name },
        ),
      );
  }

  async function applyManifest(
    namespace: string,
    manifest: K8sResource,
    applyOptions: K8sApplyOptions,
  ): Promise<K8sResource> {
    const ref: K8sResourceRef = {
      apiVersion: manifest.apiVersion,
      kind: manifest.kind,
      name: manifest.metadata.name,
    };
    const path = resourceItemPath(namespace, ref);
    return requestJson<K8sResource>({
      method: "PATCH",
      path,
      query: {
        fieldManager: applyOptions.fieldManager,
        ...(applyOptions.force === true && { force: true }),
        ...(applyOptions.dryRun === true && { dryRun: "All" }),
      },
      headers: {
        "Content-Type": "application/apply-patch+yaml",
      },
      body: JSON.stringify(manifest),
    });
  }

  async function createResource(namespace: string, resource: K8sResource): Promise<K8sResource> {
    const path = resourceCollectionPath(namespace, resource.apiVersion, resource.kind);
    return requestJson<K8sResource>({
      method: "POST",
      path,
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(resource),
    });
  }

  async function deleteResource(
    namespace: string,
    ref: K8sResourceRef,
    query?: Readonly<Record<string, string | number | boolean | undefined>>,
    preconditions?: { readonly uid?: string; readonly resourceVersion?: string },
  ): Promise<"deleted" | "not-found"> {
    const path = resourceItemPath(namespace, ref);
    // The API takes the options from the query or from a body, and preconditions only from a body.
    const options =
      preconditions === undefined
        ? query && { query }
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              apiVersion: "v1",
              kind: "DeleteOptions",
              ...query,
              preconditions,
            }),
          };
    const res = await transport.request({ method: "DELETE", path, ...options });
    if (res.status === 404) return "not-found";
    if (res.status < 200 || res.status >= 300) {
      throw parseApiError(res.status, res.body, "DELETE", path, redact);
    }
    return "deleted";
  }

  return {
    clusterServer: transport.clusterServer,
    clusterCaSha256: transport.clusterCaSha256,
    requestJson,
    requestText,
    streamText,
    getResource,
    listResources,
    applyManifest,
    createResource,
    deleteResource,
    registerSecret,
    redact,
  };
}
