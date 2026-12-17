import { describe, expect, it } from "vitest";
import { IMAGES, PECL_EXTENSIONS, PHP_IMAGE_EXTENSIONS, peclTarballUrl } from "../pins";
import { phpExtensionLines, phpExtensionProblem } from "./extensions";

describe("phpExtensionLines", () => {
  it("builds the extensions from the image's PHP source with the pinned installer, then removes it", () => {
    expect(phpExtensionLines("8.3", ["pdo_mysql", "intl"])).toEqual([
      `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions /usr/local/bin/install-php-extensions`,
      "RUN install-php-extensions intl pdo_mysql \\",
      "    && rm -f /usr/local/bin/install-php-extensions",
    ]);
  });

  it("checks each PECL tarball against its pinned SHA-256 and builds it from that copy", () => {
    const { version, sha256 } = PECL_EXTENSIONS.redis;
    expect(phpExtensionLines("8.4", ["redis", "intl"])).toEqual([
      `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions /usr/local/bin/install-php-extensions`,
      `ADD --checksum=sha256:${sha256} ${peclTarballUrl("redis", version)} /tmp/opscrew-pecl/redis.tgz`,
      "RUN mkdir /tmp/opscrew-pecl/redis \\",
      "    && tar -xzf /tmp/opscrew-pecl/redis.tgz -C /tmp/opscrew-pecl/redis \\",
      `    && mv /tmp/opscrew-pecl/redis/package.xml /tmp/opscrew-pecl/redis/redis-${version}/ \\`,
      `    && install-php-extensions intl /tmp/opscrew-pecl/redis/redis-${version} \\`,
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

  it("leaves out the modules the pinned image already loads", () => {
    // What Laravel's packages require (examples/laravel-app): all loaded by the official image.
    const laravel = ["dom", "fileinfo", "iconv", "libxml", "mbstring", "openssl", "session"];
    expect(phpExtensionLines("8.4", [...laravel, "tokenizer", "xmlwriter", "posix"])).toEqual([]);
    expect(phpExtensionLines("8.2", ["opcache", "ctype", "pdo_mysql", "curl"])).toEqual([
      `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions /usr/local/bin/install-php-extensions`,
      "RUN install-php-extensions pdo_mysql \\",
      "    && rm -f /usr/local/bin/install-php-extensions",
    ]);
    // PHP 8.5 adds its URI and HTML parser modules.
    expect(phpExtensionLines("8.5", ["uri", "lexbor"])).toEqual([]);
    expect(() => phpExtensionLines("8.4", ["uri"])).toThrow(/"uri", and PHP 8\.4's image/);
  });

  it("knows every PHP minor's image modules, none of them a pinned build", () => {
    for (const modules of Object.values(PHP_IMAGE_EXTENSIONS)) {
      expect(modules).toContain("mbstring");
      for (const name of modules) {
        expect(name).toBe(name.toLowerCase());
        expect(Object.hasOwn(PECL_EXTENSIONS, name)).toBe(false);
      }
    }
  });

  it("refuses an extension OpsCrew has no pin for", () => {
    expect(() => phpExtensionLines("8.3", ["opcache", "xdebug"])).toThrow(
      /^OpsCrew has no pinned version of the PHP extension "xdebug", and PHP 8\.3's image doesn't load it/,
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

describe("phpExtensionProblem", () => {
  it("has no problem with an extension the image loads, builds from source or has a pin for", () => {
    for (const name of ["mbstring", "intl", "redis"]) {
      expect(phpExtensionProblem("8.4", name)).toBeUndefined();
    }
  });

  it("says why each other extension can't be built, as phpExtensionLines refuses it", () => {
    for (const [minor, name] of [
      ["8.4", "grpc"],
      ["8.2", "openswoole"],
      ["8.4", "swoole"],
    ] as const) {
      const problem = phpExtensionProblem(minor, name);
      expect(problem).toBeDefined();
      expect(() => phpExtensionLines(minor, [name])).toThrow(problem);
    }
    expect(phpExtensionProblem("8.2", "openswoole")).toBe(
      "OpsCrew has no verified pin of openswoole for PHP 8.2 (only 8.3, 8.4, 8.5): set app.build.phpVersion to one of those, or remove openswoole.",
    );
  });
});
