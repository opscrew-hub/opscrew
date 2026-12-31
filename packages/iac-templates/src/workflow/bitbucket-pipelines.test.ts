// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and Bitbucket Pipelines syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { homePlan, testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import {
  bitbucketEnvironmentName,
  bitbucketImageBase,
  renderBitbucketPipeline,
} from "./bitbucket-pipelines";
import { deploySecretNamesFor, renderWorkflowFiles } from "./index";

const SH_BIN = findExecutable("sh");
const PINNED_TARGET = {
  host: "198.51.100.10",
  knownHosts: "198.51.100.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKeyForBitbucket062",
};

type Node = Record<string, unknown>;

function parsedDoc(content: string): Node {
  const doc = parseDocument(content);
  expect(doc.errors).toEqual([]);
  expect(doc.warnings).toEqual([]);
  return doc.toJS() as Node;
}

function collectScripts(doc: Node): Array<{ label: string; script: string }> {
  const out: Array<{ label: string; script: string }> = [];
  const pipelines = doc.pipelines as {
    branches: Record<string, Array<{ stage: { steps: Array<{ step: Node }> } }>>;
    custom: { rollback: Array<{ step?: Node }> };
  };
  for (const [branch, entries] of Object.entries(pipelines.branches)) {
    for (const entry of entries) {
      for (const item of entry.stage.steps) {
        const lines = item.step.script as string[];
        out.push({ label: `branch:${branch}:${String(item.step.name)}`, script: lines.join("\n") });
        const after = item.step["after-script"] as string[] | undefined;
        if (after !== undefined) {
          out.push({
            label: `branch:${branch}:${String(item.step.name)}:after-script`,
            script: after.join("\n"),
          });
        }
      }
    }
  }
  for (const entry of pipelines.custom.rollback) {
    if (entry.step !== undefined) {
      const lines = entry.step.script as string[];
      out.push({ label: `custom:rollback:${String(entry.step.name)}`, script: lines.join("\n") });
      const after = entry.step["after-script"] as string[] | undefined;
      if (after !== undefined) {
        out.push({
          label: `custom:rollback:${String(entry.step.name)}:after-script`,
          script: after.join("\n"),
        });
      }
    }
  }
  return out;
}

function bitbucketPlan(
  registry: "bitbucket-packages" | "ghcr" | "docker-hub",
  registryHost?: string,
) {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    cicd: {
      provider: "bitbucket-pipelines",
      registry,
      ...(registryHost !== undefined ? { registryHost } : {}),
      branch: "main",
    },
  });
}

