import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { LocalDocker } from "../deep";
import { scanRubyImage } from "./image";

const IMAGE = "opscrew-smoke/ruby-app:test";
const ENV = ["RAILS_ENV=production", "RACK_ENV=production"];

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

describe("scanRubyImage", () => {
  it("passes a clean image, looked into without the network", async () => {
    const docker = fakeDocker([], {
      history: ["RUN /bin/sh -c SECRET_KEY_BASE_DUMMY=1 rails assets:precompile", "ENV PORT=3000"],
    });
    expect(await scanRubyImage(docker, IMAGE)).toEqual([]);
    expect(docker.calls[0]).toEqual(
      expect.arrayContaining(["run", "--rm", "--network=none", "--memory=1g", IMAGE]),
    );
  });

  it("refuses a key file and names it", async () => {
    const findings = await scanRubyImage(fakeDocker(["key-file /app/config/master.key"]), IMAGE);
    expect(rules(findings)).toEqual(["high ruby-image/key-file"]);
    expect(findings[0]).toMatchObject({
      category: "secret",
      evidence: "/app/config/master.key",
    });
  });

  it("refuses a key in the image's environment or history, without its value", async () => {
    const key = fakeSecret("generic-password");
    const cases = [
      { env: [...ENV, `SECRET_KEY_BASE=${key}`] },
      { history: [`RUN |1 RAILS_MASTER_KEY=${key} /bin/sh -c rails assets:precompile`] },
      { history: [`RUN |2 PORT=1 SECRET_KEY_BASE=${key} /bin/sh -c rails assets:precompile`] },
      { history: [`RUN /bin/sh -c RAILS_MASTER_KEY=${key} rails assets:precompile`] },
    ];
    for (const image of cases) {
      const findings = await scanRubyImage(fakeDocker([], image), IMAGE);
      expect(rules(findings), JSON.stringify(Object.keys(image))).toEqual([
        "high ruby-image/baked-key",
      ]);
      expect(JSON.stringify(findings)).not.toContain(key);
    }
  });

  it("refuses compilers and a development environment", async () => {
    const docker = fakeDocker(["compiler /usr/bin/gcc", "compiler /usr/bin/make"], {
      env: ["RAILS_ENV=development"],
    });
    const findings = await scanRubyImage(docker, IMAGE);
    expect(rules(findings).sort()).toEqual([
      "high ruby-image/compilers",
      "high ruby-image/rails-env",
    ]);
  });

  it("says what to do when Docker can't run the image", async () => {
    const docker: LocalDocker = {
      run: async () => ({ exitCode: 125, stdout: "", stderr: "No such image" }),
    };
    await expect(scanRubyImage(docker, IMAGE)).rejects.toThrow(/couldn't look inside the image/);
  });
});
