// A deploy on this computer that finds the app held by a credential rotation (025, T2507).
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import type { LocalDocker } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { runProvision } from "../provision";
import { keepPendingRotation, pendingRotationFile } from "../rotate/values-pending";
import { FakeComputer, localPlan, localProject } from "./__fixtures__/computer";
import { heldByRotation } from "./apply";
import { appFolder } from "./services";

const HASH = "c".repeat(64);
const HELD = "OpsCrew changed nothing on the server: a credential rotation holds the app";

describe("applyLocal's build on this computer", () => {
  it("passes a variable marked as a build argument with --build-arg, as a client-exposed one", async () => {
    const computer = new FakeComputer();
    const base = localPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "NEXT_PUBLIC_SITE", secret: false, source: "user" },
          { name: "PLUGINS", secret: false, source: "user", buildArg: true },
        ],
      },
    });
    const { deps, root } = await localProject(plan, computer);
    await writeFile(join(root, "Dockerfile"), "FROM node:22-alpine\n");
    await writeFile(
      join(root, "production.env"),
      "NEXT_PUBLIC_SITE=https://shop.example.com\nPLUGINS=alpha@1a2b3c4,beta@5d6e7f8\n",
    );
    deps.env.OPSCREW_APP_ENV_FILE = "production.env";
    await runProvision(deps, { services: { localhost: computer.services() } });
    const build = computer.scripts.find((s) => s.script.includes("docker build"))?.script ?? "";
    expect(build).toContain("--build-arg 'NEXT_PUBLIC_SITE=https://shop.example.com'");
    expect(build).toContain("--build-arg 'PLUGINS=alpha@1a2b3c4,beta@5d6e7f8'");
    expect(build).not.toContain("--secret");
    const appEnv = await readFile(join(appFolder(deps.paths, plan), "app.env"), "utf8");
    expect(appEnv).not.toContain("PLUGINS");
  });

  it("passes a variable marked as a build secret as a BuildKit secret read from the script's environment, never with --build-arg", async () => {
    const computer = new FakeComputer();
    const base = localPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "COMPOSER_AUTH", secret: true, source: "user", buildSecret: true },
        ],
      },
    });
    const token = fakeSecret("github-token", "composer");
    const auth = JSON.stringify({ "github-oauth": { "github.com": token } });
    const { deps, root } = await localProject(plan, computer);
    await writeFile(join(root, "Dockerfile"), "FROM php:8.4-fpm-alpine\n");
    await writeFile(join(root, "production.env"), `COMPOSER_AUTH='${auth}'\n`);
    deps.env.OPSCREW_APP_ENV_FILE = "production.env";
    await runProvision(deps, { services: { localhost: computer.services() } });
    const build = computer.scripts.find((s) => s.script.includes("docker build"))?.script ?? "";
    const command = build.split("\n").find((line) => line.includes("docker build")) ?? "";
    expect(command).toContain("--secret 'id=COMPOSER_AUTH,env=COMPOSER_AUTH'");
    expect(command).not.toContain("--build-arg");
    // The value is only in the script's own environment, which reaches the shell on its stdin.
    expect(command).not.toContain(token);
    expect(build.split("\n").filter((line) => line.includes(token))).toEqual([
      `export COMPOSER_AUTH='${auth}'`,
    ]);
    const appEnv = await readFile(join(appFolder(deps.paths, plan), "app.env"), "utf8");
    expect(appEnv).not.toContain("COMPOSER_AUTH");
    expect(appEnv).not.toContain(token);
    expect(deps.reporter.text()).not.toContain(token);
  });
});

