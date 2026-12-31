// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { withAccess } from "../__fixtures__/access";
import { testContext, testPlan } from "../__fixtures__/plans";
import { isAccessLogin, isOpenAnswer } from "../access";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { portainerImageVersion } from "../portainer-target/stack";
import { cloudflarePlan, FROM_STAGING } from "../serverless/__fixtures__/plans";
import {
  ACCESS_LOGIN_FUNCTION,
  accessCheckLines,
  checksAccess,
  OPEN_ANSWER,
  outsideAccessCheck,
  wgetAnswer,
} from "./access-check";
import { renderAzurePipeline } from "./azure-pipelines";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import { renderCloudflareWorkersWorkflow, renderWorkflow } from "./index";

/*
 * Runs each pipeline's rendered check from outside with a fake curl or wget, which gives the
 * ANSWERS one per request (`<status>@<where it redirects to>`, or `exit:<curl's exit code>`), the
 * last one again and again, and a `sleep` that returns.
 */

type Shell = "bash" | "sh";
const has = (shell: Shell) => findExecutable(shell) !== undefined;

const LOGIN =
  "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com?kid=1&redirect_url=%2F";
const TO_LOGIN = `302@${LOGIN}`;

const FAKES = [
  'calls="$(mktemp)"',
  "trap 'rm -f \"$calls\"' EXIT",
  // Sets `status` and `to` to the next answer, and `failed` to curl's exit code when there is none.
  "next() {",
  '  echo x >> "$calls"',
  '  n="$(grep -c x "$calls")"',
  "  set -- $ANSWERS",
  '  while [ "$n" -gt 1 ] && [ "$#" -gt 1 ]; do shift; n=$((n - 1)); done',
  '  status="${1%%@*}" to="${1#*@}" failed=0',
  '  [ "$to" != "$1" ] || to=',
  '  case "$1" in exit:*) status=000 failed="${1#exit:}" ;; esac',
  "}",
  "curl() {",
  '  case " $* " in',
  '    *"/.well-known/opscrew-version "*) printf %s "$VERSION"; return 0 ;;',
  '    *" -w %{http_code} %{redirect_url} "*) next; printf "%s %s" "$status" "$to"; return "$failed" ;;',
  "  esac",
  "  next",
  '  [ "$failed" -eq 0 ] || return "$failed"',
  '  [ "$status" -lt 400 ] || return 22',
  "}",
  // BusyBox's: with -S the headers of each answer on standard error, redirects followed.
  "wget() {",
  "  next",
  '  [ "$failed" -eq 0 ] || { echo "wget: bad address" >&2; return 1; }',
  '  case " $* " in *" -qS "*)',
  '    printf "  HTTP/1.1 %s x\\r\\n  Server: cloudflare\\r\\n" "$status" >&2',
  '    [ -z "$to" ] || printf "  Location: %s\\r\\n  \\r\\n  HTTP/1.1 200 OK\\r\\n  Location: /no\\r\\n" "$to" >&2 ;;',
  "  esac",
  '  [ "$status" -lt 400 ] || return 1',
  "}",
  "sleep() { :; }",
].join("\n");

function run(shell: Shell, script: string, answers: readonly string[] = [], extra = {}) {
  // On standard input: Git Bash on Windows splits a multi-line `-c` argument wrongly.
  const result = spawnSync(shell, ["-e", "-s"], {
    input: `${FAKES}\n${script}\n`,
    env: { ...process.env, ANSWERS: answers.join(" "), ...extra },
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Every script in a rendered pipeline that tells Access's login page from an answer. */
function scriptOf(content: string): string {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      if (node.includes("access_login()")) found.push(node);
    } else if (Array.isArray(node)) {
      for (const child of node) visit(child);
    } else if (node !== null && typeof node === "object") {
      for (const child of Object.values(node)) visit(child);
    }
  };
  for (const doc of parseAllDocuments(content)) visit(doc.toJS());
  expect(found).toHaveLength(1);
  return found[0] as string;
}

const github = testPlan({ domain: "shop.example.com" });
const on = (cicd: Record<string, unknown>): DeployPlan =>
  DeployPlanSchema.parse({ ...github, cicd: { ...github.cicd, workflowPath: undefined, ...cicd } });
const gitlab = on({ provider: "gitlab-ci", registry: "gitlab-registry" });
const azure = on({
  provider: "azure-pipelines",
  registry: "acr",
  registryHost: "acmeshop.azurecr.io",
});
const bitbucket = on({
  provider: "bitbucket-pipelines",
  registry: "ghcr",
  registryHost: "ghcr.io/acme",
});
const pinned = {
  ...testContext(),
  pinnedTarget: {
    host: "198.51.100.10",
    knownHosts: "198.51.100.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKeyForBitbucket062",
  },
};

const swarm = (() => {
  const plan = portainerTestPlan();
  return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, swarm: true } });
})();