describe("Bitbucket Cloud Pipelines renderer (Feature 062)", () => {
  it("computes the exact same image names as bitbucketContainerImage across all registries", () => {
    const ctx = testContext();
    expect(bitbucketImageBase(bitbucketPlan("bitbucket-packages"), ctx)).toBe(
      "crg.apkg.io/acme/shop",
    );
    expect(bitbucketImageBase(bitbucketPlan("ghcr", "ghcr.io/acme"), ctx)).toBe(
      "ghcr.io/acme/shop",
    );
    expect(bitbucketImageBase(bitbucketPlan("docker-hub", "docker.io/acme"), ctx)).toBe(
      "docker.io/acme/shop",
    );
  });

  it("uses digest-pinned IMAGES.dockerCli, stage-level opscrew-<env> deployment, wget health check, no shared docker cache, and pinned host/known_hosts", () => {
    const plan = bitbucketPlan("bitbucket-packages");
    expect(bitbucketEnvironmentName(plan)).toBe("opscrew-production");
    expect(plan.cicd.workflowPath).toBe("bitbucket-pipelines.yml");

    const [file] = renderWorkflowFiles(plan, { ...testContext(), pinnedTarget: PINNED_TARGET });
    expect(file.path).toBe("bitbucket-pipelines.yml");
    const doc = parsedDoc(file.content);

    // Pinned Docker CLI image (never unpinned docker:27-cli).
    expect(doc.image).toBe(IMAGES.dockerCli.ref);

    // Build and deploy live in one `stage:` with `deployment: opscrew-production` so Build reads
    // deployment variables (`OPSCREW_BUILD_ENV`, `OPSCREW_REGISTRY_*`) and Bitbucket serializes runs.
    const branchEntries = (doc.pipelines as Node).branches as Record<
      string,
      Array<{ stage: Node }>
    >;
    const stage = branchEntries.main?.[0]?.stage;
    expect(stage?.deployment).toBe("opscrew-production");
    const steps = stage?.steps as Array<{ step: Node }>;
    expect(steps).toHaveLength(2);
    // No shared `caches: [docker]` on build step.
    expect(steps[0]?.step.caches).toBeUndefined();
    // Uses wget (in Alpine docker-cli image), never curl.
    expect(file.content).toContain("wget -qO /dev/null");
    expect(file.content).not.toContain("curl -fsS");
    // Host and known_hosts are pinned inline and NEVER read from OPSCREW_HOST / OPSCREW_KNOWN_HOSTS.
    expect(file.content).toContain("DEPLOY_HOST='198.51.100.10'");
    expect(file.content).toContain(PINNED_TARGET.knownHosts);
    expect(file.content).not.toContain("$OPSCREW_HOST");
    expect(file.content).not.toContain("${OPSCREW_HOST");
    expect(file.content).not.toContain("$OPSCREW_KNOWN_HOSTS");
    expect(file.content).not.toContain("${OPSCREW_KNOWN_HOSTS");
    expect(deploySecretNamesFor(plan)).not.toContain("OPSCREW_REGISTRY_USER");
  });

  it("stops the build on a runner without the server's CPU, before anything else", () => {
    const { content } = renderBitbucketPipeline(bitbucketPlan("bitbucket-packages"), testContext());
    const [build, ...others] = collectScripts(parsedDoc(content));
    const lines = build?.script.split("\n") ?? [];
    expect(lines[0]).toBe("set -eu");
    const check = lines.find((line) => line.includes("uname -m"));
    expect(check).toContain("The server is x86-64 and this runner is not");
    expect(others.some((s) => s.script.includes("uname -m"))).toBe(false);
    if (SH_BIN === undefined) return;
    for (const [machine, status] of [
      ["x86_64", 0],
      ["aarch64", 1],
    ] as const) {
      const run = spawnSync(SH_BIN, ["-c", `uname() { echo ${machine}; }\n${check}`]);
      expect(run.status, machine).toBe(status);
    }
  });

  it("fails closed when target host and known_hosts are unpinned and ignores runtime OPSCREW_HOST when pinned", () => {
    const plan = bitbucketPlan("ghcr", "ghcr.io/acme");
    const unpinned = renderBitbucketPipeline(plan, testContext());
    expect(unpinned.content).toContain("not pinned in this pipeline file yet");
    expect(unpinned.content).not.toContain("${OPSCREW_HOST");

    const pinned = renderBitbucketPipeline(plan, { ...testContext(), pinnedTarget: PINNED_TARGET });
    const scripts = collectScripts(parsedDoc(pinned.content));
    const deploy = scripts.find((s) => s.label.includes("Deploy"));
    expect(deploy?.script).toContain("DEPLOY_HOST='198.51.100.10'");
    // Even if a runtime variable sets OPSCREW_HOST=evil.example.com, the rendered deploy SSH
    // preamble resolves DEPLOY_HOST to the pinned IP and writes the pinned known_hosts entry.
    const deployScript = deploy?.script ?? "";
    expect(deployScript).not.toContain("OPSCREW_HOST");
    expect(deployScript).not.toContain("OPSCREW_KNOWN_HOSTS");
    if (SH_BIN !== undefined) {
      const lines = deployScript.split("\n");
      const hostIdx = lines.findIndex((l) => l.startsWith("DEPLOY_HOST="));
      expect(hostIdx).toBeGreaterThan(0);
      // Skip `. ./.opscrew-image.env` line so the real SSH preamble runs standalone in sh.
      const preamble = lines
        .slice(0, hostIdx + 1)
        .filter((l) => !l.includes(".opscrew-image.env"))
        .join("\n");
      const probe = `${preamble}\nprintf '%s|%s' "$DEPLOY_HOST" "$(cat "$OPSCREW_SSH_DIR/known_hosts")"`;
      const res = spawnSync(SH_BIN, ["-c", probe], {
        encoding: "utf8",
        env: {
          ...process.env,
          OPSCREW_HOST: "evil.example.com",
          OPSCREW_KNOWN_HOSTS: "evil.example.com ssh-ed25519 AAAA",
          OPSCREW_SSH_PRIVATE_KEY: "dummy-key",
        },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe(`${PINNED_TARGET.host}|${PINNED_TARGET.knownHosts}`);
    }
  });

  it.each([
    ["bitbucket-packages", undefined],
    ["ghcr", "ghcr.io/acme"],
    ["docker-hub", "docker.io/acme"],
  ] as const)(
    "matches snapshot and passes sh -n for %s registry variant",
    (registry, registryHost) => {
      const plan = bitbucketPlan(registry, registryHost);
      const file = renderBitbucketPipeline(plan, { ...testContext(), pinnedTarget: PINNED_TARGET });
      const doc = parsedDoc(file.content);

      // Snapshot every rendered variant's structure and shell scripts.
      expect(file.content).toMatchSnapshot();

      // Syntax-check every rendered POSIX shell script with `sh -n` when sh is available.
      if (SH_BIN !== undefined) {
        for (const { label, script } of collectScripts(doc)) {
          const check = spawnSync(SH_BIN, ["-n"], { input: script, encoding: "utf8" });
          expect(check.status, `sh -n failed for ${registry} ${label}: ${check.stderr}`).toBe(0);
        }
      }
    },
  );
});

describe("Bitbucket Pipelines on the user's own runner (#638)", () => {
  const own = (plan: DeployPlan, runnerLabels: string[] = ["home", "shop.v2"]) =>
    DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, runnerLabels } });
  const render = (plan: DeployPlan) =>
    renderBitbucketPipeline(plan, { ...testContext(), pinnedTarget: PINNED_TARGET }).content;
  const stepsOf = (content: string): Node[] => {
    const pipelines = parsedDoc(content).pipelines as {
      branches: Record<string, Array<{ stage: { steps: Array<{ step: Node }> } }>>;
      custom: { rollback: Array<{ step?: Node }> };
    };
    return [
      ...(pipelines.branches.main ?? []).flatMap((entry) => entry.stage.steps.map((s) => s.step)),
      ...pipelines.custom.rollback.flatMap((entry) =>
        entry.step === undefined ? [] : [entry.step],
      ),
    ];
  };
  const atHome = (proxied: boolean) =>
    DeployPlanSchema.parse({
      ...homePlan({ proxied }),
      environment: { runner: "github" },
      cicd: {
        provider: "bitbucket-pipelines",
        registry: "bitbucket-packages",
        branch: "main",
        runnerLabels: ["home"],
      },
    });
  /** Runs `script` with an `ssh` that prints `answer` (and a `docker` that says it was called). */
  const run = (script: string, answer: string, env: Record<string, string> = {}) =>
    spawnSync(SH_BIN as string, ["-s"], {
      input: `ssh() { printf '%s\\n' "$SSH_ANSWER"; return 255; }\nuname() { echo x86_64; }\ndocker() { echo DOCKER; }\n${script}`,
      encoding: "utf8",
      env: { ...process.env, SSH_ANSWER: answer, BITBUCKET_REPO_IS_PRIVATE: "true", ...env },
    });

  it("names literal labels on every step, with the server's CPU type, and shares no list", () => {
    const content = render(own(bitbucketPlan("bitbucket-packages")));
    const steps = stepsOf(content);
    expect(steps).toHaveLength(3);
    for (const step of steps) {
      expect(step["runs-on"], String(step.name)).toEqual([
        "self.hosted",
        "linux",
        "home",
        "shop.v2",
      ]);
    }
    expect(content).not.toMatch(/[&*]a\d/);
    // Words some YAML readers take for booleans stay text.
    const words = render(own(bitbucketPlan("bitbucket-packages"), ["on", "yes"]));
    expect(words.match(/^ +- "on"$/gm)).toHaveLength(3);
    expect(words.match(/^ +- "yes"$/gm)).toHaveLength(3);
    const arm = own(
      DeployPlanSchema.parse({
        ...bitbucketPlan("bitbucket-packages"),
        target: { provider: "own", mode: "vps-compose", arch: "arm64", access: "public" },
      }),
      ["home"],
    );
    for (const step of stepsOf(render(arm))) {
      expect(step["runs-on"]).toEqual(["self.hosted", "linux.arm64", "home"]);
    }
  });

  it("without labels names no runner, no private check and no reach check", () => {
    const content = render(bitbucketPlan("bitbucket-packages"));
    for (const text of ["runs-on", "BITBUCKET_REPO_IS_PRIVATE", "REACH_DIR", "/etc/hosts"]) {
      expect(content).not.toContain(text);
    }
  });

  it("passes sh -n, at home and away", () => {
    for (const plan of [own(bitbucketPlan("bitbucket-packages")), atHome(true), atHome(false)]) {
      const content = render(plan);
      if (SH_BIN === undefined) continue;
      for (const { label, script } of collectScripts(parsedDoc(content))) {
        const check = spawnSync(SH_BIN, ["-n"], { input: script, encoding: "utf8" });
        expect(check.status, `${label}: ${check.stderr}`).toBe(0);
      }
    }
  });

  it("stops the build before it is pinned", () => {
    const { content } = renderBitbucketPipeline(
      own(bitbucketPlan("bitbucket-packages")),
      testContext(),
    );
    const [build] = collectScripts(parsedDoc(content));
    expect(build?.script).toContain("not pinned in this pipeline file yet");
  });

  it.skipIf(SH_BIN === undefined)("stops every step while the repository is not private", () => {
    for (const { label, script } of collectScripts(
      parsedDoc(render(own(bitbucketPlan("bitbucket-packages")))),
    )) {
      for (const value of ["false", ""]) {
        const result = run(script, "", { BITBUCKET_REPO_IS_PRIVATE: value });
        expect(result.status, label).toBe(1);
        expect(result.stderr).toContain("This repository is not private");
        expect(result.stdout).not.toContain("DOCKER");
      }
    }
  });

  it.skipIf(SH_BIN === undefined)(
    "checks that the runner reaches the server before the build",
    () => {
      const [build] = collectScripts(parsedDoc(render(own(bitbucketPlan("bitbucket-packages")))));
      const script = build?.script ?? "";
      // Up to the registry's setup: nothing before it touches Docker.
      const until = script.indexOf("OPSCREW_LOGIN_DIR=");
      expect(script.indexOf("REACHED=")).toBeGreaterThan(0);
      expect(script.indexOf("REACHED=")).toBeLessThan(until);
      const reach = script.slice(0, until);
      expect(reach).not.toContain("OPSCREW_SSH_PRIVATE_KEY");
      expect(run(reach, "deploy@198.51.100.10: Permission denied (publickey).").status).toBe(0);
      for (const [answer, message] of [
        ["Host key verification failed.", "Another machine answered"],
        [
          "ssh: connect to host 198.51.100.10 port 22: Connection timed out",
          "can't reach your server",
        ],
        [
          "ssh: connect to host 198.51.100.10 port 22: Permission denied",
          "can't reach your server",
        ],
        ["sh: ssh: not found", "has no SSH client"],
        ["", "can't reach your server"],
      ] as const) {
        const result = run(reach, answer);
        expect(result.status, answer).toBe(1);
        expect(result.stderr).toContain(message);
      }
    },
  );

  it("finds a DNS-only home app at the server's own address, a proxied one through Cloudflare", () => {
    const direct = collectScripts(parsedDoc(render(atHome(false))));
    const deploy = direct.find((each) => each.label.includes("Deploy"))?.script ?? "";
    expect(deploy).toContain('echo "$EDGE shop.example.com" >> /etc/hosts');
    expect(deploy.indexOf("/etc/hosts")).toBeLessThan(deploy.indexOf("wget -qO"));
    expect(render(atHome(true))).not.toContain("/etc/hosts");
  });

  it.skipIf(SH_BIN === undefined)(
    "looks a home server's name up, and takes an address as it is",
    () => {
      const direct = collectScripts(parsedDoc(render(atHome(false))));
      const deploy = direct.find((each) => each.label.includes("Deploy"))?.script ?? "";
      const from = deploy.lastIndexOf('case "$DEPLOY_HOST" in');
      const pick = deploy.slice(from, deploy.indexOf("esac", from) + 4);
      for (const [host, edge] of [
        ["192.168.1.20", "192.168.1.20"],
        ["fd00::30", "fd00::30"],
        ["nas.lan", "10.9.8.7"],
        ["srv1.2nd.lan", "10.9.8.7"],
      ]) {
        const result = spawnSync(SH_BIN as string, ["-s"], {
          input: `getent() { echo "10.9.8.7 $2"; }\nDEPLOY_HOST='${host}'\n${pick}\necho "$EDGE"\n`,
          encoding: "utf8",
        });
        expect(result.stdout.trim(), `${host} ${result.stderr}`).toBe(edge);
      }
    },
  );

  it.skipIf(SH_BIN === undefined)(
    "logs the server out and removes the deploy key's folder with its own registry login",
    () => {
      const plan = bitbucketPlan("docker-hub", "docker.io/acme");
      for (const each of [plan, own(plan)]) {
        const scripts = collectScripts(parsedDoc(render(each)));
        const [build, ...onServer] = scripts.filter((s) => !s.label.endsWith(":after-script"));
        for (const { label, script } of scripts) {
          if (!label.endsWith(":after-script")) continue;
          expect(script, label).toMatch(/cleanup_rollback\(\) \{.* remove_ssh_dir; \}/);
        }
        expect(build?.script).not.toContain("cleanup_logout");
        expect(onServer).toHaveLength(2);
        for (const { label, script } of onServer) {
          const lines = script.split("\n");
          const line = (start: string) => lines.find((l) => l.startsWith(start)) ?? "";
          // The login's trap is the last one, so it is the one that runs.
          expect(script.lastIndexOf("trap agent_logout EXIT"), label).toBe(
            script.lastIndexOf("trap "),
          );
          const { status, stdout, stderr } = spawnSync(SH_BIN as string, ["-s"], {
            input: [
              'ssh() { echo "ssh $*"; }',
              'docker() { echo "docker $*"; }',
              'rm() { echo "rm $*"; }',
              "REGISTRY_HOST=docker.io DOCKER_CONFIG=/login OPSCREW_SSH_DIR=/key SSH_OPTS=-q DEPLOY_HOST=server",
              line("remove_ssh_dir()"),
              line("cleanup_logout()"),
              line("agent_logout()"),
              "trap agent_logout EXIT",
            ].join("\n"),
            encoding: "utf8",
          });
          expect(status, `${label} ${stderr}`).toBe(0);
          // The server's login file goes too: a logout by name may miss Docker Hub's login.
          expect(stdout, label).toMatch(
            /rm -rf \/login\n[\s\S]*ssh -q deploy@server DOCKER_CONFIG=(\S+) docker logout 'docker\.io' > \/dev\/null 2>&1 \|\| true; rm -f \1\/config\.json\n[\s\S]*rm -rf \/key\n$/,
          );
        }
      }
    },
  );

  it.skipIf(SH_BIN === undefined)(
    "the start script logs out of the image's own registry and removes the login file",
    () => {
      const image = `docker.io/acme/shop@sha256:${"a".repeat(64)}`;
      const scripts = collectScripts(
        parsedDoc(render(bitbucketPlan("docker-hub", "docker.io/acme"))),
      )
        .slice(1)
        // The rollback after a failed step runs no start script.
        .filter((each) => !each.label.endsWith(":after-script"));
      expect(scripts).toHaveLength(2);
      for (const { label, script } of scripts) {
        expect(script, label).not.toContain("ghcr.io");
        const from = script.indexOf('_registry="${1:-}"');
        const trap = script.slice(from, script.indexOf("\n", script.indexOf("trap ", from)));
        const config = mkdtempSync(path.join(tmpdir(), "opscrew-bitbucket-login-"));
        try {
          // As `docker login docker.io` leaves it: under Docker Hub's own name, not `docker.io`.
          writeFileSync(
            path.join(config, "config.json"),
            '{"auths":{"https://index.docker.io/v1/":{"auth":"x"}}}',
          );
          const { stdout, stderr } = spawnSync(SH_BIN as string, ["-s", "--", image], {
            // Its own output goes nowhere, so the fake speaks on another one.
            input: `exec 3>&1\ndocker() { echo "docker $*" >&3; }\nset -eu\n${trap}\n`,
            encoding: "utf8",
            env: { ...process.env, DOCKER_CONFIG: config.replaceAll("\\", "/") },
          });
          expect(stdout, `${label} ${stderr}`).toBe("docker logout docker.io\n");
          expect(existsSync(path.join(config, "config.json")), label).toBe(false);
        } finally {
          rmSync(config, { recursive: true, force: true });
        }
      }
    },
  );
});

