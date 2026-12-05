import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ACME_DNS01_ENV_FILE, renderAcmeDns01Hook } from "./dns01";

const TOKEN = fakeSecret("dnssrv-acme-token", "hook");

describe("the ACME DNS-01 helper for OpsCrew Managed DNS (#187)", () => {
  it("is an executable runtime file that never holds the token or its URL", () => {
    const file = renderAcmeDns01Hook("opscrew/runtime");
    expect(file).toMatchObject({
      path: "opscrew/runtime/acme/opscrew-acme-dns01",
      kind: "runtime",
      mode: 0o755,
    });
    expect(file.content.startsWith("#!/bin/sh\n")).toBe(true);
    expect(file.content).toContain(ACME_DNS01_ENV_FILE);
    expect(file.content).not.toMatch(/dnssrv_(?:cli|acme)_[0-9a-f]{8}-/i);
    expect(file.content).toContain("/acme-dns01");
  });
});

function shWorks(): boolean {
  try {
    return spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
  } catch {
    return false;
  }
}

describe.skipIf(!shWorks())("opscrew-acme-dns01 in sh (#187)", { timeout: 60_000 }, () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /**
   * The script with a fake `stat` (answering `owner mode` for the env file) and a fake `curl` that
   * records its arguments and its config on stdin, then answers `status`.
   */
  async function setup(
    options: {
      owner?: string;
      mode?: string;
      dirOwner?: string;
      dirMode?: string;
      env?: string;
      status?: number;
      curl?: boolean;
    } = {},
  ) {
    dir = await mkdtemp(join(tmpdir(), "opscrew-acme-"));
    const bin = join(dir, "bin");
    await mkdir(bin);
    const script = join(dir, "opscrew-acme-dns01");
    await writeFile(script, renderAcmeDns01Hook("x").content);
    const envFile = join(dir, "dnssrv-acme.env");
    await writeFile(
      envFile,
      options.env ??
        `OPSCREW_DNSSRV_ACME_TOKEN=${TOKEN}\nOPSCREW_DNSSRV_URL=https://dns.test.example/m/dnssrv/\n`,
    );
    // `stat -c <format> <path>`: the env file's owner and mode, or its folder's.
    await writeFile(
      join(bin, "stat"),
      [
        "#!/bin/sh",
        'case "$3" in',
        "  *.env) owner=" + (options.owner ?? "0") + "; mode=" + (options.mode ?? "600") + " ;;",
        "  *) owner=" + (options.dirOwner ?? "0") + "; mode=" + (options.dirMode ?? "755") + " ;;",
        "esac",
        'case "$2" in %u) echo "$owner" ;; %a) echo "$mode" ;; esac',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(bin, "curl"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir.replace(/\\/g, "/")}/args"\ncat > "${dir.replace(/\\/g, "/")}/config"\nexit ${options.status === undefined ? 0 : 22}\n`,
    );
    await chmod(join(bin, "stat"), 0o755);
    await chmod(join(bin, "curl"), 0o755);
    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync("sh", [script, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
          OPSCREW_DNSSRV_ACME_ENV: envFile,
          ...env,
        },
      });
    const read = async (name: string) =>
      readFile(join(dir as string, name), "utf8").catch(() => "");
    return { run, read };
  }

  it("sets the challenge record with POST, the token only in curl's config on stdin", async () => {
    const { run, read } = await setup();
    const result = run(["set", "app.example.com", "abc-DEF_123"]);
    expect(result.status, result.stderr).toBe(0);
    const args = await read("args");
    expect(args).toContain("POST");
    expect(args).toContain("https://dns.test.example/m/dnssrv/acme-dns01");
    expect(args).toContain('{"fqdn":"_acme-challenge.app.example.com","value":"abc-DEF_123"}');
    expect(args).not.toContain(TOKEN);
    expect(await read("config")).toContain(`Authorization: Bearer ${TOKEN}`);
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
  });

  it("clears it with DELETE, and works as certbot's auth and cleanup hooks", async () => {
    const { run, read } = await setup();
    expect(run(["clear", "app.example.com", "v1"]).status).toBe(0);
    expect(await read("args")).toContain("DELETE");

    // certbot: CERTBOT_DOMAIN and CERTBOT_VALIDATION; the cleanup hook also has CERTBOT_AUTH_OUTPUT.
    expect(
      run([], { CERTBOT_DOMAIN: "*.preview.example.com", CERTBOT_VALIDATION: "v2" }).status,
    ).toBe(0);
    const auth = await read("args");
    expect(auth).toContain("POST");
    expect(auth).toContain('"fqdn":"_acme-challenge.preview.example.com"');
    expect(
      run([], {
        CERTBOT_DOMAIN: "app.example.com",
        CERTBOT_VALIDATION: "v2",
        CERTBOT_AUTH_OUTPUT: "",
      }).status,
    ).toBe(0);
    expect(await read("args")).toContain("DELETE");
  });

  it("refuses an env file that isn't root's own with mode 0600, before any call", async () => {
    for (const [owner, mode] of [
      ["1000", "600"],
      ["0", "644"],
    ] as const) {
      const { run, read } = await setup({ owner, mode });
      const result = run(["set", "app.example.com", "v"]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("must be owned by root with mode 0600");
      expect(await read("args")).toBe("");
    }
  });

  it("refuses a missing token, an http URL and a hostname or value it can't send", async () => {
    const noToken = await setup({ env: "OPSCREW_DNSSRV_URL=https://dns.test.example\n" });
    expect(noToken.run(["set", "app.example.com", "v"]).stderr).toContain(
      "OPSCREW_DNSSRV_ACME_TOKEN",
    );

    const http = await setup({
      env: `OPSCREW_DNSSRV_ACME_TOKEN=${TOKEN}\nOPSCREW_DNSSRV_URL=http://dns.test.example\n`,
    });
    const plain = http.run(["set", "app.example.com", "v"]);
    expect(plain.status).not.toBe(0);
    expect(plain.stderr).toContain("https");
    expect(await http.read("args")).toBe("");

    const { run, read } = await setup();
    for (const [host, value] of [
      ['app.example.com"', "v"],
      ["app.example.com", 'v","x":"y'],
      ["", "v"],
    ] as const) {
      expect(run(["set", host, value]).status, `${host} ${value}`).not.toBe(0);
    }
    expect(await read("args")).toBe("");
  });

  it("refuses a folder that isn't root's, or that others may write to, before any call", async () => {
    for (const [dirOwner, dirMode, said] of [
      ["1000", "755", "must be owned by root"],
      ["0", "775", "must not be writable by its group or by others"],
      ["0", "757", "must not be writable by its group or by others"],
    ] as const) {
      const { run, read } = await setup({ dirOwner, dirMode });
      const result = run(["set", "app.example.com", "v"]);
      expect(result.status, `${dirOwner} ${dirMode}`).not.toBe(0);
      expect(result.stderr).toContain(said);
      expect(await read("args")).toBe("");
    }
  });

  it("reads a CRLF env file and a quoted token, and refuses a token or URL with characters to inject", async () => {
    for (const env of [
      `OPSCREW_DNSSRV_ACME_TOKEN=${TOKEN}\r\nOPSCREW_DNSSRV_URL=https://dns.test.example/m/dnssrv\r\n`,
      `OPSCREW_DNSSRV_ACME_TOKEN="${TOKEN}"\nOPSCREW_DNSSRV_URL='https://dns.test.example/m/dnssrv'\n`,
    ]) {
      const { run, read } = await setup({ env });
      const result = run(["set", "app.example.com", "v"]);
      expect(result.status, result.stderr).toBe(0);
      expect(await read("config")).toBe(`header = "Authorization: Bearer ${TOKEN}"\n`);
      expect(await read("args")).toContain("https://dns.test.example/m/dnssrv/acme-dns01");
    }
    for (const env of [
      `OPSCREW_DNSSRV_ACME_TOKEN=${TOKEN}"\nurl = "https://evil.example\n`,
      `OPSCREW_DNSSRV_ACME_TOKEN=${TOKEN} x\n`,
      "OPSCREW_DNSSRV_ACME_TOKEN=dnssrv_cli_abc\n",
      `OPSCREW_DNSSRV_ACME_TOKEN=${TOKEN}\nOPSCREW_DNSSRV_URL=https://dns.test.example/a b\n`,
    ]) {
      const { run, read } = await setup({ env });
      expect(run(["set", "app.example.com", "v"]).status, env).not.toBe(0);
      expect(await read("args")).toBe("");
    }
  });

  it("takes a fully qualified name without its dot, and refuses names a DNS label can't be", async () => {
    const { run, read } = await setup();
    expect(run(["set", "app.example.com.", "v"]).status).toBe(0);
    expect(await read("args")).toContain('"fqdn":"_acme-challenge.app.example.com"');
    for (const host of [
      "app..example.com",
      ".example.com",
      "app-.",
      "-app.example.com",
      "app.example.com-",
    ]) {
      const before = await read("args");
      expect(run(["set", host, "v"]).status, host).not.toBe(0);
      expect(await read("args"), host).toBe(before);
    }
  });

  it("fails plainly when the API refuses, never printing the token", async () => {
    const { run } = await setup({ status: 403 });
    const result = run(["set", "app.example.com", "v"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("OpsCrew Managed DNS refused");
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
  });
});
