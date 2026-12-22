import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type CredentialsIo,
  credentialsFile,
  credentialsSetHint,
  OpsCrewError,
  Redactor,
  readStoredTokens,
  removeStoredToken,
  resolveOpsCrewHomeDir,
  tokenEnv,
  writeStoredToken,
} from "./index";
import { fakeSecret, tempDir } from "./testing";

const HCLOUD = fakeSecret("hcloud-token");
const CLOUDFLARE = fakeSecret("cloudflare-token");
const GITHUB = fakeSecret("github-token");
const VALUES = [HCLOUD, CLOUDFLARE, GITHUB];

/** The names the caller allows, as the CLI passes its `CREDENTIAL_VARIABLES` minus settings. */
const ALLOWED = ["CLOUDFLARE_API_TOKEN", "GITHUB_TOKEN", "HCLOUD_TOKEN"];

/** Fails when any of the fake token values appears in `text`. */
function expectNoValue(text: string | undefined): void {
  for (const value of VALUES) expect(text ?? "").not.toContain(value);
}

/** The error `promise` rejects with, checked to be an `OpsCrewError` with no value in it. */
async function refusal(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  const opsCrewError = error as OpsCrewError;
  expectNoValue(opsCrewError.message);
  expectNoValue(opsCrewError.hint);
  return opsCrewError;
}

/** A store in a new folder, owner-only on POSIX by default, never running icacls. */
async function store(overrides: Partial<CredentialsIo> = {}): Promise<CredentialsIo> {
  const homeDir = await tempDir("opscrew-credentials-");
  return {
    file: credentialsFile({ homeDir }),
    allowed: ALLOWED,
    platform: "linux",
    fileMode: async () => 0o100600,
    restrict: async () => true,
    ...overrides,
  };
}

describe("credentialsFile", () => {
  it("is credentials.env in OpsCrew's per-user folder, OPSCREW_HOME when set", async () => {
    const home = await tempDir("opscrew-home-");
    expect(credentialsFile({ homeDir: home })).toBe(join(home, "credentials.env"));
    const homeDir = resolveOpsCrewHomeDir({ env: { OPSCREW_HOME: home } });
    expect(credentialsFile({ homeDir })).toBe(join(home, "credentials.env"));
    expect(credentialsFile({ homeDir: resolveOpsCrewHomeDir({ env: {}, homedir: home }) })).toBe(
      join(home, ".opscrew", "credentials.env"),
    );
  });
});

