# Research: 111 Apps in a Kubernetes Cluster the User Already Runs (First Step)

- **Feature:** `111` — Apps in a Kubernetes cluster the user already runs (**first step in the roadmap ONLY**)
- **Date read / compiled:** `2026-12-27`
- **Repository baseline:** `main` at `dcd800607`, Constitution `1.17.1` (`.specify/memory/constitution.md`)
- **Scope boundary (first step ONLY):** Web service, workers, scheduled jobs (`CronJob`), and release command (`Job` before rollout) deployed into an existing cluster (**EKS, GKE, AKS, DOKS, k3s**), confined to a single namespace of the app's own, with the database staying **outside** the cluster (managed cloud database or on a server). OpsCrew **never** creates clusters, **never** installs or requires Argo CD or Flux, **never** installs cluster-wide operators/CRDs, and **never** uses OpsCrew's `058` server autoscaler (ADR 0042) inside Kubernetes.
- **Source discipline:** Official documentation, official upstream controller source repositories, and OpsCrew's own codebase/constitution/ADRs ONLY. Every external fact cites its exact official URL and date read (`2026-12-27`). Anything not confirmed from an official source is explicitly marked **`UNVERIFIED`** and collected in the consolidated table at the end.

---

## R0 — Codebase & Constitution Baseline

### R0.1 Constitutional Constraints (Constitution `1.17.1`, `.specify/memory/constitution.md`)

| Principle | Constraint on Feature `111` |
|---|---|
| **I. Safety Gate on Every Mutation** (NON-NEGOTIABLE) | Every mutation MUST follow `plan -> policy checks -> explicit human approval -> apply`, bound to the plan's **SHA-256 hash**. Destructive operations require `allowDestroy` + typed confirmation of the affected resource name. Non-interactive mode requires `--approve <hash>` (blanket `--yes` forbidden). Every mutation and approval decision is recorded in the audit log. Principle I's second bullet currently enumerates the hash-bound adapters (`host adapter`, `Portainer adapter`, `Cloudflare shared-resources adapter`, `GitHub Pages adapter`, `hosting adapter`) and will need to name OpsCrew's Kubernetes adapter (just as ADR 0011 did in `1.3.0` and ADR 0012 did in `1.4.0`). |
| **II. The User Owns Everything** | Rendered manifests, workflows, plans, and runbooks live as plain readable files in `opscrew/`; machine-local cluster references (context/endpoint metadata, never secrets) live in `.opscrew/` (gitignored). Deleting OpsCrew leaves a working, standard Kubernetes deployment. |
| **IV. Secrets Never Leak** (NON-NEGOTIABLE) | Plaintext secrets MUST NEVER appear in prompts, logs, audit entries, reports, rendered manifests in `opscrew/`, approval files, or IaC state. OpsCrew ships a least-privilege RBAC template and asks for the narrowest scope that works. |
| **V. Deterministic First** | Manifest rendering, RBAC bootstrap generation, plan hashing, server-side dry-run diffing, GitOps detection, and SecOps policy evaluation are 100% deterministic, unit-testable code with injected I/O. |
| **VI. Contracts-First & VIII. Typed Adapters** | All cluster mutations go through a dedicated typed adapter (e.g. `@opscrew/connector-kubernetes`) behind `@opscrew/contracts` interfaces, never ad-hoc shell commands. |
| **X. Simplicity and Lean Dependencies** | **Currently blocks feature `111`**: explicitly excludes Kubernetes from v1 (`"YAGNI: no Kubernetes, multi-region or service mesh in v1"`). Requires a founder-approved constitution amendment before implementation (see **R6**). |

### R0.2 How Kubernetes Fits OpsCrew's Existing Target & Plan Seams

Codebase inspection at `dcd800607`:

1. **Provider seam (`packages/contracts/src/connector.ts`):**
   - `ProviderId` is `CloudProviderId | "cloudflare" | "github" | "own" | "portainer"`.
   - `VpsProviderId` is `CloudProviderId | "own"`. Notably, `"portainer"` is a `ProviderId` but **not** a `VpsProviderId`, because OpsCrew never creates, sizes, or prices servers for Portainer (ADR 0012).
   - An existing Kubernetes cluster (`"kubernetes"`) matches the `"portainer"` pattern cleanly: it is a non-VPS deploy target where OpsCrew never creates, sizes, or prices cluster nodes.
2. **Approval kind seam (`packages/contracts/src/safety.ts`):**
   - `APPROVAL_KINDS` includes `iac-apply`, `host-apply` (ADR 0011), `stack-apply` (ADR 0012), `hosting-apply` (ADR 0030), `cloudflare-apply` (ADR 0014), `pages-apply`, and `promote`.
   - Feature `111` fits the exact same pattern with a new approval kind **`k8s-apply`**, bound to the SHA-256 hash (`k8sPlanHash`) of a typed **`K8sPlan`** manifest bundle, never granted by `--yes`.
   - When external infrastructure is also managed by OpsCrew (e.g. Cloudflare DNS/Tunnel or an external managed database on AWS/Azure/GCP via `packages/agents/src/clouds/` or a VPS server), provision uses the established two-approval flow (`iac-apply` for external infra + `k8s-apply` for the Kubernetes namespace), matching ADR 0011 and ADR 0012.
3. **Hash-approved plan precedents:**
   - **ADR 0011 (`@opscrew/connector-ssh-host` / `HostPlan`):** Read-only inspection, fixed-step plan bound to SHA-256, apply refuses any mismatched hash, destroy removes only OpsCrew's resources and never touches the host itself.
   - **ADR 0012 (`@opscrew/connector-portainer` / `StackPlan`):** Certificate-pinned HTTPS client (`SHA256:...` fingerprint), canonicalized JSON hashing (`canonicalJson` + `sha256Hex`), secret value fingerprints (`valueFingerprints` in `packages/connectors/portainer/src/values.ts`) so secret values stay out of the plan while changes are still tracked.
   - **ADR 0045 (`SwarmHostPlan`):** Binds `clusterId` into the plan hash (refusing apply if pointed at a different cluster), binds staged release commands before rolling out the full app, passes secret values out-of-band (never in files), and explicitly never creates/joins Swarm clusters.
4. **Existing workload & database contracts to reuse:**
   - `packages/plan-schema/src/components.ts`: `WorkerSchema` (`name`, `command`, `count`, `single`, `stopGraceSeconds`, `memoryMb`), `CronJobSchema` (`name`, `schedule`, `command` | `route`, UTC), and `app.releaseCommand` / `releaseTimeoutMinutes`.
   - **External databases (`packages/agents/src/clouds/`, ADR 0037):** Managed databases on AWS/Azure/GCP or self-hosted databases on an OpsCrew VPS stay outside the cluster in step 1. ADR 0037's split PostgreSQL logins (`owner` login for release migrations vs `app` login for web/workers/cron) maps cleanly onto two separate Kubernetes `Secret` objects in the namespace so only the release `Job` mounts the owner credentials.
   - **Dashboard agent (ADR 0036):** Read-only outbound WebSocket protocol v1 (`hello`, `status`, `log`, `deploy`, `ping`/`pong`) using `OPSCREW_AGENT_TOKEN`. Can be served on Kubernetes by an optional in-namespace read-only agent `Deployment` (see **R5.7**).
   - **Autoscaling (ADR 0042):** `058`'s server autoscaler runs via systemd on a VPS and is **not** used on Kubernetes; Kubernetes uses native `HorizontalPodAutoscaler` (`autoscaling/v2`) within approved bounds (see **R4**).

---

## R1 — Access Limited to One Namespace (RBAC & Credentials)

### R1.1 Namespace-Scoped RBAC Model (`ServiceAccount` + `Role` + `RoleBinding`)

- In Kubernetes RBAC (`rbac.authorization.k8s.io/v1`), permissions are **purely additive** (there are no deny rules), and a **`Role` always sets permissions within a single namespace**, whereas a `ClusterRole` is non-namespaced (`https://kubernetes.io/docs/reference/access-authn-authz/rbac/`, read `2026-12-27`).
- OpsCrew's deployment identity MUST be a namespace-scoped **`ServiceAccount`** bound via a namespace-scoped **`RoleBinding`** to a namespace-scoped **`Role`** in the app's namespace — **NEVER** a `ClusterRole`, **NEVER** a `ClusterRoleBinding`, **NEVER** `cluster-admin` or `system:masters`.
- **RBAC privilege-escalation note:** Official Kubernetes RBAC docs warn that granting write access to `Role`/`RoleBinding` or `ServiceAccount` tokens in a namespace can allow privilege escalation within that namespace (`https://kubernetes.io/docs/reference/access-authn-authz/rbac/`, read `2026-12-27`). Therefore, OpsCrew's deploy `Role` MUST **NOT** grant permissions on `roles`, `rolebindings`, `serviceaccounts`, or `serviceaccounts/token`.

### R1.2 Minimum API Groups, Resources, and Verbs (First Step)

Per official Kubernetes Server-Side Apply documentation, because SSA is an HTTP `PATCH`, a `Role` **requires `patch` to edit existing resources AND `create` to create new resources with Server-Side Apply** (`https://kubernetes.io/docs/reference/using-api/server-side-apply/`, read `2026-12-27`). Reading pod logs requires the `pods/log` subresource (`https://kubernetes.io/docs/reference/access-authn-authz/rbac/`, read `2026-12-27`).

