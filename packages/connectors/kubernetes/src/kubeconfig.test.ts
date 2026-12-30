import { createPrivateKey } from "node:crypto";
import { fingerprintSha256, generateP256, localCaCertificate } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  computeCaSha256,
  inspectTokenExpiry,
  K8S_ENV_CA_DATA,
  K8S_ENV_NAMESPACE,
  K8S_ENV_SERVER,
  K8S_ENV_TOKEN,
  listK8sContexts,
  loadK8sConnectionConfig,
  normalizeClusterServer,
} from "./kubeconfig";

function makeTestCaPem(): string {
  const pair = generateP256();
  return localCaCertificate(createPrivateKey(pair.privateKey), {
    commonName: "test-k8s-ca",
    days: 30,
    now: new Date("2026-12-01T00:00:00Z"),
  });
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.FAKEsig0123456789abcdef`;
}

describe("normalizeClusterServer & computeCaSha256", () => {
  it("normalizes valid https URLs and strips trailing slashes", () => {
    expect(normalizeClusterServer("https://k8s.example.com:6443/")).toBe(
      "https://k8s.example.com:6443",
    );
    expect(normalizeClusterServer("https://k8s.example.com/k8s/clusters/c-1///")).toBe(
      "https://k8s.example.com/k8s/clusters/c-1",
    );
  });

  it("refuses http, embedded credentials, query strings, and invalid URLs", () => {
    expect(() => normalizeClusterServer("http://127.0.0.1:6443")).toThrow(/non-HTTPS/i);
    expect(() => normalizeClusterServer("https://user:pass@k8s.example.com:6443")).toThrow(
      /credentials/i,
    );
    expect(() => normalizeClusterServer("https://k8s.example.com:6443?foo=bar")).toThrow(
      /query parameters/i,
    );
    expect(() => normalizeClusterServer("not-a-url")).toThrow(/not a valid URL/i);
  });

  it("computes canonical SHA-256 matching fingerprintSha256 for a single CA cert", () => {
    const caPem = makeTestCaPem();
    expect(computeCaSha256(caPem)).toBe(fingerprintSha256(caPem));
    expect(computeCaSha256(caPem)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects empty or invalid CA PEM data", () => {
    expect(() => computeCaSha256("not a pem")).toThrow(/does not contain any PEM/i);
    expect(() =>
      computeCaSha256("-----BEGIN CERTIFICATE-----\nINVALID\n-----END CERTIFICATE-----"),
    ).toThrow(/unreadable X\.509/i);
  });
});

describe("loadK8sConnectionConfig — environment credentials", () => {
  it("loads direct env credentials with base64 CA data", async () => {
    const caPem = makeTestCaPem();
    const token = fakeSecret("generic-password", "k8s-sa-token");
    const cfg = await loadK8sConnectionConfig({
      env: {
        [K8S_ENV_SERVER]: "https://k3s.example.com:6443/",
        [K8S_ENV_CA_DATA]: Buffer.from(caPem, "utf8").toString("base64"),
        [K8S_ENV_TOKEN]: token,
        [K8S_ENV_NAMESPACE]: "shop-prod",
      },
    });
    expect(cfg.clusterServer).toBe("https://k3s.example.com:6443");
    expect(cfg.clusterCaSha256).toBe(fingerprintSha256(caPem));
    expect(cfg.namespace).toBe("shop-prod");
    expect(cfg.auth).toEqual({ kind: "bearer", token });
  });

  it("loads direct env credentials with raw PEM CA data", async () => {
    const caPem = makeTestCaPem();
    const token = fakeSecret("generic-password", "k8s-raw-pem");
    const cfg = await loadK8sConnectionConfig({
      env: {
        [K8S_ENV_SERVER]: "https://doks.example.com",
        [K8S_ENV_CA_DATA]: caPem,
        [K8S_ENV_TOKEN]: token,
      },
    });
    expect(cfg.clusterCaSha256).toBe(fingerprintSha256(caPem));
  });

  it("fails with CREDENTIALS_MISSING when env credentials are incomplete", async () => {
    await expect(
      loadK8sConnectionConfig({
        env: { [K8S_ENV_SERVER]: "https://k3s.example.com:6443" },
      }),
    ).rejects.toMatchObject({ code: "CREDENTIALS_MISSING" });
  });
});

describe("loadK8sConnectionConfig — kubeconfig files", () => {
  it("loads bearer token kubeconfig and computes clusterCaSha256", async () => {
    const caPem = makeTestCaPem();
    const caB64 = Buffer.from(caPem, "utf8").toString("base64");
    const token = fakeSecret("generic-password", "kubeconfig-bearer");
    const yaml = `
apiVersion: v1
kind: Config
current-context: prod-app
clusters:
  - name: prod-cluster
    cluster:
      server: https://eks.example.com:6443/
      certificate-authority-data: ${caB64}
contexts:
  - name: prod-app
    context:
      cluster: prod-cluster
      user: deployer
      namespace: shop-prod
users:
  - name: deployer
    user:
      token: ${token}
`;
    const cfg = await loadK8sConnectionConfig({
      kubeconfigPath: "/fake/.kube/config",
      readFile: async () => yaml,
    });
    expect(cfg.clusterServer).toBe("https://eks.example.com:6443");
    expect(cfg.clusterCaSha256).toBe(fingerprintSha256(caPem));
    expect(cfg.contextName).toBe("prod-app");
    expect(cfg.namespace).toBe("shop-prod");
    expect(cfg.auth).toEqual({ kind: "bearer", token });
  });

  it("loads mTLS client cert/key from relative file paths", async () => {
    const caPem = makeTestCaPem();
    const clientPair = generateP256();
    const files: Record<string, string> = {
      "/cfg/kubeconfig": `
current-context: mtls-ctx
clusters:
  - name: c1
    cluster:
      server: https://mtls.example.com:6443
      certificate-authority: ca.crt
contexts:
  - name: mtls-ctx
    context:
      cluster: c1
      user: u1
users:
  - name: u1
    user:
      client-certificate: client.crt
      client-key: client.key
`,
      "/cfg/ca.crt": caPem,
      "/cfg/client.crt": caPem,
      "/cfg/client.key": clientPair.privateKey,
    };
    const cfg = await loadK8sConnectionConfig({
      kubeconfigPath: "/cfg/kubeconfig",
      readFile: async (p) => {
        const normalized = p.replace(/\\/g, "/");
        for (const [k, v] of Object.entries(files)) {
          if (normalized.endsWith(k)) return v;
        }
        throw new Error(`ENOENT ${p}`);
      },
    });
    expect(cfg.auth.kind).toBe("mtls");
    if (cfg.auth.kind === "mtls") {
      expect(cfg.auth.clientCertPem).toContain("BEGIN CERTIFICATE");
      expect(cfg.auth.clientKeyPem).toContain("BEGIN PRIVATE KEY");
    }
  });

  it("loads ExecCredential v1 and v1beta1 configs", async () => {
    const caB64 = Buffer.from(makeTestCaPem(), "utf8").toString("base64");
    for (const apiVersion of [
      "client.authentication.k8s.io/v1",
      "client.authentication.k8s.io/v1beta1",
    ] as const) {
      const yaml = `
current-context: eks
clusters:
  - name: eks-cluster
    cluster:
      server: https://eks.example.com
      certificate-authority-data: ${caB64}
contexts:
  - name: eks
    context:
      cluster: eks-cluster
      user: eks-user
users:
  - name: eks-user
    user:
      exec:
        apiVersion: ${apiVersion}
        command: aws
        args: ["eks", "get-token", "--cluster-name", "prod"]
        env:
          - name: AWS_PROFILE
            value: prod-deploy
`;
      const cfg = await loadK8sConnectionConfig({
        kubeconfigPath: "/fake/kubeconfig",
        readFile: async () => yaml,
      });
      expect(cfg.auth).toEqual({
        kind: "exec",
        apiVersion,
        command: "aws",
        args: ["eks", "get-token", "--cluster-name", "prod"],
        env: { AWS_PROFILE: "prod-deploy" },
      });
    }
  });

  it("merges multi-file KUBECONFIG with first-wins precedence", async () => {
    const ca1 = makeTestCaPem();
    const ca2 = makeTestCaPem();
    const token1 = fakeSecret("generic-password", "first-wins");
    const files: Record<string, string> = {
      "/a/config": `
current-context: ctx
clusters:
  - name: c
    cluster:
      server: https://first.example.com:6443
      certificate-authority-data: ${Buffer.from(ca1).toString("base64")}
contexts:
  - name: ctx
    context:
      cluster: c
      user: u
`,
      "/b/config": `
clusters:
  - name: c
    cluster:
      server: https://second.example.com:6443
      certificate-authority-data: ${Buffer.from(ca2).toString("base64")}
users:
  - name: u
    user:
      token: ${token1}
`,
    };
    const cfg = await loadK8sConnectionConfig({
      env: { KUBECONFIG: "/a/config:/b/config" },
      pathDelimiter: ":",
      readFile: async (p) => {
        const val = files[p];
        if (!val) throw new Error(`ENOENT ${p}`);
        return val;
      },
    });
    expect(cfg.clusterServer).toBe("https://first.example.com:6443");
    expect(cfg.clusterCaSha256).toBe(fingerprintSha256(ca1));
    expect(cfg.auth).toEqual({ kind: "bearer", token: token1 });
  });

  it("REFUSES insecure-skip-tls-verify: true", async () => {
    const caB64 = Buffer.from(makeTestCaPem(), "utf8").toString("base64");
    const yaml = `
current-context: insecure
clusters:
  - name: c
    cluster:
      server: https://k3s.example.com:6443
      certificate-authority-data: ${caB64}
      insecure-skip-tls-verify: true
contexts:
  - name: insecure
    context:
      cluster: c
      user: u
users:
  - name: u
    user:
      token: ${fakeSecret("generic-password", "insecure")}
`;
    await expect(
      loadK8sConnectionConfig({
        kubeconfigPath: "/fake/config",
        readFile: async () => yaml,
      }),
    ).rejects.toThrow(/insecure-skip-tls-verify/i);
  });

  it("refuses missing certificate-authority and unsupported exec apiVersion", async () => {
    const noCa = `
current-context: no-ca
clusters:
  - name: c
    cluster:
      server: https://k3s.example.com:6443
contexts:
  - name: no-ca
    context:
      cluster: c
      user: u
users:
  - name: u
    user:
      token: ${fakeSecret("generic-password", "no-ca")}
`;
    await expect(
      loadK8sConnectionConfig({ kubeconfigPath: "/fake/config", readFile: async () => noCa }),
    ).rejects.toThrow(/pinned cluster CA/i);

    const badExec = `
current-context: bad-exec
clusters:
  - name: c
    cluster:
      server: https://eks.example.com
      certificate-authority-data: ${Buffer.from(makeTestCaPem()).toString("base64")}
contexts:
  - name: bad-exec
    context:
      cluster: c
      user: u
users:
  - name: u
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1alpha1
        command: aws
`;
    await expect(
      loadK8sConnectionConfig({ kubeconfigPath: "/fake/config", readFile: async () => badExec }),
    ).rejects.toThrow(/Unsupported kubeconfig exec credential apiVersion/i);
  });
});

describe("inspectTokenExpiry", () => {
  const now = new Date("2026-12-15T00:00:00Z");

  it("returns isJwt: false for opaque non-JWT tokens", () => {
    expect(inspectTokenExpiry("opaque-token-value", { now })).toEqual({ isJwt: false });
  });

  it("reports healthy JWT tokens with no warning", () => {
    const exp = Math.floor(Date.parse("2027-03-15T00:00:00Z") / 1000);
    const token = makeFakeJwt({ sub: "system:serviceaccount:shop:opscrew-deployer", exp });
    const info = inspectTokenExpiry(token, { now, namespace: "shop" });
    expect(info.isJwt).toBe(true);
    expect(info.expired).toBe(false);
    expect(info.expiringSoon).toBe(false);
    expect(info.warning).toBeUndefined();
  });

  it("warns when JWT expires within threshold without leaking the token", () => {
    const exp = Math.floor(Date.parse("2026-12-20T00:00:00Z") / 1000);
    const token = makeFakeJwt({ sub: "system:serviceaccount:shop:opscrew-deployer", exp });
    const info = inspectTokenExpiry(token, { now, namespace: "shop", warnWithinDays: 14 });
    expect(info.isJwt).toBe(true);
    expect(info.expired).toBe(false);
    expect(info.expiringSoon).toBe(true);
    expect(info.warning).toContain(
      "kubectl create token opscrew-deployer -n shop --duration=2160h",
    );
    expect(info.warning).not.toContain(token);
  });

  it("flags expired JWTs without leaking the token", () => {
    const exp = Math.floor(Date.parse("2026-12-10T00:00:00Z") / 1000);
    const token = makeFakeJwt({ sub: "system:serviceaccount:shop:opscrew-deployer", exp });
    const info = inspectTokenExpiry(token, { now, namespace: "shop" });
    expect(info.isJwt).toBe(true);
    expect(info.expired).toBe(true);
    expect(info.expiringSoon).toBe(true);
    expect(info.warning).toContain("expired at 2026-12-10T00:00:00.000Z");
    expect(info.warning).not.toContain(token);
  });
});

describe("listK8sContexts", () => {
  const files = (token: string): Record<string, string> => ({
    "/a/config": `
current-context: home
clusters:
  - name: home
    cluster:
      server: https://k3s.example.com:6443
contexts:
  - name: home
    context:
      cluster: home
      user: home
      namespace: shop
users:
  - name: home
    user:
      token: ${token}
`,
    "/b/config": `
current-context: other
clusters:
  - name: cloud
    cluster:
      server: https://cloud.example.com
contexts:
  - name: home
    context:
      cluster: cloud
      user: cloud
  - name: cloud
    context:
      cluster: cloud
      user: cloud
users:
  - name: cloud
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1
        command: gke-gcloud-auth-plugin
`,
  });

  const load = (texts: Record<string, string>, paths: string) =>
    listK8sContexts({
      env: { KUBECONFIG: paths },
      pathDelimiter: ":",
      readFile: async (path) => {
        const text = texts[path];
        if (text === undefined) throw new Error(`ENOENT ${path}`);
        return text;
      },
    });

  it("lists every context with its cluster, namespace and plugin, never a credential", async () => {
    const token = fakeSecret("generic-password", "listed-contexts");
    const listed = await load(files(token), "/a/config:/b/config");
    expect(listed).toEqual({
      contexts: [
        { name: "home", clusterServer: "https://k3s.example.com:6443", namespace: "shop" },
        {
          name: "cloud",
          clusterServer: "https://cloud.example.com",
          execCommand: "gke-gcloud-auth-plugin",
        },
      ],
      current: "home",
    });
    expect(JSON.stringify(listed)).not.toContain(token);
  });

  it("finds none without a kubeconfig, and never selects a context that isn't there", async () => {
    expect(await load({}, "/missing")).toEqual({ contexts: [] });
    const listed = await load({ "/c": "current-context: gone\ncontexts: []\n" }, "/c");
    expect(listed).toEqual({ contexts: [] });
  });

  it("stops at a kubeconfig that can't be parsed", async () => {
    await expect(load({ "/c": "contexts: 3\n" }, "/c")).rejects.toThrow(/kubeconfig/i);
  });
});
