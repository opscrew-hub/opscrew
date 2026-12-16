// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are PHP-FPM and RoadRunner placeholders, not JavaScript templates.
import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { checkPhpRuntimeConfig, type PhpRuntimeConfigInput, type PhpRuntimeFile } from "./config";

const PIN = `sha256:${"a".repeat(64)}`;

/** A hardened Dockerfile in the shape the renderers write: secrets only through a BuildKit mount. */
function dockerfile(final: string[], extra: string[] = []): PhpRuntimeFile {
  return {
    path: "Dockerfile",
    content: [
      `FROM composer:2.8@${PIN} AS vendor`,
      "WORKDIR /app",
      "RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH \\",
      "    composer install --no-dev --no-scripts --no-interaction",
      "RUN curl -fsSL https://example.org/tool.tar.gz -o /tmp/tool.tar.gz",
      `FROM php:8.3-cli-bookworm@${PIN} AS runtime`,
      ...extra,
      "WORKDIR /app",
      "COPY --from=vendor /app /app",
      "USER 10001:10001",
      ...final,
      "",
    ].join("\n"),
  };
}

const RR_YAML = `version: "3"
rpc:
  listen: tcp://127.0.0.1:6001
server:
  command: "php worker.php"
  relay: pipes
http:
  address: 0.0.0.0:8080
  middleware: ["static"]
  static:
    dir: public
  pool:
    num_workers: 4
metrics:
  address: 127.0.0.1:2112
status:
  address: localhost:2114
logs:
  mode: production
`;

const OCTANE_RR =
  'CMD ["php", "artisan", "octane:start", "--server=roadrunner", "--host=0.0.0.0", "--port=8080", "--rpc-host=127.0.0.1", "--rpc-port=6001", "--workers=4", "--no-interaction"]';
const OCTANE_FRANKEN =
  'CMD ["php", "artisan", "octane:start", "--server=frankenphp", "--host=0.0.0.0", "--port=8080", "--admin-port=2019", "--workers=4", "--no-interaction"]';
/** FrankenPHP started directly, as OpsCrew's frankenphp-octane image does (T8305). */
const FRANKEN_DIRECT = 'CMD ["frankenphp", "run", "--config", "/etc/frankenphp/Caddyfile"]';
/** A Caddyfile like OpsCrew's for frankenphp-octane: Caddy's admin API off. */
const CADDYFILE_OFF = `{
  admin off
  frankenphp {
    worker {
      file /app/public/frankenphp-worker.php
      num 4
    }
  }
}
:8080 {
  root * /app/public
  php_server
}
`;

function check(
  input: Partial<PhpRuntimeConfigInput> & Pick<PhpRuntimeConfigInput, "files">,
): Finding[] {
  return checkPhpRuntimeConfig({ runtime: "php-fpm", framework: "php", ...input });
}

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);

