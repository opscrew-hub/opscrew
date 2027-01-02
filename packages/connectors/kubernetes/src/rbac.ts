import { OpsCrewError } from "@opscrew/core";
import { stringify as stringifyYaml } from "yaml";
import {
  K8S_NAMESPACE_PATTERN,
  type K8sClient,
  OPSCREW_APP_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
} from "./types";

export const DEFAULT_DEPLOYER_SERVICE_ACCOUNT = "opscrew-deployer";
export const DEFAULT_DEPLOYER_ROLE = "opscrew-deployer";
export const DEFAULT_DEPLOYER_ROLE_BINDING = "opscrew-deployer";

/** Resources that OpsCrew's namespace-scoped Role MUST NEVER request (privilege escalation). */
export const FORBIDDEN_ROLE_RESOURCES = [
  "roles",
  "rolebindings",
  "serviceaccounts",
  "serviceaccounts/token",
  "clusterroles",
  "clusterrolebindings",
  "namespaces",
] as const;

/** A single RBAC permission tuple checked via `SelfSubjectAccessReview`. */
export interface RbacRuleRequirement {
  readonly group: string;
  readonly resource: string;
  readonly subresource?: string;
  readonly verb: string;
}

/** A Kubernetes RBAC PolicyRule rendered into the bootstrap `Role`. */
export interface K8sPolicyRule {
  readonly apiGroups: readonly string[];
  readonly resources: readonly string[];
  readonly verbs: readonly string[];
}

/** Exact minimum single-namespace RBAC rules from Feature 111 `research.md` R1.2. */
export const BOOTSTRAP_ROLE_RULES: readonly K8sPolicyRule[] = [
  {
    apiGroups: [""],
    resources: ["services", "configmaps", "secrets"],
    verbs: ["get", "list", "create", "patch", "delete"],
  },
  {
    apiGroups: [""],
    resources: ["pods", "events"],
    verbs: ["get", "list", "watch"],
  },
  {
    apiGroups: [""],
    resources: ["pods/log"],
    verbs: ["get"],
  },
  {
    apiGroups: ["apps"],
    resources: ["deployments"],
    verbs: ["get", "list", "watch", "create", "patch", "delete"],
  },
  {
    apiGroups: ["apps"],
    resources: ["replicasets"],
    verbs: ["get", "list", "watch"],
  },
  {
    apiGroups: ["batch"],
    resources: ["jobs", "cronjobs"],
    verbs: ["get", "list", "watch", "create", "patch", "delete"],
  },
  {
    apiGroups: ["networking.k8s.io"],
    resources: ["ingresses", "networkpolicies"],
    verbs: ["get", "list", "create", "patch", "delete"],
  },
  {
    apiGroups: ["autoscaling"],
    resources: ["horizontalpodautoscalers"],
    verbs: ["get", "list", "watch", "create", "patch", "delete"],
  },
  {
    apiGroups: ["policy"],
    resources: ["poddisruptionbudgets"],
    verbs: ["get", "list", "create", "patch", "delete"],
  },
  {
    apiGroups: ["metrics.k8s.io"],
    resources: ["pods"],
    verbs: ["get", "list"],
  },
] as const;

/**
 * What the role also needs for a database in the namespace (feature 125), only when the plan has
 * one: whoever holds these rights can delete its data. OpsCrew itself deletes a volume only with
 * `opscrew destroy --delete-data`, after the app's name was typed, and a restore drill its own copy.
 */
export const DATABASE_ROLE_RULES: readonly K8sPolicyRule[] = [
  {
    apiGroups: ["apps"],
    resources: ["statefulsets"],
    verbs: ["get", "list", "watch", "create", "patch", "delete"],
  },
  {
    apiGroups: [""],
    resources: ["persistentvolumeclaims"],
    verbs: ["get", "list", "watch", "create", "patch", "delete"],
  },
] as const;

/** Cluster-wide over-privilege probes (`namespace: ""` means "all namespaces" in Kubernetes). */
export const OVER_PRIVILEGE_PROBES: readonly (RbacRuleRequirement & { readonly label: string })[] =
  [
    {
      group: "*",
      resource: "*",
      verb: "*",
      label: "cluster-admin (*/* across all namespaces)",
    },
    {
      group: "",
      resource: "namespaces",
      verb: "create",
      label: "cluster-wide namespace creation (create namespaces)",
    },
    {
      group: "",
      resource: "secrets",
      verb: "get",
      label: "cluster-wide secret reads (get secrets across all namespaces)",
    },
  ] as const;