const URL = "https://shop.example.com";
const NEW = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
/** Each pipeline: its plan, its shell, its rendered file and what its step gets. */
const pipelines: [string, Shell, DeployPlan, (plan: DeployPlan) => string][] = [
  ["GitHub Actions", "bash", github, (plan) => renderWorkflow(plan, testContext()).content],
  ["GitLab CI/CD", "sh", gitlab, (plan) => renderWorkflow(plan, testContext()).content],
  ["Azure Pipelines", "bash", azure, (plan) => renderAzurePipeline(plan, pinned).content],
  ["Bitbucket Pipelines", "sh", bitbucket, (plan) => renderBitbucketPipeline(plan, pinned).content],
  ["a Swarm in Portainer", "bash", swarm, (plan) => renderWorkflow(plan, testContext()).content],
];
const workers = cloudflarePlan();
const workersWorkflow = (plan: DeployPlan) =>
  renderCloudflareWorkersWorkflow(plan, FROM_STAGING).content;

describe.skipIf(!has("sh"))("the shell's reading of an answer", () => {
  it.each([
    LOGIN,
    "https://acme.cloudflareaccess.com",
    "https://acme.cloudflareaccess.com?x=1",
    "https://a.b.cloudflareaccess.com/x",
    "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/abc/authorization?x=1",
    "https://acme.cloudflareaccess.com/cdn-cgi/access/ssox",
    "http://acme.cloudflareaccess.com/cdn-cgi/access/login/x",
    "https://cloudflareaccess.com/cdn-cgi/access/login/x",
    "https://acme.cloudflareaccess.com.example.com/cdn-cgi/access/login/x",
    "https://shop.example.com/?next=https://acme.cloudflareaccess.com/",
    "https://shop.example.com/en",
    "",
  ])("agrees with check.mjs about where a redirect leads: %s", (to) => {
    const said = run(
      "sh",
      `${ACCESS_LOGIN_FUNCTION.join("\n")}\nif access_login '${to}'; then echo login; else echo no; fi`,
    );
    expect(said).toEqual({
      status: 0,
      output: isAccessLogin({ status: 302, headers: new Headers({ location: to }) })
        ? "login\n"
        : "no\n",
    });
  });

  it("agrees with check.mjs about the answers of an open app", () => {
    const statuses = [200, 204, 301, 302, 401, 403, 404, 429, 500, 502, 521, 530];
    const said = run(
      "sh",
      [
        `for status in ${statuses.join(" ")} 000 ""; do`,
        '  answer="$status https://shop.example.com/en"',
        `  ${OPEN_ANSWER}`,
        '  [ -z "$open" ] || echo "$open"',
        "done",
      ].join("\n"),
    );
    expect(said.output.trim().split("\n").map(Number)).toEqual(statuses.filter(isOpenAnswer));
  });

  it("takes the first answer of BusyBox's wget, which follows a redirect", () => {
    const ask = `echo "[$(${wgetAnswer(URL)})]"`;
    expect(run("sh", ask, [TO_LOGIN]).output).toBe(`[302 ${LOGIN}]\n`);
    expect(run("sh", ask, ["200"]).output).toBe("[200 ]\n");
    expect(run("sh", ask, ["exit:7"]).output).toBe("[ ]\n");
  });
});

