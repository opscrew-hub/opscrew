import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { LocalDocker } from "../deep";
import { scanElixirImage } from "./image";

const IMAGE = "opscrew-smoke/elixir-app:test";

interface FakeDocker extends LocalDocker {
  calls: string[][];
}

function fakeDocker(
  listing: string[],
  image: { env?: string[]; history?: string[] } = {},
): FakeDocker {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push([...args]);
      if (args[0] === "image" && args[1] === "inspect") {
        const env = image.env ?? [
          "PATH=/usr/local/bin:/usr/bin:/bin",
          "MIX_ENV=prod",
          "RELEASE_DISTRIBUTION=none",
          "ERL_EPMD_ADDRESS=127.0.0.1",
          "RELEASE_TMP=/tmp/elixir",
        ];
        return { exitCode: 0, stdout: `${JSON.stringify(env)}\n`, stderr: "" };
      }
      if (args[0] === "history") {
        const history = image.history ?? [
          'CMD ["/app/bin/demo", "start"]',
          "COPY /app/_build/prod/rel/demo ./ # buildkit",
        ];
        return { exitCode: 0, stdout: `${history.join("\n")}\n`, stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: [...listing, "opscrew-probe-done", ""].join("\n"),
        stderr: "",
      };
    },
  };
}

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);

describe("scanElixirImage", () => {
  it("passes a clean hardened Mix Release image without using the network", async () => {
    const docker = fakeDocker([]);
    expect(await scanElixirImage(docker, IMAGE)).toEqual([]);
    const [listing] = docker.calls;
    expect(listing).toEqual(
      expect.arrayContaining([
        "run",
        "--rm",
        "--network=none",
        "--memory=1g",
        "--entrypoint=/bin/sh",
        IMAGE,
      ]),
    );
  });

  it("fails closed when releases/COOKIE exists in the image filesystem", async () => {
    const findings = await scanElixirImage(fakeDocker(["cookie /app/releases/COOKIE"]), IMAGE);
    expect(rules(findings)).toEqual(["high elixir-image/cookie-in-image"]);
    expect(findings[0]).toMatchObject({
      category: "secret",
      source: "opscrew-elixir-image",
      evidence: "/app/releases/COOKIE",
    });
  });

  it("fails closed when image history runs mix release without removing COOKIE in the same layer", async () => {
    const findings = await scanElixirImage(
      fakeDocker([], {
        history: [
          "RUN /bin/sh -c rm -f _build/prod/rel/demo/releases/COOKIE",
          "RUN /bin/sh -c mix release",
        ],
      }),
      IMAGE,
    );
    expect(rules(findings)).toEqual(["high elixir-image/cookie-in-history"]);
    expect(findings[0]?.category).toBe("secret");
  });

  it("fails closed when SECRET_KEY_BASE or RELEASE_COOKIE is baked into image env or history without leaking the value", async () => {
    const secret = fakeSecret("generic-password");
    const cookie = fakeSecret("generic-password");

    const inEnv = await scanElixirImage(
      fakeDocker([], {
        env: [
          "RELEASE_DISTRIBUTION=none",
          "ERL_EPMD_ADDRESS=127.0.0.1",
          `SECRET_KEY_BASE=${secret}`,
          `RELEASE_COOKIE=${cookie}`,
        ],
      }),
      IMAGE,
    );
    expect(rules(inEnv).sort()).toEqual([
      "high elixir-image/baked-release-cookie",
      "high elixir-image/baked-secret-key-base",
    ]);
    expect(JSON.stringify(inEnv)).not.toContain(secret);
    expect(JSON.stringify(inEnv)).not.toContain(cookie);

    const inHistory = await scanElixirImage(
      fakeDocker([], {
        history: [`RUN SECRET_KEY_BASE=${secret} RELEASE_COOKIE=${cookie} mix compile`],
      }),
      IMAGE,
    );
    expect(rules(inHistory).sort()).toEqual([
      "high elixir-image/baked-release-cookie",
      "high elixir-image/baked-secret-key-base",
    ]);
    expect(JSON.stringify(inHistory)).not.toContain(secret);
    expect(JSON.stringify(inHistory)).not.toContain(cookie);
  });

  it("fails closed when RELEASE_DISTRIBUTION is not none (unless clustering opted in) or EPMD is exposed", async () => {
    const missingDist = await scanElixirImage(
      fakeDocker([], { env: ["MIX_ENV=prod", "ERL_EPMD_ADDRESS=127.0.0.1"] }),
      IMAGE,
    );
    expect(rules(missingDist)).toEqual(["high elixir-image/erlang-distribution"]);

    // Agrees with config.ts: releases/*/env.sh setting RELEASE_DISTRIBUTION=none passes when ENV omits it
    const envShDistNone = await scanElixirImage(
      fakeDocker(["env-sh-dist-none /app/releases/0.1.0/env.sh"], {
        env: ["MIX_ENV=prod", "ERL_EPMD_ADDRESS=127.0.0.1"],
      }),
      IMAGE,
    );
    expect(envShDistNone).toEqual([]);

    // Explicit ENV RELEASE_DISTRIBUTION=sname still fails even if env.sh marker is absent
    const explicitEnabled = await scanElixirImage(
      fakeDocker([], {
        env: ["MIX_ENV=prod", "RELEASE_DISTRIBUTION=sname", "ERL_EPMD_ADDRESS=127.0.0.1"],
      }),
      IMAGE,
    );
    expect(rules(explicitEnabled)).toEqual(["high elixir-image/erlang-distribution"]);

    const clusteringAllowed = await scanElixirImage(
      fakeDocker([], {
        env: ["MIX_ENV=prod", "RELEASE_DISTRIBUTION=name", "ERL_EPMD_ADDRESS=127.0.0.1"],
      }),
      IMAGE,
      { clustering: true },
    );
    expect(clusteringAllowed).toEqual([]);

    const epmdExposed = await scanElixirImage(
      fakeDocker([], {
        env: ["RELEASE_DISTRIBUTION=none", "ERL_EPMD_ADDRESS=0.0.0.0"],
      }),
      IMAGE,
    );
    expect(rules(epmdExposed)).toEqual(["high elixir-image/epmd-exposed"]);

    const epmdPort = await scanElixirImage(
      fakeDocker([], {
        history: ["EXPOSE map[4000/tcp:{} 4369/tcp:{}]"],
      }),
      IMAGE,
    );
    expect(rules(epmdPort)).toEqual(["high elixir-image/epmd-exposed"]);
  });

  it("fails closed when build tools or compilers remain in the final runtime stage", async () => {
    const findings = await scanElixirImage(
      fakeDocker(["build-tool /usr/local/bin/mix", "build-tool /usr/bin/gcc"]),
      IMAGE,
    );
    expect(rules(findings)).toEqual(["high elixir-image/build-tools"]);
    expect(findings[0]?.evidence).toContain("/usr/local/bin/mix");
  });

  it("throws a plain-English error when docker fails or the probe truncates", async () => {
    const failing: LocalDocker = {
      async run() {
        return { exitCode: 1, stdout: "", stderr: "No such image" };
      },
    };
    await expect(scanElixirImage(failing, IMAGE)).rejects.toThrow(/couldn't look inside/);

    const truncated: LocalDocker = {
      async run() {
        return { exitCode: 0, stdout: "cookie /app/releases/COOKIE\n", stderr: "" };
      },
    };
    await expect(scanElixirImage(truncated, IMAGE)).rejects.toThrow(/stopped before it finished/);
  });
});
