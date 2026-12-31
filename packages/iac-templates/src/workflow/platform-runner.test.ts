import { spawnSync } from "node:child_process";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { homePlan, testContext, testPlan } from "../__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { nativePlan } from "./__fixtures__/native-servers";
import { renderWorkflow } from "./index";

/** The workflows of an environment whose jobs run on a runner OpsCrew installs (feature 102). */

const HOSTS = {
  "gitlab-ci": { registry: "gitlab-registry" },
  "forgejo-actions": { registry: "forgejo-registry", host: "git.example.com" },
  "gitea-actions": { registry: "gitea-registry", host: "git.example.com" },
} as const;

const RUNNERS = {
  server: { runner: "server" },
  host: { runner: "host", runnerHost: { name: "builder", arch: "amd64" } },
} as const;

function on(
  plan: DeployPlan,
  provider: keyof typeof HOSTS,
  environment: Record<string, unknown>,
): DeployPlan {
  const { workflowPath: _, ...cicd } = plan.cicd;
  return DeployPlanSchema.parse({
    ...plan,
    cicd: { ...cicd, provider, ...HOSTS[provider] },
    environment,
  });
}

const web = () => testPlan({ domain: "shop.example.com" });

type Job = Record<string, unknown> & { script?: string[]; tags?: string[] };

function gitlabJobs(plan: DeployPlan): [string, Job][] {
  const docs = parseAllDocuments(renderWorkflow(plan, testContext()).content);
  const last = docs.at(-1)?.toJS() as Record<string, Job>;
  return Object.entries(last).filter(([, job]) => Array.isArray(job?.script));
}

const BASH = findExecutable("bash");

/** Runs `script`'s CPU check as each kind of machine, and returns the check's place in it. */
function expectCpuCheck(script: readonly string[], server: "amd64" | "arm64", fix: string): number {
  const index = script.findIndex((line) => line.includes("uname -m"));
  expect(index).toBeGreaterThan(-1);
  if (BASH === undefined) return index;
  for (const [machine, arch] of [
    ["x86_64", "amd64"],
    ["aarch64", "arm64"],
  ] as const) {
    const run = spawnSync(BASH, ["-c", `uname() { echo ${machine}; }\n${script[index]}`], {
      encoding: "utf8",
    });
    expect(run.status, machine).toBe(arch === server ? 0 : 1);
    if (arch !== server) expect(run.stderr).toContain(fix);
  }
  return index;
}

