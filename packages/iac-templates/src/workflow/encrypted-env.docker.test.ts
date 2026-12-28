/**
 * Real container test of `decryptEncryptedEnvLines` with the real pinned `sops` binary (T11609,
 * FR-11609, D6, D7, D8, SC-11602):
 * 1. Downloads the exact pinned `sops` binary (`LOCAL_TOOLS.sops`) verified by SHA-256 inside an
 *    Alpine container and generates real age keypairs.
 * 2. Encrypts a non-`.env` file (`.env.production`, testing D8 `--input-type dotenv --output-type
 *    dotenv`) in two Git commits (v1 and v2) with real `sops encrypt`.
 * 3. Runs the exact rendered `decryptEncryptedEnvLines` + `maskFileWrite` script inside the
 *    container for:
 *    - Normal deploy (joins OpsCrew's `DATABASE_URL` + decrypted v2 `STRIPE_SECRET_KEY`, masks both
 *      in `mask.re`, prints zero decrypted values to stdout/stderr, leaves zero temp files).
 *    - Rollback to v1 commit (`MODE=rollback` + `TAG=…:<v1-sha>`): decrypts v1's encrypted file!
 *    - Wrong age key: fails closed with zero plaintext output.
 *    - Plain value injected in `.env.production`: fails closed naming the variable, never its value.
 *    - Duplicate variable (`DATABASE_URL` on both sides): fails closed naming `DATABASE_URL`, never
 *      its value.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Docker daemon.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateAgeIdentity } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { GRAFANA_CLOUD } from "../addons/__fixtures__/plans";
import { IMAGES, LOCAL_TOOLS } from "../pins";
import { skipReason } from "./__fixtures__/sh";
import { decryptEncryptedEnvLines } from "./encrypted-env";
import { APP_ENV_FILE, HERE, maskFileWrite } from "./env-files";
import { DEPLOY_SECRETS } from "./shared";

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping the encrypted-env sops container test: ${reason}`);
}

const RUN = randomBytes(3).toString("hex");
const IMAGE = `opscrew-enc-env-sops-${RUN}:v1`;
let builtImage = false;
let workDir: string | undefined;

function hostLinuxArch(): "amd64" | "arm64" {
  return process.arch === "arm64" ? "arm64" : "amd64";
}

afterAll(() => {
  if (builtImage) {
    spawnSync("docker", ["rmi", "-f", IMAGE], { stdio: "ignore" });
  }
  if (workDir !== undefined) {
    rmSync(workDir, { recursive: true, force: true });
  }
}, 60_000);

describe.skipIf(Boolean(reason))(
  "encrypted-env deploy script with real sops in Docker (T11609)",
  () => {
    it("runs the rendered decrypt-and-join script with real pinned sops for deploy, rollback, and fail-closed refusals", () => {
      const arch = hostLinuxArch();
      const asset = LOCAL_TOOLS.sops.assets[`linux-${arch}`];
      const dockerfile = [
        `FROM ${IMAGES.alpine.ref}`,
        "RUN apk add --no-cache bash git curl",
        `RUN curl -fsSL "${asset.url}" -o /usr/local/bin/sops \\`,
        `  && echo "${asset.sha256}  /usr/local/bin/sops" | sha256sum -c - \\`,
        "  && chmod 0755 /usr/local/bin/sops",
      ].join("\n");
      docker(["build", "-q", "-t", IMAGE, "-"], { input: `${dockerfile}\n` });
      builtImage = true;

      const base = testPlan();
      const plan = DeployPlanSchema.parse({
        ...base,
        environment: {
          ...base.environment,
          runner: "server",
          encryptedEnvFile: ".env.production",
        },
        observability: { ...base.observability, grafanaCloud: GRAFANA_CLOUD },
      });

      const runnerKey = generateAgeIdentity();
      const wrongKey = generateAgeIdentity();
      const v1Stripe = fakeSecret("stripe-live-key", "docker-v1");
      const v2Stripe = fakeSecret("stripe-live-key", "docker-v2");
      const dbUrl = `postgres://app:${fakeSecret("generic-password", "docker-db")}@db:5432/app`;
      const plainLeak = fakeSecret("stripe-live-key", "docker-plain-leak");

      workDir = mkdtempSync(join(tmpdir(), `opscrew-enc-sops-${RUN}-`));
      const scriptsDir = join(workDir, "scripts");
      mkdirSync(scriptsDir, { recursive: true });

      const deployScript = [
        "#!/bin/bash",
        "set -euo pipefail",
        "cd /work/repo",
        ...decryptEncryptedEnvLines(plan, {
          baseVar: DEPLOY_SECRETS.appEnv,
          rollback: { kind: "tag" },
          sopsDir: "/srv/runners/shop/.sops",
        }),
        "printf '%s\\n' \"$OPSCREW_APP_ENV\" > /work/app/app.env",
        ...maskFileWrite(plan, "app", [APP_ENV_FILE], "/work/app", HERE),
      ].join("\n");
      writeFileSync(join(scriptsDir, "deploy.sh"), `${deployScript}\n`, { mode: 0o755 });
      chmodSync(join(scriptsDir, "deploy.sh"), 0o755);

      const driver = [
        "#!/bin/bash",
        "set -euo pipefail",
        // Allow the non-root host test runner to read captured output files on Linux bind mounts.
        "trap 'chmod -R a+rX /work/out 2>/dev/null || true' EXIT",
        "mkdir -p /srv/runners/shop/.sops /work/repo /work/app /work/out",
        "cp /usr/local/bin/sops /srv/runners/shop/.sops/sops",
        "chmod 0755 /srv/runners/shop/.sops/sops",
        "printf '%s\\n' \"$RUNNER_IDENTITY\" > /srv/runners/shop/.sops/age.key",
        "chmod 0600 /srv/runners/shop/.sops/age.key",
        "cd /work/repo",
        "git init -q",
        'git config user.name "Test"',
        'git config user.email "test@example.com"',
        // Commit v1 encrypted .env.production with real pinned sops
        'printf \'STRIPE_SECRET_KEY=%s\\n\' "$V1_STRIPE" | /usr/local/bin/sops encrypt --input-type dotenv --output-type dotenv --filename-override .env.production --age "$RUNNER_RECIPIENT" > .env.production',
        "git add .env.production && git commit -q -m v1",
        'V1_SHA="$(git rev-parse HEAD)"',
        // Commit v2 encrypted .env.production
        'printf \'STRIPE_SECRET_KEY=%s\\n\' "$V2_STRIPE" | /usr/local/bin/sops encrypt --input-type dotenv --output-type dotenv --filename-override .env.production --age "$RUNNER_RECIPIENT" > .env.production',
        "git add .env.production && git commit -q -m v2",
        // 1. Normal deploy (verify mask.re stays owner-only 0600 in container-local /work/app)
        'MODE=deploy OPSCREW_APP_ENV="DATABASE_URL=$DB_URL" /scripts/deploy.sh',
        '[ "$(stat -c %a /work/app/mask.re)" = 600 ]',
        "cp /work/app/app.env /work/out/v2.app.env",
        "cp /work/app/mask.re /work/out/v2.mask.re",
        // 2. Rollback to v1 commit
        'MODE=rollback TAG="ghcr.io/acme/shop:$V1_SHA" OPSCREW_APP_ENV="DATABASE_URL=$DB_URL" /scripts/deploy.sh',
        "cp /work/app/app.env /work/out/v1.app.env",
        // 3. Wrong age key must fail closed
        "printf '%s\\n' \"$WRONG_IDENTITY\" > /srv/runners/shop/.sops/age.key",
        'if MODE=deploy OPSCREW_APP_ENV="DATABASE_URL=$DB_URL" /scripts/deploy.sh 2>/work/out/wrong.err; then echo "WRONG_KEY_PASSED" >&2; exit 1; fi',
        "printf '%s\\n' \"$RUNNER_IDENTITY\" > /srv/runners/shop/.sops/age.key",
        // 4. Duplicate variable must fail closed naming DATABASE_URL
        'printf \'DATABASE_URL=%s\\n\' "$DB_URL" | /usr/local/bin/sops encrypt --input-type dotenv --output-type dotenv --filename-override .env.production --age "$RUNNER_RECIPIENT" > .env.production',
        'if MODE=deploy OPSCREW_APP_ENV="DATABASE_URL=$DB_URL" /scripts/deploy.sh 2>/work/out/dup.err; then echo "DUP_PASSED" >&2; exit 1; fi',
        // 5. Plain value injected into encrypted file must fail closed naming LEAKED_SECRET
        "printf 'LEAKED_SECRET=%s\\n' \"$PLAIN_LEAK\" >> .env.production",
        'if MODE=deploy OPSCREW_APP_ENV="" /scripts/deploy.sh 2>/work/out/plain.err; then echo "PLAIN_PASSED" >&2; exit 1; fi',
        "echo ALL_CHECKS_OK",
      ].join("\n");
      writeFileSync(join(scriptsDir, "driver.sh"), `${driver}\n`, { mode: 0o755 });
      chmodSync(join(scriptsDir, "driver.sh"), 0o755);

      const outDir = join(workDir, "out");
      mkdirSync(outDir, { recursive: true });
      const run = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${scriptsDir}:/scripts:ro`,
          "-v",
          `${outDir}:/work/out`,
          "-e",
          `RUNNER_IDENTITY=${runnerKey.identity}`,
          "-e",
          `RUNNER_RECIPIENT=${runnerKey.recipient}`,
          "-e",
          `WRONG_IDENTITY=${wrongKey.identity}`,
          "-e",
          `V1_STRIPE=${v1Stripe}`,
          "-e",
          `V2_STRIPE=${v2Stripe}`,
          "-e",
          `DB_URL=${dbUrl}`,
          "-e",
          `PLAIN_LEAK=${plainLeak}`,
          IMAGE,
          "/scripts/driver.sh",
        ],
        { encoding: "utf8", timeout: 120_000 },
      );
      const combined = `${run.stdout}${run.stderr}`;
      expect(run.status, combined).toBe(0);
      expect(run.stdout).toContain("ALL_CHECKS_OK");
      // SC-11602: no decrypted value or private key in container logs
      for (const secret of [
        v1Stripe,
        v2Stripe,
        dbUrl,
        plainLeak,
        runnerKey.identity,
        wrongKey.identity,
      ]) {
        expect(combined).not.toContain(secret);
      }

      const v2Env = readFileSync(join(outDir, "v2.app.env"), "utf8");
      expect(v2Env).toContain(`DATABASE_URL=${dbUrl}`);
      expect(v2Env).toContain(`STRIPE_SECRET_KEY=${v2Stripe}`);
      expect(v2Env).not.toContain(v1Stripe);

      const v2Mask = readFileSync(join(outDir, "v2.mask.re"), "utf8");
      expect(v2Mask).toContain(v2Stripe);
      expect(v2Mask).toContain(dbUrl);

      const v1Env = readFileSync(join(outDir, "v1.app.env"), "utf8");
      expect(v1Env).toContain(`STRIPE_SECRET_KEY=${v1Stripe}`);
      expect(v1Env).not.toContain(v2Stripe);

      const wrongErr = readFileSync(join(outDir, "wrong.err"), "utf8");
      expect(wrongErr).toContain("sops updatekeys .env.production");
      expect(wrongErr).not.toContain(v2Stripe);

      const dupErr = readFileSync(join(outDir, "dup.err"), "utf8");
      expect(dupErr).toContain("DATABASE_URL");
      expect(dupErr).not.toContain(dbUrl);

      const plainErr = readFileSync(join(outDir, "plain.err"), "utf8");
      expect(plainErr).toContain("LEAKED_SECRET");
      expect(plainErr).not.toContain(plainLeak);
    }, 120_000);
  },
);
