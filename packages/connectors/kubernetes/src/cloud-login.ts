import { createHash, createHmac } from "node:crypto";
import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";

/**
 * A CI job's OIDC token traded for the cluster's own short-lived token on Amazon EKS, Google GKE
 * and Azure AKS (FR-11110), over HTTPS alone, so the job needs no cloud CLI. Nothing here is
 * written to a file or printed.
 */

/** The clusters whose cloud trades an OIDC token for the cluster's. */
export const K8S_CLOUD_LOGINS = ["eks", "gke", "aks"] as const;
export type K8sCloudLogin = (typeof K8S_CLOUD_LOGINS)[number];

/** The resource a token of AKS's API server is for (Microsoft's own app id). */
const AKS_SERVER_APP = "6dae42f8-4368-4678-94ff-3960e28e3630";
const GOOGLE_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

/**
 * How long each login is asked for: an hour, the longest AWS and Google give without a setting of
 * the user's (the role's longest session, an organization policy). Entra ID decides by itself, an
 * hour at least. A plan's release command gets less (`deploy.releaseTimeoutMinutes`).
 */
const LOGIN_SECONDS = 3600;

/**
 * How long one token of EKS's is used. EKS takes it for 15 minutes after it was signed, so a longer
 * wait signs new ones with the role's session.
 */
const EKS_TOKEN_MS = 10 * 60_000;

export interface CloudLoginInput {
  readonly login: K8sCloudLogin;
  /** The CI job's OIDC token. */
  readonly oidcToken: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The variables in `env` that name the identity. */
  readonly variables: CloudLoginVariables;
  readonly fetch: FetchLike;
  readonly now: () => Date;
  /** Told of each credential before anything else sees it. */
  readonly registerSecret: (value: string, name: string) => void;
}

/** The variables each cloud's login reads: the caller's, which also writes them into the pipeline. */
export interface CloudLoginVariables {
  readonly awsRoleArn: string;
  readonly awsRegion: string;
  readonly eksClusterName: string;
  readonly gcpWifProvider: string;
  readonly gcpDeploySa: string;
  readonly azureClientId: string;
  readonly azureTenantId: string;
}

/** The bearer token for the next request to the cluster. */
export type ClusterTokenSource = () => string;

/**
 * Logs in to the cluster as the identity the job's OIDC token stands for. The answer gives the
 * bearer token of each request, for an hour: EKS's is signed again before it ends.
 */
export async function cloudClusterLogin(input: CloudLoginInput): Promise<ClusterTokenSource> {
  input.registerSecret(input.oidcToken, "OPSCREW_OIDC_TOKEN");
  switch (input.login) {
    case "eks":
      return eksLogin(input);
    case "gke": {
      const token = await gkeToken(input);
      return () => token;
    }
    case "aks": {
      const token = await aksToken(input);
      return () => token;
    }
  }
}

function read(input: CloudLoginInput, name: string, pattern: RegExp): string {
  const value = input.env[name]?.trim();
  if (value === undefined || !pattern.test(value)) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      value === undefined || value === ""
        ? `${name} is not set, so OpsCrew can't log in to the cluster.`
        : `${name} doesn't look like the value it should hold, so OpsCrew didn't use it.`,
      { hint: "Run `opscrew provision` with it set to store it for the workflow." },
    );
  }
  return value;
}

/** The answer of `cloud` to `request`, read as `schema`; a refusal says only its status. */
async function ask<T>(
  input: CloudLoginInput,
  cloud: string,
  what: string,
  url: string,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<T> {
  const response = await input.fetch(url, {
    ...init,
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) {
    const parsed = schema.safeParse(body);
    if (parsed.success) return parsed.data;
  }
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `${cloud} refused to ${what} (HTTP ${response.status}).`,
    {
      hint: "Check that the identity trusts this repository's branch or environment, with the audience and the subject that the Kubernetes page of OpsCrew's guide names for your cluster and Git host. Then run the job again.",
    },
  );
}

const form = (fields: Record<string, string>): RequestInit => ({
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  },
  body: new URLSearchParams(fields).toString(),
});

const AssumedRole = z.object({
  AssumeRoleWithWebIdentityResponse: z.object({
    AssumeRoleWithWebIdentityResult: z.object({
      Credentials: z.object({
        AccessKeyId: z.string().min(1),
        SecretAccessKey: z.string().min(1),
        SessionToken: z.string().min(1),
      }),
    }),
  }),
});

/**
 * EKS's token: the role assumed with the OIDC token, then a signed `GetCallerIdentity` address for
 * this cluster, which EKS calls to learn who asks (as `aws eks get-token` makes it).
 */
