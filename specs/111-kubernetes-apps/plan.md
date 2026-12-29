# Implementation Plan: 111 Apps in a Kubernetes Cluster the User Already Runs (First Step)

- **Feature:** `111` — Apps in a Kubernetes cluster the user already runs (first step, `0.2.18`)
- **Spec:** [spec.md](spec.md)
- **Research:** [research.md](research.md)
- **Constitution:** `1.18.0` (Principles I & X explicitly permit single-namespace Kubernetes deployments via OpsCrew's Kubernetes adapter)

---

## Architecture & Design Decisions (D1–D9)

### D1. Contracts, Schema, and ADR Seams (Shared Files)
- **`docs/adr/0046-kubernetes-target.md`:** Documents the hash-approved `K8sPlan` model, single-namespace RBAC boundary, GitOps refusal rule, and SSA dry-run/apply lifecycle (mirroring ADR 0011 and ADR 0012).
- **`packages/contracts`:**
  - Add `"kubernetes"` to `ProviderId` (NOT `VpsProviderId`, mirroring `"portainer"` in ADR 0012 because OpsCrew never creates, sizes, or prices cluster nodes).
  - Add `"k8s-apply"` to `APPROVAL_KINDS` in `packages/contracts/src/safety.ts` (never granted by `--yes`, bound to `k8sPlanHash`).
- **`packages/plan-schema`:**
  - Add `"kubernetes"` to `TargetProviderSchema` and `DeployModeSchema`.
  - Add `KubernetesTargetSchema` (`namespace` DNS-1123 label, `clusterKind`: `"eks" | "gke" | "aks" | "doks" | "k3s" | "other"`, optional `ingressClassName`, `ingressAnnotations`, `tlsSecretName`, `networkPolicy` boolean default `true`, `tunnel`: `"cloudflare"` optional, `hpa`: `{ minReplicas, maxReplicas, targetCpuPercent?, targetMemoryPercent?, scaleDownStabilizationSeconds? }`).
  - Cross-field validation (`packages/plan-schema/src/kubernetes.ts`):
    - Refuse in-cluster self-hosted databases (`plan.services` must either be empty or placed externally on a managed cloud or server target).
    - Refuse VPS/host-only fields (`scaling.pool`, `scaling.crashLoopRollback`, `scaling.loadBalancer`, `crypt`, `servers`, `network`, `deploy.snapshots`, `app.replicas` when `hpa` is set).
    - Refuse `hpa` unless container `resources` / memory & CPU requests can be derived (positive bounds, `1 <= minReplicas <= maxReplicas <= 50`).
    - Strip `kubernetes`-only optional fields in `packages/plan-schema/src/game-server.test.ts` (`legacyOnly`) and register any new plan fields in `packages/iac-templates/src/swarm/plan-fields.test.ts` (`REFUSED_BY_SCHEMA`).

### D2. Zero-Dependency Typed Adapter: `@opscrew/connector-kubernetes`
- New workspace package `packages/connectors/kubernetes` (`@opscrew/connector-kubernetes`) with **zero new third-party runtime dependencies** (Constitution X: uses Node.js 22+ built-in `node:https`, `node:tls`, `node:child_process`, `node:crypto`, plus workspace `yaml`, `zod`, `@opscrew/core`, `@opscrew/contracts`).
- **Transport abstraction (`K8sTransport`):** Injectable HTTPS client interface (`request({ method, path, query, headers, body, signal })`) so every unit test runs 100% offline against an in-memory fake Kubernetes API server (Constitution VII).
- **Real transport (`createK8sTransport`):**
  - Parses kubeconfig (`KUBECONFIG` / `~/.kube/config` + selected context) OR direct env credentials (`OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`, `OPSCREW_K8S_TOKEN`).
  - Enforces TLS verification against the pinned cluster CA and computes `clusterCaSha256` (refusing `insecure-skip-tls-verify: true`).
  - Supports bearer tokens, mTLS client certs, and `ExecCredential` (`client.authentication.k8s.io/v1` / `v1beta1`) for `aws eks get-token`, `gke-gcloud-auth-plugin`, and `kubelogin` without requiring `kubectl`.
- **Machine-local metadata:** `.opscrew/kubernetes.<env>.json` (gitignored) stores non-secret cluster reference metadata (`clusterServer`, `clusterCaSha256`, `namespace`, `contextName`, `lastDeployedDigest`) — NEVER tokens or private keys.

### D3. Namespace-Scoped RBAC Bootstrap & `SelfSubjectAccessReview` Pre-Flight
- **`renderBootstrapRbac(input)`** renders `opscrew/k8s/bootstrap-rbac.yaml`:
  - Optional `Namespace` (only when `createNamespace: true`).
  - `ServiceAccount` (`opscrew-deployer`), `Role` (`opscrew-deployer` with exact R1.2 API groups/resources/verbs; explicitly NO `roles`, `rolebindings`, `serviceaccounts`, `serviceaccounts/token`), and `RoleBinding`.
- **`checkNamespaceRbac(client, namespace, requiredRules)`:**
  - Calls `POST /apis/authorization.k8s.io/v1/selfsubjectaccessreviews` for every required `(group, resource, subresource?, verb)` in `namespace`. Missing rules return structured findings + copy-pasteable `Role` snippet.
  - Calls cluster-scope over-privilege probes (`namespace: ""`) for `(*, *, *)`, `("", "namespaces", "create")`, and `("", "secrets", "get")`. Reports `overPrivileged: true` with exact findings (warning locally, hard refusal in CI / strict mode).

### D4. GitOps Detection (`detectGitOps`)
- Lists in-namespace resources (`Deployment`, `Service`, `Ingress`, `CronJob`, `ConfigMap`, `Secret`, `HPA`, `PDB`, `NetworkPolicy`) and `Event`s (all within R1.2 namespace `Role`), plus optional best-effort `GET /api/v1/namespaces/{ns}` (ignoring 403).
- Checks exact official markers from `research.md` R3.2:
  - **Argo CD:** `argocd.argoproj.io/tracking-id`, `managed-by: argocd.argoproj.io`, any `argocd.argoproj.io/*` annotation/label, `managedFields[].manager` in `{"argocd-controller", "argocd-application-controller"}`. Does **not** trigger on `app.kubernetes.io/instance` alone.
  - **Flux CD:** `kustomize.toolkit.fluxcd.io/*`, `helm.toolkit.fluxcd.io/*` labels/annotations, `managedFields[].manager` in `{"kustomize-controller", "helm-controller", "flux-client-side-apply"}`, or `Event`s from `kustomize-controller` / `helm-controller`.
- Any match returns a structured `GitOpsConflict` and aborts `plan` and `apply` before any write.

### D5. Manifest Rendering (`packages/iac-templates/src/kubernetes/`)
- Deterministic pure functions rendering standard Kubernetes YAML manifests into `opscrew/k8s/` (for user ownership, Constitution II) and structured resource objects for `K8sPlan`:
  - Common labels on every object: `app.kubernetes.io/managed-by: opscrew`, `app.kubernetes.io/name: <app>`, `app.kubernetes.io/component: <web|worker|cron|release|tunnel>`, `opscrew.dev/app: <app>`, `opscrew.dev/env: <env>`.
  - Web `Deployment` (`apps/v1`): pinned image digest, explicit `resources.requests` & `limits`, `readinessProbe` + `livenessProbe` on health path, `revisionHistoryLimit: 5`, `securityContext` (`runAsNonRoot`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`), `opscrew.dev/secret-hash` annotation, `envFrom: [{ secretRef }]`, **omitting `spec.replicas` whenever HPA is enabled**.
  - `Service` (`v1`), `PodDisruptionBudget` (`policy/v1`, when replicas or `hpa.maxReplicas > 1`), `Ingress` (`networking.k8s.io/v1`, never hardcoding `nginx`; sets `ingressClassName` only if specified, optional `tls` block) OR `cloudflared` `Deployment` when `tunnel: "cloudflare"`, optional `NetworkPolicy` (`networking.k8s.io/v1`).
  - Worker `Deployment`s (`apps/v1`, `strategy.type: Recreate` + `replicas: 1` when `single: true`, `terminationGracePeriodSeconds` from `stopGraceSeconds`).
  - `CronJob`s (`batch/v1`, `timeZone: "Etc/UTC"`, `concurrencyPolicy: Forbid`, `successfulJobsHistoryLimit: 3`, `failedJobsHistoryLimit: 3`, `activeDeadlineSeconds`).
  - Release `Job` (`batch/v1`, `backoffLimit: 0`, `restartPolicy: Never`, `activeDeadlineSeconds`, `ttlSecondsAfterFinished: 86400`; mounts separate DB-owner Secret when ADR 0037 `logins: separate` is active).
  - `HorizontalPodAutoscaler` (`autoscaling/v2`, `minReplicas`, `maxReplicas`, CPU/memory metrics, `behavior.scaleDown.stabilizationWindowSeconds`).
  - **Zero plaintext secrets** in any rendered YAML file.

### D6. Hash-Bound Plan & Apply (`planK8s`, `k8sPlanHash`, `applyK8s`)
- **`K8sPlan`:** Canonical zod-validated plan object containing `schemaVersion: 1`, `action`, `app`, `environment`, `clusterServer`, `clusterCaSha256`, `namespace`, optional `releaseJob`, sorted `manifests[]`, `secrets[]` (name, type, sorted keys, non-secret SHA-256 fingerprints — NEVER plaintext), and sorted `prune[]`.
- **`planK8s`:**
  1. Runs `checkNamespaceRbac` + `detectGitOps` + (if HPA) `probeMetricsServer` (`GET /apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods`).
  2. Runs SSA `?dryRun=All&fieldManager=opscrew` (`force=false`) for every desired manifest, computing human-readable diffs and recording any field-manager conflicts.
  3. Lists OpsCrew-labeled resources in `namespace` to compute deterministic `prune[]`.
  4. Returns `{ plan, hash: k8sPlanHash(plan), diffs, conflicts, warnings, hasDestroy }`.
- **`applyK8s`:**
  1. Verifies `k8sPlanHash(plan) === approvedHash`, verifies `clusterServer`, `clusterCaSha256`, and `namespace` match the live client, re-runs `detectGitOps`, and verifies `allowDestroy` + typed confirmation when `prune[]` is non-empty or `action === "destroy"`.
  2. Upserts managed `Secret`s in memory over TLS (never logged).
  3. If `releaseJob` is present: creates the `Job`, watches until `Complete=True` or `Failed=True`. On `Failed=True`, fetches redacted pod logs and throws **without** applying `Deployment`s/`CronJob`s.
  4. Applies desired manifests via SSA `?fieldManager=opscrew` (`force=true` only for approved conflict resolution), waits for `Deployment` rollouts (`Available=True` + `observedGeneration === generation`), then deletes `prune[]`.
  5. Records the apply outcome in the audit log (redacted, zero secrets).

### D7. Day-to-Day Agent Commands (`packages/agents/src/kubernetes/` & CLI wiring)
- **`provision` (`packages/agents/src/provision/kubernetes.ts`):** Orchestrates external infra (`iac-apply` if Cloudflare DNS/Tunnel or managed cloud DB is present), renders `opscrew/k8s/` + `bootstrap-rbac.yaml`, runs `planK8s`, requests `k8s-apply` approval (registered in `approvals-shown.test.ts`), and calls `applyK8s`.
- **`status` (`packages/agents/src/status/kubernetes.ts`):** Reads Deployments, Pods (waiting/terminated reasons), HPA, CronJobs, and Warning Events in the namespace.
- **`logs` (`packages/agents/src/logs/kubernetes.ts`):** Selects pods by `opscrew.dev/app` + component, streams/reads `/pods/{name}/log` (`previous`, `follow`, `tailLines`, `sinceSeconds`), redacts every line.
- **`drift` (`packages/agents/src/drift/kubernetes.ts`):** Runs SSA `dryRun=All` (`force=false`), ignores server metadata, `.status`, `spec.replicas` on HPA-managed Deployments, and plaintext `Secret.data`; reports diffs, field-manager conflicts, orphaned OpsCrew resources, and GitOps markers.
- **`rollback` (`packages/agents/src/rollback/kubernetes.ts`):** Builds a `K8sPlan` (`action: "rollback"`) pinned to the chosen previous image digest, runs `k8s-apply` approval + apply, and warns that external DB migrations are not undone.
- **`rotate` (`packages/agents/src/rotate/kubernetes.ts`):** Updates managed `Secret`s + bumps `opscrew.dev/secret-hash` on web/worker `Deployment`s under `k8s-apply` to trigger zero-downtime `RollingUpdate`.
- **`destroy` (`packages/agents/src/destroy/kubernetes.ts`):** Builds a `K8sPlan` (`action: "destroy"`) listing only OpsCrew-labeled resources in `namespace`, requires `allowDestroy` + typed confirmation, deletes them, and **never** deletes the `Namespace`.
- **`design` & `interview`:** Recognizes existing Kubernetes clusters, asks for namespace / cluster kind / ingress class / TLS / optional HPA bounds, discloses etcd encryption responsibility and credential scope, and renders `opscrew/k8s/bootstrap-rbac.yaml`.

### D8. CI/CD Workflows (`packages/iac-templates/src/workflow/kubernetes.ts`)
- Renders deploy & rollback workflows for GitHub Actions and GitLab CI when `plan.target.mode === "kubernetes"`:
  - Authenticates via OIDC for EKS (`aws-actions/configure-aws-credentials` + `aws eks update-kubeconfig`), GKE (`google-github-actions/auth` + `gke-gcloud-auth-plugin`), and AKS (`azure/login` + `kubelogin`), or via a namespace-scoped SA token (`OPSCREW_K8S_TOKEN` + `OPSCREW_K8S_SERVER` + `OPSCREW_K8S_CA_DATA`) for DOKS/k3s.
  - Builds & pushes the pinned digest image, runs the release `Job` to completion before applying workloads, and rolls out via SSA with `--field-manager=opscrew`.
  - Never references or stores a cluster-admin kubeconfig.

### D9. Documentation & E2E Coverage
- New user guide `docs/guide/kubernetes.md` covering EKS, GKE, AKS, DOKS, and k3s setup, one-time `bootstrap-rbac.yaml`, Argo CD / Flux conflict rule, HPA + `metrics-server`, Ingress/TLS (noting Ingress NGINX retirement), etcd encryption disclosure, and `status`/`logs`/`drift`/`rollback`/`rotate`/`destroy`.
- Update `docs/e2e-coverage.md` with offline + live k3s/cluster verification status.

---

## Shared Files Requiring Lead Sign-Off

1. `packages/contracts/src/connector.ts` — add `"kubernetes"` to `ProviderId` (not `VpsProviderId`).
2. `packages/contracts/src/safety.ts` — add `"k8s-apply"` to `APPROVAL_KINDS`.
3. `packages/plan-schema/src/enums.ts`, `packages/plan-schema/src/plan.ts`, `packages/plan-schema/src/index.ts`, `packages/plan-schema/src/game-server.test.ts` — add `"kubernetes"` provider/mode and `KubernetesTargetSchema` (plus `gen:schemas` output).
4. `packages/iac-templates/src/swarm/plan-fields.test.ts` — register new optional Kubernetes plan fields under `REFUSED_BY_SCHEMA`.
5. `packages/agents/src/provision/approvals-shown.test.ts` — register `k8s-apply` approval coverage.
6. `pnpm-lock.yaml` / `tsconfig.json` / workspace references — only to register the new workspace package `@opscrew/connector-kubernetes` (zero new external npm dependencies).
