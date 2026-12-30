// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions and shell syntax, not JS templates.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { previewGateTestPlan } from "../portainer-target/__fixtures__/plans";
import { deploySecretName, deploySecretNamesFor } from "../workflow";
import { previewGateMinutes } from "./preview-gate";
import { renderSwarmPreviewWorkflow } from "./preview-workflow";

const DIGEST = `sha256:${"a".repeat(64)}`;
const HOST = "pr-12-0a1b2c3d4e.preview.example.com";
const TOKEN = Buffer.from(sha256Hex("the test's gate"), "hex").toString("base64url");

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Workflow {
  on: Record<string, { types: string[] }>;
  permissions: Record<string, string>;
  jobs: Record<
    string,
    {
      if?: string;
      permissions: Record<string, string>;
      environment?: unknown;
      "timeout-minutes"?: number;
      steps: Step[];
    }
  >;
}

const file = renderSwarmPreviewWorkflow(previewGateTestPlan(), testContext());
const workflow = parse(file.content) as Workflow;
const stepOf = (job: string, id: string) => {
  const step = workflow.jobs[job]?.steps.find((one) => one.id === id);
  if (step?.run === undefined) throw new Error(`no step ${id} in ${job}`);
  return step;
};

/** The texts a comment can have, by the answer's state, as the step's script has them. */
function comments(job: string): string {
  const step = workflow.jobs[job]?.steps.find(
    ({ name }) => name === "Update the preview's comment",
  );
  return step?.run ?? "";
}

it("tells the pull request where its preview is, in words of its own, and when it is gone", () => {
  const { report } = workflow.jobs;
  // The one job that writes on the pull request has no secret of the gate's.
  expect(report?.permissions).toEqual({ packages: "write", "pull-requests": "write" });
  expect(JSON.stringify(report)).not.toContain("GATE_TOKEN");
  expect(comments("report")).toContain("The preview of this pull request runs at $site");
  expect(comments("report")).toContain(
    "Look at the stack opscrew-shop-preview-preview-gate in your Portainer",
  );
  expect(comments("report")).toContain("the recipe there is not the one you approved");
  expect(comments("report")).not.toMatch(/preview server|over SSH/);
  expect(comments("remove")).toContain("The preview was removed with its data");
  // Only an address of this pull request's own is written as it came.
  expect(comments("report")).toContain(
    'if [[ "$DETAIL" =~ $address ]]; then site="https://$DETAIL"',
  );
});

it("says of a removal that isn't done that it is still to come, not that it failed", () => {
  const { remove } = workflow.jobs;
  const comment = remove?.steps.find(({ name }) => name === "Update the preview's comment");
  expect(comment?.env?.STATE).toBe(
    "${{ steps.down.outputs.state == 'removed' && 'removed' || steps.down.outputs.state == 'removing' && 'removing' || steps.down.outputs.state == 'failed' && 'remove-again' || steps.down.outputs.state == 'refused' && 'remove-refused' || 'remove-failed' }}",
  );
  expect(comment?.env?.DETAIL).toBe("${{ steps.down.outputs.detail }}");
  expect(comments("remove")).toContain(
    "Its preview is removed with its data as soon as the deploy that still runs for it ends.",
  );
  expect(comments("remove")).toContain("The preview gate tries again every hour");
  const stop = remove?.steps.at(-1) as { if?: string } | undefined;
  expect(stop?.if).toBe(
    "steps.down.outputs.state != 'removed' && steps.down.outputs.state != 'removing'",
  );
});