describe("readStoredTokens", () => {
  it("reads a missing file as empty", async () => {
    const io = await store();
    expect(await readStoredTokens(io, new Redactor())).toEqual({ tokens: {}, warnings: [] });
  });

  it("returns OpsCrew's token names only and warns about every other line by its number", async () => {
    const io = await store();
    const lines = [
      "# OpsCrew's tokens",
      "",
      `HCLOUD_TOKEN=${HCLOUD}`,
      `MY_OWN_TOKEN=${GITHUB}`,
      `not a line at all ${GITHUB}`,
      "CLOUDFLARE_API_TOKEN=",
      `  # an indented comment`,
      `CLOUDFLARE_API_TOKEN=${CLOUDFLARE}`,
    ];
    await writeFile(io.file, `\uFEFF${lines.join("\r\n")}\r\n`);
    const { tokens, warnings } = await readStoredTokens(io, new Redactor());
    expect(tokens).toEqual({ HCLOUD_TOKEN: HCLOUD, CLOUDFLARE_API_TOKEN: CLOUDFLARE });
    expect(warnings).toHaveLength(3);
    for (const [warning, line] of warnings.map((w, i) => [w, [4, 5, 6][i]] as const)) {
      expect(warning).toContain(`Line ${line} of credentials.env`);
      expect(warning).toContain("npx opscrew credentials list");
      expectNoValue(warning);
      expect(warning).not.toContain("MY_OWN_TOKEN");
      expect(warning).not.toContain("not a line");
    }
  });

  it("registers every value it reads with the redactor, labelled with its name", async () => {
    const io = await store();
    await writeFile(io.file, `HCLOUD_TOKEN=${HCLOUD}\nGITHUB_TOKEN=${GITHUB}\n`);
    const redactor = new Redactor({ rules: [] });
    await readStoredTokens(io, redactor);
    const out = redactor.redact(`hcloud ${HCLOUD} github ${GITHUB}`);
    expectNoValue(out);
    expect(out).toContain("[REDACTED:HCLOUD_TOKEN]");
    expect(out).toContain("[REDACTED:GITHUB_TOKEN]");
  });

  it("registers only secret names' values, as the environment's are, not plain settings", async () => {
    const io = await store({ allowed: [...ALLOWED, "OPSCREW_HOSTING_URL", "OPSCREW_SFTP_USER"] });
    const url = "https://panel.example.com:2083";
    await writeFile(
      io.file,
      `HCLOUD_TOKEN=${HCLOUD}\nOPSCREW_HOSTING_URL=${url}\nOPSCREW_SFTP_USER=deploy-user\n`,
    );
    const redactor = new Redactor({ rules: [] });
    const { tokens } = await readStoredTokens(io, redactor);
    expect(tokens).toEqual({
      HCLOUD_TOKEN: HCLOUD,
      OPSCREW_HOSTING_URL: url,
      OPSCREW_SFTP_USER: "deploy-user",
    });
    expect(redactor.redact(`${HCLOUD} ${url} deploy-user`)).toBe(
      `[REDACTED:HCLOUD_TOKEN] ${url} deploy-user`,
    );
  });

  it("refuses a folder at the file's path, saying to remove it, and set and remove refuse it too", async () => {
    const io = await store();
    await mkdir(io.file);
    const error = await refusal(readStoredTokens(io, new Redactor()));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(`OpsCrew can't read ${io.file}.`);
    expect(error.hint).toBe(
      "Make sure it's a file you own (a run with sudo can leave it owned by root), or remove it, then try again.",
    );
    for (const change of [
      () => writeStoredToken(io, "HCLOUD_TOKEN", HCLOUD),
      () => removeStoredToken(io, "HCLOUD_TOKEN"),
    ]) {
      const refused = await refusal(change());
      expect(refused.code).toBe("PHASE_PRECONDITION");
      expect(refused.message).toBe(`OpsCrew can't read ${io.file}.`);
    }
    expect(await readdir(dirname(io.file))).toEqual(["credentials.env"]);
  });

  // Root may open any file, so this runs only as another user.
  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "refuses a file whose permissions shut OpsCrew out (EACCES)",
    async () => {
      const io = await store();
      await writeFile(io.file, `HCLOUD_TOKEN=${HCLOUD}\n`);
      await chmod(io.file, 0o000);
      const error = await refusal(readStoredTokens(io, new Redactor()));
      expect(error.message).toBe(`OpsCrew can't read ${io.file}.`);
      const save = await refusal(writeStoredToken(io, "GITHUB_TOKEN", GITHUB));
      expect(save.message).toBe(`OpsCrew can't read ${io.file}.`);
      expect(save.hint).toContain("remove it, then try again");
      await chmod(io.file, 0o600);
    },
  );

  it("refuses a file other users can read on POSIX, with the chmod to run", async () => {
    for (const mode of [0o100644, 0o100640, 0o100604, 0o100620]) {
      const io = await store({ fileMode: async () => mode });
      await writeFile(io.file, `HCLOUD_TOKEN=${HCLOUD}\n`);
      const error = await refusal(readStoredTokens(io, new Redactor()));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toBe(
        `OpsCrew won't read the tokens in ${io.file}, because other users on this computer may be able to open it.`,
      );
      expect(error.hint).toBe(
        `Make it readable only by you (\`chmod 600 "${io.file}"\`), then try again.`,
      );
    }
  });

  it("checks the ACL on Windows, not the mode, and refuses one others can open", async () => {
    const checked: string[] = [];
    const modes: string[] = [];
    const io = await store({
      platform: "win32",
      fileMode: async (file) => {
        modes.push(file);
        return 0o100666;
      },
      windowsOwnerOnly: async (file) => {
        checked.push(file);
        return false;
      },
    });
    await writeFile(io.file, `HCLOUD_TOKEN=${HCLOUD}\n`);
    const error = await refusal(readStoredTokens(io, new Redactor()));
    expect(error.message).toBe(
      `OpsCrew won't read the tokens in ${io.file}, because other users on this computer may be able to open it.`,
    );
    expect(error.hint).toBe(
      `Let only you and SYSTEM open it, then try again (PowerShell): icacls "${io.file}" /reset; icacls "${io.file}" /inheritance:r /grant:r "$($env:USERNAME):(F)" /grant:r "*S-1-5-18:(F)"`,
    );
    expect(checked).toEqual([io.file]);
    expect(modes).toEqual([]);

    const ok = await store({ platform: "win32", windowsOwnerOnly: async () => true });
    await writeFile(ok.file, `HCLOUD_TOKEN=${HCLOUD}\n`);
    expect((await readStoredTokens(ok, new Redactor())).tokens).toEqual({ HCLOUD_TOKEN: HCLOUD });
  });
});

