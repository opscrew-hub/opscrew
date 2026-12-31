# Deploying to a Kubernetes cluster you already run

OpsCrew can deploy containerized apps into a single namespace of a Kubernetes cluster you already
operate, using Server-Side Apply plans approved by their SHA-256 hash.

OpsCrew never creates, upgrades, or deletes the Kubernetes cluster itself and never deletes the
`Namespace`. External databases and managed storage stay outside the cluster and connect over
environment variables stored in Kubernetes `Secret` objects.

## What OpsCrew does there, and what stays yours

| OpsCrew | You |
|---|---|
| Asks for the kubeconfig context and the namespace, and plans the app there | Run the cluster, its Ingress controller and its nodes |
| Writes the file that creates its own restricted login | Apply that file once with your administrator login |
| Opens a pull request with a pipeline that builds, scans and deploys each push, on GitHub or GitLab | Merge it |
| Creates the Ingress or the Cloudflare Tunnel, and the DNS record when the domain is on Cloudflare | Add the record it shows you at any other DNS provider, and provide the TLS certificate |
| Stores the app's settings and secrets in the namespace | Provide a hosted database, or one you already run |
| Checks the app on a schedule (on GitHub) | Back up your database where it runs |

The app's repository must be on GitHub or GitLab. Another Git host is refused before anything changes.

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
- the app keeps SQLite, uploaded files or volumes on disk, or you asked OpsCrew to run its database;
- the app already runs in another cluster or namespace: run `opscrew destroy` there first.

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

### Your login, and the pipeline's

On your computer OpsCrew uses your kubeconfig, with the program it names (`aws eks get-token`,
`gke-gcloud-auth-plugin` or `kubelogin`), or `OPSCREW_K8S_TOKEN`.

The pipeline gets a login of its own, and never your kubeconfig. `opscrew provision` lists every
secret it stores before you approve it, and refuses a login that reaches beyond the namespace.

**DigitalOcean DOKS, k3s and other clusters** use a token of the namespace's `opscrew-deployer`:

```bash
kubectl create token opscrew-deployer -n <namespace> --duration=2160h
```

Set `OPSCREW_K8S_CI_TOKEN` to its answer when you run `opscrew provision`. If your own login is
already such a token (`OPSCREW_K8S_TOKEN`), the pipeline gets that one and you can leave it out.

> **The token ends.** Without `--duration` it lasts about an hour on most clusters, and your cluster
> may shorten a longer one. Provision says until when it works. Before that, make a new one, set
> `OPSCREW_K8S_CI_TOKEN` and run `opscrew provision` again, or deploys start to fail.

**Amazon EKS, Google GKE and Azure AKS** need no stored password: each run trades its own short-lived
OIDC token for the cluster's. You make the cloud identity once, bind it to the namespace's Role and
give OpsCrew its name:

| | EKS | GKE | AKS |
|---|---|---|---|
| The identity | An IAM role that trusts this repository's OIDC tokens | A service account this repository uses through Workload Identity Federation | An app registration with a federated credential for this repository |
| The token's audience | GitHub: `sts.amazonaws.com`. GitLab: your GitLab's address, such as `https://gitlab.com` | `https://iam.googleapis.com/<OPSCREW_GCP_WIF_PROVIDER>`, the provider's default | `api://AzureADTokenExchange` |
| Known to the cluster as | The group you give its access entry: `aws eks create-access-entry --cluster-name <cluster> --principal-arn <role ARN> --kubernetes-groups opscrew-ci` | A user with the service account's e-mail | A user with the service principal's object ID |
| Bound with | `kubectl -n <namespace> create rolebinding opscrew-ci --role=opscrew-deployer --group=opscrew-ci` | `kubectl -n <namespace> create rolebinding opscrew-ci --role=opscrew-deployer --user=<e-mail>` | `kubectl -n <namespace> create rolebinding opscrew-ci --role=opscrew-deployer --user=<object ID>` |
| Set for `opscrew provision` | `OPSCREW_AWS_DEPLOY_ROLE_ARN`, `OPSCREW_AWS_REGION`, `OPSCREW_EKS_CLUSTER_NAME` | `OPSCREW_GCP_WIF_PROVIDER`, `OPSCREW_GCP_DEPLOY_SA` | `OPSCREW_AZURE_CLIENT_ID`, `OPSCREW_AZURE_TENANT_ID` |

