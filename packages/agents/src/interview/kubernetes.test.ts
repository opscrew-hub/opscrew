// Feature 111 (T11115): the interview for a Kubernetes cluster the user already runs.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpsCrewError, writeFileAtomic } from "@opscrew/core";
import { fakeSecret, materializeFixture } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { kubernetesConnectionFile, readKubernetesConnection } from "../kubernetes/record";
import { writeKubernetesRecord } from "../provision/kubernetes-client";
import { createTestPhaseDeps } from "../testing";
import { makeFacts } from "../testing/catalog";
import { buildComponentQuestions } from "./components";
import {
  answersToKubernetes,
  buildKubernetesQuestions,
  clusterKindOf,
  type KubernetesQuestion,
} from "./kubernetes";
import { buildQuestions, type InterviewAnswers } from "./questions";
import { runInterview } from "./run";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const TOKEN = fakeSecret("generic-password", "kubernetes-interview");

const KUBECONFIG = `
apiVersion: v1
kind: Config
current-context: home
clusters:
  - name: home
    cluster: { server: "https://k3s.example.com:6443" }
  - name: cloud
    cluster: { server: "https://abc.gr7.eu-central-1.eks.amazonaws.com" }
contexts:
  - name: home
    context: { cluster: home, user: home, namespace: shop }
  - name: cloud
    context: { cluster: cloud, user: cloud }
users:
  - name: home
    user: { token: ${TOKEN} }
  - name: cloud
    user: { token: ${TOKEN} }
`;

const BASE: InterviewAnswers = {
  expectedMonthlyUsers: "<1k",
  uptime: "standard",
  dataCriticality: "important",
  provider: "kubernetes",
  domain: "app.example.com",
  dnsProvider: "other",
};

async function project(kubeconfig: string | null = KUBECONFIG, env = {}) {
  const root = await mkdtemp(join(tmpdir(), "opscrew-kubernetes-interview-"));
  await materializeFixture(join(examples, "php-plain-mysql"), root);
  const file = join(root, ".home", "kubeconfig");
  if (kubeconfig !== null) await writeFileAtomic(file, kubeconfig);
  return createTestPhaseDeps({
    root,
    env: { OPSCREW_HOME: join(root, ".home-opscrew"), KUBECONFIG: file, ...env },
  });
}