describe("writeStoredToken", () => {
  it("creates the file atomically through an owner-only temp file in the same folder", async () => {
    const restricted: string[] = [];
    const io = await store({
      restrict: async (file) => {
        restricted.push(file);
        // Made owner-only while still empty: the token goes in only after (Windows ignores the mode).
        expect(await readFile(file, "utf8")).toBe("");
        return true;
      },
    });
    await writeStoredToken(io, "HCLOUD_TOKEN", HCLOUD);
    expect(await readFile(io.file, "utf8")).toBe(`HCLOUD_TOKEN=${HCLOUD}\n`);
    expect(restricted).toHaveLength(1);
    expect(dirname(restricted[0] as string)).toBe(dirname(io.file));
    expect(restricted[0]).not.toBe(io.file);
    expect(await readdir(dirname(io.file))).toEqual(["credentials.env"]);
  });

  it("keeps comments and other lines, replaces the name's line in place and drops its repeats", async () => {
    const io = await store();
    await writeFile(
      io.file,
      [
        "# mine",
        "HCLOUD_TOKEN=old-value-1",
        "",
        "MY_OWN=whatever",
        "HCLOUD_TOKEN=old-value-2",
        `GITHUB_TOKEN=${GITHUB}`,
      ].join("\r\n"),
    );
    await writeStoredToken(io, "HCLOUD_TOKEN", HCLOUD);
    await writeStoredToken(io, "CLOUDFLARE_API_TOKEN", `  ${CLOUDFLARE}  `);
    expect(await readFile(io.file, "utf8")).toBe(
      [
        "# mine",
        `HCLOUD_TOKEN=${HCLOUD}`,
        "",
        "MY_OWN=whatever",
        `GITHUB_TOKEN=${GITHUB}`,
        `CLOUDFLARE_API_TOKEN=${CLOUDFLARE}`,
        "",
      ].join("\n"),
    );
  });

  it("refuses a name that isn't one of OpsCrew's tokens, naming the list command", async () => {
    const io = await store();
    const error = await refusal(writeStoredToken(io, "MY_OWN_TOKEN", HCLOUD));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe("MY_OWN_TOKEN isn't one of the tokens OpsCrew uses.");
    expect(error.hint).toBe("Run `npx opscrew credentials list` to see the names OpsCrew accepts.");
    await expect(stat(io.file)).rejects.toThrow();
  });

  it.each([
    ["empty", "", "The value for HCLOUD_TOKEN is empty, so OpsCrew didn't save it."],
    ["blank", "   ", "The value for HCLOUD_TOKEN is empty, so OpsCrew didn't save it."],
    [
      "multi-line",
      `${HCLOUD}\n${GITHUB}`,
      "The value for HCLOUD_TOKEN has a line break, so OpsCrew didn't save it: a token is one line.",
    ],
    [
      "carriage-return",
      `${HCLOUD}\r${GITHUB}`,
      "The value for HCLOUD_TOKEN has a line break, so OpsCrew didn't save it: a token is one line.",
    ],
  ])("refuses an %s value", async (_label, value, message) => {
    const io = await store();
    const error = await refusal(writeStoredToken(io, "HCLOUD_TOKEN", value));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe(message);
    expect(error.hint).toBe(
      "Copy the token again, then run `npx opscrew credentials set HCLOUD_TOKEN` and paste it.",
    );
    await expect(stat(io.file)).rejects.toThrow();
  });

  it("saves nothing when the file can't be made owner-only, leaving the old file as it was", async () => {
    const seen: string[] = [];
    const io = await store({
      restrict: async (file) => {
        seen.push(await readFile(file, "utf8"));
        return false;
      },
    });
    await writeFile(io.file, `GITHUB_TOKEN=${GITHUB}\n`);
    const error = await refusal(writeStoredToken(io, "HCLOUD_TOKEN", HCLOUD));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      `OpsCrew couldn't make ${io.file} readable only by you, so it didn't save HCLOUD_TOKEN.`,
    );
    expect(error.hint).toBe(
      `Check that you own ${dirname(io.file)} and may change its files' permissions, then try again.`,
    );
    expect(await readFile(io.file, "utf8")).toBe(`GITHUB_TOKEN=${GITHUB}\n`);
    expect(await readdir(dirname(io.file))).toEqual(["credentials.env"]);
    // The temp file it couldn't restrict never held the token, and is gone.
    expect(seen).toEqual([""]);

    const windows = await store({ platform: "win32", restrict: async () => false });
    const onWindows = await refusal(writeStoredToken(windows, "HCLOUD_TOKEN", HCLOUD));
    expect(onWindows.hint).toBe(
      "Keep OpsCrew's folder on an NTFS drive (or point OPSCREW_HOME at one), then try again.",
    );
  });
});