/**
 * In-namespace privilege-escalation warning probes (L5): warn without blocking when the caller
 * holds broader in-namespace RBAC permissions than OpsCrew's bootstrap Role requests.
 */
export const IN_NAMESPACE_WARNING_PROBES: readonly (RbacRuleRequirement & {
  readonly label: string;
})[] = [
  {
    group: "rbac.authorization.k8s.io",
    resource: "rolebindings",
    verb: "create",
    label: "in-namespace RBAC modification (create rolebindings)",
  },
  {
    group: "",
    resource: "serviceaccounts",
    subresource: "token",
    verb: "create",
    label: "in-namespace token minting (create serviceaccounts/token)",
  },
] as const;

/** Additional RoleBinding subject (e.g. an EKS/GKE/AKS OIDC/IAM User or Group). */
export interface BootstrapRbacSubject {
  readonly kind: "User" | "Group" | "ServiceAccount";
  readonly name: string;
  readonly namespace?: string;
}

/** Input for {@link renderBootstrapRbac}. */
export interface BootstrapRbacInput {
  readonly namespace: string;
  readonly createNamespace?: boolean;
  readonly app?: string;
  readonly environment?: string;
  readonly serviceAccountName?: string;
  readonly roleName?: string;
  readonly roleBindingName?: string;
  readonly extraSubjects?: readonly BootstrapRbacSubject[];
  /** The file's path in the repository, for the command its header names. */
  readonly path?: string;
  /** The plan has a database in the namespace: adds {@link DATABASE_ROLE_RULES}. */
  readonly databases?: boolean;
}

/** One detected cluster-wide over-privilege finding. */
export interface OverPrivilegeFinding {
  readonly group: string;
  readonly resource: string;
  readonly verb: string;
  readonly label: string;
}

/** Structured result of {@link checkNamespaceRbac}. */
export interface RbacCheckResult {
  readonly ok: boolean;
  readonly namespace: string;
  readonly missingRules: readonly RbacRuleRequirement[];
  readonly overPrivileged: boolean;
  readonly overPrivilegeFindings: readonly OverPrivilegeFinding[];
  readonly warnings: readonly string[];
  readonly roleSnippet?: string;
}

/** Expands {@link K8sPolicyRule} entries into flat `(group, resource, subresource?, verb)` tuples. */
export function expandPolicyRules(rules: readonly K8sPolicyRule[]): RbacRuleRequirement[] {
  const out: RbacRuleRequirement[] = [];
  for (const rule of rules) {
    for (const group of rule.apiGroups) {
      for (const rawResource of rule.resources) {
        const slashIdx = rawResource.indexOf("/");
        const resource = slashIdx === -1 ? rawResource : rawResource.slice(0, slashIdx);
        const subresource = slashIdx === -1 ? undefined : rawResource.slice(slashIdx + 1);
        for (const verb of rule.verbs) {
          out.push({
            group,
            resource,
            ...(subresource !== undefined && { subresource }),
            verb,
          });
        }
      }
    }
  }
  return out;
}

/**
 * Returns the required namespace RBAC tuples for an operation.
 * - Full deploy/plan/apply: all R1.2 rules (excluding `metrics.k8s.io` unless `includeMetrics` is true).
 * - Read-only (`status`/`logs`/`drift`): only `get`/`list`/`watch` verbs.
 * - With a database in the namespace (`databases`): {@link DATABASE_ROLE_RULES} too.
 */
export function requiredRbacRules(
  options: { readOnly?: boolean; includeMetrics?: boolean; databases?: boolean } = {},
): RbacRuleRequirement[] {
  const filtered = [
    ...BOOTSTRAP_ROLE_RULES,
    ...(options.databases === true ? DATABASE_ROLE_RULES : []),
  ].filter((rule) => options.includeMetrics === true || !rule.apiGroups.includes("metrics.k8s.io"));
  const expanded = expandPolicyRules(filtered);
  if (options.readOnly !== true) return expanded;
  const readVerbs = new Set(["get", "list", "watch"]);
  return expanded.filter((rule) => readVerbs.has(rule.verb));
}

