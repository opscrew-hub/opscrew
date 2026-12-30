import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { cloudClusterLogin, type K8sCloudLogin, signedCallerIdentity } from "./cloud-login";

const OIDC = fakeSecret("generic-password", "gitlab oidc token");
const NOW = new Date("2026-12-30T12:00:00.000Z");

const ENV = {
  OPSCREW_AWS_DEPLOY_ROLE_ARN: "arn:aws:iam::123456789012:role/opscrew/deploy-shop",
  OPSCREW_AWS_REGION: "eu-west-1",
  OPSCREW_EKS_CLUSTER_NAME: "shop",
  OPSCREW_GCP_WIF_PROVIDER:
    "projects/123456/locations/global/workloadIdentityPools/ci/providers/gitlab",
  OPSCREW_GCP_DEPLOY_SA: "deploy@shop-prod.iam.gserviceaccount.com",
  OPSCREW_AZURE_CLIENT_ID: "11111111-2222-3333-4444-555555555555",
  OPSCREW_AZURE_TENANT_ID: "66666666-7777-8888-9999-aaaaaaaaaaaa",
};

const VARIABLES = {
  awsRoleArn: "OPSCREW_AWS_DEPLOY_ROLE_ARN",
  awsRegion: "OPSCREW_AWS_REGION",
  eksClusterName: "OPSCREW_EKS_CLUSTER_NAME",
  gcpWifProvider: "OPSCREW_GCP_WIF_PROVIDER",
  gcpDeploySa: "OPSCREW_GCP_DEPLOY_SA",
  azureClientId: "OPSCREW_AZURE_CLIENT_ID",
  azureTenantId: "OPSCREW_AZURE_TENANT_ID",
};

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function login(
  kind: K8sCloudLogin,
  answers: readonly { status?: number; body: unknown }[],
  env: Record<string, string | undefined> = ENV,
) {
  const calls: Call[] = [];
  const registered: string[] = [];
  const clock = { now: NOW };
  const source = cloudClusterLogin({
    login: kind,
    oidcToken: OIDC,
    env,
    variables: VARIABLES,
    now: () => clock.now,
    registerSecret: (value) => registered.push(value),
    fetch: async (url, init) => {
      const answer = answers[calls.length];
      calls.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: String(init?.body),
      });
      return Response.json(answer?.body ?? {}, { status: answer?.status ?? 200 });
    },
  });
  return { source, token: source.then((next) => next()), calls, registered, clock };
}

