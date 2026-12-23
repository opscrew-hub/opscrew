import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { holdsNpmToken, npmTokens, yarnDocument } from "@opscrew/secops";
import { afterEach, describe, expect, it } from "vitest";
import { facts } from "../js/__fixtures__/facts";
import { renderDockerAssets } from ".";
import { blankNpmTokens, takesNpmTokenOut, withoutNpmTokens } from "./npm-tokens";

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
      const step = text.indexOf(`RUN node - '${folder}/.npmrc' <<'EOF'`);
      expect(step).toBeGreaterThan(text.lastIndexOf("npm install"));
      expect(step).toBeGreaterThan(text.lastIndexOf("npm ci"));
      expect(text.indexOf(`RUN rm -f '${folder}/bunfig.toml'`)).toBeGreaterThan(step);
      expect(takesNpmTokenOut(text, ".npmrc") && takesNpmTokenOut(text, "bunfig.toml")).toBe(true);
      expect(takesNpmTokenOut(text, "web/.npmrc")).toBe(false);
      expect(takesNpmTokenOut(dockerfile(f, ["web/.npmrc", "a b/.npmrc"]), ".npmrc")).toBe(false);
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

/** What the step's own shell made of `files`: undefined for one it removed. */
function blanked(files: Record<string, string>): {
  status: number | null;
  stderr: string;
  after: Record<string, string | undefined>;
} {
  folder = mkdtempSync(join(tmpdir(), "opscrew-npm-tokens-"));
  const root = folder.replaceAll("\\", "/");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const script = withoutNpmTokens([...Object.keys(files), "gone/.npmrc"], root)
    .map((line) => line.replace(/^RUN /, ""))
    .join("\n");
  const [shell = "sh", ...args] = SHELL;
  const run = spawnSync(shell, [...args, "-e"], { input: script, encoding: "utf8" });
  const read = (file: string) => {
    try {
      return readFileSync(join(root, file), "utf8");
    } catch {
      return undefined;
    }
  };
  const after = Object.fromEntries(Object.keys(files).map((file) => [file, read(file)]));
  return { status: run.status, stderr: run.stderr, after };
}

