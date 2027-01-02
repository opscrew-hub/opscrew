// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import { posix } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import {
  cleanRepoPath,
  type DeployPlan,
  hasLocalStorage,
  onGitHub,
  type RuntimeLanguage,
  type SelfHostedServiceKind,
  type ServiceKind,
} from "@opscrew/plan-schema";
import { appRoot } from "../app-root";
import { SECRET_FILE_PATTERNS } from "../docker";
import { isBuildValue, supercronic, supercronicAdd } from "../docker/stacks";
import { ACTIONS, IMAGES, TOOLS, toolDownloadUrl } from "../pins";
import { railpackLaravel } from "../railpack-laravel";
import {
  ENCRYPTED_FILE_ID,
  encryptedBuildLines,
  encryptedBuildReads,
  fileBuildSecrets,
  rebuildWhenFileChanged,
} from "./encrypted-env";
import { onForge } from "./forgejo-gitea";
import { SCAN_FROM_DOCKER, scanWarning } from "./image-scan";
import {
  buildArch,
  buildRunner,
  buildsOnRunner,
  cpuCheck,
  DEPLOY_SECRETS,
  DIGEST_REF_PATTERN,
  DOCKER_CONTEXT_HOST,
  deploySecretSource,
  environmentName,
  environmentTag,
  filesFolder,
  GHCR_LOGIN,
  hasCronJobs,
  imageFolder,
  imageSubpath,
  job,
  opscrew,
  planFilePath,
  run,
  secret,
  sqliteFolder,
  storageVolumeFolders,
  supercronicArch,
} from "./shared";

/**
 * The Buildpacks setting that selects the runtime version, per language the Paketo builder
 * builds: Buildpacks ignores some version files (`.python-version`), so OpsCrew always passes the
 * version recorded in `app.build.runtime`.
 */
const BUILDPACKS_VERSION_SETTING: Partial<Record<RuntimeLanguage, string>> = {
  node: "BP_NODE_VERSION",
  python: "BP_CPYTHON_VERSION",
  go: "BP_GO_VERSION",
  java: "BP_JVM_VERSION",
  dotnet: "BP_DOTNET_FRAMEWORK_VERSION",
  ruby: "BP_MRI_VERSION",
};

/**
 * Railpack's setting for the runtime version, per language (Railpack v0.42.0's providers read
 * `RAILPACK_<NAME>_VERSION`), so it builds with the version recorded in `app.build.runtime`. For
 * Node, Go, .NET and Rust, Railpack lets a version file mise reads (`.nvmrc`, go.mod's `go` line,
 * …) override it. PHP has none: Railpack reads `require.php` in composer.json, where design found
 * the version too.
 */
const RAILPACK_VERSION_SETTING: Partial<Record<RuntimeLanguage, string>> = {
  node: "RAILPACK_NODE_VERSION",
  python: "RAILPACK_PYTHON_VERSION",
  go: "RAILPACK_GO_VERSION",
  java: "RAILPACK_JDK_VERSION",
  dotnet: "RAILPACK_DOTNET_VERSION",
  ruby: "RAILPACK_RUBY_VERSION",
  rust: "RAILPACK_RUST_VERSION",
};

/** `NAME=<version>` of the plan's runtime for a builder's version settings, if it has one. */
function versionSetting(
  plan: DeployPlan,
  settings: Partial<Record<RuntimeLanguage, string>>,
): string | undefined {
  const runtime = plan.app.build?.runtime;
  const name = runtime && settings[runtime.language];
  return name === undefined || runtime?.version === undefined
    ? undefined
    : `${name}=${runtime.version}`;
}

/**
 * Railpack's setting for the folder a plain PHP app serves (`app.build.webRoot`), in the image:
 * without it Railpack 0.42 serves the whole app folder, its private files too (research R10).
 * Undefined without a web root.
 * @throws OpsCrewError `INVALID_INPUT` for a folder name the workflow's script cannot hold.
 */
function webRootSetting(plan: DeployPlan): string | undefined {
  const webRoot = plan.app.build?.webRoot;
  const root = appRoot(plan);
  if (webRoot === undefined || root === undefined) return undefined;
  const folder = imageFolder(plan, posix.join(root, webRoot).replace(/\/$/, ""), {
    title: "The web root",
    field: "app.build.webRoot",
    hint: "Rename the folder the app serves (for example to public/), then run `opscrew analyze` and `opscrew design` again.",
  });
  return `RAILPACK_PHP_ROOT_DIR=${folder}`;
}

/** The PHP extension a service's kind needs, as `install-php-extensions` names it. */
const PHP_DRIVERS: Partial<Record<SelfHostedServiceKind | ServiceKind, string>> = {
  postgres: "pdo_pgsql",
  mysql: "pdo_mysql",
  mariadb: "pdo_mysql",
  valkey: "redis",
  redis: "redis",
  dragonfly: "redis",
  mongodb: "mongodb",
};

/**
 * PHP extensions every PHP image gets: many apps use them when present without requiring them in
 * `composer.json` (international domain names, ZIP files), and Railpack installs only what
 * `composer.json` requires and this setting names.
 */
const PHP_ALWAYS = ["intl", "zip"];

/**
 * The PHP extensions the plan gives Railpack, each once and sorted: {@link PHP_ALWAYS}, the
 * drivers its services need ({@link PHP_DRIVERS}), for the services OpsCrew runs, on or off (the
 * app's code needs the driver wherever the service runs), and those the app keeps where they are
 * hosted, and the extensions its Composer packages require (`app.build.phpExtensions`). Railpack
 * 0.42 installs the extensions `composer.json` asks for, not those of the packages it locks
 * (Horizon's `pcntl`), `pdo_pgsql` only with `DB_CONNECTION=pgsql` in its own environment and
 * `redis` never (a spike, 2026-11-08), so an app on them would be built without them, and Composer
 * then refuses to install. Undefined for another language.
 */
function planPhpExtensions(plan: DeployPlan): string | undefined {
  const build = plan.app.build;
  if (build?.runtime.language !== "php") return undefined;
  const kinds = [...plan.services.map((service) => service.kind), ...plan.externalServices];
  const drivers = kinds.flatMap((kind) => PHP_DRIVERS[kind] ?? []);
  const extensions = new Set([...PHP_ALWAYS, ...drivers, ...(build.phpExtensions ?? [])]);
  return [...extensions].sort().join(",");
}

/**
 * Node, given the build context and a comma-separated list: prints the list widened with the
 * extensions the Composer packages there require now, each once and sorted: `ext-*` of
 * composer.json's `require` and `require-dev` and of every package in composer.lock's `packages`
 * and `packages-dev` (Railpack installs the development packages too), in the names
 * `install-php-extensions` knows, without those every PHP 8 build has and any a shell line can't
 * carry. A file it can't read adds nothing. Its `always` list is a copy of detect's
 * `PHP_8_EXTENSIONS`, and its `zend-opcache` name of `INSTALLER_NAMES` in agents'
 * `design/builder.ts`: change them together.
 */