/** Default required namespace RBAC tuples for deploy/plan/apply operations. */
export const REQUIRED_NAMESPACE_RULES: readonly RbacRuleRequirement[] = requiredRbacRules({
  includeMetrics: false,
});

function assertValidNamespace(namespace: string): void {
  if (!K8S_NAMESPACE_PATTERN.test(namespace)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Kubernetes namespace "${namespace}".`, {
      hint: "Use a DNS-1123 label (1-63 lower-case letters, digits, or hyphens, starting and ending with a letter or digit).",
    });
  }
}

/**
 * Renders deterministic `opscrew/k8s/bootstrap-rbac.yaml` granting ONLY single-namespace
 * permissions to `opscrew-deployer` (`FR-11102`, `research.md` R1.2).
 *
 * Includes a `Namespace` document ONLY when `createNamespace: true`.
 * NEVER grants `roles`, `rolebindings`, `serviceaccounts`, or `serviceaccounts/token`.
 */
export function renderBootstrapRbac(input: BootstrapRbacInput): string {
  assertValidNamespace(input.namespace);

  const saName = input.serviceAccountName ?? DEFAULT_DEPLOYER_SERVICE_ACCOUNT;
  const roleName = input.roleName ?? DEFAULT_DEPLOYER_ROLE;
  const bindingName = input.roleBindingName ?? DEFAULT_DEPLOYER_ROLE_BINDING;

  const labels: Record<string, string> = {
    [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
    ...(input.app ? { [OPSCREW_APP_LABEL]: input.app } : {}),
    ...(input.environment ? { [OPSCREW_ENV_LABEL]: input.environment } : {}),
  };

  const docs: Record<string, unknown>[] = [];

  if (input.createNamespace === true) {
    docs.push({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: input.namespace,
        labels,
      },
    });
  }

  docs.push({
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: {
      name: saName,
      namespace: input.namespace,
      labels,
    },
  });

  docs.push({
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "Role",
    metadata: {
      name: roleName,
      namespace: input.namespace,
      labels,
    },
    rules: [...BOOTSTRAP_ROLE_RULES, ...(input.databases === true ? DATABASE_ROLE_RULES : [])].map(
      (rule) => ({
        apiGroups: [...rule.apiGroups],
        resources: [...rule.resources],
        verbs: [...rule.verbs],
      }),
    ),
  });

  const subjects: Record<string, unknown>[] = [
    {
      kind: "ServiceAccount",
      name: saName,
      namespace: input.namespace,
    },
  ];
  for (const extra of input.extraSubjects ?? []) {
    subjects.push(
      extra.kind === "ServiceAccount"
        ? {
            kind: "ServiceAccount",
            name: extra.name,
            namespace: extra.namespace ?? input.namespace,
          }
        : {
            kind: extra.kind,
            name: extra.name,
            apiGroup: "rbac.authorization.k8s.io",
          },
    );
  }

  docs.push({
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "RoleBinding",
    metadata: {
      name: bindingName,
      namespace: input.namespace,
      labels,
    },
    subjects,
    roleRef: {
      apiGroup: "rbac.authorization.k8s.io",
      kind: "Role",
      name: roleName,
    },
  });

  const header = [
    "# OpsCrew single-namespace bootstrap RBAC (apply once with your admin context):",
    `#   kubectl apply -f ${input.path ?? "opscrew/k8s/bootstrap-rbac.yaml"}`,
    "#",
    "# On DOKS / k3s (time-bounded scoped token; default kubectl create token lasts ~1h):",
    `#   kubectl create token ${saName} -n ${input.namespace} --duration=2160h`,
    "#",
    "# Intentionally grants NO ClusterRole, NO roles/rolebindings, NO serviceaccounts/token.",
    ...(input.databases === true
      ? [
          "#",
          "# Includes StatefulSets and volumes, for the app's database in this namespace. The deploy",
          "# pipeline has the same rights, so whoever takes it over can delete the database's data.",
          "# OpsCrew itself deletes a volume only when you run `opscrew destroy --delete-data` and type the",
          "# app's name, or when a restore drill ends, which deletes the copy it made.",
        ]
      : []),
  ].join("\n");

  const body = docs.map((doc) => stringifyYaml(doc, { lineWidth: 100 }).trimEnd()).join("\n---\n");

  return `${header}\n---\n${body}\n`;
}