Trust only this app's jobs, by the token's subject:

- **GitHub:** `repo:<owner>/<repo>:environment:production`. Prod's jobs run in the GitHub environment
  `production`, so the subject names that and no branch. A repository created, renamed or transferred since
  15 July 2026 has the IDs in it too: `repo:<owner>@<owner ID>/<repo>@<repo ID>:environment:production`.
- **GitLab:** `project_path:<group>/<project>:ref_type:branch:ref:<deploy branch>`.

Where the cloud can check it, add the repository's own ID too. It stays the same when you rename or
transfer the repository:

- **EKS:** the condition `token.actions.githubusercontent.com:repository_id` in the role's trust policy,
  or `gitlab.com:project_id` for a project on gitlab.com.
- **GKE:** `assertion.repository_id == '<repo ID>'` in the provider's attribute condition, or
  `assertion.project_id == '<project ID>'` for GitLab.
- **AKS:** the credential compares the subject. GitLab can
  [put the project's ID in it](https://docs.gitlab.com/ci/cloud_services/#use-the-project-id-as-the-subject).

`gh api repos/<owner>/<repo> --jq .id` shows a GitHub repository's ID. GitLab shows a project's on its
settings page.

One login lasts an hour, so on these clusters the release command may take 45 minutes at most, which is
also its limit unless you set a shorter one ([`deploy.releaseTimeoutMinutes`](when-a-deploy-fails.md#a-release-command-that-needs-longer)).
The deploy logs in again after it, before it replaces the pods.

The Role `opscrew-deployer` comes from `bootstrap-rbac.yaml`. When you remove
OpsCrew's login, delete the binding `opscrew-ci` too.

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

1. Looks for `metrics-server` (`metrics.k8s.io/v1beta1`) and warns when it doesn't answer. Provision
   goes on, but the autoscaler doesn't scale the app until `metrics-server` runs.
2. Requires explicit CPU and memory `resources.requests` on every scaled Deployment.
3. Omits `spec.replicas` from the Deployment manifest so Server-Side Apply never fights the HPA
   controller over replica counts.

## Ingress, TLS, tunnels, and NetworkPolicy

- **Ingress and TLS**: OpsCrew never hardcodes `ingressClassName: nginx` (Ingress NGINX was
  retired in March 2026). Set `target.ingressClassName` to the class installed on your cluster
  (for example `traefik`, `cilium`, `alb`, or `envoy-gateway`) and set `target.tlsSecretName`
  to your TLS Secret (for example managed by `cert-manager`).
- **DNS on Cloudflare**: OpsCrew creates the domain's record at the address your Ingress controller
  gave the app, after you approve that plan. When the cluster shows no public address, set
  `OPSCREW_INGRESS_ADDRESS` to the one the controller is reached at. If the hostname has a record of
  your own already, OpsCrew stops and leaves it alone. The record is DNS only, so visitors reach your
  Ingress controller directly. OpsCrew doesn't manage your cluster's firewall: if you turn
  Cloudflare's proxy on (`dns.proxied: true`), whoever knows the controller's address still reaches
  the app around it. Letting only [Cloudflare's addresses](https://www.cloudflare.com/ips/) reach the
  controller narrows that, but another Cloudflare account can still point its own domain there. A
  Cloudflare Tunnel closes both ways.
- **DNS elsewhere**: `opscrew provision` shows the exact record to add.
- **No domain**: OpsCrew creates no Ingress, and the app answers only inside the cluster.
- **Cloudflare Tunnel**: if your cluster has no public Ingress, answer `tunnel`
  (`target.tunnel: cloudflare`), with the domain on Cloudflare. OpsCrew creates the tunnel and the
  domain's record after you approve that plan, and runs the tunnel's connector in the namespace. The
  connector's token goes from the infrastructure's state straight into a Secret there
  (`<app>-cloudflared-token`), never into a file in Git or a log.
- **The visitor's address:** OpsCrew runs no proxy of its own in front of the app in a cluster, so
  headers such as `X-Forwarded-For` and `X-Real-IP` arrive as your Ingress controller or Cloudflare
  sends them. Have your app read only those your controller or Cloudflare sets itself
  (`CF-Connecting-IP` behind the tunnel).
- **A login in front of the app**: OpsCrew sets none up in a cluster. It refuses
  `security.cloudflareAccess` (`opscrew env set --access-email`) and `security.basicAuth`
  (`--basic-auth`) for one. Use a login in the app or in your Ingress controller, or deploy the app on
  a server. With a Cloudflare Tunnel you can add a
  [Cloudflare Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
  for the hostname yourself, since the app has no Ingress to go around it by. In front of an Ingress,
  Access alone doesn't protect the app, for the reason above.
- **NetworkPolicy**: by default (`target.networkPolicy: true`) OpsCrew limits what reaches the app's
  pods. Any pod in the cluster can reach the web port, since your Ingress controller may run in any
  namespace. The other ports are open only to pods of the app's own namespace, and with a Cloudflare
  Tunnel the web port is too. An app without a web process gets no incoming traffic. Enforcement depends on your cluster's CNI plugin (for example Cilium or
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

```bash
npx opscrew provision
```

Your nodes pull the app's image from the registry of your Git host. For a private image, first give
OpsCrew a login that can only read it:

- **GitHub:** a classic token with only the `read:packages` scope, in `OPSCREW_GHCR_READ_TOKEN`.
  GitHub can't limit such a token to one image. To narrow it, use an account that can read this package alone.
- **GitLab:** a deploy token with only `read_registry`, in `OPSCREW_REGISTRY_PULL_USER` and
  `OPSCREW_REGISTRY_PULL_TOKEN`.
- **A public image:** run `opscrew provision --public-image` instead.

The login is kept in the namespace (`<app>-registry`), so later runs don't need it again.

Provision checks everything first. Then it goes step by step, and each change waits for its own
approval:

1. the Cloudflare Tunnel, if you chose one;
2. the app's resources in the namespace;
3. the domain's record, if the domain is on Cloudflare and you use an Ingress;
4. the pipeline's secrets, and the pull request with the pipeline and the manifests in `opscrew/k8s/`.

**The first deploy.** No image exists yet, so the pods wait (`ImagePullBackOff`), the cron jobs are
suspended and nothing serves. Merging the pull request builds the first image, runs the release
command, and starts the pods and the cron jobs.

**Each later push** to the deploy branch builds and scans the image, runs the release command, then
replaces the pods one by one. If the release command fails, the pods aren't touched. If the new pods
don't get ready, the run fails: they receive no visitors, and the last healthy version keeps running.
With `app.single` or `deploy.strategy: recreate` the old pod stops first instead. If the new one doesn't
get ready then, the app is down until you [roll back](#rollback) or deploy a fix.

**One release command at a time.** While an earlier deploy's still runs, a new deploy stops before it
changes anything. Run it again once that one has ended.

**A release command that can't start,** for example because the registry's login has ended, fails the
deploy after about five minutes. The run says why, and OpsCrew removes the Job, so the next deploy can
start.

**Names that are taken.** If the namespace has a resource of yours under a name OpsCrew needs, such as a
Secret `<app>-registry`, `opscrew provision` stops before any change and names it.

**Another computer.** The pull request also brings the encrypted
[recovery copy](secrets-recovery.md) (in a public repository only if you agree), with the key and the
record this environment is operated with. To go on elsewhere, run
`opscrew secrets restore --key-file <file>` there.

`--plan-only` shows and saves the plans without changing anything. `--image <repository>@sha256:<digest>`
(or `OPSCREW_K8S_IMAGE`) deploys an image you built yourself.

`opscrew workflows check` and `opscrew workflows update` keep the pipeline current, as elsewhere.

### Status

```bash
npx opscrew status
npx opscrew status --json
```

Shows Deployments (desired, ready, available, updated), Pod states including waiting or
terminated reasons (`CrashLoopBackOff`, `ImagePullBackOff`, `OOMKilled`), HPA replica counts,
CronJobs, and recent `Warning` events. Also available via the `opscrew_status` MCP tool.

### The scheduled check

For a repository on GitHub, [the scheduled check](alerts.md) is on for prod. It opens an issue when:

- a hostname's health path or certificate fails;
- for an app with workers, cron jobs or no web process: pods aren't ready for two minutes, or the last
  run of a cron job didn't succeed. A job of its own reads this, with the pipeline's login.

It reads no disk: OpsCrew never reaches your nodes. In a named environment (such as `staging`) whose
secrets are in its own GitHub environment, only that environment's branch may use the login. The same
goes for prod when it deploys from another branch than the repository's default, on which GitHub runs
the check. There the check asks the hostnames but can't read the pods. `opscrew status` reads them.

### Apps without a web process

A bot or a worker with no web server works too. It needs `app.healthCheck` in place of a port, as
[Apps without a web process](apps-without-web.md) says. It gets no Service or Ingress and no opening for
incoming traffic, and it can't have a domain, a tunnel or an autoscaler on requests. Its health is
whether its pods are ready and its cron jobs' last runs succeeded, and `status` and the scheduled
check say so instead of asking an address. An update stops the old pod before it starts the new one.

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
- Works from a fresh checkout too: without the record on this computer it takes the running image
  from the cluster.

### Rollback

```bash
npx opscrew rollback --list
npx opscrew rollback --to <repo>@sha256:<digest>
```

Builds a hash-approved `K8sPlan` (`action: "rollback"`) pinned to the chosen image digest (never
`kubectl rollout undo` and never re-running the release `Job`). It takes the image
back from the deploy workflow (`opscrew-ci`) and stops first when another tool owns any other field it
would write.

If the cluster fails after the rollback began (a pod that doesn't get ready, a lost connection), OpsCrew
says which image the app's Deployment has now and leaves the deploys paused.

**On GitHub, a rollback pauses deploys**, so the next push doesn't undo it. Pushes then deploy nothing
until you run `opscrew rollback --resume`. `status` and `rollback --list` say since when deploys are
paused. **On GitLab** OpsCrew can't pause them: revert the change on the deploy branch before the next
push.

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
typed app-name confirmation (`allowDestroy: true`). It also removes the tunnel or record it made at
Cloudflare, and the secrets it stored for the pipeline. Never deletes the `Namespace`, bootstrap
RBAC, user-owned resources in the namespace, or external databases.

### What works differently here

- **Restart or stop the app**: with `kubectl`; `opscrew restart` and `opscrew stop` name the exact
  command for your app. OpsCrew never reboots your nodes.
- **Change a setting**: edit it in your env file, then run `opscrew provision` again. That runs your
  release command again too, with the image the cluster runs: after a rollback, the old one's.
- **Deploy the version another environment runs**: `opscrew provision --env <name> --image` with that
  image's digest before the workflow's first deploy there, and `opscrew rollback --env <name> --to`
  after it (on GitHub, this pauses its deploys until `--resume`). An environment in a cluster can't be set to take another one's releases, or give
  others its own: `design`, `env add`, `env set` and `provision` refuse it, and `opscrew promote` too.
  Give each environment a branch of its own instead.
- **Deploy an image from another registry** with `--image`: it must be public. The pods have a login
  only for the registry of your Git host.
- **Not available for a cluster**: `opscrew maintenance`, `advise`, `verify`, `secure`, `snapshot`,
  `retarget` and the monitoring add-ons. Each says so and changes nothing. Back up your database
  where it runs.

## Hosted dashboard

From 0.2.18 on, the hosted dashboard shows an app in your cluster: the kind of cluster, the namespace
and the number of copies. It checks the app's uptime, shows its deploy history, and can roll back a
release or resume deploys, through the app's own workflow.

It never connects to your cluster. Planning, applying, removing, drift, logs and status stay in your
terminal, or with your AI assistant for the ones it has tools for.
