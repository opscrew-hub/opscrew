# Deploying to a Kubernetes cluster you already run

OpsCrew can deploy containerized apps into a single namespace of a Kubernetes cluster you already
operate, using Server-Side Apply plans approved by their SHA-256 hash (ADR 0046).

OpsCrew never creates, upgrades, or deletes the Kubernetes cluster itself and never deletes the
`Namespace`. External databases and managed storage stay outside the cluster and connect over
environment variables stored in Kubernetes `Secret` objects.

## What OpsCrew does there, and what stays yours

| OpsCrew | You |
|---|---|
| Asks for the kubeconfig context and the namespace, and plans the app there | Run the cluster, its Ingress controller and its nodes |
| Writes the file that creates its own restricted login | Apply that file once with your administrator login |
| Deploys the app, its workers, cron jobs and release command from an image you name | Build each release's image, push it to a registry and pass its digest to `opscrew provision --image` |
| Creates the Ingress, or runs the connector of a Cloudflare Tunnel | Create the DNS record, the TLS certificate, or the tunnel |
| Stores the app's settings and secrets in the namespace | Provide a hosted database, or one you already run |

Not built yet for a cluster: a pipeline that builds and deploys each push (`opscrew provision`
opens no pull request here), DNS records, creating the tunnel, the scheduled check, and apps without
a web process.

## Plan the app

```bash
npx opscrew interview
npx opscrew design
```

In the interview choose **A Kubernetes cluster you already run**. OpsCrew lists your kubeconfig's
contexts, then asks for:

- **the namespace** the app gets. Give the app one of its own;
- **what the cluster runs on**, which it guesses from the context;
- **how visitors reach the app**: your Ingress controller or, with a domain on Cloudflare, a
  Cloudflare Tunnel;
- **the Ingress class and TLS Secret**, if your cluster needs them.

The interview reads your kubeconfig but doesn't contact the cluster. The context's name and the
answers stay in `.opscrew/kubernetes.json` on this computer; OpsCrew never saves the login.

`opscrew design` then looks at the namespace, without changing anything, and offers one option with
no price. It writes `opscrew/plan.yaml` and `opscrew/k8s/bootstrap-rbac.yaml`. It stops, before
writing a plan, when:

- the namespace is managed by Argo CD or Flux CD;
- your login can change the whole cluster. It still writes `bootstrap-rbac.yaml`, so you can
  create the restricted login, give it to OpsCrew and run design again;
- the app keeps SQLite, uploaded files or volumes on disk, or you asked OpsCrew to run its database.

When the cluster can't be reached, design says so and plans anyway: `opscrew provision` checks all of
this again before it changes anything.

### Without questions

Put the answers in a file:

```yaml
# answers.yaml
provider: kubernetes
expectedMonthlyUsers: 1k-10k
domain: app.example.com
dnsProvider: other
kubernetes.context: my-cluster
kubernetes.namespace: shop
kubernetes.clusterKind: k3s # eks, gke, aks, doks, k3s or other
kubernetes.web: ingress # or tunnel, with the domain on Cloudflare
kubernetes.ingressClassName: traefik
```

```bash
npx opscrew interview --answers answers.yaml
npx opscrew design
```

Leave `kubernetes.context` out when `OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA` and
`OPSCREW_K8S_TOKEN` name the cluster: they win over the kubeconfig. Your AI assistant uses the same
answer names.

Another environment (`opscrew env add staging`) takes prod's context and namespace unless you answer
others, and gets its own names in the namespace.

## Requirements and minimum version

- **Kubernetes 1.27 or newer** (for stable Server-Side Apply, `autoscaling/v2`, and the restricted
  Pod Security baseline).
- **Single-namespace scope**: OpsCrew operates strictly inside the one namespace configured in
  `opscrew/plan.yaml` (`target.namespace`). Cluster-wide credentials (`cluster-admin`,
  `system:masters`, or cluster-wide wildcard permissions) are refused in every command.