/** Formats one RBAC requirement tuple in human-readable form. */
export function formatRbacRule(rule: RbacRuleRequirement): string {
  const group = rule.group === "" ? '"" (core)' : rule.group;
  const res = rule.subresource ? `${rule.resource}/${rule.subresource}` : rule.resource;
  return `${rule.verb} ${res} (apiGroup: ${group})`;
}

/** Builds a copy-pasteable `Role` rules snippet for the missing tuples. */
export function formatMissingRoleSnippet(
  namespace: string,
  missingRules: readonly RbacRuleRequirement[],
): string {
  const byGroupResource = new Map<
    string,
    { group: string; resource: string; verbs: Set<string> }
  >();
  for (const rule of missingRules) {
    const fullResource = rule.subresource ? `${rule.resource}/${rule.subresource}` : rule.resource;
    const key = `${rule.group}|${fullResource}`;
    let entry = byGroupResource.get(key);
    if (entry === undefined) {
      entry = { group: rule.group, resource: fullResource, verbs: new Set<string>() };
      byGroupResource.set(key, entry);
    }
    entry.verbs.add(rule.verb);
  }
  const rules = [...byGroupResource.values()]
    .sort((a, b) => a.group.localeCompare(b.group) || a.resource.localeCompare(b.resource))
    .map((entry) => ({
      apiGroups: [entry.group],
      resources: [entry.resource],
      verbs: [...entry.verbs].sort(),
    }));
  return stringifyYaml(
    {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: {
        name: DEFAULT_DEPLOYER_ROLE,
        namespace,
      },
      rules,
    },
    { lineWidth: 100 },
  ).trimEnd();
}

interface SelfSubjectAccessReviewResponse {
  status?: {
    allowed?: boolean;
    denied?: boolean;
    reason?: string;
    evaluationError?: string;
  };
}

