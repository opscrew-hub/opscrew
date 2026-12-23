// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables, not JavaScript.
import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { checkRubyRuntimeConfig, type RubyRuntimeConfigInput } from "./config";

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);
const check = (input: Partial<RubyRuntimeConfigInput>) =>
  checkRubyRuntimeConfig({ framework: "rails", files: [], ...input });
const dockerfile = (...lines: string[]) =>
  check({ files: [{ path: "Dockerfile", content: `${lines.join("\n")}\n` }] });

/** Rails' own production Dockerfile, in short: two stages on a slim base. */
const CLEAN = [
  "FROM ruby:3.4-slim AS base",
  'ENV RAILS_ENV="production" BUNDLE_WITHOUT="development:test"',
  "FROM base AS build",
  "RUN apt-get update && apt-get install -y build-essential libyaml-dev",
  "COPY . .",
  "RUN SECRET_KEY_BASE_DUMMY=1 ./bin/rails assets:precompile",
  "FROM base",
  "COPY --from=build /app /app",
  'CMD ["./bin/rails", "server", "-e", "production"]',
];

describe("checkRubyRuntimeConfig", () => {
  it("passes a two-stage production image", () => {
    expect(dockerfile(...CLEAN)).toEqual([]);
  });

  describe("baked-key", () => {
    it("refuses a Rails key in the image's environment, however it gets there, without its value", () => {
      const key = fakeSecret("generic-password");
      for (const line of [
        `ENV RAILS_MASTER_KEY=${key}`,
        `ENV SECRET_KEY_BASE="${key}"`,
        "ENV RAILS_MASTER_KEY=$RAILS_MASTER_KEY",
      ]) {
        const findings = dockerfile(...CLEAN, line);
        expect(rules(findings), line).toEqual(["high ruby-runtime/baked-key"]);
        expect(findings[0]).toMatchObject({ category: "secret", file: "Dockerfile", line: 10 });
        expect(JSON.stringify(findings)).not.toContain(key);
      }
    });

    it("refuses RAILS_MASTER_KEY as a build argument or written in a build step, in any stage", () => {
      const key = fakeSecret("generic-password");
      for (const line of [
        "ARG RAILS_MASTER_KEY",
        `ENV RAILS_MASTER_KEY=${key}`,
        `RUN RAILS_MASTER_KEY=${key} ./bin/rails assets:precompile`,
      ]) {
        const lines = CLEAN.flatMap((was) => (was === "COPY . ." ? [was, line] : [was]));
        const findings = dockerfile(...lines);
        expect(rules(findings), line).toEqual(["high ruby-runtime/baked-key"]);
        expect(JSON.stringify(findings)).not.toContain(key);
      }
    });

    it("refuses a key file copied by name", () => {
      for (const line of [
        "COPY config/master.key config/",
        'COPY ["config/credentials/production.key", "config/credentials/"]',
      ]) {
        expect(rules(dockerfile(...CLEAN, line)), line).toEqual(["high ruby-runtime/baked-key"]);
      }
    });

    it("refuses a key file a glob copies, not another folder's keys or one left out", () => {
      for (const line of [
        "COPY config/master.key* config/",
        "COPY config/*.key config/",
        "COPY --chown=1:1 ./config/m?ster.key ./config/",
        "COPY config/credentials/*.key config/credentials/",
        'COPY ["apps/web/config/[m]aster.key", "config/"]',
        "ADD **/*.key config/",
      ]) {
        expect(rules(dockerfile(...CLEAN, line)), line).toEqual(["high ruby-runtime/baked-key"]);
      }
      for (const line of [
        "COPY certs/*.key certs/",
        "COPY config/*.yml config/",
        "COPY --exclude=config/master.key config/ config/",
      ]) {
        expect(dockerfile(...CLEAN, line), line).toEqual([]);
      }
    });

    it("refuses a key a later ENV clears, which the image's history keeps", () => {
      const key = fakeSecret("generic-password");
      const findings = dockerfile(
        ...CLEAN,
        `ENV SECRET_KEY_BASE=${key}`,
        "RUN ./bin/rails assets:precompile",
        "ENV SECRET_KEY_BASE=",
      );
      expect(findings.map((f) => `${f.ruleId}:${f.line}`)).toEqual(["ruby-runtime/baked-key:10"]);
      expect(JSON.stringify(findings)).not.toContain(key);
    });

    it("refuses a key written in a RUN heredoc's body", () => {
      const key = fakeSecret("generic-password");
      const findings = dockerfile(
        ...CLEAN,
        "RUN <<EOF",
        "set -e",
        `export RAILS_MASTER_KEY=${key}`,
        "./bin/rails assets:precompile",
        "EOF",
        "USER 1000",
      );
      expect(findings.map((f) => `${f.ruleId}:${f.line}`)).toEqual(["ruby-runtime/baked-key:10"]);
      expect(JSON.stringify(findings)).not.toContain(key);
      expect(
        dockerfile(
          ...CLEAN,
          "RUN --mount=type=secret,id=key <<EOF",
          'RAILS_MASTER_KEY="$(cat /run/secrets/key)" ./bin/rails assets:precompile',
          "EOF",
        ),
      ).toEqual([]);
    });

    it("lets a secret mount, an empty value and a build stage's placeholder pass", () => {
      const lines = CLEAN.flatMap((was) =>
        was === "COPY . ."
          ? [
              was,
              "ENV SECRET_KEY_BASE=placeholder",
              "RUN --mount=type=secret,id=RAILS_MASTER_KEY,env=RAILS_MASTER_KEY ./bin/rails assets:precompile",
              'RUN RAILS_MASTER_KEY="$(cat /run/secrets/key)" ./bin/rails assets:precompile',
            ]
          : [was],
      );
      expect(dockerfile(...lines, "ENV RAILS_MASTER_KEY=")).toEqual([]);
    });

    it("refuses a key the start script writes or the plan holds in plain text, not one passed on", () => {
      const key = fakeSecret("generic-password");
      const script = (content: string) => check({ files: [{ path: "bin/start.sh", content }] });
      expect(rules(script(`export SECRET_KEY_BASE=${key}\n`))).toEqual([
        "high ruby-runtime/baked-key",
      ]);
      expect(script('export SECRET_KEY_BASE="$(cat /run/secrets/key)"\n')).toEqual([]);
      expect(rules(check({ env: { SECRET_KEY_BASE: key } }))).toEqual([
        "high ruby-runtime/baked-key",
      ]);
    });
  });

  describe("rails-env", () => {
    it("refuses a development or test environment, from a variable or a command's option", () => {
      for (const line of [
        "ENV RAILS_ENV=development",
        "ENV RACK_ENV test",
        'CMD ["bundle", "exec", "rails", "server", "-e", "development"]',
        "CMD RAILS_ENV=development bundle exec puma",
        "CMD bundle exec puma --environment=development",
        "CMD bundle exec rackup -E development",
      ]) {
        expect(rules(dockerfile("FROM ruby:3.4-slim", line)), line).toEqual([
          "high ruby-runtime/rails-env",
        ]);
      }
      expect(rules(check({ env: { RAILS_ENV: "development" } }))).toEqual([
        "high ruby-runtime/rails-env",
      ]);
    });

    it("reads a script a COPY heredoc writes, and not other text in one", () => {
      const written = (first: string) =>
        dockerfile(
          "FROM ruby:3.4-slim",
          "COPY <<'EOF' /start",
          first,
          "ENV RAILS_ENV=x",
          "RAILS_ENV=development exec puma",
          "EOF",
        );
      expect(rules(written("#!/bin/sh"))).toEqual(["high ruby-runtime/rails-env"]);
      expect(written("# notes")).toEqual([]);
    });
  });

  it("warns of compilers in the stage the app runs from, not in a build stage or taken away again", () => {
    const install = "RUN apt-get update && apt-get install -y build-essential libpq-dev";
    const [finding] = dockerfile("FROM ruby:3.4-slim", install);
    expect(finding).toMatchObject({
      ruleId: "ruby-runtime/compilers",
      severity: "medium",
      line: 2,
    });
    expect(
      rules(
        dockerfile(
          "FROM ruby:3.4-alpine AS base",
          "RUN apk add --no-cache build-base",
          "FROM base",
        ),
      ),
    ).toEqual(["medium ruby-runtime/compilers"]);
    expect(
      dockerfile(
        "FROM ruby:3.4-slim",
        `${install} && bundle install && apt-get purge -y build-essential`,
      ),
    ).toEqual([]);
    expect(dockerfile("FROM ruby:3.4-slim", "RUN make assets")).toEqual([]);
  });

  it("reads compilers in the install's own words, before a separator and in a RUN heredoc", () => {
    const run = (...lines: string[]) => rules(dockerfile("FROM ruby:3.4-slim", ...lines));
    for (const lines of [
      ["RUN apt-get update; apt-get install -y gcc; rm -rf /var/lib/apt/lists/*"],
      ["RUN apt-get install -y gcc&&bundle install"],
      ["RUN (apt-get update && apt-get -y install g++)"],
      ["RUN sh -c 'apk add build-base'"],
      ["RUN if true; then apt-get install -y make=4.3; fi"],
      ["RUN <<EOF", "apt-get update", "apt-get install -y \\", "  gcc # for the gems", "EOF"],
    ]) {
      expect(run(...lines), lines[0]).toEqual(["medium ruby-runtime/compilers"]);
    }
    for (const lines of [
      ["RUN apt-get install -y curl && make assets"],
      ["RUN apt-get install -y curl; gcc --version"],
      ["RUN <<EOF", "apt-get install -y gcc", "bundle install", "apt-get purge -y gcc", "EOF"],
    ]) {
      expect(run(...lines), lines[0]).toEqual([]);
    }
  });

  it("reads a Dockerfile by any name and names it in the finding", () => {
    const [finding] = check({
      files: [
        { path: "docker/prod", kind: "dockerfile", content: "FROM ruby\nENV RAILS_ENV=test\n" },
      ],
    });
    expect(finding).toMatchObject({ file: "docker/prod", line: 2 });
  });

  describe("Rails' production settings", () => {
    const production = (...lines: string[]) =>
      check({
        files: [
          {
            path: "config/environments/production.rb",
            content: `Rails.application.configure do\n${lines.map((l) => `  ${l}\n`).join("")}end\n`,
          },
        ],
      });

    it("warns when force_ssl redirects the health check", () => {
      const findings = production("config.force_ssl = true", "# config.assume_ssl = true");
      expect(rules(findings)).toEqual(["medium ruby-runtime/ssl-redirect"]);
      expect(findings[0]).toMatchObject({ file: "config/environments/production.rb", line: 2 });
    });

    it("passes Rails 8's own settings, an excluded health path, and no force_ssl", () => {
      expect(production("config.assume_ssl = true", "config.force_ssl = true")).toEqual([]);
      expect(
        production(
          "config.force_ssl = true",
          'config.ssl_options = { redirect: { exclude: ->(request) { request.path == "/up" } } }',
        ),
      ).toEqual([]);
      expect(production("# config.force_ssl = true")).toEqual([]);
    });

    it("warns when every address is a trusted proxy", () => {
      expect(
        rules(production('config.action_dispatch.trusted_proxies = [IPAddr.new("0.0.0.0/0")]')),
      ).toEqual(["medium ruby-runtime/trusted-proxies"]);
      expect(
        production('config.action_dispatch.trusted_proxies = [IPAddr.new("10.0.0.0/8")]'),
      ).toEqual([]);
    });

    it("reads trusted_proxies over several lines and in any of Ruby's quotes", () => {
      for (const lines of [
        ["config.action_dispatch.trusted_proxies = [", '  IPAddr.new("0.0.0.0/0"),', "]"],
        [
          "config.action_dispatch.trusted_proxies = %w[10.0.0.0/8 ::/0].map { |ip| IPAddr.new(ip) }",
        ],
        [
          "config.action_dispatch.trusted_proxies =",
          "  ActionDispatch::RemoteIp::TRUSTED_PROXIES +",
          "  [IPAddr.new('0.0.0.0/0')]",
        ],
      ]) {
        const findings = production(...lines);
        expect(rules(findings), lines[0]).toEqual(["medium ruby-runtime/trusted-proxies"]);
        expect(findings[0]?.line).toBe(2);
      }
      expect(
        production(
          "config.action_dispatch.trusted_proxies = [",
          '  IPAddr.new("10.0.0.0/8"), # not 0.0.0.0/0',
          "]",
          'config.hosts_allowed = "0.0.0.0/0"',
        ),
      ).toEqual([]);
    });

    it("lets production.rb override application.rb", () => {
      const both = (application: string, own: string) =>
        check({
          files: [
            { path: "config/environments/production.rb", content: `${own}\n` },
            { path: "config/application.rb", content: `${application}\n` },
          ],
        });
      expect(both("config.force_ssl = true", "config.force_ssl = false")).toEqual([]);
      const ssl = "config.force_ssl = true\nconfig.assume_ssl = true";
      expect(rules(both(ssl, "config.assume_ssl = false"))).toEqual([
        "medium ruby-runtime/ssl-redirect",
      ]);
      expect(both("config.force_ssl = true", "config.assume_ssl = true")).toEqual([]);
    });

    it("reads them only for Rails", () => {
      expect(
        check({
          framework: "ruby",
          files: [{ path: "config/application.rb", content: "config.force_ssl = true\n" }],
        }),
      ).toEqual([]);
    });
  });
});
