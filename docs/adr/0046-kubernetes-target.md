# ADR 0046: An existing Kubernetes cluster as a deploy target

- Status: accepted
- Date: 2026-12-29
- Feature: 111 (release 0.2.18)
- Decision makers: founder, lead

## Context

Teams that already run a Kubernetes cluster (Amazon EKS, Google GKE, Azure AKS, DigitalOcean DOKS,
or k3s) want OpsCrew to deploy and operate their application inside a dedicated namespace with the
same safety model OpsCrew enforces everywhere else (Constitution 1.18.0, Principles I, II,
IV, and X). Unlike a cloud VPS or an own Linux server (ADR 0011), OpsCrew must never create,
upgrade, size, or price cluster nodes, must never request cluster-wide permissions (`ClusterRole`,
`ClusterRoleBinding`, `cluster-admin`, `system:masters`), and must never install cluster-wide
operators, CRDs, Argo CD, or Flux. Unlike a Portainer stack (ADR 0012), Kubernetes reconciles
declarative API objects where another controller (Argo CD, Flux, or Kubernetes's own
`HorizontalPodAutoscaler`) may already own resources or fields in the same namespace.

## Decision

- **A deploy target `kubernetes`:** `"kubernetes"` joins `ProviderId` (and NOT `VpsProviderId`,
  mirroring `"portainer"` in ADR 0012 because OpsCrew never creates, sizes, or prices cluster
  nodes) and `DeployProviderSchema` / `DeployTargetSchema` (`provider: "kubernetes"`,
  `mode: "kubernetes"`). Databases remain outside the cluster (managed cloud database or an OpsCrew
  server); in-cluster `StatefulSet`/PVC databases and VPS/host-only plan fields are refused at
  schema validation time. Minimum supported cluster version is Kubernetes 1.27.
- **Hash-approved `K8sPlan` and `k8s-apply` approval (Constitution I):** Every cluster mutation
  goes through a typed, zero-third-party-dependency adapter (`@opscrew/connector-kubernetes`)
  behind an approval of the new kind `k8s-apply`, bound to the SHA-256 hash (`k8sPlanHash`) of a
  canonical `K8sPlan` and never granted by `--yes`.
  - `K8sPlan` pins `clusterServer`, `clusterCaSha256` (TLS CA certificate fingerprint;
    `insecure-skip-tls-verify: true` is refused), `namespace`, optional release `Job`,
    deterministically ordered manifests, secret metadata (name, type, sorted key names, and keyed
    HMAC-SHA-256 value fingerprints — never plaintext values or unkeyed hashes), and an explicit
    `prune[]` list.
  - Non-empty `prune[]` or `action: "destroy"` requires `allowDestroy: true` plus typed
    confirmation. `destroy` deletes only resources carrying OpsCrew's ownership labels
    (`app.kubernetes.io/managed-by=opscrew,opscrew.dev/app=<app>,opscrew.dev/env=<env>`) and never
    deletes the `Namespace` itself or user-owned objects.
  - Committed manifests under `opscrew/k8s/` contain zero plaintext secrets and omit
    `opscrew.dev/secret-hash`; the keyed secret fingerprint annotation is injected in memory at
    apply/rotate time so secret rotation triggers a `RollingUpdate` without writing secret-derived
    hashes to Git.
- **Single-namespace RBAC boundary and pre-flight verification:**
  - OpsCrew renders a deterministic `opscrew/k8s/bootstrap-rbac.yaml` defining a `ServiceAccount`
    (`opscrew-deployer`), a namespace-scoped `Role` with the exact minimum API groups, resources,
    and verbs (never `roles`, `rolebindings`, `serviceaccounts`, or `serviceaccounts/token`), and a
    `RoleBinding` (plus an optional `Namespace` header when creating a new namespace). The operator
    applies `bootstrap-rbac.yaml` once with their own admin context.
  - Afterwards, OpsCrew consumes only the namespace-scoped `opscrew-deployer` identity: OIDC /
    `ExecCredential` on EKS, GKE, and AKS, or a time-bounded ServiceAccount token on DOKS and k3s
    supplied via environment or OpsCrew's encrypted secrets store (never in
    `.opscrew/kubernetes.<env>.json`).
  - Before every plan and apply, `@opscrew/connector-kubernetes` runs `SelfSubjectAccessReview` for
    every required namespace verb and probes cluster-wide over-privilege (`namespace: ""` for
    `*/*`, `create namespaces`, and `get secrets`). Missing verbs fail fast naming the exact rule;
    cluster-wide over-privileged credentials (`cluster-admin`, `system:masters`, default `k3s.yaml`)
    are refused in every mode (local and CI).
