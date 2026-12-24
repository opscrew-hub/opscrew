// Feature 083 (T8312): WordPress's installer through PHP CLI in the app's running container.
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  installWordPress,
  readWordPressInstall,
  renderWordPressScript,
  WORDPRESS_ADDRESS_CHECK,
  WORDPRESS_COMMAND,
  type WordPressInstallParams,
  WordPressOutcomeUnknownError,
} from "./wordpress";

/** The PHP program, the command's last word. */
const PROGRAM = WORDPRESS_COMMAND[WORDPRESS_COMMAND.length - 1] as string;
const program = () => PROGRAM;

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

  it("names its variables opscrew_wpi_*, apart from wp-config.php's, OpsCrew's own too ($opscrew_home)", () => {
    // Top-level statements start at the line's beginning; function bodies are indented.
    const names = PROGRAM.split("\n")
      .filter((line) => !/^\s|^function |^}/.test(line))
      .flatMap((line) => [...line.matchAll(/\$([A-Za-z_]\w*)/g)].map((m) => m[1] as string));
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((name) => !/^opscrew_wpi_|^_SERVER$|^GLOBALS$/.test(name))).toEqual([]);
  });

  it("checks the address's scheme, port, host in any case and folder before installing", () => {
    expect(PROGRAM).toContain(WORDPRESS_ADDRESS_CHECK);
    expect(PROGRAM).toContain(
      "if (!opscrew_same_address($opscrew_wpi_home, $opscrew_wpi_guess, $opscrew_wpi_in['path']))",
    );
    expect(PROGRAM.indexOf("opscrew_same_address($opscrew_wpi_home")).toBeLessThan(
      PROGRAM.indexOf("wp_install("),
    );
    expect(WORDPRESS_ADDRESS_CHECK).toContain("$scheme === $home['scheme']");
    expect(WORDPRESS_ADDRESS_CHECK).toContain("$port === $home_port");
    expect(WORDPRESS_ADDRESS_CHECK).toContain("($scheme === 'https' ? 443 : 80)");
    expect(WORDPRESS_ADDRESS_CHECK).toContain(
      "strtolower($seen['host']) === strtolower($home['host'])",
    );
    // WP_HOME's scheme in lower case, as the check compares it.
    expect(PROGRAM).toContain(
      "$opscrew_wpi_home['scheme'] = strtolower($opscrew_wpi_home['scheme'])",
    );
  });

  it("gives wp_die's message as text: entities decoded, its first 300 characters", () => {
    expect(PROGRAM).toContain("html_entity_decode(strip_tags((string) $message), ENT_QUOTES");
    expect(PROGRAM).toContain("preg_match('/^.{0,300}/us', $text, $first)");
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
      exitCode: 84,
      stdout: "",
      stderr: "Error establishing a database connection\n",
    });
    await expect(installWordPress(docker, params(fakeSecret("hcloud-token")))).rejects.toThrow(
      /WordPress stopped.*Error establishing a database connection/,
    );
  });

  it("keeps the start of WordPress's message, its one line, after PHP's warnings", async () => {
    const message = `Error establishing a database connection. ${"x".repeat(520)} END`;
    const { docker } = fakeDocker({
      exitCode: 84,
      stderr: `PHP Deprecated: a plugin's warning\nPHP Warning: another\n${message}\n`,
    });
    const error = (await installWordPress(docker, params(fakeSecret("hcloud-token"))).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).toContain(`It said: ${message.slice(0, 300)}`);
    expect(error.message).not.toContain("warning");
    expect(error.message).not.toContain("END");
  });

  it("marks only the failures after which WordPress may have installed anyway", async () => {
    const unsure: Partial<CommandResult>[] = [
      { exitCode: 124, timedOut: true },
      { exitCode: 1, stderr: "PHP Fatal error: x\n" },
      { stdout: "<html>…</html>" },
      { stdout: "opscrew-wordpress=maybe\n" },
    ];
    for (const result of unsure) {
      const error = await installWordPress(
        fakeDocker(result).docker,
        params(fakeSecret("hcloud-token")),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(WordPressOutcomeUnknownError);
    }
    for (const exitCode of [82, 83, 84, 85, 75, 76, 77, 126, 127]) {
      const error = await installWordPress(
        fakeDocker({ exitCode }).docker,
        params(fakeSecret("hcloud-token")),
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error).not.toBeInstanceOf(WordPressOutcomeUnknownError);
    }
  });

  it("uses its own exit codes, never the shell's: a failed cd's 2 is an unknown failure, with its words", async () => {
    const program = WORDPRESS_COMMAND[WORDPRESS_COMMAND.length - 1] as string;
    const codes = [...program.matchAll(/exit\((\d+)\)/g)].map((m) => Number(m[1]));
    expect([...new Set(codes)].sort()).toEqual([0, 82, 83, 84, 85]);
    const error = await installWordPress(
      fakeDocker({ exitCode: 2, stderr: "sh: 9: cd: can't cd to /srv/apps/shop\n" }).docker,
      params(fakeSecret("hcloud-token")),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WordPressOutcomeUnknownError);
    expect((error as Error).message).toContain("(exit 2)");
    expect((error as Error).message).toContain("can't cd to /srv/apps/shop");
  });

  it("says a site left without an admin needs its database emptied or restored first", async () => {
    const error = (await installWordPress(
      fakeDocker({ exitCode: 83, stderr: "WordPress made no admin user.\n" }).docker,
      params(fakeSecret("hcloud-token")),
    ).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.message).toContain("made no admin user");
    expect(error.hint).toMatch(/empty the app's database or restore it from a snapshot/);
    expect(error.hint).not.toMatch(/^Check .*run the command again\.$/);
    // wp_create_user's WP_Error, which wp_install returns unchecked, is no admin either.
    expect(program()).toContain(
      "!is_numeric($opscrew_wpi_result['user_id'] ?? null) || (int) $opscrew_wpi_result['user_id'] < 1",
    );
  });

  it("gives PHP's fatal error itself, not its stack trace's tail", async () => {
    const fatal =
      "PHP Fatal error:  Uncaught Error: Call to undefined function shop_boot() in /app/wp-config.php:3";
    const error = (await installWordPress(
      fakeDocker({
        exitCode: 255,
        stderr: `PHP Warning: a plugin\n${fatal}\nStack trace:\n#0 /app/wp-load.php(50): require_once()\n#1 Command line code(30): require('/app/wp-load.php')\n#2 {main}\n  thrown in /app/wp-config.php on line 3\n`,
      }).docker,
      params(fakeSecret("hcloud-token")),
    ).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain(`It said: ${fatal}`);
    expect(error.message).not.toContain("{main}");
  });

  it("refuses an address WordPress would record other than the site's", async () => {
    const { docker } = fakeDocker({
      exitCode: 85,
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

describe("installWordPress: a secret at the cut of the installer's words", () => {
  it("is masked before they are shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(287)} ${secret} end`;
    const { docker } = fakeDocker({ exitCode: 84, stderr: text });
    const error = await installWordPress(docker, params(fakeSecret("hcloud-token"))).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });

  it("masks a value only the given redactor knows", async () => {
    const secret = fakeSecret("generic-password", "known");
    const redactor = new Redactor();
    redactor.addLiteral(secret, "DB_PASSWORD");
    const { docker } = fakeDocker({
      exitCode: 84,
      stderr: `${"-".repeat(290)} ${secret} end`,
    });
    const error = await installWordPress(
      docker,
      params(fakeSecret("hcloud-token")),
      redactor,
    ).catch((e: unknown) => e);
    expect((error as OpsCrewError).message).toContain("[REDACT");
    expect((error as OpsCrewError).message).not.toContain(secret.slice(0, 4));
  });
});