describe("GitLab on a runner of the user's own", () => {
  it.each([
    ["server", ["deploy", "rollback"]],
    ["host", ["build", "deploy", "verify", "rollback", "label"]],
  ] as const)(
    "gives the %s runner the jobs %j, none of which needs an image or a service",
    (where, own) => {
      for (const plan of [web(), nativePlan("hetzner")]) {
        const jobs = gitlabJobs(on(plan, "gitlab-ci", RUNNERS[where]));
        expect(jobs.map(([id]) => id)).toEqual(
          plan.gameServer === undefined
            ? ["build", "deploy", "verify", "rollback", "label"]
            : ["deploy"],
        );
        for (const [id, job] of jobs.filter(([id]) => (own as readonly string[]).includes(id))) {
          expect(job.tags, id).toEqual([`opscrew-${plan.app.name}-prod`]);
          expect(Object.keys(job), id).not.toEqual(
            expect.arrayContaining([expect.stringMatching(/^(image|services|before_script)$/)]),
          );
          const script = job.script?.join("\n") ?? "";
          // Not even the switch script's own logout names GitHub's registry.
          expect(script, id).not.toMatch(/\bapk\b|github|ghcr/i);
          if (BASH === undefined) continue;
          const syntax = spawnSync(BASH, ["-n"], { input: script, encoding: "utf8" });
          expect(syntax.stderr, id).toBe("");
        }
      }
    },
  );

  it("never builds on the server: its other jobs are those of GitLab's own runners, untagged", () => {
    const of = (runner: "server" | "github") =>
      Object.fromEntries(gitlabJobs(on(web(), "gitlab-ci", { runner })));
    const [server, hosted] = [of("server"), of("github")];
    for (const id of ["build", "verify", "label"]) {
      expect(server[id]?.tags, id).toBeUndefined();
      expect(server[id], id).toEqual(hosted[id]);
    }
    // The server logs in to the registry with the job's token, in the app's own Docker settings.
    expect(server.deploy?.script?.join("\n")).toMatch(
      /"\$CI_JOB_TOKEN" \| DOCKER_CONFIG=\/srv\/apps\/shop\/\.docker docker login/,
    );
    // It ends with that login gone, whatever the logout by name did.
    expect(server.deploy?.script?.find((line) => line.startsWith("cleanup_logout()"))).toContain(
      "|| true; rm -f /srv/apps/shop/.docker/config.json;",
    );
  });

  it.each(["github", "server"] as const)(
    "stops the build on a runner without the server's CPU (runner: %s)",
    (runner) => {
      for (const arch of ["amd64", "arm64"] as const) {
        const jobs = Object.fromEntries(
          gitlabJobs(on(testPlan({ provider: "own", arch }), "gitlab-ci", { runner })),
        );
        const script = jobs.build?.script ?? [];
        const check = expectCpuCheck(script, arch, "environment.runner host");
        expect(check).toBeLessThan(script.findIndex((line) => line.includes("docker login")));
        for (const id of ["deploy", "verify", "rollback", "label"]) {
          expect(jobs[id]?.script?.join("\n"), id).not.toContain("uname -m");
        }
      }
    },
  );

  it("stops a preview's build on a runner without the server's CPU", () => {
    const plan = on(previewPlan(), "gitlab-ci", previewPlan().environment ?? {});
    const script = gitlabJobs(plan).find(([id]) => id.startsWith("preview_up"))?.[1].script ?? [];
    const check = expectCpuCheck(script, "amd64", "Give this project an x86-64 runner");
    expect(check).toBeLessThan(script.findIndex((line) => line.includes("docker login")));
    // Previews never use a runner machine, so the message doesn't offer one.
    expect(script[check]).not.toContain("environment.runner");
  });

  it("needs no CPU check on a runner machine, whose CPU the plan already matched", () => {
    for (const [id, job] of gitlabJobs(on(web(), "gitlab-ci", RUNNERS.host))) {
      expect(job.script?.join("\n"), id).not.toContain("uname -m");
    }
  });

  it("keeps the deploy key on a runner machine only while the job runs", () => {
    for (const plan of [web(), nativePlan("hetzner")]) {
      for (const [id, job] of gitlabJobs(on(plan, "gitlab-ci", RUNNERS.host))) {
        if (id !== "deploy" && id !== "rollback") continue;
        const script = job.script ?? [];
        expect(script.join("\n"), id).not.toContain("~/.ssh");
        expect(script.indexOf("trap remove_ssh_dir EXIT"), id).toBeGreaterThan(-1);
        expect(script.indexOf("trap remove_ssh_dir EXIT"), id).toBeLessThan(
          script.findIndex((line) => line.includes("id_deploy")),
        );
        // The exit has one trap: the registry's logout, which removes the folder as well.
        const logout = script.find((line) => line.startsWith("cleanup_logout()"));
        if (logout !== undefined) expect(logout, id).toContain("remove_ssh_dir");
      }
    }
  });

  it("checks a home server's app without the router leading the request back in", () => {
    const verify = (environment: "server" | "host") => {
      const plan = on(homePlan({ proxied: false }), "gitlab-ci", RUNNERS[environment]);
      const job = gitlabJobs(plan).find(([id]) => id === "verify")?.[1];
      expect(job?.tags).toEqual([`opscrew-${plan.app.name}-prod`]);
      return job?.script?.[0];
    };
    // The look for the page of a closed app (107), then the check itself.
    expect(verify("server")).toMatch(
      /^if curl -s --resolve \S+:443:127\.0\.0\.1 .*; else curl -fsS --resolve \S+:443:127\.0\.0\.1 /,
    );
    expect(verify("host")).toMatch(
      /^EDGE="\$\(.*OPSCREW_HOST.*curl -fsS --connect-to "\S+:443:\$EDGE:443" /,
    );
  });

  it("refuses a runner machine whose CPU is not the server's, since it builds the image there", () => {
    const plan = on(web(), "gitlab-ci", {
      runner: "host",
      runnerHost: { name: "pi", arch: "arm64" },
    });
    expect(() => renderWorkflow(plan, testContext())).toThrow(
      "The runner machine pi is arm64 and the server is amd64",
    );
  });

  it("leaves the jobs of GitLab's own runners as they were", () => {
    for (const [id, job] of gitlabJobs(on(web(), "gitlab-ci", { runner: "github" }))) {
      expect(job.tags, id).toBeUndefined();
      expect(job.image, id).toBeDefined();
      expect(job.script?.join("\n"), id).not.toMatch(/OPSCREW_SSH_DIR|buildx version/);
    }
  });
});