describe("the step that takes the tokens out", () => {
  it("has no syntax or method that Node.js 10 lacks: an app may name an old version", () => {
    const step = withoutNpmTokens([".npmrc"], "/app").join("\n");
    expect(step).not.toMatch(/\|\|=|&&=|\?\?|\?\.[a-z([]|matchAll|replaceAll|\.at\(|\.flat/);
  });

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
        `  third: { npmAuthToken: "\${NPM_TOKEN:-${token}}" }`,
        "yarnPath: .yarn/releases/yarn-4.9.2.cjs",
        "",
      ].join("\n"),
      "bunfig.toml": `[install]\nregistry = { url = "https://npm.example.com", token = "${token}" }\n`,
    };
    for (const [file, text] of Object.entries(files)) expect(holdsNpmToken(file, text)).toBe(true);
    const { status, stderr, after } = blanked(files);
    expect(stderr).toBe("");
    expect(status).toBe(0);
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

  const TOKEN = fakeSecret("generic-password", "npm");
  /** Forms the step empties, each with what it leaves. */
  const EMPTIED: readonly (readonly [file: string, text: string, after: string])[] = [
    [
      ".npmrc",
      `"//npm.example.com/:_authToken"="${TOKEN}"\r\na=b\r\n`,
      `"//npm.example.com/:_authToken"=\r\na=b\r\n`,
    ],
    [
      ".npmrc",
      `//npm.example.com/:_authToken[] = ${TOKEN} # x\n`,
      "//npm.example.com/:_authToken[] =\n",
    ],
    [
      ".npmrc",
      `# old\r//npm.example.com/:_authToken=${TOKEN}\ra=b`,
      "# old\r//npm.example.com/:_authToken=\ra=b",
    ],
    [
      ".yarnrc",
      `"//npm.example.com/:_authToken" "${TOKEN}"\nyarn-path "y.js"\n`,
      `"//npm.example.com/:_authToken" ""\nyarn-path "y.js"\n`,
    ],
    [".yarnrc", `//npm.example.com/:_password ${TOKEN}\n`, `//npm.example.com/:_password ""\n`],
    [".yarnrc.yml", `npmAuthIdent: ci:a,${TOKEN}\na: b\n`, `npmAuthIdent: ""\na: b\n`],
    [".yarnrc.yml", `npmAuthIdent: ci:a#${TOKEN}\n`, `npmAuthIdent: ""\n`],
    [".yarnrc.yml", `npmAuthIdent: ci:a}${TOKEN}\n`, `npmAuthIdent: ""\n`],
    [".yarnrc.yml", `npmAuthIdent: ci:a {b, ${TOKEN}\n`, `npmAuthIdent: ""\n`],
    [".yarnrc.yml", `npmAuthToken: &a ${TOKEN}\n`, `npmAuthToken: ""\n`],
    [".yarnrc.yml", `npmAuthToken: !!str ${TOKEN}\r\na: b\r\n`, `npmAuthToken: ""\r\na: b\r\n`],
    [".yarnrc.yml", `npmAuthToken: "a\\"${TOKEN}" # x\n  # note\n`, `npmAuthToken: ""\n  # note\n`],
    [
      ".yarnrc.yml",
      `npmScopes:\n  a:\n    npmAuthToken: ${TOKEN}\n    b: c\n`,
      `npmScopes:\n  a:\n    npmAuthToken: ""\n    b: c\n`,
    ],
    [".yarnrc.yml", `a: { npmAuthToken: ${TOKEN} }\n`, `a: { npmAuthToken: "" }\n`],
    [
      ".yarnrc.yml",
      `a: { npmAuthIdent: ci:a#${TOKEN}, b: { c: d } }\n`,
      `a: { npmAuthIdent: "", b: { c: d } }\n`,
    ],
    [
      ".yarnrc.yml",
      `a: {"npmAuthToken":"x,}${TOKEN}","b":"c"}\n`,
      `a: {"npmAuthToken":"","b":"c"}\n`,
    ],
    [".yarnrc.yml", `a: { npmAuthIdent: 'ci:it''s,${TOKEN}' }\n`, `a: { npmAuthIdent: "" }\n`],
    [
      ".yarnrc.yml",
      `a: {\n  npmAuthToken: "${TOKEN}",\n  b: c }\n`,
      `a: {\n  npmAuthToken: "",\n  b: c }\n`,
    ],
  ];
  /** Forms it refuses. */
  const REFUSED = [
    `npmAuthToken: >-\n  ${TOKEN}\n`,
    `npmAuthToken: |\n  #${TOKEN}\n`,
    `npmAuthToken:\n  ${TOKEN}\n`,
    `npmAuthToken:\n\n  ${TOKEN}\n`,
    `npmAuthToken: "${TOKEN}\n  b"\n`,
    `npmAuthToken: '${TOKEN}\nb'\n`,
    `npmAuthToken: a\n  ${TOKEN}\n`,
    `? npmAuthToken\n: ${TOKEN}\n`,
    `a: { npmAuthToken: &a ${TOKEN} }\n`,
    `a: { npmAuthToken: !!str ${TOKEN} }\n`,
    `a: { npmAuthToken: "${TOKEN}\n  b" }\n`,
    `a: { npmAuthToken:\n  ${TOKEN} }\n`,
  ];

  it("empties each other form, keeps the rest of the file, and says so to design", () => {
    const read = (text: string) => JSON.stringify(yarnDocument(text).toJS());
    for (const [file, text, expected] of EMPTIED) {
      expect(npmTokens(file, text), text).not.toEqual([]);
      expect(blankNpmTokens(file, text), text).toEqual({ text: expected, left: false });
      expect(npmTokens(file, expected), text).toEqual([]);
      if (file !== ".yarnrc.yml") continue;
      expect(yarnDocument(expected).errors, text).toEqual([]);
      const secret = npmTokens(file, text)[0]?.secret ?? "";
      expect(read(text).replace(JSON.stringify(secret), '""'), text).toBe(read(expected));
    }
    const at = (i: number, file: string) => `${i}/${file}`;
    const { status, stderr, after } = blanked(
      Object.fromEntries(EMPTIED.map(([file, text], i) => [at(i, file), text])),
    );
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(after).toEqual(
      Object.fromEntries(EMPTIED.map(([file, , expected], i) => [at(i, file), expected])),
    );
  });

  it("fails the build for a form it can't empty, and design knows it", () => {
    for (const text of REFUSED) {
      expect(npmTokens(".yarnrc.yml", text), text).not.toEqual([]);
      expect(blankNpmTokens(".yarnrc.yml", text).left, text).toBe(true);
      const { status, stderr } = blanked({ ".yarnrc.yml": text });
      expect(status, text).toBe(1);
      expect(stderr, text).toContain("can't take the package registry's token out of");
      expect(stderr, text).not.toContain(TOKEN);
      if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
    }
  });
});
