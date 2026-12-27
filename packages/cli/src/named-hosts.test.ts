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
      found.filter((one) => !excepted(one)).map(({ at }) => at),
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