const refusal = async (promise: Promise<unknown>): Promise<OpsCrewError> => {
  const error: unknown = await promise.catch((e: unknown) => e);
  if (!(error instanceof OpsCrewError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
};

describe("the provider question", () => {
  const offered = (noWeb: boolean) =>
    buildQuestions(makeFacts(), undefined, [], { noWeb })
      .find((question) => question.id === "provider")
      ?.options?.map((option) => option.value);

  it("offers the user's Kubernetes cluster to an app with or without a web process", () => {
    expect(offered(false)).toContain("kubernetes");
    expect(offered(true)).toContain("kubernetes");
    expect(offered(true)).not.toContain("portainer");
  });

  it("never offers it to a mail server", () => {
    const provider = buildQuestions(makeFacts(), undefined, [], {
      noWeb: true,
      mailServer: true,
    }).find((question) => question.id === "provider");
    expect(provider?.options?.map((option) => option.value)).not.toContain("kubernetes");
  });
});

describe("the questions about the cluster", () => {
  it("offers the kubeconfig's contexts and starts from the selected one", () => {
    const questions = buildKubernetesQuestions({
      contexts: [{ name: "home", namespace: "shop" }],
      current: "home",
      cloudflareDomain: false,
    });
    expect(questions.map(({ id }) => id)).toEqual([
      "kubernetes.context",
      "kubernetes.namespace",
      "kubernetes.clusterKind",
      "kubernetes.ingressClassName",
      "kubernetes.tlsSecretName",
    ]);
    expect(questions[0]).toMatchObject({ kind: "single-select", default: "home" });
    expect(questions[0]?.options?.map(({ value }) => value)).toEqual(["home"]);
    expect(questions[1]).toMatchObject({ default: "shop" });
  });

  it("takes the namespace and the kind from the chosen context, never from another one", () => {
    const context = {
      contexts: [
        { name: "home-k3s", namespace: "shop" },
        { name: "cloud", clusterServer: "https://x.azmk8s.io", namespace: "web" },
      ],
      current: "home-k3s",
      previous: {
        schemaVersion: 1 as const,
        context: "home-k3s",
        namespace: "mine",
        clusterKind: "k3s" as const,
      },
    };
    const defaults = (answered?: { context: string }) =>
      buildKubernetesQuestions(context, answered)
        .filter(({ id }) => /namespace|clusterKind/.test(id))
        .map((question) => question.default);
    expect(defaults()).toEqual([undefined, undefined]);
    expect(defaults({ context: "home-k3s" })).toEqual(["mine", "k3s"]);
    expect(defaults({ context: "cloud" })).toEqual(["web", "aks"]);
    expect(answersToKubernetes({ values: { context: "cloud" }, unknown: [] }, context)).toEqual({
      schemaVersion: 1,
      context: "cloud",
      namespace: "web",
      clusterKind: "aks",
    });
  });

  it("offers the tunnel unless the domain isn't on Cloudflare, and no context for the variables", () => {
    const ids = (cloudflareDomain?: boolean) =>
      buildKubernetesQuestions({
        fromEnvironment: true,
        ...(cloudflareDomain === undefined ? {} : { cloudflareDomain }),
      }).map(({ id }) => id);
    expect(ids(true)).toContain("kubernetes.web");
    expect(ids()).toContain("kubernetes.web");
    expect(ids(false)).not.toContain("kubernetes.web");
    expect(ids(true)).not.toContain("kubernetes.context");
  });

  it("asks nothing about visitors for an app without a web process, and refuses such answers", () => {
    const context = {
      fromEnvironment: true,
      cloudflareDomain: true,
      noWeb: true,
      previous: {
        schemaVersion: 1 as const,
        namespace: "jobs",
        clusterKind: "other" as const,
        tunnel: "cloudflare" as const,
        tlsSecretName: "shop-tls",
      },
    };
    expect(buildKubernetesQuestions(context).map(({ id }) => id)).toEqual([
      "kubernetes.namespace",
      "kubernetes.clusterKind",
    ]);
    const given = (values: Record<string, string>) => ({
      values: { namespace: "jobs", ...values },
      unknown: [],
    });
    expect(answersToKubernetes(given({}), context)).toEqual({
      schemaVersion: 1,
      namespace: "jobs",
      clusterKind: "other",
    });
    expect(() => answersToKubernetes(given({ web: "ingress" }), context)).toThrow(
      "the app has no web process",
    );
  });

  it.each([
    [{ name: "a", clusterServer: "https://x.gr7.eu-west-1.eks.amazonaws.com" }, "eks"],
    [{ name: "a", clusterServer: "https://x.hcp.westeurope.azmk8s.io:443" }, "aks"],
    [{ name: "a", clusterServer: "https://x.k8s.ondigitalocean.com" }, "doks"],
    [{ name: "gke_project_zone_name" }, "gke"],
    [{ name: "a", execCommand: "gke-gcloud-auth-plugin" }, "gke"],
    [{ name: "home-k3s" }, "k3s"],
    [{ name: "a", clusterServer: "https://eks.amazonaws.com.evil.example" }, "other"],
    [undefined, "other"],
  ] as const)("tells the kind of %j", (context, kind) => {
    expect(clusterKindOf(context)).toBe(kind);
  });
});

describe("a Kubernetes cluster you already run", () => {
  it("records the answers on this computer only and asks no region, budget or server service", async () => {
    const deps = await project();
    const asked: KubernetesQuestion[][] = [];
    const result = await runInterview(deps, {
      answers: BASE,
      askKubernetes: async (questions) => {
        asked.push(questions);
        return {
          "kubernetes.context": "cloud",
          "kubernetes.namespace": "webshop",
          "kubernetes.ingressClassName": "traefik",
        };
      },
    });
    // The context comes first: the namespace and the kind are the chosen cluster's.
    expect(asked.map((questions) => questions.map(({ id }) => id))).toEqual([
      ["kubernetes.context"],
      [
        "kubernetes.namespace",
        "kubernetes.clusterKind",
        "kubernetes.ingressClassName",
        "kubernetes.tlsSecretName",
      ],
    ]);
    expect(asked[1]?.[0]?.default).toBeUndefined();
    expect(asked[1]?.[1]?.default).toBe("eks");
    expect(result.requirements).toMatchObject({
      provider: "kubernetes",
      budgetMonthly: { amount: 0, currency: "EUR" },
    });
    expect(result.requirements.region).toBeUndefined();
    const record = {
      schemaVersion: 1,
      context: "cloud",
      namespace: "webshop",
      clusterKind: "eks",
      ingressClassName: "traefik",
    };
    expect(result.kubernetes).toEqual(record);
    expect(await readKubernetesConnection(deps.paths)).toEqual(record);
    const written = await readFile(deps.paths.files.requirements, "utf8");
    expect(written).not.toMatch(/webshop|traefik|amazonaws/);
    const all = `${written}${await readFile(kubernetesConnectionFile(deps.paths), "utf8")}${deps.reporter.text()}`;
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("amazonaws");
  });

  it("takes the answers from a file, nested or flat, and keeps what isn't answered again", async () => {
    const deps = await project();
    await runInterview(deps, {
      answers: { ...BASE, kubernetes: { context: "home", tlsSecretName: "shop-tls" } },
    });
    expect(await readKubernetesConnection(deps.paths)).toMatchObject({
      context: "home",
      namespace: "shop",
      clusterKind: "other",
      tlsSecretName: "shop-tls",
    });
    await runInterview(deps, { answers: { "kubernetes.clusterKind": "k3s" } });
    expect(await readKubernetesConnection(deps.paths)).toMatchObject({
      namespace: "shop",
      clusterKind: "k3s",
      tlsSecretName: "shop-tls",
    });
    await runInterview(deps, { answers: { "kubernetes.tlsSecretName": "" } });
    expect(await readKubernetesConnection(deps.paths)).not.toHaveProperty("tlsSecretName");
  });

  it("needs no context while the OPSCREW_K8S variables name the cluster", async () => {
    const deps = await project(undefined, {
      OPSCREW_K8S_SERVER: "https://cluster.example.com",
      OPSCREW_K8S_CA_DATA: "ca",
      OPSCREW_K8S_TOKEN: TOKEN,
      OPSCREW_K8S_NAMESPACE: "from-env",
    });
    await runInterview(deps, { answers: BASE });
    expect(await readKubernetesConnection(deps.paths)).toEqual({
      schemaVersion: 1,
      namespace: "from-env",
      clusterKind: "other",
    });
  });

  it("stops with an incomplete login in the variables, naming what is missing", async () => {
    const deps = await project(undefined, { OPSCREW_K8S_TOKEN: TOKEN });
    const error = await refusal(runInterview(deps, { answers: BASE }));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain("OPSCREW_K8S_SERVER and OPSCREW_K8S_CA_DATA are not set");
    expect(await readKubernetesConnection(deps.paths)).toBeUndefined();
  });

  it("records the tunnel, and refuses it without a domain on Cloudflare", async () => {
    const deps = await project();
    const error = await refusal(
      runInterview(deps, { answers: { ...BASE, "kubernetes.web": "tunnel" } }),
    );
    expect(error.message).toContain("kubernetes.web: a Cloudflare tunnel needs a domain");
    expect(await readKubernetesConnection(deps.paths)).toBeUndefined();
    await runInterview(deps, {
      answers: { ...BASE, dnsProvider: "cloudflare", "kubernetes.web": "tunnel" },
    });
    expect(await readKubernetesConnection(deps.paths)).toMatchObject({ tunnel: "cloudflare" });
  });

  it("names every wrong answer and never takes a credential", async () => {
    const deps = await project();
    const error = await refusal(
      runInterview(deps, {
        answers: {
          ...BASE,
          "kubernetes.context": "nope",
          "kubernetes.namespace": "Shop_1",
          "kubernetes.token": TOKEN,
        },
      }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain('"nope" is not in your kubeconfig, which has home and cloud');
    expect(error.message).toContain("kubernetes.namespace: use 1 to 63");
    expect(error.message).toContain("never takes a cluster's credentials");
    expect(error.message).not.toContain(TOKEN);
  });

  it("stops plainly without a kubeconfig", async () => {
    const deps = await project(null);
    const error = await refusal(runInterview(deps, { answers: BASE }));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.hint).toContain("KUBECONFIG");
  });

  it("refuses another namespace while the app runs in the first", async () => {
    const deps = await project();
    await writeKubernetesRecord(deps.paths, {
      clusterServer: "https://k3s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      namespace: "shop",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    const error = await refusal(
      runInterview(deps, { answers: { ...BASE, "kubernetes.namespace": "elsewhere" } }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain("opscrew destroy");
  });

  it("refuses another cluster with the same namespace while the app runs in the first", async () => {
    const deps = await project();
    const record = (clusterServer: string) =>
      writeKubernetesRecord(deps.paths, {
        clusterServer,
        clusterCaSha256: "a".repeat(64),
        namespace: "shop",
        updatedAt: "2026-12-01T00:00:00Z",
      });
    await record("https://k3s.example.com:6443");
    const answers = { ...BASE, "kubernetes.namespace": "shop" };
    const error = await refusal(
      runInterview(deps, { answers: { ...answers, "kubernetes.context": "cloud" } }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain('another Kubernetes cluster than the one the context "cloud"');
    expect(`${error.message}${error.hint}`).not.toMatch(/amazonaws|k3s\.example/);
    expect(error.hint).toContain(".opscrew/kubernetes.prod.json");
    expect(await readKubernetesConnection(deps.paths)).toBeUndefined();
    await runInterview(deps, { answers: { ...answers, "kubernetes.context": "home" } });
    expect(await readKubernetesConnection(deps.paths)).toMatchObject({ context: "home" });
  });

  it("says when answers about a cluster are ignored", async () => {
    const deps = await project();
    await runInterview(deps, {
      answers: { ...BASE, provider: "localhost", "kubernetes.namespace": "shop" },
    });
    expect(deps.reporter.text()).toContain("(kubernetes.*) were ignored");
  });

  it("asks whether a database it can run stays outside, and refuses any other service", async () => {
    const facts = makeFacts({
      services: [{ kind: "postgres", confidence: "high", evidence: ["dependency:pg"] }],
      hostedServices: [{ kind: "postgres", provider: "Neon", variable: "DATABASE_URL" }],
      objectStorage: { client: "@aws-sdk/client-s3" },
    } as never);
    const defaults = { keepExternalServices: {} };
    expect(buildComponentQuestions(facts, defaults)).not.toEqual([]);
    const asked = (keepExternalServices: object) =>
      buildComponentQuestions(facts, { keepExternalServices, provider: "kubernetes" } as never);
    expect(asked({})).toEqual([
      expect.objectContaining({
        id: "keepExternalServices.postgres",
        prompt: "Keep the app's PostgreSQL outside the cluster?",
        help: expect.stringMatching(/one copy, down for a short time .* no automatic failover/),
        default: true,
      }),
    ]);
    expect(asked({ postgres: false })[0]?.default).toBe(false);
    const redis = makeFacts({
      services: [{ kind: "redis", confidence: "high", evidence: ["dependency:ioredis"] }],
    } as never);
    expect(
      buildComponentQuestions(redis, { ...defaults, provider: "kubernetes" } as never),
    ).toEqual([
      expect.objectContaining({
        id: "keepExternalServices.redis",
        prompt: "Keep the app's Redis outside the cluster?",
        help: expect.stringContaining("No lets OpsCrew run Valkey in the app's namespace"),
      }),
    ]);
    const deps = await project();
    const error = await refusal(
      runInterview(deps, { answers: { ...BASE, "keepExternalServices.amqp": false } }),
    );
    expect(error.message).toContain(
      "keepExternalServices.amqp: in your Kubernetes cluster OpsCrew runs only PostgreSQL, MySQL, MariaDB, MongoDB and Valkey",
    );
    const inside = await runInterview(await project(), {
      answers: { ...BASE, "keepExternalServices.postgres": false },
    });
    expect(inside.requirements.keepExternalServices).toMatchObject({ postgres: false });
  });
});