describe("removeStoredToken", () => {
  it("removes the name's lines and keeps the rest", async () => {
    const io = await store();
    await writeFile(io.file, `# mine\nHCLOUD_TOKEN=${HCLOUD}\nGITHUB_TOKEN=${GITHUB}\n`);
    expect(await removeStoredToken(io, "HCLOUD_TOKEN")).toBe(true);
    expect(await readFile(io.file, "utf8")).toBe(`# mine\nGITHUB_TOKEN=${GITHUB}\n`);
    expect(await readdir(dirname(io.file))).toEqual(["credentials.env"]);
  });

  it("returns false without writing when the name or the file isn't there", async () => {
    const io = await store({
      restrict: async () => {
        throw new Error("nothing should be written");
      },
    });
    expect(await removeStoredToken(io, "HCLOUD_TOKEN")).toBe(false);
    await writeFile(io.file, `GITHUB_TOKEN=${GITHUB}\n`);
    expect(await removeStoredToken(io, "HCLOUD_TOKEN")).toBe(false);
    expect(await readFile(io.file, "utf8")).toBe(`GITHUB_TOKEN=${GITHUB}\n`);
  });

  it("refuses a name that isn't one of OpsCrew's tokens", async () => {
    const io = await store();
    const error = await refusal(removeStoredToken(io, "MY_OWN_TOKEN"));
    expect(error.message).toBe("MY_OWN_TOKEN isn't one of the tokens OpsCrew uses.");
  });
});

