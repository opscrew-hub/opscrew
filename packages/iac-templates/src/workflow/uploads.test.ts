// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
// #789: a deploy's upload is put in place whole or not at all. The real scripts on a disk that
// fills up are in uploads.docker.test.ts.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, splitPlan } from "./__fixtures__/plans";
import { scalingPlan } from "./__fixtures__/scaling";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { uploadText } from "./__fixtures__/uploads";
import { renderAzurePipeline } from "./azure-pipelines";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import { renderGitLabPipeline } from "./gitlab";

const on = (cicd: Record<string, string>): DeployPlan =>
  DeployPlanSchema.parse({ ...testPlan(), cicd: { ...cicd, branch: "main" } });
const workflow = (plan: DeployPlan) => workflowWithScripts(plan, testContext()).content;

/** Every kind of pipeline and server that gets an upload. */
const RENDERED: Record<string, () => string> = {
  "GitHub over SSH, with extra servers": () => workflow(splitPlan()),
  "GitHub on the server": () => workflow(inEnvironment(splitPlan(), { runner: "server" })),
  "GitHub, with a copy": () => workflow(scalingPlan({ scaled: false })),
  GitLab: () =>
    renderGitLabPipeline(on({ provider: "gitlab-ci", registry: "gitlab-registry" }), testContext())
      .content,
  Azure: () =>
    renderAzurePipeline(
      on({
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
      }),
      testContext({ github: { owner: "acme/Shop", repo: "Web" } }),
    ).content,
  Bitbucket: () =>
    renderBitbucketPipeline(
      on({ provider: "bitbucket-pipelines", registry: "bitbucket-packages" }),
      testContext(),
    ).content,
};

describe("a deploy's upload", () => {
  it.each(Object.keys(RENDERED))("writes nothing straight into the app's folder: %s", (name) => {
    const lines = (RENDERED[name] as () => string)().split("\n");
    const copies = lines.filter((line) => /^\s*(- )?(scp|cp -r) /.test(line));
    expect(copies.length).toBeGreaterThan(0);
    for (const line of copies) expect(line).toContain("/.upload/");
    const writes = lines.filter((line) =>
      /cat > \S*(\.env|mask\.re|compose\.yaml|snapshot\.sh)\b/.test(line),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const line of writes) expect(line).toContain("/.upload/");
    // Whatever goes up stops the step when it fails, before anything is put in place.
    for (const line of [...copies, ...writes]) expect(line).toMatch(/\|\| upload_failed/);
  });
});