const PHP_EXTENSIONS_SCRIPT = [
  'const fs = require("fs");',
  'const path = require("path");',
  "const [dir, list] = process.argv.slice(2);",
  "const read = (file) => {",
  "  try {",
  '    return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) || {};',
  "  } catch {",
  "    return {};",
  "  }",
  "};",
  'const always = ["core", "ctype", "date", "filter", "hash", "json", "pcre", "random", "reflection", "spl", "standard"];',
  'const names = new Set(list.split(","));',
  "const add = (requirements) => {",
  '  for (const key of Object.keys(requirements && typeof requirements === "object" ? requirements : {})) {',
  "    const match = /^ext-(.+)$/i.exec(key);",
  "    if (match === null) continue;",
  "    const name = match[1].toLowerCase();",
  '    const installed = name === "zend-opcache" ? "opcache" : name;',
  "    if (/^[a-z][a-z0-9_]*$/.test(installed) && !always.includes(installed)) names.add(installed);",
  "  }",
  "};",
  'const composer = read("composer.json");',
  'const lock = read("composer.lock");',
  "add(composer.require);",
  'add(composer["require-dev"]);',
  'for (const key of ["packages", "packages-dev"]) {',
  "  for (const locked of Array.isArray(lock[key]) ? lock[key] : []) add(locked && locked.require);",
  "}",
  'console.log([...names].sort().join(","));',
];

/**
 * The prepare step's lines that set `php_extensions` for a PHP app (none for another language):
 * the plan's list ({@link planPhpExtensions}) widened, with the runner's Node, by the extensions
 * the Composer packages in the build context require now ({@link PHP_EXTENSIONS_SCRIPT}), so a
 * package added after design builds without design running again. Without Node, or when it fails,
 * the plan's list stays. The list also goes to the step's output, for the build's secret.
 */
function phpExtensionsRead(plan: DeployPlan, context: string): string[] {
  const list = planPhpExtensions(plan);
  if (list === undefined) return [];
  return [
    "# Railpack installs only the extensions composer.json names, not its packages' (Horizon's",
    "# pcntl), and Composer refuses to install without them: add those the lock requires now.",
    `php_extensions=${list}`,
    `cat > "$RUNNER_TEMP/php-extensions.js" <<'JS'`,
    ...PHP_EXTENSIONS_SCRIPT,
    "JS",
    "if command -v node > /dev/null &&",
    `  read_extensions="$(node "$RUNNER_TEMP/php-extensions.js" ${context} "$php_extensions")" &&`,
    '  [[ "$read_extensions" =~ ^[a-z0-9_,]+$ ]]; then',
    '  php_extensions="$read_extensions"',
    "else",
    "  echo \"::warning::OpsCrew could not read the extensions composer.lock requires, so this build installs the plan's: $php_extensions. If composer install stops for a missing extension, put Node on the runner's PATH or run opscrew design again.\"",
    "fi",
    'echo "php_extensions=$php_extensions" >> "$GITHUB_OUTPUT"',
  ];
}

/**
 * The folders under `/app` a framework writes to, which the Railpack seal gives to the app's user
 * (Rails for Ruby, Laravel for PHP): Railpack images run as root, and uid 10001 cannot create
 * them in the root-owned `/app`. The web root (`public`) stays root's. A plain PHP app (one with
 * `app.build.webRoot`) gets none of them, only the folders a volume keeps.
 */
const RAILPACK_WRITABLE: Partial<Record<RuntimeLanguage, readonly string[]>> = {
  ruby: ["tmp", "log", "storage", "db"],
  php: ["storage", "bootstrap/cache", "database"],
};

/**
 * PHP's seal line: FrankenPHP's binary carries the file capability `cap_net_bind_service`, which
 * Compose's `cap_drop: ALL` with no-new-privileges cannot grant, so starting it fails ("Operation
 * not permitted"). The app listens on its own port (8080 by default), not a low one, so the seal
 * copies the binary over itself, which drops the capability. The `frankenphp-octane` image
 * (`php/frankenphp-octane.ts`) seals its binary with it too; the package's root doesn't export it.
 */
export const FRANKENPHP_SEAL =
  'RUN bin="$(command -v frankenphp)" && cp "$bin" "$bin.new" && mv "$bin.new" "$bin"';

/**
 * Railpack's Laravel start runs `php artisan storage:link`, which uid 10001 cannot do in the
 * root-owned web root, so the seal makes the link (`public/storage` → `storage/app/public`) and
 * the start finds it already there.
 */
const LARAVEL_STORAGE_LINK =
  "RUN if [ -d /app/public ]; then ln -sfn ../storage/app/public /app/public/storage; fi";

/**
 * Railpack's Laravel build runs `php artisan optimize` without the app's settings, so the image
 * would carry a config cache with Laravel's defaults (SQLite, production), and routes and events
 * cached from them. Only the web's start script makes them again; the release command, the workers
 * and cron run without it and would read those defaults instead of `app.env`. The seal removes
 * them: those containers read the settings, and the web's start makes the caches in its own
 * container from them (uid 10001 owns `bootstrap/cache`). Composer's `packages.php` and
 * `services.php` depend on no setting and stay.
 */
const LARAVEL_CACHES =
  "RUN rm -f /app/bootstrap/cache/config.php /app/bootstrap/cache/routes-*.php /app/bootstrap/cache/events.php";

/**
 * Filament's JavaScript, CSS and fonts, which `php artisan filament:upgrade` publishes into
 * `public/` from Composer's `post-autoload-dump` script and an app's `.gitignore` keeps out of the
 * repository: Railpack's `composer install --no-scripts` never runs it. The seal publishes them
 * when the image's `composer.lock` has `filament/filament`, as root, so they are the web root's
 * like the rest of it, and before {@link LARAVEL_CACHES}, so nothing it caches stays. Laravel logs
 * to stderr there, so no log file of root's is left in `storage/`. A failure fails the build with
 * the command's words. (Double quotes only: the seal's lines are written in single quotes.)
 */
const FILAMENT_ASSETS =
  'RUN if grep -qF "\\"filament/filament\\"" /app/composer.lock 2>/dev/null; then cd /app && LOG_CHANNEL=stderr php artisan filament:assets; fi';

/**
 * More seal lines per language: for PHP {@link FRANKENPHP_SEAL}, then for an app without a web
 * root (Laravel, {@link railpackLaravel}) {@link LARAVEL_STORAGE_LINK}, {@link FILAMENT_ASSETS} and
 * {@link LARAVEL_CACHES}; with one (a plain PHP app), first the app's folder
 * ({@link appRoot}) mode 1777, as `/tmp`: the app's user may create files there (a web installer
 * writes its settings file through a temporary file and a rename), but the sticky bit keeps it
 * from changing, replacing or removing the image's files, root's. Such a file lasts until the next
 * deploy.
 */
function railpackSeal(plan: DeployPlan): string[] {
  if (plan.app.build?.runtime.language !== "php") return [];
  return railpackLaravel(plan)
    ? [FRANKENPHP_SEAL, LARAVEL_STORAGE_LINK, FILAMENT_ASSETS, LARAVEL_CACHES]
    : [`RUN chmod 1777 ${appRoot(plan)}`, FRANKENPHP_SEAL];
}

/** The user every Railpack image runs as after the seal. */
export const RAILPACK_USER = "10001:10001";

/** `owner/name@<sha> # vX` for `uses:`. */
const uses = (key: keyof typeof ACTIONS) => `  uses: ${ACTIONS[key]}`;

/**
 * The tag the build gives the image of `commit` (a shell or GitHub Actions expression of one): the
 * environment's commit tag ({@link environmentTag}), or in a preview environment's workflow the
 * pull request's `pr-<number>-<commit>` (the number is GitHub's, so safe in a script).
 */
