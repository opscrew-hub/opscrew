# Tasks: Databases inside the user's Kubernetes cluster (125)

Read `spec.md`, `plan.md` and `research.md` first, then ADR 0046 and ADR 0034. One pull request,
`claude/125-kubernetes-databases`. Test first. Container tests run on GitHub, on a real small cluster (k3s),
never on Windows.

## Wave 1: PostgreSQL

- [ ] T12501 (shared: plan-schema) The plan, design and the rights
  - **Owns:** `packages/plan-schema/src/{kubernetes,plan}.ts`, `packages/agents/src/{interview,design}/kubernetes.ts`,
    `packages/connectors/kubernetes/src/{rbac,plan,apply,ownership,types}.ts`, with tests.
  - **Accept:** FR-12501, FR-12503 to FR-12506, D2, D3. SC-12502 and SC-12503. A claim can't get into `prune[]`, by a test
    that tries. Snapshot fields a cluster can't have stay refused, each with its reason.
  - **Effort:** high.
- [ ] T12502 The database's manifests
  - **Owns:** `packages/iac-templates/src/kubernetes/**`, `packages/agents/src/provision/kubernetes*.ts`, with tests.
  - **Depends:** T12501.
  - **Accept:** FR-12507, D1, D4, D5, D6's logins. On k3s: the image starts under the restricted profile, a drain and a
    deletion of the Pod lose no row, a clean stop inside the grace period, the release command and the app reach it, and
    another Pod doesn't. A failed rollout is named and can be reverted.
  - **Effort:** xhigh.
- [ ] T12503 Snapshots, the schedule and the one before a release
  - **Owns:** `packages/iac-templates/src/kubernetes/snapshots.ts`, `packages/iac-templates/src/{offsite,portainer-target/snapshots}.ts`
    (what is shared moves, nothing changes in what they render), `packages/agents/src/snapshot/kubernetes*.ts`,
    `packages/iac-templates/src/workflow/**` (the release's Job), with tests.
  - **Depends:** T12502.
  - **Accept:** FR-12508, D7. `snapshot`, `list`, `delete`, `schedule` and `offsite` on a cluster. A full `emptyDir`, a wrong bucket
    key and a run that overlaps each fail with a plain message. SC-12504.
  - **Effort:** xhigh.
- [ ] T12504 Restores
  - **Owns:** `packages/core/src/crypto/age.ts`, `packages/agents/src/snapshot/restore-kubernetes*.ts`, with tests.
  - **Depends:** T12503.
  - **Accept:** FR-12509, D8. The header is opened and sealed by published test vectors and read back by the `age` tool itself. A
    stop after each step leaves the old data in use or a command that finishes it. The one-time Secret is gone at the end, also
    after a failure. The pipeline stops at the hold.
  - **Effort:** xhigh.
- [ ] T12505 Drills
  - **Owns:** `packages/agents/src/snapshot/drill-kubernetes*.ts`, `packages/iac-templates/src/kubernetes/drill.ts`, with tests.
  - **Depends:** T12504.
  - **Accept:** FR-12510 without the schedule, D9. On k3s with its policy controller on, the drill passes. With it off, the drill
    stops before it opens the data. Nothing stays behind, also after a stop.
  - **Effort:** high.
- [ ] T12506 Day to day
  - **Owns:** `packages/agents/src/{status,drift,logs,rotate,rollback,destroy}/kubernetes*.ts`, with tests.
  - **Depends:** T12503.
  - **Accept:** FR-12506, FR-12511, FR-12512, D6's rotation, D10, D11. A rotation stopped at each step goes on or is undone.
    A Pod on a lost node is reported and never force-deleted. From #797's review: `destroy` and `drift` name the kept volume
    and Secret, `destroy` no longer calls the database external, and the texts that point to `logs` and `status` are true.
    The role has `delete` on volumes only because `destroy --delete-data` and the drill need it.
  - **Effort:** xhigh.

## Wave 2: the other databases

- [ ] T12507 MySQL, MariaDB, MongoDB and Valkey
  - **Owns:** the tables of `packages/iac-templates/src/kubernetes/**`, with tests.
  - **Depends:** T12505, T12506.
  - **Accept:** FR-12502. Each passes T12502 to T12506's container tests, with its own grace period, decided from its official
    documentation or a measured stop and written into `research.md`.
  - **Effort:** high.
- [ ] T12508 The guide, MCP, skills and the ADR
  - **Owns:** `docs/guide/{kubernetes,databases,snapshots}.md`, `docs/e2e-coverage.md`, `docs/e2e.md`, `plugin/skills/**`,
    `packages/mcp-server/src/**`, ADR 0046's amendment.
  - **Depends:** T12507.
  - **Accept:** the guide says what one copy means, what a deleted volume does on EKS, GKE, AKS and k3s, what isn't enforced
    everywhere, and who can delete the copies.
  - **Effort:** high.
- [ ] T12509 A live check on a managed cluster (in the founder's queue: it costs money)

## Wave 3: drills on a schedule

The founder approved the words in the constitution on 2027-01-02 (1.20.0). It goes into the same pull request.

- [ ] T12510 Drills on a schedule
  - **Owns:** the drill's renderer and phases from wave 2, `packages/agents/src/{status,secure,drift}/**` (the cluster's part),
    `docs/guide/**`, `docs/adr/0034-*.md` (a note that clusters follow it), with tests.
  - **Depends:** T12508.
  - **Accept:** D9's schedule. A manifest plan approved by hash installs, changes and removes it, and a plan without it renders as
    before. Each bound of the constitution has a test: the Pods have no service account token and no rights in the cluster; no key
    that opens the copies is in the cluster, and the plan is refused if one would be; the drill proves that it reaches no network
    before it opens the data, and where the cluster doesn't enforce that, it stops, deletes the dump and says so; `status` shows it.
    The dump and the throwaway database are gone after success, failure, a time limit and a node that disappears, and the next run
    clears what an earlier one left. It never runs beside a snapshot, a restore or another drill. `status` shows the last drill and
    its age, and `secure` warns when one failed or is late. k3s tests: a drill that passes, a broken dump, a cluster without network
    policies, and a full scratch volume.
  - **Effort:** xhigh.
