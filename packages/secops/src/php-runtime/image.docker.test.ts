/**
 * {@link scanPhpImage} on a real image: the official php-fpm Alpine image, pinned by digest, still
 * has its own pool config listening on port 9000 (`listen = 9000`, in `docker.conf` now, in
 * `zz-docker.conf` in older images), which the probe must find.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Docker that can pull the image.
 */
import { NodeCommandRunner } from "@opscrew/core";
import { afterAll, describe, expect, it } from "vitest";
import { localDocker } from "../deep";
import { scanPhpImage } from "./image";

/** The official `php:8.3-fpm-alpine`, by its multi-arch index digest. */
const PHP_FPM_ALPINE =
  "php:8.3-fpm-alpine@sha256:c8f8593595e14091f783372428a28841ec77a4604378ebcaaae5c0471af5fe7a";
const TEN_MINUTES = 600_000;

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) {
  console.warn(`Skipping the PHP image-layer check on a real image: ${SKIP}.`);
}

describe.skipIf(SKIP !== undefined)("scanPhpImage on the official php-fpm image", () => {
  const docker = localDocker(new NodeCommandRunner({ defaultTimeoutMs: TEN_MINUTES }));

  let pulled = false;

  // Remove the image by its digest only when this test pulled it, leaving one already there alone.
  afterAll(async () => {
    if (pulled) await docker.run(["image", "rm", PHP_FPM_ALPINE], { timeoutMs: 60_000 });
  });

  it(
    "finds the php image's own pool config still listening on port 9000",
    async () => {
      const present = await docker.run(["image", "inspect", PHP_FPM_ALPINE], { timeoutMs: 60_000 });
      if (present.exitCode !== 0) {
        const pull = await docker.run(["pull", PHP_FPM_ALPINE], { timeoutMs: TEN_MINUTES });
        expect(pull.exitCode, pull.stderr).toBe(0);
        pulled = true;
      }
      const findings = await scanPhpImage(docker, PHP_FPM_ALPINE, "php-fpm");
      expect(findings.map((f) => `${f.ruleId} ${f.evidence}`)).toEqual([
        "php-image/fpm-tcp-listen /usr/local/etc/php-fpm.d/docker.conf:19",
      ]);
    },
    TEN_MINUTES,
  );
});
