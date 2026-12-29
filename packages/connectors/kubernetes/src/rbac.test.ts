import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import {
  assertNamespaceRbac,
  BOOTSTRAP_ROLE_RULES,
  checkNamespaceRbac,
  DEFAULT_DEPLOYER_ROLE,
  DEFAULT_DEPLOYER_SERVICE_ACCOUNT,
  FORBIDDEN_ROLE_RESOURCES,
  IN_NAMESPACE_WARNING_PROBES,
  OVER_PRIVILEGE_PROBES,
  REQUIRED_NAMESPACE_RULES,
  renderBootstrapRbac,
  requiredRbacRules,
} from "./rbac";
import { createK8sClient } from "./transport";
import type { K8sTransport } from "./types";

interface SsarAttrs {
  namespace?: string;
  group?: string;
  resource?: string;
  subresource?: string;
  verb?: string;
}

function makeSsarClient(allowFn: (attrs: SsarAttrs) => boolean): {
  client: ReturnType<typeof createK8sClient>;
  calls: SsarAttrs[];
} {
  const calls: SsarAttrs[] = [];
  const transport: K8sTransport = {
    clusterServer: "https://k8s.example.com:6443",
    clusterCaSha256: "b".repeat(64),
    async request(req) {
      expect(req.method).toBe("POST");
      expect(req.path).toBe("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews");
      const parsed = JSON.parse(req.body ?? "{}") as {
        spec?: { resourceAttributes?: SsarAttrs };
      };
      const attrs = parsed.spec?.resourceAttributes ?? {};
      calls.push(attrs);
      return {
        status: 201,
        headers: {},
        body: JSON.stringify({
          apiVersion: "authorization.k8s.io/v1",
          kind: "SelfSubjectAccessReview",
          status: { allowed: allowFn(attrs) },
        }),
      };
    },
  };
  return { client: createK8sClient(transport), calls };
}

describe("renderBootstrapRbac", () => {
  it("renders ServiceAccount, Role, and RoleBinding without Namespace when createNamespace is omitted", () => {
    const yaml = renderBootstrapRbac({ namespace: "shop-prod", app: "shop", environment: "prod" });
    const docs = parseAllDocuments(yaml).map((d) => d.toJSON() as Record<string, unknown>);
    expect(docs.map((d) => d.kind)).toEqual(["ServiceAccount", "Role", "RoleBinding"]);

    const role = docs[1] as {
      metadata: { name: string; namespace: string };
      rules: Array<{ apiGroups: string[]; resources: string[]; verbs: string[] }>;
    };
    expect(role.metadata.name).toBe(DEFAULT_DEPLOYER_ROLE);
    expect(role.metadata.namespace).toBe("shop-prod");

    // NEVER grants roles, rolebindings, serviceaccounts, serviceaccounts/token, or cluster-scoped resources.
    const allResources = role.rules.flatMap((r) => r.resources);
    for (const forbidden of FORBIDDEN_ROLE_RESOURCES) {
      expect(allResources).not.toContain(forbidden);
    }
    expect(role.rules).toEqual(BOOTSTRAP_ROLE_RULES);
  });

  it("includes Namespace only when createNamespace: true and supports extraSubjects for OIDC/IAM", () => {
    const yaml = renderBootstrapRbac({
      namespace: "shop-staging",
      createNamespace: true,
      extraSubjects: [{ kind: "User", name: "arn:aws:iam::123456789012:role/opscrew-ci" }],
    });
    const docs = parseAllDocuments(yaml).map((d) => d.toJSON() as Record<string, unknown>);
    expect(docs.map((d) => d.kind)).toEqual(["Namespace", "ServiceAccount", "Role", "RoleBinding"]);

    const binding = docs[3] as { subjects: Array<Record<string, string>> };
    expect(binding.subjects).toEqual([
      { kind: "ServiceAccount", name: DEFAULT_DEPLOYER_SERVICE_ACCOUNT, namespace: "shop-staging" },
      {
        kind: "User",
        name: "arn:aws:iam::123456789012:role/opscrew-ci",
        apiGroup: "rbac.authorization.k8s.io",
      },
    ]);
  });

  it("rejects invalid namespace names", () => {
    expect(() => renderBootstrapRbac({ namespace: "Invalid_NS" })).toThrow(
      /Invalid Kubernetes namespace/,
    );
  });
});

