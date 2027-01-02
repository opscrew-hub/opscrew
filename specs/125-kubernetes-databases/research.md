# Research: Databases inside the user's Kubernetes cluster (125)

Read on 2027-01-02, from the named pages and from the code on `main` at `d1f5fbea1`. Nothing was run on
a cluster. "Unconfirmed" marks what no page read here settles.

## What OpsCrew has today (111, ADR 0046)

- The bootstrap `Role` (`packages/connectors/kubernetes/src/rbac.ts`) grants Services, ConfigMaps,
  Secrets, Deployments, Jobs, CronJobs, Ingresses, NetworkPolicies, HPAs and PodDisruptionBudgets, and
  read access to Pods, logs, ReplicaSets and Events. It has **no** `statefulsets`,
  `persistentvolumeclaims`, `pods/exec`, `volumesnapshots` or custom resources.
- Lowest supported cluster version: 1.27. A `NetworkPolicy` is already rendered, with a warning that
  enforcement depends on the network plugin.

## 1. StatefulSet or an installed operator

**StatefulSet**

- Built in. Needs a headless Service made by the caller, and gives a stable Pod name and its own claim
  ([StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/)).
- Namespace rights: `apps/statefulsets` and `persistentvolumeclaims`, beside what 111 has.
- A Pod template that never becomes Ready stalls the rollout, and reverting the template is not
  enough: the broken Pod must be deleted too (same page, "Forced rollback"). The page says this of the default
  policy `OrderedReady`. With `Parallel` the controller doesn't wait for the broken Pod, so OpsCrew needs no
  right to delete Pods. The container test has to prove it.
- OpsCrew writes the probes, backups, restore and major upgrades itself. One replica means downtime on
  every restart and no failover.

**CloudNativePG (CNPG)**

