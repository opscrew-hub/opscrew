import type { CommandResult, Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { LocalDocker } from "../deep";
import { scanPhpImage } from "./image";

const IMAGE = "opscrew-smoke/app:test";

interface FakeDocker extends LocalDocker {
  calls: string[][];
}

/**
 * A docker that answers the listing run with `listing` (plus the end marker), the frankenphp start
 * with `start`, and `docker image inspect` and `docker history` with the image's `env` and
 * `history`.
 */
function fakeDocker(
  listing: string[],
  start: CommandResult = { exitCode: 0, stdout: "FrankenPHP v1.9.0", stderr: "" },
  image: { env?: string[]; history?: string[] } = {},
): FakeDocker {
  const calls: string[][] = [];
  return {
    calls,
    async run(args) {
      calls.push([...args]);
      if (args[0] === "image" && args[1] === "inspect") {
        const env = image.env ?? ["PATH=/usr/local/bin:/usr/bin:/bin", "APP_ENV=production"];
        return { exitCode: 0, stdout: `${JSON.stringify(env)}\n`, stderr: "" };
      }
      if (args[0] === "history") {
        const history = image.history ?? ['CMD ["php-fpm"]', "COPY /app /app # buildkit"];
        return { exitCode: 0, stdout: `${history.join("\n")}\n`, stderr: "" };
      }
      if (args.includes("--entrypoint=/bin/sh")) {
        return {
          exitCode: 0,
          stdout: [...listing, "opscrew-probe-done", ""].join("\n"),
          stderr: "",
        };
      }
      return start;
    },
  };
}

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);

