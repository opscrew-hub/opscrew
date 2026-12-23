import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { LocalDocker } from "../deep";
import { scanJsImage } from "./image";

const IMAGE = "opscrew-smoke/js-app:test";
const ENV = ["NODE_ENV=production", "PORT=3000"];

/** A Docker whose container prints `listing` for an image with `env` and `history`. */
function fakeDocker(
  listing: string[],
  { env = ENV, history = [] }: { env?: string[]; history?: string[] } = {},
): LocalDocker & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push([...args]);
      const stdout =
        args[0] === "image"
          ? JSON.stringify(env)
          : args[0] === "history"
            ? history.join("\n")
            : [...listing, "opscrew-probe-done"].join("\n");
      return { exitCode: 0, stdout: `${stdout}\n`, stderr: "" };
    },
  };
}

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);

describe("scanJsImage", () => {
  it("passes a clean image, looked into without the network", async () => {
    const docker = fakeDocker([], {
      history: [
        "RUN /bin/sh -c bun install --frozen-lockfile # buildkit",
        "ENV NODE_ENV=production",
      ],
    });
    expect(await scanJsImage(docker, IMAGE)).toEqual([]);
    expect(docker.calls[0]).toEqual(
      expect.arrayContaining(["run", "--rm", "--network=none", "--memory=1g", IMAGE]),
    );
  });

  it("refuses a registry token in the environment or history, without its value", async () => {
    const token = fakeSecret("generic-password");
    for (const image of [
      { env: [...ENV, `NPM_TOKEN=${token}`] },
      { history: [`RUN |1 NPM_TOKEN=${token} /bin/sh -c bun install`] },
      { history: [`RUN /bin/sh -c echo "//registry.npmjs.org/:_authToken=${token}" > .npmrc`] },
      { history: [`ENV NODE_AUTH_TOKEN=${token}`] },
    ]) {
      const findings = await scanJsImage(fakeDocker([], image), IMAGE);
      expect(rules(findings), Object.keys(image)[0]).toEqual(["high js-image/npm-token"]);
      expect(JSON.stringify(findings)).not.toContain(token);
    }
  });

  it("refuses files that hold a token or the app's variables, by path", async () => {
    const docker = fakeDocker(["token-file /app/.npmrc", "env-file /app/.env"]);
    const findings = await scanJsImage(docker, IMAGE);
    expect(findings.map((f) => [f.ruleId, f.category, f.evidence])).toEqual(
      expect.arrayContaining([
        ["js-image/npm-token", "secret", "/app/.npmrc"],
        ["js-image/env-file", "secret", "/app/.env"],
      ]),
    );
    expect(findings).toHaveLength(2);
  });

  it("refuses an image without NODE_ENV=production", async () => {
    for (const env of [["PORT=3000"], ["NODE_ENV=development"]]) {
      expect(rules(await scanJsImage(fakeDocker([], { env }), IMAGE))).toEqual([
        "high js-image/node-env",
      ]);
    }
  });

  it("says what to do when Docker can't run the image", async () => {
    const docker: LocalDocker = {
      run: async () => ({ exitCode: 125, stdout: "", stderr: "No such image" }),
    };
    await expect(scanJsImage(docker, IMAGE)).rejects.toThrow(/couldn't look inside the image/);
  });
});
