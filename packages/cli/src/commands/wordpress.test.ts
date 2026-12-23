// Feature 083 (T8312): `opscrew wordpress install` and the `--set build.php*` help of `design`.
import { PassThrough } from "node:stream";
import type { PhaseDeps } from "@opscrew/agents";
import { fakeSecret } from "@opscrew/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withServices } from "../deps";
import { projectContext, run } from "../ui/__fixtures__/harness";
import { type AgentCall, stagingProjects } from "../ui/__fixtures__/snapshots";

const fake = vi.hoisted(() => ({
  calls: [] as AgentCall[],
  answer: undefined as ((deps: PhaseDeps, ...args: unknown[]) => Promise<unknown>) | undefined,
}));

vi.mock("@opscrew/agents", async (importOriginal) => {
  const agents = await importOriginal<typeof import("@opscrew/agents")>();
  return {
    ...agents,
    installWordPress: (deps: PhaseDeps, ...args: unknown[]) => {
      fake.calls.push({ name: "installWordPress", deps, args });
      if (fake.answer === undefined) throw new Error("no answer");
      return fake.answer(deps, ...args);
    },
  };
});

const { setup, project } = stagingProjects();
beforeEach(() => {
  fake.calls.length = 0;
  fake.answer = undefined;
});

describe("opscrew wordpress install", () => {
  it("advertises the admin's flags and says it never goes through the browser", async () => {
    await setup();
    const ctx = projectContext(project());
    expect(await run(ctx, "wordpress", "install", "--help")).toBe(0);
    for (const text of [
      "--admin-user <name>",
      "--admin-email <email>",
      "--title <title>",
      "install.php",
    ]) {
      expect(ctx.output).toContain(text);
    }
  });

  it("refuses a run that can't ask for the approval, before reaching the app", async () => {
    const ctx = await setup({ interactive: false });
    expect(
      await run(
        ctx,
        "wordpress",
        "install",
        "--env",
        "staging",
        "--admin-user",
        "ana",
        "--admin-email",
        "ana@example.com",
      ),
    ).not.toBe(0);
    expect(ctx.errors).toContain("needs your approval in a terminal");
    expect(fake.calls).toEqual([]);
  });

  it("refuses in event mode before any change, naming the terminal command", async () => {
    const ctx = await setup({ interactive: true });
    const chunks: string[] = [];
    withServices(ctx, {
      events: { input: new PassThrough(), output: { write: (text: string) => chunks.push(text) } },
    });
    const code = await run(
      ctx,
      "--ui",
      "events",
      "--ui-client",
      "opscrew-vscode",
      "wordpress",
      "install",
      "--env",
      "staging",
      "--admin-user",
      "ana",
      "--admin-email",
      "ana@example.com",
      "--title",
      "Ana Shop",
    );
    expect(code).toBe(1);
    expect(fake.calls).toEqual([]);
    expect(chunks.map((chunk) => JSON.parse(chunk)).at(-1)).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "INTERACTIVE_REQUIRED",
      message:
        "`opscrew wordpress install` shows the new admin's password only once, and event mode never sends a new password to a client. Nothing was changed.",
      hint: "Run `opscrew wordpress install --env staging --admin-user ana --admin-email ana@example.com --title 'Ana Shop'` in a terminal.",
    });
  });

  it("shows the password once, unredacted, with where to sign in and where it is kept", async () => {
    const services = { password: () => "unused" };
    const ctx = withServices(await setup({ interactive: true }), { wordpress: services });
    const password = fakeSecret("hcloud-token");
    fake.answer = async (deps) => {
      // The agent registers the password, so every other line masks it.
      deps.redactor.addLiteral(password, "wordpress-admin-password");
      return {
        installed: true,
        user: "ana",
        password,
        loginPath: "/wp/wp-login.php",
        siteUrl: "https://shop.example.com",
        keptIn: "/home/ana/.opscrew/projects/p/environments/staging/generated_values.json",
        planHash: "c".repeat(64),
      };
    };
    expect(
      await run(
        ctx,
        "wordpress",
        "install",
        "--env",
        "staging",
        "--admin-user",
        "ana",
        "--admin-email",
        "ana@example.com",
        "--title",
        "Ana's shop",
      ),
    ).toBe(0);
    expect(fake.calls[0]?.args[0]).toEqual({
      user: "ana",
      email: "ana@example.com",
      title: "Ana's shop",
      services,
    });
    expect(ctx.output.split(password)).toHaveLength(2);
    expect(ctx.output).toContain(`  Password: ${password}`);
    expect(ctx.output).toContain("Sign in at https://shop.example.com/wp/wp-login.php.");
    expect(ctx.output).toContain("wordpressAdmin in");
  });

  it("prints nothing more for a site that is already installed", async () => {
    const ctx = await setup({ interactive: true });
    fake.answer = async () => ({ installed: false, summary: "WordPress is already installed." });
    expect(
      await run(
        ctx,
        "wordpress",
        "install",
        "--env",
        "staging",
        "--admin-user",
        "ana",
        "--admin-email",
        "ana@example.com",
      ),
    ).toBe(0);
    expect(ctx.output).not.toContain("Password:");
  });
});

describe("opscrew design --set", () => {
  it("names the build.php* settings it takes", async () => {
    await setup();
    const ctx = projectContext(project());
    expect(await run(ctx, "design", "--help")).toBe(0);
    const help = ctx.output.replace(/\s+/g, " ");
    for (const field of [
      "build.phpRuntime",
      "build.phpWorkers",
      "build.phpRequestTimeoutSeconds",
      "compute.service=ec2-compose",
    ]) {
      expect(help).toContain(field);
    }
  });
});
