/**
 * Feature 084's Python runtime check in design (T8407): OpsCrew's static check of a Python
 * runtime's configuration (`checkPythonRuntimeConfig`) and `opscrew scan`'s Django and Flask debug
 * rules, run over the app's own files for a plan that sets `app.build.pythonRuntime`. Design
 * refuses the plan on a `high` finding and shows a `medium` one. The renderer checks the image
 * OpsCrew writes itself.
 *
 * Only what the deployed image runs is read:
 * - for Django, the app's Python files in its folder that are settings modules (`settings.py`, a
 *   `settings/` package, `settings_production.py`, any file that sets `INSTALLED_APPS`), without
 *   the development and test ones; at most `MAX_SOURCE_FILES` files are read to find them, those
 *   with `settings` in their path first, and the check says when the app has more;
 * - the `gunicorn.conf.py` in the app's folder, which Gunicorn reads from the folder it starts in,
 *   for the two Gunicorn runtimes;
 * - for the user's own Dockerfile: that Dockerfile (`app.dockerfile`, whatever its name) and the
 *   `*.sh` scripts its `ENTRYPOINT` and `CMD` run, found through its `COPY` lines or by their path
 *   in the build context, never another Dockerfile or script of the repository;
 * - for an image Railpack builds: `railpack.json` in the build context and the app's Procfile,
 *   of which the check reads the command Railpack starts; for Buildpacks, the Procfile;
 * - the values design knows of the plan's environment (the fixed production settings; the plan
 *   holds the names of the others, never their values);
 * - for the debug rules, the app's Python files in its folder, without tests and without what
 *   `opscrew/scan.yaml` ignores.
 */
import { posix } from "node:path";
import type { Finding } from "@opscrew/contracts";
import { readTextIfExists } from "@opscrew/core";
import {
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
  runScan,
  SEVERITY_RANK,
} from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { fixedProductionValue } from "../shared/app-env";
import { appDirOf, under } from "./code-changes";
import { type PythonSources, pythonFrameworkOf } from "./python-runtime";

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
const FLASK_DEBUG = "config/flask-debug";

/** A path the scan's Django rules take for a settings module by its name alone. */
const SETTINGS_PATH = /settings/i;

/** A Dockerfile instruction of the last stage: its keyword in upper case, and its words. */
interface Instruction {
  keyword: string;
  words: string[];
}

/** An instruction's words: exec form (`["a", "b"]`) as written, else split at blanks. */
function wordsOf(args: string): string[] {
  const text = args.trim();
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Not exec form after all.
    }
  }
  return text.split(/\s+/).map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
}

/** The instructions of the Dockerfile's last stage, with `\` continuations joined. */
function lastStage(dockerfile: string): Instruction[] {
  let stage: Instruction[] = [];
  for (const line of dockerfile.replace(/\\[ \t]*\r?\n/g, " ").split(/\r?\n/)) {
    const instruction = /^\s*([A-Za-z]+)\s+(.*)$/.exec(line);
    if (!instruction) continue;
    const keyword = (instruction[1] as string).toUpperCase();
    if (keyword === "FROM") stage = [];
    else stage.push({ keyword, words: wordsOf(instruction[2] as string) });
  }
  return stage;
}

/** A `COPY` source pattern (`docker/*.sh`) as a test of a repository path. */
function sourcePattern(source: string): RegExp {
  const escaped = source.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
}

/**
 * The repository files of the `*.sh` scripts the Dockerfile's `ENTRYPOINT` and `CMD` run. A script
 * is named by its path in the image, so each is found through the `COPY` (or `ADD`) that puts a
 * file of the build context `context` there (into a folder when the destination ends in `/`, is
 * `.` or `..`, or is a folder an earlier `WORKDIR` or `COPY` made, at any level above its
 * files), else by its path as written, in the context. A file of the script's name copied to the
 * folder the script runs from went into a folder of the base image, which the Dockerfile alone
 * doesn't show as one. One that is found in none of these ways is the one file of that name
 * among `files`; when several share the name, none of them is read, so a script the image never
 * runs can't refuse the plan.
 */