describe("scanPhpImage", () => {
  it("passes a clean image, looking inside it without the network", async () => {
    const docker = fakeDocker([
      "frankenphp /usr/local/bin/frankenphp",
      "fpm-listen /usr/local/etc/php-fpm.d/www.conf:3:listen = /tmp/php-fpm.sock",
      "auth-json /app/vendor/acme/pkg/auth.json",
      "auth-json /app/node_modules/pkg/auth.json",
    ]);
    expect(await scanPhpImage(docker, IMAGE, "frankenphp-octane")).toEqual([]);
    const [listing, start] = docker.calls;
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
    expect(start).toEqual(
      expect.arrayContaining([
        "--network=none",
        "--memory=1g",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=10001:10001",
        "--entrypoint=/usr/local/bin/frankenphp",
        IMAGE,
        "version",
      ]),
    );
  });

  it("runs only the listing when the image has no frankenphp", async () => {
    const docker = fakeDocker([]);
    expect(await scanPhpImage(docker, IMAGE, "php-fpm")).toEqual([]);
    expect(docker.calls.filter((call) => call[0] === "run")).toHaveLength(1);
  });

  it("finds a Laravel configuration cached into the image", async () => {
    const findings = await scanPhpImage(
      fakeDocker(["baked-config /app/bootstrap/cache/config.php"]),
      IMAGE,
      "php-fpm",
    );
    expect(rules(findings)).toEqual(["high php-image/baked-config"]);
    expect(findings[0]).toMatchObject({
      category: "secret",
      source: "opscrew-php-image",
      evidence: "/app/bootstrap/cache/config.php",
    });
    expect(findings[0]?.remediation).toContain("config:cache");
  });

  it("finds Composer auth.json files left in the image, one finding each", async () => {
    const findings = await scanPhpImage(
      fakeDocker([
        "auth-json /app/auth.json",
        "auth-json /root/.composer/auth.json",
        "auth-json /app/vendor/acme/pkg/auth.json",
      ]),
      IMAGE,
      "swoole",
    );
    expect(rules(findings)).toEqual(["high php-image/auth-json", "high php-image/auth-json"]);
    expect(findings.map((f) => f.evidence).sort()).toEqual([
      "/app/auth.json",
      "/root/.composer/auth.json",
    ]);
    expect(findings[0]?.remediation).toContain("--mount=type=secret");
  });

  it("finds a file capability on frankenphp, by getcap or by a failed start", async () => {
    const byGetcap = await scanPhpImage(
      fakeDocker([
        "frankenphp /usr/local/bin/frankenphp",
        "frankenphp-caps /usr/local/bin/frankenphp cap_net_bind_service=ep",
      ]),
      IMAGE,
      "frankenphp-octane",
    );
    expect(rules(byGetcap)).toEqual(["high php-image/frankenphp-capability"]);
    expect(byGetcap[0]?.remediation).toContain("setcap -r /usr/local/bin/frankenphp");

    const byStart = await scanPhpImage(
      fakeDocker(["frankenphp /usr/local/bin/frankenphp"], {
        exitCode: 126,
        stdout: "",
        stderr: "exec /usr/local/bin/frankenphp: operation not permitted",
      }),
      IMAGE,
      "frankenphp-octane",
    );
    expect(rules(byStart)).toEqual(["high php-image/frankenphp-capability"]);
    expect(byStart[0]?.description).toContain("operation not permitted");
  });

  it("finds PHP-FPM still listening on TCP, as the php image's docker.conf or zz-docker.conf does", async () => {
    const findings = await scanPhpImage(
      fakeDocker([
        "fpm-listen /usr/local/etc/php-fpm.d/www.conf:5:listen = /tmp/php-fpm.sock",
        "fpm-listen /usr/local/etc/php-fpm.d/www.conf:41:listen = 127.0.0.1:9000",
        "fpm-listen /usr/local/etc/php-fpm.d/www.conf:42:listen = [::1]:9000",
        "fpm-listen /usr/local/etc/php-fpm.d/zz-docker.conf:4:listen = 9000",
        "fpm-listen /usr/local/etc/php-fpm.d/docker.conf:19:listen = 9000",
        "fpm-listen /usr/local/etc/php-fpm.d/extra.conf:2:  listen = 0.0.0.0:9001",
      ]),
      IMAGE,
      "php-fpm",
    );
    expect(rules(findings)).toEqual([
      "high php-image/fpm-tcp-listen",
      "high php-image/fpm-tcp-listen",
      "high php-image/fpm-tcp-listen",
    ]);
    expect(findings.map((f) => f.evidence).sort()).toEqual([
      "/usr/local/etc/php-fpm.d/docker.conf:19",
      "/usr/local/etc/php-fpm.d/extra.conf:2",
      "/usr/local/etc/php-fpm.d/zz-docker.conf:4",
    ]);
    for (const file of ["docker.conf:", "zz-docker.conf:"]) {
      const own = findings.find((f) => f.evidence?.includes(`/${file}`));
      expect(own?.remediation).toContain(
        "rm -f /usr/local/etc/php-fpm.d/docker.conf /usr/local/etc/php-fpm.d/zz-docker.conf",
      );
    }
  });

  it("finds compilers in a Swoole image's final stage only", async () => {
    const listing = ["compiler /usr/bin/gcc", "compiler /usr/bin/make"];
    const findings = await scanPhpImage(fakeDocker(listing), IMAGE, "swoole");
    expect(rules(findings)).toEqual(["high php-image/compilers"]);
    expect(findings[0]?.evidence).toBe("/usr/bin/gcc, /usr/bin/make");
    expect(await scanPhpImage(fakeDocker(listing), IMAGE, "php-fpm")).toEqual([]);
  });

  it("fails with what to do when it can't look inside the image", async () => {
    const failing: LocalDocker = {
      run: async () => ({
        exitCode: 125,
        stdout: "",
        stderr: "Unable to find image 'opscrew-smoke/app:test' locally",
      }),
    };
    await expect(scanPhpImage(failing, IMAGE, "php-fpm")).rejects.toThrow(
      /couldn't look inside the image opscrew-smoke\/app:test \(Unable to find image.*\)\. Build it/i,
    );
    const cut: LocalDocker = {
      run: async () => ({ exitCode: 0, stdout: "compiler /usr/bin/gcc\n", stderr: "" }),
    };
    await expect(scanPhpImage(cut, IMAGE, "swoole")).rejects.toThrow(/stopped before it finished/);
  });

  it("finds COMPOSER_AUTH in the image's environment or history, naming it only", async () => {
    const token = fakeSecret("github-token");
    const auth = `{"github-oauth":{"github.com":"${token}"}}`;
    const inEnv = await scanPhpImage(
      fakeDocker([], undefined, { env: ["PATH=/usr/bin", `COMPOSER_AUTH=${auth}`] }),
      IMAGE,
      "php-fpm",
    );
    expect(rules(inEnv)).toEqual(["high php-image/composer-auth"]);
    expect(inEnv[0]).toMatchObject({ category: "secret", evidence: "image environment" });
    const inHistory = await scanPhpImage(
      fakeDocker([], undefined, {
        history: [`RUN |1 COMPOSER_AUTH=${auth} /bin/sh -c composer install # buildkit`],
      }),
      IMAGE,
      "php-fpm",
    );
    expect(rules(inHistory)).toEqual(["high php-image/composer-auth"]);
    expect(inHistory[0]).toMatchObject({ evidence: "image history" });
    expect(JSON.stringify([...inEnv, ...inHistory])).not.toContain(token);
    expect(inHistory[0]?.remediation).toContain("--mount=type=secret");
    const secretMount = await scanPhpImage(
      fakeDocker([], undefined, {
        env: ["COMPOSER_AUTH="],
        history: [
          "RUN --mount=type=secret,id=composer_auth,env=COMPOSER_AUTH /bin/sh -c composer install # buildkit",
        ],
      }),
      IMAGE,
      "php-fpm",
    );
    expect(secretMount).toEqual([]);
  });

  it("fails with what to do when frankenphp's start times out", async () => {
    await expect(
      scanPhpImage(
        fakeDocker(["frankenphp /usr/local/bin/frankenphp"], {
          exitCode: 137,
          stdout: "",
          stderr: "",
          timedOut: true,
        }),
        IMAGE,
        "frankenphp-octane",
      ),
    ).rejects.toThrow(/frankenphp version didn't finish/);
  });

  it("fails with what to do when it can't read the image's environment or history", async () => {
    const docker = fakeDocker([]);
    const broken: LocalDocker = {
      run: async (args, options) =>
        args[0] === "history"
          ? { exitCode: 1, stdout: "", stderr: "Error response from daemon: no such image" }
          : docker.run(args, options),
    };
    await expect(scanPhpImage(broken, IMAGE, "php-fpm")).rejects.toThrow(
      /couldn't read the history of the image opscrew-smoke\/app:test \(Error response from daemon: no such image\)/,
    );
  });
});
