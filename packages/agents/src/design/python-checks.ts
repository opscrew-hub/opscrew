/**
 * Feature 084's Python runtime check in design (T8407): OpsCrew's static check of a Python
 * runtime's configuration (`checkPythonRuntimeConfig`) and `opscrew scan`'s Django and Flask debug
 * rules, run over the app's own files for a plan that sets `app.build.pythonRuntime`. Design
 * refuses the plan on a `high` finding and shows a `medium` one. The renderer checks the image
 * OpsCrew writes itself.
 *
 * Only what the deployed image runs is read:
 * - Django's settings in the app's folder (the check leaves out development and test modules);
 * - the `gunicorn.conf.py` in the app's folder, which Gunicorn reads from the folder it starts in,
 *   for the two Gunicorn runtimes;
 * - for the user's own Dockerfile: that Dockerfile (`app.dockerfile`) and the `*.sh` scripts its
 *   `ENTRYPOINT` and `CMD` name, never another Dockerfile or script of the repository;
 * - for an image Railpack builds: the Procfile's `web:` command, which Railpack starts;
 * - the values design knows of the plan's environment (the fixed production settings; the plan
 *   holds the names of the others, never their values).
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { Finding } from "@opscrew/contracts";
import { readTextIfExists } from "@opscrew/core";
import {
  DJANGO_SETTINGS,
  detectPythonRuntime,
  isAppCodeFile,
  isInDir,
  listProjectFiles,
  MAX_SOURCE_FILES,
} from "@opscrew/detect";
import type { DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import {
  checkPythonRuntimeConfig,
  defaultScanners,
  type PythonRuntimeFile,
  SEVERITY_RANK,
} from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { fixedProductionValue } from "../shared/app-env";
import { appDirOf, under } from "./code-changes";
import { pythonFrameworkOf } from "./python-runtime";

/** {@link checkPythonApp}'s result: each finding as one plain line, with its place and what to do. */
export interface PythonAppCheck {
  /** The `high` findings, which stop design. */
  refused: string[];
  /** The `medium` findings, which design shows. */
  warnings: string[];
}

/** The scanner of `opscrew scan` that holds the Django and Flask debug rules. */
const CONFIG_SCANNER = "opscrew-config";

/** `opscrew scan`'s debug rule for each framework that has one. */
const DEBUG_RULES: Readonly<Record<string, string>> = {
  django: "config/django-debug",
  flask: "config/flask-debug",
};

/** The `*.sh` scripts among `files` that the Dockerfile's `ENTRYPOINT` and `CMD` name. */
function startScripts(dockerfile: string, files: readonly string[]): string[] {
  const names = new Set<string>();
  for (const instruction of dockerfile
    .replace(/\\\r?\n/g, " ")
    .matchAll(/^[ \t]*(?:ENTRYPOINT|CMD)\b(.*)$/gim)) {
    for (const script of (instruction[1] ?? "").matchAll(/[\w./-]+\.sh\b/g)) {
      names.add(posix.basename(script[0]));
    }
  }
  return files.filter((file) => file.endsWith(".sh") && names.has(posix.basename(file)));
}

/**
 * The Procfile's `web:` command as a script the check reads, on the line it has in the Procfile.
 * The check tells files apart by name and knows no Procfile, so the command goes in under
 * `<Procfile>.sh`; {@link lineOf} names the Procfile again.
 */
function procfileWeb(path: string, text: string): PythonRuntimeFile | undefined {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => /^web:/.test(line));
  if (at === -1) return undefined;
  const command = (lines[at] as string).slice("web:".length).trim();
  return { path: `${path}.sh`, content: `${"\n".repeat(at)}${command}\n` };
}

/** A finding as one line: its title, where it is, what is wrong and what to do. */
function lineOf(finding: Finding, procfile: PythonRuntimeFile | undefined): string {
  const fromProcfile = procfile !== undefined && finding.file === procfile.path;
  const file = fromProcfile ? procfile.path.slice(0, -".sh".length) : finding.file;
  const place =
    file === undefined ? "" : ` (${file}${finding.line === undefined ? "" : `:${finding.line}`})`;
  const text = `${finding.title}${place}: ${finding.description} ${finding.remediation}`;
  return fromProcfile ? text.replaceAll(procfile.path, `${file}'s web command`) : text;
}

/**
 * Checks the app's own Python runtime settings for a plan that sets `app.build.pythonRuntime`
 * (module comment); a plan without one is not checked, so it designs as it did. Reads the
 * repository at `deps.paths.root`, nothing else.
 */
export async function checkPythonApp(
  deps: Pick<PhaseDeps, "paths" | "fetch" | "runner">,
  facts: ProjectFacts,
  plan: Pick<DeployPlan, "app">,
): Promise<PythonAppCheck> {
  const build = plan.app.build;
  const runtime = build?.pythonRuntime;
  if (build === undefined || runtime === undefined) return { refused: [], warnings: [] };
  const root = deps.paths.root;
  const dir = appDirOf(facts);
  const read = (file: string) => readTextIfExists(join(root, ...file.split("/")));
  const inApp = (await listProjectFiles(root)).files.filter((file) => isInDir(dir, file));
  const code = inApp
    .filter((file) => file.endsWith(".py") && isAppCodeFile(file))
    .slice(0, MAX_SOURCE_FILES);
  const framework = pythonFrameworkOf(facts, await detectPythonRuntime(root, facts.appDir));

  const paths: string[] = [];
  if (framework === "django") paths.push(...code.filter((file) => DJANGO_SETTINGS.test(file)));
  if (runtime === "gunicorn" || runtime === "gunicorn-uvicorn") {
    paths.push(under(dir, "gunicorn.conf.py"));
  }
  let procfile: PythonRuntimeFile | undefined;
  if (build.builder === "own-dockerfile") {
    const dockerfile = await read(plan.app.dockerfile);
    if (dockerfile !== undefined) {
      paths.push(plan.app.dockerfile, ...startScripts(dockerfile, inApp));
    }
  } else if (build.builder !== "generated-dockerfile") {
    const path = under(dir, "Procfile");
    const text = await read(path);
    procfile = text === undefined ? undefined : procfileWeb(path, text);
  }
  const files: PythonRuntimeFile[] = procfile === undefined ? [] : [procfile];
  for (const path of new Set(paths)) {
    const content = await read(path);
    if (content !== undefined) files.push({ path, content });
  }
  const env: Record<string, string> = {};
  for (const variable of plan.app.env) {
    const fixed = variable.source === "derived" ? fixedProductionValue(variable.name) : undefined;
    if (fixed !== undefined) env[variable.name] = fixed;
  }
  const findings = checkPythonRuntimeConfig({ framework, files, env });

  // `opscrew scan`'s debug rule for the framework, on the code the app runs.
  const rule = DEBUG_RULES[framework];
  const scanner = defaultScanners({ includeExternal: false }).find((s) => s.id === CONFIG_SCANNER);
  if (rule !== undefined && scanner !== undefined) {
    const scanned = await scanner.scan({
      rootDir: root,
      files: code,
      readFile: (file) => readFile(join(root, ...file.split("/")), "utf8"),
      offline: true,
      fetch: deps.fetch,
      runner: deps.runner,
    });
    findings.push(...scanned.filter((finding) => finding.ruleId === rule));
  }

  // The worst first, then by file (in code-point order) and line.
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  findings.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      byText(a.file ?? "", b.file ?? "") ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  const lines = (keep: (finding: Finding) => boolean) =>
    findings.filter(keep).map((finding) => lineOf(finding, procfile));
  return {
    refused: lines((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high),
    warnings: lines((f) => f.severity === "medium"),
  };
}
