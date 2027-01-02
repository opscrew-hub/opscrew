/**
 * Every place in this package that asks for an approval, with what a `--plan-only` run of
 * `opscrew provision` does about it, so that none is added without deciding that. A new approval,
 * or a file of them this table doesn't know, fails the test, whichever folder it is in.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * - `planned`: the plan is made and shown by `--plan-only` too, with its hash in the result.
 * - `named`: a sentence of `later` says that it is left, when it is.
 * - `stops`: `--plan-only` stops with what has to be approved first.
 * - `applying`: no plan of the target: the repository's files, branches and pull request, the CI
 *   secrets and settings, a host key to trust, the restart of a server just created. Asked for in
 *   the run that applies, which the texts of a plan say still has steps to finish.
 * - `shared`: the function the others ask through.
 * - `elsewhere`: other commands ask here, never provision.
 */
type Shown = "planned" | "named" | "stops" | "applying" | "shared" | "elsewhere";

/** The approvals each file asks for, by how `--plan-only` shows them. */
const APPROVALS: Record<string, Partial<Record<Shown, number>>> = {
  "adapt/run.ts": { elsewhere: 3 },
  "addons/run.ts": { elsewhere: 1 },
  "app-control/cloud.ts": { elsewhere: 1 },
  "app-control/maintenance.ts": { elsewhere: 1 },
  "app-control/portainer.ts": { elsewhere: 1 },
  "app-control/run.ts": { elsewhere: 1 },
  "aws/operations.ts": { elsewhere: 2 },
  "aws/provision.ts": { planned: 1 },
  "azure/operations.ts": { elsewhere: 1 },
  "azure/provision.ts": { planned: 1 },
  "benchmark/run.ts": { elsewhere: 1 },
  "check/host.ts": { planned: 1 },
  "check/pause.ts": { applying: 1 },
  "check/reports.ts": { planned: 1 },
  "check/secrets.ts": { applying: 1 },
  "check/uptime.ts": { planned: 1 },
  "cloudflare-move/abort.ts": { elsewhere: 2 },
  "cloudflare-move/buckets.ts": { elsewhere: 3 },
  "cloudflare-move/connector-stacks.ts": { elsewhere: 1 },
  "cloudflare-move/connector.ts": { elsewhere: 1 },
  "cloudflare-move/deploy-secrets.ts": { elsewhere: 1 },
  "cloudflare-move/finish-point.ts": { elsewhere: 2 },
  "cloudflare-move/lost.ts": { elsewhere: 1 },
  "cloudflare-move/switch.ts": { elsewhere: 1 },
  "cloudflare-move/zone.ts": { elsewhere: 1 },
  "crypt/unlock.ts": { elsewhere: 1 },
  "destroy/balancer-certificate.ts": { elsewhere: 1 },
  "destroy/common.ts": { elsewhere: 2 },
  // A server that leaves the plan: its delete protection is lifted before the plan can be made.
  "destroy/deletion.ts": { stops: 1 },
  "destroy/kubernetes.ts": { elsewhere: 1 },
  "destroy/mail-dns.ts": { elsewhere: 1 },
  "destroy/own-swarm.ts": { elsewhere: 4 },
  "destroy/own.ts": { elsewhere: 1 },
  "destroy/portainer-beside.ts": { elsewhere: 2 },
  "destroy/portainer.ts": { elsewhere: 2 },
  "destroy/previews.ts": { elsewhere: 2 },
  "destroy/run.ts": { elsewhere: 2 },
  "destroy/serverless.ts": { elsewhere: 1 },
  "destroy/servers.ts": { elsewhere: 3 },
  "destroy/storage.ts": { elsewhere: 1 },
  "dnssrv/records.ts": { planned: 2 },
  "domain/buy.ts": { elsewhere: 3 },
  "domain/connect.ts": { elsewhere: 3 },
  "domain/mail-dns.ts": { planned: 1 },
  "domain/manage.ts": { elsewhere: 2 },
  "domain/project.ts": { elsewhere: 1 },
  "game-migrate/end.ts": { elsewhere: 1 },
  "game-migrate/run.ts": { elsewhere: 1 },
  "game-steam/guard.ts": { elsewhere: 1 },
  "gcp/operations.ts": { elsewhere: 1 },
  "gcp/provision.ts": { planned: 1 },
  "gitea/run.ts": { elsewhere: 2 },
  "headscale/run.ts": { elsewhere: 2 },
  "home/records.ts": { planned: 1 },
  // The second one takes a hosting account's site down (`opscrew destroy`).
  "hosting/common.ts": { planned: 1, elsewhere: 1 },
  "hosting/provision.ts": { applying: 1 },
  "hosting/snapshot.ts": { elsewhere: 1 },
  "init/gitignore.ts": { elsewhere: 1 },
  "interview/hosting.ts": { elsewhere: 1 },
  "localhost/destroy.ts": { elsewhere: 1 },
  "localhost/provision.ts": { planned: 1 },
  "localhost/trust.ts": { elsewhere: 1 },
  "mail/send-test.ts": { elsewhere: 1 },
  "move/finish.ts": { elsewhere: 1 },
  "move/window.ts": { named: 1 },
  "network/apply.ts": { planned: 1 },
  "portainer/run.ts": { planned: 3 },
  "previews/destroy.ts": { elsewhere: 1 },
  "previews/gate-stack.ts": { planned: 1 },
  "previews/setup.ts": { planned: 2 },
  "previews/swarm.ts": { planned: 2, elsewhere: 1 },
  "promote/run.ts": { elsewhere: 1 },
  "promote/site.ts": { elsewhere: 1 },
  "provision/autoscale-pool.ts": { elsewhere: 1 },
  // The program for servers on demand is planned too; `opscrew rotate network` renews its keys.
  "provision/autoscale.ts": { planned: 6, elsewhere: 1 },
  "provision/crash-loop.ts": { planned: 4 },
  "provision/data-encryption.ts": { planned: 5 },
  "provision/deploy-branch.ts": { applying: 1 },
  // The certificate an edge issues only later (#599) is named: a plan of the infrastructure again.
  "provision/dnssrv-edge.ts": { planned: 2 },
  "provision/edge-origin-token.ts": { planned: 1 },
  "provision/fastly-origin-mtls.ts": { planned: 1 },
  "provision/game-agent.ts": { planned: 1 },
  "provision/git-platform.ts": { applying: 4 },
  // This computer's values may be older than the app's: a plan stops, a terminal's run asks.
  "provision/known-values.ts": { stops: 1 },
  "provision/kubernetes.ts": { planned: 1 },
  "provision/linuxgsm.ts": { planned: 1 },
  // The certificate's upload stops a --plan-only run; its deletion and the filters are planned.
  "provision/load-balancer.ts": { planned: 2, stops: 1 },
  // `provision --server-lost <name>`, a command of its own that takes no --plan-only.
  "provision/lost-extra.ts": { elsewhere: 1 },
  "provision/mail-server.ts": { planned: 1 },
  "provision/monitoring.ts": { planned: 1 },
  "provision/network.ts": { planned: 1 },
  "provision/own-swarm.ts": { planned: 6 },
  "provision/own.ts": { planned: 4 },
  // An edited pipeline this run can't work with (#749): replaced only when the user agrees.
  "provision/pipeline-needs.ts": { stops: 1 },
  "provision/plan-apply.ts": { planned: 1 },
  // The servers on demand that left the plan: one plan, by the program on `app` or from here.
  "provision/pool-from-here.ts": { planned: 1 },
  "provision/pool-removal.ts": { planned: 2 },
  "provision/portainer-flow.ts": { planned: 5 },
  "provision/postgres-enable-extension.ts": { planned: 1 },
  "provision/postgres-logins.ts": { planned: 1 },
  "provision/postgres-rebuild-activate.ts": { planned: 1 },
  "provision/postgres-rebuild-cancel.ts": { planned: 1 },
  "provision/postgres-rebuild-execute.ts": { planned: 1 },
  "provision/postgres-rebuild-retire.ts": { elsewhere: 1 },
  "provision/postgres-rebuild-stage.ts": { planned: 1 },
  // The restart is of a server that just joined, in the run that applies; its interface is planned.
  "provision/private-network.ts": { planned: 1, applying: 1 },
  // Publishing a promotion during a Cloudflare move: its hash is in the result (`promotion`).
  "provision/promotion.ts": { planned: 1 },
  "provision/publish.ts": { applying: 3 },
  "provision/replica.ts": { named: 2 },
  "provision/secrets-consent.ts": { applying: 1 },
  "provision/secrets.ts": { applying: 3 },
  // The removal of its store ends a move back, once the deploys read the Git host again (122).
  "provision/server-secrets.ts": { planned: 1, applying: 1 },
  "provision/server-secrets-move.ts": { applying: 1 },
  "provision/shared-cloudflare.ts": { planned: 1 },
  "provision/stale-root.ts": { applying: 1 },
  "provision/storage.ts": { planned: 1 },
  "publish/run.ts": { elsewhere: 1 },
  "reboot/run.ts": { elsewhere: 1 },
  "replica/left-over.ts": { elsewhere: 1 },
  "replica/promote.ts": { elsewhere: 2 },
  "replica/rebuild.ts": { elsewhere: 1 },
  "retarget/gave-up.ts": { elsewhere: 1 },
  "retarget/lost-restore.ts": { elsewhere: 1 },
  "retarget/lost.ts": { elsewhere: 2 },
  "retarget/managed-back-end.ts": { elsewhere: 4 },
  "retarget/managed-back-window.ts": { elsewhere: 2 },
  "retarget/managed-end.ts": { elsewhere: 3 },
  "retarget/managed-rest.ts": { elsewhere: 1 },
  "retarget/managed-side.ts": { elsewhere: 1 },
  "retarget/managed-switch.ts": { elsewhere: 2 },
  "retarget/network.ts": { elsewhere: 1 },
  "retarget/plans.ts": { elsewhere: 1 },
  "retarget/sides/own.ts": { elsewhere: 1 },
  "retarget/sides/portainer.ts": { elsewhere: 1 },
  "retarget/switch.ts": { elsewhere: 1 },
  "retarget/window.ts": { elsewhere: 1 },
  "rollback/kubernetes.ts": { elsewhere: 1 },
  "rollback/resume.ts": { elsewhere: 1 },
  "rotate/addons-beszel.ts": { elsewhere: 1 },
  "rotate/addons-portainer.ts": { elsewhere: 1 },
  "rotate/app-site.ts": { elsewhere: 2 },
  // The second takes the login away that the last rotation left. `opscrew rotate database
  // --plan-only` shows it; a provision only says that the login is still there.
  "rotate/cloud-database.ts": { elsewhere: 2 },
  "rotate/cloud-email.ts": { elsewhere: 1 },
  "rotate/cloud-storage.ts": { elsewhere: 1 },
  "rotate/data-key.ts": { elsewhere: 2 },
  "rotate/edge-origin-token.ts": { elsewhere: 1 },
  "rotate/infra-connectors.ts": { elsewhere: 1 },
  "rotate/infra.ts": { elsewhere: 2 },
  "rotate/keys.ts": { elsewhere: 1 },
  "rotate/kubernetes-databases.ts": { elsewhere: 1 },
  "rotate/kubernetes.ts": { elsewhere: 1 },
  "rotate/network.ts": { elsewhere: 1 },
  "rotate/plan.ts": { elsewhere: 2 },
  "rotate/portainer-localhost.ts": { elsewhere: 2 },
  "rotate/registry-token.ts": { elsewhere: 1 },
  "rotate/storage.ts": { elsewhere: 2 },
  "rotate/tokens.ts": { elsewhere: 1 },
  "runners/cloud.ts": { planned: 1 },
  "runners/github.ts": { applying: 1 },
  "runners/label.ts": { elsewhere: 1 },
  // Setting a machine up, taking it back and forgetting it are `opscrew runner host`'s.
  "runners/machine.ts": { planned: 2, elsewhere: 3 },
  "scaling/canary.ts": { elsewhere: 2 },
  "secrets/copy.ts": { applying: 1 },
  "secrets/recipients.ts": { applying: 1 },
  "secure/public-ssh.ts": { elsewhere: 1 },
  "serverless/pages/step.ts": { planned: 1 },
  "shared/approvals.ts": { shared: 1 },
  // A destroy asks here to delete the app's files.
  "shared/cloud-bucket-life.ts": { elsewhere: 1 },
  "shared/files.ts": { applying: 2 },
  "shared/host-plan.ts": { shared: 2 },
  "shared/managed-cloud.ts": { elsewhere: 2 },
  "shared/managed-dns-left.ts": { planned: 1 },
  "shared/managed-dns-removal.ts": { elsewhere: 1 },
  "shared/managed-dns.ts": { planned: 1 },
  "shared/own-server.ts": { applying: 1 },
  "shared/server-firewall.ts": { planned: 1 },
  "shared/wait.ts": { applying: 2 },
  "shares/join.ts": { elsewhere: 1 },
  "snapshot/cloud-files.ts": { elsewhere: 1 },
  "snapshot/cloud-drill.ts": { elsewhere: 2 },
  // The restore, its --undo, and first the login of a look where OpsCrew has no password of the
  // app's: `opscrew restore --plan-only` stops at the first one asked for and shows it whole.
  "snapshot/cloud-restore.ts": { elsewhere: 3 },
  "snapshot/cloud.ts": { elsewhere: 1 },
  "snapshot/cold-fence.ts": { elsewhere: 1 },
  "snapshot/delete.ts": { elsewhere: 1 },
  "snapshot/drill-hosting.ts": { elsewhere: 1 },
  "snapshot/drill-portainer.ts": { elsewhere: 1 },
  "snapshot/drill.ts": { elsewhere: 3 },
  "snapshot/offsite.ts": { elsewhere: 1 },
  "snapshot/restore-checks.ts": { elsewhere: 1 },
  "snapshot/drill-kubernetes.ts": { elsewhere: 2 },
  "snapshot/restore-kubernetes.ts": { elsewhere: 1 },
  "snapshot/restore-mail-server.ts": { elsewhere: 1 },
  "snapshot/server.ts": { elsewhere: 2 },
  "snapshot/swarm.ts": { elsewhere: 1 },
  // Provision takes one before it changes a PostgreSQL's logins.
  "snapshot/take.ts": { applying: 1 },
  "storage-server/provision.ts": { planned: 3 },
  "tuning/index.ts": { planned: 1 },
  "values/index.ts": { elsewhere: 2 },
  "vpn/grants.ts": { elsewhere: 1 },
  "vpn/mesh.ts": { elsewhere: 3 },
  // Granting and revoking an admin page are `opscrew vpn`'s; provision plans its rules in network/.
  "vpn/pages.ts": { elsewhere: 2 },
  "wordpress/install.ts": { elsewhere: 1 },
};

const CALL =
  /(?<!function )\b(?:approvals\.request|requestApproval|approveAndApplyHostPlan|approveHostPlan)\(/g;

/** How many approvals each source file of this package asks for, comments left out. */
function approvalsAsked(): Record<string, number> {
  const source = path.resolve(import.meta.dirname, "..");
  const asked: Record<string, number> = {};
  for (const entry of readdirSync(source, { recursive: true })) {
    const file = String(entry).replaceAll("\\", "/");
    if (!/\.ts$/.test(file) || /\.(test|fakes)\.ts$|__fixtures__/.test(file)) continue;
    const calls = readFileSync(path.join(source, file), "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
      .flatMap((line) => line.match(CALL) ?? []).length;
    if (calls > 0) asked[file] = calls;
  }
  return asked;
}

describe("the approvals provision asks for", () => {
  it("are each one that --plan-only plans, names or leaves to the run that applies", () => {
    const known = Object.fromEntries(
      Object.entries(APPROVALS).map(([file, shown]) => [
        file,
        Object.values(shown).reduce((sum, count) => sum + count, 0),
      ]),
    );
    expect(approvalsAsked()).toEqual(known);
  });
});
