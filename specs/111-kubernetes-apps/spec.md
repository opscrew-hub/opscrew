# Specification: 111 Apps in a Kubernetes Cluster the User Already Runs (First Step)

- **Feature:** `111` — Apps in a Kubernetes cluster the user already runs (first step)
- **Target release:** `0.2.18` (founder decision `a14695b83`, Constitution `1.18.0`, `#505`)
- **Research:** [research.md](research.md)
- **Constitution:** `.specify/memory/constitution.md` (`1.18.0`, Principles I, II, IV, V, VI, VII, VIII, IX, X)

## 1. Problem & Goal

Teams that already run a Kubernetes cluster (**Amazon EKS, Google GKE, Azure AKS, DigitalOcean DOKS, or k3s**) want OpsCrew to deploy and operate their application inside **one namespace of the app's own** with the same safety model OpsCrew enforces everywhere else: deterministic manifest rendering, security checks, a SHA-256 hash-approved plan before any mutation, zero leaked secrets, and plain-English day-to-day operations (`status`, `logs`, `drift`, `rollback`, `rotate`, `destroy`).

### In Scope (First Step, `0.2.18`)
- Deploying the **web service** (`Deployment` + `Service` + `Ingress` or in-namespace `cloudflared` tunnel), **background workers** (`Deployment`s), **scheduled jobs** (`CronJob`s), and **release command** (`Job` gated before rollout) into a single namespace of an existing cluster (**EKS, GKE, AKS, DOKS, k3s**).
- **External databases only:** the database stays outside the cluster (managed cloud database via `packages/agents/src/clouds/` or on an OpsCrew server). ADR 0037 split PostgreSQL logins (`owner` for release `Job`, `app` for runtime Pods) are supported via separate Secrets.
- **Namespace-only RBAC:** least-privilege `ServiceAccount` + `Role` + `RoleBinding` confined to the app's namespace, verified before every plan/apply with `SelfSubjectAccessReview` (including an over-privilege probe).
- **Hash-approved manifest apply (`k8s-apply`):** Server-Side Apply (`dryRun=All` for exact diff during plan; `k8sPlanHash` bound to cluster URL, CA fingerprint, namespace, manifests, secret key metadata, and explicit prune list).
- **GitOps conflict refusal:** detect **Argo CD** or **Flux CD** markers inside the target namespace and stop before touching the cluster.
- **Native autoscaling within approved bounds:** Kubernetes `HorizontalPodAutoscaler` (`autoscaling/v2`) with `minReplicas` / `maxReplicas`, cooldowns, mandatory container `resources.requests`, `metrics.k8s.io/v1beta1` pre-flight check, and omitting `Deployment.spec.replicas` when HPA is active.
- **Day-to-day operations:** `design`, `provision`, `status`, `logs` (including `--previous` and `--follow`), `drift`, `rollback`, `rotate`, and `destroy` (never deletes the `Namespace` itself).
- **CI/CD workflows:** GitHub Actions and GitLab CI workflows authenticating via OIDC (EKS/GKE/AKS) or a namespace-scoped ServiceAccount token (DOKS/k3s), never an admin kubeconfig.

### Explicitly Out of Scope (Non-Goals for First Step)
- Creating, upgrading, sizing, or managing Kubernetes clusters or node pools (forbidden by Constitution X).
- Requesting cluster-wide permissions (`ClusterRole`, `ClusterRoleBinding`, `cluster-admin`, `system:masters`) or installing cluster-wide operators, CRDs, `cert-manager`, `metrics-server`, Argo CD, or Flux (forbidden by Constitution X).
- Running databases inside Kubernetes (`StatefulSet` / PVC databases).
- Running OpsCrew's `058` VPS autoscaler (ADR 0042) inside Kubernetes.
- Handing manifests to an existing Argo CD / Flux installation via Git auto-sync (deferred to a later feature).

---

## 2. User Stories

1. **Bootstrap & safe first deploy:** As an app owner with an existing EKS, GKE, AKS, DOKS, or k3s cluster, I run `opscrew design` and `opscrew provision`, apply the generated `bootstrap-rbac.yaml` once with my admin context, review the exact dry-run diff and `k8s-apply` SHA-256 hash, and approve it so OpsCrew runs my release `Job` and rolls out my web, worker, and `CronJob` workloads in one namespace.
2. **Namespace isolation & GitOps protection:** As a cluster operator, I want OpsCrew to refuse over-privileged credentials (or warn loudly on local admin contexts and refuse in CI), refuse missing namespace RBAC with the exact missing rule, and refuse to touch any namespace already managed by Argo CD or Flux.
3. **Bounded HPA autoscaling:** As an app owner, I configure `min` and `max` replicas and a scale-down cooldown; OpsCrew verifies `metrics-server` availability, enforces container `resources.requests`, omits `Deployment.spec.replicas` so deploys never fight HPA, and renders an `autoscaling/v2` `HorizontalPodAutoscaler`.
4. **Day-to-day operations & safe teardown:** I run `opscrew status`, `opscrew logs` (including `--previous` for crashed pods), `opscrew drift`, `opscrew rollback` (re-applying a pinned digest through `k8s-apply`), `opscrew rotate` (updating Secrets and rolling Pods via a non-secret `opscrew.dev/secret-hash` annotation), and `opscrew destroy` (deleting only OpsCrew-labeled resources in the namespace, never user resources or the `Namespace` itself).

