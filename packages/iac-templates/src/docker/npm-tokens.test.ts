import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { holdsNpmToken } from "@opscrew/secops";
import { afterEach, describe, expect, it } from "vitest";
import { facts } from "../js/__fixtures__/facts";
import { renderDockerAssets } from ".";
import { withoutNpmTokens } from "./npm-tokens";

const EXPRESS = facts({
  packageManager: "npm",
  frameworks: [{ name: "express", path: "." }],
  build: { startCommand: "npm start" },
});
const NEXT = facts({
  packageManager: "npm",
  appKind: "fullstack",
  frameworks: [{ name: "next", path: "." }],
  build: { buildCommand: "npm run build", startCommand: "npm start" },
});

const dockerfile = (f: typeof EXPRESS, npmTokenFiles?: string[], jsRuntime?: "node") =>
  renderDockerAssets(f, {
    appPort: 3000,
    healthPath: "/",
    npmTokenFiles,
    app: {
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "The reason.",
        runtime: { language: "node", version: "24" },
        probe: "node",
        ...(jsRuntime === undefined ? {} : { jsRuntime }),
      },
    },
  }).find((file) => file.path === "Dockerfile")?.content ?? "";

describe("a Node.js image without jsRuntime, in a repository with a registry's token", () => {
  it("takes the token out after the last install, before the image copies its files", () => {
    for (const [f, folder] of [
      [EXPRESS, "/app"],
      [NEXT, "/out"],
    ] as const) {
      const text = dockerfile(f, [".npmrc", "bunfig.toml"]);
      const step = text.indexOf(`RUN for file in '${folder}/.npmrc'; do`);
      expect(step).toBeGreaterThan(text.lastIndexOf("npm install"));
      expect(step).toBeGreaterThan(text.lastIndexOf("npm ci"));
      expect(text.indexOf(`RUN rm -f '${folder}/bunfig.toml'`)).toBeGreaterThan(step);
      expect(text.indexOf(`COPY --from=build --chown=node:node ${folder} ./`)).toBeGreaterThan(
        step,
      );
    }
  });

  it("changes no byte without such a file, nor for a JavaScript runtime", () => {
    for (const f of [EXPRESS, NEXT]) {
      expect(dockerfile(f, [])).toBe(dockerfile(f));
      expect(dockerfile(f)).not.toContain("registry's token");
      expect(dockerfile(f, [".npmrc"], "node")).toBe(dockerfile(f, undefined, "node"));
    }
  });
});

const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");
let folder: string | undefined;
afterEach(() => {
  if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

/** `files` after the step's own shell ran on them; undefined for a file it removed. */
function blanked(files: Record<string, string>): Record<string, string | undefined> {
  folder = mkdtempSync(join(tmpdir(), "opscrew-npm-tokens-"));
  const root = folder.replaceAll("\\", "/");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const script = withoutNpmTokens([...Object.keys(files), "gone/.npmrc"], root)
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .replaceAll("\\\n", "")
    .replace(/^RUN /gm, "");
  const [shell = "sh", ...args] = SHELL;
  const run = spawnSync(shell, [...args, "-e"], { input: script, encoding: "utf8" });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  const read = (file: string) => {
    try {
      return readFileSync(join(root, file), "utf8");
    } catch {
      return undefined;
    }
  };
  return Object.fromEntries(Object.keys(files).map((file) => [file, read(file)]));
}

describe("the step that takes the tokens out", () => {
  it("blanks every form the scan finds, and leaves the other settings", () => {
    const token = fakeSecret("generic-password", "npm");
    const files = {
      ".npmrc": [
        "@acme:registry=https://npm.example.com/",
        `//npm.example.com/:_authToken=${token}`,
        `//npm.example.org/:_password="${token}"`,
        `_auth = ${token}==`,
        "legacy-peer-deps=true",
        "",
      ].join("\n"),
      "my app's/.yarnrc.yml": [
        "nodeLinker: node-modules",
        `npmAuthToken: "${token}"`,
        "npmScopes:",
        `  acme: { npmAuthToken: ${token}, npmRegistryServer: "https://npm.example.com" }`,
        `  other: { npmAuthIdent: 'ci:${token}' }`,
        `  third: { npmAuthToken: \${NPM_TOKEN:-${token}} }`,
        "yarnPath: .yarn/releases/yarn-4.9.2.cjs",
        "",
      ].join("\n"),
      "bunfig.toml": `[install]\nregistry = { url = "https://npm.example.com", token = "${token}" }\n`,
    };
    for (const [file, text] of Object.entries(files)) expect(holdsNpmToken(file, text)).toBe(true);
    const after = blanked(files);
    expect(after[".npmrc"]).toBe(
      [
        "@acme:registry=https://npm.example.com/",
        "//npm.example.com/:_authToken=",
        "//npm.example.org/:_password=",
        "_auth =",
        "legacy-peer-deps=true",
        "",
      ].join("\n"),
    );
    expect(after["my app's/.yarnrc.yml"]).toBe(
      [
        "nodeLinker: node-modules",
        'npmAuthToken: ""',
        "npmScopes:",
        '  acme: { npmAuthToken: "", npmRegistryServer: "https://npm.example.com" }',
        '  other: { npmAuthIdent: "" }',
        '  third: { npmAuthToken: "" }',
        "yarnPath: .yarn/releases/yarn-4.9.2.cjs",
        "",
      ].join("\n"),
    );
    expect(after["bunfig.toml"]).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain(token);
  });
});
