// Feature 083 (T8312): WordPress's installer through PHP CLI in the app's running container.
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  installWordPress,
  readWordPressInstall,
  renderWordPressScript,
  type WordPressInstallParams,
} from "./wordpress";

const CONTAINER = "a".repeat(64);

function params(password: string): WordPressInstallParams {
  return {
    app: "shop",
    container: CONTAINER,
    load: "/app/web/wp/wp-load.php",
    path: "/wp",
    title: "Ana's shop",
    user: "ana",
    email: "ana@example.com",
    password,
  };
}

interface Call {
  command: string;
  options: RemoteRunOptions | undefined;
}

function fakeDocker(result: Partial<CommandResult>): { docker: RemoteExec; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    docker: {
      host: "server",
      async run(command, options) {
        calls.push({ command, options });
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...result };
      },
    },
  };
}

describe("renderWordPressScript", () => {
  it("runs fixed PHP in exactly the approved container, under the app's lock, with no setting in it", () => {
    const password = fakeSecret("hcloud-token");
    const script = renderWordPressScript("install", params(password));
    expect(script.startsWith("# opscrew-host: wordpress.install\n")).toBe(true);
    expect(script).toContain("exec 7> .start.lock; flock -n 7 || exit 75");
    expect(script).toContain("if [ -f .snapshots/.held ]; then exit 76; fi");
    expect(script).toContain("label=com.docker.compose.service=app");
    expect(script).toContain(
      `docker exec -i "$CONTAINER" '/usr/local/bin/opscrew-entrypoint.sh' 'php' '-d' 'display_errors=stderr' '-d' 'log_errors=0' '-d' 'zend.exception_ignore_args=1' '-r'`,
    );
    // WordPress guesses its address as its install page's request would give it, and stops on
    // another one; wp_die goes to standard error.
    expect(script).toContain("wp-admin/install.php");
    expect(script).toContain("wp_guess_url()");
    expect(script).toContain("wp_die_handler");
    expect(script).toContain(`CONTAINER='${CONTAINER}'`);
    // The installer itself: WordPress's own wp_install, never install.php over the web.
    expect(script).toContain("WP_INSTALLING");
    expect(script).toContain("wp_install(");
    // Every setting reaches PHP on standard input, the password above all.
    for (const value of [password, "ana@example.com", "Ana", "/app/web/wp"]) {
      expect(script).not.toContain(value);
    }
  });

  it("checks without the lock: reading changes nothing", () => {
    const script = renderWordPressScript("check", params(fakeSecret("hcloud-token")));
    expect(script.startsWith("# opscrew-host: wordpress.check\n")).toBe(true);
    expect(script).not.toContain("flock");
  });

  it("refuses a setting it can't pass safely", () => {
    const password = fakeSecret("hcloud-token");
    const bad: Partial<WordPressInstallParams>[] = [
      { app: "Shop; rm -rf /" },
      { container: "abc" },
      { load: "/app/../etc/wp-load.php" },
      { load: "/app/web/wp/index.php" },
      { path: "wp" },
      { path: "/wp/../x" },
      { user: "ana smith" },
      { email: "not-an-email" },
      { title: "" },
      { title: "line\nbreak" },
      { password: "short" },
    ];
    for (const change of bad) {
      expect(() => renderWordPressScript("install", { ...params(password), ...change })).toThrow(
        OpsCrewError,
      );
    }
  });
});

describe("readWordPressInstall", () => {
  it("reads whether WordPress is installed, sending the mode and WordPress's folder on stdin", async () => {
    const { docker, calls } = fakeDocker({ stdout: "opscrew-wordpress=not-installed\n" });
    const { password: _, ...target } = params(fakeSecret("hcloud-token"));
    expect(await readWordPressInstall(docker, target)).toBe("not-installed");
    const input = JSON.parse(calls[0]?.options?.input ?? "{}");
    expect(input).toEqual({ mode: "check", load: "/app/web/wp/wp-load.php", path: "/wp" });
    expect(calls[0]?.command).toContain("wordpress.check");
  });

  it("says plainly when the container has no PHP CLI", async () => {
    const { docker } = fakeDocker({ exitCode: 127, stderr: "exec: php: not found" });
    const { password: _, ...target } = params(fakeSecret("hcloud-token"));
    await expect(readWordPressInstall(docker, target)).rejects.toThrow(/no PHP command line/);
  });
});

describe("installWordPress", () => {
  it("passes the password only on stdin and reports the install", async () => {
    const password = fakeSecret("hcloud-token");
    const { docker, calls } = fakeDocker({ stdout: "opscrew-wordpress=done\n" });
    expect(await installWordPress(docker, params(password))).toBe("done");
    const call = calls[0];
    expect(call?.command).not.toContain(password);
    expect(JSON.parse(call?.options?.input ?? "{}")).toEqual({
      mode: "install",
      load: "/app/web/wp/wp-load.php",
      path: "/wp",
      title: "Ana's shop",
      user: "ana",
      email: "ana@example.com",
      password,
    });
  });

  it("reports a site WordPress already calls installed, changing nothing", async () => {
    const { docker } = fakeDocker({ stdout: "opscrew-wordpress=installed\n" });
    expect(await installWordPress(docker, params(fakeSecret("hcloud-token")))).toBe("installed");
  });

  it("names a deploy, a hold and a changed container plainly", async () => {
    const cases: [number, RegExp][] = [
      [75, /deploy or OpsCrew's controller/],
      [76, /restore or a credential rotation/],
      [77, /container changed/],
    ];
    for (const [exitCode, message] of cases) {
      const { docker } = fakeDocker({ exitCode });
      await expect(installWordPress(docker, params(fakeSecret("hcloud-token")))).rejects.toThrow(
        message,
      );
    }
  });

  it("gives WordPress's own message when it stops, such as on an unreachable database", async () => {
    const { docker } = fakeDocker({
      exitCode: 4,
      stdout: "",
      stderr: "Error establishing a database connection\n",
    });
    await expect(installWordPress(docker, params(fakeSecret("hcloud-token")))).rejects.toThrow(
      /WordPress stopped.*Error establishing a database connection/,
    );
  });

  it("refuses an address WordPress would record other than the site's", async () => {
    const { docker } = fakeDocker({
      exitCode: 5,
      stderr: 'WordPress would record its address as "https://x/app", not https://x/wp.\n',
    });
    const error = await installWordPress(docker, params(fakeSecret("hcloud-token"))).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((error as Error).message).toContain("https://x/app");
  });

  it("finds its answer after any stray output, and says plainly when there is none", async () => {
    const stray = fakeDocker({ stdout: "Notice: x\nopscrew-wordpress=done\n" });
    expect(await installWordPress(stray.docker, params(fakeSecret("hcloud-token")))).toBe("done");
    const none = fakeDocker({ stdout: "<html>…</html>" });
    await expect(installWordPress(none.docker, params(fakeSecret("hcloud-token")))).rejects.toThrow(
      /without saying how it went/,
    );
    const odd = fakeDocker({ stdout: "opscrew-wordpress=maybe\n" });
    await expect(installWordPress(odd.docker, params(fakeSecret("hcloud-token")))).rejects.toThrow(
      /unknown answer/,
    );
  });

  it("says when the installer took too long", async () => {
    const { docker } = fakeDocker({ exitCode: 124, timedOut: true });
    await expect(installWordPress(docker, params(fakeSecret("hcloud-token")))).rejects.toThrow(
      /did not finish within 3 minutes/,
    );
  });
});
