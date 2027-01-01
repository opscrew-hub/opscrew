// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in workflow tests.
// Feature 116: runner-side SOPS dotenv decryption in deploy workflows (T11609, FR-11609, D6, D8, SC-11602, SC-11603, B2, B3, L1).
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret, sopsDotenv, sopsValue } from "@opscrew/core/testing";
import { CICD_HOSTS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { GRAFANA_CLOUD } from "../addons/__fixtures__/plans";
import { appDir } from "../edge";
import { poolPlan, scalingPlan } from "./__fixtures__/scaling";
import { Host, NEW, OLD, running } from "./__fixtures__/server";
import { runSh, shWorks, write } from "./__fixtures__/sh";
import { uploadText } from "./__fixtures__/uploads";
import { renderAzurePipeline } from "./azure-pipelines";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import {
  decryptEncryptedEnvLines,
  ENCRYPTED_ENV_NAMES_FILE,
  encryptedEnvCheckoutWith,
  encryptedEnvStepEnv,
} from "./encrypted-env";
import { APP_ENV_FILE, HERE, maskFileWrite } from "./env-files";
import { renderGitLabPipeline } from "./gitlab";
import { renderWorkflowFiles } from "./index";
import { DEPLOY_SECRETS } from "./shared";
import {
  keepValues,
  lastDeployRemoval,
  rollbackCommands,
  switchCommands,
  valuesBackCommands,
} from "./switch";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function runnerPlan(
  overrides: {
    runner?: "server" | "host" | "github";
    encryptedEnvFile?: string;
    cicdProvider?: DeployPlan["cicd"]["provider"];
    monitoring?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan();
  const runner = overrides.runner ?? "server";
  const provider = overrides.cicdProvider ?? "github-actions";
  const { registry, workflowPath } = CICD_HOSTS[provider];
  return DeployPlanSchema.parse({
    ...base,
    cicd: {
      ...base.cicd,
      provider,
      registry,
      workflowPath: workflowPath([]),
      ...(registry === "acr" ? { registryHost: "acmeshop.azurecr.io" } : {}),
    },
    environment: {
      ...base.environment,
      runner,
      ...(runner === "host" ? { runnerHost: { name: "box", arch: "amd64" } } : {}),
      ...(overrides.encryptedEnvFile !== undefined
        ? { encryptedEnvFile: overrides.encryptedEnvFile }
        : {}),
    },
    ...(overrides.monitoring === true
      ? { observability: { ...base.observability, grafanaCloud: GRAFANA_CLOUD } }
      : {}),
  });
}

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

/**
 * Installs a stub `sops` binary in `sopsDir` that verifies exact D8 flags (`decrypt`,
 * `--input-type dotenv`, `--output-type dotenv`, `--filename-override <file>`), checks that
 * `SOPS_AGE_KEY_FILE` matches `<sopsDir>/age.key` and ambient `SOPS_AGE_KEY` was stripped, and
 * emits the plaintext mapped for the received ciphertext.
 */
function installStubSops(
  sopsDir: string,
  options: {
    expectKey?: string;
    plaintextByMarker?: Record<string, string>;
    failDecrypt?: boolean;
  } = {},
): string {
  mkdirSync(sopsDir, { recursive: true });
  const keyFile = join(sopsDir, "age.key");
  writeFileSync(keyFile, options.expectKey ?? "AGE-SECRET-KEY-1STUBKEYSTUBKEY\n", { mode: 0o600 });
  const sopsBin = join(sopsDir, "sops");
  const argsLog = join(sopsDir, "sops.args");
  const cases = Object.entries(options.plaintextByMarker ?? {})
    .map(
      ([marker, plain]) =>
        `  *${marker}*)\n    cat <<'OPSCREW_PLAIN_EOF'\n${plain}\nOPSCREW_PLAIN_EOF\n    exit 0\n    ;;`,
    )
    .join("\n");
  const script = [
    "#!/bin/sh",
    "set -eu",
    `printf '%s\\n' "$*" > ${JSON.stringify(toPosix(argsLog))}`,
    'if [ -n "${SOPS_AGE_KEY:-}" ]; then echo "ambient SOPS_AGE_KEY was not cleared" >&2; exit 91; fi',
    'if [ -z "${SOPS_AGE_KEY_FILE:-}" ] || [ ! -f "$SOPS_AGE_KEY_FILE" ]; then echo "missing SOPS_AGE_KEY_FILE" >&2; exit 92; fi',
    'if [ "$1" != decrypt ] || [ "$2" != --input-type ] || [ "$3" != dotenv ] || [ "$4" != --output-type ] || [ "$5" != dotenv ] || [ "$6" != --filename-override ]; then',
    '  echo "unexpected sops args: $*" >&2; exit 93',
    "fi",
    'stdin_text="$(cat)"',
    ...(options.failDecrypt === true
      ? ['echo "could not decrypt data key with age" >&2', "exit 128"]
      : [
          'case "$stdin_text" in',
          cases,
          '  *) echo "unexpected ciphertext" >&2; exit 94 ;;',
          "esac",
        ]),
  ].join("\n");
  writeFileSync(sopsBin, `${script}\n`, { mode: 0o755 });
  chmodSync(sopsBin, 0o755);
  return argsLog;
}

describe("encrypted-env deploy workflow rendering (116, FR-11609, SC-11603)", () => {
  it("emits zero decryption lines, env vars, or checkout overrides when environment.encryptedEnvFile is absent (SC-11603)", () => {
    for (const cicdProvider of [
      "github-actions",
      "gitlab-ci",
      "forgejo-actions",
      "gitea-actions",
    ] as const) {
      const plan = runnerPlan({ cicdProvider });
      expect(
        decryptEncryptedEnvLines(plan, {
          baseVar: DEPLOY_SECRETS.appEnv,
          rollback: { kind: "tag" },
        }),
      ).toEqual([]);
      expect(encryptedEnvCheckoutWith(plan)).toEqual([]);
      expect(encryptedEnvStepEnv(plan, { modeLine: "    MODE: deploy" })).toEqual([]);
      const ctx = testContext();
      const text =
        cicdProvider === "gitlab-ci"
          ? renderGitLabPipeline(plan, ctx).content
          : renderWorkflowFiles(plan, ctx)
              .map((f) => f.content)
              .join("\n");
      expect(text).not.toContain("_opscrew_sops");
      expect(text).not.toContain("_opscrew_dec_raw");
      expect(text).not.toContain("fetch-depth: 0");
      expect(text).not.toContain("GIT_DEPTH");
    }
  });

  it("wires fetch-depth: 0, pipe decryption (never exec-file), add-mask on Actions hosts (not GitLab), and rollback commit lookup", () => {
    for (const cicdProvider of ["github-actions", "forgejo-actions", "gitea-actions"] as const) {
      const plan = runnerPlan({
        cicdProvider,
        runner: "host",
        encryptedEnvFile: ".env.production",
      });
      const files = renderWorkflowFiles(plan, testContext());
      const allText = files.map((f) => f.content).join("\n");
      expect(allText).toContain("fetch-depth: 0");
      expect(allText).toContain("'.env.production'");
      expect(allText).toContain("'/srv/runners/shop/.sops/sops'");
      expect(allText).toContain("'/srv/runners/shop/.sops/age.key'");
      expect(allText).toContain(
        "decrypt --input-type dotenv --output-type dotenv --filename-override",
      );
      expect(allText).toContain("::add-mask::");
      expect(allText).toContain('git cat-file blob "$_opscrew_commit:$_opscrew_enc_file"');
      expect(allText).not.toContain("exec-file");
    }

    const gitlab = renderGitLabPipeline(
      runnerPlan({
        cicdProvider: "gitlab-ci",
        runner: "server",
        encryptedEnvFile: ".env.production",
      }),
      testContext(),
    );
    expect(gitlab.content).toContain('GIT_DEPTH: "0"');
    expect(gitlab.content).toContain("'/srv/runners/shop/.sops/sops'");
    expect(gitlab.content).toContain(
      "decrypt --input-type dotenv --output-type dotenv --filename-override",
    );
    expect(gitlab.content).not.toContain("::add-mask::");
    expect(gitlab.content).toContain('git cat-file blob "$_opscrew_commit:$_opscrew_enc_file"');
    expect(gitlab.content).not.toContain("exec-file");
  });
});

describe.skipIf(!shWorks())(
  "encrypted-env real shell execution (FR-11609, D6, D8, SC-11602, B2, B3, L1)",
  () => {
    it("emits ::add-mask:: per decrypted line (escaping %), formats Compose-safe dotenvLine values ($, #, quotes, backslash, multiline PEM), and masks them in Alloy's mask.re", () => {
      const work = makeTmp("opscrew-enc-env-ok-");
      mkdirSync(join(work, "bin"), { recursive: true });
      const repo = join(work, "repo");
      mkdirSync(repo, { recursive: true });
      const sopsDir = join(work, "sops");
      const appFolder = join(work, "app");
      mkdirSync(appFolder, { recursive: true });

      const stripeVal = fakeSecret("stripe-live-key", "enc-deploy");
      const dollarVal = "tok_$UNEXPANDED_VAR_1234";
      const hashVal = "abc12345 # not a comment";
      const pctVal = "secret100%percent_val";
      const trickyVal = `it's "quoted" \\ and $COST`;
      const pemLine1 = "-----BEGIN TEST KEY-----";
      const pemLine2 = "MIIE_SYNTHETIC_PEM_BODY_LINE_ONE";
      const pemLine3 = "-----END TEST KEY-----";
      const dbVal = `postgres://app:${fakeSecret("generic-password", "enc-db")}@db:5432/app`;

      const encText = sopsDotenv({
        STRIPE_SECRET_KEY: sopsValue("stripe-enc"),
        DOLLAR_SECRET: sopsValue("dollar-enc"),
        HASH_SECRET: sopsValue("hash-enc"),
        PCT_SECRET: sopsValue("pct-enc"),
        TRICKY_SECRET: sopsValue("tricky-enc"),
        PEM_KEY: sopsValue("pem-enc"),
        EMPTY_VAL: "",
      });
      write(join(repo, ".env.production"), encText);

      const decryptedPlain = [
        `STRIPE_SECRET_KEY=${stripeVal}`,
        `DOLLAR_SECRET=${dollarVal}`,
        `HASH_SECRET=${hashVal}`,
        `PCT_SECRET=${pctVal}`,
        `TRICKY_SECRET=${trickyVal}`,
        `PEM_KEY="${pemLine1}\\n\\n${pemLine2}\\n${pemLine3}"`,
        "EMPTY_VAL=",
      ].join("\n");

      const argsLog = installStubSops(sopsDir, {
        plaintextByMarker: { sops_mac: decryptedPlain },
      });

      const plan = runnerPlan({
        runner: "server",
        encryptedEnvFile: ".env.production",
        monitoring: true,
      });
      const script = [
        "set -euo pipefail",
        `cd ${JSON.stringify(toPosix(repo))}`,
        ...decryptEncryptedEnvLines(plan, {
          baseVar: DEPLOY_SECRETS.appEnv,
          rollback: { kind: "tag" },
          sopsDir: toPosix(sopsDir),
        }),
        `printf '%s\\n' "$OPSCREW_APP_ENV" > ${JSON.stringify(toPosix(join(appFolder, "app.env")))}`,
        ...maskFileWrite(plan, "app", [APP_ENV_FILE], toPosix(appFolder), HERE),
      ];

      const res = runSh(
        script,
        [],
        {
          WORK: work,
          OPSCREW_APP_ENV: `DATABASE_URL=${dbVal}`,
          SOPS_AGE_KEY: "AGE-SECRET-KEY-1AMBIENTSHOULDBECLEARED",
          MODE: "deploy",
        },
        "bash",
      );
      expect(res.status, res.output).toBe(0);

      // B2: stdout emits ONLY `::add-mask::` lines (multi-line PEM masked line-by-line, empty lines skipped, % escaped as %25).
      const outLines = res.output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      expect(outLines.every((l) => l.startsWith("::add-mask::"))).toBe(true);
      expect(outLines).toContain(`::add-mask::${stripeVal}`);
      expect(outLines).toContain(`::add-mask::${dollarVal}`);
      expect(outLines).toContain(`::add-mask::${hashVal}`);
      expect(outLines).toContain("::add-mask::secret100%25percent_val");
      expect(outLines).toContain(`::add-mask::${trickyVal}`);
      expect(outLines).toContain(`::add-mask::${pemLine1}`);
      expect(outLines).toContain(`::add-mask::${pemLine2}`);
      expect(outLines).toContain(`::add-mask::${pemLine3}`);
      // Empty line inside PEM and EMPTY_VAL never emit bare `::add-mask::`
      expect(outLines).not.toContain("::add-mask::");
      // OpsCrew's DB value is not printed at all
      expect(res.output).not.toContain(dbVal);

      // Exact D8 sops flags with non-.env filename override:
      expect(readFileSync(argsLog, "utf8").trim()).toBe(
        "decrypt --input-type dotenv --output-type dotenv --filename-override .env.production",
      );

      // B3: Joined app.env uses exact Compose-safe dotenvLine quoting!
      const written = readFileSync(join(appFolder, "app.env"), "utf8");
      expect(written).toContain(`DATABASE_URL=${dbVal}`);
      expect(written).toContain(`STRIPE_SECRET_KEY=${stripeVal}`);
      expect(written).toContain(`DOLLAR_SECRET='${dollarVal}'`);
      expect(written).toContain(`HASH_SECRET='${hashVal}'`);
      expect(written).toContain(`PCT_SECRET='${pctVal}'`);
      expect(written).toContain('TRICKY_SECRET="it\'s \\"quoted\\" \\\\ and $$COST"');
      expect(written).toContain(`PEM_KEY="${pemLine1}\\n\\n${pemLine2}\\n${pemLine3}"`);
      expect(written).toContain("EMPTY_VAL=");

      // Grafana Alloy mask.re masks every decrypted line (including decoded multi-line PEM lines!):
      const mask = readFileSync(join(appFolder, "mask.re"), "utf8");
      expect(mask).toContain(stripeVal);
      expect(mask).toContain(pemLine2);
      expect(mask).toContain(dbVal);
      expect(appDir(plan)).toBe("/srv/apps/shop");

      // GitLab CI (`supportsAddMask: false`) emits ZERO `::add-mask::` lines and ZERO plaintext!
      const gitlabPlan = runnerPlan({
        cicdProvider: "gitlab-ci",
        runner: "server",
        encryptedEnvFile: ".env.production",
      });
      const gitlabScript = [
        "set -eu",
        `cd ${JSON.stringify(toPosix(repo))}`,
        ...decryptEncryptedEnvLines(gitlabPlan, {
          baseVar: DEPLOY_SECRETS.appEnv,
          rollback: { kind: "none" },
          sopsDir: toPosix(sopsDir),
        }),
      ];
      const glRes = runSh(gitlabScript, [], { WORK: work, OPSCREW_APP_ENV: "" }, "sh");
      expect(glRes.status, glRes.output).toBe(0);
      expect(glRes.output.trim()).toBe("");
    });

    it("refuses missing key, plain value, unopenable file, duplicate variable, and Compose-reserved PORT BEFORE touching anything (FR-11609, D6, L1)", () => {
      const plan = runnerPlan({ runner: "server", encryptedEnvFile: ".env.production" });
      const leaked = fakeSecret("stripe-live-key", "never-echoed");

      const runCase = (
        setup: (repo: string, sopsDir: string) => void,
        env: Record<string, string>,
      ) => {
        const work = makeTmp("opscrew-enc-env-fail-");
        mkdirSync(join(work, "bin"), { recursive: true });
        const repo = join(work, "repo");
        const sopsDir = join(work, "sops");
        mkdirSync(repo, { recursive: true });
        setup(repo, sopsDir);
        const marker = join(work, "touched");
        const script = [
          "set -eu",
          `cd ${JSON.stringify(toPosix(repo))}`,
          ...decryptEncryptedEnvLines(plan, {
            baseVar: DEPLOY_SECRETS.appEnv,
            rollback: { kind: "tag" },
            sopsDir: toPosix(sopsDir),
          }),
          `touch ${JSON.stringify(toPosix(marker))}`,
        ];
        const res = runSh(script, [], { WORK: work, ...env }, "sh");
        return {
          res,
          touched: (() => {
            try {
              readFileSync(marker);
              return true;
            } catch {
              return false;
            }
          })(),
        };
      };

      // 1. Missing runner age key
      const missingKey = runCase(
        (repo, sopsDir) => {
          write(join(repo, ".env.production"), sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("a") }));
          installStubSops(sopsDir);
          rmSync(join(sopsDir, "age.key"));
        },
        { OPSCREW_APP_ENV: "" },
      );
      expect(missingKey.res.status).not.toBe(0);
      expect(missingKey.touched).toBe(false);
      expect(missingKey.res.output).toContain("age key");

      // 2. Plain value inside encrypted file — names variable, NEVER echoes its value!
      const plainValue = runCase(
        (repo, sopsDir) => {
          write(
            join(repo, ".env.production"),
            sopsDotenv({
              STRIPE_SECRET_KEY: sopsValue("a"),
              LEAKED_API_KEY: leaked,
            }),
          );
          installStubSops(sopsDir);
        },
        { OPSCREW_APP_ENV: "" },
      );
      expect(plainValue.res.status).not.toBe(0);
      expect(plainValue.touched).toBe(false);
      expect(plainValue.res.output).toContain("LEAKED_API_KEY");
      expect(plainValue.res.output).not.toContain(leaked);

      // 3. Unopenable / wrong key (sops decrypt fails)
      const wrongKey = runCase(
        (repo, sopsDir) => {
          write(join(repo, ".env.production"), sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("a") }));
          installStubSops(sopsDir, { failDecrypt: true });
        },
        { OPSCREW_APP_ENV: "" },
      );
      expect(wrongKey.res.status).not.toBe(0);
      expect(wrongKey.touched).toBe(false);
      expect(wrongKey.res.output).toContain("sops updatekeys .env.production");

      // 4. Duplicate variable between encrypted file and OPSCREW_APP_ENV (D6) — names variable, NEVER echoes value outside ::add-mask::!
      const duplicate = runCase(
        (repo, sopsDir) => {
          write(join(repo, ".env.production"), sopsDotenv({ DATABASE_URL: sopsValue("dup") }));
          installStubSops(sopsDir, {
            plaintextByMarker: { sops_mac: `DATABASE_URL=${leaked}` },
          });
        },
        { OPSCREW_APP_ENV: `DATABASE_URL=postgres://opscrew:${leaked}@db/app` },
      );
      expect(duplicate.res.status).not.toBe(0);
      expect(duplicate.touched).toBe(false);
      expect(duplicate.res.output).toContain("DATABASE_URL");
      const nonMaskLines = duplicate.res.output
        .split(/\r?\n/)
        .filter((l) => !l.startsWith("::add-mask::"))
        .join("\n");
      expect(nonMaskLines).not.toContain(leaked);

      // 5. L1: Compose-reserved `PORT` in encrypted file stops BEFORE touching anything!
      const portCollision = runCase(
        (repo, sopsDir) => {
          write(join(repo, ".env.production"), sopsDotenv({ PORT: sopsValue("port") }));
          installStubSops(sopsDir, {
            plaintextByMarker: { sops_mac: "PORT=9999" },
          });
        },
        { OPSCREW_APP_ENV: "" },
      );
      expect(portCollision.res.status).not.toBe(0);
      expect(portCollision.touched).toBe(false);
      expect(portCollision.res.output).toContain("PORT");
    });

    it("on rollback reads the encrypted file from the rolled-back commit (git cat-file blob <sha>:<path>)", () => {
      const work = makeTmp("opscrew-enc-env-rb-");
      mkdirSync(join(work, "bin"), { recursive: true });
      const repo = join(work, "repo");
      const sopsDir = join(work, "sops");
      mkdirSync(repo, { recursive: true });

      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: repo,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        }).trim();

      git(["init", "-q"]);
      const v1Secret = fakeSecret("stripe-live-key", "v1-rollback");
      const v2Secret = fakeSecret("stripe-live-key", "v2-current");
      const v1Cipher = sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("v1") }).replace(
        "sops_version=3.13.3",
        "sops_version=3.13.3\nsops_v1_marker=1",
      );
      const v2Cipher = sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("v2") }).replace(
        "sops_version=3.13.3",
        "sops_version=3.13.3\nsops_v2_marker=1",
      );
      write(join(repo, ".env.production"), v1Cipher);
      git(["add", ".env.production"]);
      git(["commit", "-q", "-m", "v1"]);
      const v1Commit = git(["rev-parse", "HEAD"]);

      write(join(repo, ".env.production"), v2Cipher);
      git(["add", ".env.production"]);
      git(["commit", "-q", "-m", "v2"]);

      installStubSops(sopsDir, {
        plaintextByMarker: {
          sops_v1_marker: `STRIPE_SECRET_KEY=${v1Secret}`,
          sops_v2_marker: `STRIPE_SECRET_KEY=${v2Secret}`,
        },
      });

      const plan = runnerPlan({ runner: "server", encryptedEnvFile: ".env.production" });
      const outFile = join(work, "rolled-back.env");
      const script = [
        "set -eu",
        `cd ${JSON.stringify(toPosix(repo))}`,
        ...decryptEncryptedEnvLines(plan, {
          baseVar: DEPLOY_SECRETS.appEnv,
          rollback: { kind: "tag" },
          sopsDir: toPosix(sopsDir),
        }),
        `printf '%s\\n' "$OPSCREW_APP_ENV" > ${JSON.stringify(toPosix(outFile))}`,
      ];

      const res = runSh(
        script,
        [],
        {
          WORK: work,
          MODE: "rollback",
          TAG: `ghcr.io/acme/shop:${v1Commit}`,
          OPSCREW_APP_ENV: "APP_URL=https://shop.example.com",
        },
        "sh",
      );
      expect(res.status, res.output).toBe(0);
      const nonMask = res.output
        .split(/\r?\n/)
        .filter((l) => !l.startsWith("::add-mask::"))
        .join("\n");
      expect(nonMask).not.toContain(v1Secret);
      expect(nonMask).not.toContain(v2Secret);
      const written = readFileSync(outFile, "utf8");
      expect(written).toContain(`STRIPE_SECRET_KEY=${v1Secret}`);
      expect(written).not.toContain(v2Secret);
      expect(written).toContain("APP_URL=https://shop.example.com");
    });

    it("writes .encrypted-env-names (0600, names only) beside app.env and restores it on rollback in rendered workflows (116, M1)", () => {
      const plan = runnerPlan({ runner: "server", encryptedEnvFile: ".env.production" });
      const gh = renderWorkflowFiles(plan, testContext())
        .map((f) => f.content)
        .join("\n");
      expect(gh).toContain(".encrypted-env-names");
      expect(gh).toContain(".encrypted-env-names.previous");
      expect(gh).toContain("_OPSCREW_ENCRYPTED_ENV_NAMES");
      expect(gh).toContain("mv -f .encrypted-env-names.previous .encrypted-env-names");

      const plainPlan = runnerPlan({ runner: "server" });
      const ghPlain = renderWorkflowFiles(plainPlan, testContext())
        .map((f) => f.content)
        .join("\n");
      // Without the setting, only the lines that take an earlier deploy's names away and back.
      expect(ghPlain).not.toMatch(/cat > \S*\/\.encrypted-env-names/);
      expect(ghPlain).not.toContain("_OPSCREW_ENCRYPTED_ENV_NAMES");
    });

    it("restores .encrypted-env-names on failed-deploy rollback via valuesBackCommands and restore_values (116, M1)", () => {
      const work = makeTmp("opscrew-enc-rb-");
      mkdirSync(join(work, "bin"), { recursive: true });
      writeFileSync(join(work, "bin", "flock"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(work, "bin", "flock"), 0o755);
      const plan = runnerPlan({ runner: "server", encryptedEnvFile: ".env.production" });
      const appsDir = join(work, "apps");
      const appDirPath = join(appsDir, plan.app.name);
      mkdirSync(appDirPath, { recursive: true });
      const posixApps = toPosix(appsDir);
      const posixApp = toPosix(appDirPath);

      // 1. Pre-start failure rollback (keepValues + valuesBackCommands): restores .encrypted-env-names.
      writeFileSync(join(appDirPath, "app.env"), "DATABASE_URL=postgres://old\n");
      writeFileSync(join(appDirPath, ENCRYPTED_ENV_NAMES_FILE), "OLD_SECRET\n");
      const preStart = runSh(
        [
          "set -eu",
          `printf '42.1\\n' | ${HERE(keepValues(posixApp, plan))}`,
          uploadText(posixApp, {
            [ENCRYPTED_ENV_NAMES_FILE]: "NEW_SECRET\n",
            "app.env": "DATABASE_URL=postgres://new\n",
          }),
          `OPSCREW_APPS_DIR=${JSON.stringify(posixApps)} sh -s -- 42.1 <<'RB'\n${valuesBackCommands(plan).join("\n")}\nRB`,
        ],
        [],
        { WORK: work },
        "sh",
      );
      expect(preStart.status, preStart.output).toBe(0);
      expect(readFileSync(join(appDirPath, ENCRYPTED_ENV_NAMES_FILE), "utf8")).toBe("OLD_SECRET\n");
      expect(readFileSync(join(appDirPath, "app.env"), "utf8")).toBe(
        "DATABASE_URL=postgres://old\n",
      );

      // 2. Post-upload rollback (restore_values) when ONLY .encrypted-env-names changed and app.env.previous is absent.
      const rbDir = join(work, "apps2", plan.app.name);
      mkdirSync(rbDir, { recursive: true });
      const posixApps2 = toPosix(join(work, "apps2"));
      const posixRb = toPosix(rbDir);
      const img = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
      writeFileSync(join(rbDir, ".env"), `APP_IMAGE=${img}\n`);
      writeFileSync(join(rbDir, ENCRYPTED_ENV_NAMES_FILE), "PREV_ONLY\n");
      const postUpload = runSh(
        [
          "set -eu",
          uploadText(posixRb, { [ENCRYPTED_ENV_NAMES_FILE]: "NEXT_ONLY\n" }),
          `OPSCREW_APPS_DIR=${JSON.stringify(posixApps2)} sh -s -- ${img} <<'RB'\n${rollbackCommands(plan).join("\n")}\nRB`,
        ],
        [],
        { WORK: work },
        "sh",
      );
      expect(postUpload.status, postUpload.output).toBe(0);
      expect(readFileSync(join(rbDir, ENCRYPTED_ENV_NAMES_FILE), "utf8")).toBe("PREV_ONLY\n");
    });
  },
);

