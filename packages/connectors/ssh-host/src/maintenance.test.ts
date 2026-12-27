import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { LOST_OUTPUT } from "./__fixtures__/lost-output";
import {
  closedMarkerLines,
  readMaintenance,
  renderMaintenanceStep,
  renderReadMaintenanceScript,
  runMaintenanceStep,
} from "./maintenance";

const SITE = { file: "shop.caddy", note: "# While this app is closed", page: "shop.closed" };

function server(answer: Partial<CommandResult>) {
  const commands: string[] = [];
  const inputs: (string | undefined)[] = [];
  const remote: RemoteExec = {
    host: "192.0.2.10",
    async run(command, options) {
      commands.push(command);
      inputs.push(options?.input);
      return { exitCode: 0, stdout: "", stderr: "", ...answer };
    },
  };
  return { remote, commands, inputs };
}

describe("readMaintenance (107)", () => {
  it("says whether the site and OpsCrew's programs know a closed app, and which page is there", async () => {
    const page = "a".repeat(64);
    const ready = server({ stdout: `site ready\npage ${page}\nend\n` });
    expect(await readMaintenance(ready.remote, SITE, "app")).toEqual({
      site: true,
      oldPrograms: [],
      page,
    });
    const old = server({ stdout: "old /usr/local/lib/opscrew/autoscale.sh\nsite old\nend\n" });
    expect(await readMaintenance(old.remote, SITE, "app")).toEqual({
      site: false,
      oldPrograms: ["/usr/local/lib/opscrew/autoscale.sh"],
    });
    // A server without the app's site has none to be too old.
    expect(
      (await readMaintenance(server({ stdout: "end\n" }).remote, undefined, "web-2")).site,
    ).toBe(true);
  });

  it("fails when the answer isn't whole, naming the server", async () => {
    await expect(
      readMaintenance(server({ stdout: "site ready\n" }).remote, SITE, "web-2"),
    ).rejects.toThrow("on server web-2");
  });

  it("changes nothing, and takes only plain file names", () => {
    const script = renderReadMaintenanceScript(SITE);
    expect(script).not.toMatch(/\brm\b|\bmv\b| > /);
    expect(() => renderReadMaintenanceScript({ ...SITE, file: "../x" })).toThrow();
  });
});

describe("runMaintenanceStep (107)", () => {
  const step = { app: "shop", serverName: "web-2", what: "stop the web copy", lines: ["true"] };

  it("runs its lines after the lock, the hold, the marker and the approved containers", () => {
    const script = renderMaintenanceStep({
      ...step,
      closed: true,
      expected: "b".repeat(64),
      lines: ["echo the-step"],
    });
    const order = [
      "flock -w 60 7",
      ".snapshots/.held",
      ".stopped",
      ".maintenance",
      "exit 77",
      "echo the-step",
    ];
    const at = order.map((part) => script.indexOf(part));
    expect(at).not.toContain(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it.skipIf(process.platform !== "linux")(
    "finishes a step and keeps its exit code when the connection is lost",
    () => {
      const root = mkdtempSync(join(tmpdir(), "opscrew-maintenance-"));
      try {
        mkdirSync(join(root, "shop"));
        const script = renderMaintenanceStep({
          ...step,
          lines: ["echo stopping", "echo stopped >&2", "cat > page", ": > started", "exit 78"],
        });
        writeFileSync(join(root, "step.sh"), script);
        const result = spawnSync("sh", ["-c", LOST_OUTPUT, join(root, "step.sh")], {
          input: "<p>Closed</p>",
          encoding: "utf8",
          env: { ...process.env, OPSCREW_APPS_DIR: root },
        });
        expect(result.status).toBe(78);
        expect(existsSync(join(root, "shop/started"))).toBe(true);
        expect(existsSync(join(root, "shop/page"))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("goes on only with the marker of the run it knows, and past `.stopped` only to start the app", () => {
    const script = (more: object) => renderMaintenanceStep({ ...step, ...more });
    expect(script({})).not.toContain("exit 82");
    expect(script({ marker: null })).toContain("if [ -f .maintenance ]; then exit 82; fi");
    expect(script({ marker: "99-1" })).toContain(
      `if ! grep -qF '"runId":"99-1"' .maintenance 2> /dev/null; then exit 82; fi`,
    );
    expect(() => script({ marker: "'; reboot" })).toThrow();
    expect(script({})).toContain("exit 80");
    expect(script({ wakes: true })).not.toContain("exit 80");
  });

  it("returns what the step printed, and gives it its input", async () => {
    const fake = server({ stdout: "plain-page\n\n" });
    expect(await runMaintenanceStep(fake.remote, { ...step, input: "<p>Closed</p>" })).toEqual([
      "plain-page",
    ]);
    expect(fake.inputs).toEqual(["<p>Closed</p>"]);
    expect(fake.commands[0]).not.toContain("<p>Closed</p>");
  });

  it.each([
    [{ exitCode: 75 }, "PHASE_PRECONDITION", "A deploy or OpsCrew's controller"],
    [{ exitCode: 76 }, "PHASE_PRECONDITION", "holds the app on server web-2"],
    [{ exitCode: 77 }, "PLAN_HASH_MISMATCH", "changed on server web-2"],
    [
      { exitCode: 78, stdout: "failed app\n" },
      "COMMAND_FAILED",
      "Could not stop the web copy on server web-2: app failed.",
    ],
    [{ exitCode: 80 }, "PHASE_PRECONDITION", "The app is stopped on server web-2"],
    [{ exitCode: 81 }, "PHASE_PRECONDITION", "opened the app on server web-2"],
    [{ exitCode: 82 }, "PHASE_PRECONDITION", "Another `opscrew maintenance` closed or opened"],
    [{ exitCode: 1 }, "COMMAND_FAILED", "on server web-2 (exit 1)"],
    [{ exitCode: 0, timedOut: true }, "COMMAND_FAILED", "waited too long to stop the web copy"],
  ])("says what stopped it for %j", async (answer, code, text) => {
    const error = await runMaintenanceStep(server(answer).remote, step).catch((e: unknown) => e);
    expect(error).toMatchObject({ code, message: expect.stringContaining(text) });
  });

  it("writes only a marker that fits, with the reason as one quoted word", () => {
    const marker = { closedAt: "2026-12-24T10:00:00Z", runId: "99-1" };
    expect(closedMarkerLines({ ...marker, reason: "it's late" }).join("\n")).toContain(
      `it'\\''s late`,
    );
    expect(() => closedMarkerLines({ ...marker, reason: "a\nb" })).toThrow();
    expect(() => closedMarkerLines({ ...marker, reason: "x".repeat(201) })).toThrow();
  });
});