describe("applyLocal's failed build", () => {
  it("is redacted before its last lines are taken, a private key over several lines too", async () => {
    const key = fakeSecret("private-key-pem", "cut");
    const computer = new FakeComputer();
    const { script: answer } = computer;
    computer.script = (script) =>
      script.includes("docker build")
        ? { exitCode: 1, stdout: "", stderr: `bad key:\n${key}\nstopped` }
        : answer(script);
    const { deps, root } = await localProject(localPlan(), computer);
    await writeFile(join(root, "Dockerfile"), "FROM node:22-alpine\n");
    const error = (await runProvision(deps, {
      services: { localhost: computer.services() },
    }).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("Docker could not build the app's image");
    expect(error.message).toContain("[REDACTED:pem-private-key]");
    for (const line of key.split("\n").slice(1, -1)) expect(error.message).not.toContain(line);
  });
});

describe("applyLocal's values beside the localhost workflow's (077)", () => {
  it("keeps the values the app ran with for the rollback, never an older copy, and no earlier run's marker", async () => {
    const RUNS = "GREETING=v2-the-app-runs\n";
    for (const before of ["values", "none"] as const) {
      const computer = new FakeComputer();
      const { deps, root } = await localProject(localPlan(), computer);
      const folder = appFolder(deps.paths, localPlan());
      // What the localhost target's own workflow left: the values the app runs, the ones before
      // them, and the marker of its switch.
      await mkdir(folder, { recursive: true });
      if (before === "values") await writeFile(join(folder, "app.env"), RUNS);
      await writeFile(join(folder, "app.env.previous"), "GREETING=v1-from-before\n");
      await writeFile(join(folder, ".start.switched"), "");
      await writeFile(join(root, "Dockerfile"), "FROM node:22-alpine\n");
      // The start fails; what the rollback finds is what it would put back.
      let atRollback: { previous?: string; marker: boolean } | undefined;
      computer.script = (script) => {
        if (script.includes("no-previous")) {
          const previous = join(folder, "app.env.previous");
          atRollback = {
            ...(existsSync(previous) ? { previous: readFileSync(previous, "utf8") } : {}),
            marker: existsSync(join(folder, ".start.switched")),
          };
          return { exitCode: 0, stdout: "unchanged\n", stderr: "" };
        }
        if (script.includes("docker build"))
          return { exitCode: 0, stdout: "opscrew-local/shop:0123456789ab\n", stderr: "" };
        if (script.includes("echo started >"))
          return { exitCode: 1, stdout: "", stderr: "::error::The new version failed.\n" };
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      await expect(
        runProvision(deps, { services: { localhost: computer.services() } }),
      ).rejects.toThrow("The previous version keeps running.");
      expect(atRollback).toEqual(
        before === "values" ? { previous: RUNS, marker: false } : { marker: false },
      );
      if (before === "values" && process.platform !== "win32") {
        expect((await stat(join(folder, "app.env.previous"))).mode & 0o777).toBe(0o600);
      }
    }
  });
});

describe("applyLocal while a credential rotation holds the app", () => {
  it("says so with the rotation's hash, never that it could not put a version back", async () => {
    const computer = new FakeComputer();
    computer.script = (script) =>
      script.includes("no-previous")
        ? { exitCode: 0, stdout: `held rotation ${HASH}\n`, stderr: "" }
        : script.includes("docker build")
          ? { exitCode: 0, stdout: "opscrew-local/shop:0123456789ab\n", stderr: "" }
          : script.includes("echo started >")
            ? { exitCode: 1, stdout: "", stderr: `::error::${HELD}\n` }
            : { exitCode: 0, stdout: "", stderr: "" };
    const { deps, root } = await localProject(localPlan(), computer);
    await writeFile(join(root, "Dockerfile"), "FROM node:22-alpine\n");
    const failed = (await runProvision(deps, {
      services: { localhost: computer.services() },
    }).then(
      () => undefined,
      (error: unknown) => error,
    )) as { message: string } | undefined;
    expect(failed?.message).toContain(HELD);
    expect(failed?.message).toContain(
      `A credential rotation holds the app here (the rotation of the plan ${HASH}), so OpsCrew changed nothing`,
    );
    // This computer has no pending rotation of it: the command without its credentials.
    expect(failed?.message).toContain(
      "finish it with `opscrew rotate` and the credentials it rotates",
    );
    expect(failed?.message).not.toContain("could not put the previous version back");
  });

  it("names the rotation's credentials when this computer has its values, and not when their file is damaged", async () => {
    const { deps } = await localProject(localPlan());
    const back = `held rotation ${HASH}`;
    await keepPendingRotation(deps, {
      target: "localhost",
      names: ["db", "cache"],
      services: {},
      hash: HASH,
      step: "started",
      done: 2,
    });
    const named = await heldByRotation(deps, back);
    expect(named).toContain("finish it with `opscrew rotate db cache`");
    expect(named).toContain("`opscrew rotate db cache --undo`");
    expect(await heldByRotation(deps, "held")).toBeUndefined();

    const file = pendingRotationFile(deps);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{ not json");
    expect(await heldByRotation(deps, back)).toContain(
      "finish it with `opscrew rotate` and the credentials it rotates",
    );
  });
});

describe("applyLocal: Elixir image-layer security scan (087, B2)", () => {
  function fakeElixirDocker(listing: string[]): { docker: LocalDocker; calls: string[][] } {
    const calls: string[][] = [];
    const docker: LocalDocker = {
      async run(args) {
        calls.push([...args]);
        if (args[0] === "image" && args[1] === "inspect") {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify([
              "MIX_ENV=prod",
              "RELEASE_DISTRIBUTION=none",
              "ERL_EPMD_ADDRESS=127.0.0.1",
            ])}\n`,
            stderr: "",
          };
        }
        if (args[0] === "history") {
          return { exitCode: 0, stdout: 'CMD ["/app/bin/demo", "start"]\n', stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: [...listing, "opscrew-probe-done", ""].join("\n"),
          stderr: "",
        };
      },
    };
    return { docker, calls };
  }

  function elixirLocalPlan() {
    const base = localPlan();
    return DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "Elixir Mix Release",
          runtime: { language: "elixir", version: "1.18" },
          probe: "bash",
          elixirVersion: "1.18",
          otpVersion: "27",
        },
      },
    });
  }

  it("runs scanElixirImage after building an Elixir image and allows a clean image", async () => {
    const computer = new FakeComputer();
    const { docker, calls } = fakeElixirDocker([]);
    const { deps, root } = await localProject(elixirLocalPlan(), computer);
    await writeFile(join(root, "Dockerfile"), "FROM debian:bookworm-slim\n");
    await runProvision(deps, {
      services: { localhost: { ...computer.services(), docker } },
    });
    expect(calls.some((args) => args[0] === "run" && args.includes("--network=none"))).toBe(true);
    expect(calls.some((args) => args[0] === "image" && args[1] === "inspect")).toBe(true);
  });

  it("blocks deploying an Elixir image when scanElixirImage finds releases/COOKIE in the image", async () => {
    const computer = new FakeComputer();
    const { docker, calls } = fakeElixirDocker(["cookie /app/releases/COOKIE"]);
    const { deps, root } = await localProject(elixirLocalPlan(), computer);
    await writeFile(join(root, "Dockerfile"), "FROM debian:bookworm-slim\n");
    const err = await runProvision(deps, {
      services: { localhost: { ...computer.services(), docker } },
    }).then(
      () => undefined,
      (error: unknown) => error as { code?: string; message?: string },
    );
    expect(calls.some((args) => args[0] === "run" && args.includes("--network=none"))).toBe(true);
    expect(err?.code).toBe("COMMAND_FAILED");
    expect(err?.message).toContain("elixir-image/cookie-in-image");
    expect(err?.message).toContain("/app/releases/COOKIE");
    // Must block before running the start/switch script on the stack
    expect(computer.scripts.some((s) => s.script.includes("kamal-proxy"))).toBe(false);
  });
});