function commitTag(plan: DeployPlan, commit: string): string {
  return plan.environment?.previews === undefined
    ? environmentTag(commit, environmentName(plan))
    : `pr-\${{ github.event.pull_request.number }}-${commit}`;
}

/**
 * `name` (`ghcr.io/<owner>/<repo>`, a further app's `…/<key>`: {@link imageSubpath}) and `image`
 * (`<name>:<commit tag>`, {@link commitTag}), lower case as GHCR needs. On the environment's
 * own runner without bash 4's `${…,,}` (macOS's bash 3.2), with `tr`.
 */
function imageName(plan: DeployPlan): string[] {
  const name = `ghcr.io/\${repo}${imageSubpath(plan)}`;
  return [
    "- id: image",
    "  name: Choose the image name",
    ...run([
      "set -euo pipefail",
      buildsOnRunner(plan)
        ? `repo="$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"`
        : 'repo="${GITHUB_REPOSITORY,,}"',
      `echo "name=${name}" >> "$GITHUB_OUTPUT"`,
      `echo "image=${name}:${commitTag(plan, "${GITHUB_SHA}")}" >> "$GITHUB_OUTPUT"`,
    ]),
  ];
}

/**
 * `<name>:build-<commit tag>`, the intermediate image a seal build starts from, tagged per
 * environment as the final image is, so that another environment's image retention never takes
 * it for its own.
 */
function intermediateImage(plan: DeployPlan): string {
  return `\${{ steps.image.outputs.name }}:build-${commitTag(plan, "${{ github.sha }}")}`;
}

const SETUP_BUILDX = [
  "# Keeps the GitHub event (commit messages, emails) out of the provenance; it still names the",
  "# workflow run, and the repository and commit of the checkout.",
  "- name: Set up Docker Buildx",
  uses("setupBuildx"),
  "  with:",
  "    driver-opts: provenance-add-gha=false",
];

/**
 * The final `build-push-action` step (`push`): pushed as `<name>:<commit tag>` with a mode=max
 * provenance and an SBOM; its `digest` output is the image index digest the deploy uses.
 */
function finalBuild(name: string, inputs: readonly string[], cache: string): string[] {
  return [
    "- id: push",
    `  name: ${name}`,
    uses("buildPush"),
    "  with:",
    ...inputs.map((line) => `    ${line}`),
    "    push: true",
    "    tags: ${{ steps.image.outputs.image }}",
    "    provenance: mode=max",
    "    sbom: true",
    `    cache-from: type=gha${cache === "" ? "" : `,${cache}`}`,
    `    cache-to: type=gha,mode=${cache === "" ? "max" : `min,${cache}`}`,
  ];
}

/**
 * `dockerfile`, whose last stage is the app's image, with supercronic in it when the plan has cron
 * jobs: for the images whose own renderer doesn't add it. Only root can write the file, whoever the
 * image runs as.
 */
export function withSupercronic(plan: DeployPlan, dockerfile: string): string {
  const lines = supercronic(supercronicArch(plan), planFilePath(plan));
  return lines.length === 0 ? dockerfile : `${dockerfile.trimEnd()}\n\n${lines.join("\n")}\n`;
}

/** The Dockerfile line that adds supercronic to the plan's image; none without cron jobs. */
export const supercronicLine = (plan: DeployPlan): string | undefined => supercronicSeal(plan)[0];

/** The seal's supercronic line when the plan has cron jobs (see {@link supercronicArch}). */
function supercronicSeal(plan: DeployPlan): string[] {
  const arch = supercronicArch(plan);
  return arch === undefined ? [] : [supercronicAdd(arch)];
}

/** The user of the pinned Paketo run image (`IMAGES.paketoRun`), which a Buildpacks image runs as. */
export const BUILDPACKS_RUN_USER = "1002:1001";

/**
 * The folders of the app's image that a volume keeps: SQLite's ({@link sqliteFolder}), then the
 * kept folder ({@link filesFolder}).
 */
function keptFolders(plan: DeployPlan): string[] {
  return [
    sqliteFolder(plan),
    filesFolder(plan),
    ...storageVolumeFolders(plan).map((volume) => volume.folder),
  ].filter((folder) => folder !== undefined);
}

/**
 * The seal's lines that make the folders a volume keeps ({@link keptFolders}) the app's user's,
 * so Docker gives a new volume on each that owner; none without them. Buildpacks: the app's files
 * belong to the build user, so root makes the folders for the run image's user, which the image
 * runs as again. The user's own Dockerfile: `WORKDIR` makes each folder as the image's user, with
 * or without a shell in the image, and then returns to the app's folder; a folder the Dockerfile
 * already copies keeps its owner. (Railpack's seal adds them to its writable folders.)
 */
function keptFoldersSeal(plan: DeployPlan): string[] {
  const folders = keptFolders(plan);
  if (folders.length === 0) return [];
  switch (plan.app.build?.builder) {
    case "buildpacks":
      return [
        "USER root",
        `RUN mkdir -p ${folders.join(" ")} && chown -R ${BUILDPACKS_RUN_USER} ${folders.join(" ")}`,
        `USER ${BUILDPACKS_RUN_USER}`,
      ];
    case "own-dockerfile": {
      const root = appRoot(plan);
      if (root === undefined) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `OpsCrew does not know the folder the app runs in: the last stage of your Dockerfile (${plan.app.dockerfile}) has no WORKDIR with an absolute path.`,
          {
            hint: `Add a WORKDIR with an absolute path to the last stage of ${plan.app.dockerfile} (for example WORKDIR /app), then run \`opscrew analyze\` and \`opscrew design\` again.`,
          },
        );
      }
      return [...folders.map((folder) => `WORKDIR ${folder}`), `WORKDIR ${root}`];
    }
    default:
      return [];
  }
}

/**
 * True when the build pushes a `build-<commit>` intermediate that a seal build turns into the
 * final image: Buildpacks, Railpack, and the user's own Dockerfile when the plan has cron jobs,
 * SQLite or a kept folder.
 */
function sealsImage(plan: DeployPlan): boolean {
  const builder = plan.app.build?.builder;
  return (
    builder === "buildpacks" ||
    builder === "railpack" ||
    (builder === "own-dockerfile" && (hasCronJobs(plan) || hasLocalStorage(plan)))
  );
}

/**
 * What the seal adds to the image of a plan that builds from a Dockerfile, for a build that is one
 * with it (`opscrew release`, feature 123): none when the Dockerfile has it already.
 */
export function dockerfileSeal(plan: DeployPlan): string[] {
  return sealsImage(plan) ? [...supercronicSeal(plan), ...keptFoldersSeal(plan)] : [];
}

/**
 * `generated-dockerfile` and `own-dockerfile` (and a plan without a builder yet). OpsCrew's own
 * Dockerfile already holds supercronic when the plan has cron jobs, and the SQLite folder; the
 * user's own one builds `build-<commit>` instead, and the seal adds them and the kept folder. With
 * `app.build.githubToken` the build from the user's Dockerfile also gets the job's GitHub token as
 * the secret `GITHUB_TOKEN` (`secrets` takes one `id=value` per line); the seal build never does.
 */
