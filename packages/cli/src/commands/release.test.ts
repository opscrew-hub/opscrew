// Feature 123: `opscrew release` on the command line (T12304, FR-12303).
import { ReleaseFakes, releasedPlan, releaseProject } from "@opscrew/agents/testing";
import { releaseScriptPath } from "@opscrew/iac-templates";
import { readArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { createTestContext } from "../test-context";
import { run } from "../ui/__fixtures__/harness";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

async function project() {
  const plan = releasedPlan();
  const fakes = new ReleaseFakes(plan);
  const { version } = createTestContext();
  const world = await releaseProject(plan, { runner: fakes, version });
  made.push(world.remove);
  /** Runs `opscrew release` as a script does. */
  const release = async (...args: string[]) => {
    const ctx = withServices(
      createTestContext({ cwd: world.folder.root, env: world.deps.env, isInteractive: false }),
      { runner: fakes, fetch: world.deps.fetch },
    );
    const code = await run(ctx, "release", ...args);
    return { code, output: ctx.output, errors: ctx.errors };
  };
  return { ...world, plan, fakes, release };
}

const hashOf = (output: string) => /Plan hash: ([0-9a-f]{64})/.exec(output)?.[1] ?? "";

describe("opscrew release on the command line (123)", () => {
  it("shows the plan with --plan-only, and releases with its hash in a script", async () => {
    const w = await project();
    const planned = await w.release("--plan-only");
    expect(planned.code, planned.errors).toBe(0);
    expect(planned.output).toContain(w.first);
    expect(w.fakes.started).toEqual([]);
    const hash = hashOf(planned.output);

    const unapproved = await w.release("--yes");
    expect(unapproved.code).not.toBe(0);
    expect(w.fakes.started).toEqual([]);

    const released = await w.release("--approve", hash);
    expect(released.code, released.errors).toBe(0);
    expect(released.output).toContain("was released to prod");
    expect(released.output).toContain("opscrew status");
    expect(w.fakes.started).toHaveLength(1);
  });

  it("needs --confirm beside --approve for deployment files OpsCrew didn't write", async () => {
    const w = await project();
    const path = releaseScriptPath(w.plan);
    const script = await w.folder.git(["show", `HEAD:${path}`]);
    await w.folder.commit("Mine", { [path]: `${script}\n# mine\n` });
    const hash = hashOf((await w.release("--plan-only")).output);
    const refused = await w.release("--approve", hash);
    expect(refused.code).not.toBe(0);
    expect(refused.output + refused.errors).toContain("--confirm shop");
    expect(refused.output).toContain("+# mine");
    expect((await w.release("--approve", hash, "--confirm", "other")).code).not.toBe(0);
    expect(w.fakes.started).toEqual([]);
    const released = await w.release("--approve", hash, "--confirm", "shop");
    expect(released.code, released.errors).toBe(0);
    expect(w.fakes.started).toHaveLength(1);
  });

  it("starts the version that runs again with --again, and builds nothing", async () => {
    const w = await project();
    w.fakes.files = { commit: w.first, script: "5".repeat(64) };
    w.fakes.versions = [{ digit: "b", commit: w.first, subject: "The app" }];
    w.fakes.runs("b", w.first);
    const planned = await w.release("--again", "--plan-only");
    expect(planned.code, planned.errors).toBe(0);
    expect(planned.output).toContain("nothing is built");
    const started = await w.release("--again", "--approve", hashOf(planned.output));
    expect(started.code, started.errors).toBe(0);
    expect(w.fakes.started).toHaveLength(1);
  });

  it("refuses what can't be meant before it asks the server", async () => {
    const w = await project();
    for (const [args, says] of [
      [["--build", "cloud"], "--build takes"],
      [["--build-memory", "2GB"], "whole number of megabytes"],
      [["--build", "computer", "--build-memory", "1024"], "--build-memory limits a build"],
      [["--again", "--build", "server"], "--again starts the version that runs"],
      [["--again", "--sign"], "--again starts the version that runs"],
      [["--sign", "--build", "server"], "With --sign the server builds the image by itself"],
      [["--sign", "--build-memory", "1024"], "With --sign the server builds the image by itself"],
      [["--plan-only", "--approve", "a".repeat(64)], "either --plan-only or --approve"],
    ] as const) {
      const { code, errors } = await w.release(...args);
      expect(code, errors).toBe(2);
      expect(errors).toContain(says);
    }
    expect(w.fakes.scripts).toEqual([]);
  });
});

describe("opscrew release --sign on the command line (123)", () => {
  it("says how to set the signed releases up where there are none", async () => {
    const w = await project();
    const { code, errors } = await w.release("--sign");
    expect(code).not.toBe(0);
    expect(errors).toContain("doesn't release what you sign yet");
    expect(errors).toContain("opscrew release keys --add <name>");
    expect(w.fakes.scripts).toEqual([]);
  });
});

describe("opscrew release keys on the command line (123)", () => {
  /** An Ed25519 public key of no one's. */
  const publicKey = (seed: string) => {
    const field = (bytes: Buffer) => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(bytes.length);
      return Buffer.concat([size, bytes]);
    };
    const type = "ssh-ed25519";
    const body = Buffer.concat([field(Buffer.from(type)), field(Buffer.alloc(32, seed))]);
    return `${type} ${body.toString("base64")}`;
  };

  it("adds the first key to the plan, and says that provision sets the rest up", async () => {
    const w = await project();
    await w.folder.write({ "laptop.pub": `${publicKey("l")} me@laptop\n` });
    const keys = async () =>
      (await readArtifact("plan", w.deps.paths.files.plan)).environment?.signedReleases?.keys;

    const planned = await w.release(
      "keys",
      "--add",
      "laptop",
      "--key",
      "laptop.pub",
      "--plan-only",
    );
    expect(planned.code, planned.errors).toBe(0);
    expect(planned.output).toContain("The plan file would change");
    expect(await keys()).toBeUndefined();

    const added = await w.release("keys", "--add", "laptop", "--key", "laptop.pub");
    expect(added.code, added.errors).toBe(0);
    expect(added.output).toContain("Can release: laptop");
    expect(added.output).toContain("opscrew provision");
    expect(await keys()).toMatchObject([{ name: "laptop" }]);
    expect(w.fakes.scripts).toEqual([]);
  });

  it("refuses what can't be meant", async () => {
    const w = await project();
    for (const [args, says] of [
      [["--key", "laptop.pub"], "--key needs a name"],
      [[], "No key can sign a release"],
      [["--remove", "laptop"], "No key can sign a release"],
      [["--off", "--add", "laptop"], "--off ends the signed releases"],
      [["--add", "laptop", "--key", "nowhere.pub"], "There is no file nowhere.pub"],
      [["--plan-only", "--approve", "a".repeat(64)], "either --plan-only or --approve"],
    ] as const) {
      const { code, errors } = await w.release("keys", ...args);
      expect(code, errors).not.toBe(0);
      expect(errors).toContain(says);
    }
    const nothing = await w.release("keys", "--off");
    expect(nothing.code, nothing.errors).toBe(0);
    expect(nothing.output).toContain("No signed releases were on.");
  });
});
