import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { canonicalJson } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  applySwarmPreviewsPlan,
  inspectSwarmPreviewsHost,
  planSwarmPreviewsInstall,
  planSwarmPreviewsRemove,
  SWARM_PREVIEW_HELPER_PATH,
  swarmPreviewCommand,
  swarmPreviewKeyLine,
  swarmPreviewsPlanHash,
} from "./swarm-previews";

const CLUSTER = "cluster1234567890";
const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const APP = "shop-preview";
const REPO = "acme/shop";
const TEST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestsOnlyDoNotUseInProd123456";

const RECIPE_FILES = {
  "settings.env": `APP=${APP}\nSTACK_PREFIX=opscrew-${APP}-pr-\nCAP=3\nLIFETIME_DAYS=7\n`,
  "template/swarm-stack.yaml": 'version: "3.8"\nservices:\n  app:\n    image: "@IMAGE@"\n',
  "template/site.caddy": "pr-@N@-@R@.preview.example.com {\n}\n",
};
const MANIFEST = `${"a".repeat(64)}  settings.env\n`;
const HELPER = "#!/bin/sh\necho opscrew-swarm-preview\n";
const GC_SVC = "[Unit]\nDescription=GC\n";
const GC_TMR = "[Timer]\nOnCalendar=hourly\n";
const EDGE_YAML = 'version: "3.8"\nservices:\n  caddy:\n    image: caddy:2.11.7-alpine\n';
const EDGE_CADDY = "{\n\tadmin off\n}\nimport /etc/caddy/sites/*.caddy\n";

