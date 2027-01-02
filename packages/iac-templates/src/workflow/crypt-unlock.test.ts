// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
/**
 * Feature 081 (T8109): the deploy workflow's unlock step before the switch, YAML secret-placement
 * checks, self-hosted runner variant, real POSIX `sh` execution against a stub `ssh` binary, and
 * byte-for-byte parity for unencrypted plans (SC-8106).
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { DATA_KEY_ENV_VAR, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { CRYPT_UNLOCK_STEP_ID, cryptUnlockScript } from "./crypt-unlock";
import { deploySecretNamesFor, renderWorkflow, renderWorkflowFiles } from "./index";
import { serverSteps } from "./pipeline-shell";
import { deploySecretName } from "./shared";

const runner = new NodeCommandRunner();

function encryptedPlan(overrides: Record<string, unknown> = {}) {
  const base = withServices(
    [
      { name: "db", kind: "postgres" },
      { name: "search", kind: "opensearch" },
    ],
    {
      dataEncryption: { backing: "file", sizeGb: 20 },
      ...overrides,
    },
    { provider: "hetzner", domain: "shop.example.com" },
  );
  return DeployPlanSchema.parse(base);
}

interface WorkflowJob {
  steps?: Array<{
    id?: string;
    name?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    run?: string;
  }>;
}

/** In the line that takes `compose.yaml` over from root. */
const TAKE_OVER = /cp compose\.yaml compose\.yaml\.new/;