describe("the workflow of previews through the gate", () => {
  it("gives GitHub the gate's token alone: no SSH key, no Portainer key, no registry token", () => {
    expect(file.path).toBe(".github/workflows/opscrew-preview.yml");
    const secrets = new Set(
      [...file.content.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(([, name]) => name),
    );
    // The build's own values and GitHub's token are the build job's, as for every target.
    for (const job of ["deploy", "remove"]) {
      const used = JSON.stringify(workflow.jobs[job]).match(/secrets\.[A-Z0-9_]+/g) ?? [];
      expect(used, job).toContain("secrets.OPSCREW_PREVIEW_PREVIEW_GATE_TOKEN");
      const others = used.filter((name) => name !== "secrets.OPSCREW_PREVIEW_PREVIEW_GATE_TOKEN");
      expect([...new Set(others)], job).toEqual(job === "deploy" ? [] : ["secrets.GITHUB_TOKEN"]);
    }
    for (const name of secrets) expect(name).not.toMatch(/SSH|HOST|PORTAINER|GHCR/);
    expect(file.content).not.toMatch(/PORTAINER_API_KEY|ssh /);
    expect(workflow.jobs.deploy?.permissions).toEqual({});
  });

  it("runs for this repository's own pull requests only", () => {
    expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
    const own = "github.event.pull_request.head.repo.full_name == github.repository";
    for (const job of ["build", "deploy", "remove"]) {
      expect(workflow.jobs[job]?.if, job).toContain(own);
      expect(workflow.jobs[job]?.if, job).toContain("github.actor != 'dependabot[bot]'");
    }
    expect(JSON.stringify(workflow.jobs.skipped)).not.toMatch(/secrets\.[A-Z]/);
  });

  it("ends a job that waits longer than the gate does", () => {
    for (const job of ["deploy", "remove"]) {
      expect(workflow.jobs[job]?.["timeout-minutes"], job).toBe(
        previewGateMinutes(previewGateTestPlan()) + 15,
      );
    }
  });

  it("sends the number and the digest, and nothing else of the pull request", () => {
    const up = stepOf("deploy", "up");
    expect(up.run).toContain('ask "up $NUMBER $DIGEST"');
    expect(up.env?.GATE).toBe("https://gate.preview.example.com/v1/previews");
    expect(stepOf("remove", "down").run).toContain('ask "down $NUMBER"');
    // The branch's name and the title are the author's text.
    expect(file.content).not.toMatch(/head\.ref|head_ref|pull_request\.title/);
  });
});

it("reads no secret that provision doesn't store, on either kind of Swarm", () => {
  const gate = previewGateTestPlan();
  const own = DeployPlanSchema.parse({
    ...gate,
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
  });
  for (const plan of [gate, own]) {
    const { content } = renderSwarmPreviewWorkflow(plan, testContext());
    const read = [...content.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(([, name]) => name);
    expect([...new Set(read)].filter((name) => name !== "GITHUB_TOKEN").sort()).toEqual(
      deploySecretNamesFor(plan)
        .map((name) => deploySecretName(plan, name))
        .sort(),
    );
  }
});

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs the step that asks the gate with a `curl` that answers each try with the next of `answers`
 * (an HTTP status and a body), and gives what the step set and what `curl` got.
 */
function ask(job: "deploy" | "remove", answers: [string, string][]) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-gate-workflow-"));
  temps.push(dir);
  answers.forEach(([status, body], i) => {
    writeFileSync(join(dir, `status-${i + 1}`), status);
    writeFileSync(join(dir, `body-${i + 1}`), body);
  });
  const stubs = {
    curl: `#!/usr/bin/env bash
n=$(($(cat "${dir}/tries" 2>/dev/null || echo 0) + 1)); echo "$n" > "${dir}/tries"
printf '%s\\n' "$@" > "${dir}/args"
cat > "${dir}/sent"
out=; while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2" ;; -H) case "$2" in @*) cat "\${2#@}" > "${dir}/header" ;; esac ;; esac
  shift
done
cat "${dir}/body-$n" > "$out"
status="$(cat "${dir}/status-$n")"
printf '%s' "$status"
[ "$status" != 000 ]
`,
    sleep: `#!/bin/sh\necho "$1" >> "${dir}/slept"\n`,
  };
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), text);
    chmodSync(join(dir, name), 0o755);
  }
  const { run = "" } = stepOf(job, job === "deploy" ? "up" : "down");
  const script = join(dir, "step.sh");
  writeFileSync(script, run.replaceAll("${{ github.event.pull_request.number }}", "12"));
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync("bash", ["-e", script], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
      GATE_TOKEN: TOKEN,
      GATE: "https://gate.preview.example.com/v1/previews",
      IMAGE: `ghcr.io/acme/shop@${DIGEST}`,
      NUMBER: "12",
      SEE: "npx opscrew preview logs <number>",
    },
  });
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return {
    status: result.status,
    said: `${result.stdout}${result.stderr}`,
    set: Object.fromEntries(
      read("output")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    ),
    tries: Number(read("tries")),
    slept: existsSync(join(dir, "slept"))
      ? read("slept").split("\n").filter(Boolean).map(Number)
      : [],
    sent: read("sent"),
    args: read("args"),
    header: read("header"),
  };
}