export function startScripts(
  dockerfile: string,
  files: readonly string[],
  context: string,
): string[] {
  const inContext = (path: string) => posix.normalize(posix.join(context, path));
  const has = (path: string) => files.includes(path);
  let workdir = "/";
  /**
   * The image's paths known to be folders: each `WORKDIR`, where a `COPY` put files, and every
   * folder above those.
   */
  const folders = new Set(["/"]);
  const isFolder = (path: string) => {
    for (let at = path; at !== "/"; at = posix.dirname(at)) folders.add(at);
  };
  /** Each file a `COPY` puts in the image, by its path there; a later `COPY` wins. */
  const copied = new Map<string, string>();
  const put = (path: string, from: string) => {
    copied.set(path, from);
    isFolder(posix.dirname(path));
  };
  const run = new Set<string>();
  for (const { keyword, words } of lastStage(dockerfile)) {
    if (keyword === "WORKDIR" && words[0] !== undefined) {
      workdir = posix.resolve(workdir, words[0]);
      isFolder(workdir);
    } else if (keyword === "COPY" || keyword === "ADD") {
      // A file of another stage or image is not the repository's.
      if (words.some((word) => word.startsWith("--from="))) continue;
      const paths = words.filter((word) => !word.startsWith("--"));
      const to = paths.pop();
      if (to === undefined) continue;
      const target = posix.resolve(workdir, to);
      // Docker copies a file into the destination when that is a folder: one written as such
      // ("dir/", ".", ".."), one that takes several sources, or one the image already has.
      const folder = paths.length > 1 || /(?:^|\/)\.{0,2}$/.test(to) || folders.has(target);
      for (const source of paths) {
        const from = inContext(source);
        if (has(from)) {
          put(folder ? posix.join(target, posix.basename(from)) : target, from);
          continue;
        }
        // A folder, with what is under it, or a pattern, whose files go into the target.
        const pattern = /[*?]/.test(source) ? sourcePattern(from) : undefined;
        for (const file of files) {
          if (pattern?.test(file)) put(posix.join(target, posix.basename(file)), file);
          else if (pattern === undefined && (from === "." || file.startsWith(`${from}/`))) {
            put(posix.join(target, from === "." ? file : file.slice(from.length + 1)), file);
          }
        }
      }
      if (folder) isFolder(target);
    } else if (keyword === "ENTRYPOINT" || keyword === "CMD") {
      for (const script of words.join(" ").matchAll(/[\w./-]+\.sh\b/g)) {
        run.add(`${workdir}\n${script[0]}`);
      }
    }
  }
  const found = new Set<string>();
  for (const entry of run) {
    const [from, script] = entry.split("\n") as [string, string];
    const written = inContext(script.replace(/^\/+/, ""));
    const named = files.filter(
      (file) => file.endsWith(".sh") && posix.basename(file) === posix.basename(script),
    );
    const path = posix.resolve(from, script);
    // Copied to the script's folder as if to a file: that folder is the base image's.
    const beside = copied.get(posix.dirname(path));
    const file =
      copied.get(path) ??
      (beside !== undefined && posix.basename(beside) === posix.basename(path)
        ? beside
        : has(written)
          ? written
          : named.length === 1
            ? named[0]
            : undefined);
    if (file !== undefined) found.add(file);
  }
  return [...found];
}