describe.skipIf(!shWorks())("putting an upload in place", () => {
  let work = "";
  let app = "";

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-uploads-"));
    app = join(work, "app");
    mkdirSync(join(work, "bin"));
    for (const [name, text] of Object.entries({
      "compose.yaml": "old\n",
      "services/db/my.cnf": "same\n",
      "app.env": "KEY=old\n",
      "db.env": "PASSWORD=old\n",
      "mask.re": "(old)",
    })) {
      write(join(app, name), text);
    }
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const posix = (path: string) =>
    path.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
  const NEW = {
    "app.env": "KEY=a much longer new value\n",
    "compose.yaml": "new\n",
    "db.env": "PASSWORD=a longer new one\n",
    "mask.re": "(a much longer new value)",
    "new.sh": "echo new\n",
  };
  const put = (files: Record<string, string>, before = "", cut?: string) =>
    runSh(["set -eu", before, uploadText(posix(app), files, cut)], [], { WORK: work });
  const read = (name: string) => readFileSync(join(app, name), "utf8");
  const all = () =>
    Object.fromEntries(
      readdirSync(app, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [path.slice(app.length + 1).replaceAll("\\", "/"), readFileSync(path, "utf8")];
        }),
    );

  it("replaces what changed, keeps the earlier values, and leaves the rest and the masking files the files they are", () => {
    const file = (name: string) => statSync(join(app, name), { bigint: true });
    const before = ["app.env", "db.env", "mask.re"].map((name) => file(name).ino);
    write(join(app, ".start.switched"), "");
    // What a killed run left is no content.
    write(join(app, ".upload/left.env"), "KEY=left\n");
    const { status, output } = put(NEW);
    expect(status, output).toBe(0);
    expect(all()).toEqual({
      ...NEW,
      "services/db/my.cnf": "same\n",
      "app.env.previous": "KEY=old\n",
    });
    expect(["app.env", "db.env", "mask.re"].map((name) => file(name).ino)).toEqual(before);

    // The same once more: nothing is written, and the values of this version are the earlier ones.
    const same = file("compose.yaml");
    expect(put(NEW).status).toBe(0);
    expect(file("compose.yaml").mtimeNs).toBe(same.mtimeNs);
    expect(read("app.env.previous")).toBe(NEW["app.env"]);

    // A shorter text leaves nothing of the longer one.
    expect(put({ "app.env": "K=1\n" }).status).toBe(0);
    expect(read("app.env")).toBe("K=1\n");
  });

  it("keeps no earlier values when there were none", () => {
    rmSync(join(app, "app.env"));
    write(join(app, "app.env.previous"), "KEY=two deploys ago\n");
    expect(put(NEW).status).toBe(0);
    expect(read("app.env")).toBe(NEW["app.env"]);
    expect(existsSync(join(app, "app.env.previous"))).toBe(false);
  });

  it("gives back the room it took when the last file finds none, and changes nothing", () => {
    // `tr` writes the room of each longer file; the second finds the disk full.
    fakeBin(work, {
      tr: '#!/bin/sh\necho x >> "$WORK/calls"\nif [ "$(wc -l < "$WORK/calls")" -lt 2 ]; then exec /usr/bin/tr "$@"; fi\nhead -c 4\necho "tr: No space left on device" >&2\nexit 1',
    });
    const before = all();
    const { status } = put(NEW);
    expect(status).toBe(1);
    expect(readFileSync(join(work, "calls"), "utf8")).toBe("x\nx\n");
    const after = all();
    for (const name of Object.keys(after)) if (name.startsWith(".upload/")) delete after[name];
    expect(after).toEqual(before);
  });

  it("keeps the masking expression working while it takes the room for a longer one", () => {
    for (const mask of ["(a much longer new value)", "(newer)", "(olds)"]) {
      write(join(app, "mask.re"), "(old)");
      // The machine dies once the room is taken, before any new text.
      expect(put({ ...NEW, "mask.re": mask }, "", "for f in $values; do").status).toBe(1);
      const padded = read("mask.re");
      expect(padded.length).toBeGreaterThanOrEqual(mask.length);
      expect(padded).toMatch(/^\(old\)\(\?:\|*\)$/);
      expect("an old key".replace(new RegExp(padded, "g"), (_, value) => `<${value}>`)).toBe(
        "an <old> key",
      );
      expect(put({ "mask.re": mask }).status).toBe(0);
      expect(read("mask.re")).toBe(mask);
    }
  });

  it("stops while the app's data moves into its encrypted volume, and changes nothing", () => {
    write(join(app, ".snapshots/.held"), "encryption 2027-01-01T00:00:00Z\n");
    const before = all();
    const { status, output } = put(NEW);
    expect(status).toBe(1);
    expect(output).toContain("is being moved into its encrypted volume");
    for (const [name, text] of Object.entries(before)) expect(read(name), name).toBe(text);
    expect(existsSync(join(app, "app.env.previous"))).toBe(false);
  });

  // Root can write everything.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "stops at what the deploy user can't write, and changes nothing",
    () => {
      const before = all();
      for (const [path, said] of [
        ["compose.yaml", "/compose.yaml is not the deploy user's"],
        ["services/db", "can not write"],
        ["db.env", "can not write"],
      ] as const) {
        const { mode } = statSync(join(app, path));
        chmodSync(join(app, path), mode & 0o555);
        const { status, output } = put(
          path === "services/db" ? { ...NEW, "services/db/my.cnf": "new\n" } : NEW,
        );
        chmodSync(join(app, path), mode & 0o777);
        expect(status, path).toBe(1);
        expect(output).toContain(said);
        for (const [name, text] of Object.entries(before)) expect(read(name), path).toBe(text);
        expect(existsSync(join(app, "new.sh")), path).toBe(false);
      }
    },
  );

  // Root can write everything.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "gives the room back when a move takes compose.yaml over after the checks (#789)",
    () => {
      fakeBin(work, {
        tr: '#!/bin/sh\nchmod 444 compose.yaml\nexec /usr/bin/tr "$@"',
      });
      write(join(app, ".start.switched"), "");
      const before = all();
      const { status, output } = put(NEW);
      expect(status).toBe(1);
      expect(output).toContain("/compose.yaml is not the deploy user's");
      const after = all();
      for (const name of Object.keys(after)) if (name.startsWith(".upload/")) delete after[name];
      expect(after).toEqual(before);
    },
  );

  it("names a folder that is where the version has a file, and changes nothing", () => {
    mkdirSync(join(app, "new.sh"));
    const { status, output } = put(NEW);
    expect(status).toBe(1);
    expect(output).toContain("/new.sh is a folder on the server");
    expect(read("compose.yaml")).toBe("old\n");
    expect(read("app.env")).toBe("KEY=old\n");
  });
});