function dockerfileSteps(plan: DeployPlan): string[] {
  const seals = sealsImage(plan);
  if (fileBuildSecrets(plan).length > 0) {
    return [
      ...buildWithFileSecrets(plan, {
        id: seals ? "own" : "push",
        name: seals ? "Build the image from your Dockerfile" : "Build and push the image",
        tag: seals ? intermediateImage(plan) : "${{ steps.image.outputs.image }}",
        final: !seals,
        file: JSON.stringify(plan.app.dockerfile || "Dockerfile"),
        env:
          plan.app.build?.githubToken === true ? ["OPSCREW_GITHUB_TOKEN: ${{ github.token }}"] : [],
        values: eachLine("${BUILD_ENV:-}", ['set -- "$@" --build-arg "$line"']),
        add:
          plan.app.build?.githubToken === true
            ? ['set -- "$@" --secret id=GITHUB_TOKEN,env=OPSCREW_GITHUB_TOKEN']
            : [],
        changed: rebuildWhenFileChanged(plan),
      }),
      ...(seals
        ? sealSteps(plan, "own", [...supercronicSeal(plan), ...keptFoldersSeal(plan)])
        : []),
    ];
  }
  const source = [
    `context: ${JSON.stringify(plan.app.buildContext || ".")}`,
    `file: ${JSON.stringify(plan.app.dockerfile || "Dockerfile")}`,
  ];
  const secrets = buildSecretsOf(plan);
  const values = [
    `build-args: ${secret(plan, DEPLOY_SECRETS.buildEnv)}`,
    ...(plan.app.build?.githubToken === true
      ? [
          "secrets: |",
          ...secrets.map((value) => `  ${value}`),
          "  GITHUB_TOKEN=${{ github.token }}",
        ]
      : secrets.map((value) => `secrets: ${value}`)),
  ];
  if (!seals) {
    const note = "# The provenance records build arguments: only non-secret values go there.";
    return finalBuild("Build and push the image", [...source, note, ...values], "");
  }
  return [
    "- id: own",
    "  name: Build the image from your Dockerfile",
    uses("buildPush"),
    "  with:",
    ...[...source, ...values].map((line) => `    ${line}`),
    "    push: true",
    `    tags: ${intermediateImage(plan)}`,
    "    provenance: false",
    "    cache-from: type=gha",
    "    cache-to: type=gha,mode=max",
    ...sealSteps(plan, "own", [...supercronicSeal(plan), ...keptFoldersSeal(plan)]),
  ];
}

/** The lines of `text` (a shell word) with a `NAME=value`, each as `$line` to `commands`. */
function eachLine(text: string, commands: readonly string[]): string[] {
  return [
    "while IFS= read -r line; do",
    '  [[ "$line" == \\#* || "$line" != *=* ]] && continue',
    ...commands.map((command) => `  ${command}`),
    `done <<< "${text}"`,
  ];
}

/** {@link eachLine}'s commands for a secret: its value goes to the build's command as a variable. */
const SECRET_LINE = [
  'name="${line%%=*}"',
  'export "OPSCREW_BUILD_SECRET_$name=${line#*=}"',
  'set -- "$@" --secret "id=$name,env=OPSCREW_BUILD_SECRET_$name"',
];

/**
 * The build step of a plan whose build secrets may come from the repository's encrypted file
 * ({@link fileBuildSecrets}, FR-12710), instead of one of `build-push-action`, whose inputs the job
 * would keep: one script opens the file and builds, and each value is only in this step's memory.
 * It pushes `tag` and has the image's `digest` as its output; the `final` image gets the same
 * provenance and SBOM as {@link finalBuild}'s.
 *
 * GitHub's cache isn't within a script's reach, and the image's registry may be open to more people
 * than the repository. So the build's cache, with the layers of every stage, stays on the runner
 * machine, in the runner's own folder, and each build replaces it.
 */
function buildWithFileSecrets(
  plan: DeployPlan,
  o: {
    id: string;
    name: string;
    tag: string;
    final: boolean;
    /** The Dockerfile, as a shell word. */
    file: string;
    /** More `env:` entries of the step. */
    env: readonly string[];
    /** The lines that add the values that are no secret, and after them the other arguments. */
    values: readonly string[];
    add: readonly string[];
    /** The lines that make the build run again when the encrypted file changed. */
    changed: readonly string[];
    /** The builder has every build secret's name from the start. */
    allNames?: boolean;
  },
): string[] {
  const runUrl =
    "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/${GITHUB_RUN_ATTEMPT:-1}";
  return [
    `- id: ${o.id}`,
    `  name: ${o.name}`,
    "  env:",
    "    # The log masks no part of it.",
    "    TAG: ${{ steps.image.outputs.image }}",
    `    IMAGE: ${o.tag}`,
    `    BUILD_ENV: ${secret(plan, DEPLOY_SECRETS.buildEnv)}`,
    ...buildSecretsOf(plan).map((value) => `    BUILD_SECRETS: ${value}`),
    ...o.env.map((entry) => `    ${entry}`),
    ...run([
      "set -euo pipefail",
      "set --",
      ...o.values,
      'stored=" "',
      ...eachLine("${BUILD_SECRETS:-}", [...SECRET_LINE, 'stored="$stored$name "']),
      ...encryptedBuildLines(plan, {
        stored: '[[ "$stored" == *" $_opscrew_name "* ]]',
        ...(o.allNames === true ? { empty: true } : {}),
      }),
      ...o.add,
      ...o.changed,
      "# The layers of every stage stay on this machine, for the next build.",
      `cache="\${RUNNER_TOOL_CACHE:-$HOME/.cache}/opscrew-build/${plan.app.name}"`,
      'if [[ -f "$cache/index.json" ]]; then set -- "$@" --cache-from "type=local,src=$cache"; fi',
      'rm -rf "$cache.new"',
      'docker buildx build "$@" \\',
      `  --file ${o.file} --tag "$IMAGE" --push \\`,
      o.final
        ? `  --provenance "mode=max,builder-id=${runUrl}" --sbom=true \\`
        : "  --provenance=false \\",
      '  --cache-to "type=local,dest=$cache.new,mode=max,ignore-error=true" \\',
      `  --metadata-file "$RUNNER_TEMP/opscrew-build.json" ${JSON.stringify(plan.app.buildContext || ".")}`,
      'if [[ -f "$cache.new/index.json" ]]; then rm -rf "$cache"; mv "$cache.new" "$cache"; fi',
      `digest="$(sed -nE 's/.*"containerimage\\.digest": *"(sha256:[0-9a-f]{64})".*/\\1/p' "$RUNNER_TEMP/opscrew-build.json" | head -n 1)"`,
      'echo "digest=$digest" >> "$GITHUB_OUTPUT"',
    ]),
  ];
}

/**
 * The deploy secret with the build's secret values, as the pipeline reads it; none when the deploy
 * secrets are on the app's server, whose plan has no such value (`serverSecretsRefusals`).
 */
function buildSecretsOf(plan: DeployPlan): string[] {
  return deploySecretSource(plan, DEPLOY_SECRETS.buildSecrets) === "server"
    ? []
    : [secret(plan, DEPLOY_SECRETS.buildSecrets)];
}

/**
 * Writes the seal's Dockerfile, `FROM` the intermediate image by digest (`$BASE`), plus `extra`
 * lines, outside the checkout so that it stays clean for the provenance's commit.
 */