/** A top-level `if __name__ == "__main__":`, as it is nearly always written. */
const MAIN_GUARD = /^if\s+__name__\s*==\s*["']__main__["']\s*:/;

/**
 * True when line `line` of the Python file `content` is in the block of a top-level
 * `if __name__ == "__main__":`, which runs only when the file itself is run, never when a server
 * imports it: indented under it, or after its colon on the same line. The guard written another
 * way (`if "__main__" == __name__:`) is not read as one.
 */
function underMainGuard(content: string, line: number): boolean {
  const lines = content.split(/\r?\n/);
  const indentOf = (text: string) => text.length - text.trimStart().length;
  if (MAIN_GUARD.test(lines[line - 1] ?? "")) return true;
  let indent = indentOf(lines[line - 1] ?? "");
  for (let at = line - 2; at >= 0 && indent > 0; at--) {
    const text = lines[at] as string;
    if (text.trim() === "" || text.trimStart().startsWith("#")) continue;
    if (indentOf(text) >= indent) continue;
    indent = indentOf(text);
    if (indent === 0) return MAIN_GUARD.test(text);
  }
  return false;
}

/** A finding as one line: its title, where it is, what is wrong and what to do. */
export function lineOf(finding: Finding, note = ""): string {
  const { file, line } = finding;
  const place = file === undefined ? "" : ` (${file}${line === undefined ? "" : `:${line}`})`;
  return `${finding.title}${place}: ${finding.description} ${finding.remediation}${note}`;
}

/**
 * Checks the app's own Python runtime settings for a plan that sets `app.build.pythonRuntime`
 * (module comment); a plan without one is not checked, so it designs as it did. Reads the
 * repository at `deps.paths.root`, nothing else.
 *
 * Flask's `debug=True` in the block of `if __name__ == "__main__":` is a warning with the
 * Dockerfile OpsCrew writes, whose server imports the app and never runs that block; anywhere
 * else, and with the user's own Dockerfile or another builder, which may run the file itself, it
 * refuses the plan.
 *
 * `known` is what the caller has already read of the repository (detection's signals, the
 * project's file list); what it leaves out is detected and walked here.
 * @throws ArtifactError when `opscrew/scan.yaml` is invalid, as `opscrew scan` does.
 */
export async function checkPythonApp(
  deps: Pick<PhaseDeps, "paths" | "fetch" | "runner" | "version">,
  facts: ProjectFacts,
  plan: Pick<DeployPlan, "app">,
  known: Partial<PythonSources> = {},
): Promise<PythonAppCheck> {
  const build = plan.app.build;
  const runtime = build?.pythonRuntime;
  if (build === undefined || runtime === undefined) return { refused: [], warnings: [] };
  const root = deps.paths.root;
  const dir = appDirOf(facts);
  const read = (file: string) =>
    readTextIfExists(posix.join(root.replaceAll("\\", "/"), file)).catch(() => undefined);
  const all = known.files ?? (await listProjectFiles(root)).files;
  /** The app's Python code: what the debug rules' findings are kept for. */
  const code = all.filter(
    (file) => isInDir(dir, file) && file.endsWith(".py") && isAppCodeFile(file),
  );
  const signals = known.signals ?? (await detectPythonRuntime(root, facts.appDir));
  const framework = pythonFrameworkOf(facts, signals);
  /** What the check itself has to say, besides its findings. */
  const notes: string[] = [];

  const files: PythonRuntimeFile[] = [];
  const add = async (path: string) => {
    if (files.some((file) => file.path === path)) return;
    const content = await read(path);
    if (content !== undefined) files.push({ path, content });
  };
  // Django's settings modules among the app's Python files: one has `settings` in its path or
  // sets INSTALLED_APPS (the check then leaves the development ones out). Only their text is
  // kept. A gunicorn.conf.py is Gunicorn's only in the folder it starts in.
  if (framework === "django") {
    const python = code.filter((file) => posix.basename(file) !== "gunicorn.conf.py");
    const named = python.filter((file) => SETTINGS_PATH.test(file));
    const candidates = [...named, ...python.filter((file) => !SETTINGS_PATH.test(file))];
    const taken = candidates.slice(0, MAX_SOURCE_FILES);
    for (const path of taken) {
      const content = await read(path);
      if (content === undefined) continue;
      if (SETTINGS_PATH.test(path) || content.includes("INSTALLED_APPS")) {
        files.push({ path, content });
      }
    }
    if (candidates.length > taken.length) {
      const count = (n: number) => n.toLocaleString("en-US");
      notes.push(
        `This app has ${count(candidates.length)} Python files, and OpsCrew's check of Django's settings read ${count(taken.length)} of them, those with \`settings\` in their path first. A settings module with another name among the ${count(candidates.length - taken.length)} it did not read was not checked.`,
      );
    }
  }
  if (runtime === "gunicorn" || runtime === "gunicorn-uvicorn") {
    await add(under(dir, "gunicorn.conf.py"));
  }
  if (build.builder === "own-dockerfile") {
    const dockerfile = await read(plan.app.dockerfile);
    if (dockerfile !== undefined) {
      files.push({ path: plan.app.dockerfile, content: dockerfile, kind: "dockerfile" });
      const context = plan.app.buildContext ?? ".";
      for (const script of startScripts(dockerfile, all, context)) await add(script);
    }
  } else if (build.builder !== "generated-dockerfile") {
    // The builder starts the Procfile's command, and Railpack its railpack.json's before that;
    // OpsCrew's own image starts neither.
    if (build.builder === "railpack") {
      await add(posix.normalize(posix.join(plan.app.buildContext ?? ".", "railpack.json")));
    }
    await add(under(dir, "Procfile"));
  }
  const env: Record<string, string> = {};
  for (const variable of plan.app.env) {
    const fixed = variable.source === "derived" ? fixedProductionValue(variable.name) : undefined;
    if (fixed !== undefined) env[variable.name] = fixed;
  }
  const found: { finding: Finding; note?: string }[] = checkPythonRuntimeConfig({
    framework,
    files,
    env,
  }).map((finding) => ({ finding }));

  // `opscrew scan`'s debug rule for the framework, on the code the app runs, as the scan reports
  // it: without tests and without what opscrew/scan.yaml ignores.
  const rule = DEBUG_RULES[framework];
  const scanner = defaultScanners({ includeExternal: false }).find((s) => s.id === CONFIG_SCANNER);
  if (rule !== undefined && scanner !== undefined) {
    const appCode = new Set(code);
    const report = await runScan(root, {
      offline: true,
      fetch: deps.fetch,
      runner: deps.runner,
      version: deps.version,
      scanners: [scanner],
    });
    const failed = report.scanners.find((status) => status.status === "failed");
    if (failed !== undefined) {
      throw new Error(
        `OpsCrew's check of the app's code for debug mode did not finish: ${failed.reason ?? "unknown error"}`,
      );
    }
    for (const finding of report.findings) {
      if (finding.ruleId !== rule || finding.file === undefined || !appCode.has(finding.file)) {
        continue;
      }
      const guarded =
        rule === FLASK_DEBUG &&
        build.builder === "generated-dockerfile" &&
        finding.line !== undefined &&
        underMainGuard((await read(finding.file)) ?? "", finding.line);
      found.push(
        guarded
          ? {
              finding: { ...finding, severity: "medium" },
              note: ' OpsCrew\'s image never runs this block, which is under `if __name__ == "__main__":`; running the file by hand does.',
            }
          : { finding },
      );
    }
  }

  // The worst first, then by file (in code-point order) and line.
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  found.sort(
    ({ finding: a }, { finding: b }) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      byText(a.file ?? "", b.file ?? "") ||
      (a.line ?? 0) - (b.line ?? 0),
  );
  const lines = (keep: (finding: Finding) => boolean) =>
    found.filter(({ finding }) => keep(finding)).map(({ finding, note }) => lineOf(finding, note));
  return {
    refused: lines((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high),
    warnings: [...lines((f) => f.severity === "medium"), ...notes],
  };
}
