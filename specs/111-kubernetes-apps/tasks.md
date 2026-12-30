# Tasks: 111 Apps in a Kubernetes Cluster the User Already Runs (First Step)

- **Feature:** `111` (release `0.2.18`)
- **Spec:** [spec.md](spec.md)
- **Plan:** [plan.md](plan.md)
- **Research:** [research.md](research.md)

---

## Wave 1 — Contracts, Plan Schema & ADR (Shared Files — Own PR First)

- [x] **T11101** *(shared)* Write `docs/adr/0046-kubernetes-target.md`, add `"kubernetes"` to `ProviderId` (`packages/contracts/src/connector.ts`), add `"k8s-apply"` to `APPROVAL_KINDS` (`packages/contracts/src/safety.ts`), and wire `"k8s-apply"` across approval/report/MCP helpers.
  - **Owns:** `docs/adr/0046-kubernetes-target.md`, `packages/contracts/src/connector.ts`, `packages/contracts/src/safety.ts`, `packages/contracts/src/index.ts`, `packages/core/src/approvals.ts`, `packages/cli/src/approval.ts`, `packages/cli/src/report.ts`, `packages/mcp-server/src/tools/deploy.ts`, `packages/agents/src/destroy/__fixtures__/confirm.ts`
  - **Accept:** `"kubernetes"` is a `ProviderId` and NOT a `VpsProviderId`; `"k8s-apply"` is in `APPROVAL_KINDS` and wired cleanly across core/CLI/MCP/test approval helpers; existing tests pass.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/core --filter=@opscrew/mcp-server --filter=opscrew --filter=@opscrew/agents`

- [x] **T11102** *(shared)* Add Kubernetes target schema (`DeployProviderSchema` and `DeployTargetSchema`) and cross-field rules (`FR-11101`) in `@opscrew/plan-schema`, regenerate JSON schemas, and update `game-server.test.ts`.
  - **Owns:** `packages/plan-schema/src/enums.ts`, `packages/plan-schema/src/kubernetes.ts`, `packages/plan-schema/src/kubernetes.test.ts`, `packages/plan-schema/src/plan.ts`, `packages/plan-schema/src/index.ts`, `packages/plan-schema/src/game-server.test.ts`, `packages/plan-schema/schemas/plan.schema.json`
  - **Accept:** Valid Kubernetes plans (EKS/GKE/AKS/DOKS/k3s, Ingress/tunnel, workers, CronJobs, releaseCommand, HPA bounds) parse cleanly; in-cluster databases, VPS/host-only fields (`dataEncryption`, `servers`, `network`, `deploy.snapshots`, `snapshots`, `scaling.*` non-HPA, `tuning`, `adminPorts`, `gameServer`, `mailServer`, `gitea`, `headscale`, `portainer`, `companions`, `storage`), and invalid HPA bounds are refused with plain-English messages; `gen:schemas` has zero diff; `game-server.test.ts` passes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`

---

## Wave 2 — `@opscrew/connector-kubernetes` (Typed SSA Adapter, RBAC, GitOps, Plan/Apply)