function sealSteps(plan: DeployPlan, digestOf: string, extra: readonly string[]): string[] {
  const lines = ['"FROM $BASE"', ...extra.map((line) => `'${line}'`)].join(" ");
  return [
    "- name: Write the seal Dockerfile",
    "  env:",
    `    BASE: ${intermediateImage(plan)}@\${{ steps.${digestOf}.outputs.digest }}`,
    ...run([
      "set -euo pipefail",
      'mkdir -p "$RUNNER_TEMP/seal"',
      `printf '%s\\n' ${lines} > "$RUNNER_TEMP/seal/Dockerfile"`,
    ]),
    ...finalBuild(
      "Seal and push the image",
      [
        "# The checkout is the context, so the provenance names its repository and commit; the",
        "# seal copies nothing from it.",
        'context: "."',
        "file: ${{ runner.temp }}/seal/Dockerfile",
      ],
      "scope=seal",
    ),
  ];
}

/**
 * Adds the `NAME=value` lines of `input` to the bash array `array` as `--env` arguments: `pair`
 * (`"$line"` for the whole line, `"${line%%=*}="` for the name only).
 */
function envPairs(array: string, input: string, pair = '"$line"'): string[] {
  return [
    "while IFS= read -r line; do",
    '  [[ -z "$line" || "$line" == \\#* ]] && continue',
    `  ${array}+=(--env ${pair})`,
    `done <<< ${input}`,
  ];
}

/**
 * On the environment's own runner, which may be macOS (bash 3.2, no `sha256sum`): sets the bash
 * array `sha256` to `sha256sum`, or to macOS's `shasum -a 256`.
 */
const PORTABLE_SHA256 =
  "if command -v sha256sum > /dev/null; then sha256=(sha256sum); else sha256=(shasum -a 256); fi";

/**
 * `"${name[@]}"`, the bash array `name` as arguments; on the environment's own runner in the form
 * bash 3.2 (macOS) accepts under `set -u` when the array is empty.
 */
function arrayArgs(plan: DeployPlan, name: string): string {
  return buildsOnRunner(plan) ? `\${${name}[@]+"\${${name}[@]}"}` : `"\${${name}[@]}"`;
}

/**
 * The wrapper that stands in for `tool` on a self-hosted runner that is not Linux: it runs the
 * tool's Linux build ({@link IMAGES}' `linuxTools`) through Docker, with the Docker socket and the
 * runner's work folder (the checkout and `$RUNNER_TEMP`) mounted at the paths this shell has
 * (Git Bash's `/c/…` on Windows, which Docker gets as `C:/…`, with `MSYS_NO_PATHCONV=1` so Git
 * Bash leaves the paths alone). It turns Windows paths in the arguments into those. pack reads
 * the job's registry login from the job's own Docker settings ({@link OWN_DOCKER_CONFIG}), which
 * hold it in the file, not in a credential store the container cannot read.
 */
function linuxToolWrapper(tool: "pack" | "railpack"): string[] {
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'if [[ "$RUNNER_OS" == Windows ]]; then temp="$(cygpath -u "$RUNNER_TEMP")"; else temp="$RUNNER_TEMP"; fi',
    'work="$(dirname "$temp")"',
    'mount="$work"',
    'if [[ "$RUNNER_OS" == Windows ]]; then mount="$(cd "$work" && pwd -W)"; fi',
    "windows='^[A-Za-z]:[\\\\/]'",
    "args=()",
    'for arg in "$@"; do',
    '  if [[ "$RUNNER_OS" == Windows && "$arg" =~ $windows ]]; then arg="$(cygpath -u "$arg")"; fi',
    '  args+=("$arg")',
    "done",
    `MSYS_NO_PATHCONV=1 exec docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$mount:$work" -w "$(pwd)" -e DOCKER_CONFIG="$temp/docker" ${IMAGES.linuxTools.ref} "$temp/opscrew-linux/${tool}" \${args[@]+"\${args[@]}"}`,
  ];
}

/**
 * Installs the pinned release archive of `tool` (pack or Railpack) for the plan's
 * {@link buildArch} after checking it against the SHA-256 in pins.ts, never against a checksum from
 * the same release: into /usr/local/bin on GitHub's machines; on the environment's own runner,
 * whose user has no sudo, into the job's `$RUNNER_TEMP/bin`, which it adds to the job's `PATH`.
 * These are Linux builds: on a local runner that is not Linux (Windows or macOS)
 * `$RUNNER_TEMP/bin` gets {@link linuxToolWrapper} instead.
 */
function installTool(plan: DeployPlan, tool: "pack" | "railpack", name: string): string[] {
  const arch = buildArch(plan);
  const archive = `"$RUNNER_TEMP/${tool}.tar.gz"`;
  const binary = `"$(find "$RUNNER_TEMP/${tool}" -type f -name ${tool} | head -n 1)"`;
  const download = [
    `curl -fsSL --retry 3 -o ${archive} ${toolDownloadUrl(tool, arch)}`,
    `echo "${TOOLS[tool].sha256[arch]}  $RUNNER_TEMP/${tool}.tar.gz" | ${buildsOnRunner(plan) ? '"${sha256[@]}"' : "sha256sum"} -c -`,
    `mkdir -p "$RUNNER_TEMP/${tool}"`,
    // Git Bash's tar takes `C:\…` for a remote host's path: the own runner's uses relative paths.
    buildsOnRunner(plan)
      ? `(cd "$RUNNER_TEMP" && tar -xzf ${tool}.tar.gz -C ${tool})`
      : `tar -xzf ${archive} -C "$RUNNER_TEMP/${tool}"`,
  ];
  if (!buildsOnRunner(plan)) {
    return [
      `- name: Install ${name} ${TOOLS[tool].version}`,
      ...run([
        "set -euo pipefail",
        ...download,
        `sudo install -m 0755 ${binary} /usr/local/bin/${tool}`,
      ]),
    ];
  }
  const native = `install -m 0755 ${binary} "$RUNNER_TEMP/bin/${tool}"`;
  // A runner machine is Linux; the local runner's computer may not be.
  const local = plan.environment?.runner === "local";
  return [
    ...(local
      ? [
          `# ${name}'s Linux build. On a computer that is not Linux it runs in a pinned Linux container`,
          "# through Docker.",
        ]
      : []),
    `- name: Install ${name} ${TOOLS[tool].version}`,
    ...run([
      "set -euo pipefail",
      PORTABLE_SHA256,
      ...download,
      'mkdir -p "$RUNNER_TEMP/bin"',
      ...(local
        ? [
            'if [[ "$RUNNER_OS" == Linux ]]; then',
            `  ${native}`,
            "else",
            '  mkdir -p "$RUNNER_TEMP/opscrew-linux"',
            `  install -m 0755 ${binary} "$RUNNER_TEMP/opscrew-linux/${tool}"`,
            `  cat > "$RUNNER_TEMP/bin/${tool}" <<'WRAPPER'`,
            ...linuxToolWrapper(tool),
            "WRAPPER",
            `  chmod 0755 "$RUNNER_TEMP/bin/${tool}"`,
            "fi",
          ]
        : [native]),
      'echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"',
    ]),
  ];
}

/**
 * Removes the secret files `.dockerignore` lists ({@link SECRET_FILE_PATTERNS}) from the checkout
 * of the build `context`, outside `node_modules` and `.git`, printing each path (never its
 * content): pack does not read `.dockerignore`, so they would end up in the image.
 */
