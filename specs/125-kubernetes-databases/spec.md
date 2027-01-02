# Specification: Databases inside the user's Kubernetes cluster (125)

**Feature:** `125` · **Target release:** 0.2.19 · **Origin:**
[#767](https://github.com/opscrew-hub/opscrew/issues/767), the open part of 111 (#716)

## Goal

An app in a Kubernetes cluster the user already runs can have its database in the app's own namespace.
OpsCrew plans it, backs it up outside the cluster, restores it and proves that a backup can be restored,
with the same approval by hash as everything else there.

## What exists

- 111 deploys an app into one namespace, with a role that reaches nothing outside it (ADR 0046). A plan
  with a database in `services` is refused.
- On servers and in Portainer: dumps, a schedule, age-encrypted copies in a bucket or over SFTP, restores
  and restore drills, for PostgreSQL, MySQL, MariaDB, MongoDB and Valkey.

## What is missing

- A volume, a database with one writer, and the rights for both in the namespace.
- A way to take, restore and check a snapshot without running commands in the user's containers.

## Functional requirements

- **FR-12501 (the choice):** `design` offers, for each database the app needs, one inside the cluster or
  one outside it. It says what the inside one is: one copy, short downtime at every restart and node
  drain, and no automatic failover. The recommendation stays a database outside the cluster for an app
  that can't be down.
- **FR-12502 (which):** PostgreSQL first, with the extensions OpsCrew has images for, then MySQL, MariaDB,
  MongoDB and Valkey. Each is a row of one table.
- **FR-12503 (nothing for the whole cluster):** no operator, CRD, storage class or cluster role. An
  operator the cluster has isn't used.
- **FR-12504 (the rights):** the namespace's role gains only what this needs, and only when the plan has
  such a database. The user applies the new `bootstrap-rbac.yaml` once. Without it, `provision` stops
  before any change and names the command.
- **FR-12505 (the volume):** the plan names the storage class, or the cluster's default, and the size.
  OpsCrew can't read what the class does with a deleted volume, so the approval says so and gives the
  command that shows it. A volume tied to one node (k3s's `local-path`) is named as such.
- **FR-12506 (data is never deleted by the way):** no provision, prune, rollback or removal of the service
  deletes a volume. Only `destroy --delete-data` does, after the app's name is typed, and it says that the
  disk may go with it.
- **FR-12507 (locked down):** the database runs under the restricted Pod Security profile as its image's
  own user. A NetworkPolicy lets in only the app and OpsCrew's own jobs. The guide says that some clusters
  don't enforce it, so the password is what protects the database.
- **FR-12508 (snapshots):** `opscrew snapshot` and the schedule take a dump, encrypt it with the user's
  public age key and send it to `snapshots.offsite`. There is no copy in the cluster, so the plan needs
  `snapshots.offsite`. The release can take one first (`deploy.snapshots`).
- **FR-12509 (restores):** `opscrew restore` puts a copy back after a typed approval. The user's private
  key never leaves their computer.
- **FR-12510 (restore drills):** `opscrew snapshot drill` restores a copy into a throwaway database that
  can reach nothing, checks it, and removes it. It first proves that it is cut off, and stops otherwise.
  Drills on a schedule are wave 3, within constitution 1.20.0's bounds (`constitution-proposal.md`).
- **FR-12511 (day to day):** `status`, `logs`, `drift`, `rotate`, `rollback` and the scheduled check know
  the database. A lost node is reported with what to check. OpsCrew never force-deletes the Pod, since two
  writers can destroy the data.
- **FR-12512 (updates):** a patch of the image arrives through `provision`, announced as in 124. A major
  version never changes by itself.

## Success criteria

- **SC-12501:** on a real cluster in a container: provision, a deploy, a snapshot, loss of the volume, a
  restore, a drill, a rotation and `destroy` with and without `--delete-data`.
- **SC-12502:** a plan without such a database renders the same files and the same role as before.
- **SC-12503:** with each right missing in turn, `provision` stops before any change and names it.
- **SC-12504:** nothing in the plan, the manifests in Git, the logs or the audit log holds a password or a
  key.

## Not in this feature

- Several copies, failover and operators such as CloudNativePG.
- Volume snapshots of the cluster (CSI): not every cluster has them, and they stay with the same provider.
- Folders of the app's own files in the cluster.
- Moving an existing database into or out of the cluster. The guide shows the dump and restore by hand.
- Major upgrades of the database.
