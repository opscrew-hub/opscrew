import { readFile, stat, writeFile } from "node:fs/promises";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { REGISTRY_TOKEN_VAR } from "../provision/portainer";
import { createTestPhaseDeps } from "../testing";
import {
  ensurePreviewGateToken,
  PACKAGE_TOKEN_WARNING,
  previewGateTokenFile,
  requirePackageToken,
} from "./gate-tokens";

const TOKEN = fakeSecret("github-pat", "the gate's package token");

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** Phase deps whose GitHub answers `GET /user` with `answer`, and what it was asked. */
async function asking(
  answer: () => Response | Promise<Response>,
  token: string | undefined = TOKEN,
) {
  const asked: { url: string; authorization: string | null }[] = [];
  const deps = await createTestPhaseDeps({ env: { [REGISTRY_TOKEN_VAR]: token } });
  deps.fetch = async (url, init) => {
    asked.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return answer();
  };
  return { deps, asked };
}

const scoped = (scopes: string) => () =>
  new Response("{}", { headers: { "x-oauth-scopes": scopes } });

describe("the gate's own token (113, D7, term 2)", () => {
  it("is 32 random bytes made once, kept on this computer alone and never shown", async () => {
    const deps = await createTestPhaseDeps();
    const first = await ensurePreviewGateToken(deps, (size) => new Uint8Array(size).fill(7));
    expect(first.token).toBe(Buffer.alloc(32, 7).toString("base64url"));
    expect(first.sha256).toBe(sha256Hex(first.token));
    const { file } = previewGateTokenFile(deps.paths);
    expect((await readFile(file, "utf8")).trim()).toBe(first.token);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(deps.redactor.redact(`token ${first.token}`)).not.toContain(first.token);
    // Asked again, the same one: GitHub's and the gate's stay a pair.
    expect(await ensurePreviewGateToken(deps, () => new Uint8Array(32).fill(9))).toEqual(first);
  });

  it("stops at a damaged file instead of sending what is in it", async () => {
    const deps = await createTestPhaseDeps();
    await ensurePreviewGateToken(deps);
    await writeFile(previewGateTokenFile(deps.paths).file, "short\n");
    const error = await failure(ensurePreviewGateToken(deps));
    expect(error.message).toContain("Nothing was changed.");
    expect(error.message).not.toContain("short");
  });
});

describe("the user's package token (113, D7, term 8)", () => {
  it("is taken when GitHub says that it only reads packages, and is redacted from then on", async () => {
    const { deps, asked } = await asking(scoped("read:packages"));
    expect(await requirePackageToken(deps, "opscrew provision")).toBe(TOKEN);
    expect(asked).toEqual([
      { url: "https://api.github.com/user", authorization: `Bearer ${TOKEN}` },
    ]);
    expect(deps.redactor.redact(`x ${TOKEN}`)).not.toContain(TOKEN);
  });

  it.each([
    ["writes packages", "read:packages, write:packages", "write:packages"],
    ["reads repositories", "repo, read:packages", "repo"],
    ["deletes packages", "delete:packages", "delete:packages"],
    ["has no scope", "", "no scope"],
    ["has a scope that only starts alike", "read:packages-all", "read:packages-all"],
  ])("is refused when it %s", async (_name, scopes, named) => {
    const { deps } = await asking(scoped(scopes));
    const error = await failure(requirePackageToken(deps, "opscrew provision"));
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.message).toContain(named);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("only the read:packages scope");
    expect(`${error.message} ${error.hint}`).not.toContain(TOKEN);
  });

  it("is refused when it isn't a classic token, whose rights GitHub doesn't list", async () => {
    const { deps } = await asking(() => new Response("{}"));
    const error = await failure(requirePackageToken(deps, "opscrew provision"));
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.message).toContain("not a classic GitHub token");
  });

  it.each([
    ["GitHub refuses it", () => new Response("{}", { status: 401 }), "CREDENTIALS_INVALID"],
    ["GitHub is down", () => new Response("no", { status: 503 }), "PROVIDER_ERROR"],
    [
      "GitHub can't be reached",
      () => {
        throw new TypeError(`fetch failed for ${TOKEN}`);
      },
      "PROVIDER_ERROR",
    ],
  ] as const)("goes nowhere when %s", async (_name, answer, code) => {
    const { deps } = await asking(answer);
    const error = await failure(requirePackageToken(deps, "opscrew provision"));
    expect(error.code).toBe(code);
    expect(`${error.message} ${error.hint} ${String(error.cause)}`).not.toContain(TOKEN);
  });

  it.each([undefined, "", "  "])("is asked for by name when it is missing (%j)", async (value) => {
    const deps = await createTestPhaseDeps({ env: { [REGISTRY_TOKEN_VAR]: value } });
    deps.fetch = async () => {
      throw new Error("GitHub isn't asked");
    };
    const error = await failure(requirePackageToken(deps, "opscrew provision --env preview"));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain(REGISTRY_TOKEN_VAR);
    expect(error.hint).toContain("`opscrew provision --env preview`");
  });

  it("comes with a plain warning of what a break-in would expose", () => {
    expect(PACKAGE_TOKEN_WARNING).toContain("every package that token's account can read");
    expect(PACKAGE_TOKEN_WARNING).toContain("OpsCrew can't check that");
    expect(PACKAGE_TOKEN_WARNING).toContain("Docker Swarm also keeps the token with each preview");
  });
});