- **No `kubectl` required at runtime**: OpsCrew talks directly to the Kubernetes API server over
  HTTPS with pinned CA verification. You only need `kubectl` once as a cluster administrator to
  apply `opscrew/k8s/bootstrap-rbac.yaml`, and to remove OpsCrew's login when no app is left.
- **No local database containers inside the cluster**: point your app at a managed or external
  database via `DATABASE_URL` or your app's environment variables.

## Supported clusters and credential setup

OpsCrew reads your local kubeconfig (honoring `KUBECONFIG` and `~/.kube/config`, including
`ExecCredential` plugins) or direct environment variables (`OPSCREW_K8S_SERVER`,
`OPSCREW_K8S_CA_DATA`, `OPSCREW_K8S_TOKEN`, and optional `OPSCREW_K8S_NAMESPACE`).

### One-time namespace RBAC bootstrap

`opscrew design` and `opscrew provision` write
`opscrew/k8s/bootstrap-rbac.yaml`. It creates a least-privilege `ServiceAccount`, `Role`, and
`RoleBinding` named `opscrew-deployer` scoped strictly to `target.namespace`.

Apply it once with your cluster-admin context before your first `opscrew provision`:

```bash
kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml
```

`opscrew destroy` leaves the namespace and this login in place. Every environment and app you deploy
to the namespace uses the same login, so remove it only when none of them is left. `destroy` prints
the command then, and names who still uses it otherwise:

```bash
kubectl -n <namespace> delete rolebinding,role,serviceaccount opscrew-deployer
```

Never run `kubectl delete -f` with `bootstrap-rbac.yaml`: the namespace is in that file, so this
deletes the namespace with every app, Secret and volume in it.

### Cluster-specific authentication

The CI logins below are for a pipeline of your own that runs `opscrew k8s ci-deploy`. OpsCrew doesn't
write that pipeline or store its secrets yet.

- **Amazon EKS** (`clusterKind: eks`): local CLI runs use your kubeconfig's `aws eks get-token`
  exec plugin; CI deploys authenticate via OIDC (`OPSCREW_AWS_DEPLOY_ROLE_ARN`,
  `OPSCREW_AWS_REGION`, `OPSCREW_EKS_CLUSTER_NAME`, `OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`)
  bound to the `opscrew-deployer` identity in your namespace.
- **Google GKE** (`clusterKind: gke`): local CLI runs use `gke-gcloud-auth-plugin`; CI deploys
  authenticate via Workload Identity Federation (`OPSCREW_GCP_WIF_PROVIDER`,
  `OPSCREW_GCP_DEPLOY_SA`, `OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`).
- **Azure AKS** (`clusterKind: aks`): local CLI runs use `kubelogin`; CI deploys authenticate via
  Entra ID OIDC (`OPSCREW_AZURE_CLIENT_ID`, `OPSCREW_AZURE_TENANT_ID`,
  `OPSCREW_AZURE_SUBSCRIPTION_ID`, `OPSCREW_K8S_SERVER`, `OPSCREW_K8S_CA_DATA`).
- **DigitalOcean DOKS** (`clusterKind: doks`) and **k3s / other clusters** (`clusterKind: k3s` or
  `other`): mint a time-bounded ServiceAccount token for `opscrew-deployer` and store it in
  `OPSCREW_K8S_TOKEN` (never in `.opscrew/kubernetes.<env>.json` or Git):

```bash
kubectl create token opscrew-deployer -n <namespace> --duration=2160h
```

> **Token lifetime caveat**: running `kubectl create token` without `--duration` defaults to
> roughly 1 hour on most clusters. OpsCrew inspects the JWT `exp` claim on every run and warns
> before the token expires. To renew it, mint a fresh token with the command above and update
> `OPSCREW_K8S_TOKEN` locally and in your CI environment.

## Argo CD and Flux CD conflict protection