async function eksLogin(input: CloudLoginInput): Promise<ClusterTokenSource> {
  const names = input.variables;
  const role = read(input, names.awsRoleArn, /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/);
  const region = read(input, names.awsRegion, /^[a-z]{2}(-[a-z]+)+-\d$/);
  const cluster = read(input, names.eksClusterName, /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
  const host = `sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
  const answer = await ask(
    input,
    "AWS",
    "let this job assume the deploy role",
    `https://${host}/`,
    form({
      Action: "AssumeRoleWithWebIdentity",
      Version: "2011-06-15",
      RoleArn: role,
      RoleSessionName: "opscrew-deploy",
      WebIdentityToken: input.oidcToken,
      DurationSeconds: String(LOGIN_SECONDS),
    }),
    AssumedRole,
  );
  const credentials =
    answer.AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials;
  input.registerSecret(credentials.SecretAccessKey, "AWS_SECRET_ACCESS_KEY");
  input.registerSecret(credentials.SessionToken, "AWS_SESSION_TOKEN");
  let signed: { token: string; at: number } | undefined;
  const current = () => {
    const now = input.now();
    if (signed === undefined || now.getTime() - signed.at >= EKS_TOKEN_MS) {
      const url = signedCallerIdentity({ host, region, cluster, credentials, now });
      const token = `k8s-aws-v1.${Buffer.from(url, "utf8").toString("base64url")}`;
      input.registerSecret(token, "OPSCREW_K8S_TOKEN");
      signed = { token, at: now.getTime() };
    }
    return signed.token;
  };
  current();
  return current;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const hmac = (key: string | Buffer, text: string) =>
  createHmac("sha256", key).update(text).digest();

/** RFC 3986 encoding, as AWS Signature Version 4 wants it. */
const encode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** STS's `GetCallerIdentity` as an address signed for 60 seconds, bound to `cluster`. */
export function signedCallerIdentity(input: {
  host: string;
  region: string;
  cluster: string;
  credentials: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string };
  now: Date;
}): string {
  const { host, region, cluster, credentials } = input;
  const stamp = `${input.now.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/sts/aws4_request`;
  const query = Object.entries({
    Action: "GetCallerIdentity",
    Version: "2011-06-15",
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${credentials.AccessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": "60",
    "X-Amz-Security-Token": credentials.SessionToken,
    "X-Amz-SignedHeaders": "host;x-k8s-aws-id",
  })
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join("&");
  const request = [
    "GET",
    "/",
    query,
    `host:${host}\nx-k8s-aws-id:${cluster}\n`,
    "host;x-k8s-aws-id",
    sha256(""),
  ].join("\n");
  const key = [region, "sts", "aws4_request"].reduce<Buffer>(
    (previous, part) => hmac(previous, part),
    hmac(`AWS4${credentials.SecretAccessKey}`, day),
  );
  const signature = createHmac("sha256", key)
    .update(["AWS4-HMAC-SHA256", stamp, scope, sha256(request)].join("\n"))
    .digest("hex");
  return `https://${host}/?${query}&X-Amz-Signature=${signature}`;
}

/** GKE's token: Google's federated token for the job, then one of the deploy service account. */
async function gkeToken(input: CloudLoginInput): Promise<string> {
  const names = input.variables;
  const provider = read(
    input,
    names.gcpWifProvider,
    /^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/,
  );
  const account = read(input, names.gcpDeploySa, /^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/);
  const json = (body: unknown, token?: string): RequestInit => ({
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  const federated = await ask(
    input,
    "Google Cloud",
    "accept this job's OIDC token",
    "https://sts.googleapis.com/v1/token",
    json({
      audience: `//iam.googleapis.com/${provider}`,
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      scope: GOOGLE_SCOPE,
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      subjectToken: input.oidcToken,
    }),
    z.object({ access_token: z.string().min(1) }),
  );
  input.registerSecret(federated.access_token, "GOOGLE_FEDERATED_TOKEN");
  const answer = await ask(
    input,
    "Google Cloud",
    "let this job act as the deploy service account",
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:generateAccessToken`,
    json({ scope: [GOOGLE_SCOPE], lifetime: `${LOGIN_SECONDS}s` }, federated.access_token),
    z.object({ accessToken: z.string().min(1) }),
  );
  input.registerSecret(answer.accessToken, "OPSCREW_K8S_TOKEN");
  return answer.accessToken;
}

/** AKS's token: Entra ID's for the cluster's API, with the OIDC token as the client's proof. */
async function aksToken(input: CloudLoginInput): Promise<string> {
  const names = input.variables;
  const id = /^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;
  const client = read(input, names.azureClientId, id);
  const tenant = read(input, names.azureTenantId, id);
  const answer = await ask(
    input,
    "Microsoft Entra ID",
    "accept this job's OIDC token",
    `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    form({
      grant_type: "client_credentials",
      client_id: client,
      scope: `${AKS_SERVER_APP}/.default`,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: input.oidcToken,
    }),
    z.object({ access_token: z.string().min(1) }),
  );
  input.registerSecret(answer.access_token, "OPSCREW_K8S_TOKEN");
  return answer.access_token;
}
