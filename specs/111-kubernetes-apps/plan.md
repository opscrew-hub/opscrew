# Implementation Plan: 111 Apps in a Kubernetes Cluster the User Already Runs (First Step)

- **Feature:** `111` — Apps in a Kubernetes cluster the user already runs (first step, `0.2.18`)
- **Spec:** [spec.md](spec.md)
- **Research:** [research.md](research.md)
- **Constitution:** `1.18.0` (Principles I & X explicitly permit single-namespace Kubernetes deployments via OpsCrew's Kubernetes adapter)

---

## Architecture & Design Decisions (D1–D9)

### D1. Contracts, Schema, and ADR Seams (Shared Files)
- **`docs/adr/0046-kubernetes-target.md`:** Documents the hash-approved `K8sPlan` model, single-namespace RBAC boundary, GitOps refusal rule, and SSA dry-run/apply lifecycle (mirroring ADR 0011 and ADR 0012).
- **`packages/contracts` & approval wiring:**
  - Add `"kubernetes"` to `ProviderId` in `packages/contracts/src/connector.ts` (NOT `VpsProviderId`, mirroring `"portainer"` in ADR 0012 because OpsCrew never creates, sizes, or prices cluster nodes).
  - Add `"k8s-apply"` to `APPROVAL_KINDS` in `packages/contracts/src/safety.ts` (never granted by `--yes`, bound to `k8sPlanHash`), and wire its label/formatting/refusal across `packages/core/src/approvals.ts`, `packages/cli/src/approval.ts`, `packages/cli/src/report.ts`, `packages/mcp-server/src/tools/deploy.ts`, and `packages/agents/src/destroy/__fixtures__/confirm.ts`.
- **`packages/plan-schema`:**
  - Add `"kubernetes"` to `DeployProviderSchema` (`packages/plan-schema/src/enums.ts:203`) and add `KubernetesTargetSchema` (with `provider: "kubernetes"`, `mode: "kubernetes"`, following the existing per-target mode convention such as `"portainer-stack"`) to `DeployTargetSchema` (`packages/plan-schema/src/plan.ts:875`).
  - `KubernetesTargetSchema` fields: `namespace` (DNS-1123 label), `clusterKind` (`"eks" | "gke" | "aks" | "doks" | "k3s" | "other"`), optional `ingressClassName`, `ingressAnnotations`, `tlsSecretName`, `networkPolicy` (boolean, default `true`), optional `tunnel: "cloudflare"`, optional `hpa: { minReplicas, maxReplicas, targetCpuPercent?, targetMemoryPercent?, scaleDownStabilizationSeconds? }`.
  - Cross-field validation (`packages/plan-schema/src/kubernetes.ts`):
    - Refuse in-cluster self-hosted databases (`plan.services` must either be empty or placed externally on a managed cloud or server target).
    - Refuse VPS/host-only fields: `dataEncryption`, `servers`, `network`, `deploy.snapshots`, `snapshots`, `scaling.pool`, `scaling.crashLoopRollback`, `scaling.loadBalancer`, `scaling.autoscale`, `scaling.workerAutoscale`, `scaling.canary`, `tuning`, `adminPorts`, `gameServer`, `mailServer`, `gitea`, `headscale`, `portainer`, `companions`, `storage`, and `app.replicas` when `hpa` is set.
    - Refuse `hpa` unless container `resources` / memory & CPU requests can be derived (positive bounds, `1 <= minReplicas <= maxReplicas <= 50`).
    - Strip `kubernetes`-only optional fields in `packages/plan-schema/src/game-server.test.ts` (`legacyOnly`) and add a dedicated `packages/iac-templates/src/kubernetes/plan-fields.test.ts` coverage test (in the style of `swarm/plan-fields.test.ts`, which only walks `SWARM_TARGETS = ["own", "portainer"]` and needs no edits).

### D2. Zero-Dependency Typed Adapter: `@opscrew/connector-kubernetes`
- New workspace package `packages/connectors/kubernetes` (`@opscrew/connector-kubernetes`) with **zero new third-party runtime dependencies** (Constitution X: uses Node.js 22+ built-in `node:https`, `node:tls`, `node:child_process`, `node:crypto`, plus workspace `yaml`, `zod`, `@opscrew/core`, `@opscrew/contracts`).
- **Transport abstraction (`K8sTransport`):** Injectable HTTPS client interface (`request({ method, path, query, headers, body, signal })`) so every unit test runs 100% offline against an in-memory fake Kubernetes API server (Constitution VII).
- **Real transport (`createK8sTransport`):**
  - Parses kubeconfig (`KUBECONFIG` / `~/.kube/config` + selected context) OR direct env credentials (`OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`, `OPSCREW_K8S_TOKEN`).
  - Enforces TLS verification against the pinned cluster CA and computes `clusterCaSha256` (refusing `insecure-skip-tls-verify: true`).
  - Supports bearer tokens, mTLS client certs, and `ExecCredential` (`client.authentication.k8s.io/v1` / `v1beta1`) for `aws eks get-token`, `gke-gcloud-auth-plugin`, and `kubelogin` without requiring `kubectl`. `ExecCredential` plugins are invoked via `execFile` with **no shell**, a minimal allowlisted environment (no arbitrary secret env leakage), a strict timeout, and redacted stderr/stdout.
- **Machine-local metadata:** `.opscrew/kubernetes.<env>.json` (gitignored) stores non-secret cluster reference metadata (`clusterServer`, `clusterCaSha256`, `namespace`, `contextName`, `lastDeployedDigest`) — NEVER tokens or private keys.

### D3. Namespace-Scoped RBAC Bootstrap & `SelfSubjectAccessReview` Pre-Flight
- **`renderBootstrapRbac(input)`** renders `opscrew/k8s/bootstrap-rbac.yaml`:
  - Optional `Namespace` (only when `createNamespace: true`).
  - `ServiceAccount` (`opscrew-deployer`), `Role` (`opscrew-deployer` with exact R1.2 API groups/resources/verbs; explicitly NO `roles`, `rolebindings`, `serviceaccounts`, `serviceaccounts/token`), and `RoleBinding`.
- **`checkNamespaceRbac(client, namespace, requiredRules)`:**
  - Calls `POST /apis/authorization.k8s.io/v1/selfsubjectaccessreviews` for every required `(group, resource, subresource?, verb)` in `namespace`. Missing rules return structured findings + copy-pasteable `Role` snippet.
  - Calls cluster-scope over-privilege probes (`namespace: ""`) for `(*, *, *)`, `("", "namespaces", "create")`, and `("", "secrets", "get")`. Reports `overPrivileged: true` and **refuses in every mode (local and CI)** with exact remediation steps pointing to `bootstrap-rbac.yaml` and a namespace-scoped `opscrew-deployer` credential (Constitution 1.18.0 X, `research.md` R1.5).
  - **Scoped credential handover, lifetime & rotation:** On EKS/GKE/AKS, `opscrew-deployer` binds to a dedicated IAM/OIDC principal; on DOKS/k3s, the operator supplies a time-bounded ServiceAccount token (`kubectl create token opscrew-deployer -n <ns> --duration=2160h`, e.g. 90 days — since default `kubectl create token` lasts ~1 hour, `research.md` R1.5 Option B) via `OPSCREW_K8S_TOKEN` or a dedicated scoped kubeconfig context stored in env or OpsCrew's encrypted secrets store (never in `.opscrew/kubernetes.<env>.json`). OpsCrew checks the token's `exp` claim to warn before expiry; renewing/rotating replaces the stored token and verifies `SelfSubjectAccessReview` before dropping the old credential.

### D4. GitOps Detection (`detectGitOps`)
- Lists in-namespace resources (`Deployment`, `Service`, `Ingress`, `CronJob`, `ConfigMap`, `Secret`, `HPA`, `PDB`, `NetworkPolicy`) and `Event`s (all within R1.2 namespace `Role`), plus optional best-effort `GET /api/v1/namespaces/{ns}` (ignoring 403).
- Checks exact official markers from `research.md` R3.2:
  - **Argo CD:** `argocd.argoproj.io/tracking-id`, `managed-by: argocd.argoproj.io`, any `argocd.argoproj.io/*` annotation/label, `managedFields[].manager` in `{"argocd-controller", "argocd-application-controller"}`. Does **not** trigger on `app.kubernetes.io/instance` alone.
  - **Flux CD:** `kustomize.toolkit.fluxcd.io/*`, `helm.toolkit.fluxcd.io/*` labels/annotations, `managedFields[].manager` in `{"kustomize-controller", "helm-controller", "flux-client-side-apply"}`, or `Event`s from `kustomize-controller` / `helm-controller`.
- Any match returns a structured `GitOpsConflict` and aborts `plan` and `apply` before any write.

### D5. Manifest Rendering (`packages/iac-templates/src/kubernetes/`)
- Deterministic pure functions rendering standard Kubernetes YAML manifests into `opscrew/k8s/` (for user ownership, Constitution II) and structured resource objects for `K8sPlan`:
  - Common labels on every object: `app.kubernetes.io/managed-by: opscrew`, `app.kubernetes.io/name: <app>`, `app.kubernetes.io/component: <web|worker|cron|release|tunnel>`, `opscrew.dev/app: <app>`, `opscrew.dev/env: <env>`.
  - Web `Deployment` (`apps/v1`): pinned image digest, explicit `resources.requests` & `limits`, `readinessProbe` + `livenessProbe` on health path, `revisionHistoryLimit: 5`, `securityContext` (`runAsNonRoot`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`), `envFrom: [{ secretRef }]`, **omitting `spec.replicas` whenever HPA is enabled**. Committed `opscrew/k8s/*.yaml` omits `opscrew.dev/secret-hash` (injected in memory at apply/rotate time using the keyed fingerprint from D6).
  - `Service` (`v1`), `PodDisruptionBudget` (`policy/v1`, when replicas or `hpa.maxReplicas > 1`), `Ingress` (`networking.k8s.io/v1`, never hardcoding `nginx`; sets `ingressClassName` only if specified, optional `tls` block) OR `cloudflared` `Deployment` when `tunnel: "cloudflare"`, optional `NetworkPolicy` (`networking.k8s.io/v1`).
  - Worker `Deployment`s (`apps/v1`, `strategy.type: Recreate` + `replicas: 1` when `single: true`, `terminationGracePeriodSeconds` from `stopGraceSeconds`).
  - `CronJob`s (`batch/v1`, `timeZone: "Etc/UTC"`, `concurrencyPolicy: Forbid`, `successfulJobsHistoryLimit: 3`, `failedJobsHistoryLimit: 3`, `activeDeadlineSeconds`).
  - Release `Job` (`batch/v1`, `backoffLimit: 0`, `restartPolicy: Never`, `activeDeadlineSeconds`, `ttlSecondsAfterFinished: 86400`; mounts separate DB-owner Secret when ADR 0037 `logins: separate` is active).
  - `HorizontalPodAutoscaler` (`autoscaling/v2`, `minReplicas`, `maxReplicas`, CPU/memory metrics, `behavior.scaleDown.stabilizationWindowSeconds`).
  - **Zero plaintext secrets** in any rendered YAML file.

### D6. Hash-Bound Plan & Apply (`planK8s`, `k8sPlanHash`, `applyK8s`)
- **`K8sPlan`:** Canonical zod-validated plan object containing `schemaVersion: 1`, `action`, `app`, `environment`, `clusterServer`, `clusterCaSha256`, `namespace`, optional `releaseJob`, sorted `manifests[]`, `secrets[]` (name, type, sorted keys, **keyed HMAC-SHA-256 value fingerprints** matching `valueFingerprints(key, values)` in `packages/connectors/portainer/src/values.ts` — NEVER plain unkeyed SHA-256 or plaintext), and sorted `prune[]`. Committed `opscrew/k8s/*.yaml` omits `opscrew.dev/secret-hash`; the keyed fingerprint annotation is injected in memory at apply/rotate time so secret rotation triggers `RollingUpdate` without writing secret-derived hashes to Git.
- **`planK8s`:**
  1. Runs `checkNamespaceRbac` + `detectGitOps` + (if HPA) `probeMetricsServer` (`GET /apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods`).
  2. Runs SSA `?dryRun=All&fieldManager=opscrew` (`force=false`) for every desired manifest, computing human-readable diffs and recording any field-manager conflicts. For steady-state `planK8s` / `drift` (when not explicitly rolling out or rolling back an image digest), OpsCrew strips `containers[].image` from the SSA patch when the live workload's `metadata.managedFields` shows `opscrew-ci` owns that field (so `fieldManager=opscrew` never conflicts with CI-deployed image digests); for explicit image rollouts and `rollback`, `applyK8s` includes the target digest and uses `force=true` to take ownership of `containers[].image` back from `opscrew-ci` under the hash-bound `k8s-apply` approval.
  3. Lists OpsCrew-labeled resources in `namespace` to compute deterministic `prune[]`.
  4. Returns `{ plan, hash: k8sPlanHash(plan), diffs, conflicts, warnings, hasDestroy }`.
- **`applyK8s`:**
  1. Verifies `k8sPlanHash(plan) === approvedHash`, verifies `clusterServer`, `clusterCaSha256`, and `namespace` match the live client, re-runs `detectGitOps`, and verifies `allowDestroy` + typed confirmation when `prune[]` is non-empty or `action === "destroy"`.
  2. Upserts managed `Secret`s in memory over TLS (never logged).
  3. If `releaseJob` is present: creates the `Job`, watches until `Complete=True` or `Failed=True`. On `Failed=True`, fetches redacted pod logs and throws **without** applying `Deployment`s/`CronJob`s.
  4. Applies desired manifests via SSA `?fieldManager=opscrew` (`force=true` only for approved conflict resolution), waits for `Deployment` rollouts (`Available=True` + `observedGeneration === generation`), then deletes `prune[]`.
  5. Records the apply outcome in the audit log (redacted, zero secrets).

### D7. Day-to-Day Agent Commands (Command Folders, CLI & MCP Wiring)
- **`provision` (`packages/agents/src/provision/kubernetes.ts`):** Orchestrates external infra (`iac-apply` if Cloudflare DNS/Tunnel or managed cloud DB is present), renders `opscrew/k8s/` + `bootstrap-rbac.yaml`, runs `planK8s`, requests `k8s-apply` approval (registered in `approvals-shown.test.ts`), and calls `applyK8s`.
- **`status` (`packages/agents/src/status/kubernetes.ts` -> `packages/agents/src/status/run.ts`):** Reads Deployments, Pods (waiting/terminated reasons), HPA, CronJobs, and Warning Events in the namespace.
- **`logs` (`packages/agents/src/logs/kubernetes.ts` -> `packages/agents/src/logs/{index,targets,read}.ts`):** Selects pods by `opscrew.dev/app` + component, streams/reads `/pods/{name}/log` (`previous`, `follow`, `tailLines`, `sinceSeconds`), redacts every line.
- **`drift` (`packages/agents/src/drift/kubernetes.ts` -> `packages/agents/src/drift/run.ts`):** Runs SSA `dryRun=All` (`force=false`) using the same `opscrew-ci` image-ownership handoff as `planK8s`, ignoring server metadata, `.status`, `spec.replicas` on HPA-managed Deployments, and plaintext `Secret.data`; reports diffs, field-manager conflicts, orphaned OpsCrew resources, and GitOps markers.
- **`rollback` (`packages/agents/src/rollback/kubernetes.ts` -> `packages/agents/src/rollback/run.ts`):** Builds a `K8sPlan` (`action: "rollback"`) pinned to the chosen previous image digest, runs `k8s-apply` approval + apply with `force=true` so `fieldManager=opscrew` reclaims `containers[].image` from `opscrew-ci`, and warns that external DB migrations are not undone.
- **`rotate` (`packages/agents/src/rotate/kubernetes.ts` -> `packages/agents/src/rotate/plan.ts`):** Updates managed `Secret`s + bumps the keyed `opscrew.dev/secret-hash` annotation on web/worker `Deployment`s under `k8s-apply` to trigger zero-downtime `RollingUpdate`.
- **`destroy` (`packages/agents/src/destroy/kubernetes.ts` -> `packages/agents/src/destroy/run.ts`):** Builds a `K8sPlan` (`action: "destroy"`) listing only OpsCrew-labeled resources in `namespace`, requires `allowDestroy` + typed confirmation, deletes them, and **never** deletes the `Namespace`.
- **`design` & `interview`:** Recognizes existing Kubernetes clusters, asks for namespace / cluster kind / ingress class / TLS / optional HPA bounds, discloses etcd encryption responsibility and credential scope, and renders `opscrew/k8s/bootstrap-rbac.yaml`.
- **MCP server (`packages/mcp-server`):** Wire read-only `opscrew_status` and `opscrew_logs` for Kubernetes plans, and ensure `opscrew_plan` / `opscrew_apply` either wire `k8s-apply` hash-bound plans cleanly or refuse Kubernetes plans with a clear plain-English message pointing to the CLI (`opscrew provision`).

### D8. CI/CD Workflows (`packages/iac-templates/src/workflow/kubernetes.ts`)
- Renders deploy & rollback workflows for GitHub Actions and GitLab CI when `plan.target.mode === "kubernetes"`:
  - Authenticates via OIDC for EKS (`aws-actions/configure-aws-credentials` + `aws eks get-token`), GKE (`google-github-actions/auth` + `gke-gcloud-auth-plugin`), and AKS (`azure/login` + `kubelogin`), or via a namespace-scoped SA token (`OPSCREW_K8S_TOKEN` + `OPSCREW_K8S_SERVER` + `OPSCREW_K8S_CA_DATA`) for DOKS/k3s.
  - Builds & pushes the pinned digest image, then invokes OpsCrew's own adapter (zero `kubectl` dependency) to re-verify namespace RBAC + GitOps absence, run the release `Job` to completion, and update **only** the workload container image digest via SSA with **`fieldManager=opscrew-ci&force=true`** owning solely `spec.template.spec.containers[].image` (and `spec.jobTemplate.spec.template.spec.containers[].image` on `CronJob`s). Passing `force=true` on that minimal `containers[].image`-only patch lets `opscrew-ci` cleanly take ownership of the image field from `opscrew` after initial `provision` or `rollback` (and prevents SSA 409 conflicts on the first CI deploy after a manual `k8s-apply`), while all other fields owned by `fieldManager=opscrew` (probes, `resources`, `securityContext`, `envFrom`, and the live `opscrew.dev/secret-hash` annotation) remain untouched, and CI never prunes or adds/removes resources without a new human `k8s-apply` approval. Conversely, steady-state `k8s-apply` (`fieldManager=opscrew`) and `drift` omit `containers[].image` whenever `opscrew-ci` owns it in `managedFields`, and explicit `k8s-apply` rollouts / `rollback` use `force=true` to reclaim it.
  - Never references or stores a cluster-admin kubeconfig.

### D9. Documentation & E2E Coverage
- New user guide `docs/guide/kubernetes.md` covering minimum Kubernetes version (`>= 1.27`), EKS/GKE/AKS/DOKS/k3s setup, one-time `bootstrap-rbac.yaml` and post-`destroy` cleanup commands for the bootstrap `Namespace`/`ServiceAccount`/`Role`/`RoleBinding`, Argo CD / Flux conflict rule (including the empty-namespace caveat), HPA + `metrics-server`, Ingress/TLS (noting Ingress NGINX retirement), etcd encryption disclosure, and `status`/`logs`/`drift`/`rollback`/`rotate`/`destroy`.
- The hosted dashboard shows apps in a cluster from 0.2.18 on, and rolls back and resumes their deploys through the app's own workflow (spec.md, "Explicitly Out of Scope", changed 2026-12-30).
- Update `docs/e2e-coverage.md` with offline + live k3s/cluster verification status.

---

## Shared Files Requiring Lead Sign-Off

1. `packages/contracts/src/connector.ts` — add `"kubernetes"` to `ProviderId` (not `VpsProviderId`).
2. `packages/contracts/src/safety.ts` — add `"k8s-apply"` to `APPROVAL_KINDS`, plus approval wiring in `packages/core/src/approvals.ts`, `packages/cli/src/approval.ts`, `packages/cli/src/report.ts`, `packages/mcp-server/src/tools/deploy.ts`, and `packages/agents/src/destroy/__fixtures__/confirm.ts`.
3. `packages/plan-schema/src/enums.ts` (`DeployProviderSchema`), `packages/plan-schema/src/plan.ts` (`DeployTargetSchema`), `packages/plan-schema/src/index.ts`, `packages/plan-schema/src/game-server.test.ts` — add `"kubernetes"` provider/mode and `KubernetesTargetSchema` (plus `gen:schemas` output).
4. `packages/agents/src/provision/approvals-shown.test.ts` — register `k8s-apply` approval coverage.
5. `pnpm-lock.yaml` / `tsconfig.json` / workspace references — only to register the new workspace package `@opscrew/connector-kubernetes` (zero new external npm dependencies).