OpsCrew refuses to plan or apply into a namespace where existing resources carry Argo CD
(`argocd.argoproj.io/*`) or Flux CD (`kustomize.toolkit.fluxcd.io/*`,
`helm.toolkit.fluxcd.io/*`) ownership markers. Two controllers reconciling the same namespace
would continuously overwrite each other.

**Empty-namespace caveat**: OpsCrew checks the live objects inside `target.namespace` (it never
requires cluster-wide permissions to list Argo CD `Application` or Flux `Kustomization` CRDs in
other namespaces). If the namespace is completely empty because your GitOps controller has not
synced yet, OpsCrew cannot see that external controller before first apply — choose a dedicated
namespace that is not managed by Argo CD or Flux.

## Autoscaling (HPA) and `metrics-server`

When `target.hpa` is configured, OpsCrew renders an `autoscaling/v2` `HorizontalPodAutoscaler`
and:

1. Probes `metrics.k8s.io/v1beta1` during `plan` and stops before any change if `metrics-server`
   is unavailable or unreachable in the cluster.
2. Requires explicit CPU and memory `resources.requests` on every scaled Deployment.
3. Omits `spec.replicas` from the Deployment manifest so Server-Side Apply never fights the HPA
   controller over replica counts.

## Ingress, TLS, tunnels, and NetworkPolicy

- **Ingress and TLS**: OpsCrew never hardcodes `ingressClassName: nginx` (Ingress NGINX was
  retired in March 2026). Set `target.ingressClassName` to the class installed on your cluster
  (for example `traefik`, `cilium`, `alb`, or `envoy-gateway`) and set `target.tlsSecretName`
  to your TLS Secret (for example managed by `cert-manager`).
- **DNS**: point your domain at your Ingress controller's address. OpsCrew creates no DNS record for a
  cluster. Without a domain it creates no Ingress, and the app answers only inside the cluster.
- **Cloudflare Tunnel**: if your cluster has no public Ingress, answer `tunnel`
  (`target.tunnel: cloudflare`) to deploy an in-namespace `cloudflared` Deployment alongside your
  app. Create the tunnel in Cloudflare yourself, route your hostname to `http://<app>-web:80`, and set
  its token in `OPSCREW_TUNNEL_TOKEN` when you run `opscrew provision`, which stores it in a managed
  Secret (`<app>-cloudflared-token`).
- **NetworkPolicy caveat**: OpsCrew renders a default-deny ingress `NetworkPolicy` by default
  (`target.networkPolicy: true`), allowing traffic only from your Ingress controller or
  in-namespace workloads. Enforcement depends on your cluster's CNI plugin (for example Cilium or
  Calico); clusters running a CNI that does not implement `NetworkPolicy` accept the object
  without enforcing it.

## Secrets and etcd encryption disclosure

- OpsCrew never writes plaintext Secret values or `opscrew.dev/secret-hash` to `opscrew/k8s/*.yaml`,
  `.opscrew/kubernetes.<env>.json`, plan files, logs, or audit entries.
- Secret values are read locally at provision or rotation time and sent directly to the Kubernetes
  API server in memory over TLS.
- **Encryption at rest in etcd is the cluster operator's responsibility.** Verify that your
  cluster encrypts Kubernetes `Secret` objects at rest in etcd (for example KMS envelope
  encryption or `EncryptionConfiguration` on self-managed clusters).

## Day-to-day commands

### Provision

Build the app's image for your nodes' CPU, push it, and pass its digest (or set it in
`OPSCREW_K8S_IMAGE`). Do the same for each release:

```bash
npx opscrew provision --image ghcr.io/you/app@sha256:<digest> --plan-only
npx opscrew provision --image ghcr.io/you/app@sha256:<digest> --approve <hash>
```

For a private registry, first add its pull secret to the namespace's `default` ServiceAccount.

OpsCrew writes committed manifests under `opscrew/k8s/` (without plaintext secrets or
`opscrew.dev/secret-hash`), runs RBAC, GitOps, `metrics-server`, and Server-Side Apply dry-run
checks, and applies only after you approve the plan's SHA-256 hash (`k8s-apply`). Non-secret
metadata (cluster API server URL, CA fingerprint, namespace, and image digest history) is saved
locally in `.opscrew/kubernetes.<env>.json`.

