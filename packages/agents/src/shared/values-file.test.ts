// Feature 127, T12701: `environment.encryptedEnvFile` of each tool. None deploys wrongly: a file that
// 116 would refuse is refused for each, and one of a tool the deploys don't decrypt yet stops too.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ENCRYPTION_TOOLS, type EncryptionTool, gitSync } from "@opscrew/core";
import {
  ageArmor,
  dotenvxFile,
  dotenvxValue,
  gitCryptBlob,
  openPgpMessage,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { readEncryptedEnvFile, readEncryptedEnvNames } from "./values-file";

const PLAIN = "written-in-plain-text";
const FILES: Readonly<
  Record<EncryptionTool, { path: string; good: string | Buffer; damaged?: string; plain?: string }>
> = {
  SOPS: {
    path: ".env.production",
    good: sopsDotenv({ API_KEY: sopsValue("one") }),
    damaged: `API_KEY=${sopsValue("one")}\n`,
    plain: sopsDotenv({ API_KEY: sopsValue("one"), LEAKED: PLAIN }),
  },
  dotenvx: {
    path: ".env.production",
    good: dotenvxFile([`API_KEY=${dotenvxValue("one")}`]),
    damaged: dotenvxFile([`API_KEY=${dotenvxValue("one")}`]).replace(
      /(DOTENV_PUBLIC_KEY="\w{20})\w+/,
      "$1",
    ),
    plain: dotenvxFile([`API_KEY=${dotenvxValue("one")}`, `LEAKED=${PLAIN}`]),
  },
  "git-crypt": { path: "config/prod.env", good: gitCryptBlob(), damaged: "\0GITCRYPT\0" },
  "git-secret": {
    path: ".env.production.secret",
    good: openPgpMessage(),
    damaged: "-----BEGIN PGP MESSAGE-----\n\nabcd\n",
  },
  age: { path: "prod.env.age", good: ageArmor("file"), damaged: ageArmor("file").slice(0, -30) },
};

function planWith(file: string): DeployPlan {
  const base = testPlan({});
  return DeployPlanSchema.parse({
    ...base,
    environment: { ...base.environment, runner: "server", encryptedEnvFile: file },
  });
}

async function projectOf(plan: DeployPlan) {
  const { root } = await createProject(plan);
  const deps = await createTestPhaseDeps({ root });
  const file = join(root, plan.environment?.encryptedEnvFile ?? "");
  const write = async (content: string | Buffer) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  return { root, deps, write };
}

const tools = Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[];

describe.each(tools)("environment.encryptedEnvFile encrypted with %s", (tool) => {
  const { path, good, damaged, plain } = FILES[tool];
  const plan = planWith(path);

  it("is recognised, and deploys or is refused as not decrypted yet", async () => {
    const { deps, write } = await projectOf(plan);
    await write(good);
    expect(await readEncryptedEnvFile(deps, plan)).toMatchObject({ tool });
    const names = readEncryptedEnvNames(deps, plan);
    if (ENCRYPTION_TOOLS[tool].deploys) {
      expect((await names)?.names).toEqual(new Set(["API_KEY"]));
    } else {
      await expect(names).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: `${path} is encrypted with ${tool}, and OpsCrew's deploys don't decrypt that yet. Nothing was changed.`,
      });
    }
  });

  it("is refused when it is missing, plain or damaged, or has a plain value", async () => {
    const { deps, write } = await projectOf(plan);
    await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow("does not exist");
    expect(await readEncryptedEnvFile(deps, plan)).toBeUndefined();

    await write(`API_KEY=${PLAIN}\n`);
    await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow("is not a SOPS-encrypted");
    expect(await readEncryptedEnvFile(deps, plan)).toBeUndefined();

    if (damaged !== undefined) {
      await write(damaged);
      await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow("is damaged");
    }
    if (plain !== undefined) {
      await write(plain);
      const refused = readEncryptedEnvNames(deps, plan);
      await expect(refused).rejects.toThrow("plain (unencrypted) values for LEAKED");
      await expect(refused).rejects.not.toThrow(PLAIN);
    }
  });
});

describe("a file that is open on this computer", () => {
  const git = (root: string, ...args: string[]) =>
    gitSync(["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      timeout: 30_000,
    });

  it.each(tools)(
    "counts as %s encrypted it only where the tool opens files in place",
    async (tool) => {
      const { path, good } = FILES[tool];
      const plan = planWith(path);
      const { root, deps, write } = await projectOf(plan);
      await write(good);
      git(root, "init", "-q");
      git(root, "-c", "core.autocrlf=false", "add", "-f", "--", path);
      git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "encrypted");
      await write(`API_KEY=${PLAIN}\n`);

      const found = await readEncryptedEnvFile(deps, plan);
      if (ENCRYPTION_TOOLS[tool].opensInPlace === undefined) {
        expect(found).toBeUndefined();
        await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow("is not a SOPS-encrypted");
      } else {
        expect(found).toMatchObject({ tool });
        await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow("don't decrypt that yet");
      }
    },
  );
});