| API Group | Resources | Minimum Verbs | Purpose in First Step |
|---|---|---|---|
| `""` (core) | `services`, `configmaps`, `secrets` | `get`, `list`, `create`, `patch`, `delete` | Manage app `Service`, non-secret config, app/TLS/registry `Secret`s, drift check, pruning, destroy |
| `""` (core) | `pods` | `get`, `list`, `watch` | `status`, rollout/Job observation, pod selection for `logs` |
| `""` (core) | `pods/log` | `get` | `opscrew logs` (including `previous=true` and `follow=true`) and failed release `Job` diagnostics |
| `""` (core) | `events` | `get`, `list`, `watch` | `status` warning events, rollout/scheduling failure reasons, corroborating GitOps controller detection |
| `apps` | `deployments` | `get`, `list`, `watch`, `create`, `patch`, `delete` | Web service and worker `Deployment`s (and optional dashboard agent `Deployment`) |
| `apps` | `replicasets` | `get`, `list`, `watch` | `status` (rollout progress, old/new ReplicaSet inspection) |
| `batch` | `jobs` | `get`, `list`, `watch`, `create`, `patch`, `delete` | Release command `Job`s before rollout, cleanup, destroy |
| `batch` | `cronjobs` | `get`, `list`, `watch`, `create`, `patch`, `delete` | Scheduled jobs (`plan.processes.cron`) |
| `networking.k8s.io` | `ingresses`, `networkpolicies` | `get`, `list`, `create`, `patch`, `delete` | HTTP(S) routing (`Ingress`) and pod-level isolation (`NetworkPolicy`) |
| `autoscaling` | `horizontalpodautoscalers` | `get`, `list`, `watch`, `create`, `patch`, `delete` | Native HPA within approved `minReplicas`/`maxReplicas` bounds (only needed when autoscaling is enabled, or included in the single namespace `Role` so enabling HPA later needs no admin re-bootstrap) |
| `policy` | `poddisruptionbudgets` | `get`, `list`, `create`, `patch`, `delete` | Voluntary disruption protection for multi-replica web/worker Deployments |
| `metrics.k8s.io` | `pods` | `get`, `list` | **Optional/read-only:** pre-flight check that `metrics-server` (`metrics.k8s.io/v1beta1`) is healthy in the namespace when HPA is configured (no cluster-wide `APIService` read needed) |

