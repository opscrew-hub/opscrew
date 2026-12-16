import { describe, expect, it } from "vitest";
import { IMAGES, PECL_EXTENSIONS, peclTarballUrl } from "../pins";
import { phpExtensionLines } from "./extensions";

describe("phpExtensionLines", () => {
  it("builds the extensions from the image's PHP source with the pinned installer, then removes it", () => {
    expect(phpExtensionLines("8.3", ["pdo_mysql", "opcache", "intl"])).toEqual([
      `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions /usr/local/bin/install-php-extensions`,
      "RUN install-php-extensions intl opcache pdo_mysql \\",
      "    && rm -f /usr/local/bin/install-php-extensions",
    ]);
  });

  it("checks each PECL tarball against its pinned SHA-256 and builds it from that copy", () => {
    const { version, sha256 } = PECL_EXTENSIONS.redis;
    expect(phpExtensionLines("8.4", ["redis", "opcache"])).toEqual([
      `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions /usr/local/bin/install-php-extensions`,
      `ADD --checksum=sha256:${sha256} ${peclTarballUrl("redis", version)} /tmp/opscrew-pecl/redis.tgz`,
      "RUN mkdir /tmp/opscrew-pecl/redis \\",
      "    && tar -xzf /tmp/opscrew-pecl/redis.tgz -C /tmp/opscrew-pecl/redis \\",
      `    && mv /tmp/opscrew-pecl/redis/package.xml /tmp/opscrew-pecl/redis/redis-${version}/ \\`,
      `    && install-php-extensions opcache /tmp/opscrew-pecl/redis/redis-${version} \\`,
      "    && rm -rf /tmp/opscrew-pecl /usr/local/bin/install-php-extensions",
    ]);
  });

  it("names each extension once, in a fixed order", () => {
    const lines = phpExtensionLines("8.2", ["zip", "intl", "zip"]).join("\n");
    expect(lines).toContain("install-php-extensions intl zip \\");
  });

  it("installs nothing for no extensions", () => {
    expect(phpExtensionLines("8.4", [])).toEqual([]);
  });

  it("refuses an extension OpsCrew has no pin for", () => {
    expect(() => phpExtensionLines("8.3", ["opcache", "xdebug"])).toThrow(
      'OpsCrew has no pinned version of the PHP extension "xdebug"',
    );
    expect(() => phpExtensionLines("8.3", ["redis; id"])).toThrow(/"redis; id"/);
  });

  it("refuses a PECL extension on a PHP minor its pin leaves out", () => {
    expect(() => phpExtensionLines("8.2", ["openswoole"])).toThrow(
      /OpsCrew has no verified pin of openswoole for PHP 8\.2/,
    );
  });

  it("leaves the extensions built with their own flags to their runtime", () => {
    expect(() => phpExtensionLines("8.4", ["swoole"])).toThrow(
      /swoole is built with its own configure flags, only in the "swoole" runtime's image/,
    );
  });
});