describe("cloudClusterLogin", () => {
  it("assumes the deploy role on EKS and signs the cluster's token for a minute", async () => {
    const Credentials = {
      AccessKeyId: "ACCESS",
      SecretAccessKey: fakeSecret("generic-password", "sts secret"),
      SessionToken: fakeSecret("generic-password", "sts session"),
    };
    const { token, calls, registered } = login("eks", [
      {
        body: {
          AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials } },
        },
      },
    ]);
    const value = await token;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    const sent = new URLSearchParams(calls[0]?.body);
    expect(sent.get("Action")).toBe("AssumeRoleWithWebIdentity");
    expect(sent.get("RoleArn")).toBe(ENV.OPSCREW_AWS_DEPLOY_ROLE_ARN);
    expect(sent.get("WebIdentityToken")).toBe(OIDC);
    // The longest every role allows.
    expect(sent.get("DurationSeconds")).toBe("3600");

    expect(value).toMatch(/^k8s-aws-v1\.[A-Za-z0-9_-]+$/);
    const url = new URL(
      Buffer.from(value.slice("k8s-aws-v1.".length), "base64url").toString("utf8"),
    );
    expect(url.host).toBe("sts.eu-west-1.amazonaws.com");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host;x-k8s-aws-id");
    expect(registered).toEqual([
      OIDC,
      Credentials.SecretAccessKey,
      Credentials.SessionToken,
      value,
    ]);
  });

  it("signs EKS's token again during a long wait, with the session it has", async () => {
    const session = {
      AccessKeyId: "ACCESS",
      SecretAccessKey: fakeSecret("generic-password", "sts secret"),
      SessionToken: fakeSecret("generic-password", "sts session"),
    };
    const { source, calls, registered, clock } = login("eks", [
      {
        body: {
          AssumeRoleWithWebIdentityResponse: {
            AssumeRoleWithWebIdentityResult: { Credentials: session },
          },
        },
      },
    ]);
    const next = await source;
    const first = next();
    const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
    clock.now = minutes(9);
    expect(next()).toBe(first);
    // EKS takes a token for 15 minutes after it was signed.
    clock.now = minutes(10);
    const second = next();
    expect(second).not.toBe(first);
    const signedAt = (token: string) =>
      new URL(
        Buffer.from(token.slice("k8s-aws-v1.".length), "base64url").toString("utf8"),
      ).searchParams.get("X-Amz-Date");
    expect([first, second].map(signedAt)).toEqual(["20261230T120000Z", "20261230T121000Z"]);
    expect(registered).toContain(second);
    expect(calls).toHaveLength(1);
  });

  it("signs GetCallerIdentity as AWS Signature Version 4 says", () => {
    // The signature was computed apart from this code, with Python's hmac and hashlib.
    const url = signedCallerIdentity({
      host: "sts.eu-west-1.amazonaws.com",
      region: "eu-west-1",
      cluster: "shop",
      credentials: { AccessKeyId: "ACCESS", SecretAccessKey: "SECRET", SessionToken: "SESSION/+=" },
      now: NOW,
    });
    expect(new URL(url).searchParams.get("X-Amz-Signature")).toBe(
      "68815ec3174f9624ad5b367e06cdc299e47690c3272e25bb32c91bcadbbd4c1f",
    );
  });

  it("trades the token at Google, then acts as the deploy service account on GKE", async () => {
    const federated = fakeSecret("generic-password", "federated");
    const access = fakeSecret("generic-password", "gke access");
    const { token, calls, registered } = login("gke", [
      { body: { access_token: federated } },
      { body: { accessToken: access } },
    ]);
    expect(await token).toBe(access);
    expect(JSON.parse(calls[0]?.body ?? "")).toMatchObject({
      audience: `//iam.googleapis.com/${ENV.OPSCREW_GCP_WIF_PROVIDER}`,
      subjectToken: OIDC,
    });
    expect(calls[1]?.url).toBe(
      `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${ENV.OPSCREW_GCP_DEPLOY_SA}:generateAccessToken`,
    );
    expect(calls[1]?.headers.authorization).toBe(`Bearer ${federated}`);
    expect(JSON.parse(calls[1]?.body ?? "")).toMatchObject({ lifetime: "3600s" });
    expect(registered).toEqual([OIDC, federated, access]);
  });

  it("asks Entra ID for a token of the cluster's API on AKS", async () => {
    const access = fakeSecret("generic-password", "aks access");
    const { token, calls } = login("aks", [{ body: { access_token: access } }]);
    expect(await token).toBe(access);
    expect(calls[0]?.url).toBe(
      `https://login.microsoftonline.com/${ENV.OPSCREW_AZURE_TENANT_ID}/oauth2/v2.0/token`,
    );
    const sent = new URLSearchParams(calls[0]?.body);
    expect(sent.get("client_assertion")).toBe(OIDC);
    expect(sent.get("scope")).toBe("6dae42f8-4368-4678-94ff-3960e28e3630/.default");
  });

  it("says which cloud refused, and nothing of its answer", async () => {
    const { token } = login("aks", [{ status: 401, body: { error_description: OIDC } }]);
    const error = await token.catch((e: unknown) => e as Error);
    expect(String(error)).toContain("Microsoft Entra ID refused");
    expect(String(error)).not.toContain(OIDC);
  });

  it.each([
    ["a missing value", undefined, /is not set/],
    ["a host of someone else's", "evil.example/x", /doesn't look like/],
  ])("asks no one with %s", async (_what, region, message) => {
    const { token, calls } = login("eks", [], { ...ENV, OPSCREW_AWS_REGION: region });
    await expect(token).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });
});