/** The pull request's comment that `job` writes for the answer `state` and `detail`. */
function comment(job: "report" | "remove", state: string, detail: string): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-gate-comment-"));
  temps.push(dir);
  const step = workflow.jobs[job]?.steps.find(
    ({ name }) => name === "Update the preview's comment",
  );
  // The expression has GitHub's `==`, `&&` and `||` alone, which JavaScript reads alike.
  const shown =
    job === "report"
      ? state
      : new Function(
          "answer",
          `return ${(step?.env?.STATE ?? "").slice(3, -2).replaceAll("steps.down.outputs.state", "answer")}`,
        )(state);
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
case "$*" in *--paginate*) echo 17 ;; *) for one in "$@"; do case "$one" in body=*) printf '%s' "\${one#body=}" > "${dir}/body" ;; esac; done ;; esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const result = spawnSync("bash", ["-c", step?.run ?? "exit 1"], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "acme/shop",
      NUMBER: "12",
      COMMIT: "c".repeat(40),
      STATE: shown,
      DETAIL: detail,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(dir, "body"), "utf8");
}

describe.skipIf(process.platform === "win32")("the pull request's comment (real bash)", () => {
  it("promises another try only for a removal that is tried again", () => {
    for (const detail of ["remove", "docker"]) {
      expect(comment("remove", "failed", detail)).toContain("tries again every hour");
    }
    expect(comment("remove", "removing", "12")).toContain("as soon as the deploy");
    const refused = comment("remove", "refused", "label");
    expect(refused).toContain("a stack of that name there is not one of OpsCrew's previews");
    expect(refused).toContain("it isn't tried again");
    expect(refused).not.toMatch(/tries again|removes it after/);
    expect(comment("remove", "unreachable", "")).toContain("removes it after 7 days");
    expect(comment("remove", "removed", "12")).toContain("was removed with its data");
  });

  it("says so when Docker gave no answer", () => {
    expect(comment("report", "failed", "docker")).toContain("failed at asking Docker what runs");
  });
});