describe("tokenEnv", () => {
  it("overlays the environment onto the stored tokens: the environment wins", () => {
    const env = { PATH: "/usr/bin", HCLOUD_TOKEN: HCLOUD, CLOUDFLARE_API_TOKEN: "" };
    const stored = { HCLOUD_TOKEN: "stored-hcloud-value", CLOUDFLARE_API_TOKEN: CLOUDFLARE };
    expect(tokenEnv(env, stored)).toEqual({
      PATH: "/usr/bin",
      HCLOUD_TOKEN: HCLOUD,
      CLOUDFLARE_API_TOKEN: CLOUDFLARE,
    });
    expect(env.CLOUDFLARE_API_TOKEN).toBe("");
    expect(tokenEnv({ GITHUB_TOKEN: undefined }, { GITHUB_TOKEN: GITHUB })).toEqual({
      GITHUB_TOKEN: GITHUB,
    });
  });
});

describe.runIf(process.platform !== "win32")("the store on this POSIX system", () => {
  it("writes mode 0600 and refuses the file once others can read it", async () => {
    const homeDir = await tempDir("opscrew-credentials-posix-");
    const io = { file: credentialsFile({ homeDir }), allowed: ALLOWED };
    await writeStoredToken(io, "HCLOUD_TOKEN", HCLOUD);
    expect((await stat(io.file)).mode & 0o777).toBe(0o600);
    expect((await readStoredTokens(io, new Redactor())).tokens).toEqual({ HCLOUD_TOKEN: HCLOUD });
    await chmod(io.file, 0o644);
    await refusal(readStoredTokens(io, new Redactor()));
  });
});

describe.runIf(process.platform === "win32")("the store on this Windows system", () => {
  it("writes an owner-only ACL that its own check accepts", async () => {
    const homeDir = await tempDir("opscrew-credentials-win-");
    const io = { file: credentialsFile({ homeDir }), allowed: ALLOWED };
    await writeStoredToken(io, "HCLOUD_TOKEN", HCLOUD);
    expect((await readStoredTokens(io, new Redactor())).tokens).toEqual({ HCLOUD_TOKEN: HCLOUD });
  });
});

describe("credentialsSetHint", () => {
  it("names the one missing variable and its command, and how to retry", () => {
    const error = new OpsCrewError("CREDENTIALS_MISSING", "HCLOUD_TOKEN is not set.");
    expect(credentialsSetHint(error, ALLOWED, "call the tool again")).toBe(
      "Or store it in OpsCrew's credentials file: run `npx opscrew credentials set HCLOUD_TOKEN` in your terminal and paste the token at its hidden prompt, then call the tool again.",
    );
  });

  it("names the alternatives in the order the error names them, asking for the one used", () => {
    const error = new OpsCrewError(
      "CREDENTIALS_MISSING",
      "No GitHub token found: set GITHUB_TOKEN or GH_TOKEN.",
    );
    expect(credentialsSetHint(error, [...ALLOWED, "GH_TOKEN"], "run the command again")).toBe(
      "Or store it in OpsCrew's credentials file: run `npx opscrew credentials set <NAME>` for each one the message above asks for (GITHUB_TOKEN, GH_TOKEN) in your terminal and paste the token at its hidden prompt, then run the command again.",
    );
    const three = new OpsCrewError("CREDENTIALS_MISSING", "Set HCLOUD_TOKEN.", {
      hint: "Or GITHUB_TOKEN, or CLOUDFLARE_API_TOKEN.",
    });
    expect(credentialsSetHint(three, ALLOWED, "x")).toContain(
      "for each one the message above asks for (HCLOUD_TOKEN, GITHUB_TOKEN, CLOUDFLARE_API_TOKEN)",
    );
  });

  it("adds nothing to other errors, or to a missing token outside the allowed names", () => {
    expect(
      credentialsSetHint(new OpsCrewError("INVALID_INPUT", "HCLOUD_TOKEN is odd."), ALLOWED, "x"),
    ).toBeUndefined();
    expect(
      credentialsSetHint(
        new OpsCrewError("CREDENTIALS_MISSING", "OPSCREW_HCLOUD_TOKEN_FILE is not set."),
        ALLOWED,
        "x",
      ),
    ).toBeUndefined();
    expect(credentialsSetHint(new Error("HCLOUD_TOKEN is not set."), ALLOWED, "x")).toBeUndefined();
  });
});