describe("encrypted values with the app's other settings (116, review of #712)", () => {
  const FILE = ".env.production";
  const ACTIONS = ["github-actions", "forgejo-actions", "gitea-actions"] as const;
  /** The Git hosts whose deploy is one script ({@link serverSteps}). */
  const PIPELINES = {
    "gitlab-ci": renderGitLabPipeline,
    "azure-pipelines": renderAzurePipeline,
    "bitbucket-pipelines": renderBitbucketPipeline,
  };

  /** {@link poolPlan}, whose app and worker also run on servers created on demand, on `provider`. */
  function pooled(provider: (typeof ACTIONS)[number], runner: "server" | "host"): DeployPlan {
    const own = runnerPlan({ cicdProvider: provider, runner, encryptedEnvFile: FILE });
    return { ...poolPlan(), cicd: own.cicd, environment: own.environment };
  }

  /** The lines of the rendered decryption that joins the created copies' values, unindented. */
  function poolDecryption(plan: DeployPlan): string[] {
    for (const { content } of renderWorkflowFiles(plan, testContext())) {
      const lines = content.split("\n");
      const starts = lines.flatMap((line, i) => (line.includes("# Decrypt the repos") ? [i] : []));
      for (const start of starts) {
        const end = lines.findIndex((line, i) => i > start && line.includes("unset _opscrew_sops"));
        const block = lines.slice(start, end + 1);
        if (!block.some((line) => line.includes("OPSCREW_POOL_APP_ENV"))) continue;
        const indent = (lines[start] as string).indexOf("#");
        return block.map((line) => line.slice(indent));
      }
    }
    return [];
  }

  for (const provider of ACTIONS) {
    for (const runner of ["server", "host"] as const) {
      it(`joins them into the settings of the copies on created servers too (${provider}, ${runner})`, () => {
        const plan = pooled(provider, runner);
        const text = renderWorkflowFiles(plan, testContext())
          .map((file) => file.content)
          .join("\n");
        const join = text.indexOf('  OPSCREW_POOL_APP_ENV="$(printf');
        const write = text.search(/"\$\{OPSCREW_POOL_APP_ENV:-\}" \| .*created\/app\.env/);
        expect(join).toBeGreaterThan(0);
        expect(write).toBeGreaterThan(join);
      });
    }
  }

  it.skipIf(!shWorks())("gives the created copies' settings the decrypted values", () => {
    const work = makeTmp("opscrew-enc-pool-");
    mkdirSync(join(work, "bin"), { recursive: true });
    const sopsDir = join(work, "sops");
    write(join(work, FILE), sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("pool") }));
    const stripe = fakeSecret("stripe-live-key", "pool");
    installStubSops(sopsDir, {
      plaintextByMarker: { sops_mac: `STRIPE_SECRET_KEY=${stripe}` },
    });
    const script = [
      "set -eu",
      `cd ${JSON.stringify(toPosix(work))}`,
      ...poolDecryption(pooled("github-actions", "server")).map((line) =>
        line.replaceAll("/srv/runners/shop/.sops", toPosix(sopsDir)),
      ),
      "printf '%s\\n' \"$OPSCREW_APP_ENV\" > own.env",
      "printf '%s\\n' \"$OPSCREW_POOL_APP_ENV\" > created.env",
    ];
    const env = {
      WORK: work,
      MODE: "deploy",
      OPSCREW_APP_ENV: "DATABASE_URL=postgres://db",
      OPSCREW_POOL_APP_ENV: "DATABASE_URL=postgres://10.200.4.1",
    };
    const res = runSh(script, [], env, "bash");
    expect(res.status, res.output).toBe(0);
    expect(readFileSync(join(work, "own.env"), "utf8")).toBe(
      `DATABASE_URL=postgres://db\nSTRIPE_SECRET_KEY=${stripe}\n`,
    );
    expect(readFileSync(join(work, "created.env"), "utf8")).toBe(
      `DATABASE_URL=postgres://10.200.4.1\nSTRIPE_SECRET_KEY=${stripe}\n`,
    );

    // A name only the created copies' settings have stops the deploy as well.
    const both = { ...env, OPSCREW_POOL_APP_ENV: "STRIPE_SECRET_KEY=another" };
    const refused = runSh(script, [], both, "bash");
    expect(refused.status).not.toBe(0);
    expect(refused.output).toContain(`Both ${FILE} and OpsCrew define STRIPE_SECRET_KEY`);
  });

  it.skipIf(!shWorks())(
    "masks no text that is as common as true, a short number or the image's name, and warns of a short secret",
    () => {
      const work = makeTmp("opscrew-enc-short-");
      mkdirSync(join(work, "bin"), { recursive: true });
      const sopsDir = join(work, "sops");
      write(join(work, FILE), sopsDotenv({ DEBUG: sopsValue("short") }));
      const long = fakeSecret("generic-password", "long");
      installStubSops(sopsDir, {
        plaintextByMarker: {
          sops_mac: [
            "DEBUG=true",
            "CACHE=False",
            "RETRIES=1",
            "REGION=eu",
            "SLUG=shop",
            "HASH_ALGO=sha256",
            "SMTP_PASSWORD=abc",
            "DASHBOARD_PIN=123",
            `API_TOKEN=${long}`,
            "WORDS=four",
          ].join("\n"),
        },
      });
      const plan = runnerPlan({ encryptedEnvFile: FILE });
      const res = runSh(
        [
          "set -eu",
          `cd ${JSON.stringify(toPosix(work))}`,
          ...decryptEncryptedEnvLines(plan, {
            baseVar: DEPLOY_SECRETS.appEnv,
            rollback: { kind: "tag" },
            sopsDir: toPosix(sopsDir),
          }),
          "printf '%s\\n' \"$OPSCREW_APP_ENV\" > app.env",
        ],
        [],
        {
          WORK: work,
          MODE: "deploy",
          OPSCREW_APP_ENV: "",
          TAG: `ghcr.io/acme/shop:${"a".repeat(40)}`,
        },
        "sh",
      );
      expect(res.status, res.output).toBe(0);
      const lines = res.output.trim().split(/\r?\n/);
      expect(lines.filter((line) => line.startsWith("::add-mask::"))).toEqual([
        `::add-mask::${long}`,
        "::add-mask::four",
      ]);
      const warnings = lines.filter((line) => line.startsWith("::warning::"));
      expect(warnings).toEqual([
        expect.stringMatching(
          /^::warning::SMTP_PASSWORD .* fewer than 4 characters.*can't mask it/,
        ),
        expect.stringMatching(/^::warning::DASHBOARD_PIN /),
      ]);
      expect(warnings.join("\n")).not.toMatch(/abc|123/);
      expect(lines).toHaveLength(4);
      // The app gets every value.
      expect(readFileSync(join(work, "app.env"), "utf8")).toContain("SMTP_PASSWORD=abc\n");
    },
  );

  it.skipIf(!shWorks())(
    "says what to do when a rollback goes to a version from before the file",
    () => {
      const work = makeTmp("opscrew-enc-before-");
      mkdirSync(join(work, "bin"), { recursive: true });
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
          cwd: work,
          encoding: "utf8",
        }).trim();
      git("init", "-q");
      write(join(work, "README.md"), "first\n");
      git("add", "README.md");
      git("commit", "-q", "-m", "before the file");
      const before = git("rev-parse", "HEAD");
      const sopsDir = join(work, "sops");
      installStubSops(sopsDir);
      const res = runSh(
        [
          "set -eu",
          `cd ${JSON.stringify(toPosix(work))}`,
          ...decryptEncryptedEnvLines(runnerPlan({ encryptedEnvFile: FILE }), {
            baseVar: DEPLOY_SECRETS.appEnv,
            rollback: { kind: "tag" },
            sopsDir: toPosix(sopsDir),
          }),
        ],
        [],
        { WORK: work, MODE: "rollback", TAG: `ghcr.io/acme/shop:${before}`, OPSCREW_APP_ENV: "" },
        "sh",
      );
      expect(res.status).toBe(1);
      expect(res.output).toContain("nothing changed");
      expect(res.output).toContain(`Roll back to a version built after ${FILE} was added`);
    },
  );

  it.each(["azure-pipelines", "bitbucket-pipelines"] as const)(
    "has no deploy to decrypt in on %s: its jobs run on no runner of OpsCrew's",
    (cicdProvider) => {
      for (const runner of ["server", "host"] as const) {
        expect(() => runnerPlan({ cicdProvider, runner, encryptedEnvFile: FILE })).toThrow(
          /must be \\"github\\"/,
        );
      }
    },
  );

  it("writes the names before app.env on every Git host that takes the setting", () => {
    const texts = {
      ...Object.fromEntries(
        ACTIONS.flatMap((cicdProvider) =>
          (["server", "host"] as const).map((runner) => [
            `${cicdProvider} ${runner}`,
            renderWorkflowFiles(
              runnerPlan({ cicdProvider, runner, encryptedEnvFile: FILE }),
              testContext(),
            )
              .map((file) => file.content)
              .join("\n"),
          ]),
        ),
      ),
      gitlab: renderGitLabPipeline(
        runnerPlan({ cicdProvider: "gitlab-ci", encryptedEnvFile: FILE }),
        testContext(),
      ).content,
    };
    for (const [host, text] of Object.entries(texts)) {
      const names = text.search(/cat > \S*\/\.encrypted-env-names/);
      const values = text.search(/cat > \S*\/app\.env\b/);
      expect(names, host).toBeGreaterThan(0);
      expect(values, host).toBeGreaterThan(names);
    }
  });

  it("takes away what the last deploy kept before a pipeline changes the server", () => {
    for (const [host, render] of Object.entries(PIPELINES)) {
      const cicdProvider = host as keyof typeof PIPELINES;
      const files = cicdProvider === "gitlab-ci" ? [undefined, FILE] : [undefined];
      for (const encryptedEnvFile of files) {
        const runner = cicdProvider === "gitlab-ci" ? "server" : "github";
        const plan = runnerPlan({ cicdProvider, runner, encryptedEnvFile });
        const text = render(plan, testContext()).content;
        const removal = text.indexOf(lastDeployRemoval(plan, appDir(plan)));
        expect(removal, host).toBeGreaterThan(0);
        // Then the file that lets the rollback run, then the upload.
        const target = text.indexOf("> .opscrew-rollback.target", removal);
        expect(target, host).toBeGreaterThan(removal);
        expect(text.indexOf("mkdir -p /srv/apps/shop", removal), host).toBeGreaterThan(target);
      }
    }
  });

  /** Runs `line` in the app's folder on `host`, as an upload does. */
  const upload = (host: Host, line: string) => {
    const res = host.run([`cd '${toPosix(host.app)}'`, line], []);
    expect(res.status, res.stderr).toBe(0);
  };
  /** The server of an app that deploys without the setting unless `encryptedEnvFile` is given. */
  const server = (encryptedEnvFile?: string, strategy: "rolling" | "recreate" = "rolling") => {
    const base = scalingPlan({ scaled: false });
    const plan: DeployPlan = {
      ...base,
      environment: runnerPlan({ encryptedEnvFile }).environment,
      processes: { ...base.processes, workers: [], cron: [] },
      deploy: { ...base.deploy, strategy },
    };
    return { plan, host: new Host({ app: running() }) };
  };
  const names = (host: Host) =>
    existsSync(join(host.app, ENCRYPTED_ENV_NAMES_FILE))
      ? host.read(ENCRYPTED_ENV_NAMES_FILE)
      : undefined;

  it.skipIf(!shWorks())("a run cut off between the two keeps the values the app runs with", () => {
    const { plan, host } = server(FILE);
    host.write("app.env", "KEY=running\n");
    host.write("app.env.previous", "KEY=two deploys ago\n");
    host.write(ENCRYPTED_ENV_NAMES_FILE, "KEY\n");
    host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
    const files = { [ENCRYPTED_ENV_NAMES_FILE]: "KEY\nNEW\n", "app.env": "KEY=next\nNEW=1\n" };
    const cut = `mv -f "$up/${ENCRYPTED_ENV_NAMES_FILE}"`;
    expect(host.run([`cd '${toPosix(host.app)}'`, uploadText(".", files, cut)], []).status).toBe(1);
    expect(host.read(ENCRYPTED_ENV_NAMES_FILE)).toBe("KEY\nNEW\n");
    const back = host.run(rollbackCommands(plan), [NEW]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(host.read("app.env")).toBe("KEY=running\n");
    expect(names(host)).toBe("KEY\n");
  });

  it.skipIf(!shWorks())("a pipeline cut off before the names keeps them and the values", () => {
    const { plan, host } = server(FILE);
    host.write("app.env", "KEY=running\n");
    host.write("app.env.previous", "OLD=two deploys ago\n");
    host.write(ENCRYPTED_ENV_NAMES_FILE, "KEY\n");
    host.write(`${ENCRYPTED_ENV_NAMES_FILE}.previous`, "OLD\n");
    host.write(".env", `APP_IMAGE=${NEW}\n`);
    host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
    host.write(".start.switched", "");
    upload(host, HERE(lastDeployRemoval(plan, ".")));
    const back = host.run(rollbackCommands(plan), [NEW]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.stdout.trim()).toBe("unchanged");
    expect(host.read("app.env")).toBe("KEY=running\n");
    expect(names(host)).toBe("KEY\n");
    expect(host.read(".env")).toBe(`APP_IMAGE=${NEW}\n`);
  });

  // A failed rolling deploy stops before the switch, a failed recreate deploy after it.
  it.skipIf(!shWorks()).each(["rolling", "recreate"] as const)(
    "takes the names away with the first deploy without the setting, and brings them back when it fails (%s)",
    (strategy) => {
      const { plan, host } = server(undefined, strategy);
      const values = (text: string) => {
        host.write(".env", `APP_IMAGE=${OLD}\n`);
        host.write(".env.previous", `APP_IMAGE=${OLD}\n`);
        upload(host, uploadText(".", { "app.env": `${text}\n` }));
      };
      const deploy = (env: Record<string, string> = {}) =>
        host.run(switchCommands(plan, []), [NEW, "deploy"], env);
      host.write("app.env", "KEY=decrypted\n");
      host.write(ENCRYPTED_ENV_NAMES_FILE, "KEY\n");

      // It fails: app.env and the names of its decrypted values come back.
      values("KEY=set in OpsCrew");
      expect(deploy({ FAKE_UNHEALTHY: "1" }).status).not.toBe(0);
      host.run(rollbackCommands(plan), [NEW]);
      expect(host.read("app.env")).toBe("KEY=decrypted\n");
      expect(names(host)).toBe("KEY\n");

      // It passes: nothing in app.env is decrypted any more.
      values("KEY=set in OpsCrew");
      const passed = deploy();
      expect(passed.status, passed.stdout + passed.stderr).toBe(0);
      expect(names(host)).toBeUndefined();

      // The next one that fails brings back no names: the values before it held none.
      values("KEY=changed");
      expect(deploy({ FAKE_UNHEALTHY: "1" }).status).not.toBe(0);
      host.run(rollbackCommands(plan), [NEW]);
      expect(host.read("app.env")).toBe("KEY=set in OpsCrew\n");
      expect(names(host)).toBeUndefined();
    },
  );
});
