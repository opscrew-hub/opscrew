import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { comparisonsUnder } from "@opscrew/core/testing";
import { CICD_HOSTS, ManagedCloudProviderSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";

/**
 * Shared code never asks for a cloud or a Git host by its name: it reads what differs from the
 * one table that has a row for each (feature 119). For a cloud: `packages/agents/src/clouds`, and
 * below agents `MANAGED_CLOUD_NAMES`, `cloud-host.ts`, `schedule.ts` and secops' policies. For a
 * Git host: `cicd-hosts.ts`, iac-templates' `workflow/git-hosts.ts` and the platform's package.
 */

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

const CLOUDS = ManagedCloudProviderSchema.options;
const HOSTS = Object.values(CICD_HOSTS);

const COMPARED = {
  ids: [
    ...CLOUDS,
    ...Object.keys(CICD_HOSTS),
    // GitHub's registry is also what other hosts' pipelines may push to.
    ...HOSTS.map(({ registry }) => registry).filter((registry) => registry !== "ghcr"),
  ],
  // `github` and `gitea` alone are a runner and an add-on too.
  ownIds: HOSTS.map(({ platformId }) => platformId),
};

/** The files that belong to one cloud or one Git host, and the tables. */
const OWNERS = [
  ...CLOUDS.flatMap((id) => [
    new RegExp(`^agents/src/${id}/`),
    new RegExp(`^providers/${id}/`),
    new RegExp(`^plan-schema/src/${id}\\.ts$`),
    new RegExp(`^secops/src/policies/${id}\\.ts$`),
  ]),
  /^git-platforms\//,
  /^plan-schema\/src\/cicd-hosts\.ts$/,
  /^iac-templates\/src\/workflow\/(?:git-hosts|forgejo-gitea|gitlab|azure-pipelines|bitbucket-pipelines)\.ts$/,
];

const NOT_SHIPPED =
  /\.test\.ts$|(?:^|\/)(?:testing|generated|__fixtures__|__snapshots__)\/|\.fakes\.ts$/;

/** Each line that may name one, and why no table can hold it. */
const EXCEPTIONS: readonly { file: string; line: string; why: string }[] = [
  {
    file: "agents/src/design/serverless.ts",
    line: 'if (found !== undefined && found.platform.id !== "github") {',
    why: "GitHub Pages serves only a repository on GitHub, so nobody else is asked about it",
  },
  {
    file: "connectors/portainer/src/inspect.ts",
    line: 'case "azure":',
    why: "Portainer's name for a kind of environment, not the cloud",
  },
  {
    file: "plan-schema/src/plan.ts",
    line: 'if (target.provider !== "aws") return "arch" in target ? target.arch : "amd64";',
    why: "targetArch mirrors AWS's rule below the package that owns it; a test there compares both",
  },
  {
    file: "plan-schema/src/plan.ts",
    line: '} else if (registry === "bitbucket-packages") {',
    why: "one of Bitbucket's own rules, which only a plan for Bitbucket reaches",
  },
  {
    file: "plan-schema/src/cloud-host.ts",
    line: 'return target.provider === "aws" && "compute" in target && target.compute === "ec2-compose";',
    why: "the one place that says which cloud has a server a deploy reaches over SSH",
  },
];

/**
 * The files feature 119 has not come to yet. One that is clean may stay here, so that two people
 * never edit this list at once; T11916 deletes it.
 */
const PENDING: ReadonlySet<string> = new Set([
  "agents/src/advise/cloud.ts",
  "agents/src/advise/readings.ts",
  "agents/src/advise/rules/reliability.ts",
  "agents/src/app-control/cloud.ts",
  "agents/src/benchmark/look.ts",
  "agents/src/check/settings.ts",
  "agents/src/check/uptime.ts",
  "agents/src/declared/apply.ts",
  "agents/src/design/cloud-choices.ts",
  "agents/src/design/cloud-processes.ts",
  "agents/src/design/cloud-storage.ts",
  "agents/src/design/components.ts",
  "agents/src/design/data-encryption.ts",
  "agents/src/design/git-host.ts",
  "agents/src/design/managed-php.ts",
  "agents/src/design/plan.ts",
  "agents/src/design/run.ts",
  "agents/src/design/strategy.ts",
  "agents/src/destroy/common.ts",
  "agents/src/destroy/run.ts",
  "agents/src/drift/cloud.ts",
  "agents/src/drift/workflow.ts",
  "agents/src/environments/list.ts",
  "agents/src/home/outside-check.ts",
  "agents/src/home/texts.ts",
  "agents/src/init/checks.ts",
  "agents/src/interview/components.ts",
  "agents/src/logs/cloud.ts",
  "agents/src/promote/platforms.ts",
  "agents/src/provision/git-platform.ts",
  "agents/src/provision/mail-server.ts",
  "agents/src/provision/platform-environment.ts",
  "agents/src/provision/postgres-rebuild-retire.ts",
  "agents/src/provision/postgres-rebuild-stage.ts",
  "agents/src/provision/promotion.ts",
  "agents/src/provision/publish.ts",
  "agents/src/provision/render.ts",
  "agents/src/provision/run.ts",
  "agents/src/provision/shared-secrets.ts",
  "agents/src/provision/workflows-update.ts",
  "agents/src/replica/rebuild.ts",
  "agents/src/retarget/managed-back-check.ts",
  "agents/src/retarget/managed-rest.ts",
  "agents/src/retarget/managed-switch.ts",
  "agents/src/retarget/managed.ts",
  "agents/src/rotate/app-site.ts",
  "agents/src/rotate/cloud-database.ts",
  "agents/src/rotate/cloud.ts",
  "agents/src/rotate/edge-origin-token.ts",
  "agents/src/rotate/server.ts",
  "agents/src/runners/repository.ts",
  "agents/src/runners/status.ts",
  "agents/src/runners/words.ts",
  "agents/src/shared/cloud-bucket-life.ts",
  "agents/src/shared/cloud-bucket.ts",
  "agents/src/shared/cloud-parts.ts",
  "agents/src/shared/files.ts",
  "agents/src/shared/git-platform.ts",
  "agents/src/shared/host-deploy.ts",
  "agents/src/shared/managed-cloud.ts",
  "agents/src/shared/managed-place.ts",
  "agents/src/shared/phase-status.ts",
  "agents/src/shared/release-task.ts",
  "agents/src/shared/server-address.ts",
  "agents/src/shared/vps-target.ts",
  "agents/src/shared/workflow-digest.ts",
  "agents/src/snapshot/cloud-drill.ts",
  "agents/src/snapshot/cloud-files.ts",
  "agents/src/snapshot/cloud-restore-plan.ts",
  "agents/src/snapshot/cloud-restore-record.ts",
  "agents/src/snapshot/cloud-restore.ts",
  "agents/src/snapshot/cloud.ts",
  "agents/src/snapshot/deploy-at-work.ts",
  "agents/src/snapshot/drill.ts",
  "agents/src/snapshot/run.ts",
  "agents/src/snapshot/server.ts",
  "agents/src/status/cloud.ts",
  "agents/src/status/resources.ts",
  "agents/src/verify/run.ts",
  "cli/src/commands/interview.ts",
  "cli/src/commands/provision.ts",
  "cli/src/commands/rotate.ts",
  "iac-templates/src/drill/index.ts",
  "iac-templates/src/edge/index.ts",
  "iac-templates/src/predicates.ts",
  "iac-templates/src/runbook/observability.ts",
  "iac-templates/src/runbook/own.ts",
  "iac-templates/src/runtime/game-agent.ts",
  "iac-templates/src/runtime/index.ts",
  "iac-templates/src/workflow/build.ts",
  "iac-templates/src/workflow/game-agent.ts",
  "iac-templates/src/workflow/index.ts",
  "iac-templates/src/workflow/jobs.ts",
  "iac-templates/src/workflow/managed-release.ts",
  "iac-templates/src/workflow/shared.ts",
  "plan-schema/src/plan.ts",
  "plan-schema/src/schedule.ts",
  "secops/src/policies/plan.ts",
]);

/** The folders of the packages, from `packages/`. */
function packageDirs(): string[] {
  const folders = (dir: string) =>
    readdirSync(path.join(PACKAGES, dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.posix.join(dir, entry.name));
  return folders(".").flatMap((dir) => {
    const inside = folders(dir);
    return inside.includes(`${dir}/src`) ? [dir] : inside;
  });
}

/** Each line of shipped shared code that names one, as `package/src/file:line: text`. */
function named(): { file: string; line: string; at: string }[] {
  return packageDirs().flatMap((dir) => {
    const src = `${dir}/src`;
    const skip = (file: string) =>
      NOT_SHIPPED.test(file) || OWNERS.some((owner) => owner.test(`${src}/${file}`));
    return comparisonsUnder(path.join(PACKAGES, src), COMPARED, skip).map((hit) => {
      const [, file = "", line = ""] = /^(.*?):\d+: (.*)$/.exec(hit) ?? [];
      return { file: `${src}/${file}`, line, at: `${src}/${hit}` };
    });
  });
}

describe("clouds and Git hosts", () => {
  const found = named();
  const excepted = ({ file, line }: { file: string; line: string }) =>
    EXCEPTIONS.some((one) => one.file === file && one.line === line);

  it("are never asked for by name in shared code", () => {
    expect(
      found.filter((one) => !PENDING.has(one.file) && !excepted(one)).map(({ at }) => at),
      "read it from the table that has a row for every cloud or Git host (see the top of this file)",
    ).toEqual([]);
  });

  it("have no exception that nothing needs", () => {
    expect(
      EXCEPTIONS.filter(
        (one) => !found.some((hit) => hit.file === one.file && hit.line === one.line),
      ),
    ).toEqual([]);
  });
});