---

## 3. Functional Requirements

- **FR-11101 (Plan schema & target):** `DeployPlanSchema` accepts `target.provider: "kubernetes"` with `target.mode: "kubernetes"`, `target.namespace` (DNS-1123 label), optional `target.ingressClassName`, `target.ingressAnnotations`, `target.tlsSecretName`, `target.networkPolicy` (default `true` with CNI warning), and `target.clusterKind` (`"eks" | "gke" | "aks" | "doks" | "k3s" | "other"`). Refuses in-cluster self-hosted databases (`services[]` without external/cloud/server placement), VPS-only options (ssh, firewall, crypt, server autoscaler), and `nginx` hardcoding.
- **FR-11102 (Namespace-scoped RBAC bootstrap & pre-flight):** OpsCrew renders a deterministic `opscrew/k8s/bootstrap-rbac.yaml` containing `ServiceAccount` (`opscrew-deployer`), namespace-scoped `Role` (exact minimal API groups/resources/verbs from `research.md` R1.2; NEVER `roles`, `rolebindings`, `serviceaccounts`, or `serviceaccounts/token`), and `RoleBinding` (plus optional `Namespace` header when creating a new namespace). Before every plan/apply, `@opscrew/connector-kubernetes` runs `SelfSubjectAccessReview` for every required namespace verb and probes cluster-wide over-privilege (`namespace: ""` for `*/*`, `create namespaces`, `get secrets`). Missing verbs fail fast naming the exact rule; cluster-wide admin access surfaces a clear security warning locally and is refused in CI.
- **FR-11103 (GitOps detection & refusal):** Before planning or applying, inspect the target namespace's resources and events for official **Argo CD** (`argocd.argoproj.io/tracking-id`, `managed-by: argocd.argoproj.io`, `argocd.argoproj.io/*`, `managedFields` manager `argocd-controller` / `argocd-application-controller`) and **Flux CD** (`kustomize.toolkit.fluxcd.io/*`, `helm.toolkit.fluxcd.io/*`, `managedFields` manager `kustomize-controller` / `helm-controller`, or Flux events). On any match, refuse immediately before touching the cluster, naming the controller, affected resource(s), and exact marker(s). Never treat `app.kubernetes.io/instance` alone as proof of Argo CD.
- **FR-11104 (Hash-approved `K8sPlan` & Server-Side Apply):** Every cluster mutation builds a canonical `K8sPlan` pinning `clusterServer`, `clusterCaSha256`, `namespace`, optional release `Job`, deterministically ordered manifests, secret metadata (names, type, sorted key names, non-secret value digests — NEVER plaintext values), and explicit `prune[]`. Plan computes `k8sPlanHash` (SHA-256) and runs SSA `?dryRun=All&fieldManager=opscrew` (`force=false`) to produce the exact diff and surface any field-manager conflicts. Apply requires `k8s-apply` approval matching `k8sPlanHash` (plus `allowDestroy` + typed confirmation when `prune[]` is non-empty or `action === "destroy"`), verifies cluster URL + CA fingerprint + namespace + GitOps absence again, and applies the exact approved manifests.
- **FR-11105 (Workloads & release `Job` gating):** Renders:
  - Web `Deployment` (`apps/v1`, pinned image digest, readiness/liveness probes, `revisionHistoryLimit: 5`, `PodDisruptionBudget` when replicas/max > 1) and `Service` (`v1`).
  - Worker `Deployment`s (`apps/v1`, `strategy.type: Recreate` and `replicas: 1` when `single: true`, `terminationGracePeriodSeconds` from `stopGraceSeconds`).
  - Scheduled `CronJob`s (`batch/v1`, `timeZone: "Etc/UTC"`, `concurrencyPolicy: Forbid`, bounded history & `activeDeadlineSeconds`).
  - Release command `Job` (`batch/v1`, `backoffLimit: 0`, `restartPolicy: Never`, `activeDeadlineSeconds` from `releaseTimeoutMinutes`, `ttlSecondsAfterFinished: 86400`, mounted with the separate DB-owner `Secret` when ADR 0037 `logins: separate` is used). Apply runs the release `Job` to `Complete=True` BEFORE patching any `Deployment` or `CronJob`; on `Failed=True`, prints redacted Job pod logs and stops without changing running workloads.