describe.each(pipelines)("the check from outside on %s (#756)", (_name, shell, base, render) => {
  const script = (healthPath: string) => scriptOf(render(withAccess(base, { healthPath })));
  const check = (healthPath: string, ...answers: string[]) =>
    run(shell, script(healthPath), answers, {
      URL: `${URL}${healthPath}`,
      VERSION_URL: `${URL}/.well-known/opscrew-version`,
      VERSION: portainerImageVersion(NEW),
      IMAGE: NEW,
    });

  it("is as it was without Access", () => {
    expect(checksAccess(base)).toBe(false);
    expect(render(base)).not.toMatch(/access_login|Cloudflare Access's|visitor without a login/);
  });

  it.skipIf(!has(shell))("takes the login page for Access, never for the new version", () => {
    for (const answers of [[TO_LOGIN], ["502", "exit:7", "200", TO_LOGIN]]) {
      const { status, output } = check("/", ...answers);
      expect(status, output).toBe(0);
      expect(output).toContain(
        "A visitor without a login is sent to Cloudflare Access, so the app itself can't be asked from outside.",
      );
      expect(output).not.toContain("attempt(s)");
    }
  });

  it.skipIf(!has(shell))("fails when the app answers by itself", () => {
    for (const answer of ["200", "401", "404", "302@https://shop.example.com/en"]) {
      const { status, output } = check("/", answer);
      expect(status, output).toBe(1);
      expect(output).toContain(
        `belongs behind Cloudflare Access, but it answered HTTP ${answer.slice(0, 3)} and did not send a visitor to Cloudflare Access`,
      );
      expect(output).toContain("Run `opscrew provision`");
    }
  });

  it.skipIf(!has(shell))("calls no app open that only errors, refuses or is silent", () => {
    for (const answer of ["502", "403", "exit:28"]) {
      const { status, output } = check("/", answer);
      expect(status, output).toBe(1);
      expect(output).toContain("did not");
      expect(output).not.toContain("belongs behind Cloudflare Access");
    }
  });

  it.skipIf(!has(shell))("asks the app itself on the health path that stays open", () => {
    const healthy = check("/up", "200");
    expect(healthy.status, healthy.output).toBe(0);
    expect(healthy.output).not.toContain("Cloudflare Access");
    const failing = check("/up", "500");
    expect(failing.status, failing.output).toBeGreaterThan(0);
  });

  it.skipIf(!has(shell))("says when Access closes that path, and fails nothing", () => {
    const { status, output } = check("/up", TO_LOGIN);
    expect(status, output).toBe(0);
    expect(output).toMatch(/^(::warning::|Warning: )/m);
    expect(output).toContain(
      `Cloudflare Access's login page answers at ${URL}/up, the health path that OpsCrew leaves open there, so the app itself could not be asked from outside.`,
    );
  });
});

describe("the check from outside of a site on Cloudflare's hosting (#756)", () => {
  const script = () => scriptOf(workersWorkflow(withAccess(workers, { healthPath: "/up" })));
  const check = (...answers: string[]) => run("bash", script(), answers, { URL });

  it("is as it was without Access", () => {
    expect(workersWorkflow(workers)).not.toContain("access_login");
  });

  it.skipIf(!has("bash"))(
    "asks the front page, which is behind Access, whatever the health path",
    () => {
      const login = check("exit:35", TO_LOGIN);
      expect(login.status, login.output).toBe(0);
      expect(login.output).toContain("Cloudflare activated the new version.");
      const open = check("200");
      expect(open.status, open.output).toBe(1);
      expect(open.output).toContain(
        "::error::https://shop.example.com belongs behind Cloudflare Access, but it answered HTTP 200",
      );
    },
  );

  it.skipIf(!has("bash"))(
    "still only warns while Cloudflare has not issued the certificate",
    () => {
      const pending = check("exit:35");
      expect(pending.status, pending.output).toBe(0);
      expect(pending.output).toContain("::warning::Cloudflare has not issued the certificate for");
      const down = check("exit:35", "exit:28");
      expect(down.status, down.output).toBe(1);
    },
  );
});

describe("accessCheckLines", () => {
  it("gives back the pipeline's own lines for an app without Access", () => {
    const lines = ["curl it"];
    expect(accessCheckLines(github, outsideAccessCheck(github, "shop.example.com"), lines)).toEqual(
      lines,
    );
  });

  it("keeps those lines for the open health path, and drops them behind Access", () => {
    const lines = ["curl it", "", "echo done"];
    const at = (healthPath: string) => {
      const plan = withAccess(github, { healthPath });
      return accessCheckLines(plan, outsideAccessCheck(plan, "shop.example.com"), lines);
    };
    expect(at("/up").slice(-5)).toEqual(["else", "  curl it", "", "  echo done", "fi"]);
    expect(at("/").join("\n")).not.toContain("curl it");
  });
});
