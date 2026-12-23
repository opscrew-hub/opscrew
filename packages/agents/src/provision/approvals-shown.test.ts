/**
 * Every place that asks for an approval while `opscrew provision` applies, with what a
 * `--plan-only` run does about it, so that none is added without deciding that. A new approval,
 * or a file of them this table doesn't know, fails the test.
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
  "aws/operations.ts": { elsewhere: 4 },
  "aws/provision.ts": { planned: 1 },
  "azure/operations.ts": { elsewhere: 3 },
  "azure/provision.ts": { planned: 1 },
  "check/host.ts": { planned: 1 },
  "check/pause.ts": { applying: 1 },
  "check/reports.ts": { planned: 1 },
  "check/secrets.ts": { applying: 1 },
  "check/uptime.ts": { planned: 1 },
  "dnssrv/records.ts": { planned: 2 },
  "gcp/operations.ts": { elsewhere: 3 },
  "gcp/provision.ts": { planned: 1 },
  "home/records.ts": { planned: 1 },
  // The second one takes a hosting account's site down (`opscrew destroy`).
  "hosting/common.ts": { planned: 1, elsewhere: 1 },
  "hosting/provision.ts": { applying: 1 },
  "hosting/snapshot.ts": { elsewhere: 1 },
  "localhost/destroy.ts": { elsewhere: 1 },
  "localhost/provision.ts": { planned: 1 },
  "localhost/trust.ts": { elsewhere: 1 },
  "network/apply.ts": { planned: 1 },
  "portainer/run.ts": { planned: 3 },
  "previews/destroy.ts": { elsewhere: 1 },
  "previews/setup.ts": { planned: 2 },
  "provision/autoscale-pool.ts": { elsewhere: 1 },
  "provision/autoscale.ts": { planned: 4 },
  "provision/crash-loop.ts": { planned: 1 },
  "provision/data-encryption.ts": { planned: 5 },
  "provision/deploy-branch.ts": { applying: 1 },
  "provision/edge-origin-token.ts": { planned: 1 },
  "provision/fastly-origin-mtls.ts": { planned: 1 },
  "provision/game-agent.ts": { planned: 1 },
  "provision/git-platform.ts": { applying: 4 },
  "provision/linuxgsm.ts": { planned: 1 },
  // The certificate's upload stops a --plan-only run; its deletion and the filters are planned.
  "provision/load-balancer.ts": { planned: 2, stops: 1 },
  "provision/mail-server.ts": { planned: 1 },
  "provision/monitoring.ts": { planned: 1 },
  "provision/network.ts": { planned: 1 },
  "provision/own-swarm.ts": { planned: 1 },
  "provision/own.ts": { planned: 4 },
  "provision/plan-apply.ts": { planned: 1 },
  "provision/portainer-flow.ts": { planned: 1 },
  "provision/postgres-enable-extension.ts": { planned: 1 },
  "provision/postgres-logins.ts": { planned: 1 },
  "provision/postgres-rebuild-activate.ts": { planned: 1 },
  "provision/postgres-rebuild-cancel.ts": { planned: 1 },
  "provision/postgres-rebuild-execute.ts": { planned: 1 },
  "provision/postgres-rebuild-retire.ts": { elsewhere: 1 },
  "provision/postgres-rebuild-stage.ts": { planned: 1 },
  "provision/publish.ts": { applying: 3 },
  "provision/replica.ts": { named: 2 },
  "provision/secrets.ts": { applying: 3 },
  "provision/shared-cloudflare.ts": { planned: 1 },
  "provision/stale-root.ts": { applying: 1 },
  "provision/storage.ts": { planned: 1 },
  "runners/cloud.ts": { planned: 1 },
  "runners/github.ts": { applying: 1 },
  // Setting a machine up, taking it back and forgetting it are `opscrew runner host`'s.
  "runners/machine.ts": { planned: 2, elsewhere: 3 },
  "serverless/pages/step.ts": { planned: 1 },
  "shared/approvals.ts": { shared: 1 },
  "shared/files.ts": { applying: 2 },
  "shared/host-plan.ts": { shared: 2 },
  "shared/managed-dns-removal.ts": { elsewhere: 1 },
  "shared/managed-dns.ts": { planned: 1 },
  "shared/own-server.ts": { applying: 1 },
  "shared/server-firewall.ts": { planned: 1 },
  "shared/wait.ts": { applying: 2 },
  "storage-server/provision.ts": { planned: 3 },
};

/** Where provision's approvals are; the other commands' folders ask for their own. */
const FOLDERS = [
  "aws",
  "azure",
  "check",
  "dnssrv",
  "gcp",
  "home",
  "hosting",
  "localhost",
  "network",
  "portainer",
  "previews",
  "provision",
  "runners",
  "serverless",
  "shared",
  "storage-server",
];

const CALL =
  /(?<!function )\b(?:approvals\.request|requestApproval|approveAndApplyHostPlan|approveHostPlan)\(/g;

/** How many approvals each source file of {@link FOLDERS} asks for, comments left out. */
function approvalsAsked(): Record<string, number> {
  const source = path.resolve(import.meta.dirname, "..");
  const asked: Record<string, number> = {};
  for (const folder of FOLDERS) {
    for (const entry of readdirSync(path.join(source, folder), { recursive: true })) {
      const file = `${folder}/${String(entry).replaceAll("\\", "/")}`;
      if (!/\.ts$/.test(file) || /\.(test|fakes)\.ts$|__fixtures__/.test(file)) continue;
      const calls = readFileSync(path.join(source, file), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
        .flatMap((line) => line.match(CALL) ?? []).length;
      if (calls > 0) asked[file] = calls;
    }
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