- A `Cluster` (`postgresql.cnpg.io/v1`) is a namespaced object; the operator is installed by a cluster
  administrator, by default in `cnpg-system`
  ([installation](https://cloudnative-pg.io/documentation/current/installation_upgrade/)).
- The app's `Role` can grant the CNPG resources of its own namespace. It cannot install the operator.
- **Write access to `Cluster` is broad.** CNPG's own words: it is "equivalent to granting them control
  over the resulting Pods, Services, PVCs", including `securityContext` and `serviceAccountName`
  ([security](https://cloudnative-pg.io/documentation/current/security/)).
- Backups: CSI volume snapshots, or the Barman Cloud plugin, a further install. Built-in
  `barmanObjectStore` was removed in CNPG 1.32.0
  ([backup](https://cloudnative-pg.io/documentation/current/backup/)). The operator's version therefore
  changes what a manifest may say.
- One instance: CNPG's PodDisruptionBudget **blocks the drain** of its node unless `enablePDB: false`
  ([node upgrades](https://cloudnative-pg.io/documentation/current/kubernetes_upgrade/)).
- Major upgrades: offline in place, or dump and restore
  ([upgrades](https://cloudnative-pg.io/documentation/current/postgres_upgrades/)).
- Gains: failover and switchover with several instances, managed rolling updates and backups. Loses: one
  design for all databases (CNPG is PostgreSQL only) and control of the Pods, which the operator owns.
- Unconfirmed: what happens to CNPG's claims when a `Cluster` is deleted; which CNPG versions run on
  which Kubernetes versions.

**Detecting an operator without cluster rights.** The default `system:discovery` role gives every
authenticated user "read-only access to API discovery endpoints"
([RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/)), so `GET /apis/postgresql.cnpg.io/v1` answers whether
the API is served. Listing CRDs is cluster-scoped and not needed. Discovery proves the CRD, not that the
operator runs or watches this namespace: a server-side dry run plus the object's status after apply are
further evidence. A `SelfSubjectAccessReview` says whether the caller has the rights.

**Recommendation.** Ship OpsCrew's own one-replica StatefulSet first: it works on all four platforms,
for every database OpsCrew supports, within a narrow `Role`. Treat CNPG as a later, opt-in choice for
PostgreSQL, used only when already served and granted, and never installed by OpsCrew.

For the plan: extend the `Role` (a re-run of the bootstrap by the user) and say that one replica is not
high availability.

## 2. Volumes

**Claims and deletion**

- `volumeClaimTemplates` make one claim per replica. "Deleting and/or scaling a StatefulSet down will
  *not* delete the volumes" ([StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/)).
- `persistentVolumeClaimRetentionPolicy` (`whenDeleted`, `whenScaled`): alpha 1.23, beta and on by
  default 1.27, stable 1.32
  ([feature gate](https://kubernetes.io/docs/reference/command-line-tools-reference/feature-gates/#StatefulSetAutoDeletePVC)).
  Both default to `Retain`.
- A claim in use is only removed after its Pod is gone (protection finalizer,
  [PVs](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)).
- What then happens to the disk is the **PV's reclaim policy**: `Delete` removes the volume and its
  storage, `Retain` leaves it for an administrator. Dynamically made PVs take the StorageClass's
  `reclaimPolicy`, which is `Delete` when unset
  ([StorageClasses](https://kubernetes.io/docs/concepts/storage/storage-classes/)).
- So: deleting the StatefulSet keeps the claim and data (under `Retain`); deleting the claim destroys
  the data on a `Delete` class; deleting the namespace deletes its claims, with the same result (namespace page not re-read).
- StorageClasses and PVs are cluster-scoped. A namespaced `Role` cannot grant them, so OpsCrew **cannot
  read the reclaim policy**. It can read the claim (`storageClassName`, access modes, size, status).

**Default classes**

| Platform | Default class | On claim deletion | Source |
| --- | --- | --- | --- |
| EKS | **Unconfirmed**: may be none. Auto Mode creates no StorageClass at all | Depends on the class | [Auto Mode classes](https://docs.aws.amazon.com/eks/latest/userguide/create-storage-class.html) |
| GKE | `standard-rwo`, `WaitForFirstConsumer` | `Delete` | [persistent volumes](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/persistent-volumes) |
| AKS | `managed-csi` named on the page; that it is the default is unconfirmed | Disk deleted with the PV; expandable | [storage](https://learn.microsoft.com/en-us/azure/aks/concepts-storage) |
| k3s | `local-path`, `WaitForFirstConsumer` | `Delete` | [manifest](https://github.com/k3s-io/k3s/blob/main/manifests/local-storage.yaml) |

Unconfirmed for EKS: that clusters created at 1.30 or later no longer mark `gp2` as default (recalled,
no AWS page found saying so). A claim without `storageClassName` stays Pending when there is no default.

**Access modes, size, locality**

- `ReadWriteOnce` is one **node**, and several Pods on it may still write. `ReadWriteOncePod` (stable
  1.29, CSI only) is one Pod in the whole cluster
  ([access modes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes)). Whether local-path accepts
  `ReadWriteOncePod` is unconfirmed (it is not a CSI driver, so expect not).
- A claim grows only if the class has `allowVolumeExpansion: true`, which a namespaced caller cannot
  read in advance. Shrinking is not supported. A StatefulSet's claim templates are not the way to resize:
  edit the claim (unconfirmed here that the API refuses the template change).
- k3s local-path "result[s] in permanently binding the pod to the node hosting the volume"
  ([k3s storage](https://docs.k3s.io/add-ons/storage)). Lose the node, lose the data.

For the plan: set both retention fields to `Retain`; never delete a claim except on a typed
confirmation, and say that it may erase the disk; let the user name the class; warn about node-bound
storage and rely on copies outside the cluster.

## 3. Running safely

**One writer**

- A StatefulSet keeps "at most one Pod with a given identity". A Pod on an unreachable node is **not**
  replaced: it stays Terminating or Unknown until the Node object is deleted, the kubelet returns, or a
  user force-deletes it, which can cause split brain
  ([force delete](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/)).
- The other route is the `node.kubernetes.io/out-of-service` taint on a node confirmed to be off
  ([node shutdown](https://kubernetes.io/docs/concepts/cluster-administration/node-shutdown/)); it needs cluster rights.
- Never set `terminationGracePeriodSeconds: 0`.

**Shutdown.** The grace period is 30 s by default
([Pod lifecycle](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/)), then the processes are killed.
PostgreSQL's SIGTERM waits for all clients to leave; SIGINT ("fast") aborts them and stops cleanly
([shutdown](https://www.postgresql.org/docs/current/server-shutdown.html)). The official image sets
`STOPSIGNAL SIGINT` ([Dockerfile](https://github.com/docker-library/postgres/tree/master/17)); that the
cluster's runtime honours it is unconfirmed. Suitable grace periods for MySQL, MariaDB, MongoDB, Valkey
and Redis: unconfirmed, no number found in the official pages. Measured on k3s with little data
(2027-01-02): MySQL 3 s, MariaDB, MongoDB and Valkey 1 s each. The periods chosen in `plan.md` (D4) are far
longer, for writing a large memory to disk.

**Restricted Pod Security**
([standard](https://kubernetes.io/docs/concepts/security/pod-security-standards/)) requires `runAsNonRoot`,
`allowPrivilegeEscalation: false`, capabilities `drop: [ALL]`, a `RuntimeDefault` or `Localhost` seccomp
profile and listed volume types only (claims, Secrets and `emptyDir` are listed). A read-only root file
system is **not** required.

| Image | Server user:group in the image's Dockerfile | Data directory |
| --- | --- | --- |
| PostgreSQL 17 Alpine | 70:70 | `/var/lib/postgresql/data` |
| PostgreSQL Debian (pgvector) | 999 (unconfirmed) | as above |
| MySQL 8.4 | 999:999 | `/var/lib/mysql` |
| MariaDB 12.3 | `mysql`, ids not fixed by the Dockerfile (unconfirmed) | `/var/lib/mysql` |
| MongoDB 8.0 | 999:999 | `/data/db` |
| Valkey 8.1 Alpine | 999:1000 | `/data` |
| Redis Alpine (8.6 branch read) | 999:1000 | `/data` |

- `runAsUser` must be numeric and set. The PostgreSQL image runs as an arbitrary user, but `initdb` needs
  that user in `/etc/passwd`; for PostgreSQL 17 and older, mount at `.../data`, not the parent, or the
  data is not kept; 18 moves `PGDATA` and the volume
  ([image docs](https://github.com/docker-library/docs/blob/master/postgres/content.md)).
- The Redis image drops privileges itself, and skips that step under `--user`
  ([image docs](https://github.com/docker-library/docs/blob/master/redis/content.md)).
- `fsGroup` makes Kubernetes change ownership recursively on mount
  ([security context](https://kubernetes.io/docs/tasks/configure-pod-container/security-context/)); slow on large volumes
  unless `fsGroupChangePolicy: OnRootMismatch`. Whether local-path applies `fsGroup` is unconfirmed.
- Unconfirmed: that each image starts under all these settings, and which writable paths each needs with
  a read-only root. Only a test settles it.

**Memory.** Exceeding a memory limit can get the container OOM-killed by the kernel
([resources](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)). MongoDB in a container must
have its cache set below the container's memory
([production notes](https://www.mongodb.com/docs/manual/administration/production-notes/)).

**Disruption.** A PodDisruptionBudget limits only the Eviction API (`kubectl drain`); deleting a Pod
bypasses it ([disruptions](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/)). For a single instance there are
two choices: no budget and accept downtime, or `maxUnavailable: 0`, which makes the operator agree each
eviction with you ([PDB](https://kubernetes.io/docs/tasks/run-application/configure-pdb/)). A drain of a node holding a
local-path database cannot move it.

**Updates**

- The StatefulSet's rolling update stops the one Pod before starting the next: short downtime.
- PostgreSQL minor: replace the binaries and restart, no dump. Major: dump and restore or `pg_upgrade`,
  since the data directory is not compatible
  ([versioning](https://www.postgresql.org/support/versioning/)).
- MariaDB runs `mariadb-upgrade` only with `MARIADB_AUTO_UPGRADE`
  ([image docs](https://github.com/docker-library/docs/blob/master/mariadb/content.md)). Major paths for
  MySQL, MariaDB, MongoDB, Valkey and Redis were not read. OpsCrew already never moves these on its own
  (`docs/guide/databases.md`).

For the plan: never force-delete (report a lost node and tell the user what to check); set a grace
period per database; keep image updates within the line and major upgrades out of the first step.

## 4. Snapshots and restores

**CSI VolumeSnapshots**

- They are CRDs, not core API, need a CSI driver that supports them and a snapshot controller; "the
  responsibility of the Kubernetes distribution"
  ([volume snapshots](https://kubernetes.io/docs/concepts/storage/volume-snapshots/)). The class's `deletionPolicy` decides
  whether deleting the object deletes the stored snapshot.
- EKS: the controller and CRDs are an add-on you install; Auto Mode does not include them
  ([EKS](https://docs.aws.amazon.com/eks/latest/userguide/csi-snapshot-controller.html)).
- GKE: supported with the Persistent Disk and Filestore CSI drivers; the guide has you create a
  `VolumeSnapshotClass`
  ([GKE](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/persistent-volumes/volume-snapshots)).
  Whether one exists by default is unconfirmed.
- AKS: the snapshot controller can be enabled or disabled per cluster
  ([AKS](https://learn.microsoft.com/en-us/azure/aks/csi-storage-drivers)). Its default, and whether a
  class exists, are unconfirmed.
- k3s: local-path is not a CSI driver; snapshot CRDs by default unconfirmed, and useless for it anyway.
- Rights: `volumesnapshots` is namespaced; `VolumeSnapshotClass` is cluster-scoped and cannot be read.
- A disk snapshot sits with the same provider, in a form only that driver restores.

**Logical dumps from a Job or CronJob** work with any storage, need no further component and can be
restored elsewhere. They take the database client's image, its password and network access to the
database, not `pods/exec`.

**Destinations.** A second claim in the same cluster shares the namespace's and often the node's fate. An
S3-compatible bucket outside the cluster survives both; its key is a Secret the Job mounts, and the
drill or restore needs it too.

**CronJob behaviour**
([CronJobs](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/))

- `concurrencyPolicy`: `Allow` (default), `Forbid` (skip while one runs), `Replace`.
- `startingDeadlineSeconds`: a run later than this is skipped and counts as failed; unset means no
  deadline. After missed runs, only the most recent is started.
- A Job is made "approximately once" per schedule, so jobs should be idempotent. `timeZone` stable 1.27.
- History keeps 3 successful and 1 failed Job by default, so lasting results must be recorded elsewhere.

**Restore drill with no outside network**

- A `NetworkPolicy` selecting the drill Pod with `policyTypes: [Ingress, Egress]` and no rules denies
  both. DNS is then denied too, so database and check must share the Pod (localhost).
- Policies are **additive**: another policy in the namespace that selects the Pod and allows egress
  reopens it ([network policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)). Traffic between
  a Pod and its own node is always allowed.
- Without an enforcing plugin the policy "will have no effect", silently (section 6).
- A drill that fetches from a bucket needs egress first: fetch in one Job, check in a cut-off Pod that
  mounts the result.
- ADR 0034 requires no outbound network, fixed bounds and removal of what the drill made. A scheduled
  drill inside the cluster can be a CronJob whose one Pod holds the throwaway database and the check, on
  `emptyDir`, so it needs no API rights and the copy goes with the Pod. Its size is limited by the node's
  space. A drill that creates claims or Pods of its own would need an in-cluster `ServiceAccount`, which
  the deployer `Role` cannot create.

For the plan: dumps to a bucket as the base; volume snapshots only as an extra where discovery and
rights allow; `Forbid` plus a deadline; prove the drill's isolation by a blocked connection attempt
before restoring real data, and refuse the drill otherwise. Re-check ADR 0034's wording for this target.

## 5. Secrets

- Upstream: "By default, Secret objects are stored unencrypted in etcd". `list` also reveals contents,
  and anyone who can create a Pod in the namespace can mount them
  ([good practices](https://kubernetes.io/docs/concepts/security/secrets-good-practices/)).

| Platform | At rest by default |
| --- | --- |
| EKS | Envelope encryption of all API data, 1.28 and later ([EKS](https://docs.aws.amazon.com/eks/latest/userguide/envelope-encryption.html)) |
| GKE | Storage-level encryption; application-layer Secret encryption is extra ([GKE](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/encrypting-secrets)) |
| AKS | KMS encryption of etcd is an option to enable ([AKS](https://learn.microsoft.com/en-us/azure/aks/kms-data-encryption)); the default is unconfirmed here |
| k3s | Off unless started with `--secrets-encryption` ([k3s](https://docs.k3s.io/security/secrets-encryption)) |

- A Secret read as an environment variable is not seen until the container restarts
  ([distribute credentials](https://kubernetes.io/docs/tasks/inject-data-application/distribute-credentials-secure/), read by 111).
- The images' password variables act only on an **empty data directory**
  ([PostgreSQL](https://github.com/docker-library/docs/blob/master/postgres/content.md),
  [MySQL](https://github.com/docker-library/docs/blob/master/mysql/content.md),
  [MongoDB](https://github.com/docker-library/docs/blob/master/mongo/content.md)). Changing the Secret
  alone does not change the database's password. MySQL, PostgreSQL and MongoDB accept `_FILE` variants
  (MongoDB for its init variables).

For the plan: rotation is a change inside the database (a Job running `ALTER ROLE` or its equivalent),
then the Secret, then an app restart, with a failure path that keeps one password working. Say what the
platform encrypts. Keep the password out of the plan, as 111's keyed fingerprints already do.

## 6. NetworkPolicy

- A policy selecting the database Pod for ingress, allowing only the app's Pods (and the backup, restore
  and rotation Jobs) on the database port, closes it to the rest. Other allow policies add to it.
  "Creating a NetworkPolicy resource without a controller that implements it will have no effect"
  ([network policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)).

| Platform | Enforced by default? |
| --- | --- |
| EKS | Must be turned on in the VPC CNI (`enableNetworkPolicy: "true"`) ([EKS](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy-configure.html)); Auto Mode's default unconfirmed |
| GKE | Autopilot: Dataplane V2 by default. Standard: only with Dataplane V2 or Calico, else "network policies aren't enforced" ([GKE](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/network-policy)) |
| AKS | Needs a policy engine (Cilium, Azure NPM or Calico) ([AKS](https://learn.microsoft.com/en-us/azure/aks/use-network-policies)); default unconfirmed. NPM on Linux retires 2028-09-30 |
| k3s | Embedded controller unless `--disable-network-policy` ([k3s](https://docs.k3s.io/networking/networking-services)) |

A namespaced caller cannot tell from the API whether a policy is enforced.

For the plan: always render it, never rely on it alone (the database keeps its password), and test it
with a connection that must fail if the plan or the drill depends on it.

## 7. Versions

| Fact | Kubernetes |
| --- | --- |
| StatefulSet claim retention policy | beta 1.27, stable 1.32 |
| `ReadWriteOncePod` | stable 1.29 |
| CronJob `timeZone` | stable 1.27 |
| `OnRootMismatch` (`fsGroupChangePolicy`) | stable 1.23 (recalled, unconfirmed) |
| EKS default envelope encryption | 1.28 |

Upstream on 2027-01-02 ([releases](https://kubernetes.io/releases/)): 1.38 (1.38.0, 2026-12-16, end of
life 2028-02-28), 1.37 (1.37.4, end of life 2027-10-28), 1.36 (1.36.8, end of life 2027-06-28).
The versions EKS, GKE, AKS and k3s still support in January 2027 are unconfirmed; providers keep older
ones under extended support.

For the plan: 1.27 can stay the floor. Use `ReadWriteOncePod` only from 1.29 on a CSI class, and fall back
to `ReadWriteOnce` with one replica.