- **GitOps conflict refusal:** Before planning or applying, OpsCrew inspects resources and events
  inside the target namespace for official **Argo CD** markers (`argocd.argoproj.io/tracking-id`,
  `managed-by: argocd.argoproj.io`, `argocd.argoproj.io/*`, `managedFields` manager
  `argocd-controller` or `argocd-application-controller`) and **Flux CD** markers
  (`kustomize.toolkit.fluxcd.io/*`, `helm.toolkit.fluxcd.io/*`, `managedFields` manager
  `kustomize-controller`, `helm-controller`, or `flux-client-side-apply`, and Flux events). On any
  match, OpsCrew refuses before touching the cluster, naming the controller, resource(s), and
  marker(s). `app.kubernetes.io/instance` alone is never treated as proof of Argo CD.
- **Server-Side Apply (SSA) dry-run/apply lifecycle and `opscrew` ↔ `opscrew-ci` field-ownership
  handoff:**
  - `planK8s` runs SSA (`?dryRun=All&fieldManager=opscrew`, `force=false`) to compute exact
    server-validated diffs and detect unexpected field-manager conflicts before approval.
  - `applyK8s` re-verifies `k8sPlanHash`, `clusterServer`, `clusterCaSha256`, `namespace`, RBAC,
    and GitOps absence, upserts managed `Secret`s in memory over TLS, runs any release `Job`
    (`backoffLimit: 0`, `restartPolicy: Never`, mounting the separate DB-owner `Secret` when ADR
    0037 `logins: separate` is active) to `Complete=True` before patching any `Deployment` or
    `CronJob` (stopping with redacted Job pod logs on `Failed=True`), applies the approved
    manifests via SSA, waits for rollout readiness, and deletes `prune[]`.
  - CI deploy workflows (GitHub Actions and GitLab CI) never hold a cluster-admin kubeconfig and
    never prune or add resources. After running the release `Job`, CI patches **only**
    `containers[].image` using SSA with `fieldManager=opscrew-ci&force=true`, leaving all
    `fieldManager=opscrew`-owned fields (probes, `resources`, `securityContext`, `envFrom`,
    `opscrew.dev/secret-hash`) intact. The first deploy also sets `suspend: false` on the CronJobs
    OpsCrew created suspended because the app had no image; never on one the user suspended.
  - Routine `planK8s` and `drift` omit `containers[].image` from the `fieldManager=opscrew` patch
    whenever live `metadata.managedFields` shows `opscrew-ci` owns it, preventing 409 conflicts and
    false drift after CI deploys. Explicit `k8s-apply` image rollouts and `rollback` include the
    target digest and pass `force=true` under hash-bound approval to reclaim `containers[].image`
    from `opscrew-ci`.
- **Native HPA and Ingress:** Native `autoscaling/v2` `HorizontalPodAutoscaler` is used within
  approved `minReplicas`/`maxReplicas` bounds (OpsCrew's VPS autoscaler from ADR 0042 is refused),
  requiring container `resources.requests`, omitting `Deployment.spec.replicas`, and probing
  `metrics.k8s.io/v1beta1` during pre-flight. `ingressClassName: nginx` is never hardcoded; users
  supply their own `ingressClassName` (or rely on cluster default) or opt into an in-namespace
  `cloudflared` tunnel.

## Consequences

- Provision for `kubernetes` has up to two approvals (`iac-apply` for external Cloudflare DNS,
  tunnel, or managed cloud database, and `k8s-apply` for the namespace); scripts pass both hashes.
- Cluster creation, upgrades, node-pool sizing, CRDs, operators, and in-cluster databases remain
  out of scope.
- An Argo CD or Flux application targeting an empty namespace with no synced resources or events
  yet cannot be detected until it creates one; `docs/guide/kubernetes.md` states this plainly.
- Encryption of Kubernetes `Secret`s at rest in etcd is the cluster operator's responsibility;
  `design` and the guide disclose this plainly.
- The hosted dashboard never reaches the cluster: it shows the project and its deploys, and rolls back or resumes them through the app's own workflow.
- No image is promoted into a cluster or out of one: its deploy workflow builds the environment's own branch.