- **FR-11106 (Ingress, TLS & NetworkPolicy):** Never hardcodes `ingressClassName: nginx`. Supports: (a) `Ingress` (`networking.k8s.io/v1`) with user-supplied `ingressClassName` (or omitted for cluster default), optional annotations, and TLS via Cloudflare Origin CA `kubernetes.io/tls` Secret or user-managed `tlsSecretName`, OR (b) optional in-namespace `cloudflared` tunnel `Deployment` for private/NAT clusters. Optionally renders `NetworkPolicy` with a plain-English note that enforcement depends on the cluster's CNI plugin.
- **FR-11107 (Native HPA within approved bounds):** When autoscaling is enabled on a Kubernetes plan, renders `HorizontalPodAutoscaler` (`autoscaling/v2`) with approved `minReplicas`, `maxReplicas`, target CPU/memory utilization, and `behavior.scaleDown.stabilizationWindowSeconds`. Enforces explicit `resources.requests` on every container of the targeted `Deployment`, **omits `spec.replicas`** from that `Deployment` manifest, and probes `metrics.k8s.io/v1beta1` during pre-flight (failing/warning cleanly when `metrics-server` is absent).
- **FR-11108 (Secrets hygiene — Constitution IV):** Rendered files committed in `opscrew/` and `K8sPlan` NEVER contain plaintext secret values (`Secret.data` / `Secret.stringData`). Secret values flow only in memory over TLS to the Kubernetes API, are masked by `@opscrew/core`'s redactor in all output/logs/audit entries, and `design` states plainly that etcd encryption at rest is the cluster operator's responsibility.
- **FR-11109 (Day-to-day operations):**
  - `opscrew logs`: streams/fetches `/api/v1/namespaces/{ns}/pods/{pod}/log` with `--previous`, `--follow`, `--tail`, `--since`, and component selector (`web`, `worker`, `release`, `cron`), redacted.
  - `opscrew status`: reports `Deployment` readiness/conditions, `Pod` phase & waiting/terminated reasons (`CrashLoopBackOff`, `ImagePullBackOff`, `OOMKilled`), `HPA` current/desired replicas, `CronJob` last schedule/success, and recent `Warning` events.
  - `opscrew drift`: runs SSA `?dryRun=All&fieldManager=opscrew` (`force=false`), ignoring server-managed metadata, `.status`, `spec.replicas` on HPA-managed Deployments, and plaintext `Secret.data`; reports field diffs, field-manager conflicts, orphaned OpsCrew-labeled objects, and newly added GitOps markers.
  - `opscrew rollback`: re-applies the selected previous pinned image digest through `k8s-apply` (never `kubectl rollout undo`) and warns that external DB migrations are not undone.
  - `opscrew rotate`: updates managed `Secret`s in memory and bumps the non-secret `opscrew.dev/secret-hash` annotation on web/worker `Deployment` pod templates to trigger a zero-downtime `RollingUpdate` under `k8s-apply`.
  - `opscrew destroy`: lists and deletes ONLY resources in the namespace carrying `app.kubernetes.io/managed-by=opscrew,opscrew.dev/app=<app>,opscrew.dev/env=<env>` under `allowDestroy` + typed confirmation; **never deletes the `Namespace`** or user-owned resources.
- **FR-11110 (CI/CD workflows):** Renders deploy and rollback workflows for GitHub Actions and GitLab CI that authenticate via OIDC (EKS/GKE/AKS) or a namespace-scoped SA token (DOKS/k3s), run the release `Job` before rolling out workloads, and never store or accept a cluster-admin kubeconfig.
- **FR-11111 (Ownership & docs — Constitution II & IX):** Plain YAML manifests under `opscrew/k8s/`, runbook, and `docs/guide/kubernetes.md` so deleting OpsCrew leaves a standard, working Kubernetes deployment.
- **FR-11112 (Existing target regression guard):** Non-Kubernetes plans (VPS, own server, Portainer, Swarm, hosting, serverless) produce zero behavior or snapshot regressions.

---

## 4. Success Criteria

- **SC-11101:** Unit & integration tests prove `k8s-apply` refuses any plan with a mismatched SHA-256 hash, mismatched `clusterServer` / `clusterCaSha256` / `namespace`, or unapproved `prune[]` / `destroy`.
- **SC-11102:** Unit tests prove Argo CD (annotation, `managed-by`, `managedFields`) and Flux CD (Kustomize & Helm labels, `managedFields`, events) detection refuses before any API write, while a plain `app.kubernetes.io/instance` label alone does not false-positive as Argo CD.
- **SC-11103:** Unit tests prove `SelfSubjectAccessReview` blocks missing namespace verbs with exact missing rules and flags cluster-wide admin credentials.
- **SC-11104:** Unit tests prove release `Job` failure halts apply before patching any `Deployment`/`CronJob`, and HPA-enabled `Deployment`s omit `spec.replicas` and require `resources.requests`.
- **SC-11105:** Automated secret-leak tests verify zero plaintext secrets appear in `opscrew/k8s/*`, `K8sPlan`, `k8sPlanHash` inputs, logs, audit entries, or `drift` output.
- **SC-11106:** Real CLI entry-point tests cover `design`, `provision --plan-only`, `status`, `logs`, `drift`, `rollback`, `rotate`, and `destroy` for a Kubernetes target using injected fake cluster transports.
