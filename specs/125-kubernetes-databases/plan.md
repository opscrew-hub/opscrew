# Implementation plan: Databases inside the user's Kubernetes cluster (125)

**Status:** decided by the lead on 2027-01-02, from `research.md`. The founder approved D9's schedule the same day
(constitution 1.20.0).

## Decisions

- **D1. A StatefulSet of OpsCrew's own, one replica.** It works on every cluster for every database, and a
  Pod on a lost node is not replaced, so there is one writer. CloudNativePG needs write access to its
  `Cluster`, which is control over Pods, and covers PostgreSQL only. It isn't used.
- **D2. The volume is a claim of its own,** not one from the StatefulSet's template: it can grow by a
  patch, carries OpsCrew's labels, and no deletion of the StatefulSet reaches it. `ReadWriteOnce`. The
  claim never enters `prune[]`. When the plan drops the database, the volume stays and is named.
- **D3. Rights.** A second set of rules in `rbac.ts`, rendered only with such a database:
  `apps/statefulsets` and `persistentvolumeclaims` (get, list, watch, create, patch, delete). No `delete` on
  Pods, no `pods/exec`, no `pods/portforward`. The StatefulSet has `podManagementPolicy: Parallel`, so a
  reverted template replaces a broken Pod by itself; with one replica it changes nothing else. The field
  can't be changed later. T12502 proves it on k3s (a broken image, reverted, no row lost). If that fails, the
  `delete` right comes back to the lead for a decision.
  The pipeline has the same identity. Whoever takes it over can delete the data and, with the bucket's key
  in the namespace, the copies. The approval and the guide say so and recommend versioning on the bucket.
- **D4. The Pod.** Image, user and group, data folder, grace period, probes, memory and writable folders
  come from one table in `packages/iac-templates/src/kubernetes/databases.ts`, filled from the catalog's
  facts. Memory request equals limit. `fsGroupChangePolicy: OnRootMismatch`. A read-only root where the
  container test passes with it. PostgreSQL's and Valkey's grace period is 120
  seconds, MySQL's, MariaDB's and MongoDB's 300. Whether the runtime honours the image's stop signal is settled by the container test, with a `preStop` if it doesn't.
- **D5. No PodDisruptionBudget.** One that blocks would stop the user's node upgrades. A drain restarts
  the database on another node, or leaves it Pending when its volume is tied to the old one. `status` says
  which.
- **D6. Passwords** are made and kept as for every other target, and are in a namespace Secret. The logins
  of ADR 0037 are created by the same scripts, from a ConfigMap. Rotation is a Job that changes the
  password inside the database, then the Secret, then the app's rollout. The old one works until then, as
  on a server. The user's etcd encryption is disclosed as in 111.
  - **No new password crosses the Pods' network in the clear.** The user's computer works out what the
    server stores and the Job sends that: PostgreSQL's SCRAM verifier, MongoDB's stored credentials,
    Valkey's SHA-256. MySQL's and MariaDB's Job requires TLS; MySQL's client doesn't check the server's
    certificate, so that protects against listening only. Valkey's own logins, the app's too, always send
    the password as it is. The guide says both.
  - **MongoDB:** no command takes ready-made credentials, and `updateUser` would send the password. So the
    Job writes the user's one document in `admin.system.users`, although MongoDB advises its user commands
    for that. It first checks that the document has the form this pinned version writes and refuses any
    other, replaces the credentials of every mechanism, matches on the ones it read, writes with majority
    and then proves over new connections that the new password works and the old one doesn't. The image is
    pinned, so a changed form fails our container test first.
- **D7. Snapshots are Jobs.** The CronJob's Pod has two steps that share an `emptyDir`: the dump with the
  database's own image, then encryption and upload with the images OpsCrew already pins for Portainer. It
  reuses the dump commands, file layout, manifest and retention of `offsite.ts` and
  `portainer-target/snapshots.ts`, so a copy from a cluster has the same form as one from a server.
  `concurrencyPolicy: Forbid`, a starting deadline, and a size limit on the `emptyDir`. A snapshot by hand
  and the one before a release are a Job from the same template. Its result, sizes included, is one line
  in the Job's log and a manifest in the bucket, which `status` and `snapshot list` read.
- **D8. A restore without the private key leaving.** Each file in the bucket is an age file: a short header
  that holds the file's key, sealed to the user's key, and then the data. The user's computer reads only
  the headers, opens them with the user's key and seals each file's key again to a key made for this one
  restore. The new headers and that one-time key go into a Secret. The Job fetches the data from the
  bucket, puts the new header in front and decrypts. So the cluster can open this snapshot and nothing
  else, and the computer doesn't download the data. The Secret is deleted at the end, also after a failure.
  The order is the server's: hold, app scaled to zero, a last snapshot of what is there, restore into a new
  database, swap, app back. If it fails, the data from before stays in use.
  - **Hold:** a ConfigMap with the same markers as `.snapshots/.held`. The pipeline reads it before it
    changes anything.
  - Header work extends `packages/core/src/crypto/age.ts`. If sealing again turns out to be unsafe or
    unclear, the fallback is today's way: the computer downloads, opens and uploads again under a one-time
    key.
- **D9. A drill in two Pods.** The first fetches and decrypts as in D8 onto a scratch claim. It has the
  network but no database. The second has the claim and a throwaway database on its own disk, and a
  NetworkPolicy that allows nothing. It first tries to connect out. If that works, it stops before it opens
  the data, and says that the cluster doesn't enforce network policies. Then it restores, runs the checks of
  ADR 0034 for the database, and ends. OpsCrew deletes both, the claim and the Secret. The app's image isn't
  started in this version, and the report says so.
  - **On a schedule** no private key may be in the cluster. The snapshot's Pod would leave its dump on the
    scratch claim, and a second CronJob would check it and delete it. That repeats a change without asking,
    within the bounds Principle I sets since 1.20.0 (`constitution-proposal.md`).
- **D10. Updates and drift.** The image follows 124's rules, with the live StatefulSet as the other side.
  The approval lists the restart. The pipeline never touches the StatefulSet.
- **D11. `destroy`** keeps the claim and the database's Secret and names both, unless `--delete-data`.

## Modular

Shared code asks a target whether it can take, restore or drill a snapshot. Nothing new compares a
provider's or a database's id outside its table.

## Order

One pull request. Wave 1 is PostgreSQL from design to drill. Wave 2 is the other databases, as rows and
their container tests. Wave 3 is the scheduled drill.

## Risks

- **Images under the restricted profile** aren't documented to work. The container test comes first
  (T12502), and a database that can't run so isn't offered.
- **A network policy that isn't enforced** is silent. Only the drill depends on it, and it tests it.
- **Dumps of large databases** need free space on the node. The Job's limit makes that a clear failure.

ADR 0046 is amended: databases in the cluster, the added rights, and the claim's rules.