describe.skipIf(process.platform === "win32")("asking the gate (real bash)", () => {
  it("reads the helper's answer after the empty lines, and gives the preview's address", () => {
    const up = ask("deploy", [["200", `\n\n\nopscrew-swarm-preview: running ${HOST}\nexit 0\n`]]);
    expect(up.status, up.said).toBe(0);
    expect(up.set).toEqual({ state: "running", detail: HOST, url: `https://${HOST}` });
    expect(up.sent).toBe(`up 12 ${DIGEST}\n`);
    expect(up.tries).toBe(1);
    // The token is in the header's file, on no command line and in no log.
    expect(up.header).toBe(`Authorization: Bearer ${TOKEN}\n`);
    expect(up.args).not.toContain(TOKEN);
    expect(up.said).not.toContain(TOKEN);
    expect(up.args).toContain("--proto\n=https\n");

    const down = ask("remove", [["200", "opscrew-swarm-preview: removed 12\nexit 0\n"]]);
    expect(down.set).toEqual({ state: "removed", detail: "12" });
    expect(down.sent).toBe("down 12\n");
  });

  it("asks again when no whole answer came, at most three times", () => {
    const cut = ask("deploy", [
      ["200", "\n\n"],
      ["524", "<html>"],
      ["200", `opscrew-swarm-preview: running ${HOST}\nexit 0\n`],
    ]);
    expect(cut.set.state).toBe("running");
    expect(cut.tries).toBe(3);
    const never = ask("deploy", [
      ["000", ""],
      ["524", "<html>"],
      ["502", "<html>"],
    ]);
    expect(never.set).toEqual({ state: "unreachable", detail: "", url: "" });
    expect(never.tries).toBe(3);
  });

  it("waits its turn while the gate is busy with other pull requests, but not for ever", () => {
    // Many pull requests are closed at once: the gate has no place, then too many requests came.
    const turns = Array.from({ length: 12 }, (_, i): [string, string] =>
      i % 3 === 0 ? ["429", "too many requests\n"] : ["503", "busy\n"],
    );
    const late = ask("remove", [...turns, ["200", "opscrew-swarm-preview: removed 12\nexit 0\n"]]);
    expect(late.set).toEqual({ state: "removed", detail: "12" });
    expect(late.tries).toBe(13);
    // About half a minute each time, within what the job has beside its longest request.
    expect(late.slept.every((seconds) => seconds >= 25 && seconds <= 35)).toBe(true);
    const never = ask(
      "remove",
      Array.from({ length: 30 }, (): [string, string] => ["503", "busy\n"]),
    );
    expect(never.set.state).toBe("unreachable");
    expect(never.tries).toBe(23);
    expect(never.slept.reduce((sum, seconds) => sum + seconds, 0)).toBeLessThan(13 * 60);
  });

  it("says when the gate refuses the token, without asking again", () => {
    const refused = ask("deploy", [["401", "unauthorized\n"]]);
    expect(refused.tries).toBe(1);
    expect(refused.set.state).toBe("unreachable");
    expect(refused.said).toContain("OPSCREW_PREVIEW_PREVIEW_GATE_TOKEN");
    expect(refused.said).toContain("`opscrew provision --env preview`");
  });

  it("knows each answer of the helper by its exit code, and trusts no other", () => {
    const cases: [string, string, string, string][] = [
      ["opscrew-swarm-preview: cap 2/2", "3", "cap", ""],
      ["opscrew-swarm-preview: refused label", "2", "refused", ""],
      ["opscrew-swarm-preview: failed release", "4", "failed", ""],
      [`opscrew-swarm-preview: seed-failed ${HOST}`, "5", "seed-failed", `https://${HOST}`],
      // A state with another's code, another pull request's address, and another host.
      [`opscrew-swarm-preview: running ${HOST}`, "3", "error", ""],
      ["opscrew-swarm-preview: running pr-13-0a1b2c3d4e.preview.example.com", "0", "error", ""],
      [
        "opscrew-swarm-preview: running pr-12-0a1b2c3d4e.preview.example.com.evil.test",
        "0",
        "error",
        "",
      ],
      ["opscrew-swarm-preview: running $(id)", "0", "error", ""],
      ["::set-output name=url::https://evil.test", "0", "error", ""],
    ];
    for (const [answer, code, state, url] of cases) {
      const { set } = ask("deploy", [["200", `${answer}\nexit ${code}\n`]]);
      expect([set.state, set.url], answer).toEqual([state, url]);
    }
    const downs: [string, string, string, string][] = [
      ["removing 12", "7", "removing", "12"],
      ["failed remove", "4", "failed", "remove"],
      ["failed docker", "4", "failed", "docker"],
      ["refused label", "2", "refused", "label"],
      ["busy 0", "6", "busy", "0"],
      // Another pull request's, another code, and what only a start fails at.
      ["removing 13", "7", "error", ""],
      ["removing 12", "0", "error", ""],
      ["failed start", "4", "error", ""],
    ];
    for (const [answer, code, state, detail] of downs) {
      const said = `opscrew-swarm-preview: ${answer}\nexit ${code}\n`;
      expect(ask("remove", [["200", said]]).set, answer).toEqual({ state, detail });
    }
  });
});