describe("checkNamespaceRbac & assertNamespaceRbac", () => {
  it("passes for a properly scoped namespace-only deployer credential", async () => {
    const { client, calls } = makeSsarClient((attrs) => {
      // Cluster-scope probes (`namespace: ""`) MUST be denied.
      if (attrs.namespace === "") return false;
      return attrs.namespace === "shop-prod";
    });

    const result = await assertNamespaceRbac(client, "shop-prod");
    expect(result.ok).toBe(true);
    expect(result.overPrivileged).toBe(false);
    expect(result.missingRules).toEqual([]);
    // 3 cluster-scope probes + all required namespace rules + 2 in-namespace warning probes.
    expect(calls.length).toBe(
      OVER_PRIVILEGE_PROBES.length +
        REQUIRED_NAMESPACE_RULES.length +
        IN_NAMESPACE_WARNING_PROBES.length,
    );
  });

  it("fails fast naming exact missing namespace verbs and provides a Role snippet", async () => {
    const { client } = makeSsarClient((attrs) => {
      if (attrs.namespace === "") return false;
      if (attrs.group === "apps" && attrs.resource === "deployments" && attrs.verb === "patch") {
        return false;
      }
      if (attrs.group === "" && attrs.resource === "pods" && attrs.subresource === "log") {
        return false;
      }
      return true;
    });

    const check = await checkNamespaceRbac(client, "shop-prod");
    expect(check.ok).toBe(false);
    expect(check.overPrivileged).toBe(false);
    expect(check.missingRules).toEqual([
      { group: "", resource: "pods", subresource: "log", verb: "get" },
      { group: "apps", resource: "deployments", verb: "patch" },
    ]);
    expect(check.roleSnippet).toContain("pods/log");
    expect(check.roleSnippet).toContain("deployments");

    await expect(assertNamespaceRbac(client, "shop-prod")).rejects.toSatisfy(
      (err: Error & { code?: string; hint?: string }) =>
        err.code === "PHASE_PRECONDITION" &&
        err.message.includes("get pods/log") &&
        err.message.includes("patch deployments") &&
        Boolean(err.hint?.includes("bootstrap-rbac.yaml")),
    );
  });

  it("REFUSES cluster-admin / system:masters / cluster-wide credentials in every mode", async () => {
    // 1. cluster-admin (*/*)
    const admin = makeSsarClient(() => true);
    await expect(assertNamespaceRbac(admin.client, "shop-prod")).rejects.toSatisfy(
      (err: Error & { code?: string; hint?: string }) =>
        err.code === "PHASE_PRECONDITION" &&
        /over-privileged/i.test(err.message) &&
        err.message.includes("cluster-admin") &&
        Boolean(err.hint?.includes("bootstrap-rbac.yaml")),
    );

    // 2. Cluster-wide create namespaces only
    const nsCreator = makeSsarClient(
      (attrs) =>
        attrs.namespace === "shop-prod" ||
        (attrs.namespace === "" && attrs.resource === "namespaces" && attrs.verb === "create"),
    );
    const checkNs = await checkNamespaceRbac(nsCreator.client, "shop-prod");
    expect(checkNs.ok).toBe(false);
    expect(checkNs.overPrivileged).toBe(true);
    expect(checkNs.overPrivilegeFindings.map((f) => f.resource)).toEqual(["namespaces"]);
    await expect(assertNamespaceRbac(nsCreator.client, "shop-prod")).rejects.toThrow(
      /create namespaces/,
    );

    // 3. Cluster-wide secret read only
    const secretReader = makeSsarClient(
      (attrs) =>
        attrs.namespace === "shop-prod" ||
        (attrs.namespace === "" && attrs.resource === "secrets" && attrs.verb === "get"),
    );
    await expect(assertNamespaceRbac(secretReader.client, "shop-prod")).rejects.toThrow(
      /get secrets/,
    );
  });

  it("supports readOnly and includeMetrics subsets via requiredRbacRules", () => {
    const ro = requiredRbacRules({ readOnly: true });
    expect(ro.every((r) => ["get", "list", "watch"].includes(r.verb))).toBe(true);
    expect(ro.some((r) => r.group === "metrics.k8s.io")).toBe(false);

    const withMetrics = requiredRbacRules({ includeMetrics: true });
    expect(withMetrics.some((r) => r.group === "metrics.k8s.io" && r.resource === "pods")).toBe(
      true,
    );
  });

  it("warns without blocking when caller has in-namespace create rolebindings or serviceaccounts/token (L5)", async () => {
    const broadInNamespace = makeSsarClient((attrs) => attrs.namespace === "shop-prod");
    const check = await assertNamespaceRbac(broadInNamespace.client, "shop-prod");
    expect(check.ok).toBe(true);
    expect(check.overPrivileged).toBe(false);
    expect(check.warnings).toHaveLength(2);
    expect(check.warnings.some((w) => w.includes("create rolebindings"))).toBe(true);
    expect(check.warnings.some((w) => w.includes("create serviceaccounts/token"))).toBe(true);
  });
});