### Status

```bash
npx opscrew status
npx opscrew status --json
```

Shows Deployments (desired, ready, available, updated), Pod states including waiting or
terminated reasons (`CrashLoopBackOff`, `ImagePullBackOff`, `OOMKilled`), HPA replica counts,
CronJobs, and recent `Warning` events. Also available via the `opscrew_status` MCP tool.

### Logs

```bash
npx opscrew logs
npx opscrew logs --service worker --tail 200 --since 15m
npx opscrew logs --previous
npx opscrew logs --follow
```

Selects pods by `opscrew.dev/app` and `opscrew.dev/component`, masks secrets before printing, and
supports `--previous` to inspect a crashed container's previous logs. Also available via the
`opscrew_logs` MCP tool (read-only, without `--follow`).

### Drift

```bash
npx opscrew drift
```

Runs a Server-Side Apply `dryRun=All` (`force=false`) check against the live namespace:

- Ignores `spec.replicas` on HPA-managed Deployments.
- Preserves `containers[].image` digests deployed by CI (`fieldManager=opscrew-ci`) so routine CI
  deploys never trigger false drift or field-manager conflicts.
- Never compares plaintext `Secret.data`.
- Reports manifest diffs, field-manager conflicts, orphaned OpsCrew-labeled resources, and
  GitOps markers.

### Rollback

```bash
npx opscrew rollback --list
npx opscrew rollback --to <repo>@sha256:<digest>
```

Builds a hash-approved `K8sPlan` (`action: "rollback"`) pinned to the chosen image digest (never
`kubectl rollout undo` and never re-running the release `Job`). Uses a minimal image-only
`force=true` patch so `fieldManager=opscrew` cleanly reclaims `containers[].image` from
`opscrew-ci` without overwriting non-image fields owned by other managers.

> **Database migrations**: rolling back Kubernetes workloads does not undo external database
> migrations. Verify backward compatibility with your schema or restore your external database
> separately.

### Secret rotation

```bash
npx opscrew rotate
npx opscrew rotate app
```

Updates managed Kubernetes `Secret` objects in memory and bumps the keyed
`opscrew.dev/secret-hash` pod template annotation under `k8s-apply` approval to trigger a
zero-downtime `RollingUpdate`, while keeping `opscrew-ci`-owned image digests intact.

### Destroy

```bash
npx opscrew destroy --plan-only
npx opscrew destroy --confirm <app-name>
```

Lists and deletes **only** resources in `target.namespace` carrying OpsCrew's ownership labels
(`app.kubernetes.io/managed-by=opscrew`, `opscrew.dev/app=<app>`, `opscrew.dev/env=<env>`), after
typed app-name confirmation (`allowDestroy: true`). Never deletes the `Namespace`, bootstrap
RBAC, user-owned resources in the namespace, or external databases.

### What works differently here

- **Restart or stop the app**: with `kubectl`; `opscrew restart` and `opscrew stop` name the exact
  command for your app. OpsCrew never reboots your nodes.
- **Change a setting**: edit it in your env file, then run `opscrew provision` again.
- **Deploy the version another environment runs**: `opscrew provision --env <name> --image` with that
  image's digest. `opscrew promote` needs a deploy workflow, which a cluster doesn't have yet.
- **Not available for a cluster**: `opscrew maintenance`, `advise`, `verify`, `secure`, `snapshot`,
  `retarget` and the monitoring add-ons. Each says so and changes nothing. Back up your database
  where it runs.

## Hosted dashboard

Hosted dashboard UI views for Kubernetes clusters are planned for a follow-up release. Until
then, inspect and manage your workloads with `opscrew status`, `opscrew logs`, and `opscrew drift`
in your terminal or through your AI assistant's MCP tools.