describe("checkPhpRuntimeConfig: hardened output passes", () => {
  it("passes a RoadRunner Octane image with its .rr.yaml", () => {
    const findings = check({
      runtime: "roadrunner",
      framework: "laravel",
      https: true,
      env: { OCTANE_HTTPS: "true" },
      files: [dockerfile([OCTANE_RR]), { path: ".rr.yaml", content: RR_YAML }],
    });
    expect(findings).toEqual([]);
  });

  it("passes a standalone RoadRunner image that runs rr serve with Octane's allowed overrides", () => {
    const findings = check({
      runtime: "roadrunner",
      framework: "php",
      files: [
        dockerfile([
          'CMD ["rr", "serve", "-c", "/app/.rr.yaml", "-o", "http.static.dir=public", "-o", "http.middleware=static", "-o", "logs.level=warn", "-o", "version=3"]',
        ]),
        { path: ".rr.yaml", content: RR_YAML },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("passes a FrankenPHP Octane image started directly, with Caddy's admin API off", () => {
    const findings = check({
      runtime: "frankenphp-octane",
      framework: "laravel",
      https: true,
      env: { OCTANE_HTTPS: "true" },
      files: [
        dockerfile([FRANKEN_DIRECT]),
        { path: "etc/frankenphp/Caddyfile", content: CADDYFILE_OFF },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("passes a hardened PHP-FPM pool and Laravel app files", () => {
    const findings = check({
      framework: "laravel",
      files: [
        dockerfile(['ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/opscrew-entrypoint"]']),
        {
          path: "opscrew/php/www.conf",
          content: [
            "[www]",
            "; no user or group: the container runs as uid 10001",
            "listen = /tmp/php-fpm.sock",
            "pm = static",
            "pm.max_children = ${OPSCREW_FPM_MAX_CHILDREN}",
            "ping.path = /__fpm_ping",
            "clear_env = yes",
            "",
          ].join("\n"),
        },
        {
          path: "opscrew/php/entrypoint.sh",
          content: [
            "#!/bin/sh",
            "set -eu",
            "# curl https://example.org is only a comment",
            "php artisan config:cache",
            "curl -fsS http://127.0.0.1:8080/up >/dev/null || true",
            'exec "$@"',
            "",
          ].join("\n"),
        },
        {
          path: "bootstrap/app.php",
          content:
            "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: ['10.0.0.0/8']);\n  })->create();\n",
        },
        {
          path: "config/app.php",
          content: "<?php\nreturn ['name' => env('APP_NAME', 'Laravel')];\n",
        },
        {
          path: "app/Models/User.php",
          content:
            "<?php\n// env('NOT_A_CALL') in a comment\n$x = $this->env('X'); $y = App::env('Y'); $z = getenv('Z');\n",
        },
        { path: "public/.htaccess", content: "RewriteEngine On\n" },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("passes a WordPress site whose wp-config disallows file changes", () => {
    const findings = check({
      framework: "wordpress",
      files: [
        dockerfile(['CMD ["php-fpm"]']),
        {
          path: "wp-config.php",
          content:
            "<?php\ndefine( 'DISALLOW_FILE_MODS', true );\nrequire ABSPATH . 'wp-settings.php';\n",
        },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("passes Bedrock, which disallows file changes in config/application.php", () => {
    const findings = check({
      framework: "wordpress",
      files: [
        {
          path: "web/wp-config.php",
          content: "<?php\nrequire dirname(__DIR__) . '/vendor/autoload.php';\n",
        },
        {
          path: "config/application.php",
          content: "<?php\nConfig::define('DISALLOW_FILE_MODS', true);\n",
        },
      ],
    });
    expect(findings).toEqual([]);
  });
});

describe("checkPhpRuntimeConfig: RoadRunner", () => {
  const rr = (content: string, extra: PhpRuntimeFile[] = []) =>
    check({
      runtime: "roadrunner",
      framework: "php",
      files: [{ path: ".rr.yaml", content }, ...extra],
    });

  it('refuses a config without version "3"', () => {
    for (const content of [
      RR_YAML.replace('version: "3"', 'version: "2.7"'),
      RR_YAML.replace('version: "3"\n', ""),
    ]) {
      const findings = rr(content);
      expect(rules(findings)).toEqual(["high php-runtime/rr-version"]);
      expect(findings[0]).toMatchObject({ file: ".rr.yaml" });
      expect(findings[0]?.remediation).toContain('version: "3"');
    }
  });

  it("refuses a config it can't read", () => {
    expect(rules(rr("version: [3\n"))).toEqual(["high php-runtime/rr-config"]);
  });

  it("refuses an RPC listener other than tcp://127.0.0.1:6001", () => {
    for (const listen of ["tcp://127.0.0.1:6081", "tcp://0.0.0.0:6001", "tcp://:6001"]) {
      const findings = rr(RR_YAML.replace("tcp://127.0.0.1:6001", listen));
      expect(rules(findings)).toEqual(["high php-runtime/rr-rpc"]);
      expect(findings[0]).toMatchObject({ file: ".rr.yaml", line: 3 });
    }
  });

  it("refuses a non-loopback listener off port 8080, and any other listener on 8080", () => {
    expect(rules(rr(RR_YAML.replace("127.0.0.1:2112", "0.0.0.0:2112")))).toEqual([
      "high php-runtime/rr-listener",
    ]);
    expect(rules(rr(RR_YAML.replace("127.0.0.1:2112", "127.0.0.1:8080")))).toEqual([
      "high php-runtime/rr-listener",
    ]);
    expect(rules(rr(`${RR_YAML}grpc:\n  listen: tcp://:9001\n`))).toEqual([
      "high php-runtime/rr-listener",
    ]);
    expect(rules(rr(RR_YAML.replace("relay: pipes", "relay: tcp://0.0.0.0:7000")))).toEqual([
      "high php-runtime/rr-listener",
    ]);
    expect(rules(rr(RR_YAML.replace("relay: pipes", "relay: tcp://127.0.0.1:7000")))).toEqual([]);
    expect(rules(rr(RR_YAML.replace("tcp://127.0.0.1:6001", "unix:///tmp/rr-rpc.sock")))).toEqual(
      [],
    );
  });

  it("refuses a listener whose address it can't resolve", () => {
    expect(rules(rr(RR_YAML.replace("127.0.0.1:2112", "${METRICS_ADDR}")))).toEqual([
      "high php-runtime/rr-listener",
    ]);
    expect(rules(rr(RR_YAML.replace("127.0.0.1:2112", "${METRICS_ADDR:-127.0.0.1:2112}")))).toEqual(
      [],
    );
  });

  it("refuses privileged ports and server.user", () => {
    expect(rules(rr(RR_YAML.replace("0.0.0.0:8080", "0.0.0.0:80")))).toContain(
      "high php-runtime/rr-privileged-port",
    );
    expect(
      rules(rr(RR_YAML.replace("  relay: pipes", "  relay: pipes\n  user: www-data"))),
    ).toEqual(["high php-runtime/rr-server-user"]);
  });

  it("refuses Octane's RoadRunner start without loopback RPC on 6001", () => {
    const start = (flags: string) =>
      check({
        runtime: "roadrunner",
        framework: "laravel",
        files: [
          {
            path: "opscrew/php/entrypoint.sh",
            content: `#!/bin/sh\nexec php artisan octane:start --server=roadrunner \\\n  --host=0.0.0.0 --port=8080 ${flags}\n`,
          },
        ],
      });
    expect(start("--rpc-host=127.0.0.1 --rpc-port=6001")).toEqual([]);
    expect(start("--rpc-host 127.0.0.1 --rpc-port 6001")).toEqual([]);
    for (const flags of [
      "",
      "--rpc-port=6001",
      "--rpc-host=0.0.0.0 --rpc-port=6001",
      "--rpc-host=127.0.0.1 --rpc-port=8080",
    ]) {
      const findings = start(flags);
      expect(rules(findings)).toEqual(["high php-runtime/rr-rpc"]);
      expect(findings[0]).toMatchObject({ file: "opscrew/php/entrypoint.sh", line: 2 });
    }
  });

  it("refuses rr serve overrides outside Octane's http.static, http.middleware and logs", () => {
    const serve = (override: string) =>
      check({
        runtime: "roadrunner",
        framework: "php",
        files: [dockerfile([`CMD rr serve -c /app/.rr.yaml -o ${override}`])],
      });
    expect(rules(serve("http.pool.num_workers=8"))).toEqual(["high php-runtime/rr-override"]);
    expect(rules(serve("server.user=root"))).toEqual(["high php-runtime/rr-override"]);
    expect(rules(serve("rpc.listen=tcp://0.0.0.0:6001"))).toEqual(["high php-runtime/rr-rpc"]);
    expect(rules(serve("version=2.7"))).toEqual(["high php-runtime/rr-version"]);
    expect(rules(serve("logs.output=stdout"))).toEqual([]);
  });

  it("refuses the repository's own rr binary", () => {
    const findings = check({
      runtime: "roadrunner",
      framework: "laravel",
      files: [{ path: "rr", content: "" }],
    });
    expect(rules(findings)).toEqual(["high php-runtime/rr-repo-binary"]);
    expect(findings[0]?.remediation).toContain("Delete");
    expect(
      rules(
        check({
          runtime: "roadrunner",
          framework: "php",
          files: [dockerfile(['CMD ["./rr", "serve"]'])],
        }),
      ),
    ).toEqual(["high php-runtime/rr-repo-binary"]);
    expect(rules(check({ runtime: "php-fpm", files: [{ path: "rr", content: "" }] }))).toEqual([]);
  });
});

describe("checkPhpRuntimeConfig: FrankenPHP's Caddy admin API", () => {
  const franken = (input: Partial<PhpRuntimeConfigInput>) =>
    check({ runtime: "frankenphp-octane", framework: "laravel", files: [], ...input });
  const caddy = (content: string, env: Record<string, string> = {}) =>
    franken({ env, files: [{ path: "Caddyfile", content }] });
  const site = ":8080 {\n  root * public\n  php_server\n}\n";

  it("accepts a Caddyfile whose global options turn the admin API off", () => {
    expect(caddy(CADDYFILE_OFF)).toEqual([]);
    expect(caddy(`{\n  admin "off"\n}\n${site}`)).toEqual([]);
    expect(
      caddy(`{\n  {$CADDY_GLOBAL_OPTIONS}\n}\n${site}`, { CADDY_GLOBAL_OPTIONS: "admin off" }),
    ).toEqual([]);
  });

  it("refuses a Caddyfile that turns the admin API on, on loopback or elsewhere", () => {
    for (const admin of [
      "admin localhost:2019",
      "admin 0.0.0.0:2019",
      "admin {$CADDY_SERVER_ADMIN_HOST}:{$CADDY_SERVER_ADMIN_PORT}",
      "admin {\n    origins localhost\n  }",
      "admin",
    ]) {
      const findings = caddy(`{\n  ${admin}\n}\n${site}`, {
        CADDY_SERVER_ADMIN_HOST: "localhost",
        CADDY_SERVER_ADMIN_PORT: "2019",
      });
      expect(rules(findings), admin).toEqual(["high php-runtime/caddy-admin"]);
      expect(findings[0], admin).toMatchObject({ file: "Caddyfile", line: 2 });
      expect(findings[0]?.remediation, admin).toContain('"admin off"');
    }
  });

  it("refuses a Caddyfile that leaves the admin API on by having no admin option", () => {
    const global = caddy(`# OpsCrew\n{\n  frankenphp\n}\n${site}`);
    expect(rules(global)).toEqual(["high php-runtime/caddy-admin"]);
    expect(global[0]).toMatchObject({ file: "Caddyfile", line: 2 });
    expect(global[0]?.description).toContain("localhost:2019");
    const none = caddy(site);
    expect(rules(none)).toEqual(["high php-runtime/caddy-admin"]);
    expect(none[0]).toMatchObject({ file: "Caddyfile" });
    expect(none[0]?.line).toBeUndefined();
  });

  it("refuses octane:start for FrankenPHP, whose own Caddyfile turns the admin API on", () => {
    const start = franken({ files: [dockerfile([OCTANE_FRANKEN])] });
    expect(rules(start)).toEqual(["high php-runtime/caddy-admin"]);
    expect(start[0]).toMatchObject({ file: "Dockerfile" });
    // The runtime names the server when --server is left out.
    const implicit = franken({
      files: [{ path: "start.sh", content: "exec php artisan octane:start --port=8080\n" }],
    });
    expect(rules(implicit)).toEqual(["high php-runtime/caddy-admin"]);
    expect(implicit[0]).toMatchObject({ file: "start.sh", line: 1 });
    expect(franken({ files: [dockerfile([FRANKEN_DIRECT])] })).toEqual([]);
  });

  it("needs no admin settings in the environment once the Caddyfile turns the API off", () => {
    expect(franken({ env: {} })).toEqual([]);
    expect(
      caddy(CADDYFILE_OFF, { CADDY_SERVER_ADMIN_HOST: "0.0.0.0", CADDY_ADMIN: ":2019" }),
    ).toEqual([]);
  });

  it("warns when a Caddyfile serves no files", () => {
    expect(rules(caddy("{\n  admin off\n}\n:8080 {\n  root * public\n  php\n}\n"))).toEqual([
      "medium php-runtime/caddy-file-server",
    ]);
    expect(caddy("{\n  admin off\n}\n:8080 {\n  root * public\n  php\n  file_server\n}\n")).toEqual(
      [],
    );
  });
});

describe("checkPhpRuntimeConfig: runtime downloads", () => {
  it("refuses downloads and installs when the container starts", () => {
    for (const command of [
      "curl -fsSL https://example.org/rr.tar.gz | tar xz",
      "wget -q https://example.org/frankenphp",
      "composer install --no-dev",
      "pecl install swoole",
      "install-php-extensions redis",
      "apt-get -y install git",
      "apk add --no-cache git",
      "npm ci",
      "php artisan octane:install --server=roadrunner",
      "vendor/bin/rr get-binary",
    ]) {
      const findings = check({
        files: [
          { path: "opscrew/php/entrypoint.sh", content: `#!/bin/sh\n${command}\nexec "$@"\n` },
        ],
      });
      expect(rules(findings), command).toEqual(["high php-runtime/runtime-download"]);
      expect(findings[0]).toMatchObject({ file: "opscrew/php/entrypoint.sh", line: 2 });
    }
  });

  it("checks the final image's CMD, ENTRYPOINT and HEALTHCHECK, not the build's RUN steps", () => {
    expect(
      rules(check({ files: [dockerfile(['CMD ["sh", "-c", "composer install && php-fpm"]'])] })),
    ).toEqual(["high php-runtime/runtime-download"]);
    expect(
      rules(check({ files: [dockerfile(["HEALTHCHECK CMD wget -qO- https://example.org/ping"])] })),
    ).toEqual(["high php-runtime/runtime-download"]);
    expect(
      check({ files: [dockerfile(["HEALTHCHECK CMD curl -fsS http://localhost:8080/up"])] }),
    ).toEqual([]);
  });
});

describe("checkPhpRuntimeConfig: PHP-FPM pools", () => {
  const pool = (lines: string[], input: Partial<PhpRuntimeConfigInput> = {}) =>
    check({
      ...input,
      files: [
        {
          path: "opscrew/php/www.conf",
          content: ["[www]", "listen = /tmp/php-fpm.sock", ...lines, ""].join("\n"),
        },
        ...(input.files ?? []),
      ],
    });

  it("refuses user and group", () => {
    const findings = pool(["user = www-data", "group = www-data"]);
    expect(rules(findings)).toEqual(["high php-runtime/fpm-user", "high php-runtime/fpm-user"]);
    expect(findings.map((f) => f.line)).toEqual([3, 4]);
  });

  it("refuses a status page", () => {
    expect(rules(pool(["pm.status_path = /status"]))).toEqual(["high php-runtime/fpm-status-path"]);
    expect(pool(["; pm.status_path = /status"])).toEqual([]);
  });

  it("warns on clear_env = no, and refuses it when debug output is on", () => {
    expect(rules(pool(["clear_env = no"]))).toEqual(["medium php-runtime/fpm-clear-env"]);
    expect(rules(pool(["clear_env = no"], { env: { APP_DEBUG: "true" } }))).toEqual([
      "high php-runtime/fpm-clear-env",
    ]);
    expect(rules(pool(["clear_env = Off"], { env: { WP_DEBUG_DISPLAY: "1" } }))).toEqual([
      "high php-runtime/fpm-clear-env",
    ]);
    const wpDebug = pool(["clear_env = no"], {
      framework: "wordpress",
      files: [
        {
          path: "wp-config.php",
          content:
            "<?php\ndefine('DISALLOW_FILE_MODS', true);\ndefine('WP_DEBUG_DISPLAY', true);\n",
        },
      ],
    });
    expect(rules(wpDebug)).toEqual(["high php-runtime/fpm-clear-env"]);
    // Every settings file counts, not only the first: Bedrock's wp-config.php only loads
    // config/application.php, where the setting is.
    const bedrockDebug = pool(["clear_env = no"], {
      framework: "wordpress",
      files: [
        {
          path: "web/wp-config.php",
          content: "<?php\nrequire_once dirname(__DIR__) . '/config/application.php';\n",
        },
        {
          path: "config/application.php",
          content:
            "<?php\nConfig::define('DISALLOW_FILE_MODS', true);\nConfig::define('WP_DEBUG_DISPLAY', true);\n",
        },
      ],
    });
    expect(rules(bedrockDebug)).toEqual(["high php-runtime/fpm-clear-env"]);
    expect(
      rules(pool(["clear_env = no"], { files: [dockerfile([], ["ENV APP_DEBUG=true"])] })),
    ).toEqual(["high php-runtime/fpm-clear-env"]);
  });
});

describe("checkPhpRuntimeConfig: secrets, HTTPS and the app", () => {
  it("refuses COMPOSER_AUTH in ARG or ENV in any stage, without printing its value", () => {
    const token = fakeSecret("github-token");
    const value = `'{"github-oauth":{"github.com":"${token}"}}'`;
    for (const line of [
      "ARG COMPOSER_AUTH",
      `ARG COMPOSER_AUTH=${value}`,
      `ENV COMPOSER_AUTH=${value}`,
    ]) {
      const findings = check({
        files: [{ path: "Dockerfile", content: `FROM composer:2.8@${PIN} AS vendor\n${line}\n` }],
      });
      expect(rules(findings), line).toEqual(["high php-runtime/composer-auth-build"]);
      expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 2, category: "secret" });
      expect(JSON.stringify(findings)).not.toContain(token);
      expect(findings[0]?.remediation).toContain("--mount=type=secret");
    }
  });

  it("requires OCTANE_HTTPS=true on an Octane runtime served over HTTPS", () => {
    const octane = (env: Record<string, string>, https = true) =>
      check({
        runtime: "swoole",
        framework: "laravel",
        https,
        env,
        files: [],
      });
    expect(rules(octane({}))).toEqual(["high php-runtime/octane-https"]);
    expect(rules(octane({ OCTANE_HTTPS: "false" }))).toEqual(["high php-runtime/octane-https"]);
    expect(octane({ OCTANE_HTTPS: "true" })).toEqual([]);
    expect(octane({}, false)).toEqual([]);
    expect(check({ framework: "laravel", https: true, files: [] })).toEqual([]);
  });

  it("warns when Laravel doesn't trust the proxy in front of it", () => {
    const laravel11 = check({
      framework: "laravel",
      files: [
        {
          path: "bootstrap/app.php",
          content:
            "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n  })->create();\n",
        },
      ],
    });
    expect(rules(laravel11)).toEqual(["medium php-runtime/trust-proxies"]);
    expect(laravel11[0]).toMatchObject({ file: "bootstrap/app.php" });
    expect(laravel11[0]?.remediation).toContain("trustProxies(at:");

    const laravel10 = check({
      framework: "laravel",
      files: [
        {
          path: "bootstrap/app.php",
          content: "<?php\n$app = new Illuminate\\Foundation\\Application();\n",
        },
        {
          path: "app/Http/Middleware/TrustProxies.php",
          content: "<?php\nclass TrustProxies extends Middleware {\n  protected $proxies;\n}\n",
        },
      ],
    });
    expect(rules(laravel10)).toEqual(["medium php-runtime/trust-proxies"]);
    expect(laravel10[0]).toMatchObject({ file: "app/Http/Middleware/TrustProxies.php" });
    expect(
      check({ framework: "symfony", files: [{ path: "bootstrap/app.php", content: "<?php\n" }] }),
    ).toEqual([]);
  });

  it("warns on env() outside config/ while config caching is on", () => {
    const files: PhpRuntimeFile[] = [
      { path: "config/services.php", content: "<?php\nreturn ['key' => env('KEY')];\n" },
      {
        path: "app/Http/Controllers/HomeController.php",
        content:
          "<?php\nclass HomeController {\n  public function __invoke() { return env('APP_NAME') . \\env('X'); }\n}\n",
      },
      { path: "resources/views/welcome.blade.php", content: "<p>{{ env('APP_NAME') }}</p>\n" },
      { path: "vendor/acme/pkg/src/Thing.php", content: "<?php\nenv('X');\n" },
      { path: "tests/Feature/HomeTest.php", content: "<?php\nenv('X');\n" },
    ];
    const findings = check({ framework: "laravel", files });
    expect(rules(findings)).toEqual([
      "medium php-runtime/laravel-env-outside-config",
      "medium php-runtime/laravel-env-outside-config",
    ]);
    expect(findings.map((f) => [f.file, f.line])).toEqual([
      ["app/Http/Controllers/HomeController.php", 3],
      ["resources/views/welcome.blade.php", 1],
    ]);
    expect(check({ framework: "laravel", configCache: false, files })).toEqual([]);
    expect(check({ framework: "php", files })).toEqual([]);
  });

  it("warns when WordPress may change its own files, and on .htaccess", () => {
    const findings = check({
      framework: "wordpress",
      files: [
        { path: "wp-config.php", content: "<?php\n// define('DISALLOW_FILE_MODS', true);\n" },
        { path: ".htaccess", content: "RewriteEngine On\n" },
      ],
    });
    expect(rules(findings)).toEqual([
      "medium php-runtime/wp-htaccess",
      "medium php-runtime/wp-file-mods",
    ]);
    expect(findings.map((f) => f.file)).toEqual([".htaccess", "wp-config.php"]);
  });

  it("gives every finding a stable id, plain-English text and its source", () => {
    const findings = check({ files: [{ path: "www.conf", content: "[www]\nuser = nobody\n" }] });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      source: "opscrew-php-runtime",
      category: "config",
      title: expect.any(String),
      description: expect.any(String),
      remediation: expect.any(String),
    });
    expect(findings[0]?.id).toMatch(/^[0-9a-f]{16}$/);
    expect(check({ files: [{ path: "www.conf", content: "[www]\nuser = nobody\n" }] })).toEqual(
      findings,
    );
  });
});

describe("checkPhpRuntimeConfig: review fixes", () => {
  const rr = (content: string) =>
    check({ runtime: "roadrunner", framework: "php", files: [{ path: ".rr.yaml", content }] });

  it("reads RoadRunner keys without regard to case, as viper does", () => {
    expect(
      rules(
        rr(
          RR_YAML.replace(
            "rpc:\n  listen: tcp://127.0.0.1:6001",
            "RPC:\n  Listen: tcp://0.0.0.0:6001",
          ),
        ),
      ),
    ).toEqual(["high php-runtime/rr-rpc"]);
    expect(
      rules(
        rr(
          RR_YAML.replace(
            "metrics:\n  address: 127.0.0.1:2112",
            "Metrics: {Address: 0.0.0.0:2112}",
          ),
        ),
      ),
    ).toEqual(["high php-runtime/rr-listener"]);
    expect(
      rules(
        rr(
          RR_YAML.replace("server:", "Server:").replace(
            "  relay: pipes",
            "  relay: pipes\n  User: root",
          ),
        ),
      ),
    ).toEqual(["high php-runtime/rr-server-user"]);
    expect(rules(rr(RR_YAML.replace('version: "3"', 'Version: "2.7"')))).toEqual([
      "high php-runtime/rr-version",
    ]);
  });

  it("refuses anchors, aliases and merge keys, and a listener that isn't a plain value", () => {
    expect(
      rules(
        rr(
          `x: &a "tcp://0.0.0.0:6001"\n${RR_YAML.replace("listen: tcp://127.0.0.1:6001", "listen: *a")}`,
        ),
      ),
    ).toContain("high php-runtime/rr-config");
    expect(
      rules(
        rr(
          RR_YAML.replace(
            "rpc:\n  listen: tcp://127.0.0.1:6001",
            "rpc:\n  <<: {listen: tcp://0.0.0.0:6001}",
          ),
        ),
      ),
    ).toEqual(["high php-runtime/rr-config"]);
    for (const merge of [
      'metrics:\n  !!merge "<<": {address: "0.0.0.0:2112"}\n',
      'metrics:\n  ? !!merge <<\n  : {address: "0.0.0.0:2112"}\n',
      "metrics:\n  ? [a, b]\n  : {address: 0.0.0.0:2112}\n",
    ]) {
      expect(
        rules(rr(`${RR_YAML.replace("metrics:\n  address: 127.0.0.1:2112\n", "")}${merge}`)),
        merge,
      ).toEqual(["high php-runtime/rr-config"]);
    }
    expect(
      rules(
        rr(
          `%YAML 1.1\n---\n${RR_YAML.replace("metrics:\n  address: 127.0.0.1:2112\n", "")}metrics:\n  <<: {address: "0.0.0.0:2112"}\n`,
        ),
      ),
    ).toEqual(["high php-runtime/rr-config"]);
    expect(
      rules(rr(RR_YAML.replace("listen: tcp://127.0.0.1:6001", "listen: [tcp://0.0.0.0:6001]"))),
    ).toEqual(["high php-runtime/rr-rpc"]);
    expect(
      rules(rr(RR_YAML.replace("  address: 127.0.0.1:2112", "  address: {host: 0.0.0.0}"))),
    ).toEqual(["high php-runtime/rr-listener"]);
  });

  it("refuses a top-level include, whose files RoadRunner reads over this one", () => {
    // \u0130 is the dotted capital I, which RoadRunner (Go) lower-cases to a plain i.
    for (const key of ["include", "Include", "INCLUDE", "\u0130nclude"]) {
      const findings = rr(`${RR_YAML}${key}: [.rr.prod.yaml]\n`);
      expect(rules(findings), key).toEqual(["high php-runtime/rr-config"]);
      expect(findings[0]?.description).toContain("includes other files");
      expect(findings[0]?.remediation).toContain("Fold the included settings into");
    }
    // Only at the top: a key of that name under another one is not RoadRunner's include.
    expect(rr(`${RR_YAML}kv:\n  include:\n    driver: memory\n`)).toEqual([]);
  });

  it("reads keys as RoadRunner does, folding the dotted capital I to a plain i", () => {
    const findings = rr(
      RR_YAML.replace("  listen: tcp://127.0.0.1:6001", "  l\u0130sten: tcp://0.0.0.0:6001"),
    );
    expect(rules(findings)).toContain("high php-runtime/rr-rpc");
  });

  it("checks RoadRunner's own listeners only, not the services it connects to", () => {
    const token = fakeSecret("github-token");
    expect(
      rr(
        `${RR_YAML}amqp:\n  addr: amqp://guest:${token}@rabbitmq:5672\ntemporal:\n  address: temporal:7233\n  metrics:\n    prometheus:\n      address: 127.0.0.1:9091\nnats:\n  addr: demo.nats.io:4222\ncentrifuge:\n  grpc_api_address: tcp://centrifugo:10000\n  proxy_address: [tcp://127.0.0.1:30000]\n`,
      ),
    ).toEqual([]);
    for (const extra of [
      "centrifuge:\n  proxy_address: tcp://0.0.0.0:30000\n",
      "centrifuge:\n  proxy_address: [tcp://127.0.0.1:30000, tcp://0.0.0.0:30001]\n",
      "fileserver:\n  address: 0.0.0.0:10101\n",
      "temporal:\n  metrics:\n    prometheus:\n      address: 0.0.0.0:9091\n",
      "tcp:\n  servers:\n    first:\n      addr: tcp://0.0.0.0:7777\n",
      "grpc:\n  listen: tcp://0.0.0.0:9001\n",
    ]) {
      expect(rules(rr(`${RR_YAML}${extra}`)), extra).toEqual(["high php-runtime/rr-listener"]);
    }
    for (const key of ["ssl", "fcgi", "http3"]) {
      const content = RR_YAML.replace(
        "  middleware:",
        `  ${key}:\n    address: tcp://0.0.0.0:7921\n  middleware:`,
      );
      expect(rules(rr(content)), key).toEqual(["high php-runtime/rr-listener"]);
    }
  });

  it("never puts a value into a finding", () => {
    const token = fakeSecret("github-token");
    const findings = [
      ...rr(
        `version: "${token}"\nrpc:\n  listen: tcp://user:${token}@0.0.0.0:6001\nmetrics:\n  address: ${token}@0.0.0.0:2112\nstatus:\n  address: \${${token}}\nserver:\n  user: ${token}\n`,
      ),
      ...check({
        runtime: "frankenphp-octane",
        framework: "laravel",
        https: true,
        env: {
          CADDY_SERVER_ADMIN_PORT: token,
          CADDY_SERVER_ADMIN_HOST: token,
          CADDY_ADMIN: `${token}:2019`,
          OCTANE_HTTPS: token,
          APP_DEBUG: token,
        },
        files: [
          {
            path: "Caddyfile",
            content: `{\n  admin ${token}:2019\n}\n:8080 {\n  php_server\n}\n`,
          },
          {
            path: "www.conf",
            content: `[www]\nuser = ${token}\npm.status_path = /${token}\nclear_env = no\n`,
          },
          {
            path: "start.sh",
            content: `php artisan octane:start --server=frankenphp --admin-port=${token} --admin-host=${token}\nphp artisan octane:start --server=roadrunner --rpc-host=${token} --rpc-port=${token}\nrr serve -o rpc.listen=tcp://${token}@0.0.0.0:1 -o version=${token} -o http.pool.debug=${token}\ncurl https://x:${token}@example.org/a\n`,
          },
        ],
      }),
    ];
    expect(findings.length).toBeGreaterThan(10);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it("checks the command inside sh -c, in shell and exec form", () => {
    expect(
      rules(
        check({
          runtime: "roadrunner",
          framework: "laravel",
          files: [
            {
              path: "start.sh",
              content:
                "#!/bin/sh\nexec sh -c 'php artisan octane:start --server=roadrunner --host=0.0.0.0'\n",
            },
          ],
        }),
      ),
    ).toEqual(["high php-runtime/rr-rpc"]);
    expect(
      rules(
        check({
          runtime: "roadrunner",
          framework: "php",
          files: [dockerfile(['CMD ["sh", "-c", "rr serve -o rpc.listen=tcp://0.0.0.0:6001"]'])],
        }),
      ),
    ).toEqual(["high php-runtime/rr-rpc"]);
    expect(
      rules(
        check({
          files: [{ path: "start.sh", content: `exec bash -ec "dash -c 'composer install'"\n` }],
        }),
      ),
    ).toEqual(["high php-runtime/runtime-download"]);
  });

  it("finds the -c script past -o/+o/-O arguments and a --", () => {
    const start = (content: string) =>
      rules(
        check({
          runtime: "roadrunner",
          framework: "laravel",
          files: [{ path: "start.sh", content }],
        }),
      );
    expect(
      start(`exec bash -o pipefail -c "php artisan octane:start --server=roadrunner"\n`),
    ).toEqual(["high php-runtime/rr-rpc"]);
    expect(
      start(
        `exec bash +o histexpand -O extglob -ec "php artisan octane:start --server=roadrunner"\n`,
      ),
    ).toEqual(["high php-runtime/rr-rpc"]);
    expect(start(`exec sh -c -- "php artisan octane:start --server=roadrunner"\n`)).toEqual([
      "high php-runtime/rr-rpc",
    ]);
  });

  it("finds the script past --rcfile, --init-file, -co pipefail, a lone -, in zsh and in eval", () => {
    const start = (content: string) =>
      rules(
        check({
          runtime: "roadrunner",
          framework: "laravel",
          files: [{ path: "start.sh", content }],
        }),
      );
    const octane = "php artisan octane:start --server=roadrunner";
    for (const line of [
      `exec bash --rcfile /etc/opscrew.rc -c "${octane}"`,
      `exec bash --init-file /etc/opscrew.rc -c "${octane}"`,
      `exec bash -co pipefail '${octane}'`,
      `exec bash -eco pipefail '${octane}'`,
      `exec sh -c - '${octane}'`,
      `exec zsh -c '${octane}'`,
      `eval "${octane}"`,
      `eval ${octane}`,
      `exec sh -c 'eval "${octane}"'`,
    ]) {
      expect(start(`${line}\n`), line).toEqual(["high php-runtime/rr-rpc"]);
    }
  });

  it("names a key that isn't a string, and says quoting it fixes it", () => {
    const findings = rr(`${RR_YAML}jobs:\n  pipelines:\n    1:\n      driver: memory\n`);
    expect(rules(findings)).toEqual(["high php-runtime/rr-config"]);
    expect(findings[0]?.description).toContain("jobs.pipelines.1");
    expect(findings[0]?.remediation).toContain('"1"');
    expect(findings[0]?.line).toBe(RR_YAML.split("\n").length + 2);
  });

  it("reads PHP-FPM keys without regard to case", () => {
    const pool = (line: string) =>
      rules(check({ files: [{ path: "www.conf", content: `[www]\n${line}\n` }] }));
    expect(pool("USER = root")).toEqual(["high php-runtime/fpm-user"]);
    expect(pool("PM.STATUS_PATH = /status")).toEqual(["high php-runtime/fpm-status-path"]);
    expect(pool("CLEAR_ENV = no")).toEqual(["medium php-runtime/fpm-clear-env"]);
  });

  it("checks rr serve's attached -o form", () => {
    expect(
      rules(
        check({
          runtime: "roadrunner",
          framework: "php",
          files: [dockerfile(["CMD rr serve -orpc.listen=tcp://0.0.0.0:6001"])],
        }),
      ),
    ).toEqual(["high php-runtime/rr-rpc"]);
  });

  it("fills a Caddyfile's {$VAR} before reading it, and refuses one left empty in the global block", () => {
    const caddy = (env: Record<string, string>) =>
      rules(
        check({
          runtime: "frankenphp-octane",
          framework: "laravel",
          env,
          files: [
            {
              path: "Caddyfile",
              content: "{\n  {$CADDY_GLOBAL_OPTIONS}\n}\n:8080 {\n  php_server\n}\n",
            },
          ],
        }),
      );
    expect(caddy({ CADDY_GLOBAL_OPTIONS: "admin 0.0.0.0:2019" })).toEqual([
      "high php-runtime/caddy-admin",
    ]);
    expect(caddy({})).toEqual(["high php-runtime/caddy-admin"]);
    expect(caddy({ CADDY_GLOBAL_OPTIONS: "frankenphp\nadmin off" })).toEqual([]);
  });

  it("reads APP_DEBUG as Laravel does, and from the pool's env[] lines", () => {
    const pool = (env: Record<string, string>, extra = "") =>
      rules(
        check({ env, files: [{ path: "www.conf", content: `[www]\nclear_env = no\n${extra}` }] }),
      );
    for (const value of ["true", "1", "2", "local", "TRUE "]) {
      expect(pool({ APP_DEBUG: value }), value).toEqual(["high php-runtime/fpm-clear-env"]);
    }
    for (const value of [
      "false",
      "(false)",
      "0",
      "",
      "null",
      "(null)",
      "empty",
      "(empty)",
      " FALSE",
    ]) {
      expect(pool({ APP_DEBUG: value }), value).toEqual(["medium php-runtime/fpm-clear-env"]);
    }
    expect(pool({}, "env[APP_DEBUG] = true\n")).toEqual(["high php-runtime/fpm-clear-env"]);
    expect(pool({}, "env[WP_DEBUG_DISPLAY] = 1\n")).toEqual(["high php-runtime/fpm-clear-env"]);
    expect(pool({}, "env[APP_DEBUG] = false\n")).toEqual(["medium php-runtime/fpm-clear-env"]);
  });

  it("finds the repository's rr however its path is written", () => {
    expect(
      rules(
        check({
          runtime: "roadrunner",
          framework: "laravel",
          files: [{ path: "./rr", content: "" }],
        }),
      ),
    ).toEqual(["high php-runtime/rr-repo-binary"]);
  });

  it("catches composer's short command names", () => {
    for (const command of ["composer i", "composer u", "composer r acme/pkg", "composer upgrade"]) {
      expect(
        rules(check({ files: [{ path: "start.sh", content: `${command}\n` }] })),
        command,
      ).toEqual(["high php-runtime/runtime-download"]);
    }
  });
});
