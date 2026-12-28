import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import { ShellHarness } from "./__fixtures__/shell-harness";
import { pagePasswordOf, pagePasswordScript, readPagePassword } from "./page-password";
import { asRoot, pipedScript } from "./shell";

function known(game: string) {
  const at = pagePasswordOf(game);
  if (at === undefined) throw new Error(`no password known for ${game}`);
  return at;
}

function server(result: Partial<CommandResult>): RemoteExec {
  return {
    host: "203.0.113.20",
    run: async () => ({ exitCode: 0, stdout: "", stderr: "", ...result }),
  };
}

describe("the admin pages whose password OpsCrew can check", () => {
  it("are the four with it in a settings file; 7 Days to Die has none", () => {
    for (const game of ["kf2server", "kfserver", "roserver", "ut99server"]) {
      expect(pagePasswordOf(game)?.key, game).toBe("AdminPassword");
    }
    expect(pagePasswordOf("sdtdserver")).toBeUndefined();
  });
});

describe("the password check's script", () => {
  it("is valid sh, as root and through Docker", () => {
    const script = pagePasswordScript("arena", known("ut99server"));
    for (const command of [script, asRoot("sudo", script), pipedScript(script)]) {
      const syntax = shSyntax(command);
      if (syntax !== undefined) expect(syntax.ok, syntax.stderr).toBe(true);
    }
  });
});

describe.skipIf(!SH_AVAILABLE)("the password check in a real shell", () => {
  /** What the script prints for the game's settings file `text`. */
  function check(game: string, text: string | undefined) {
    const at = known(game);
    const h = new ShellHarness();
    try {
      if (text !== undefined) h.write(`/srv/gamesrv/arena/serverfiles/${at.file}`, text);
      return h.run(pagePasswordScript("arena", at));
    } finally {
      h.dispose();
    }
  }

  it("says not set for Unreal Tournament's admin/admin and Killing Floor 2's empty password", () => {
    expect(
      check(
        "ut99server",
        "[Engine.GameInfo]\r\nAdminPassword=other\r\n[UTServerAdmin.UTServerAdmin]\r\nAdminUsername=admin\r\nAdminPassword=admin\r\n",
      ).stdout.trim(),
    ).toBe("password not set");
    expect(
      check("kf2server", "[Engine.AccessControl]\nAdminPassword=\nGamePassword=x\n").stdout.trim(),
    ).toBe("password not set");
    expect(
      check("kfserver", "[Engine.AccessControl]\nAdminPassword=ADMINPASSWORD\n").stdout.trim(),
    ).toBe("password not set");
    expect(check("roserver", "[Engine.AccessControl]\nadminpassword = \n").stdout.trim()).toBe(
      "password not set",
    );
  });

  it("says set for a password of the user's, and never prints it", () => {
    const secret = fakeSecret("generic-password");
    const run = check(
      "ut99server",
      `[UTServerAdmin.UTServerAdmin]\nAdminUsername=admin\nAdminPassword=${secret}\n`,
    );
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe("password set");
    expect(`${run.stdout}${run.stderr}`).not.toContain(secret);
  });

  it("says not set when the key is missing, in another section or a comment, or given twice", () => {
    for (const text of [
      "",
      "[Engine.GameInfo]\nAdminPassword=other\n",
      "[Engine.AccessControl]\n;AdminPassword=other\n",
      "[Engine.AccessControl]\nAdminPassword=other\nAdminPassword=\n",
    ]) {
      expect(check("kf2server", text).stdout.trim(), JSON.stringify(text)).toBe("password not set");
    }
  });

  it("fails when the settings file is missing", () => {
    const run = check("kf2server", undefined);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("LinuxServer-KFGame.ini");
  });
});

describe("readPagePassword", () => {
  const at = known("ut99server");

  it("answers only set or not set", async () => {
    expect(await readPagePassword(server({ stdout: "password set\n" }), "arena", at, "root")).toBe(
      "set",
    );
    expect(
      await readPagePassword(server({ stdout: "password not set\n" }), "arena", at, "sudo"),
    ).toBe("not set");
  });

  it("fails plainly on anything else", async () => {
    await expect(
      readPagePassword(
        server({ exitCode: 1, stderr: "opscrew: the file is not on the server.\n" }),
        "arena",
        at,
        "root",
      ),
    ).rejects.toThrow("the file is not on the server.");
    await expect(readPagePassword(server({}), "arena", at, "root")).rejects.toThrow(
      /could not check the admin page's password/,
    );
  });
});