function fakeRemote(
  handler?: (cmd: string, input?: string) => CommandResult,
  privilege: "root" | "sudo" | "none" = "root",
): {
  remote: RemoteExec;
  calls: { cmd: string; input?: string }[];
} {
  const calls: { cmd: string; input?: string }[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.50",
    async run(cmd, options) {
      calls.push({ cmd, ...(options?.input === undefined ? {} : { input: options.input }) });
      if (cmd.includes("opscrew:privilege") || cmd.includes("sudo-password")) {
        return { exitCode: 0, stdout: `${privilege}\n`, stderr: "" };
      }
      return handler?.(cmd, options?.input) ?? { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { remote, calls };
}

function makeInstallPlan(overrides: { sshUser?: string } = {}) {
  return planSwarmPreviewsInstall({
    app: APP,
    ...(overrides.sshUser === undefined ? {} : { sshUser: overrides.sshUser }),
    clusterId: CLUSTER,
    dataNodeId: NODE,
    repository: REPO,
    cap: 3,
    lifetimeDays: 7,
    memoryCapMb: 512,
    domain: "preview.example.com",
    publicKey: TEST_KEY,
    helperScript: HELPER,
    manifest: MANIFEST,
    recipeFiles: RECIPE_FILES,
    valueNames: ["STRIPE_KEY", "MODE"],
    gcServiceName: `opscrew-swarm-preview-gc-${APP}.service`,
    gcServiceUnit: GC_SVC,
    gcTimerName: `opscrew-swarm-preview-gc-${APP}.timer`,
    gcTimerUnit: GC_TMR,
    edgeStack: { stackYaml: EDGE_YAML, caddyfile: EDGE_CADDY },
  });
}

describe("Own Swarm previews host plan (Feature 113, T11312, ADR 0026 & ADR 0045)", () => {
  it("formats the forced-command path and restricted authorized_keys line", () => {
    expect(swarmPreviewCommand(APP)).toBe(`${SWARM_PREVIEW_HELPER_PATH} ${APP}`);
    expect(swarmPreviewKeyLine(`${TEST_KEY} laptop`, REPO, APP)).toBe(
      `restrict,command="${SWARM_PREVIEW_HELPER_PATH} ${APP}" ${TEST_KEY} opscrew-swarm-preview:${REPO}:${APP}`,
    );
  });

  it("produces deterministic plan hashes and keeps secret values out of the plan", () => {
    const planA = makeInstallPlan();
    const planB = makeInstallPlan();
    expect(swarmPreviewsPlanHash(planA)).toBe(swarmPreviewsPlanHash(planB));
    expect(planA.action).toBe("install");
    if (planA.action === "install") {
      expect(planA.stackPrefix).toBe(`opscrew-${APP}-pr-`);
      expect(planA.valueNames).toEqual(["MODE", "STRIPE_KEY"]);
      expect(planA.deleteData).toBe(true);
    }
  });

  it("refuses unsafe recipe paths, duplicate value names, and out-of-prefix removal stacks", () => {
    expect(() =>
      planSwarmPreviewsInstall({
        app: APP,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        repository: REPO,
        cap: 3,
        lifetimeDays: 7,
        memoryCapMb: 512,
        domain: "preview.example.com",
        publicKey: TEST_KEY,
        helperScript: HELPER,
        manifest: MANIFEST,
        recipeFiles: { ...RECIPE_FILES, "../evil": "x" },
        valueNames: [],
        gcServiceName: `opscrew-swarm-preview-gc-${APP}.service`,
        gcServiceUnit: GC_SVC,
        gcTimerName: `opscrew-swarm-preview-gc-${APP}.timer`,
        gcTimerUnit: GC_TMR,
      }),
    ).toThrow(/file name/);

    expect(() =>
      planSwarmPreviewsRemove({
        app: APP,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        activePreviewStacks: ["opscrew-shop"],
      }),
    ).toThrow(/out-of-prefix/);
  });

  it("enforces approvedHash, allowDestroy, confirmApp, file digests, and value key match before touching remote", async () => {
    const plan = makeInstallPlan();
    const hash = swarmPreviewsPlanHash(plan);
    const { remote, calls } = fakeRemote();
    const files = {
      helperScript: HELPER,
      manifest: MANIFEST,
      recipeFiles: RECIPE_FILES,
      gcServiceUnit: GC_SVC,
      gcTimerUnit: GC_TMR,
      edgeStack: { stackYaml: EDGE_YAML, caddyfile: EDGE_CADDY },
    };
    const secret = fakeSecret("stripe-live-key", "swarm-plan-test");
    const valuesEnv = `MODE=preview\nSTRIPE_KEY=${secret}\n`;

    // Wrong hash
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: "0".repeat(64),
        allowDestroy: true,
        confirmApp: APP,
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // Missing allowDestroy / wrong confirmApp
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: false,
        confirmApp: APP,
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmApp: "wrong-app",
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });

    // Tampered recipe file
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmApp: APP,
        files: { ...files, recipeFiles: { ...RECIPE_FILES, "settings.env": "TAMPERED=1\n" } },
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });

    // Mismatched value keys
    await expect(
      applySwarmPreviewsPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmApp: APP,
        files,
        valuesEnv: `MODE=preview\n`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Nothing touched remote for any refusal.
    expect(calls).toEqual([]);

    // Valid approved apply succeeds through root wrapper, deploys edge stack (B1), writes keys via getent (B2), and streams values strictly on stdin.
    await applySwarmPreviewsPlan(remote, plan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmApp: APP,
      files,
      valuesEnv,
    });
    const applyCall = calls.find((c) => c.input !== undefined);
    expect(applyCall).toBeDefined();
    expect(applyCall?.cmd).toContain(`active true ${CLUSTER} ${NODE}`);
    expect(applyCall?.cmd).toContain(SWARM_PREVIEW_HELPER_PATH);
    expect(applyCall?.cmd).toContain("getent passwd");
    expect(applyCall?.cmd).toContain('install -d -m 0700 -o "$SSH_USER"');
    expect(applyCall?.cmd).toContain(`opscrew-${APP}-preview-edge`);
    expect(applyCall?.cmd).toContain("docker stack deploy");
    expect(applyCall?.cmd).not.toContain(secret);
    expect(canonicalJson(plan)).not.toContain(secret);
    expect(applyCall?.input?.split("\n")[0]).toBe(
      Buffer.from(valuesEnv, "utf8").toString("base64"),
    );

    // Non-root sudo login wraps install in sudo -n, and no-root login is refused (B2).
    const sudoPlan = makeInstallPlan({ sshUser: "ubuntu" });
    const sudoHash = swarmPreviewsPlanHash(sudoPlan);
    const sudoFake = fakeRemote(undefined, "sudo");
    await applySwarmPreviewsPlan(sudoFake.remote, sudoPlan, {
      approvedHash: sudoHash,
      allowDestroy: true,
      confirmApp: APP,
      files,
      valuesEnv,
    });
    const sudoApply = sudoFake.calls.find((c) => c.input !== undefined);
    expect(sudoApply?.cmd.startsWith("sudo -n ")).toBe(true);
    expect(sudoApply?.cmd).toMatch(/SSH_USER=(?:'|'\\'')ubuntu(?:'|'\\'')/);

    const noRoot = fakeRemote(undefined, "none");
    await expect(
      applySwarmPreviewsPlan(noRoot.remote, sudoPlan, {
        approvedHash: sudoHash,
        allowDestroy: true,
        confirmApp: APP,
        files,
        valuesEnv,
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("removes forced-command key first, GC timer, preview stacks + volumes, edge stack, and edge network on remove (B6)", async () => {
    const plan = planSwarmPreviewsRemove({
      app: APP,
      sshUser: "ubuntu",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      activePreviewStacks: [`opscrew-${APP}-pr-42`, `opscrew-${APP}-pr-7`],
    });
    const hash = swarmPreviewsPlanHash(plan);
    const { remote, calls } = fakeRemote(undefined, "sudo");
    await applySwarmPreviewsPlan(remote, plan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmApp: APP,
    });
    const removeCall = calls.find((c) => c.cmd.includes("docker stack rm"));
    expect(removeCall).toBeDefined();
    const cmd = removeCall?.cmd ?? "";
    expect(cmd.startsWith("sudo -n ")).toBe(true);
    expect(cmd).toContain(`active true ${CLUSTER} ${NODE}`);
    expect(cmd).toContain("getent passwd");
    // Key removal appears before stack removal.
    expect(cmd.indexOf("authorized_keys")).toBeLessThan(cmd.indexOf("docker stack rm"));
    expect(cmd).toContain(`opscrew-${APP}-pr-`);
    expect(cmd).toContain("docker volume rm");
    expect(cmd).toContain(`opscrew-${APP}-preview-edge`);
    expect(cmd).toContain("docker network rm");
    expect(cmd).toContain(`opscrew-swarm-preview-gc-${APP}.timer`);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the recipe and says what is left while Docker still uses a preview's volume (real sh)",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "opscrew-swarm-previews-"));
      const recipe = join(root, "srv/apps", APP, "previews");
      mkdirSync(join(recipe, "template"), { recursive: true });
      writeFileSync(
        join(recipe, "template", "swarm-stack.yaml"),
        "services:\n  app:\n    stop_grace_period: 35s\n",
      );
      const bin = join(root, "bin");
      mkdirSync(bin);
      // A preview that runs, one whose stack is gone, and stacks and volumes of someone else, two of
      // them under a preview's name: the stack, its volume or service, and its preview label.
      const others = [
        `opscrew-${APP}-pr-0 other-0 ${APP}`,
        `opscrew-${APP}-pr-8 other-8 -`,
        "opscrew-shop other-shop -",
      ];
      const volumes = [`opscrew-${APP}-pr-42 data-42 ${APP}`, `opscrew-${APP}-pr-7 data-7 ${APP}`];
      const services = [
        `opscrew-${APP}-pr-42 app-42 ${APP}`,
        `opscrew-${APP}-pr-9 app-9 ${APP}`,
        `opscrew-${APP}-pr-9 mine-9 shop`,
      ];
      writeFileSync(join(root, "volumes"), `${[...volumes, ...others].join("\n")}\n`);
      writeFileSync(join(root, "services"), `${services.join("\n")}\n`);
      writeFileSync(join(root, "slept"), "0");
      const stubs = {
        docker: `if [ "$1 $2" = "$(cat "${root}/fails" 2>/dev/null)" ]; then exit 1; fi
case "$1 $2" in
  "info --format") case "$3" in *LocalNodeState*) echo "active true ${CLUSTER} ${NODE}" ;; *) echo true ;; esac ;;
  "stack ls") printf '%s\\n' opscrew-shop opscrew-${APP}-pr-42 opscrew-${APP}-pr-9 opscrew-${APP}-preview-edge ;;
  "stack rm") echo "$3" >> "${root}/removed" ;;
  "ps -aq") case "$*" in *-pr-42) if [ "$(cat "${root}/slept")" -lt 40 ]; then echo app; fi ;; esac ;;
  "volume ls" | "service ls")
    ns= app=
    for one in "$@"; do
      case "$one" in
        --format) cut -d ' ' -f 1 "${root}/$1s"; exit ;;
        label=com.docker.stack.namespace=*) ns="\${one##*=}" ;;
        label=dev.opscrew.preview=*) app="\${one##*=}" ;;
      esac
    done
    awk -v ns="$ns" -v app="$app" '$1 == ns && (app == "" || $3 == app) { print $2 }' "${root}/$1s" ;;
  "volume rm")
    if [ -e "${root}/used" ]; then exit 1; fi
    shift 2
    for v in "$@"; do grep -v " $v " "${root}/volumes" > "${root}/new"; mv "${root}/new" "${root}/volumes"; done ;;
esac`,
        sleep: `echo $(($(cat "${root}/slept") + $1)) > "${root}/slept.new"; mv "${root}/slept.new" "${root}/slept"`,
        date: `cat "${root}/slept"`,
        getent: "exit 2",
        systemctl: "exit 0",
      };
      for (const [name, body] of Object.entries(stubs)) {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      const plan = planSwarmPreviewsRemove({
        app: APP,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        activePreviewStacks: [`opscrew-${APP}-pr-42`],
      });
      const { remote } = fakeRemote((cmd) => {
        const ran = spawnSync(
          "sh",
          ["-c", cmd.replaceAll("/srv/apps", `${root}/srv/apps`).replaceAll("/etc/", `${root}/`)],
          { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } },
        );
        return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
      });
      const remove = () =>
        applySwarmPreviewsPlan(remote, plan, {
          approvedHash: swarmPreviewsPlanHash(plan),
          allowDestroy: true,
          confirmApp: APP,
        });
      try {
        // What the plan names is what goes: a preview by its label, not by its name.
        expect(await inspectSwarmPreviewsHost(remote, APP)).toMatchObject({
          previewStacks: [`opscrew-${APP}-pr-42`],
          otherStacks: ["opscrew-shop", `opscrew-${APP}-pr-9`],
        });
        for (const list of ["stack ls", "service ls"]) {
          writeFileSync(join(root, "fails"), list);
          await expect(inspectSwarmPreviewsHost(remote, APP), list).rejects.toMatchObject({
            code: "COMMAND_FAILED",
          });
        }
        rmSync(join(root, "fails"));

        writeFileSync(join(root, "used"), "");
        await expect(remove()).rejects.toMatchObject({
          code: "COMMAND_FAILED",
          message: expect.stringContaining(
            `volumes of opscrew-${APP}-pr-42, opscrew-${APP}-pr-7, so not all`,
          ),
        });
        expect(existsSync(recipe)).toBe(true);
        // The containers had their whole stop grace.
        expect(Number(readFileSync(join(root, "slept"), "utf8"))).toBeGreaterThan(35);

        // Nothing goes on a list that Docker doesn't give.
        rmSync(join(root, "used"));
        const before = readFileSync(join(root, "removed"), "utf8");
        for (const list of ["stack ls", "volume ls", "service ls"]) {
          writeFileSync(join(root, "fails"), list);
          await expect(remove(), list).rejects.toMatchObject({ code: "COMMAND_FAILED" });
        }
        rmSync(join(root, "fails"));
        expect(readFileSync(join(root, "removed"), "utf8")).toBe(before);
        expect(existsSync(recipe)).toBe(true);

        // What only has a preview's name stays, and is named.
        expect(await remove()).toEqual({
          kept: [`opscrew-${APP}-pr-8`, `opscrew-${APP}-pr-9`],
        });
        expect(readFileSync(join(root, "volumes"), "utf8")).toBe(`${others.join("\n")}\n`);
        expect(existsSync(recipe)).toBe(false);
        const removed = readFileSync(join(root, "removed"), "utf8").trim().split("\n");
        expect(new Set(removed)).toEqual(
          new Set([`opscrew-${APP}-pr-42`, `opscrew-${APP}-pr-7`, `opscrew-${APP}-preview-edge`]),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("inspectSwarmPreviewsHost separates preview stacks and edge stack from non-preview stacks and returns digests (L1)", async () => {
    const hSha = "1".repeat(64);
    const mSha = "2".repeat(64);
    const sSha = "3".repeat(64);
    const tSha = "4".repeat(64);
    const eSha = "5".repeat(64);
    const cSha = "6".repeat(64);
    const { remote } = fakeRemote(() => ({
      exitCode: 0,
      stdout: [
        "---SWARM---",
        `active true ${CLUSTER} ${NODE}`,
        "---STACKS---",
        "opscrew-shop",
        `opscrew-${APP}-preview-edge`,
        `opscrew-${APP}-pr-12`,
        `opscrew-${APP}-pr-3`,
        `opscrew-${APP}-pr-5`,
        "opscrew-other-pr-1",
        // The Swarm runs something under that name that isn't the app's preview.
        "---FOREIGN---",
        `opscrew-${APP}-pr-5`,
        "---FILES---",
        "HELPER=1",
        "MANIFEST=1",
        "GC_TIMER=1",
        "EDGE_NET=1",
        "KEY_LINE=1",
        `HELPER_SHA=${hSha}`,
        `MANIFEST_SHA=${mSha}`,
        `GC_SVC_SHA=${sSha}`,
        `GC_TMR_SHA=${tSha}`,
        `EDGE_STACK_SHA=${eSha}`,
        `EDGE_CADDY_SHA=${cSha}`,
      ].join("\n"),
      stderr: "",
    }));
    const facts = await inspectSwarmPreviewsHost(remote, APP, { sshUser: "ubuntu" });
    expect(facts).toEqual({
      active: true,
      controlAvailable: true,
      clusterId: CLUSTER,
      nodeId: NODE,
      previewStacks: [`opscrew-${APP}-pr-12`, `opscrew-${APP}-pr-3`],
      otherStacks: ["opscrew-other-pr-1", "opscrew-shop", `opscrew-${APP}-pr-5`],
      hasHelper: true,
      hasManifest: true,
      hasGcTimer: true,
      hasEdgeStack: true,
      hasEdgeNetwork: true,
      hasKeyLine: true,
      helperSha256: hSha,
      manifestSha256: mSha,
      gcServiceSha256: sSha,
      gcTimerSha256: tSha,
      edgeStackSha256: eSha,
      edgeCaddyfileSha256: cSha,
    });
  });
});