describe("deploy workflow unlock step (081, T8109)", () => {
  it("places one unlock step before start with only the data key secret and SSH connection env, never anywhere else in the YAML", () => {
    const plan = encryptedPlan();
    const secretName = deploySecretName(plan, DATA_KEY_ENV_VAR);
    const files = renderWorkflowFiles(plan, testContext());
    const yamlText = files[0].content;
    const doc = parse(yamlText) as { jobs: Record<string, WorkflowJob> };

    // Secret name appears in deploySecretNamesFor.
    expect(deploySecretNamesFor(plan)).toContain(DATA_KEY_ENV_VAR);

    // Exactly ONE occurrence of the data key secret across the entire workflow and all step scripts.
    const matches = yamlText.match(new RegExp(`secrets\\.${secretName}\\b`, "g")) ?? [];
    expect(matches).toHaveLength(1);
    for (const scriptFile of files.slice(1)) {
      expect(scriptFile.content).not.toContain(secretName);
      expect(scriptFile.content).not.toContain(DATA_KEY_ENV_VAR);
    }

    const steps = doc.jobs.deploy?.steps ?? [];
    const unlockIndex = steps.findIndex((s) => s.id === CRYPT_UNLOCK_STEP_ID);
    const uploadIndex = steps.findIndex((s) => s.name?.startsWith("Upload"));
    const startIndex = steps.findIndex((s) => s.id === "start");
    expect(unlockIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(unlockIndex);
    expect(startIndex).toBeGreaterThan(uploadIndex);

    const unlockStep = steps[unlockIndex];
    expect(unlockStep?.env?.KEY).toBe(`\${{ secrets.${secretName} }}`);
    expect(unlockStep?.with).toBeUndefined();
    expect(unlockStep?.run).toContain(
      `printf '%s\\n' "$KEY" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" "sudo -n ${UNLOCK_SCRIPT} shop deploy"`,
    );
    expect(unlockStep?.run).not.toContain(secretName);
    expect(unlockStep?.run).not.toContain("GITHUB_ENV");
    expect(unlockStep?.run).not.toContain("GITHUB_OUTPUT");
  });

  it("pipes directly to sudo -n without SSH on a server deployed by its own self-hosted runner (Design 8)", () => {
    const plan = encryptedPlan({
      environment: { runner: "server" },
    });
    const secretName = deploySecretName(plan, DATA_KEY_ENV_VAR);
    const yamlText = renderWorkflow(plan, testContext()).content;
    const doc = parse(yamlText) as { jobs: Record<string, WorkflowJob> };

    const steps = doc.jobs.deploy?.steps ?? [];
    const unlockStep = steps.find((s) => s.id === CRYPT_UNLOCK_STEP_ID);
    expect(unlockStep).toBeDefined();
    expect(unlockStep?.env).toEqual({ KEY: `\${{ secrets.${secretName} }}` });
    expect(unlockStep?.run).toContain(
      `printf '%s\\n' "$KEY" | sudo -n ${UNLOCK_SCRIPT} shop deploy`,
    );
    expect(unlockStep?.run).not.toContain("ssh ");
    expect(yamlText.match(new RegExp(`secrets\\.${secretName}\\b`, "g"))).toHaveLength(1);
  });

  it("takes compose.yaml over from the move, after its checks and the upload, right before the files (#536, #789)", async () => {
    for (const environment of [undefined, { runner: "server" }]) {
      const upload = (plan: DeployPlan) => {
        const doc = parse(workflowWithScripts(plan, testContext()).content) as {
          jobs: Record<string, WorkflowJob>;
        };
        return doc.jobs.deploy?.steps?.find((s) => s.id === "upload")?.run?.split("\n") ?? [];
      };
      const plan = encryptedPlan(environment === undefined ? {} : { environment });
      const lines = upload(plan);
      const at = lines.findIndex((line) => TAKE_OVER.test(line));
      expect(at).toBeGreaterThan(lines.findIndex((line) => line.includes("/.controllers/paused")));
      expect(at).toBeGreaterThan(lines.findIndex((line) => line.includes("/.snapshots/.held")));
      expect(at).toBeGreaterThan(lines.findLastIndex((line) => /^(?:scp|cp) -r /.test(line)));
      const from = lines.findLastIndex((line, i) => i < at && line.includes("<<'PLACE'"));
      expect(from).toBeGreaterThan(-1);
      expect(at).toBeLessThan(lines.findIndex((line) => line.includes('mv -f "$up/')));
      expect(upload({ ...plan, dataEncryption: undefined }).join("\n")).not.toMatch(TAKE_OVER);

      const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-upload-"));
      try {
        const root = dir.replaceAll("\\", "/");
        const file = join(dir, "compose.yaml");
        writeFileSync(join(dir, "ssh"), '#!/bin/sh\nfor last do :; done\nexec sh -c "$last"\n');
        chmodSync(join(dir, "ssh"), 0o755);
        const line = lines
          .slice(from, lines.indexOf("PLACE", from) + 1)
          .join("\n")
          .replaceAll("/srv/apps/shop", root);
        const run = () =>
          runner.run(
            "bash",
            [
              "-c",
              `set -euo pipefail; ssh_opts=(); HOST=x; dir=${root}; mkdir -p ${root}/.upload; upload_failed() { exit 1; }\n${line}`,
            ],
            {
              env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
            },
          );
        // A first deploy.
        expect((await run()).exitCode).toBe(0);
        expect(existsSync(file)).toBe(false);
        // Not writable, as root's is for the deploy user, whose folder it is in.
        writeFileSync(file, "services: {}\n");
        chmodSync(file, 0o444);
        const inode = statSync(file).ino;
        const ran = await run();
        expect(ran.exitCode, ran.stderr).toBe(0);
        expect(readFileSync(file, "utf8")).toBe("services: {}\n");
        if (process.platform === "linux" && process.getuid?.() !== 0) {
          expect(statSync(file).ino).not.toBe(inode);
        }
        expect(existsSync(`${file}.new`)).toBe(false);

        // No record of a move out that a deploy can go by: a cut one, a move in's.
        const record = join(dir, ".crypt-move");
        for (const text of [
          "",
          "opscrew-crypt-move 1 out swi",
          "opscrew-crypt-move 1 in switched\n",
        ]) {
          writeFileSync(record, text);
          const { ino } = statSync(file);
          expect((await run()).exitCode, text).toBe(0);
          if (process.platform === "linux" && process.getuid?.() !== 0) {
            expect(statSync(file).ino, text).not.toBe(ino);
          }
        }
        // During a move out: the plain file stays, whoever's it is by now.
        for (const phase of ["copying", "switching", "switched"]) {
          writeFileSync(record, `opscrew-crypt-move 1 out ${phase}\ndata/db\n`);
          for (const mode of [0o444, 0o644]) {
            chmodSync(file, mode);
            const { ino } = statSync(file);
            const stopped = await run();
            expect(stopped.exitCode, phase).toBe(1);
            expect(stopped.stderr).toContain("being moved out of the encrypted volume");
            expect(statSync(file).ino).toBe(ino);
          }
        }
        // One that hasn't switched yet: the app is still on the volume, and the deploy goes on.
        chmodSync(file, 0o644);
        writeFileSync(file, "- /srv/crypt/shop/data/db:/data\n");
        expect((await run()).exitCode).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("takes it over in the other Git hosts' pipelines too (#536)", () => {
    for (const onServer of [false, true]) {
      const lines = (plan: DeployPlan) =>
        serverSteps(plan, testContext(), {
          onServer,
          registryUser: "U",
          registryToken: "T",
          files: true,
        })
          .toServer({ guards: [], checks: [], pulled: [], args: "x", report: "r" })
          .join("\n");
      const plan = encryptedPlan();
      const text = lines(plan);
      expect(text).toMatch(TAKE_OVER);
      expect(text.search(TAKE_OVER)).toBeGreaterThan(text.search(/^(?:scp .*|cp )-r /m));
      expect(lines({ ...plan, dataEncryption: undefined })).not.toMatch(TAKE_OVER);
    }
  });

  it("prepares encrypted data and volume folders inside /srv/crypt/<app> in the start script", () => {
    const plan = encryptedPlan();
    const files = renderWorkflowFiles(plan, testContext());
    const combined = files.map((f) => f.content).join("\n");
    expect(combined).toContain("/srv/crypt/shop/data/db");
    expect(combined).toContain("/srv/crypt/shop/volumes/search_data");
  });

  it("stops before the upload while the encrypted folders are empty and the old ones hold data (#536)", async () => {
    const files = renderWorkflowFiles(encryptedPlan(), testContext());
    const doc = parse(files[0].content) as { jobs: Record<string, WorkflowJob> };
    const steps = doc.jobs.deploy?.steps ?? [];
    const at = steps.findIndex((s) => s.name === "Check that the app's data is in the volume");
    expect(at).toBe(steps.findIndex((s) => s.id === CRYPT_UNLOCK_STEP_ID) + 1);
    expect(at).toBeLessThan(steps.findIndex((s) => s.name?.startsWith("Upload")));
    const run = steps[at]?.run ?? "";
    const script = run.slice(run.indexOf("\n", run.indexOf("<<'REMOTE'")) + 1);

    const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-unmoved-"));
    try {
      const root = dir.replaceAll("\\", "/");
      const put = (path: string, text = "x") => {
        mkdirSync(join(dir, path, ".."), { recursive: true });
        writeFileSync(join(dir, path), text);
      };
      // `docker run` runs the check here, on the folders it would mount. A volume is a folder.
      put(
        "bin/docker",
        [
          "#!/bin/sh",
          `if [ "$1" = volume ]; then [ -d "${root}/volumes/$3" ]; exit; fi`,
          'plain="" inside="" found=""',
          "for a do",
          "  shift",
          '  case "$a" in',
          '    *:/plain:ro) plain="${a%:/plain:ro}" ;;',
          '    *:/encrypted:ro) inside="${a%:/encrypted:ro}" ;;',
          "    -c) found=1; break ;;",
          "  esac",
          "done",
          '[ -n "$found" ] || exit 9',
          `case "$plain" in /*|?:/*) ;; *) plain="${root}/volumes/$plain" ;; esac`,
          'body="$(printf "%s" "$1" | sed -e "s#/plain#$plain#g" -e "s#/encrypted#$inside#g")"',
          "shift",
          'exec sh -c "$body" "$@"',
          "",
        ].join("\n"),
      );
      chmodSync(join(dir, "bin/docker"), 0o755);
      put("check.sh", script.replace(/REMOTE\s*$/, "").replaceAll("/srv/", `${root}/srv/`));
      const deploy = () =>
        runner.run("sh", [join(dir, "check.sh")], {
          env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}` },
        });

      // A new environment: nothing on the server's disk.
      mkdirSync(join(dir, "srv/crypt/shop/data/db"), { recursive: true });
      expect((await deploy()).exitCode).toBe(0);

      // The database wasn't moved, then neither was a volume.
      put("srv/data/shop/db/rows");
      const database = await deploy();
      expect(database.exitCode).not.toBe(0);
      expect(database.stdout).toContain("::error::");
      expect(database.stdout).toContain("/srv/data/shop/db");
      expect(database.stdout).toContain("opscrew provision");
      expect(database.stdout).not.toContain("shop_search_data");
      put("volumes/shop_search_data/index");
      expect((await deploy()).stdout).toContain("shop_search_data");

      put("srv/crypt/shop/data/db/rows");
      put("srv/crypt/shop/volumes/search_data/index");
      const compose = (side: "disk" | "volume") =>
        put(
          "srv/apps/shop/compose.yaml",
          `volumes: [${side === "disk" ? "/srv/data/shop/db" : "/srv/crypt/shop/data/db"}:/data]\n`,
        );
      const marked = (state: string, ...keys: string[]) =>
        put("srv/apps/shop/.crypt-move", [`opscrew-crypt-move 1 ${state}`, ...keys, ""].join("\n"));
      const both = ["data/db", "volumes/search_data"];

      // Both places hold data and no move is unfinished: only an app that already runs on the
      // encrypted copy goes on with it.
      compose("volume");
      const running = await deploy();
      expect(running.exitCode, running.stdout + running.stderr).toBe(0);
      compose("disk");
      expect((await deploy()).exitCode).not.toBe(0);

      // An interrupted move says which copy is whole.
      for (const [state, side, goesOn] of [
        ["in copying", "disk", false],
        ["in copying", "volume", false],
        ["in switching", "disk", false],
        ["in switching", "volume", true],
        ["in switched", "volume", true],
        ["in switched", "disk", false],
        ["out copying", "volume", true],
        ["out switching", "volume", true],
        ["out switching", "disk", false],
        ["out switched", "disk", false],
      ] as const) {
        compose(side);
        marked(state, ...both);
        const ran = await deploy();
        expect(ran.exitCode === 0, `${state}, on the ${side}: ${ran.stdout}`).toBe(goesOn);
        if (!goesOn) expect(ran.stdout).toContain("opscrew provision");
      }
      // Moved out: also when nothing is left to look at in the volume.
      marked("out switched");
      expect((await deploy()).stdout).toContain("moved out");
      // A damaged record says nothing: the folders decide, as without one.
      for (const damaged of ["in cop", "in switching now"]) {
        marked(damaged, ...both);
        compose("volume");
        expect((await deploy()).exitCode, damaged).toBe(0);
        compose("disk");
        expect((await deploy()).exitCode, damaged).not.toBe(0);
      }
      // A newer version's is none this workflow may guess about.
      compose("volume");
      put("srv/apps/shop/.crypt-move", ["opscrew-crypt-move 2 in x", ...both, ""].join("\n"));
      expect((await deploy()).exitCode).not.toBe(0);
      // A move of the snapshots alone says nothing about the app's data.
      compose("volume");
      marked("in copying", "snapshots");
      expect((await deploy()).exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("goes on through the hold of the app's own encryption, and ends it (#536)", async () => {
    const files = renderWorkflowFiles(encryptedPlan(), testContext());
    const lines = files.flatMap(({ content }) => content.split("\n")).map((line) => line.trim());
    const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-hold-"));
    const held = join(dir, ".snapshots/.held");
    const run = async (script: string, text: string) => {
      mkdirSync(join(dir, ".snapshots"), { recursive: true });
      writeFileSync(held, text);
      return runner.run("sh", ["-c", script], { cwd: dir });
    };
    try {
      const checks = lines.filter((line) => line.startsWith("if [ -f .snapshots/.held ]"));
      expect(checks.length).toBeGreaterThan(0);
      for (const check of new Set(checks)) {
        expect((await run(check, "encryption 1\n")).exitCode, check).toBe(0);
        expect((await run(check, "encryption 1\n")).stdout, check).toBe("");
        const restore = await run(check, "");
        expect(restore.stdout + restore.stderr, check).not.toBe("");
      }
      // Every probe before the upload, too.
      const probes = lines.filter((line) => /then echo held /.test(line));
      expect(probes.length).toBeGreaterThan(0);
      for (const probe of probes) expect(probe).toContain('! grep -q "^encryption "');

      const ends = [
        ...new Set(lines.filter((line) => line.startsWith('if grep -q "^encryption "'))),
      ];
      expect(ends).toHaveLength(1);
      // The deploy's last act: a run that fails before it leaves the hold.
      const at = lines.indexOf(ends[0] ?? "");
      const last = lines.indexOf("echo finished > .start.outcome", at);
      // Only an app closed for maintenance does something in between: it stops again.
      expect(lines[at + 1]).toBe("if [ -f .maintenance ]; then");
      expect(lines[last - 1]).toBe("fi");
      const between = lines.slice(at + 1, last).join("\n");
      expect(between).toContain("docker compose stop app");
      expect(between).not.toMatch(/compose (up|start|restart|run)|kamal-proxy (deploy|resume)/);
      await run(ends[0] ?? "", "encryption 1\n");
      expect(existsSync(held)).toBe(false);
      await run(ends[0] ?? "", "promotion 1\n");
      expect(existsSync(held)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops a deploy of the plan without encryption while that hold is there (#536)", async () => {
    const plain = DeployPlanSchema.parse({ ...encryptedPlan(), dataEncryption: undefined });
    const lines = renderWorkflowFiles(plain, testContext())
      .flatMap(({ content }) => content.split("\n"))
      .map((line) => line.trim());
    // Only the encrypted plan's scripts let it pass.
    expect(lines.join("\n")).not.toContain('! grep -q "^encryption "');
    // Not snapshot.sh's checks, which only report the hold.
    const check =
      lines.find(
        (line) =>
          line.startsWith("if [ -f .snapshots/.held ]") &&
          line.includes("OpsCrew changed nothing on the server"),
      ) ?? "";
    const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-hold-"));
    try {
      mkdirSync(join(dir, ".snapshots"));
      writeFileSync(join(dir, ".snapshots/.held"), "encryption 1\n");
      const ran = await runner.run("sh", ["-c", check], { cwd: dir });
      expect(ran.exitCode).toBe(1);
      expect(ran.stdout + ran.stderr).toContain("OpsCrew changed nothing on the server");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves unencrypted plans byte for byte unchanged (SC-8106)", () => {
    const plain = testPlan({ provider: "hetzner", domain: "shop.example.com" });
    expect(deploySecretNamesFor(plain)).not.toContain(DATA_KEY_ENV_VAR);
    const files = renderWorkflowFiles(plain, testContext());
    const combined = files.map((f) => f.content).join("\n");
    expect(combined).not.toContain(DATA_KEY_ENV_VAR);
    expect(combined).not.toContain(UNLOCK_SCRIPT);
    expect(combined).not.toContain("/srv/crypt/");
    expect(combined).not.toContain("Check that the app's data is in the volume");
  });

  it("executes under sh with a stub ssh for unlocked (0), already (0), wrong-key (2), and wrong-volume (3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-unlock-sh-"));
    try {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const stdinFile = join(dir, "stdin.txt");
      const argsFile = join(dir, "args.txt");
      const stubSsh = join(binDir, "ssh");
      writeFileSync(
        stubSsh,
        [
          "#!/bin/sh",
          `cat > "${stdinFile.replaceAll("\\", "/")}"`,
          `printf '%s\\n' "$*" > "${argsFile.replaceAll("\\", "/")}"`,
          'exit "${STUB_SSH_EXIT:-0}"',
          "",
        ].join("\n"),
      );
      chmodSync(stubSsh, 0o755);

      const script = [
        "#!/usr/bin/env bash",
        ...cryptUnlockScript("shop", {
          inPlace: false,
          prelude: ["ssh_opts=(-i /tmp/fake-key -o BatchMode=yes)"],
        }),
        "",
      ].join("\n");
      const scriptPath = join(dir, "unlock.sh");
      writeFileSync(scriptPath, script);

      const testKey = randomBytes(32).toString("base64");
      const runCase = (exitCode: number) =>
        runner.run("bash", [scriptPath], {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOST: "203.0.113.10",
            KEY: testKey,
            STUB_SSH_EXIT: String(exitCode),
          },
        });

      // 1. Unlocked / already unlocked (exit 0) -> continues, key arrived on stdin, never in args.
      const ok = await runCase(0);
      expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
      expect(readFileSync(stdinFile, "utf8").trim()).toBe(testKey);
      const argsText = readFileSync(argsFile, "utf8");
      expect(argsText).toContain(`sudo -n ${UNLOCK_SCRIPT} shop deploy`);
      expect(argsText).not.toContain(testKey);

      // 2. Wrong key (exit 2) -> fails with plain message naming wrong-key, never leaks key.
      const wrongKey = await runCase(2);
      expect(wrongKey.exitCode).toBe(2);
      expect(wrongKey.stdout + wrongKey.stderr).toContain(
        "The data is locked and the deploy couldn't unlock it: wrong-key",
      );
      expect(wrongKey.stdout + wrongKey.stderr).not.toContain(testKey);

      // 3. Wrong volume (exit 3) -> fails with plain message naming wrong-volume.
      const wrongVol = await runCase(3);
      expect(wrongVol.exitCode).toBe(3);
      expect(wrongVol.stdout + wrongVol.stderr).toContain(
        "The data is locked and the deploy couldn't unlock it: wrong-volume",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