function removeSecretFiles(context: string): string[] {
  const name = (pattern: string) => pattern.replace(/^!/, "").replace(/^\*\*\//, "");
  const unique = (patterns: string[]) => [...new Set(patterns.map(name))];
  const secret = unique(SECRET_FILE_PATTERNS.filter((pattern) => !pattern.startsWith("!")));
  const kept = unique(SECRET_FILE_PATTERNS.filter((pattern) => pattern.startsWith("!")));
  const names = secret.map((pattern) => `-name '${pattern}'`).join(" -o ");
  const keep = kept.map((pattern) => `! -name '${pattern}'`).join(" ");
  return [
    "- name: Keep secret files out of the Buildpacks build",
    ...run([
      "set -euo pipefail",
      "while IFS= read -r -d '' file; do",
      '  rm -f -- "$file"',
      '  echo "removed ${file#./} from the build: Buildpacks does not read .dockerignore"',
      `done < <(find ${context} \\( -name node_modules -o -name .git \\) -prune -o -type f \\( ${names} \\) ${keep} -print0)`,
    ]),
  ];
}

/**
 * Buildpacks: the secret files leave the checkout, then pack builds `build-<commit>` with the
 * version setting and the non-secret build values (`--env`), pushes it with its cache image (the
 * environment's own, `buildcache` or `buildcache-<env>`: {@link environmentTag}), and reports its
 * digest in `report.toml`; then the seal. pack has no secret mounts, so it never reads
 * the secret build values. pack uploads the whole context, where `.git` would keep every committed
 * file, the removed secret files too, so `.git` waits in `$RUNNER_TEMP` while pack runs; the trap
 * puts it back even when pack fails, before the seal, whose provenance reads it.
 */
function buildpacksSteps(plan: DeployPlan): string[] {
  const setting = versionSetting(plan, BUILDPACKS_VERSION_SETTING);
  const context = plan.app.buildContext || ".";
  return [
    ...installTool(plan, "pack", "pack"),
    ...removeSecretFiles(JSON.stringify(context)),
    "- id: pack",
    "  name: Build the image with Buildpacks",
    "  env:",
    "    NAME: ${{ steps.image.outputs.name }}",
    `    BUILD_ENV: ${secret(plan, DEPLOY_SECRETS.buildEnv)}`,
    ...run([
      "set -euo pipefail",
      "# pack uploads the whole folder. .git holds every committed file, the removed secret files",
      "# too, so it waits outside while pack runs, and is back for the seal's provenance.",
      `git_dir=${JSON.stringify(`${context}/.git`)}`,
      'if [[ -e "$git_dir" ]]; then',
      '  mv "$git_dir" "$RUNNER_TEMP/opscrew-git"',
      '  trap \'mv "$RUNNER_TEMP/opscrew-git" "$git_dir"\' EXIT',
      "fi",
      setting === undefined ? "settings=()" : `settings=(--env ${setting})`,
      ...envPairs("settings", '"${BUILD_ENV:-}"'),
      // pack writes a file instead when the folder is missing.
      'report="$RUNNER_TEMP/pack-report"',
      'mkdir -p "$report"',
      `pack build "$NAME:build-${commitTag(plan, "$GITHUB_SHA")}" --path ${JSON.stringify(context)} \\`,
      `  --builder ${IMAGES.paketoBuilder.ref} \\`,
      `  --run-image ${IMAGES.paketoRun.ref} \\`,
      `  ${arrayArgs(plan, "settings")} --publish --cache-image "$NAME:${environmentTag("buildcache", environmentName(plan))}" --report-output-dir "$report"`,
      'digest="$(sed -nE \'s/^[[:space:]]*digest = "(sha256:[0-9a-f]{64})".*/\\1/p\' "$report/report.toml" | head -n 1)"',
      'if [[ -z "$digest" ]]; then',
      '  echo "::error::pack did not report the digest of the image it pushed; re-run the workflow."',
      "  exit 1",
      "fi",
      'echo "digest=$digest" >> "$GITHUB_OUTPUT"',
    ]),
    ...sealSteps(plan, "pack", [...supercronicSeal(plan), ...keptFoldersSeal(plan)]),
  ];
}

/**
 * What stands for a secret's value when Railpack plans the build: it leaves a name with an empty
 * value out of its plan, and then the build never gets that secret. The plan has to have the name
 * alone, so {@link nameOnlyCheck} stops a build whose plan has this text.
 */
export const RAILPACK_NAME_ONLY = "opscrew-name-only";

/**
 * After Railpack planned the build: stops when it used {@link RAILPACK_NAME_ONLY} as a value, which
 * it does for a secret named as one of its own settings (`RAILPACK_BUILD_CMD`), and says which
 * secret build values the Git host doesn't have: the plan never names those, so the image is built
 * without them.
 */
function nameOnlyCheck(plan: DeployPlan, secrets: DeployPlan["app"]["env"]): string[] {
  if (secrets.length === 0) return [];
  const fromFile = new Set(fileBuildSecrets(plan).map(({ name }) => name));
  const stored = buildSecretsOf(plan).length === 0 ? [] : secrets;
  const needed = stored.filter(({ name, optional }) => optional !== true && !fromFile.has(name));
  return [
    `if grep -q ${RAILPACK_NAME_ONLY} "$RUNNER_TEMP/railpack-plan.json"; then`,
    `  echo "::error::Railpack reads a secret build value of ${planFilePath(plan)} as one of its own settings, which can't be secret, so nothing was built. Look for a variable whose name starts with RAILPACK_ there and set secret: false on it, or give it another name. Then run \\\`${opscrew(plan, "provision")}\\\` again."`,
    "  exit 1",
    "fi",
    ...(needed.length === 0
      ? []
      : [
          `for name in ${needed.map(({ name }) => name).join(" ")}; do`,
          '  if ! grep -q "^$name=." <<< "${BUILD_SECRETS:-}"; then',
          `    echo "::warning::$name is a secret build value in ${planFilePath(plan)}, but it isn't stored with the Git host, so the image is built without it. Store it with \\\`${opscrew(plan, "values set")} $name\\\`, then run this again."`,
          "  fi",
          "done",
        ]),
  ];
}

/**
 * Railpack: installs the pinned CLI (checksum from pins.ts), plans the build with the runtime
 * version, a plain PHP app's web root ({@link webRootSetting}), a PHP app's extensions
 * ({@link phpExtensionsRead}), the non-secret build values and the names of the secret ones,
 * and builds `build-<commit>` with its frontend, all values as BuildKit secrets; then the seal,
 * which gives uid 10001 the framework's writable folders and the folders a volume keeps
 * ({@link keptFolders}), adds the language's lines ({@link railpackSeal}), and makes the image run
 * as it.
 */
function railpackSteps(plan: DeployPlan): string[] {
  const context = JSON.stringify(plan.app.buildContext || ".");
  const language = plan.app.build?.runtime.language ?? "other";
  // A plain PHP app (a web root) writes to its kept folder, not to Laravel's folders.
  const framework =
    plan.app.build?.webRoot === undefined ? (RAILPACK_WRITABLE[language] ?? []) : [];
  const writable = [...new Set([...framework.map((dir) => `/app/${dir}`), ...keptFolders(plan)])];
  const fixed = [versionSetting(plan, RAILPACK_VERSION_SETTING), webRootSetting(plan)].filter(
    (setting) => setting !== undefined,
  );
  const php = plan.app.build?.runtime.language === "php";
  // The PHP extensions are read in the prepare step ({@link phpExtensionsRead}).
  const prepared = [...fixed, ...(php ? ['"RAILPACK_PHP_EXTENSIONS=$php_extensions"'] : [])];
  const secrets = [
    ...fixed,
    ...(php ? ["RAILPACK_PHP_EXTENSIONS=${{ steps.prepare.outputs.php_extensions }}"] : []),
  ];
  const fromFile = fileBuildSecrets(plan);
  const secretValues = plan.app.env.filter((one) => one.secret && isBuildValue(one));
  const named = secretValues.length === 0 ? "" : RAILPACK_NAME_ONLY;
  return [
    ...installTool(plan, "railpack", "Railpack"),
    "- id: prepare",
    "  name: Plan the Railpack build",
    "  env:",
    `    BUILD_ENV: ${secret(plan, DEPLOY_SECRETS.buildEnv)}`,
    ...buildSecretsOf(plan).map((value) => `    BUILD_SECRETS: ${value}`),
    ...run([
      "set -euo pipefail",
      "# The plan lists the names; the build reads the values as BuildKit secrets. Railpack",
      "# never sees a secret value here, only its name.",
      ...phpExtensionsRead(plan, context),
      `values=(${prepared.map((setting) => `--env ${setting}`).join(" ")})`,
      ...envPairs("values", '"${BUILD_ENV:-}"'),
      ...buildSecretsOf(plan).flatMap(() =>
        envPairs("values", '"${BUILD_SECRETS:-}"', `"\${line%%=*}=${named}"`),
      ),
      ...(fromFile.length === 0
        ? []
        : [`values+=(${fromFile.map(({ name }) => `--env ${name}=${named}`).join(" ")})`]),
      "for attempt in 1 2 3; do",
      "  code=0",
      `  railpack prepare ${context} --plan-out "$RUNNER_TEMP/railpack-plan.json" --info-out "$RUNNER_TEMP/railpack-info.json" ${arrayArgs(plan, "values")} || code=$?`,
      "  # 75 is a temporary failure, such as a download; anything else is final.",
      '  if [[ "$code" -ne 75 ]]; then break; fi',
      "  sleep 10",
      "done",
      'if [[ "$code" -ne 0 ]]; then',
      '  echo "::error::Railpack could not plan the build (exit code $code); its output above says why."',
      "  exit 1",
      "fi",
      ...nameOnlyCheck(plan, secretValues),
      // A new non-secret value changes the cache key, so it is not served from the cache.
      ...(buildsOnRunner(plan)
        ? [
            PORTABLE_SHA256,
            'echo "hash=$(printf \'%s\' "${BUILD_ENV:-}" | "${sha256[@]}" | cut -d \' \' -f 1)" >> "$GITHUB_OUTPUT"',
          ]
        : [
            'echo "hash=$(printf \'%s\' "${BUILD_ENV:-}" | sha256sum | cut -d \' \' -f 1)" >> "$GITHUB_OUTPUT"',
          ]),
    ]),
    ...(fromFile.length > 0
      ? buildWithFileSecrets(plan, {
          id: "railpack",
          name: "Build the image with Railpack",
          tag: intermediateImage(plan),
          final: false,
          file: '"$RUNNER_TEMP/railpack-plan.json"',
          env: [
            "VALUES_HASH: ${{ steps.prepare.outputs.hash }}",
            ...(php ? ["PHP_EXTENSIONS: ${{ steps.prepare.outputs.php_extensions }}"] : []),
          ],
          values: [
            "# The frontend reads every value the plan lists as a secret, the runtime version too.",
            ...[...fixed, ...(php ? ['"RAILPACK_PHP_EXTENSIONS=$PHP_EXTENSIONS"'] : [])].flatMap(
              (setting) => [`line=${setting}`, ...SECRET_LINE],
            ),
            ...eachLine("${BUILD_ENV:-}", SECRET_LINE),
          ],
          add: [`set -- "$@" --build-arg BUILDKIT_SYNTAX=${IMAGES.railpackFrontend.ref}`],
          changed: [`set -- "$@" --build-arg "secrets-hash=$VALUES_HASH$${ENCRYPTED_FILE_ID}"`],
          allNames: true,
        })
      : [
          "- id: railpack",
          "  name: Build the image with Railpack",
          uses("buildPush"),
          "  with:",
          `    context: ${context}`,
          "    file: ${{ runner.temp }}/railpack-plan.json",
          "    push: true",
          `    tags: ${intermediateImage(plan)}`,
          "    provenance: false",
          "    build-args: |",
          `      BUILDKIT_SYNTAX=${IMAGES.railpackFrontend.ref}`,
          "      secrets-hash=${{ steps.prepare.outputs.hash }}",
          "    # The frontend reads every value the plan lists as a secret, the runtime version too.",
          "    secrets: |",
          ...secrets.map((setting) => `      ${setting}`),
          `      ${secret(plan, DEPLOY_SECRETS.buildEnv)}`,
          ...buildSecretsOf(plan).map((value) => `      ${value}`),
          "    cache-from: type=gha,scope=railpack",
          "    cache-to: type=gha,mode=min,scope=railpack",
        ]),
    ...sealSteps(plan, "railpack", [
      ...(writable.length === 0
        ? []
        : [
            `RUN mkdir -p ${writable.join(" ")} && chown -R ${RAILPACK_USER} ${writable.join(" ")}`,
          ]),
      ...railpackSeal(plan),
      ...supercronicSeal(plan),
      `USER ${RAILPACK_USER}`,
    ]),
  ];
}

/**
 * Checks the final digest and records `<name>@<digest>` as `ref`, which every deploy uses. On
 * Forgejo and Gitea, whose older versions show no run summaries, the step's log names it too.
 */
function record(plan: DeployPlan): string[] {
  const tag = commitTag(plan, "$GITHUB_SHA");
  return [
    "- id: final",
    "  name: Record the image digest",
    "  env:",
    "    NAME: ${{ steps.image.outputs.name }}",
    "    DIGEST: ${{ steps.push.outputs.digest }}",
    ...run([
      "set -euo pipefail",
      'ref="$NAME@$DIGEST"',
      `if [[ ! "$ref" =~ ${DIGEST_REF_PATTERN} ]]; then`,
      '  echo "::error::Could not read the digest of the pushed image; re-run the workflow."',
      "  exit 1",
      "fi",
      'echo "ref=$ref" >> "$GITHUB_OUTPUT"',
      `echo "Pushed \\\`$NAME:${tag}\\\` as \\\`$ref\\\`." >> "$GITHUB_STEP_SUMMARY"`,
      ...(onForge(plan) ? [`echo "Pushed $NAME:${tag} as $ref."`] : []),
    ]),
  ];
}

/**
 * The report-only scan. On the environment's own runner the socket's path reaches Docker as it is
 * (`MSYS_NO_PATHCONV=1`: Git Bash on Windows would turn it into a Windows path).
 */
function scan(plan: DeployPlan): string[] {
  const noPathConv = buildsOnRunner(plan) ? "MSYS_NO_PATHCONV=1 " : "";
  return [
    "# The scan runs after the registry logout, so it never holds the job's packages: write token.",
    "- name: Scan the image (report only)",
    "  env:",
    "    IMAGE: ${{ steps.final.outputs.ref }}",
    ...run([
      "set -euo pipefail",
      // It only reports, so nothing here fails the job: the pull of the image this job just pushed
      // is retried once (a registry hiccup), and the logout always runs, so the job never keeps its
      // write token.
      "pulled=1",
      'docker pull --quiet "$IMAGE" || { sleep 10; docker pull --quiet "$IMAGE"; } || pulled=0',
      "docker logout ghcr.io || true",
      'if [ "$pulled" = 0 ]; then',
      `  ${scanWarning("::warning::", "pull the image")}`,
      // A scan that cannot run (Trivy's database out of reach) warns too.
      `elif ! ${noPathConv}${SCAN_FROM_DOCKER}; then`,
      `  ${scanWarning("::warning::", "run")}`,
      "fi",
    ]),
  ];
}

/**
 * The environment's own runner runs as a user who keeps Docker settings of their own (the local
 * runner's computer) or runs other environments' builds at once (a runner machine), so each build
 * job, and the `changes` job on that runner, keeps its registry login (which the login action and
 * the scan log out of again) and its Buildx builder in Docker settings of its own, in its temp
 * folder. It keeps the daemon the current Docker context names (Docker Desktop's) and the user's
 * CLI plugins (buildx). The settings start with a ghcr.io entry: settings without any make docker
 * log in to the computer's credential store (the macOS keychain, Windows' credential manager),
 * where the user's own login lives.
 */
export const OWN_DOCKER_CONFIG = [
  "- name: Keep this job's Docker login and builder to itself",
  ...run([
    "set -euo pipefail",
    // Read with the user's settings, which hold the context.
    ...DOCKER_CONTEXT_HOST,
    'plugins="${DOCKER_CONFIG:-$HOME/.docker}/cli-plugins"',
    'mkdir -p "$RUNNER_TEMP/docker"',
    'if [[ -d "$plugins" ]]; then ln -s "$plugins" "$RUNNER_TEMP/docker/cli-plugins"; fi',
    `printf '{"auths":{"ghcr.io":{}}}\\n' > "$RUNNER_TEMP/docker/config.json"`,
    'echo "DOCKER_CONFIG=$RUNNER_TEMP/docker" >> "$GITHUB_ENV"',
  ]),
];

/**
 * A Dockerfile build's own ignore file, `<Dockerfile>.dockerignore`, which BuildKit reads instead
 * of the build context's `.dockerignore` when it exists.
 */
export function dockerfileIgnorePath(plan: DeployPlan): string {
  return `${cleanRepoPath(plan.app.dockerfile)}.dockerignore`;
}

/** A Railpack build's settings file, `<context>/railpack.json`. */
export function railpackConfigPath(plan: DeployPlan): string {
  return posix.join(cleanRepoPath(plan.app.buildContext), "railpack.json");
}

/**
 * The repository files the build job reads besides `app.buildContext`: the Dockerfile
 * (`app.dockerfile`) of a build from one ({@link dockerfileSteps}), which may lie outside the
 * context, and with `ctx.buildIgnore` the ignore file of a Dockerfile or Railpack build, there or
 * not, so that no skip entry leaves out a change to it. A Dockerfile build then also reads the
 * Dockerfile's own ignore file ({@link dockerfileIgnorePath}), which a push may add later.
 * Buildpacks read only the context. A build that takes secrets from the repository's encrypted file
 * reads it too ({@link encryptedBuildReads}).
 */
export function buildReads(
  plan: DeployPlan,
  ctx: { buildIgnore?: { path: string } | undefined } = {},
): string[] {
  const builder = plan.app.build?.builder;
  if (builder === "buildpacks") return [];
  const own = builder === "railpack" ? [] : [plan.app.dockerfile];
  const secrets = encryptedBuildReads(plan);
  if (ctx.buildIgnore === undefined) return [...own, ...secrets];
  if (builder === "railpack") return [ctx.buildIgnore.path, ...secrets];
  return [...new Set([...own, ctx.buildIgnore.path, dockerfileIgnorePath(plan), ...secrets])];
}

/**
 * The `build` job: builds the image with the plan's builder on a runner of the server's
 * architecture and pushes it to GHCR (`app.build` absent: the Dockerfile, as before). Buildpacks,
 * Railpack and, with cron jobs, SQLite or a kept folder, the user's own Dockerfile push
 * `<name>:build-<commit tag>` first, then a seal build, which adds supercronic when the plan has
 * cron jobs and makes the folders a volume keeps the app's user's ({@link keptFoldersSeal}).
 * Every builder ends in one `build-push-action` build with a mode=max provenance and an SBOM.
 * Outputs: `image`, the final index digest reference, and `tag`, `<name>:<commit tag>` (the commit
 * for prod, `<commit>-<env>` for another environment: {@link environmentTag}). Then the optional
 * report-only scan. `condition` is its `if:`: in the deploy workflow, the environment's branch,
 * no dispatch with a digest (a rollback, a move: `DEPLOYS_DIGEST`), whose image exists already,
 * and no `skip` from the `changes` job it `needs`; in the preview workflow, its own.
 *
 * In a preview environment's workflow (`environment.previews`) the pull request's build is tagged
 * `pr-<number>-<commit>`, its intermediate `build-pr-<number>-<commit>` and its Buildpacks cache
 * `buildcache-<env>` ({@link commitTag}).
 *
 * With `environment.build` `runner` it runs on the environment's own runner ({@link buildRunner}),
 * every step with bash, and with the same steps in forms macOS's bash 3.2 and Git Bash run; pack
 * and Railpack go into the job's temp folder, through Docker off Linux ({@link installTool}). It
 * first moves the Docker settings into the job's temp folder ({@link OWN_DOCKER_CONFIG}), and its
 * checkout keeps the job's token out of the runner's kept workspace.
 *
 * On Forgejo and Gitea, whose `ubuntu-latest` runner can have any CPU, it first checks that it is
 * the server's ({@link cpuCheck}).
 */
export function buildJob(plan: DeployPlan, condition: string, needs?: string): string[] {
  const builder = plan.app.build?.builder;
  const steps =
    builder === "buildpacks"
      ? buildpacksSteps(plan)
      : builder === "railpack"
        ? railpackSteps(plan)
        : dockerfileSteps(plan);
  const own = buildsOnRunner(plan);
  return job({
    id: "build",
    name: "Build the image",
    needs,
    if: condition,
    runsOn: buildRunner(plan),
    shell: own ? "bash" : undefined,
    permissions: ["contents: read", "packages: write"],
    outputs: ["image: ${{ steps.final.outputs.ref }}", "tag: ${{ steps.image.outputs.image }}"],
    steps: [
      ...(own || onGitHub(plan.cicd)
        ? []
        : [
            "- name: Check the runner's CPU",
            ...run([
              cpuCheck(
                plan,
                (cpu) =>
                  `Give the ubuntu-latest label to an ${cpu} runner instead, then run the job again.`,
              ),
            ]),
          ]),
      ...(own ? OWN_DOCKER_CONFIG : []),
      `- uses: ${ACTIONS.checkout}`,
      ...(own ? ["  with:", "    persist-credentials: false"] : []),
      ...imageName(plan),
      ...SETUP_BUILDX,
      ...GHCR_LOGIN,
      ...steps,
      ...record(plan),
      ...(plan.security.imageScan ? scan(plan) : []),
    ],
  });
}