- [x] **T11103** *(shared workspace registration)* Scaffold `packages/connectors/kubernetes` (`@opscrew/connector-kubernetes`) with zero new third-party dependencies, kubeconfig/env loader, CA-fingerprint pinning (`clusterCaSha256`), `ExecCredential` support, and injectable `K8sTransport`.
  - **Owns:** `packages/connectors/kubernetes/package.json`, `packages/connectors/kubernetes/tsconfig.json`, `packages/connectors/kubernetes/vitest.config.ts`, `packages/connectors/kubernetes/src/{index,types,transport,kubeconfig}.ts`, `packages/connectors/kubernetes/src/{transport,kubeconfig}.test.ts`, `pnpm-lock.yaml`, `tsconfig.json` (workspace references only)
  - **Accept:** Loads bearer, mTLS, and `ExecCredential` (`v1`/`v1beta1`, executed via `execFile` with no shell, minimal allowlisted env, timeout, and redacted output) configs; computes `clusterCaSha256`; refuses `insecure-skip-tls-verify: true`; never logs tokens/certs; all tests run offline via injected fakes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-kubernetes`

- [x] **T11104** Implement namespace RBAC bootstrap renderer (`bootstrap-rbac.yaml`) and `SelfSubjectAccessReview` pre-flight + over-privilege refusal (`FR-11102`, `SC-11103`).
  - **Owns:** `packages/connectors/kubernetes/src/rbac.ts`, `packages/connectors/kubernetes/src/rbac.test.ts`
  - **Accept:** Rendered `Role` grants only R1.2 minimal verbs and NEVER `roles`/`rolebindings`/`serviceaccounts`/`serviceaccounts/token`; `checkNamespaceRbac` fails fast naming exact missing verbs and **refuses** cluster-wide over-privileged credentials (`namespace: ""`, `cluster-admin`, `system:masters`) in every mode (local and CI).
  - **Verify:** `pnpm --filter @opscrew/connector-kubernetes exec vitest run src/rbac.test.ts`

- [x] **T11105** Implement Argo CD and Flux CD namespace detector (`FR-11103`, `SC-11102`).
  - **Owns:** `packages/connectors/kubernetes/src/gitops.ts`, `packages/connectors/kubernetes/src/gitops.test.ts`
  - **Accept:** Detects Argo CD (`argocd.argoproj.io/tracking-id`, `managed-by: argocd.argoproj.io`, `argocd.argoproj.io/*`, `argocd-controller`/`argocd-application-controller` managedFields) and Flux CD (`kustomize.toolkit.fluxcd.io/*`, `helm.toolkit.fluxcd.io/*`, `kustomize-controller`/`helm-controller`/`flux-client-side-apply` managedFields & events); does NOT false-positive on `app.kubernetes.io/instance` alone.
  - **Verify:** `pnpm --filter @opscrew/connector-kubernetes exec vitest run src/gitops.test.ts`

- [x] **T11106** Implement `K8sPlan`, `k8sPlanHash`, keyed HMAC-SHA-256 secret fingerprints, SSA `dryRun=All` planner (`planK8s`), `metrics.k8s.io/v1beta1` probe, and hash-bound executor (`applyK8s`) with release `Job` gating and namespace-only pruning (`FR-11104`, `FR-11105`, `SC-11101`, `SC-11104`, `SC-11105`).
  - **Owns:** `packages/connectors/kubernetes/src/{plan,hash,apply,release-job,observe}.ts`, `packages/connectors/kubernetes/src/{plan,apply,release-job}.test.ts`
  - **Accept:** Refuses mismatched `approvedHash`, mismatched `clusterServer`/`clusterCaSha256`/`namespace`, GitOps presence, or unapproved `prune[]`/`destroy`; release `Job` failure halts before patching any `Deployment`/`CronJob` and returns redacted logs; zero plaintext secrets in `K8sPlan` or audit data; tests verify `opscrew` ↔ `opscrew-ci` SSA handoff (routine `planK8s` preserves live `opscrew-ci`-owned `containers[].image` without `409 Conflict`, and `rollback` reclaims `containers[].image` with `force=true`).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-kubernetes`

---

## Wave 3 — Manifest & CI/CD Workflow Rendering (`packages/iac-templates`)

- [x] **T11107** Implement deterministic Kubernetes manifest renderer (`Deployment` for web & workers, `Service`, `Ingress` / `cloudflared` tunnel, `CronJob`, release `Job`, `HPA`, `PDB`, `NetworkPolicy`) and exhaustive `plan-fields.test.ts` in `packages/iac-templates/src/kubernetes/` (`FR-11105`, `FR-11106`, `FR-11107`, `FR-11108`).
  - **Owns:** `packages/iac-templates/src/kubernetes/{index,workloads,ingress,hpa,network,release}.ts`, `packages/iac-templates/src/kubernetes/{render,plan-fields}.test.ts`, `packages/iac-templates/src/index.ts`
  - **Accept:** Omits `Deployment.spec.replicas` when HPA is active; enforces `resources.requests` on every HPA-targeted container; never hardcodes `ingressClassName: nginx`; `single: true` workers use `Recreate` + `replicas: 1`; `CronJob` uses `Etc/UTC` + `Forbid`; zero plaintext secrets or secret-derived hashes in committed YAML; `kubernetes/plan-fields.test.ts` classifies every plan field; zero snapshot diff on non-Kubernetes plans.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/kubernetes/render.test.ts src/kubernetes/plan-fields.test.ts`

- [x] **T11108** Render GitHub Actions and GitLab CI deploy & rollback workflows for Kubernetes targets (`FR-11110`).
  - **Owns:** `packages/iac-templates/src/workflow/kubernetes.ts`, `packages/iac-templates/src/workflow/kubernetes.test.ts`, `packages/iac-templates/src/workflow/index.ts`, `packages/iac-templates/src/workflow/gitlab.ts`
  - **Accept:** OIDC auth for EKS/GKE/AKS and namespace-scoped SA token auth for DOKS/k3s; invokes OpsCrew's adapter (no `kubectl`) to re-check RBAC/GitOps, run the release `Job` to completion, and update only `containers[].image` under dedicated `fieldManager=opscrew-ci&force=true` (never pruning, never wiping `fieldManager=opscrew`-owned fields); includes a unit test verifying probes, `resources`, `securityContext`, `envFrom`, and `opscrew.dev/secret-hash` are preserved across a CI image update; never references admin kubeconfigs; existing workflow snapshots unchanged (`FR-11112`).
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/kubernetes.test.ts`

---

## Wave 4 — Agent Orchestration, CLI & MCP Wiring (`packages/agents`, `packages/cli`, `packages/mcp-server`)

- [x] **T11109** Wire `provision` for Kubernetes targets (`k8s-apply` approval, external infra + `k8s-apply` two-approval flow, `opscrew/k8s/bootstrap-rbac.yaml`, etcd encryption & credential-scope disclosure) and update `approvals-shown.test.ts`.
  - **Owns:** `packages/agents/src/design/kubernetes.ts`, `packages/agents/src/provision/kubernetes.ts`, `packages/agents/src/provision/{run,plan-only}.ts`, `packages/agents/src/provision/kubernetes.test.ts`, `packages/agents/src/provision/approvals-shown.test.ts`
  - **Accept:** `provision` refuses GitOps-managed namespaces, over-privileged credentials, and unapproved hashes, supports `--plan-only` and `--approve <hash>`, handles external DB/DNS alongside `k8s-apply`; `approvals-shown.test.ts` passes.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/provision/kubernetes.test.ts src/provision/approvals-shown.test.ts`
  - **Correction (2026-12-30):** this task built design's option and bootstrap file as functions only a test called. `opscrew interview` and `opscrew design` reach them since T11115. The deploy workflow, DNS and the tunnel came with T11116 and T11117.

- [x] **T11110** Implement `status`, `logs`, and `drift` for Kubernetes targets (`FR-11109`).
  - **Owns:** `packages/agents/src/status/kubernetes.ts`, `packages/agents/src/logs/kubernetes.ts`, `packages/agents/src/drift/kubernetes.ts`, `packages/agents/src/status/run.ts`, `packages/agents/src/logs/{index,targets,read}.ts`, `packages/agents/src/drift/run.ts`, `packages/agents/src/kubernetes/ops.test.ts`
  - **Accept:** `status` reports Deployments, Pod waiting/terminated reasons, HPA, CronJobs, and Warning events; `logs` supports `--previous`, `--follow`, `--tail`, `--since`, and redacts secrets; `drift` uses SSA `dryRun=All` ignoring `spec.replicas` on HPA Deployments, `opscrew-ci`-owned `containers[].image` digest updates (tested so CI deploys never trigger false drift conflicts), and plaintext `Secret.data`.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/kubernetes/ops.test.ts`

- [x] **T11111** Implement `rollback`, `rotate`, and `destroy` for Kubernetes targets (`FR-11109`).
  - **Owns:** `packages/agents/src/rollback/kubernetes.ts`, `packages/agents/src/rotate/kubernetes.ts`, `packages/agents/src/destroy/kubernetes.ts`, `packages/agents/src/rollback/run.ts`, `packages/agents/src/rotate/plan.ts`, `packages/agents/src/destroy/run.ts`, `packages/agents/src/kubernetes/mutations.test.ts`
  - **Accept:** `rollback` re-applies pinned digest via `k8s-apply` and warns about external DB migrations; `rotate` updates Secrets in memory and bumps the keyed `opscrew.dev/secret-hash` annotation to trigger `RollingUpdate`; `destroy` deletes only OpsCrew-labeled resources under `allowDestroy` + typed confirmation and NEVER deletes the `Namespace`.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/kubernetes/mutations.test.ts`

- [x] **T11112** Wire CLI (`packages/cli`) and MCP (`packages/mcp-server`) entry points and add real CLI/MCP tests covering `design`, `provision --plan-only`, `status`, `logs`, `drift`, `rollback`, `rotate`, and `destroy` (`SC-11106`).
  - **Owns:** `packages/cli/src/commands/{provision,status,logs,drift,rollback,rotate,destroy}.ts`, `packages/cli/src/commands/kubernetes.test.ts`, `packages/mcp-server/src/tools/{deploy,status,logs}.ts`, `packages/mcp-server/src/tools/kubernetes.test.ts`
  - **Accept:** Every CLI command routes Kubernetes plans cleanly without falling through to VPS/SSH paths; MCP read-only tools (`opscrew_status`, `opscrew_logs`) support Kubernetes and `opscrew_plan`/`opscrew_apply` either wire `k8s-apply` or refuse cleanly with a pointer to `opscrew provision`; `named-hosts.test.ts` and `shared-prose.test.ts` pass.
  - **Verify:** `pnpm --filter opscrew exec vitest run src/commands/kubernetes.test.ts src/named-hosts.test.ts src/shared-prose.test.ts && pnpm --filter @opscrew/mcp-server exec vitest run src/tools/kubernetes.test.ts`

---

## Wave 5 — Documentation & Verification

- [x] **T11113** Write `docs/guide/kubernetes.md` and update `docs/e2e-coverage.md` and `AGENTS.md` (with lead sign-off if needed) (`FR-11111`).
  - **Owns:** `docs/guide/kubernetes.md`, `docs/e2e-coverage.md`, `AGENTS.md`
  - **Accept:** Covers EKS, GKE, AKS, DOKS, and k3s setup, one-time `bootstrap-rbac.yaml`, Argo CD/Flux refusal, HPA + `metrics-server`, Ingress/TLS (noting Ingress NGINX retirement), etcd encryption disclosure, and day-to-day commands.
  - **Verify:** `pnpm lint && pnpm turbo run typecheck`

---

## Wave 6 — From the interview to a plan

- [x] **T11115** Offer the user's Kubernetes cluster in `interview`, `design`, `env add` and their MCP tools, as OpsCrew does for the user's own Portainer.
  - **Owns:** `packages/agents/src/interview/kubernetes.ts`, `packages/agents/src/kubernetes/record.ts`, `packages/agents/src/design/{kubernetes,run,plan,strategy,snapshots}.ts`, `packages/agents/src/environments/{add,list}.ts`, `packages/connectors/kubernetes/src/kubeconfig.ts`, `packages/cli/src/commands/{interview,design,env}.ts`, `packages/mcp-server/src/tools/{interview,design}.ts`, `plugin/skills/opscrew-deploy/**`, `docs/guide/kubernetes.md`
  - **Accept:** the interview lists the kubeconfig's contexts and records the context and namespace on this computer only; design reads the cluster without changing it, offers one unpriced option with its limits, writes a valid plan and `bootstrap-rbac.yaml`, and stops for a GitOps-managed namespace, a login over the whole cluster (writing only the bootstrap file), data on disk and services OpsCrew would run; a live deployment isn't moved to or from the cluster; one CLI test goes from `interview` to `destroy` on fakes.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/interview/kubernetes.test.ts src/design/kubernetes.test.ts && pnpm --filter opscrew exec vitest run src/commands/kubernetes.test.ts && pnpm --filter @opscrew/mcp-server exec vitest run src/tools/kubernetes.test.ts`

- [x] **T11116** Have `provision` open the pull request with the deploy workflow T11108 renders, and store the `OPSCREW_K8S_*` secrets it reads, so a push builds and deploys the app.
  - **Accept:** the first image is built by that workflow, not by hand; each stored secret is listed before approval; `imagePullSecrets` is set for a private registry.
  - **As built:** GitHub Actions and GitLab CI; another Git host is refused before anything changes. The workflow's login is a token that reaches the namespace alone, or on EKS, GKE and AKS an OIDC identity the user makes. Until the first image exists the pods wait and no release Job runs; merging the pull request builds it, runs the Job and starts them. The cron jobs are created suspended and the first deploy starts them: a job made before the image exists would wait for an hour and hold back every later run. The pull login is the Secret `<app>-registry`: a GitHub classic token with only `read:packages` (GitHub can't limit it to one package) or a GitLab deploy token with only `read_registry`. `opscrew workflows check` and `update` work for a cluster. Promotion into or out of a cluster is refused early (`design`, `env add`, `env set`, `provision`), so its workflow has no promotion inputs; what stays of them serves a rollback. On GitHub a `rollback` pauses the pushes' deploys until `rollback --resume`, as on other targets; GitLab has no such pause. The recovery copy has `kubernetes-env.key` and the cluster's records, and `drift` works without them.
  - **Faults of #735's manifests fixed here,** each run on a real k3s by `packages/cli/test/e2e/kubernetes.test.ts`: a named `USER` with `runAsNonRoot` and no `runAsUser`, no `PORT`, probes without the app's `Host`, workers and cron commands that replaced the image's entrypoint, and route cron jobs that sent neither `CRON_SECRET` nor the app's `Host`.

- [x] **T11117** Create the Cloudflare DNS record or tunnel of an app in a cluster under `iac-apply`, instead of asking the user for them.
  - **As built:** the tunnel comes before the cluster's plan (its connector needs the token), the record after it (it needs the Ingress controller's address, or `OPSCREW_INGRESS_ADDRESS`). The token goes from the state into a Secret only. A record of the user's own at the hostname stops the run. With another DNS provider, provision prints the record to add.

- [x] **T11118** Run the scheduled check for an app in a cluster, and support apps without a web process there.
  - **As built:** the check asks a web app's hostnames, and for an app with workers, cron jobs or no web process a job of its own reads the pods and the cron jobs' last runs (`opscrew k8s check`) with the workflow's login. It can't read them in a named environment whose secrets live in a GitHub environment: scheduled runs use the default branch. An app without a web process gets no Service, Ingress or opening in the NetworkPolicy, and no domain, tunnel or HPA on requests.

---

## Later, After Release

- [ ] **T11114** *(live, founder)* Live verification against a real k3s cluster (and optionally EKS/GKE/AKS/DOKS) testing `bootstrap-rbac.yaml`, `SelfSubjectAccessReview`, release `Job` gating, HPA scaling, `logs`, `drift`, `rotate`, `rollback`, and `destroy`, recorded in `docs/e2e-coverage.md`.