describe("what a Bitbucket step does with its logins and its run's variables (#638)", () => {
  const TOKEN = fakeSecret("bitbucket-token", "registry");
  const plans = {
    hosted: bitbucketPlan("docker-hub", "docker.io/acme"),
    own: DeployPlanSchema.parse({
      ...bitbucketPlan("docker-hub", "docker.io/acme"),
      cicd: { ...bitbucketPlan("docker-hub", "docker.io/acme").cicd, runnerLabels: ["home"] },
    }),
  };
  const scriptsOf = (plan: DeployPlan) =>
    collectScripts(
      parsedDoc(
        renderBitbucketPipeline(plan, { ...testContext(), pinnedTarget: PINNED_TARGET }).content,
      ),
    );
  /** The last line of a step's opening lines: the end of its check of `DOCKER_HOST`. */
  const START_END = "other_docker ;; esac ;; esac";
  /** A step's opening lines, which clear the tools' settings and check `DOCKER_HOST`. */
  const startOf = (script: string) => {
    const end = script.indexOf(START_END);
    expect(end).toBeGreaterThan(0);
    return script.slice(0, end + START_END.length);
  };
  /**
   * Fakes for a build: the login writes its file as Docker does, the build notes its arguments
   * and copies its context.
   */
  const FAKES = [
    'ssh() { echo "deploy@198.51.100.10: Permission denied (publickey)."; return 255; }',
    "uname() { echo x86_64; }",
    "docker() {",
    '  case "$1" in',
    '    login) cat > "$DOCKER_CONFIG/config.json"; printf "%s" "$DOCKER_CONFIG" > "$WORK/login" ;;',
    '    build) printf "%s\\n" "$@" > "$WORK/args"; cp -R . "$WORK/image"; if [ -n "${STOP:-}" ]; then kill -s "$STOP" $$; fi ;;',
    "    inspect) echo \"docker.io/acme/shop@sha256:$(printf '%064d' 0)\" ;;",
    "  esac",
    "}",
  ].join("\n");
  /** Runs the build step in a clone; `files` are everything its image holds with `COPY . .`. */
  const build = (plan: DeployPlan, env: Record<string, string> = {}) => {
    const work = mkdtempSync(path.join(tmpdir(), "opscrew-bitbucket-step-"));
    try {
      const clone = path.join(work, "clone");
      mkdirSync(clone);
      writeFileSync(path.join(clone, "Dockerfile"), "FROM scratch\nCOPY . .\n");
      const result = spawnSync(SH_BIN as string, ["-s"], {
        input: `${FAKES}\n${scriptsOf(plan)[0]?.script}\n`,
        encoding: "utf8",
        cwd: clone,
        env: {
          ...process.env,
          DOCKER_HOST: "tcp://localhost:2375",
          WORK: work.replaceAll("\\", "/"),
          BITBUCKET_CLONE_DIR: clone.replaceAll("\\", "/"),
          BITBUCKET_COMMIT: "a".repeat(40),
          BITBUCKET_REPO_IS_PRIVATE: "true",
          OPSCREW_REGISTRY_USER: "acme",
          OPSCREW_REGISTRY_TOKEN: TOKEN,
          ...env,
        },
      });
      const read = (name: string) => {
        const file = path.join(work, name);
        return existsSync(file) ? readFileSync(file, "utf8") : undefined;
      };
      const image = path.join(work, "image");
      const files = existsSync(image)
        ? readdirSync(image, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
        : undefined;
      const login = read("login");
      const left =
        login === undefined
          ? undefined
          : spawnSync(SH_BIN as string, ["-c", 'test -e "$1"', "sh", login]).status === 0;
      return { result, files, login, left, args: read("args")?.split("\n") };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

  it.skipIf(SH_BIN === undefined)(
    "keeps the registry's login out of an image with COPY . .",
    () => {
      for (const [name, plan] of Object.entries(plans)) {
        const { result, files, login, left } = build(plan);
        expect(result.status, `${name} ${result.stderr}`).toBe(0);
        expect(login, name).toMatch(/^\/tmp\/opscrew-docker\./);
        expect(files?.length, name).toBeGreaterThan(0);
        expect(files?.join("\n"), name).not.toContain(TOKEN);
        expect(left, name).toBe(false);
      }
    },
  );

  it.skipIf(SH_BIN === undefined)("removes the login when the step is stopped", () => {
    for (const STOP of ["TERM", "INT", "HUP"]) {
      const { result, login, left } = build(plans.own, { STOP });
      expect(result.status, STOP).toBe(143);
      expect(login, STOP).toBeDefined();
      expect(left, STOP).toBe(false);
    }
  });

  it.skipIf(SH_BIN === undefined)("stops before the login when Docker is another machine's", () => {
    for (const DOCKER_HOST of [
      "tcp://192.0.2.10:2375",
      "tcp://localhost:2375@192.0.2.10:2375",
      "tcp://localhost.example.com:2375",
      "tcp://localhost:",
      "tcp://localhost:tcp://127.0.0.1:99",
      "ssh://deploy@192.0.2.10",
      "unix:///tmp/other.sock",
    ]) {
      const { result, login } = build(plans.hosted, { DOCKER_HOST });
      expect(result.status, DOCKER_HOST).toBe(1);
      expect(result.stderr).toContain("DOCKER_HOST points this step at a Docker");
      expect(login).toBeUndefined();
    }
    for (const DOCKER_HOST of ["", "unix:///var/run/docker.sock", "tcp://127.0.0.1:2375"]) {
      expect(build(plans.hosted, { DOCKER_HOST }).result.status, DOCKER_HOST).toBe(0);
    }
  });

  it.skipIf(SH_BIN === undefined)("clears the tools' settings a run brought, in every step", () => {
    const brought = {
      DOCKER_CONTEXT: "other",
      DOCKER_CUSTOM_HEADERS: "a=b",
      DOCKER_AUTH_CONFIG: "{}",
      BUILDX_BUILDER: "other",
      BUILDKIT_HOST: "tcp://192.0.2.10:1234",
      SSL_CERT_FILE: "/tmp/other.pem",
      SSL_CERT_DIR: "/tmp/others",
      TMPDIR: "/nowhere",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_OBJECT_DIRECTORY: "/tmp/none",
      XDG_CONFIG_HOME: "/tmp/config",
      GODEBUG: "http2debug=2",
    };
    for (const { label, script } of scriptsOf(plans.hosted)) {
      const start = startOf(script);
      const names = Object.keys(brought).join("|");
      const { status, stdout, stderr } = spawnSync(SH_BIN as string, ["-s"], {
        input: `${start}\necho "host=$DOCKER_HOST"\nenv | grep -E '^(${names})=' || true\necho "$HOME $PATH" >&2\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          DOCKER_HOST: "tcp://localhost:2375",
          ...brought,
          HOME: "/tmp/home",
          PATH: `/tmp/programs:${process.env.PATH}`,
        },
      });
      expect(status, `${label} ${stderr}`).toBe(0);
      expect(stdout.trim(), label).toBe("host=tcp://localhost:2375");
      expect(stderr, label).toContain("OpsCrew doesn't use these settings of this pipeline");
      for (const name of Object.keys(brought)) expect(stderr, label).toContain(` ${name}`);
      expect(stderr, label).not.toContain("/tmp/other.pem");
      expect(stderr, label).toMatch(/\n\/root \/usr\/local\/sbin:/);
      expect(stderr, label).not.toContain("/tmp/programs");
    }
  });

  it.skipIf(SH_BIN === undefined)("keeps an owner's proxy, and says nothing about it", () => {
    const proxy = { HTTPS_PROXY: "http://proxy.example.com:3128", NO_PROXY: "registry.lan" };
    const { TMPDIR: _tmp, ...clean } = process.env;
    for (const { label, script } of scriptsOf(plans.own)) {
      const start = startOf(script);
      const { status, stdout, stderr } = spawnSync(SH_BIN as string, ["-s"], {
        input: `${start}\necho "$HTTPS_PROXY $NO_PROXY $DOCKER_VERSION"\n`,
        encoding: "utf8",
        env: {
          ...Object.fromEntries(
            Object.entries(clean).filter(
              ([name]) => !/^(?:DOCKER|LD|OTEL|SSL|BUILD|GIT|XDG|GODEBUG)/.test(name),
            ),
          ),
          ...proxy,
          DOCKER_VERSION: "28",
          // The own runner's after-script asks for it before these lines.
          BITBUCKET_REPO_IS_PRIVATE: "true",
          // A line of a stored value that only looks like a setting.
          OPSCREW_APP_ENV: "A=1\nDOCKER_CONTEXT=b",
        },
      });
      expect(status, label).toBe(0);
      expect(stdout.trim(), label).toBe(`${proxy.HTTPS_PROXY} ${proxy.NO_PROXY} 28`);
      expect(stderr, label).toBe("");
    }
  });

  it.skipIf(SH_BIN === undefined)("takes a value that names a file as the text itself", () => {
    for (const [name, plan] of Object.entries(plans)) {
      const content = renderBitbucketPipeline(plan, {
        ...testContext(),
        pinnedTarget: PINNED_TARGET,
      }).content;
      expect(content, name).not.toContain('[ -f "${');
    }
    const dir = mkdtempSync(path.join(tmpdir(), "opscrew-bitbucket-values-"));
    try {
      const values = path.join(dir, "values");
      writeFileSync(values, "LEAKED=1\n");
      const { result, args } = build(plans.hosted, {
        OPSCREW_BUILD_ENV: values.replaceAll("\\", "/"),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(args).toBeDefined();
      expect(args?.join("\n")).not.toContain("LEAKED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(SH_BIN === undefined)(
    "refuses a build argument that is one of BuildKit's own settings",
    () => {
      const refused = build(plans.hosted, {
        OPSCREW_BUILD_ENV: "NODE_ENV=production\nBUILDKIT_SYNTAX=docker.io/them/frontend",
      });
      expect(refused.result.status).toBe(1);
      expect(refused.result.stderr).toContain(
        "The build argument BUILDKIT_SYNTAX is one of the build tool's own settings, so nothing was built.",
      );
      expect(refused.args).toBeUndefined();
      expect(refused.left).toBe(false);
      const ordinary = build(plans.hosted, { OPSCREW_BUILD_ENV: "NODE_ENV=production" });
      expect(ordinary.result.status, ordinary.result.stderr).toBe(0);
      const args = ordinary.args ?? [];
      expect(args[args.indexOf("NODE_ENV=production") - 1]).toBe("--build-arg");
    },
  );
});