it("leaves the build on GitHub without a CPU check, since its runners are chosen by CPU", () => {
  const { content } = renderWorkflow(testPlan({ provider: "own", arch: "arm64" }), testContext());
  expect(parse(content).jobs.build["runs-on"]).toBe("ubuntu-24.04-arm");
  expect(content).not.toContain("this runner is not");
});

describe.each(["forgejo-actions", "gitea-actions"] as const)(
  "%s on a runner of the user's own",
  (provider) => {
    it("never has the deploy tags' job, also for a plan from before the setting was refused", () => {
      const plan = on(web(), provider, { runner: "github" });
      const render = (enabled: boolean) =>
        renderWorkflow(
          { ...plan, cicd: { ...plan.cicd, deployTags: { enabled, release: true } } },
          testContext(),
        ).content;
      expect(render(true)).toBe(render(false));
      expect(parse(render(true)).jobs).not.toHaveProperty("tag");
    });

    it("stops the build on a runner without the server's CPU, before anything else", () => {
      for (const arch of ["amd64", "arm64"] as const) {
        for (const runner of ["github", "server"] as const) {
          const plan = on(testPlan({ provider: "own", arch }), provider, { runner });
          const { jobs } = parse(renderWorkflow(plan, testContext()).content) as {
            jobs: Record<string, { steps: { run?: string }[] }>;
          };
          const cpu = arch === "arm64" ? "ARM64" : "x86-64";
          const script = jobs.build?.steps.map((step) => step.run ?? "") ?? [];
          expect(
            expectCpuCheck(script, arch, `Give the ubuntu-latest label to an ${cpu} runner`),
          ).toBe(0);
          expect(jobs.deploy?.steps.map((step) => step.run ?? "").join("\n")).not.toContain(
            "this runner is not",
          );
        }
      }
    });

    it("gives it the deploy job, which takes only actions/checkout from elsewhere", () => {
      for (const plan of [web(), nativePlan("hetzner")]) {
        for (const environment of Object.values(RUNNERS)) {
          const { content } = renderWorkflow(on(plan, provider, environment), testContext());
          const { jobs } = parse(content) as {
            jobs: Record<string, { "runs-on": string; steps: { uses?: string; run?: string }[] }>;
          };
          const label = `opscrew-${plan.app.name}-prod`;
          // Image retention knows only GitHub's packages API.
          expect(jobs).not.toHaveProperty("prune");
          expect(content).not.toContain("api.github.com");
          const own = Object.entries(jobs).filter(([, job]) => job["runs-on"] === label);
          expect(own.map(([id]) => id)).toEqual(["deploy"]);
          const steps = own[0]?.[1].steps ?? [];
          const uses = steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses]));
          expect(uses.every((action) => action.startsWith("actions/checkout@"))).toBe(true);
          const shell = steps.map((step) => step.run ?? "").join("\n");
          expect(shell).not.toMatch(/github\.com|ghcr\.io/);
        }
      }
    });
  },
);
