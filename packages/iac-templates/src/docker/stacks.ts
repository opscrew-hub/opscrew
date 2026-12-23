import { escapeRegExp } from "@opscrew/core";
import {
  cleanRepoPath,
  type ImageBuilder,
  isClientExposedEnvName,
  type JsRuntime,
  type ProjectFacts,
  type RuntimeLanguage,
} from "@opscrew/plan-schema";
import { bunCommand, missingJsProgram } from "../js/commands";
import {
  IMAGES,
  PACKAGE_MANAGERS,
  type PinArch,
  PYPI_PACKAGES,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { planFilePath } from "../workflow/shared";
import { type BaseImage, tagOnlyNote } from "./images";
import { withoutNpmTokens } from "./npm-tokens";
import {
  NODE_TOOL_BINS,
  npxBin,
  packageScriptOf,
  RELEASE_TOOLS_HELPER,
  releaseToolsHelper,
  TYPESCRIPT_RUNNERS,
} from "./release-tools";

/** Container recipe chosen for an app. */
export type DockerStack =
  | "next-standalone"
  | "node-server"
  | "static-spa"
  | "python-fastapi"
  | "python-django"
  | "python-generic";

/**
 * True when a variable of the plan's `app.env` goes to the image's build, not to the running app:
 * a client-exposed name, or one marked `buildArg: true` or `buildSecret: true`. A secret one
 * reaches the build only as a BuildKit secret, never as a build argument.
 */
export function isBuildValue(variable: {
  name: string;
  buildArg?: boolean | undefined;
  buildSecret?: boolean | undefined;
}): boolean {
  return (
    isClientExposedEnvName(variable.name) ||
    variable.buildArg === true ||
    variable.buildSecret === true
  );
}

const NODE_SERVER_FRAMEWORKS = ["express", "fastify", "@nestjs/core", "nestjs", "hono", "koa"];

function hasFramework(facts: ProjectFacts, ...names: string[]): boolean {
  return facts.frameworks.some((f) => names.includes(f.name));
}

/** Picks the recipe for the detected stack, or undefined when OpsCrew has no template for it. */
export function detectStack(facts: ProjectFacts): DockerStack | undefined {
  const usesPython = facts.languages.includes("python");
  const usesJs = facts.languages.includes("javascript") || facts.languages.includes("typescript");
  if (hasFramework(facts, "fastapi")) return "python-fastapi";
  if (hasFramework(facts, "django")) return "python-django";
  if (facts.appKind === "static-spa") return "static-spa";
  if (hasFramework(facts, "next")) return "next-standalone";
  if (usesJs && (hasFramework(facts, ...NODE_SERVER_FRAMEWORKS) || facts.build.startCommand)) {
    return "node-server";
  }
  if (usesPython) return "python-generic";
  if (usesJs) return "node-server";
  return undefined;
}

/**
 * The Dockerfile line that adds the pinned supercronic, which runs the plan's cron jobs, for `arch`
 * (the image's): BuildKit checks the download against OpsCrew's SHA-256 and fails the build on a
 * mismatch.
 */
export function supercronicAdd(arch: PinArch): string {
  return `ADD --checksum=sha256:${TOOLS.supercronic.sha256[arch]} --chmod=755 ${toolDownloadUrl("supercronic", arch)} /usr/local/bin/supercronic`;
}

/**
 * The runtime stage's supercronic lines for `arch`, with a note for the file's owner naming the
 * app's plan (`planFile`); or none.
 */
export function supercronic(arch: PinArch | undefined, planFile: string): string[] {
  if (arch === undefined) return [];
  return [
    `# supercronic runs the cron jobs in ${planFile} (the cron service).`,
    supercronicAdd(arch),
  ];
}

/**
 * The users the generated Dockerfiles run as, by name and as `uid:gid` (the owner Docker gives a
 * new volume on their folders): the Node image's own `node`, and the `app` user the Python stage
 * adds (useradd gives its group the same id).
 */
export const GENERATED_USERS = {
  node: { name: "node", owner: "1000:1000" },
  python: { name: "app", uid: 10001, owner: "10001:10001" },
} as const;

/** The folders of the image a volume keeps, absolute: SQLite's, the kept folder's, and extra volumes. */
export interface KeptFolders {
  /** SQLite's folder (`storage.sqlite`). */
  sqlite?: string | undefined;
  /** The kept folder (`storage.files`). */
  files?: string | undefined;
  /** Additional named persistent volumes (`storage.volumes`, feature 069). */
  volumes?: ReadonlyArray<{ name: string; folder: string }> | undefined;
}

/**
 * The runtime stage's `USER` line, then each folder a volume keeps (`kept`): `WORKDIR` makes a
 * missing folder as that user (the app's files are already theirs), so Docker gives a new volume on
 * it that owner; the stage then returns to `/app`. The notes name the app's plan (`planFile`).
 */
export function runAs(user: string, kept: KeptFolders, planFile: string): string[] {
  const made = (folder: string | undefined, title: string, field: string) =>
    folder === undefined
      ? []
      : [
          `# ${title} (${field} in ${planFile}), made as the app's user: Docker gives a new volume on it the folder's owner.`,
          `WORKDIR ${folder}`,
        ];
  const folders = [
    ...made(kept.sqlite, "SQLite's folder", "storage.sqlite"),
    ...made(kept.files, "The kept folder", "storage.files"),
    ...(kept.volumes ?? []).flatMap((volume) =>
      made(
        volume.folder,
        `The persistent volume ${volume.name}`,
        `storage.volumes (${volume.name})`,
      ),
    ),
  ];
  return folders.length === 0 ? [`USER ${user}`] : [`USER ${user}`, ...folders, "WORKDIR /app"];
}

/**
 * What feature 086's `jsRuntime: "node"` changes in a Node.js image (`nodeHardening` in
 * `../js/node`). An app without it gets none of this, so its Dockerfile stays as it was (SC-8601).
 */
export interface NodeHardening {
  /** The stages before the build's: the pinned tini. */
  stages: readonly string[];
  /** The flags of every `RUN` that installs packages: the npm token's secret mount, or nothing. */
  installMount: string;
  /** Lines of the build stage after a Next.js app was gathered into `/out`. */
  nextBuild: (dir: string) => readonly string[];
  /** The runtime stage's end, in place of its `USER` and `CMD`: `start` is the server's command. */
  end: (start: string, kind: "next" | "server") => readonly string[];
}

/** The first lines of every Dockerfile, with the note when its base is pinned by tag only. */
export const header = (stack: DockerStack | "bun" | "deno", base: BaseImage) =>
  [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew (${stack}). You own this file: edit it freely; OpsCrew only creates it`,
    "# when it is missing.",
    ...tagOnlyNote(base),
  ].join("\n");

/**
 * Sets the shell variable `spec` to the npm package of pnpm, Yarn or Bun to install, read in the
 * folder of the app's package.json: the exact version its `packageManager` names, without
 * corepack's `+sha…` hash, else OpsCrew's pin; a range, tag or URL there stops the command. Yarn 2
 * and later are published as `@yarnpkg/cli-dist`.
 */
export function packageManagerSpec(pm: "pnpm" | "yarn" | "bun"): string {
  const pin = PACKAGE_MANAGERS[pm];
  const exact = `/^${pm}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)(?:\\+.*)?$/`;
  // `\x27` is an apostrophe: the script sits in single quotes.
  const version = `const p=require("./package.json").packageManager||"";const m=${exact}.exec(p);if(!m&&p.startsWith("${pm}@")){console.error("package.json\\x27s packageManager must name an exact version, such as ${pm}@${pin}");process.exit(1)}const v=m?m[1]:"${pin}";`;
  const name = pm === "yarn" ? '(/^1\\./.test(v)?"yarn@":"@yarnpkg/cli-dist@")' : `"${pm}@"`;
  return `spec="$(node -e '${version}console.log(${name}+v)')"`;
}

/**
 * Installs pnpm or Yarn ({@link packageManagerSpec}) with the image's npm, as root (Node 25 and
 * later ship no corepack). The Node image's own Yarn 1 (Node 24 and earlier) is unlinked first,
 * because npm will not overwrite it.
 */
function packageManagerInstall(pm: "pnpm" | "yarn"): string {
  const install = `${packageManagerSpec(pm)} && npm install -g --no-audit --no-fund "$spec"`;
  return pm === "yarn" ? `rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg && ${install}` : install;
}

/** Shell snippet installing JS dependencies with the detected package manager. */
export function jsInstall(facts: ProjectFacts): string {
  switch (facts.packageManager) {
    case "pnpm":
      return `${packageManagerInstall("pnpm")} && if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi`;
    case "yarn":
      return `${packageManagerInstall("yarn")} && if [ -f yarn.lock ]; then yarn install --frozen-lockfile; else yarn install; fi`;
    default:
      return "if [ -f package-lock.json ]; then npm ci; else npm install; fi";
  }
}

/** Regex source matching a shell command that runs `pm` (`pnpm` or `pnpx`, or `yarn`). */
const callsSource = (pm: "pnpm" | "yarn") =>
  `(^|[\\s;&|(])${pm === "pnpm" ? "(pnpm|pnpx)" : "yarn"}(\\s|$)`;

/** True when `command` runs `pm`. */
function calls(pm: "pnpm" | "yarn", command: string | undefined): boolean {
  return command !== undefined && new RegExp(callsSource(pm)).test(command);
}

/**
 * A pnpm start command that runs a package script of the app (`pnpm start`, `pnpm run <script>`,
 * their `cd <dir> && ` form, and `--filter` for a workspace member, as detection and
 * {@link jsScript} write them), as `npm run <script>` in the app folder. A filter must be
 * `./<dir>` or a package name, which the build checks is the app's (`filterName`). Undefined
 * otherwise.
 */
function npmStart(
  command: string,
  dir: string,
): { command: string; script: string; filterName?: string } | undefined {
  const inDir = inAppFolder(command, dir);
  const pattern =
    dir === "." || inDir !== command
      ? /^pnpm (?:start|run ([\w:][\w:.-]*))$/
      : /^pnpm --filter ('[^']*'|\S+) (?:start|run ([\w:][\w:.-]*))$/;
  const match = pattern.exec(inDir);
  if (match === null) return undefined;
  const filter = inDir === command && dir !== "." ? match[1] : undefined;
  const script = (filter === undefined ? match[1] : match[2]) ?? "start";
  const translated = {
    script,
    command: `${dir === "." ? "" : `cd ${shellQuote(dir)} && `}npm run ${script}`,
  };
  if (filter === undefined || filter === shellQuote(`./${dir}`)) return translated;
  return PACKAGE_NAME.test(filter) ? { ...translated, filterName: filter } : undefined;
}

/** An npm package name (`api`, `@acme/api`). */
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/**
 * Stops the build when the workspace package a `--filter <name>` start command names is not the
 * app's: `node -e '…' <app's package.json> <name> <app folder>`.
 */
const FILTER_NAME_CHECK = `node -e 'const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).name;if(n!==process.argv[2]){console.error("The start command runs pnpm --filter "+process.argv[2]+", but the app in "+process.argv[3]+" is named "+n+": change the CMD line of this Dockerfile to the command that starts the app.");process.exit(1)}'`;

/**
 * How the Node.js server image starts with nothing to download: its start command, and the
 * runtime stage's lines (run as root) that install pnpm or Yarn when the image runs it. A pnpm
 * app's package script runs with `npm run`, so pnpm (a 60 MB binary) goes in only when the release
 * command, a start command other than a package script, or the script itself calls it. Yarn goes in
 * whenever the start or release command calls it: a Plug'n'Play install needs Yarn's loader, and
 * which linker the app uses shows only once it is installed. Either is the build stage's version.
 */
function runtimePackageManager(
  facts: ProjectFacts,
  dir: string,
  start: string,
  releaseCommand: string | undefined,
): { start: string; lines: string[] } {
  const pm = facts.packageManager;
  if (pm !== "pnpm" && pm !== "yarn") return { start, lines: [] };
  const install = `${atInstallRoot(facts, dir, packageManagerInstall(pm))} && rm -rf /root/.npm`;
  const name = pm === "pnpm" ? "pnpm" : "Yarn";
  const always = [
    `# ${name} runs the start or release command, so it is installed here, at the build stage's`,
    "# version: nothing is downloaded when the container starts.",
    `RUN ${install}`,
  ];
  const npm = pm === "pnpm" ? npmStart(start, dir) : undefined;
  if (npm === undefined) {
    return { start, lines: calls(pm, start) || calls(pm, releaseCommand) ? always : [] };
  }
  const manifest = shellQuote(dir === "." ? "package.json" : `${dir}/package.json`);
  const nameCheck =
    npm.filterName === undefined
      ? []
      : [
          `# npm runs the script of the app in ${dir}: the build stops if \`--filter ${npm.filterName}\` names another package.`,
          `RUN ${FILTER_NAME_CHECK} ${manifest} ${npm.filterName} ${shellQuote(dir)}`,
        ];
  if (calls(pm, releaseCommand)) return { start: npm.command, lines: [...nameCheck, ...always] };
  // npm runs the script's `pre` and `post` scripts too.
  const scriptCallsPnpm = `node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).scripts||{};const n=process.argv[2];process.exit(["pre"+n,n,"post"+n].some((k)=>/${callsSource("pnpm")}/.test(s[k]))?0:1)' ${manifest} ${npm.script}`;
  return {
    start: npm.command,
    lines: [
      ...nameCheck,
      `# The app starts with npm, so the image needs no pnpm, unless the \`${npm.script}\` script (or its`,
      "# pre or post script) calls it; then it is installed here, at the build stage's version.",
      `RUN if ${scriptCallsPnpm}; then ${install}; fi`,
    ],
  };
}

function jsRun(facts: ProjectFacts, script: string): string {
  switch (facts.packageManager) {
    case "pnpm":
      return `pnpm run ${script}`;
    case "yarn":
      return `yarn ${script}`;
    default:
      return `npm run ${script}`;
  }
}

/**
 * Shell command leaving only the production dependencies in the build stage's tree, after the
 * build. `moved`: a release tool was moved to the production dependencies, so pnpm's lockfile no
 * longer matches package.json.
 */
function jsProdInstall(facts: ProjectFacts, moved: boolean): string {
  switch (facts.packageManager) {
    case "pnpm":
      // `pnpm prune --prod` cannot prune a workspace, and an install over the full tree leaves the
      // development packages in node_modules/.pnpm, so the tree is installed again.
      return `find . -name node_modules -type d -prune -exec rm -rf {} + && ${
        moved
          ? "pnpm install --prod --no-frozen-lockfile"
          : "if [ -f pnpm-lock.yaml ]; then pnpm install --prod --frozen-lockfile; else pnpm install --prod; fi"
      }`;
    case "yarn":
      // `yarn workspaces focus` is built into Yarn 4; Yarn 2 and 3 have it only with the
      // workspace-tools plugin, and stop with what to do otherwise.
      return [
        'if [ "$(yarn --version | cut -d. -f1)" = 1 ]; then',
        "if [ -f yarn.lock ]; then yarn install --production --frozen-lockfile; else yarn install --production; fi;",
        "elif yarn workspaces focus --help > /dev/null 2>&1; then yarn workspaces focus --all --production;",
        `else echo '${YARN_FOCUS_MISSING}' >&2; exit 1; fi`,
      ].join(" ");
    default:
      return "npm prune --omit=dev";
  }
}

/** Why a Yarn 2 or 3 build stops without the workspace-tools plugin (no single quotes: sh). */
const YARN_FOCUS_MISSING =
  'OpsCrew leaves the development dependencies out of the image with yarn workspaces focus, which Yarn 2 and 3 have only with the workspace-tools plugin: run "yarn plugin import workspace-tools" and commit .yarnrc.yml and .yarn/plugins, or move to Yarn 4 ("yarn set version stable").';

/**
 * What the image must keep for a release command: the packages of the migration tool it runs, or
 * the package script whose tool the build stage looks up. Undefined when it runs no known tool.
 * `npmScriptsOnly`: only `npm run` scripts count (the Next.js runtime has no pnpm, Yarn, Bun or
 * workspace root).
 */
function releaseNeeds(
  command: string | undefined,
  npmScriptsOnly = false,
): { packages: readonly string[]; script?: string } | undefined {
  if (command === undefined) return undefined;
  const tool = releaseToolOf(command);
  if (tool?.packageScript) {
    const bare = bareCommand(command);
    const script = packageScriptOf(bare);
    if (npmScriptsOnly && !/^npm\s/.test(bare)) return undefined;
    return script === undefined ? undefined : { packages: [], script };
  }
  return tool?.packages?.length ? { packages: tool.packages } : undefined;
}

/** `node <helper> <mode> …` for the release command's needs, run from the repository root. */
function helperRun(
  mode: "move" | "versions",
  dir: string,
  needs: { packages: readonly string[]; script?: string },
): string {
  const script = needs.script === undefined ? "-" : shellQuote(needs.script);
  return [
    `node ${RELEASE_TOOLS_HELPER} ${mode}`,
    shellQuote(dir),
    script,
    ...needs.packages.map(shellQuote),
  ].join(" ");
}

/** What the comments call the tool: its packages, or the tool of the package script. */
function toolWords(needs: { packages: readonly string[]; script?: string }): string {
  return needs.script === undefined
    ? needs.packages.join(" and ")
    : `the tool the \`${needs.script}\` script runs`;
}

const TYPESCRIPT_NOTE = `# ${TYPESCRIPT_RUNNERS.join(", ")} stay too when installed, for TypeScript configs and migrations.`;

/**
 * The end of a Node.js server's build stage: only production dependencies stay, plus the packages
 * of the migration tool the release command runs (moved to the production dependencies first).
 */
function jsProdDependencies(
  facts: ProjectFacts,
  dir: string,
  releaseCommand?: string,
  installMount = "",
): string[] {
  const needs = releaseNeeds(releaseCommand);
  const prune = atInstallRoot(facts, dir, jsProdInstall(facts, needs !== undefined));
  if (needs === undefined) {
    return [
      "# Only production dependencies go into the image: development ones (TypeScript, test tools)",
      "# stay in this stage.",
      `RUN ${installMount}${prune}`,
    ];
  }
  return [
    "# Only production dependencies go into the image: development ones (TypeScript, test tools)",
    `# stay in this stage. The image keeps ${toolWords(needs)}, which the release command runs.`,
    TYPESCRIPT_NOTE,
    ...releaseToolsHelper(),
    `RUN ${installMount}${helperRun("move", dir, needs)} && ${prune}`,
  ];
}

/**
 * The end of a Next.js build stage when the release command runs a migration tool: the tool is
 * installed on its own at the version this stage installed (Prisma's engines with it), then
 * `/out/node_modules` is copied over it (the standalone files win) and the result replaces it.
 * The build fails when a tool's package is then missing, so `npx` never downloads one at deploy.
 * The app folder's files (configuration, migrations) missing from `/out` are copied in, so the
 * command runs from `/app` as it does in the repository.
 */
function nextReleaseTool(dir: string, releaseCommand?: string, installMount = ""): string[] {
  const needs = releaseNeeds(releaseCommand, true);
  if (needs === undefined) return [];
  const from = shellQuote(dir === "." ? "/app" : `/app/${dir}`);
  const to = shellQuote(dir === "." ? "/out" : `/out/${dir}`);
  return [
    `# The release command runs ${toolWords(needs)}: the image gets it, at the version this stage`,
    "# installed, with the app folder's files for its configuration and migrations.",
    TYPESCRIPT_NOTE,
    ...releaseToolsHelper(),
    `RUN ${installMount}tools="$(${helperRun("versions", dir, needs)})" \\`,
    '  && if [ -n "$tools" ]; then mkdir -p /tmp/release-tools /out/node_modules && cd /tmp/release-tools \\',
    `    && echo '{"private":true}' > package.json && npm install --no-audit --no-fund $tools \\`,
    "    && cp -a /out/node_modules/. node_modules/ && rm -rf /out/node_modules \\",
    "    && mv node_modules /out/node_modules; fi \\",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion.
    '  && for tool in $tools; do name="${tool%@*}"; [ -f "/out/node_modules/$name/package.json" ] \\',
    '    || { echo "The image lacks $name, which the release command runs." >&2; exit 1; }; done \\',
    `  && mkdir -p ${to} && cd ${from} \\`,
    `  && find . -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .next -exec cp -an {} ${to}/ \\;`,
  ];
}

/**
 * Build values the frontend reads while it is built (client-exposed names) and the plan's
 * variables marked `buildArg: true` (`buildArgs`): non-secret ones as `ARG`/`ENV` lines, secret
 * ones as BuildKit secret mounts for the build command's `RUN`, so they stay out of the image's
 * layers and config.
 */
export function buildValues(
  facts: ProjectFacts,
  buildArgs: readonly string[],
): { lines: string[]; mounts: string } {
  const values = facts.envVars.filter((v) => isClientExposedEnvName(v.name));
  const plain = values.filter((v) => !v.secretLikely).map((v) => v.name);
  const marked = buildArgs.filter((name) => !plain.includes(name));
  const secret = values.filter((v) => v.secretLikely).map((v) => v.name);
  const declare = (names: string[]) =>
    names.flatMap((name) => [`ARG ${name}`, `ENV ${name}=$${name}`]);
  const lines = [
    ...(plain.length === 0
      ? []
      : [
          "# Values baked into the frontend at build time (public by design; never put secrets here).",
          ...declare(plain),
        ]),
    ...(marked.length === 0
      ? []
      : [
          "# Values the plan marks as build arguments (buildArg: true); the provenance lists them.",
          ...declare(marked),
        ]),
    ...(secret.length === 0
      ? []
      : [
          "# Values the code treats as secrets reach the build command as BuildKit secret mounts, which",
          "# keeps them out of ARG/ENV and the image config. A client-exposed value (NEXT_PUBLIC_*,",
          "# VITE_*) still ends up in the browser bundle, whatever the mount does: never put a real",
          "# secret in one.",
        ]),
  ];
  return {
    lines,
    mounts: secret.map((name) => `--mount=type=secret,id=${name},env=${name} `).join(""),
  };
}

/** Repo-relative directory of the app (`facts.appDir`, normalised; `.` for the repository root). */
export function appDirectory(facts: ProjectFacts): string {
  return cleanRepoPath(facts.appDir);
}

const PLAIN_PATH = /^[A-Za-z0-9._/@+-]+$/;
const PLAIN_SOURCE = /^[A-Za-z0-9._/@+*-]+$/;

/** One `ENV` line setting `env` (values hold no space or quote), for the generated Dockerfiles. */
export function envLine(env: Record<string, string>): string {
  return `ENV ${Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join(" ")}`;
}

/** A `COPY` instruction that switches to the JSON form when a path needs quoting. */
export function copy(prefix: string, sources: string[], destination: string): string {
  const paths = [...sources, destination];
  return paths.every((path) => PLAIN_SOURCE.test(path))
    ? `${prefix} ${paths.join(" ")}`
    : `${prefix} [${paths.map((path) => JSON.stringify(path)).join(", ")}]`;
}

/**
 * `COPY --from=build` that switches to the JSON form when a path needs quoting; the files are the
 * `node` user's, or root's (`rootOwned`).
 */
function copyFromBuild(source: string, destination: string, rootOwned = false): string {
  return copy(`COPY --from=build${rootOwned ? "" : " --chown=node:node"}`, [source], destination);
}

function shellQuote(value: string): string {
  return PLAIN_PATH.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Package name of a yarn workspace, read from the commands detection wrote. */
function yarnWorkspaceName(facts: ProjectFacts): string | undefined {
  const { buildCommand, startCommand, installCommand } = facts.build;
  for (const command of [startCommand, buildCommand, installCommand]) {
    const name = command?.match(/\byarn workspace (\S+)/)?.[1];
    if (name) return name;
  }
  return undefined;
}

/**
 * Command running a package script of the app from the repository root: the plain form at the
 * root, the package manager's workspace flag for a workspace member, and `cd <dir> && …` for a
 * folder that is not part of a workspace (or a yarn workspace whose package name is unknown).
 */
function jsScript(facts: ProjectFacts, dir: string, script: string): string {
  if (dir === ".") return jsRun(facts, script);
  const inDir = `cd ${shellQuote(dir)} && ${jsRun(facts, script)}`;
  if (!facts.monorepo) return inDir;
  switch (facts.packageManager) {
    case "pnpm":
      return `pnpm --filter ${shellQuote(`./${dir}`)} run ${script}`;
    case "yarn": {
      const name = yarnWorkspaceName(facts);
      return name ? `yarn workspace ${shellQuote(name)} ${script}` : inDir;
    }
    default:
      return `npm run ${script} --workspace ${shellQuote(dir)}`;
  }
}

/**
 * `command` where the app's dependencies are installed: at the root for the root app and for
 * workspace members (the root lockfile covers the whole workspace), inside the folder otherwise.
 */
export function atInstallRoot(facts: ProjectFacts, dir: string, command: string): string {
  return dir === "." || facts.monorepo ? command : `cd ${shellQuote(dir)} && ${command}`;
}

/** The start of a JS image's build stage: the whole repository in `/app`, dependencies installed. */
function jsBuildStage(
  facts: ProjectFacts,
  dir: string,
  base: BaseImage,
  installMount = "",
): string[] {
  return [
    `FROM ${base.ref} AS build`,
    "WORKDIR /app",
    "COPY . .",
    `RUN ${installMount}${atInstallRoot(facts, dir, jsInstall(facts))}`,
  ];
}

/** Header note for an app in a subfolder (nothing at the root). */
export function jsFolderNote(facts: ProjectFacts, dir: string): string[] {
  if (dir === ".") return [];
  return facts.monorepo
    ? [
        "# The image is built from the repository root so the root lockfile and workspace packages",
        `# are available; the app lives in ${dir}.`,
      ]
    : [`# The image is built from the repository root; the app lives in ${dir}.`];
}

/** Start script the Next.js build stage writes into the image (`/out` becomes `/app`). */
const NEXT_START_SCRIPT = "/app/opscrew-start.sh";

/**
 * Shell lines copying one standalone layout into `/out`: the standalone root, `.next/static` and
 * `public` next to the server (in `serverDir`, relative to the standalone root), and a start
 * script running that server.
 */
function standaloneToOut(dir: string, serverDir: string): string[] {
  const inApp = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const out = (path: string) => (serverDir === "." ? `/out/${path}` : `/out/${serverDir}/${path}`);
  const server = serverDir === "." ? "/app/server.js" : `/app/${serverDir}/server.js`;
  return [
    `    cp -a ${shellQuote(`${inApp(".next/standalone")}/.`)} /out/ \\`,
    `    && mkdir -p ${shellQuote(out(".next"))} \\`,
    `    && cp -a ${shellQuote(inApp(".next/static"))} ${shellQuote(out(".next/static"))} \\`,
    `    && cp -a ${shellQuote(inApp("public"))} ${shellQuote(out("public"))} \\`,
    `    && printf '#!/bin/sh\\nexec node "%s"\\n' ${shellQuote(server)} > /out/opscrew-start.sh; \\`,
  ];
}

/**
 * Next.js image that builds whether or not the config sets `output: "standalone"`. The build stage
 * gathers what runs into `/out` and writes `/out/opscrew-start.sh`: with standalone output, the
 * standalone server plus `.next/static` and `public` (a small image); without it, the whole built
 * app with its dependencies, started with `next start` on `$PORT` and `$HOSTNAME`. The runtime
 * stage copies `/out` and runs the script, so a missed config edit costs image size, never a
 * failed build. For an app in a monorepo folder (`facts.appDir`, or the `next` framework's path),
 * the image is built from the repository root so the root lockfile and workspace packages are
 * available; the standalone server is found at `<dir>/server.js` (with `outputFileTracingRoot` at
 * the repository root) or at the standalone root. When `releaseCommand` runs a migration tool,
 * the image also gets that tool and the app folder's files (see {@link nextReleaseTool}).
 * `npmTokenFiles` as in {@link nodeServerDockerfile}.
 */
export function nextStandaloneDockerfile(
  facts: ProjectFacts,
  planFile: string,
  port: number,
  base: BaseImage,
  releaseCommand?: string,
  cron?: PinArch,
  kept: KeptFolders = {},
  buildArgs: readonly string[] = [],
  hardening?: NodeHardening,
  npmTokenFiles?: readonly string[],
): string {
  const dir = appDirectory(facts);
  const atRoot = dir === ".";
  const inApp = (path: string) => (atRoot ? path : `${dir}/${path}`);
  const command = facts.build.buildCommand ?? jsScript(facts, dir, "build");
  // A `cd` must not leak into the `mkdir` that follows, which runs from the repository root.
  const build = /^cd\s/.test(command) ? `(${command})` : command;
  const standalone = inApp(".next/standalone");
  const notes = atRoot
    ? [
        '# Builds with or without `output: "standalone"` in next.config.* (OpsCrew adds it as a code',
        "# change). With it, the image ships only the standalone server, .next/static and public;",
        "# without it, the image holds the whole built app with its dependencies and runs",
        "# `next start`. The build stage gathers what runs into /out, with /out/opscrew-start.sh as",
        "# the entry point.",
      ]
    : [
        `# Builds with or without \`output: "standalone"\` in ${dir}/next.config.*. Because the app`,
        "# lives in a monorepo, the standalone output also needs `outputFileTracingRoot` pointing at",
        "# the repository root, for example",
        `# \`outputFileTracingRoot: path.join(__dirname, "${"../".repeat(dir.split("/").length)}")\` (OpsCrew adds both as a code change).`,
        `# With them, the image ships only the standalone server (started from ${dir}/server.js),`,
        "# .next/static and public; without them, the image holds the whole built workspace with its",
        "# dependencies and runs `next start` in the app folder. The build stage gathers what runs",
        "# into /out, with /out/opscrew-start.sh as the entry point. The image is built from the",
        "# repository root so the root lockfile and workspace packages are available.",
      ];
  const resolveNext = `node -p "require.resolve('next/dist/bin/next')"`;
  const nextBin = atRoot ? resolveNext : `cd ${shellQuote(dir)} && ${resolveNext}`;
  const values = buildValues(facts, buildArgs);
  return [
    header("next-standalone", base),
    ...notes,
    "",
    ...(hardening?.stages ?? []),
    ...jsBuildStage(facts, dir, base, hardening?.installMount),
    "ENV NEXT_TELEMETRY_DISABLED=1",
    ...values.lines,
    `RUN ${values.mounts}${build} && mkdir -p ${shellQuote(inApp("public"))}`,
    "# The standalone server when the build made one, otherwise the whole app with `next start`.",
    "RUN mkdir -p /out \\",
    `  && if [ -f ${shellQuote(`${standalone}/${inApp("server.js")}`)} ]; then \\`,
    ...standaloneToOut(dir, dir),
    ...(atRoot
      ? []
      : [
          `  elif [ -f ${shellQuote(`${standalone}/server.js`)} ]; then \\`,
          ...standaloneToOut(dir, "."),
        ]),
    "  else \\",
    // `next start` keeps the development dependencies: next.config.ts can need `typescript`.
    `    rm -rf ${shellQuote(inApp(".next/cache"))} && cp -a . /out/ \\`,
    // Assigned first, so a next binary that cannot be found fails the build, not the deploy.
    `    && NEXT_BIN="$(${nextBin})" && [ -n "$NEXT_BIN" ] \\`,
    `    && printf '#!/bin/sh\\ncd "%s"\\nexec node "%s" start --hostname "\${HOSTNAME:-0.0.0.0}" --port "\${PORT:-${port}}"\\n' \\`,
    `      ${shellQuote(atRoot ? "/app" : `/app/${dir}`)} "$NEXT_BIN" > /out/opscrew-start.sh; \\`,
    "  fi",
    ...nextReleaseTool(dir, releaseCommand, hardening?.installMount),
    ...(hardening?.nextBuild(dir) ?? []),
    ...withoutNpmTokens(npmTokenFiles, "/out"),
    "",
    `FROM ${base.ref} AS runtime`,
    "WORKDIR /app",
    ...supercronic(cron, planFile),
    `ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=${port} HOSTNAME=0.0.0.0`,
    copyFromBuild("/out", "./", hardening !== undefined),
    ...(hardening?.end(`sh ${NEXT_START_SCRIPT}`, "next") ?? [
      ...runAs(GENERATED_USERS.node.name, kept, planFile),
      `EXPOSE ${port}`,
      `CMD ["sh", ${JSON.stringify(NEXT_START_SCRIPT)}]`,
    ]),
    "",
  ].join("\n");
}

/**
 * Node.js server image; an app in a subfolder is built from the root and started from there. The
 * image holds the built repository with the production dependencies, plus the packages of the
 * migration tool `releaseCommand` runs, and pnpm or Yarn only when a command the image runs calls
 * it (see {@link runtimePackageManager}). The registry tokens in `npmTokenFiles` stay out of it.
 */
export function nodeServerDockerfile(
  facts: ProjectFacts,
  planFile: string,
  port: number,
  base: BaseImage,
  releaseCommand?: string,
  cron?: PinArch,
  kept: KeptFolders = {},
  buildArgs: readonly string[] = [],
  hardening?: NodeHardening,
  npmTokenFiles?: readonly string[],
): string {
  const dir = appDirectory(facts);
  const runtime = runtimePackageManager(
    facts,
    dir,
    facts.build.startCommand ?? jsScript(facts, dir, "start"),
    releaseCommand,
  );
  const values = buildValues(facts, buildArgs);
  const lines = [
    header("node-server", base),
    ...jsFolderNote(facts, dir),
    "",
    ...(hardening?.stages ?? []),
    ...jsBuildStage(facts, dir, base, hardening?.installMount),
    ...values.lines,
  ];
  if (facts.build.buildCommand) lines.push(`RUN ${values.mounts}${facts.build.buildCommand}`);
  lines.push(
    ...jsProdDependencies(facts, dir, releaseCommand, hardening?.installMount),
    ...withoutNpmTokens(npmTokenFiles, "/app"),
    "",
    `FROM ${base.ref} AS runtime`,
    "WORKDIR /app",
    ...supercronic(cron, planFile),
    // HOST: servers such as @astrojs/node standalone listen on localhost unless told otherwise.
    `ENV NODE_ENV=production PORT=${port} HOST=0.0.0.0`,
    copyFromBuild("/app", "./", hardening !== undefined),
    ...runtime.lines,
    ...(hardening?.end(runtime.start, "server") ?? [
      ...runAs(GENERATED_USERS.node.name, kept, planFile),
      `EXPOSE ${port}`,
      `CMD ["sh", "-c", ${JSON.stringify(runtime.start)}]`,
    ]),
    "",
  );
  return lines.join("\n");
}

/**
 * Static site image. For an app in a subfolder, the default output folder is `<dir>/dist`
 * (a detected `outputDir` is already relative to the repository root).
 */
export function staticSpaDockerfile(
  facts: ProjectFacts,
  planFile: string,
  base: BaseImage,
  cron?: PinArch,
  buildArgs: readonly string[] = [],
): string {
  const dir = appDirectory(facts);
  const build = facts.build.buildCommand ?? jsScript(facts, dir, "build");
  const outputDir = facts.build.outputDir ?? (dir === "." ? "dist" : `${dir}/dist`);
  const caddyfile = [
    "{",
    "\tauto_https off",
    "\tadmin off",
    "}",
    ":8080 {",
    "\troot * /srv",
    "\tencode zstd gzip",
    "\ttry_files {path} /index.html",
    "\tfile_server",
    "}",
  ];
  const values = buildValues(facts, buildArgs);
  return [
    header("static-spa", base),
    "# Builds the site with Node, then serves the static files with Caddy on port 8080 as an",
    "# unprivileged user (OpsCrew's outer Caddy terminates TLS in front of it).",
    ...jsFolderNote(facts, dir),
    "",
    ...jsBuildStage(facts, dir, base),
    ...values.lines,
    `RUN ${values.mounts}${build}`,
    "",
    `FROM ${IMAGES.caddy.ref}`,
    ...supercronic(cron, planFile),
    copy("COPY --from=build", [`/app/${outputDir}`], "/srv"),
    `RUN printf '%s\\n' ${caddyfile.map((line) => `'${line}'`).join(" ")} > /etc/caddy/Caddyfile \\`,
    "  && chown -R 65534:65534 /data /config \\",
    // The image's /usr/bin/caddy carries the file capability cap_net_bind_service, which the
    // kernel refuses to exec under `cap_drop: ALL` + `no-new-privileges`. A plain copy drops it;
    // port 8080 needs no capability.
    "  && cp /usr/bin/caddy /usr/local/bin/caddy",
    "USER 65534",
    "EXPOSE 8080",
    'CMD ["/usr/local/bin/caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]',
    "",
  ].join("\n");
}

/**
 * Base of every Python image, with supercronic for `cron`. Only the app folder is copied into
 * `/app`, so an app in a subfolder runs exactly as it would at the root.
 */
function pythonBase(
  stack: DockerStack,
  port: number,
  facts: ProjectFacts,
  base: BaseImage,
  cron: PinArch | undefined,
  planFile: string,
): string[] {
  const dir = appDirectory(facts);
  return [
    header(stack, base),
    ...(dir === "."
      ? []
      : [`# Built from the repository root; only ${dir} is copied into the image.`]),
    "",
    `FROM ${base.ref}`,
    `ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PORT=${port}`,
    "WORKDIR /app",
    ...supercronic(cron, planFile),
    `RUN useradd --create-home --uid ${GENERATED_USERS.python.uid} ${GENERATED_USERS.python.name}`,
    ...pythonInstall(facts, dir),
    copy("COPY --chown=app:app", [dir], "."),
  ];
}

/** `pip install <name>==<version>`, at the version pins.ts holds. */
function pipInstall(name: keyof typeof PYPI_PACKAGES): string {
  return `pip install ${name}==${PYPI_PACKAGES[name]}`;
}

/** Installs the server `name` (pinned) only when the app's dependencies lack it (theirs stays). */
export function pythonServer(
  name: "gunicorn" | "uvicorn" | "uvicorn_worker" | "granian" | "hypercorn" | "daphne",
): string {
  return `RUN python -c "import ${name}" 2>/dev/null || ${pipInstall(name)}`;
}

/** Copies the app's dependency files from its folder `dir` and installs its dependencies, as root. */
export function pythonInstall(facts: ProjectFacts, dir: string): string[] {
  const inApp = (...files: string[]) =>
    files.map((file) => (dir === "." ? file : `${dir}/${file}`));
  switch (facts.packageManager) {
    case "poetry":
      return [
        copy("COPY", inApp("pyproject.toml", "poetry.lock*"), "./"),
        `RUN ${pipInstall("poetry")} && poetry config virtualenvs.create false && poetry install --only main --no-root`,
      ];
    case "uv":
      return [
        copy("COPY", inApp("pyproject.toml", "uv.lock*"), "./"),
        `RUN ${pipInstall("uv")} && uv pip install --system -r pyproject.toml`,
      ];
    case "pipenv":
      return [
        copy("COPY", inApp("Pipfile", "Pipfile.lock*"), "./"),
        `RUN ${pipInstall("pipenv")} && pipenv install --system --deploy`,
      ];
    default:
      return [
        copy("COPY", inApp("requirements*.txt"), "./"),
        "RUN pip install -r requirements.txt",
      ];
  }
}

/**
 * Detected start command as it runs inside the image: the `cd <dir> && ` prefix detection adds for
 * an app in a subfolder is dropped, because the image holds only that folder.
 */
function pythonStart(facts: ProjectFacts): string | undefined {
  const start = facts.build.startCommand;
  return start === undefined ? undefined : inAppFolder(start, appDirectory(facts));
}

/**
 * A command detection wrote for the repository root, as it runs in an image that holds only `dir`
 * (copied to the working folder): `cd <dir> && ` goes and `cd <dir>/<sub> && ` becomes
 * `cd <sub> && `. Other commands are returned unchanged.
 */
function inAppFolder(command: string, dir: string): string {
  if (dir === ".") return command;
  for (const folder of [dir, shellQuote(dir)]) {
    if (command.startsWith(`cd ${folder} && `)) return command.slice(`cd ${folder} && `.length);
    const sub = new RegExp(`^cd ${escapeRegExp(folder)}/(\\S+) && `).exec(command);
    if (sub) return `cd ${sub[1]} && ${command.slice(sub[0].length)}`;
  }
  return command;
}

/** The detected release command as the app's image runs it, or why the image cannot. */
export interface ImageReleaseCommand {
  /** The command for `app.releaseCommand`, when the image can run it. */
  command?: string;
  /** Plain-English reason the detected command was left out of the plan, and what to do. */
  notRun?: string;
}

/** What a known migration command needs from the image that runs it. */
interface ReleaseTool {
  /** What OpsCrew found, for messages (`Drizzle migrations`). */
  found: string;
  /** Which kind of image can run it. */
  runtime: "node" | "python" | "other";
  /**
   * The language whose image runs it when Railpack or Buildpacks build that language (`php` for
   * artisan): absent for a separate CLI no builder installs.
   */
  language?: RuntimeLanguage;
  /** What the image must contain, for messages (`the Diesel CLI`). */
  needs: string;
  /** npm packages the command runs, which Node.js images keep (`prisma`). */
  packages?: readonly string[];
  /** A package script: the build stage reads it and keeps the tool it runs. */
  packageScript?: true;
}

const NODE_TOOL = (name: string, packages: readonly string[] = []): ReleaseTool => ({
  found: `${name} migrations`,
  runtime: "node",
  language: "node",
  needs: `the ${name} command-line tool and the migration files`,
  packages,
});
const PYTHON_TOOL = (name: string): ReleaseTool => ({
  found: `${name} migrations`,
  runtime: "python",
  needs: "Python and the app's Python packages",
});
const OTHER_TOOL = (found: string, needs: string, language?: RuntimeLanguage): ReleaseTool => ({
  found,
  runtime: "other",
  needs,
  ...(language === undefined ? {} : { language }),
});

/**
 * Migration commands detection writes other than `npx <tool>` (see `NODE_TOOL_BINS`), after any
 * `cd …` and `VAR=value` prefixes.
 */
const RELEASE_TOOLS: readonly [RegExp, ReleaseTool][] = [
  [/^yarn rw\b/, NODE_TOOL("Redwood")],
  [/^node ace\b/, NODE_TOOL("AdonisJS")],
  [
    /^(?:npm|pnpm|yarn|bun)\s/,
    {
      found: "a migration script in package.json",
      runtime: "node",
      needs: "the package scripts, the tools they call and the migration files",
      packageScript: true,
    },
  ],
  [/^python manage\.py\b/, PYTHON_TOOL("Django")],
  [/^flask db\b/, PYTHON_TOOL("Flask")],
  [/^alembic\b/, PYTHON_TOOL("Alembic")],
  [/^aerich\b/, PYTHON_TOOL("Aerich")],
  [/^tortoise\b/, PYTHON_TOOL("Tortoise ORM")],
  [/^piccolo\b/, PYTHON_TOOL("Piccolo")],
  [/^yoyo\b/, PYTHON_TOOL("Yoyo")],
  [/^pw_migrate\b/, PYTHON_TOOL("peewee-migrate")],
  [/^python craft\b/, PYTHON_TOOL("Masonite")],
  [
    /^(?:bin\/rails|bundle exec)\b/,
    OTHER_TOOL("Ruby migrations", "Ruby and the app's gems", "ruby"),
  ],
  [/^php\b/, OTHER_TOOL("PHP migrations", "PHP and the app's Composer packages", "php")],
  [/^migrate -path\b/, OTHER_TOOL("golang-migrate migrations", "the golang-migrate CLI")],
  [/^goose\b/, OTHER_TOOL("goose migrations", "the goose CLI")],
  [/^atlas\b/, OTHER_TOOL("Atlas migrations", "the Atlas CLI")],
  [/^diesel\b/, OTHER_TOOL("Diesel migrations", "the Diesel CLI")],
  [/^sqlx\b/, OTHER_TOOL("sqlx migrations", "the sqlx CLI")],
  [/^sea-orm-cli\b/, OTHER_TOOL("SeaORM migrations", "the SeaORM CLI")],
  [
    /^bin\/[a-z][a-z0-9_]* eval\b/,
    OTHER_TOOL("Ecto migrations", "the Elixir release of the app", "elixir"),
  ],
  [/^mix\b/, OTHER_TOOL("Ecto migrations", "Mix and the Elixir build toolchain")],
  [/^dotnet\b/, OTHER_TOOL("EF Core migrations", "the .NET SDK and the dotnet-ef tool", "dotnet")],
];

/** A command without the `cd …` and `VAR=value` prefixes detection writes. */
function bareCommand(command: string): string {
  return command
    .replace(/^(?:cd \S+ && )+/, "")
    .replace(/^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S+) )+/, "");
}

/** The migration tool a release command runs, when it is one detection writes. */
function releaseToolOf(command: string): ReleaseTool | undefined {
  const bare = bareCommand(command);
  const bin = npxBin(bare);
  const npx = bin === undefined ? undefined : NODE_TOOL_BINS[bin];
  if (npx !== undefined) return NODE_TOOL(npx.name, npx.packages);
  return RELEASE_TOOLS.find(([pattern]) => pattern.test(bare))?.[1];
}

const IMAGE_NAMES: Record<Exclude<DockerStack, "static-spa">, string> = {
  "next-standalone": "Next.js standalone",
  "node-server": "Node.js",
  "python-fastapi": "Python",
  "python-django": "Python",
  "python-generic": "Python",
};

/** Why an image of another kind cannot run the command (for example Rails in a Node.js image). */
function wrongImage(
  tool: ReleaseTool,
  stack: Exclude<DockerStack, "static-spa">,
  command: string,
  plan: string,
) {
  return `OpsCrew found ${tool.found}, but \`${command}\` needs ${tool.needs}, which the ${IMAGE_NAMES[stack]} image OpsCrew builds for this app does not include, so deploys will not run it. Set \`app.releaseCommand\` in ${plan} to a command the image can run, or run the migrations yourself against the production database before each deploy that changes the schema.`;
}

/**
 * The detected release command (`facts.build.releaseCommand`) as it runs in the app's image.
 * Python images hold only the app folder and its Python packages, so the folder prefix detection
 * added is dropped. Node.js images keep the command: the server image holds the repository with
 * its production packages, and both it and the Next.js standalone image get the packages of the
 * migration tool the command or its package script runs (the standalone image also the app
 * folder's files). Left out with a reason: a known migration command for another kind of image
 * (Rails or Diesel, say, which OpsCrew cannot build images for yet), a Node.js tool OpsCrew does
 * not install in the Next.js standalone image, and a command that changes into a monorepo folder
 * that image may lack. Empty without a release command or for a static site (no app container).
 * The reasons name the plan of the app `key` (a further app's; the first app's by default), whose
 * `app.releaseCommand` the user sets: design calls this before the plan exists. With `build`, the
 * builder design chose: when Railpack, Buildpacks or the app's own Dockerfile build the very
 * language the command's tool runs in, that image runs it, whatever stack OpsCrew's own Dockerfile
 * would have picked (a Laravel app's `php artisan migrate --force` in Railpack's PHP image or in
 * its own FrankenPHP image).
 */
export function imageReleaseCommand(
  facts: ProjectFacts,
  key?: string,
  build?: ImageBuild,
): ImageReleaseCommand {
  const command = facts.build.releaseCommand;
  if (command === undefined) return {};
  const plan = planFilePath({ app: { key } });
  const jsRuntime = build?.jsRuntime;
  if (jsRuntime === "bun" || jsRuntime === "deno") {
    const inImage = jsRuntime === "bun" ? bunCommand(command) : command;
    const missing = missingJsProgram(jsRuntime, inImage);
    if (missing === undefined) return { command: inImage };
    const title = jsRuntime === "bun" ? "Bun" : "Deno";
    return {
      notRun: `OpsCrew found the release command \`${command}\`, but the app's ${title} image has no \`${missing}\`, so deploys will not run it. Set \`app.releaseCommand\` in ${plan} to a command ${title} runs, or run the migrations yourself against the production database before each deploy that changes the schema.`,
    };
  }
  // Elixir Mix Release images copy the compiled release directly to `/app`, without Mix in the
  // slim Debian runtime stage and without any monorepo subfolder prefix.
  if (build?.runtime?.language === "elixir") {
    const bare = bareCommand(command);
    if (build.builder === "generated-dockerfile") {
      if (/^mix\b/.test(bare)) {
        return {
          notRun: `OpsCrew found Ecto migrations, but \`${command}\` runs \`mix\`, which is not included in the slim Mix Release runtime image. Add a release module (\`mix phx.gen.release\`) and set \`app.releaseCommand\` in ${plan} to \`bin/<app> eval "<App>.Release.migrate"\`.`,
        };
      }
      return { command: command.replace(/^(?:cd \S+ && )+/, "") };
    }
    return { command: inAppFolder(command, appDirectory(facts)) };
  }
  const stack = detectStack(facts);
  if (stack === undefined || stack === "static-spa") return {};
  const tool = releaseToolOf(command);
  const python = stack.startsWith("python-");
  if (tool !== undefined && tool.runtime !== (python ? "python" : "node")) {
    if (buildsLanguageOf(build, tool)) return { command };
    return { notRun: wrongImage(tool, stack, command, plan) };
  }
  if (python) return { command: inAppFolder(command, appDirectory(facts)) };
  if (stack !== "next-standalone" || releaseNeeds(command, true) !== undefined) return { command };
  if (tool !== undefined) {
    return {
      notRun: `OpsCrew found ${tool.found}, but the Next.js standalone image keeps only the files the server needs, not ${tool.needs}, so deploys cannot run \`${command}\`. Run the migrations another way: change the Dockerfile so the image keeps them, then set \`app.releaseCommand\` in ${plan}; or run the command yourself against the production database before each deploy that changes the schema.`,
    };
  }
  const dir = appDirectory(facts);
  if (dir !== "." && command.startsWith("cd ")) {
    return {
      notRun: `The release command \`${command}\` changes into ${dir}, which the Next.js standalone image may not contain, so OpsCrew left it out of the plan. Set \`app.releaseCommand\` in ${plan} to a command that runs from the image's working folder (/app).`,
    };
  }
  return { command };
}

/** `app.releaseCommand` for the plan: {@link imageReleaseCommand}'s command, when there is one. */
export function releaseCommandInImage(facts: ProjectFacts, build?: ImageBuild): string | undefined {
  return imageReleaseCommand(facts, undefined, build).command;
}

/** The builder design chose for the app's image, with the language it builds (`app.build`). */
export interface ImageBuild {
  builder: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
  /** The JavaScript runtime of OpsCrew's own Dockerfile (feature 086). */
  jsRuntime?: JsRuntime | undefined;
}

/**
 * True when Railpack, Buildpacks or the app's own Dockerfile build the language `tool` runs in, so
 * their image has it (the app's own image is of the language design read for the app).
 */
function buildsLanguageOf(build: ImageBuild | undefined, tool: ReleaseTool): boolean {
  return (
    build !== undefined &&
    build.builder !== "generated-dockerfile" &&
    tool.language !== undefined &&
    build.runtime?.language === tool.language
  );
}

/** Uvicorn target (`module:app`) from the detected start command, or `main:app`. */
function uvicornTarget(facts: ProjectFacts): string {
  const match = pythonStart(facts)?.match(/uvicorn\s+([\w.]+:[\w]+)/);
  return match?.[1] ?? "main:app";
}

/** Private and loopback CIDR ranges trusted by uvicorn behind OpsCrew's shared edge proxy. */
export const UVICORN_FORWARDED_ALLOW_IPS =
  "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

export function fastapiDockerfile(
  facts: ProjectFacts,
  planFile: string,
  port: number,
  base: BaseImage,
  cron?: PinArch,
  kept: KeptFolders = {},
): string {
  return [
    ...pythonBase("python-fastapi", port, facts, base, cron, planFile),
    "# uvicorn serves the app; it is added (pinned) only when the dependencies do not install it.",
    pythonServer("uvicorn"),
    "# Trust forwarded headers only from loopback and private/Docker proxy networks (never '*').",
    `ENV FORWARDED_ALLOW_IPS="${UVICORN_FORWARDED_ALLOW_IPS}"`,
    ...runAs(GENERATED_USERS.python.name, kept, planFile),
    `EXPOSE ${port}`,
    `CMD ["sh", "-c", "uvicorn ${uvicornTarget(facts)} --host 0.0.0.0 --port \${PORT}"]`,
    "",
  ].join("\n");
}

/** Placeholder settings so `collectstatic` can import production settings during the build. */
export const DJANGO_BUILD_KEY =
  "SECRET_KEY=build-only-placeholder-not-secret DJANGO_SECRET_KEY=build-only-placeholder-not-secret";

/**
 * Runs `collectstatic` only when the settings define `STATIC_ROOT` (a fresh `startproject` app does
 * not, and `collectstatic` would then fail the build). A settings import error still fails it.
 */
export const DJANGO_COLLECTSTATIC =
  `static_root="$(python manage.py shell --verbosity 0 -c 'from django.conf import settings; print(settings.STATIC_ROOT or "")')" && ` +
  'if [ -n "$static_root" ]; then python manage.py collectstatic --noinput; ' +
  'else echo "collectstatic skipped: STATIC_ROOT is not set"; fi';

export function djangoDockerfile(
  facts: ProjectFacts,
  planFile: string,
  port: number,
  base: BaseImage,
  cron?: PinArch,
  kept: KeptFolders = {},
): string {
  const module = pythonStart(facts)?.match(/([\w.]+)\.wsgi/)?.[1] ?? facts.name.replace(/-/g, "_");
  return [
    ...pythonBase("python-django", port, facts, base, cron, planFile),
    "# gunicorn serves the app; it is added (pinned) only when the dependencies do not install it.",
    pythonServer("gunicorn"),
    `ENV DJANGO_WSGI_MODULE=${module}.wsgi`,
    "# Collects static files at build time when the settings set STATIC_ROOT (skipped otherwise).",
    "# The key below is a throwaway value for this step only; the real SECRET_KEY is set when the",
    "# container runs.",
    `RUN export ${DJANGO_BUILD_KEY} && ${DJANGO_COLLECTSTATIC}`,
    ...runAs(GENERATED_USERS.python.name, kept, planFile),
    `EXPOSE ${port}`,
    facts.build.releaseCommand === undefined
      ? "# Run migrations as part of your release process (for example `python manage.py migrate`)."
      : `# The OpsCrew deploy runs the migrations (app.releaseCommand in ${planFile}) first.`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variables expanded inside the container.
    'CMD ["sh", "-c", "gunicorn ${DJANGO_WSGI_MODULE} --bind 0.0.0.0:${PORT}"]',
    "",
  ].join("\n");
}

/**
 * Drops `--forwarded-allow-ips` and `--no-proxy-headers` from a uvicorn start command rendered in
 * `pythonGenericDockerfile` so a Procfile wildcard cannot override OpsCrew's `ENV FORWARDED_ALLOW_IPS`.
 */
function stripUvicornProxyFlags(command: string): string {
  return command
    .replace(/\s+--forwarded-allow-ips(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g, "")
    .replace(/\s+--no-proxy-headers\b/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function pythonGenericDockerfile(
  facts: ProjectFacts,
  planFile: string,
  port: number,
  base: BaseImage,
  cron?: PinArch,
  kept: KeptFolders = {},
): string {
  const rawStart = pythonStart(facts) ?? "python main.py";
  const usesUvicorn = /\buvicorn\b|UvicornWorker\b/i.test(rawStart);
  const start = usesUvicorn ? stripUvicornProxyFlags(rawStart) : rawStart;
  return [
    ...pythonBase("python-generic", port, facts, base, cron, planFile),
    ...(usesUvicorn
      ? [
          "# Trust forwarded headers only from loopback and private/Docker proxy networks (never '*').",
          `ENV FORWARDED_ALLOW_IPS="${UVICORN_FORWARDED_ALLOW_IPS}"`,
        ]
      : []),
    ...runAs(GENERATED_USERS.python.name, kept, planFile),
    `EXPOSE ${port}`,
    `CMD ["sh", "-c", ${JSON.stringify(start)}]`,
    "",
  ].join("\n");
}
