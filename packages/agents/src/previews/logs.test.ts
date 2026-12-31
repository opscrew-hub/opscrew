import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { fakeShell, previewProject } from "./__fixtures__/plan";
import { previewLogs } from "./logs";

const LIST =
  "docker ps -a --filter label=com.docker.compose.project=shop-preview-pr-42 --format '{{.Names}}'";
const READ = "docker logs --timestamps --tail 202";
const at = (second: number) => `2026-10-11T11:00:0${second}.000000123Z`;

/** A preview server with one container of pr-42, whose log is `log`. */
const withLog = (log: string, stderr = "") =>
  fakeShell((command) => ({
    exitCode: 0,
    ...(command === LIST ? { stdout: "shop-preview-pr-42-app-1\n" } : { stdout: log, stderr }),
  }));

describe("previewLogs", () => {
  it("reads a preview's lines over the deploy key, read-only, redacted", async () => {
    const { deps, plan } = await previewProject();
    const token = fakeSecret("github-token");
    deps.redactor.addName(token, "test-token");
    const shell = withLog(`${at(1)} listening on 3000\n${at(3)} token ${token}\n`, `${at(2)} oh\n`);
    const lines = await previewLogs(deps, plan, "42", { services: { remote: shell.remote } });
    expect(shell.commands).toEqual([LIST, `${READ} shop-preview-pr-42-app-1`]);
    expect(lines).toHaveLength(4);
    expect(lines.slice(0, 3)).toEqual([
      "== shop-preview-pr-42-app-1 ==",
      "listening on 3000",
      "oh",
    ]);
    expect(lines.join("\n")).not.toContain(token);
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({ kind: "remote-exec", decision: "allow", detail: "pr-42" }),
    );
  });

  it("masks the preview values of .env.<env> in the lines", async () => {
    const { deps, plan, root } = await previewProject();
    const key = fakeSecret("generic-password", "preview-value");
    await writeFile(join(root, ".env.preview"), `# test keys only\nSTRIPE_SECRET_KEY="${key}"\n`);
    const shell = withLog(`${at(1)} using ${key}\n`);
    const lines = await previewLogs(deps, plan, "42", { services: { remote: shell.remote } });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^using /);
    expect(lines.join("\n")).not.toContain(key);
  });

  it("masks a token in a line longer than one log entry, with an error line between", async () => {
    const { deps, plan } = await previewProject();
    const token = fakeSecret("github-token", "preview-parts");
    const text = `${"a".repeat(16_363)} ${token} end`;
    const parts = [text.slice(0, 16_384), text.slice(16_384)];
    const shell = withLog(`${parts.map((part) => `${at(1)} ${part}`).join("")}\n`, `${at(2)} oh\n`);
    const lines = await previewLogs(deps, plan, "42", { services: { remote: shell.remote } });
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^a+ \[REDACTED:github-token\] end$/),
      "oh",
    ]);
  });

  it("leaves out what follows a game's password parameter", async () => {
    const { deps, plan } = await previewProject();
    const game = { ...plan, gameServer: { runtime: "docker" as const } };
    const shell = withLog(`${at(1)} ./server -adminpassword hunter2 -port 1\n`);
    const lines = await previewLogs(deps, game, "42", { services: { remote: shell.remote } });
    expect(lines[1]).toBe("./server -adminpassword [REDACTED]");
  });

  it("shows no line for a preview without a container", async () => {
    const { deps, plan } = await previewProject();
    const shell = fakeShell((command) => ({
      exitCode: 0,
      stdout: command === LIST ? "" : "opscrew-preview: listed 42\n",
    }));
    expect(await previewLogs(deps, plan, "42", { services: { remote: shell.remote } })).toEqual([]);
  });

  it("says plainly when the server has no such preview", async () => {
    const { deps, plan } = await previewProject();
    const shell = fakeShell(() => ({ exitCode: 0, stdout: "opscrew-preview: removed 42\n" }));
    await expect(
      previewLogs(deps, plan, "42", { services: { remote: shell.remote } }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: "There is no preview pr-42 on the preview server, so it has no lines.",
      hint: "`opscrew preview list --env preview` shows the previews there.",
    });
  });

  it("refuses a number the command would refuse, before connecting", async () => {
    const { deps, plan } = await previewProject();
    const shell = fakeShell(() => ({ exitCode: 0, stdout: "" }));
    await expect(
      previewLogs(deps, plan, "42; rm -rf /", { services: { remote: shell.remote } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(shell.commands).toEqual([]);
  });

  it("says that Docker could not list the containers", async () => {
    const { deps, plan } = await previewProject();
    const shell = fakeShell(() => ({ exitCode: 1, stdout: "" }));
    await expect(
      previewLogs(deps, plan, "42", { services: { remote: shell.remote } }),
    ).rejects.toThrow("could not list pr-42's containers (exit code 1)");
    expect(shell.commands).toHaveLength(1);
  });

  it("says what the command refused", async () => {
    const { deps, plan } = await previewProject();
    const shell = fakeShell((command) =>
      command === LIST
        ? { exitCode: 0, stdout: "" }
        : { exitCode: 2, stdout: "opscrew-preview: refused number\n" },
    );
    await expect(
      previewLogs(deps, plan, "42", { services: { remote: shell.remote } }),
    ).rejects.toThrow('answered "refused number" (exit code 2)');
  });
});