**What a namespace-scoped `Role` intentionally CANNOT read or mutate:**
- Cluster-scoped `Namespace` objects (cannot create, delete, or read labels on the `Namespace` itself unless separately granted).
- Cluster-scoped `IngressClass`, `Node`, `ClusterRole`, `ClusterRoleBinding`, `CustomResourceDefinition`, `APIService`.
- Any resource in any other namespace (including `kube-system`, `argocd`, `flux-system`, or other apps' namespaces).

### R1.3 Pre-Flight RBAC Check (`SelfSubjectAccessReview`)

- `SelfSubjectAccessReview` (`apiVersion: authorization.k8s.io/v1`) checks whether the **current authenticated caller** can perform an action (`https://kubernetes.io/docs/reference/kubernetes-api/definitions/self-subject-access-review-v1-authorization/`, read `2026-12-27`).
- Because it checks the caller's own permissions ("Self is a special case, because users should always be able to check whether they can perform an action"), **no extra RBAC grant is required** to call `POST /apis/authorization.k8s.io/v1/selfsubjectaccessreviews` (`https://kubernetes.io/docs/reference/kubernetes-api/definitions/self-subject-access-review-v1-authorization/`, read `2026-12-27`).
- **Crucial official detail:** *"Not filling in a `spec.namespace` means 'in all namespaces'"* (`https://kubernetes.io/docs/reference/kubernetes-api/definitions/self-subject-access-review-v1-authorization/`, read `2026-12-27`).
- **Recommended OpsCrew pre-flight algorithm (run before `design` inspection, `plan`, and `apply`):**
  1. **Required namespace checks:** Issue `SelfSubjectAccessReview` with `resourceAttributes: { namespace: "<app-ns>", group, resource, subresource?, verb }` for every tuple needed by the current operation. If any returns `status.allowed === false`, fail fast with the exact missing rule and a copy-pasteable `Role` snippet.
  2. **Over-privilege guardrail (cluster-scope probe):** Issue `SelfSubjectAccessReview` with **empty `namespace`** (`""`) for `{ verb: "*", resource: "*" }` (detects `cluster-admin` / `system:masters`), `{ verb: "create", resource: "namespaces" }`, and `{ verb: "get", resource: "secrets" }` (cluster-wide secret read). If any returns `allowed: true`, surface a prominent security warning (or refuse in CI / strict mode) explaining that the credential exceeds one-namespace isolation and pointing to the generated least-privilege `bootstrap-rbac.yaml`.

### R1.4 Namespace Bootstrap (One-Time User Step)

- Because a namespace-scoped `Role` cannot create a `Namespace` or grant itself RBAC, OpsCrew supports two clean flows:
  1. **New namespace:** OpsCrew generates a deterministic, human-readable `bootstrap-rbac.yaml` containing `Namespace`, `ServiceAccount` (`opscrew-deployer`), `Role`, and `RoleBinding` (plus optional read-only `opscrew-agent` SA/Role/RoleBinding if the dashboard is enabled). The user applies it **once** using their own cluster-admin context (`kubectl apply -f bootstrap-rbac.yaml`), then gives OpsCrew/CI only the scoped credential.
  2. **Existing namespace:** OpsCrew generates `bootstrap-rbac.yaml` without the `Namespace` object (only `ServiceAccount`, `Role`, `RoleBinding`), applied once by the namespace admin.
- OpsCrew itself never asks for or stores cluster-admin credentials in CI.

### R1.5 Credentials Across EKS, GKE, AKS, DOKS, and k3s

#### Kubernetes 1.24+ ServiceAccount Token Change
- Prior to Kubernetes v1.24, creating a `ServiceAccount` automatically created a permanent, non-expiring `Secret` token. Starting in v1.24 (`LegacyServiceAccountTokenNoAutoGeneration` beta in 1.24–1.26, elevated to GA and feature gate removed in v1.27), Kubernetes no longer auto-generates static `Secret` tokens (`https://kubernetes.io/docs/concepts/security/service-accounts/`, read `2026-12-27`).
- Official Kubernetes docs recommend the **`TokenRequest` API** (CLI: `kubectl create token <sa> --namespace <ns> --duration=<dur>`, `https://kubernetes.io/docs/reference/kubectl/generated/kubectl_create/kubectl_create_token/`, read `2026-12-27`) for short-lived, automatically expiring tokens rather than manually created static `kubernetes.io/service-account-token` Secrets (`https://kubernetes.io/docs/concepts/security/service-accounts/`, read `2026-12-27`).

#### Cluster Authentication Matrix

| Cluster | Local / Standard Client Auth | CI Authentication (Least-Privilege, No Long-Lived Admin Kubeconfig) | Official Source (read `2026-12-27`) |
|---|---|---|---|
| **Amazon EKS** | `aws eks update-kubeconfig` generates a kubeconfig using exec plugin `aws eks get-token` (short-lived STS-signed token). EKS **Access Entries** map IAM principals to cluster/namespace access (`accessScope` exact CLI flags: **`UNVERIFIED`**). | **GitHub/GitLab OIDC -> AWS IAM Role** mapped via EKS Access Entry or Kubernetes `RoleBinding` to the single app namespace (short-lived STS token via `aws eks get-token`; zero static secrets). | `https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html`; `https://docs.aws.amazon.com/eks/latest/userguide/access-entries.html` |
| **Google GKE** | `gcloud container clusters get-credentials` uses exec plugin **`gke-gcloud-auth-plugin`** (required for GKE 1.26+). | **Workload Identity Federation (OIDC) -> GCP Service Account** bound via Kubernetes `RoleBinding` to the single app namespace (`gke-gcloud-auth-plugin` fetches short-lived OAuth2 tokens). | `https://docs.cloud.google.com/kubernetes-engine/docs/how-to/cluster-access-for-kubectl?hl=en` |
| **Azure AKS** | `az aks get-credentials` + **`kubelogin`** exec plugin supporting Entra ID (`--login azurecli`, `--login workloadidentity`, `--login spn`, OIDC). | **Entra ID Workload Identity / Federated OIDC** + `kubelogin` scoped via namespace `RoleBinding` (or Azure RBAC for Kubernetes scoped to the namespace — exact Azure RBAC namespace scope syntax: **`UNVERIFIED`**). | `https://learn.microsoft.com/en-us/azure/aks/kubelogin-authentication` |
| **DigitalOcean DOKS** | `doctl kubernetes cluster kubeconfig save <cluster>` manages kubeconfig tokens/certs; DOKS also supports **SSO with OIDC** via an identity provider. | **Option A:** External OIDC IdP if cluster SSO is configured (exact GitHub Actions OIDC compatibility with DOKS SSO: **`UNVERIFIED`**). **Option B:** Namespace-scoped `ServiceAccount` token (short-lived via `TokenRequest` if minted by a runner/broker, or a manually created namespace-scoped `kubernetes.io/service-account-token` Secret stored in CI environment secrets — NEVER a DigitalOcean account-wide admin kubeconfig!). | `https://docs.digitalocean.com/products/kubernetes/how-to/connect-to-cluster/` |
| **k3s** | Default `/etc/rancher/k3s/k3s.yaml` authenticates as `system:admin` in **`system:masters`** (hardcoded unrestricted cluster-admin!). **MUST NEVER be used by OpsCrew or stored in CI.** | **Option A:** Configure k3s API server OIDC (`--kube-apiserver-arg=oidc-...`) to trust GitHub/GitLab OIDC JWTs bound to the namespace `RoleBinding` (exact k3s OIDC flags: **`UNVERIFIED`**). **Option B:** Namespace-scoped `ServiceAccount` token (`kubernetes.io/service-account-token` Secret, rotated via `opscrew rotate`, or short-lived token minted via `TokenRequest` by a self-hosted runner on the private network). | `https://docs.k3s.io/cluster-access`; `https://kubernetes.io/docs/concepts/security/service-accounts/` |

> **Key takeaway for CI:** For EKS, GKE, and AKS, OIDC federation eliminates static Kubernetes credentials entirely (matching Constitution's CI/CD section). For k3s and non-OIDC DOKS clusters, a namespace-scoped `ServiceAccount` token is the practical fallback — strictly isolated to one namespace by RBAC, checked by `SelfSubjectAccessReview`, disclosed plainly in `design`/approval, and rotatable via `opscrew rotate`.

---

## R2 — Hash-Approved Rendered Changes Applied Exactly (Constitution Principle I)

### R2.1 Deterministic Plan Structure & SHA-256 Plan Hash (`k8sPlanHash`)

Following `HostPlan` (ADR 0011), `StackPlan` (ADR 0012), and `SwarmHostPlan` (ADR 0045), a typed **`K8sPlan`** binds everything the apply will touch into one canonical JSON document hashed with SHA-256 (`canonicalJson` + `sha256Hex` from `@opscrew/core`):

1. **Cluster & namespace pin:**
   - `schemaVersion`, `action` (`"apply" | "destroy" | "rotate" | "rollback"`), `app`, `environment`
   - `clusterServer` (normalized API server HTTPS URL) + **`clusterCaSha256`** (SHA-256 fingerprint of the cluster's CA certificate, preventing silent redirect/MITM or wrong-context apply — same principle as Portainer's certificate pinning in ADR 0012)
   - `namespace` (single target namespace)
2. **Release stage (optional, when `app.releaseCommand` is set):**
   - Rendered `batch/v1` `Job` manifest (with deterministic run-scoped name, pinned image digest, `backoffLimit`, `activeDeadlineSeconds`, `ttlSecondsAfterFinished`, referencing Secret keys by name only)
3. **Desired manifest bundle (ordered deterministically by `(apiVersion, kind, metadata.name)`):**
   - Web `Deployment` (`apps/v1`) — omitting `spec.replicas` when HPA is active (see **R4.4**)
   - Worker `Deployment`s (`apps/v1`, one per enabled worker in `plan.processes.workers`; `strategy.type: Recreate` and `replicas: 1` when `single: true`; `terminationGracePeriodSeconds` from `stopGraceSeconds`)
   - Scheduled jobs `CronJob`s (`batch/v1`, one per enabled entry in `plan.processes.cron`; `timeZone: "Etc/UTC"`, `concurrencyPolicy: Forbid` to match OpsCrew's supercronic non-overlap rule, `startingDeadlineSeconds`, `successfulJobsHistoryLimit`, `failedJobsHistoryLimit`, `jobTemplate.spec.activeDeadlineSeconds` & `backoffLimit`)
   - `Service` (`v1`), `Ingress` (`networking.k8s.io/v1`), `HorizontalPodAutoscaler` (`autoscaling/v2`), `NetworkPolicy` (`networking.k8s.io/v1`), `PodDisruptionBudget` (`policy/v1`), `ConfigMap` (`v1`)
   - Optional read-only dashboard agent `Deployment` (`apps/v1`, ADR 0036) when `OPSCREW_AGENT_TOKEN` is configured
4. **Secret metadata declarations (NO plaintext values — Constitution IV):**
   - For each managed `Secret` (app env, optional DB-owner env for release `Job`, optional TLS cert, optional registry `imagePullSecrets`): `name`, `type`, labels, sorted `keys[]`, and optional non-secret `valueDigests` (SHA-256 of secret value with a non-exported salt or per-key digest matching `@opscrew/connector-portainer`'s `valueFingerprints`, never plaintext!).
5. **Explicit prune / delete list:**
   - Sorted list of `{ apiVersion, kind, name }` for every existing OpsCrew-owned resource in the namespace to be deleted. Non-empty prune lists (or `action: "destroy"`) set `allowDestroy: true` and require typed confirmation.

At apply time, `@opscrew/connector-kubernetes` recomputes `k8sPlanHash(plan)`, verifies it matches `approvedHash`, verifies the cluster server + CA fingerprint + namespace match, re-checks GitOps absence (**R3**), and applies the **exact** manifests from the approved plan.

### R2.2 Apply Mechanism Comparison: SSA vs Client-Side Apply vs Terraform `kubernetes_manifest`

| Criterion | Server-Side Apply (SSA) via Typed Adapter (**RECOMMENDED**) | Client-Side `kubectl apply` | Terraform/OpenTofu `hashicorp/kubernetes` (`kubernetes_manifest`) |
|---|---|---|---|
| **Official API mechanics** | `HTTP PATCH` with `Content-Type: application/apply-patch+yaml` and required `fieldManager=opscrew` query parameter. Stable since K8s 1.22 (`https://kubernetes.io/docs/reference/using-api/server-side-apply/`, read `2026-12-27`). | Client computes 3-way merge using `kubectl.kubernetes.io/last-applied-configuration` annotation (256 KiB limit; no field-level ownership). | Uses SSA internally (`field_manager`), but **requires live cluster API access at `terraform plan` time**; HashiCorp officially recommends it mainly for CRDs/unsupported resources (`https://raw.githubusercontent.com/hashicorp/terraform-provider-kubernetes/main/docs/resources/manifest.md`, read `2026-12-27`). |
| **Plan-time validation & exact diff** | **`?dryRun=All`** executes full API pipeline — defaulting, schema validation, mutating & validating admission webhooks, SSA merge, and field-ownership conflict checks — **without writing to etcd** (`https://kubernetes.io/docs/reference/using-api/api-concepts/`, read `2026-12-27`). Exact live-vs-merged diff shown before approval! | Client-side dry-run misses admission webhooks and server defaults; `kubectl diff` uses server-side dry-run (`exit 0` = no diff, `1` = diff, `>1` = error; masks secrets by default; `https://kubernetes.io/docs/reference/kubectl/generated/kubectl_diff/`, read `2026-12-27`). | `terraform plan` computes diff, but ties routine app image rollouts, one-shot release `Job`s, and rollbacks to IaC state locking and refresh. |
| **HPA & multi-controller safety** | Tracks field ownership per manager in `metadata.managedFields`. Omitting `spec.replicas` on an HPA-managed `Deployment` cleanly prevents fighting `kube-controller-manager`. | Frequently overwrites/fights fields modified by admission webhooks or HPA. | Needs `lifecycle { ignore_changes }` workarounds and `computed_fields` tuning. |
| **Secrets hygiene (Constitution IV)** | Secret values passed in memory over HTTPS to API server; never written to Git manifests, plan files, or Terraform state. | Secret manifests must be piped on stdin or generated ephemerally. | Terraform state stores resource attributes (including `kubernetes_secret` data in state unless externalized), creating unnecessary secret exposure surface. |
| **Dependencies & testability** | Direct HTTPS calls using Node.js `fetch` / `tls` (or small kubeconfig parser) behind an injectable interface — zero required `kubectl` binary for standard bearer/TLS auth (exec plugins like `aws`/`gke-gcloud-auth-plugin`/`kubelogin` invoke only the user's cloud auth CLI). Unit-tested with injected `fetch` fakes (Constitution VII). | Requires `kubectl` binary on every machine and CI runner; parsing CLI stdout is brittle. | Requires OpenTofu/Terraform + provider download in every deploy job. |

**Recommendation:** Use **Server-Side Apply (SSA) via a typed `@opscrew/connector-kubernetes` adapter** for all in-namespace Kubernetes resources (`k8s-apply`), and keep OpenTofu/Terraform (`iac-apply`) strictly for external infrastructure (Cloudflare DNS/Tunnel, external managed DB).

#### SSA Conflict Handling Strategy
- Per official Kubernetes SSA docs (`https://kubernetes.io/docs/reference/using-api/server-side-apply/`, read `2026-12-27`):
  - If another field manager owns a field OpsCrew tries to change, the API server rejects the request with a Conflict error unless `force=true` is sent.
  - **During `plan`:** Run SSA with `?dryRun=All&fieldManager=opscrew` and **`force=false` first**. Any conflict immediately reveals an unexpected external manager (e.g. a manual `kubectl edit` or a GitOps controller!). OpsCrew reports the conflicting manager and fields to the user in the plan/diff; only when the user explicitly approves taking ownership (and no GitOps controller is detected) does apply pass `force=true` on the approved resources.

### R2.3 Safe Pruning Within One Namespace

- Official `kubectl apply --prune` still carries an explicit **Alpha disclaimer** (`"Alpha Disclaimer: the --prune functionality is not yet complete. Do not use unless you are aware of what the current state is. See https://issues.k8s.io/34274"`, `https://kubernetes.io/docs/reference/kubectl/generated/kubectl_apply/`, read `2026-12-27`).
- **Recommended OpsCrew pruning model (deterministic, hash-bound, namespace-only):**
  - Tag every OpsCrew-created manifest with standard Kubernetes recommended labels (`https://kubernetes.io/docs/concepts/overview/working-with-objects/common-labels/`, read `2026-12-27`) plus OpsCrew identity labels:
    - `app.kubernetes.io/managed-by: opscrew`
    - `app.kubernetes.io/name: <app>`
    - `opscrew.dev/app: <app>`
    - `opscrew.dev/env: <env>`
  - During `plan`, list ONLY the known first-step resource types in the target namespace filtered by `app.kubernetes.io/managed-by=opscrew,opscrew.dev/app=<app>,opscrew.dev/env=<env>`.
  - Compute `toDelete = liveOwned \ desired` (excluding completed/TTL-managed release `Job`s unless explicitly pruned), record each exact `{ apiVersion, kind, name }` in `K8sPlan.prune[]`, show them in the approval summary, and require `allowDestroy` + typed confirmation whenever destructive items (or `destroy`) are present.
  - **Result:** Never touches user-owned resources in the namespace, never relies on Alpha `kubectl --prune`, and every deletion is covered by `k8sPlanHash`.

### R2.4 Release Command (`Job`) Before Rollout

Per official Kubernetes `batch/v1` `Job` documentation (`https://kubernetes.io/docs/concepts/workloads/controllers/job/`, read `2026-12-27`):
- **`backoffLimit`:** retries before marking the Job `Failed` (default `6`). For database migrations / release commands, OpsCrew should default to **`backoffLimit: 0`** (or a small explicit bound) with `restartPolicy: Never` so a half-applied or failing migration is not blindly retried 6 times.
- **`activeDeadlineSeconds`:** hard upper bound (in seconds from Job start) across all Pods; on expiry Kubernetes terminates active Pods and sets Job status `type: Failed`, `reason: DeadlineExceeded`. Maps directly from OpsCrew's `releaseTimeoutMinutes`.
- **`ttlSecondsAfterFinished`:** TTL controller cascadingly deletes the finished `Job` and its `Pod`s after the configured seconds (e.g. `86400` = 24 hours, keeping logs inspectable after failure without leaking unbounded `Job` objects).
- **Execution sequence (gated before rollout):**
  1. Apply updated `ConfigMap`s and `Secret`s (including the separate DB-owner `Secret` when ADR 0037 `logins: separate` is active).
  2. Create the release `Job` (uniquely named per release/plan hash, since `Job.spec.template` is immutable) using the **new pinned image digest**.
  3. Watch the `Job` until condition `Complete=True` or `Failed=True`.
  4. **If `Failed`:** fetch the Job Pod's logs (redacted via `@opscrew/core`), report failure with next steps, and **STOP** — do NOT patch web/worker `Deployment`s or `CronJob`s. Existing running Pods remain untouched on the previous version.
  5. **If `Complete`:** apply web/worker `Deployment`s, `CronJob`s, `Service`, `Ingress`, `HPA`, `PDB`, `NetworkPolicy`, and wait for `Deployment` rollout readiness.

### R2.5 Secrets Hygiene (Constitution IV)

- Rendered YAML files committed under `opscrew/` NEVER contain `Secret.data` or `Secret.stringData`.
- Workloads reference secrets by name via `envFrom: [{ secretRef: { name: ... } }]` or `valueFrom.secretKeyRef` (and `Ingress.spec.tls[].secretName` / `imagePullSecrets`).
- `K8sPlan` includes only each Secret's `metadata`, `type`, sorted key names, and non-secret value fingerprints (never plaintext). At apply time, values are read from the user's encrypted secret store / CI environment secrets in memory and sent over TLS to the Kubernetes API.
- **Note on etcd encryption at rest:** Kubernetes `Secret`s are base64-encoded (not encrypted) by default in etcd unless the cluster operator enabled EncryptionConfiguration / cloud KMS encryption (`https://kubernetes.io/docs/concepts/configuration/secret/`, read `2026-12-27`). OpsCrew's `design` summary and guide MUST state plainly that cluster-level etcd encryption is the cluster operator's responsibility.

---

## R3 — Detecting Argo CD or Flux Managing the Namespace (and Stopping)

### R3.1 Why OpsCrew Must Stop

Both Argo CD and Flux continuously reconcile cluster state toward a Git/OCI source. If OpsCrew applies changes directly to a namespace managed by either controller, the controller will detect drift and revert OpsCrew's changes (or prune them), while OpsCrew will report drift — causing an active conflict and violating Constitution I's guarantee that only human-approved changes land.

### R3.2 Exact Official Detection Signals

A namespace-scoped `ServiceAccount` normally **cannot** read Argo CD `Application` CRs in the `argocd` namespace or Flux `Kustomization`/`HelmRelease` CRs in `flux-system`, nor read labels on the cluster-scoped `Namespace` object itself. Therefore, OpsCrew MUST inspect **resources inside the target namespace** that the SA already has read access to (`Deployment`, `Service`, `Ingress`, `CronJob`, `ConfigMap`, `Secret`, `HPA`, `PDB`, `NetworkPolicy`, and `Events`), checking **labels, annotations, AND `metadata.managedFields[].manager`**!

| Controller | Signal Type | Exact Official Marker(s) | Official Source (read `2026-12-27`) |
|---|---|---|---|
| **Argo CD** | Tracking annotation (**default** method) | `argocd.argoproj.io/tracking-id` (value `<app>:<group>/<kind>:<ns>/<name>`) | `https://argo-cd.readthedocs.io/en/stable/user-guide/resource_tracking/`; `https://raw.githubusercontent.com/argoproj/argo-cd/master/common/common.go` (`AnnotationKeyAppInstance`) |
| **Argo CD** | Other Argo CD annotations | `managed-by: argocd.argoproj.io` (`AnnotationKeyManagedBy` / `AnnotationValueManagedByArgoCD`), `argocd.argoproj.io/installation-id`, `argocd.argoproj.io/compare-options`, or any `argocd.argoproj.io/*` annotation | `https://raw.githubusercontent.com/argoproj/argo-cd/master/common/common.go` |
| **Argo CD** | Tracking label (`label` / `annotation+label` methods) | `app.kubernetes.io/instance` — **WARNING:** also a standard K8s/Helm label (`https://kubernetes.io/docs/concepts/overview/working-with-objects/common-labels/`). Do **NOT** treat `app.kubernetes.io/instance` alone as proof of Argo CD; treat it as Argo CD only when corroborated by `argocd.argoproj.io/*`, `managed-by: argocd.argoproj.io`, or an Argo CD field manager (or warn if an unknown non-OpsCrew `app.kubernetes.io/instance` exists on colliding resources). | `https://argo-cd.readthedocs.io/en/stable/user-guide/resource_tracking/` |
| **Argo CD** | SSA `metadata.managedFields[].manager` | `argocd-controller` (`ArgoCDSSAManager`, used when `ServerSideApply=true`). Also check `argocd-application-controller` (`DefaultApplicationControllerName` in `common.go`; exact client-side apply `managedFields.manager` string in all Argo CD versions: **`UNVERIFIED`**, worth checking defensively). | `https://argo-cd.readthedocs.io/en/stable/user-guide/sync-options/`; `https://raw.githubusercontent.com/argoproj/argo-cd/master/common/common.go` |
| **Argo CD Operator** (OpenShift GitOps) | `Namespace` label (if SA is permitted to `get` the `Namespace`) | `argocd.argoproj.io/managed-by` (and `argocd.argoproj.io/managed-by-cluster-argocd`) | `https://raw.githubusercontent.com/argoproj-labs/argocd-operator/master/common/keys.go` (`ArgoCDManagedByLabel`) |
| **Flux CD (Kustomize)** | Ownership labels | `kustomize.toolkit.fluxcd.io/name` and `kustomize.toolkit.fluxcd.io/namespace` (set by `fluxcd/pkg/ssa` `SetOwnerLabels` using group `kustomize.toolkit.fluxcd.io`), plus any `kustomize.toolkit.fluxcd.io/*` label/annotation (`prune`, `reconcile`, `checksum`) | `https://raw.githubusercontent.com/fluxcd/kustomize-controller/main/internal/controller/kustomization_controller.go`; `https://raw.githubusercontent.com/fluxcd/pkg/main/ssa/manager.go`; `https://raw.githubusercontent.com/fluxcd/kustomize-controller/main/api/v1/groupversion_info.go` |
| **Flux CD (Kustomize)** | SSA `metadata.managedFields[].manager` & `Events` | `kustomize-controller` (and `flux-client-side-apply` documented for Flux CLI/kubectl operations); `Events` with `reportingComponent` / source `kustomize-controller` | `https://raw.githubusercontent.com/fluxcd/kustomize-controller/main/main.go`; `https://fluxcd.io/flux/components/kustomize/kustomizations/` |
| **Flux CD (Helm)** | Ownership labels | `helm.toolkit.fluxcd.io/name` and `helm.toolkit.fluxcd.io/namespace` (set by `OriginLabels` post-renderer using group `helm.toolkit.fluxcd.io`) | `https://raw.githubusercontent.com/fluxcd/helm-controller/main/internal/postrender/build.go`; `https://raw.githubusercontent.com/fluxcd/helm-controller/main/internal/postrender/common_renderer.go`; `https://raw.githubusercontent.com/fluxcd/helm-controller/main/api/v2/groupversion_info.go` |
| **Flux CD (Helm)** | SSA `metadata.managedFields[].manager` & `Events` | `helm-controller` (SSA enabled by default in HelmRelease v2 per Flux docs; `controllerName = "helm-controller"` in `main.go`); `Events` from `helm-controller` | `https://fluxcd.io/flux/components/helm/helmreleases/`; `https://raw.githubusercontent.com/fluxcd/helm-controller/main/main.go` |

### R3.3 Behavior on Detection & Why Git-Handoff to Argo CD Is Deferred

- **Action:** Whenever any deterministic Argo CD or Flux marker above is found on the namespace (if readable) or on **any** resource/event inside the namespace, OpsCrew **refuses to plan/apply** before touching the cluster. The error message names:
  1. The detected controller (**Argo CD** or **Flux CD**),
  2. The exact resource(s) and marker(s) found (e.g. `Deployment/web has metadata.managedFields manager "kustomize-controller"` or `annotation "argocd.argoproj.io/tracking-id"`),
  3. Plain-English next steps: point OpsCrew at a dedicated namespace not managed by GitOps, or remove the namespace from Argo CD / Flux first.
- **Why handing manifests to an existing Argo CD via Git is deferred beyond step 1:** Under Constitution Principle I, an apply must be bound to the exact SHA-256 hash a human approved. When Argo CD auto-syncs a Git branch, any later commit merged to that branch is reconciled automatically without passing through OpsCrew's hash-bound approval gate. Designing a safe GitOps handoff (e.g., manual sync, revision/digest pinning, or signed manifest bundles) is deliberately deferred to a follow-up feature (`specs/roadmap.md`).

---

## R4 — Autoscaling Within Approved Bounds

### R4.1 Native `HorizontalPodAutoscaler` (`autoscaling/v2`)

- Feature `111` uses Kubernetes's native **`HorizontalPodAutoscaler`** (`apiVersion: autoscaling/v2`) with `spec.minReplicas` and `spec.maxReplicas` rendered directly from the user's hash-approved plan (`https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`, read `2026-12-27`).
- OpsCrew's server autoscaler (`058`, ADR 0042) is **not** used on Kubernetes.
- **Standing-approval note:** Because the cluster's built-in `kube-controller-manager` scales replicas dynamically within `[minReplicas, maxReplicas]` after the HPA manifest is applied via a hash-approved `k8s-apply` plan, `plan.md` / `spec.md` should confirm whether HPA needs a brief mention alongside Principle I's standing-approval rules or is already covered as a cluster-native declarative resource bound by `minReplicas`/`maxReplicas` in the approved manifest.

### R4.2 Required Cluster Dependency: `metrics-server` (`metrics.k8s.io/v1beta1`)

- Official Kubernetes HPA docs confirm that CPU/memory resource metrics come from the **`metrics.k8s.io/v1beta1`** API, generally provided by **`metrics-server`** (*"The HorizontalPodAutoscaler currently supports the `metrics.k8s.io/v1beta1` API for resource metrics. It does not support `metrics.k8s.io/v1` yet"*, `https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`, read `2026-12-27`).
- **Default availability across the 5 target clusters:**
  - **k3s:** Packaged and deployed by default as an AddOn (`metrics-server`, unless disabled with `--disable=metrics-server`; `https://docs.k3s.io/installation/packaged-components`, read `2026-12-27`).
  - **Amazon EKS:** **NOT** deployed by default (`"Metrics Server ... isn't deployed by default in Amazon EKS clusters"`; available as an EKS add-on; on Fargate nodes the EKS add-on uses port `10251` because `10250` is reserved; `https://docs.aws.amazon.com/eks/latest/userguide/metrics-server.html`, read `2026-12-27`).
  - **DOKS:** Listed as an installable tool (`https://docs.digitalocean.com/products/kubernetes/details/features/`, read `2026-12-27`); whether new DOKS clusters pre-install `metrics-server` by default is **`UNVERIFIED`**.
  - **GKE:** Supports resource-based HPA (`https://docs.cloud.google.com/kubernetes-engine/docs/concepts/horizontalpodautoscaler?hl=en`, read `2026-12-27`); whether `metrics-server` is always pre-installed on every Standard/Autopilot cluster without add-on configuration is **`UNVERIFIED`**.
  - **AKS:** Supports HPA (`https://learn.microsoft.com/en-us/azure/aks/concepts-scale`, read `2026-12-27`); whether `metrics-server` is pre-installed on every AKS cluster by default is **`UNVERIFIED`**.
- **Pre-flight detection (no cluster-wide RBAC required):** Before enabling HPA in `design`/`provision`, probe `GET /apis/metrics.k8s.io/v1beta1` (API discovery) and/or `GET /apis/metrics.k8s.io/v1beta1/namespaces/{ns}/pods` (using namespace-scoped `metrics.k8s.io` `pods: [get, list]`). If unavailable (HTTP 404 or 503), **warn or refuse HPA cleanly** and tell the user either to install `metrics-server` (e.g., EKS add-on) or use fixed replicas.

### R4.3 Cooldowns (`behavior`), Tolerance, and Mandatory `resources.requests`

- **Stabilization windows & rate limits (`behavior`):**
  - Official Kubernetes defaults (`https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`, read `2026-12-27`):
    - `behavior.scaleDown.stabilizationWindowSeconds: 300` (5 minutes; controller picks the **highest** desired replica count computed over the past window to prevent flapping).
    - `behavior.scaleUp.stabilizationWindowSeconds: 0` (immediate scale-up on load spike), with default policies (`100%` or `+4 pods` per `15s`, `selectPolicy: Max`).
    - Default tolerance: 10% (`0.1`) around target utilization before scaling triggers (confirmed in GKE HPA docs too: `https://docs.cloud.google.com/kubernetes-engine/docs/concepts/horizontalpodautoscaler?hl=en`, read `2026-12-27`).
  - OpsCrew maps the user's approved scale-down cooldown directly to `behavior.scaleDown.stabilizationWindowSeconds` and bounds step sizes via `policies`.
- **Mandatory `resources.requests`:**
  - Official Kubernetes HPA docs explicitly state: *"If the Pod does not set a Pod-level request for the resource and some of the Pod's regular or sidecar containers do not have the relevant resource request set, **utilization for the Pod is undefined and the autoscaler takes no action for that metric**"* (`https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`, read `2026-12-27`).
  - **Design rule for OpsCrew:** Every container in an HPA-targeted `Deployment` MUST render explicit `resources.requests.cpu` and `resources.requests.memory` (plus `limits`), and SecOps/plan policy checks MUST fail if HPA references CPU or memory utilization without matching container `resources.requests`.

### R4.4 Critical Interaction: Omit `Deployment.spec.replicas` When HPA Is Active

- Official Kubernetes HPA docs state verbatim: *"When an HPA is enabled, **it is recommended that the value of `spec.replicas` of the Deployment and / or StatefulSet be removed from their manifest(s)**. If this isn't done, any time a change to that object is applied ... this will instruct Kubernetes to scale the current number of Pods to the value of the `spec.replicas` key. This may not be desired and could be troublesome when an HPA is active, resulting in thrashing or flapping behavior"* (`https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`, read `2026-12-27`).
- **One-time initial creation caveat:** Official docs also note that omitting `spec.replicas` defaults a brand-new `Deployment` to `1` replica briefly until HPA reconciles it up to `minReplicas` (`https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`, read `2026-12-27`).
- **Design rule for OpsCrew:**
  - When HPA is **disabled**: render explicit `spec.replicas: <count>` in the `Deployment` manifest.
  - When HPA is **enabled**: **omit** `spec.replicas` from the `Deployment` manifest so SSA (`fieldManager=opscrew`) never claims or resets `spec.replicas`, letting HPA (`kube-controller-manager`) own it cleanly, and exclude `spec.replicas` from `opscrew drift` comparisons on HPA-managed Deployments.

---

## R5 — Day-to-Day Operations & Ingress/TLS

### R5.1 `opscrew logs`
- Uses the Kubernetes Pods log subresource: `GET /api/v1/namespaces/{namespace}/pods/{name}/log` (`https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/`, read `2026-12-27`).
- Verified query parameters from official Pod v1 API reference:
  - `container` (string): container name (required if Pod has >1 container)
  - `follow` (boolean): stream live logs
  - `tailLines` (integer): last N lines (official doc note: *"when `TailLines` is specified, `Stream` can only be set to nil or `All`"*)
  - `sinceSeconds` (integer) or `sinceTime` (RFC 3339): mutually exclusive; only one may be specified
  - `previous` (boolean, default `false`): fetch logs of the **previously terminated** container instance — essential for diagnosing `CrashLoopBackOff` / `OOMKilled` crashes!
  - `timestamps` (boolean): RFC 3339 prefix per line (`UNVERIFIED` against the extracted excerpt above, though standard in Pod v1 log query params — verify in implementation).
- Select pods by `opscrew.dev/app=<app>,opscrew.dev/component=<web|worker|release|cron>` and route every line through `@opscrew/core`'s redactor before returning to terminal/MCP.

### R5.2 `opscrew status`
Read-only namespace queries (all covered by the R1.2 `Role`):
- **`Deployment` (`apps/v1`):** `status.conditions` (`Available`, `Progressing`, `ReplicaFailure`), `status.replicas`, `status.readyReplicas`, `status.updatedReplicas`, `status.availableReplicas`, `status.observedGeneration` vs `metadata.generation` (`https://kubernetes.io/docs/concepts/workloads/controllers/deployment/`, read `2026-12-27`).
- **`Pod` (`v1`):** `status.phase`, container `state.waiting.reason` (e.g. `CrashLoopBackOff`, `ImagePullBackOff` — `CrashLoopBackOff` verified at `https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/`, read `2026-12-27`; `ImagePullBackOff`/`OOMKilled` exact kubelet string constants: **`UNVERIFIED`** in fetched excerpts), `lastState.terminated.reason` / `exitCode`, `restartCount`.
- **`HorizontalPodAutoscaler` (`autoscaling/v2`):** `status.currentReplicas`, `status.desiredReplicas`, `status.currentMetrics`, `status.conditions`.
- **`CronJob` (`batch/v1`):** `status.lastScheduleTime`, `status.lastSuccessfulTime`, `status.active`, plus recent `Job` conditions (`Complete` / `Failed` / `DeadlineExceeded`).
- **`Event` (`v1`):** Recent `Warning` events in the namespace (quota limits, failed scheduling, probe failures, image pull errors).

### R5.3 `opscrew rollback`
- Kubernetes `Deployment`s retain old `ReplicaSet`s up to `spec.revisionHistoryLimit` (default `10`; `kubectl rollout undo deployment/<name>` reverts the Pod template to a prior revision; `https://kubernetes.io/docs/concepts/workloads/controllers/deployment/`, read `2026-12-27`).
- **Recommendation: Re-apply the previous approved pinned image digest / manifest bundle through `k8s-apply`, NOT `kubectl rollout undo`:**
  1. Keeps every rollback inside Constitution Principle I's hash-approved, audit-logged `k8s-apply` gate.
  2. Prevents immediate `opscrew drift` (a live `rollout undo` changes cluster state out-of-sync with `opscrew/plan.yaml` / rendered manifests).
  3. Rolls back web, workers, and `CronJob`s together consistently (`CronJob`s have no `rollout undo`).
  4. Still surfaces OpsCrew's standard warning that external database migrations are **not** automatically undone (ADR 0023 / ADR 0028).
- Keep `spec.revisionHistoryLimit` at a modest non-zero number (e.g. `5`, never `0`) so the cluster operator still has native emergency inspection/rollback if they delete OpsCrew (Constitution II).

### R5.4 `opscrew drift`
- Re-render the desired manifests deterministically from `opscrew/plan.yaml` (using the deployed image digest recorded in `.opscrew/` or live annotations) and run **SSA `?dryRun=All&fieldManager=opscrew`** (`force=false`) against the target namespace.
- Compare the dry-run server-merged object against the live object, ignoring:
  - Server-managed metadata (`resourceVersion`, `uid`, `creationTimestamp`, `generation`, `managedFields` timestamps) and `.status`,
  - `Deployment.spec.replicas` whenever an HPA targets that `Deployment` (see **R4.4**),
  - `Secret.data` plaintext (compare only managed key names and non-secret `opscrew.dev/secret-hash` metadata).
- Also report: (a) field-manager conflicts (indicating manual `kubectl edit` or another tool took ownership of an OpsCrew field), (b) orphaned OpsCrew-labeled objects not in the rendered set, and (c) any newly introduced Argo CD or Flux markers (**R3**).

### R5.5 `opscrew rotate` (Secrets Rotation & Pod Rollout)
- Official Kubernetes documentation states explicitly: *"If a container already consumes a Secret in an environment variable, **a Secret update will not be seen by the container unless it is restarted**"* (`https://kubernetes.io/docs/tasks/inject-data-application/distribute-credentials-secure/`, read `2026-12-27`).
- For Secrets mounted as volumes, kubelet updates files eventually (bounded by kubelet sync period + cache propagation delay), **except `subPath` volume mounts never receive automatic Secret updates** (`https://kubernetes.io/docs/concepts/configuration/secret/`, read `2026-12-27`), and most apps read config once at startup anyway.
- **Standard OpsCrew pattern:**
  1. Update the `Secret` via Kubernetes API (values streamed in memory, never stored in rendered manifests or `K8sPlan`).
  2. Update a **non-secret** annotation `opscrew.dev/secret-hash: "<sha256-of-non-secret-key-fingerprints-or-rotation-id>"` on `spec.template.metadata.annotations` of the web and worker `Deployment`s in the approved `K8sPlan`.
  3. Changing `spec.template.metadata.annotations` triggers Kubernetes's built-in `RollingUpdate` (respecting readiness probes and `PodDisruptionBudget` — `minAvailable` / `maxUnavailable` protects availability during voluntary disruptions, `https://kubernetes.io/docs/tasks/run-application/configure-pdb/`, read `2026-12-27`) so every container restarts with the rotated secret with zero downtime.

### R5.6 Ingress, TLS, and NetworkPolicy Across EKS, GKE, AKS, DOKS, and k3s

- **Critical 2026 ecosystem shift:** Microsoft's official AKS Application Routing documentation explicitly notes: *"The Kubernetes SIG Network and the Security Response Committee announced the **retirement of the Ingress NGINX project, with maintenance that ended in March 2026**"* (`https://learn.microsoft.com/en-us/azure/aks/app-routing`, read `2026-12-27`). Kubernetes official docs also position **Gateway API** (`Gateway` + `HTTPRoute`) as the successor to `Ingress` (`https://kubernetes.io/docs/concepts/services-networking/gateway/`, read `2026-12-27`).
- **Implication for OpsCrew:** OpsCrew MUST **never hardcode `ingressClassName: nginx`**. For `Ingress` (`networking.k8s.io/v1`), official Kubernetes docs recommend explicitly setting `spec.ingressClassName` (`https://kubernetes.io/docs/concepts/services-networking/ingress/`, read `2026-12-27`). OpsCrew should require/accept the cluster's configured `ingressClassName` (or omit it only when the user relies on a cluster default `IngressClass`), allow explicit Ingress annotations in `plan.yaml`, and design the routing abstraction so **Gateway API (`HTTPRoute` referencing an existing `Gateway`)** can be supported cleanly alongside `Ingress`.

| Cluster | Default / Native Ingress & Gateway | CNI & `NetworkPolicy` | Official Source (read `2026-12-27`) |
|---|---|---|---|
| **EKS** | **AWS Load Balancer Controller** (installed by cluster admin): provisions **ALB** for `Ingress` and **NLB** for `Service` (`type: LoadBalancer`), configured via annotations / `ingressClassName`. | Depends on VPC CNI Network Policy toggle / Cilium / Calico (**`UNVERIFIED`** default enabled state). | `https://docs.aws.amazon.com/eks/latest/userguide/aws-load-balancer-controller.html` |
| **GKE** | Built-in GKE **Ingress** controller (`gce` / `gce-internal` Google Cloud Load Balancer) and native **Gateway API** support. | Depends on cluster Dataplane V2 / NetworkPolicy setting (**`UNVERIFIED`** default on Standard vs Autopilot). | `https://docs.cloud.google.com/kubernetes-engine/docs/concepts/ingress` |
| **AKS** | Application Routing add-on (`ingressClassName: webapprouting.kubernetes.azure.com`; transitioning off retired Ingress NGINX) and Gateway API / Application Gateway options. | Depends on Azure CNI Powered by Cilium / Calico / Azure Network Policy (**`UNVERIFIED`** default). | `https://learn.microsoft.com/en-us/azure/aks/app-routing` |
| **DOKS** | **Cilium Gateway API** enabled by default on VPC-native clusters running K8s >= 1.33 (`HTTPRoute`); traditional Ingress controllers map to DigitalOcean Load Balancers. | Preconfigured with **Cilium**, which supports `NetworkPolicy` out of the box. | `https://docs.digitalocean.com/products/kubernetes/details/features/`; `https://docs.digitalocean.com/products/kubernetes/how-to/add-load-balancers/` |
| **k3s** | Bundles **Traefik** ingress controller + **ServiceLB** (binds ports 80/443 on all nodes by default). | Includes an embedded **`kube-router` Network Policy controller** out of the box (unless `--disable-network-policy`). | `https://docs.k3s.io/networking/networking-services`; `https://docs.k3s.io/installation/packaged-components` |

- **`NetworkPolicy` caveat (verified from official docs):** *"Creating a `NetworkPolicy` resource without a controller that implements it will have no effect"* (`https://kubernetes.io/docs/concepts/services-networking/network-policies/`, read `2026-12-27`). OpsCrew can render default-deny-ingress + allow-from-ingress-controller/same-namespace `NetworkPolicy` manifests, while warning plainly that enforcement depends on the cluster's CNI plugin (and that `ipBlock`/ingress-controller namespace selectors vary per cluster, so policies must not accidentally lock out the user's ingress controller!).
- **TLS termination options (step 1 — OpsCrew never installs `cert-manager` or CRDs):**
  1. **Cloudflare Proxy + Origin CA TLS Secret** (reuses OpsCrew's existing Cloudflare Origin CA flow, stored in a namespace `kubernetes.io/tls` Secret referenced by `Ingress.spec.tls`).
  2. **User's existing `cert-manager` or cloud LB TLS** (user supplies `tls.secretName` or `Ingress` annotations such as `cert-manager.io/cluster-issuer` or AWS ACM ARN).
  3. **Optional in-namespace Cloudflare Tunnel (`cloudflared` Deployment):** For private/NAT clusters (e.g. home k3s) with no public Ingress IP — matches ADR 0011 and ADR 0012 without requiring any LoadBalancer or open firewall ports.

### R5.7 `opscrew destroy` & Hosted Dashboard (ADR 0036)

- **`destroy`:** Lists and deletes **ONLY** resources in the target namespace matching `app.kubernetes.io/managed-by=opscrew,opscrew.dev/app=<app>,opscrew.dev/env=<env>` (every object named in the teardown `K8sPlan`), gated by `allowDestroy: true` + typed confirmation of the app/namespace name. **Never deletes the `Namespace` itself** (both by design and by namespace-scoped RBAC), and never touches user-owned objects in that namespace. External resources (external DB, Cloudflare DNS) use their existing OpsCrew destroy flows.
- **Hosted Dashboard (ADR 0036):**
  - When `OPSCREW_AGENT_TOKEN` is configured, OpsCrew can render an opt-in, read-only **`opscrew-agent` `Deployment`** (1 replica, pinned Node image + `ConfigMap` script, no inbound listening port, outbound `wss://` to `OPSCREW_AGENT_URL`, speaking ADR 0036 protocol v1).
  - Instead of a Docker socket proxy, it uses a **dedicated read-only `ServiceAccount` + `Role`** in the same namespace with ONLY `get`/`list`/`watch` on `pods`, `deployments`, `replicasets`, `jobs`, `cronjobs`, `horizontalpodautoscalers`, `events`, and `get` on `pods/log` — **explicitly NO permission on `secrets`!**
  - **Design trade-off to settle in `plan.md`:** On VPS/Portainer (ADR 0036), the agent loads `app.env` to redact exact secret values before sending logs. On Kubernetes, withholding `get secrets` from `opscrew-agent` is much stronger least-privilege, meaning the agent relies on pattern-based redaction (unless the user opts in or a non-secret redaction strategy is chosen).

---

## R6 — Constitution Principle X Amendment (Exact Text & Required Changes)

### R6.1 Current Verbatim Text in `.specify/memory/constitution.md` (Version `1.17.1`)

**Principle X (lines 189–196) — verbatim:**
```markdown
### X. Simplicity and Lean Dependencies

- Prefer Node.js built-ins and small, well-maintained libraries; every new runtime dependency is
  justified in the feature's plan.
- External scanners (gitleaks, OSV-Scanner, Trivy, Conftest) are optional enhancers; built-in
  checks provide a useful baseline without them.
- YAGNI: no Kubernetes, multi-region or service mesh in v1. Start with the simplest topology that
  meets the user's stated requirements.
```

**Companion touchpoints in Constitution `1.17.1`:**
- **Principle I, bullet 2 (lines 15–22):** enumerates every hash-bound mutation adapter (*"the IaC engine (or, for changes to a server the user already owns, OpsCrew's host adapter; for changes in a Portainer the user already runs, OpsCrew's Portainer adapter; ...)"*). Adding Kubernetes should list **OpsCrew's Kubernetes adapter** here (precedent: ADR 0011 in `1.3.0`, ADR 0012 in `1.4.0`).
- **Technology and Security Constraints — Provider order (lines 212–218):** lists supported hosting targets; may add *"and Kubernetes clusters the user already runs (in one namespace, through the Kubernetes API)"*.

### R6.2 Exact Conflict with Feature `111`

Principle X's third bullet contains a categorical v1 prohibition: **"no Kubernetes, multi-region or service mesh in v1."** Because the Governance section states *"This constitution supersedes other practices in the repository"* and *"Every reviewer pass checks constitution compliance"*, feature `111` **cannot be implemented** until Principle X is amended via a pull request approved by **Mihailo (the founder)**.

Under Governance's versioning rule (*"MAJOR: principle removed or redefined; MINOR: principle or section added or materially expanded; PATCH: clarification"*), narrowing Principle X's YAGNI exclusion to allow deploying apps into an existing user-run cluster (while keeping cluster creation, cluster-wide operators, multi-region, and service meshes out) is a **MINOR** bump (`1.18.0`) — or **MAJOR** (`2.0.0`) if Mihailo treats lifting an explicit v1 exclusion as redefining Principle X.

### R6.3 Proposed Amendment Scope (Draft for Mihailo's Approval — NOT Final)

> **Important:** The final wording MUST be reviewed and approved by **Mihailo** before feature `111` is built.

**Proposed replacement for Principle X, bullet 3:**
```markdown
- YAGNI: start with the simplest topology that meets the user's stated requirements; no
  multi-region or service mesh in v1. OpsCrew MAY deploy an application into a Kubernetes cluster
  the user already runs, confined to a single namespace of the app's own, using least-privilege
  namespace-scoped RBAC and a hash-approved manifest plan (Principle I). OpsCrew MUST NOT create,
  upgrade or manage Kubernetes clusters, request cluster-wide permissions (`ClusterRole` /
  `cluster-admin`), or install cluster-wide operators, CRDs, Argo CD or Flux.
```

**Proposed companion addition to Principle I, bullet 2 (parenthetical adapter list):**
```markdown
; for changes in a namespace of a Kubernetes cluster the user already runs, OpsCrew's Kubernetes
adapter
```

---

## Consolidated Unconfirmed / Needs Verification Table

Every item below was **not** explicitly confirmed in the official documentation pages fetched on `2026-12-27` and MUST be verified against official docs or live cluster tests before/during `spec.md` and `plan.md`:

| # | Area | Item Marked `UNVERIFIED` | Why It Matters | How to Verify |
|---|---|---|---|---|
| 1 | **R1.5 (EKS)** | Exact `aws eks create-access-entry` / `associate-access-policy` `accessScope` syntax for single-namespace scoping | Needed for EKS least-privilege setup guide & CI OIDC instructions | Read AWS CLI / EKS `associate-access-policy` official API reference |
| 2 | **R1.5 (AKS)** | Exact Azure RBAC for Kubernetes role-assignment `--scope` syntax for a single namespace (vs native Kubernetes `RoleBinding`) | Needed for AKS least-privilege setup guide | Read Microsoft Learn `aks/manage-azure-rbac` official page |
| 3 | **R1.5 (DOKS)** | Whether DOKS cluster SSO/OIDC supports GitHub Actions OIDC tokens directly for headless CI auth | Decides whether DOKS CI can be keyless or requires a namespace-scoped SA token | Read DigitalOcean Kubernetes SSO OIDC official docs + live DOKS test |
| 4 | **R1.5 (k3s)** | Exact k3s `--kube-apiserver-arg` OIDC flags for trusting GitHub/GitLab OIDC JWTs | Optional keyless CI path for k3s users | Read `docs.k3s.io/cli/server` & Kubernetes OIDC authenticator docs |
| 5 | **R3.2 (Argo CD)** | Exact `metadata.managedFields[].manager` string written by Argo CD under **client-side apply** (default when `ServerSideApply=true` is NOT set) across Argo CD 2.x/3.x (e.g. `argocd-application-controller` vs `argocd-controller`) | Ensures `managedFields` check catches non-SSA Argo CD even if tracking annotations were stripped | Inspect `argoproj/argo-cd` gitops-engine `pkg/utils/kube` or test against live Argo CD |
| 6 | **R4.2 (GKE, AKS, DOKS)** | Whether `metrics-server` (`metrics.k8s.io/v1beta1`) is pre-installed and enabled by default on all GKE (Standard & Autopilot), AKS, and DOKS clusters | Determines accurate user guidance in `design` (runtime probe still catches absence regardless) | Verify cluster-specific official add-on docs or live cluster check |
| 7 | **R5.1 (Logs)** | `timestamps=true` query parameter on `GET /api/v1/namespaces/{ns}/pods/{name}/log` (not captured in our extracted snippet, though standard in Pod v1 API) | Needed to align RFC 3339 timestamps with ADR 0036 `log` messages | Check full query-parameter table on `kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/` |
| 8 | **R5.2 (Status)** | Exact kubelet `ContainerStateWaiting.reason` / `ContainerStateTerminated.reason` enum values (`ImagePullBackOff`, `ErrImagePull`, `OOMKilled`, `CreateContainerConfigError`) | Used for plain-English failure diagnosis in `opscrew status` | Verify in official `kubernetes/kubernetes` kubelet status constants |
| 9 | **R5.6 (CNI)** | Default `NetworkPolicy` enforcement status on newly created EKS, GKE, and AKS clusters (varies by VPC CNI / Dataplane V2 / Azure CNI options) | Determines whether OpsCrew should emit `NetworkPolicy` by default or opt-in with CNI warning | Verify EKS VPC CNI, GKE Dataplane V2, and AKS Cilium official docs |
| 10 | **R2.2 (Client)** | Node.js `fetch` / `undici` TLS custom CA + client certificate (`mTLS` for k3s/client-cert kubeconfigs) + `ExecCredential` (`client.authentication.k8s.io/v1` / `v1beta1`) support without adding heavy `@kubernetes/client-node` dependency | Directly impacts Constitution X ("Simplicity and Lean Dependencies") | Prototype in Node.js 22+ `https`/`tls` (or evaluate minimal zero-dep REST client vs `@kubernetes/client-node`) during `plan.md` |

---

## Official Sources Register (All Read `2026-12-27`)

### Kubernetes Official Documentation
- RBAC Authorization: `https://kubernetes.io/docs/reference/access-authn-authz/rbac/` (read `2026-12-27`)
- Authorization Overview: `https://kubernetes.io/docs/reference/access-authn-authz/authorization/` (read `2026-12-27`)
- `SelfSubjectAccessReview` v1 API Reference: `https://kubernetes.io/docs/reference/kubernetes-api/definitions/self-subject-access-review-v1-authorization/` (read `2026-12-27`)
- Service Accounts (including v1.24–1.27 `LegacyServiceAccountTokenNoAutoGeneration` & `TokenRequest` API): `https://kubernetes.io/docs/concepts/security/service-accounts/` (read `2026-12-27`)
- `kubectl create token`: `https://kubernetes.io/docs/reference/kubectl/generated/kubectl_create/kubectl_create_token/` (read `2026-12-27`)
- Server-Side Apply: `https://kubernetes.io/docs/reference/using-api/server-side-apply/` (read `2026-12-27`)
- Kubernetes API Concepts (`dryRun=All`, `application/apply-patch+yaml`): `https://kubernetes.io/docs/reference/using-api/api-concepts/` (read `2026-12-27`)
- `kubectl diff`: `https://kubernetes.io/docs/reference/kubectl/generated/kubectl_diff/` (read `2026-12-27`)
- `kubectl apply` (`--prune` Alpha disclaimer): `https://kubernetes.io/docs/reference/kubectl/generated/kubectl_apply/` (read `2026-12-27`)
- Recommended Labels (`app.kubernetes.io/*`): `https://kubernetes.io/docs/concepts/overview/working-with-objects/common-labels/` (read `2026-12-27`)
- Horizontal Pod Autoscaling (`autoscaling/v2`, `metrics.k8s.io/v1beta1`, `behavior`, `spec.replicas`, `resources.requests`): `https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/` (read `2026-12-27`)
- HPA Walkthrough: `https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale-walkthrough/` (read `2026-12-27`)
- Deployments (`Available`, `Progressing`, `ReplicaFailure`, `revisionHistoryLimit`, `rollout undo`): `https://kubernetes.io/docs/concepts/workloads/controllers/deployment/` (read `2026-12-27`)
- Jobs (`backoffLimit`, `activeDeadlineSeconds`, `ttlSecondsAfterFinished`): `https://kubernetes.io/docs/concepts/workloads/controllers/job/` (read `2026-12-27`)
- CronJobs (`concurrencyPolicy`, `timeZone`, `startingDeadlineSeconds`, `successfulJobsHistoryLimit`): `https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/` (read `2026-12-27`)
- Pod v1 API Reference (`/log` subresource query parameters): `https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/` (read `2026-12-27`)
- Debug Running Pods (`CrashLoopBackOff`): `https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/` (read `2026-12-27`)
- Secrets (mounted volume sync, `subPath` caveat): `https://kubernetes.io/docs/concepts/configuration/secret/` (read `2026-12-27`)
- Distribute Credentials Securely Using Secrets (env vars not updated without Pod restart): `https://kubernetes.io/docs/tasks/inject-data-application/distribute-credentials-secure/` (read `2026-12-27`)
- Ingress: `https://kubernetes.io/docs/concepts/services-networking/ingress/` (read `2026-12-27`)
- Gateway API: `https://kubernetes.io/docs/concepts/services-networking/gateway/` (read `2026-12-27`)
- Network Policies: `https://kubernetes.io/docs/concepts/services-networking/network-policies/` (read `2026-12-27`)
- Disruptions & PodDisruptionBudget: `https://kubernetes.io/docs/concepts/workloads/pods/disruptions/` and `https://kubernetes.io/docs/tasks/run-application/configure-pdb/` (read `2026-12-27`)

### Argo CD & Flux CD Official Documentation and Upstream Source
- Argo CD Resource Tracking: `https://argo-cd.readthedocs.io/en/stable/user-guide/resource_tracking/` (read `2026-12-27`)
- Argo CD Sync Options (`ServerSideApply=true`, `argocd-controller`): `https://argo-cd.readthedocs.io/en/stable/user-guide/sync-options/` (read `2026-12-27`)
- Argo CD Applications in Any Namespace: `https://argo-cd.readthedocs.io/en/stable/operator-manual/app-any-namespace/` (read `2026-12-27`)
- Argo CD Upstream Constants (`common/common.go`): `https://raw.githubusercontent.com/argoproj/argo-cd/master/common/common.go` (read `2026-12-27`)
- Argo CD Operator Upstream Keys (`argocd.argoproj.io/managed-by`): `https://raw.githubusercontent.com/argoproj-labs/argocd-operator/master/common/keys.go` (read `2026-12-27`)
- Flux Kustomizations: `https://fluxcd.io/flux/components/kustomize/kustomizations/` (read `2026-12-27`)
- Flux HelmReleases: `https://fluxcd.io/flux/components/helm/helmreleases/` (read `2026-12-27`)
- Flux `kustomize-controller` upstream (`main.go`, `kustomization_controller.go`, `groupversion_info.go`): `https://raw.githubusercontent.com/fluxcd/kustomize-controller/main/main.go`, `https://raw.githubusercontent.com/fluxcd/kustomize-controller/main/internal/controller/kustomization_controller.go`, `https://raw.githubusercontent.com/fluxcd/kustomize-controller/main/api/v1/groupversion_info.go` (read `2026-12-27`)
- Flux `pkg/ssa` upstream (`owner.go`, `manager.go`): `https://raw.githubusercontent.com/fluxcd/pkg/main/ssa/owner.go`, `https://raw.githubusercontent.com/fluxcd/pkg/main/ssa/manager.go` (read `2026-12-27`)
- Flux `helm-controller` upstream (`main.go`, `build.go`, `common_renderer.go`, `groupversion_info.go`): `https://raw.githubusercontent.com/fluxcd/helm-controller/main/main.go`, `https://raw.githubusercontent.com/fluxcd/helm-controller/main/internal/postrender/build.go`, `https://raw.githubusercontent.com/fluxcd/helm-controller/main/internal/postrender/common_renderer.go`, `https://raw.githubusercontent.com/fluxcd/helm-controller/main/api/v2/groupversion_info.go` (read `2026-12-27`)

### Cluster Provider & IaC Provider Official Documentation
- Amazon EKS kubeconfig / `aws eks get-token`: `https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html` (read `2026-12-27`)
- Amazon EKS Access Entries: `https://docs.aws.amazon.com/eks/latest/userguide/access-entries.html` (read `2026-12-27`)
- Amazon EKS AWS Load Balancer Controller: `https://docs.aws.amazon.com/eks/latest/userguide/aws-load-balancer-controller.html` (read `2026-12-27`)
- Amazon EKS Metrics Server: `https://docs.aws.amazon.com/eks/latest/userguide/metrics-server.html` (read `2026-12-27`)
- Google GKE Cluster Access (`gke-gcloud-auth-plugin`): `https://docs.cloud.google.com/kubernetes-engine/docs/how-to/cluster-access-for-kubectl?hl=en` (read `2026-12-27`)
- Google GKE Ingress: `https://docs.cloud.google.com/kubernetes-engine/docs/concepts/ingress` (read `2026-12-27`)
- Google GKE Horizontal Pod Autoscaling: `https://docs.cloud.google.com/kubernetes-engine/docs/concepts/horizontalpodautoscaler?hl=en` (read `2026-12-27`)
- Azure AKS `kubelogin` Authentication: `https://learn.microsoft.com/en-us/azure/aks/kubelogin-authentication` (read `2026-12-27`)
- Azure AKS Application Routing Add-on (including March 2026 Ingress NGINX retirement notice): `https://learn.microsoft.com/en-us/azure/aks/app-routing` (read `2026-12-27`)
- Azure AKS Scaling Concepts: `https://learn.microsoft.com/en-us/azure/aks/concepts-scale` (read `2026-12-27`)
- DigitalOcean DOKS Connect to Cluster: `https://docs.digitalocean.com/products/kubernetes/how-to/connect-to-cluster/` (read `2026-12-27`)
- DigitalOcean DOKS Features (Cilium, Gateway API >= 1.33, metrics-server): `https://docs.digitalocean.com/products/kubernetes/details/features/` (read `2026-12-27`)
- DigitalOcean DOKS Load Balancers: `https://docs.digitalocean.com/products/kubernetes/how-to/add-load-balancers/` (read `2026-12-27`)
- k3s Cluster Access (`k3s.yaml` / `system:masters` warning): `https://docs.k3s.io/cluster-access` (read `2026-12-27`)
- k3s Networking Services (Traefik, ServiceLB, embedded `kube-router` NetworkPolicy): `https://docs.k3s.io/networking/networking-services` (read `2026-12-27`)
- k3s Packaged Components (`metrics-server`, `traefik`, `servicelb`): `https://docs.k3s.io/installation/packaged-components` (read `2026-12-27`)
- HashiCorp Terraform Kubernetes Provider `kubernetes_manifest` resource docs: `https://raw.githubusercontent.com/hashicorp/terraform-provider-kubernetes/main/docs/resources/manifest.md` (read `2026-12-27`)

### OpsCrew Internal Sources (Repository Commit `dcd800607`)
- `.specify/memory/constitution.md` (Version `1.17.1`)
- `specs/roadmap.md` (`111` entry)
- `docs/adr/0011-own-servers.md`, `docs/adr/0012-portainer-target.md`, `docs/adr/0036-server-agent.md`, `docs/adr/0042-scaling-controllers.md`, `docs/adr/0045-swarm-host-plan.md`
- `packages/contracts/src/connector.ts`, `packages/contracts/src/safety.ts`, `packages/connectors/portainer/src/plan.ts`, `packages/plan-schema/src/enums.ts`, `packages/agents/src/clouds/index.ts`