async function runSelfSubjectAccessReview(
  client: K8sClient,
  attrs: {
    namespace: string;
    group: string;
    resource: string;
    subresource?: string;
    verb: string;
  },
): Promise<boolean> {
  const payload = {
    apiVersion: "authorization.k8s.io/v1",
    kind: "SelfSubjectAccessReview",
    spec: {
      resourceAttributes: {
        namespace: attrs.namespace,
        group: attrs.group,
        resource: attrs.resource,
        ...(attrs.subresource !== undefined && { subresource: attrs.subresource }),
        verb: attrs.verb,
      },
    },
  };
  const response = await client.requestJson<SelfSubjectAccessReviewResponse>({
    method: "POST",
    path: "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return response.status?.allowed === true;
}

/**
 * Checks every required `(group, resource, subresource?, verb)` in `namespace` using
 * `SelfSubjectAccessReview`, AND runs cluster-scope over-privilege probes (`namespace: ""`) for
 * wildcard `cluster-admin`, `create namespaces`, and `get secrets` (`FR-11102`, `SC-11103`).
 */
export async function checkNamespaceRbac(
  client: K8sClient,
  namespace: string,
  requiredRules: readonly RbacRuleRequirement[] = REQUIRED_NAMESPACE_RULES,
): Promise<RbacCheckResult> {
  assertValidNamespace(namespace);

  // 1. Always probe cluster-wide over-privilege (`namespace: ""` = all namespaces).
  const overPrivilegeFindings: OverPrivilegeFinding[] = [];
  for (const probe of OVER_PRIVILEGE_PROBES) {
    const allowed = await runSelfSubjectAccessReview(client, {
      namespace: "",
      group: probe.group,
      resource: probe.resource,
      verb: probe.verb,
    });
    if (allowed) {
      overPrivilegeFindings.push({
        group: probe.group,
        resource: probe.resource,
        verb: probe.verb,
        label: probe.label,
      });
    }
  }

  // 2. Check every required namespace-scoped permission.
  const missingRules: RbacRuleRequirement[] = [];
  for (const rule of requiredRules) {
    const allowed = await runSelfSubjectAccessReview(client, {
      namespace,
      group: rule.group,
      resource: rule.resource,
      ...(rule.subresource !== undefined && { subresource: rule.subresource }),
      verb: rule.verb,
    });
    if (!allowed) {
      missingRules.push(rule);
    }
  }

  // 3. Warn (without blocking) if the caller can also mint tokens or alter RoleBindings inside
  //    the namespace (broader than OpsCrew's least-privilege bootstrap Role).
  const warnings: string[] = [];
  for (const probe of IN_NAMESPACE_WARNING_PROBES) {
    const allowed = await runSelfSubjectAccessReview(client, {
      namespace,
      group: probe.group,
      resource: probe.resource,
      ...(probe.subresource !== undefined && { subresource: probe.subresource }),
      verb: probe.verb,
    });
    if (allowed) {
      warnings.push(
        `Kubernetes credential in namespace "${namespace}" has extra permission (${probe.label}) not needed by OpsCrew; consider tightening Role/${DEFAULT_DEPLOYER_ROLE} to match the bootstrap-rbac.yaml file \`opscrew design\` wrote.`,
      );
    }
  }

  const overPrivileged = overPrivilegeFindings.length > 0;
  const ok = !overPrivileged && missingRules.length === 0;
  return {
    ok,
    namespace,
    missingRules,
    overPrivileged,
    overPrivilegeFindings,
    warnings,
    ...(missingRules.length > 0
      ? { roleSnippet: formatMissingRoleSnippet(namespace, missingRules) }
      : {}),
  };
}

/**
 * Runs {@link checkNamespaceRbac} and throws `OpsCrewError("PHASE_PRECONDITION", ...)` if the
 * credential is cluster-wide over-privileged (refused in EVERY mode, local and CI) or lacks any
 * required permission in `namespace`. A login that lacks only a database's rights was set up before
 * the plan had one: the error names the command that adds them (`bootstrapFile`).
 */
export async function assertNamespaceRbac(
  client: K8sClient,
  namespace: string,
  requiredRules: readonly RbacRuleRequirement[] = REQUIRED_NAMESPACE_RULES,
  options: { readonly bootstrapFile?: string } = {},
): Promise<RbacCheckResult> {
  const result = await checkNamespaceRbac(client, namespace, requiredRules);

  if (result.overPrivileged) {
    const findings = result.overPrivilegeFindings.map((f) => f.label).join("; ");
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Refusing over-privileged Kubernetes credentials for namespace "${namespace}": caller has cluster-wide permissions (${findings}).`,
      {
        hint: `OpsCrew refuses cluster-admin, system:masters, and cluster-wide credentials in every mode. Apply the bootstrap-rbac.yaml file \`opscrew design\` wrote once with your admin context, then authenticate OpsCrew with the namespace-scoped "${DEFAULT_DEPLOYER_SERVICE_ACCOUNT}" identity (OIDC/IAM on EKS/GKE/AKS, or \`kubectl create token ${DEFAULT_DEPLOYER_SERVICE_ACCOUNT} -n ${namespace} --duration=2160h\` via OPSCREW_K8S_TOKEN on DOKS/k3s).`,
      },
    );
  }

  if (result.missingRules.length > 0) {
    const listed = result.missingRules.map(formatRbacRule).join(", ");
    const forDatabase = new Set(expandPolicyRules(DATABASE_ROLE_RULES).map(formatRbacRule));
    if (result.missingRules.every((rule) => forDatabase.has(formatRbacRule(rule)))) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew's login in namespace "${namespace}" may not run a database there yet. It lacks: ${listed}. Nothing was changed.`,
        {
          hint: `Apply the role again with your admin context, then repeat the command: kubectl apply -f ${options.bootstrapFile ?? "opscrew/k8s/bootstrap-rbac.yaml"}. It adds rights in this namespace only.`,
        },
      );
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Kubernetes credential lacks required RBAC permissions in namespace "${namespace}": ${listed}.`,
      {
        hint: `Apply the bootstrap-rbac.yaml file \`opscrew design\` wrote (or add the missing rules to Role/${DEFAULT_DEPLOYER_ROLE} in namespace "${namespace}"):\n${result.roleSnippet}`,
      },
    );
  }

  return result;
}
