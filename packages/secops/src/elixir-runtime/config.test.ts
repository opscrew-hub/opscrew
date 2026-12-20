// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in Elixir release script fixtures, not JavaScript.

import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  checkElixirRuntimeConfig,
  type ElixirRuntimeConfigInput,
  type ElixirRuntimeFile,
} from "./config";

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);

function check(input: Partial<ElixirRuntimeConfigInput> & { files: readonly ElixirRuntimeFile[] }) {
  return checkElixirRuntimeConfig(input);
}

const HARDENED_DOCKERFILE = [
  "FROM hexpm/elixir:1.18.3-erlang-27.3.4-debian-bookworm-20250428-slim@sha256:aaa AS build",
  "WORKDIR /app",
  "ENV MIX_ENV=prod",
  "COPY . .",
  "RUN mix release && rm -f _build/prod/rel/demo/releases/COOKIE && find _build/prod/rel -name COOKIE -delete",
  "",
  "FROM debian:bookworm-20250428-slim@sha256:bbb",
  "WORKDIR /app",
  "COPY --from=build /app/_build/prod/rel/demo ./",
  'ENV MIX_ENV="prod" PORT="4000" PHX_SERVER="true" RELEASE_TMP="/tmp/elixir" RELEASE_DISTRIBUTION="none" ERL_EPMD_ADDRESS="127.0.0.1" ERL_CRASH_DUMP="/dev/null"',
  "USER 10001:10001",
  "EXPOSE 4000",
  'CMD ["/app/bin/demo", "start"]',
  "",
].join("\n");

const CLEAN_PROD_EXS = [
  "import Config",
  "",
  "config :demo, DemoWeb.Endpoint,",
  "  force_ssl: [rewrite_on: [:x_forwarded_proto]],",
  "  check_origin: true",
  "",
].join("\n");

const CLEAN_RUNTIME_EXS = [
  "import Config",
  "",
  'if System.get_env("PHX_SERVER") in ["true", "1"] do',
  "  secret_key_base =",
  '    System.get_env("SECRET_KEY_BASE") ||',
  '      raise """',
  "      environment variable SECRET_KEY_BASE is missing.",
  '      """',
  "",
  "  config :demo, DemoWeb.Endpoint,",
  "    server: true,",
  "    secret_key_base: secret_key_base",
  "end",
  "",
].join("\n");

describe("checkElixirRuntimeConfig: hardened output passes", () => {
  it("passes OpsCrew's hardened Mix Release Dockerfile and clean Phoenix prod/runtime configs", () => {
    const findings = check({
      phoenix: true,
      files: [
        { path: "Dockerfile", content: HARDENED_DOCKERFILE },
        { path: "config/prod.exs", content: CLEAN_PROD_EXS },
        { path: "config/runtime.exs", content: CLEAN_RUNTIME_EXS },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("passes with System.fetch_env! for SECRET_KEY_BASE and explicit check_origin list", () => {
    const findings = check({
      phoenix: true,
      files: [
        { path: "Dockerfile", content: HARDENED_DOCKERFILE },
        {
          path: "config/runtime.exs",
          content: [
            "import Config",
            "config :demo, DemoWeb.Endpoint,",
            '  secret_key_base: System.fetch_env!("SECRET_KEY_BASE"),',
            '  check_origin: ["https://app.example.com"],',
            "  force_ssl: [rewrite_on: [:x_forwarded_proto]]",
          ].join("\n"),
        },
      ],
    });
    expect(findings).toEqual([]);
  });

  it("passes opt-in clustering when interface and port range are pinned and cookie comes from runtime env", () => {
    const clusteringDockerfile = HARDENED_DOCKERFILE.replace(
      'RELEASE_DISTRIBUTION="none" ',
      'RELEASE_DISTRIBUTION="name" ',
    );
    const findings = check({
      clustering: true,
      files: [
        { path: "Dockerfile", content: clusteringDockerfile },
        {
          path: "rel/vm.args.eex",
          content: [
            "# Private WireGuard mesh interface only",
            "-kernel inet_dist_use_interface '{10, 0, 0, 2}'",
            "-kernel inet_dist_listen_min 9100",
            "-kernel inet_dist_listen_max 9155",
          ].join("\n"),
        },
        {
          path: "rel/env.sh.eex",
          content: [
            "#!/bin/sh",
            'export RELEASE_DISTRIBUTION="${RELEASE_DISTRIBUTION:-name}"',
            'export RELEASE_NODE="${RELEASE_NODE:-demo@10.0.0.2}"',
          ].join("\n"),
        },
      ],
    });
    expect(findings).toEqual([]);
  });
});

describe("checkElixirRuntimeConfig: releases/COOKIE and baked RELEASE_COOKIE", () => {
  it("fails closed when a Dockerfile runs mix release without deleting releases/COOKIE", () => {
    const leaky = HARDENED_DOCKERFILE.replace(
      "RUN mix release && rm -f _build/prod/rel/demo/releases/COOKIE && find _build/prod/rel -name COOKIE -delete",
      "RUN mix release",
    );
    const findings = check({ files: [{ path: "Dockerfile", content: leaky }] });
    expect(rules(findings)).toEqual(["high elixir-runtime/baked-cookie"]);
    expect(findings[0]).toMatchObject({
      category: "secret",
      file: "Dockerfile",
      source: "opscrew-elixir-runtime",
    });
  });

  it("fails closed in a single-stage Dockerfile when rm COOKIE is in a separate RUN layer", () => {
    const singleStage = [
      "FROM hexpm/elixir:1.18.3-erlang-27.3.4-debian-bookworm-20250428-slim@sha256:aaa",
      "WORKDIR /app",
      "RUN mix release",
      "RUN rm -f _build/prod/rel/demo/releases/COOKIE",
      'ENV RELEASE_DISTRIBUTION="none" ERL_EPMD_ADDRESS="127.0.0.1"',
      'CMD ["_build/prod/rel/demo/bin/demo", "start"]',
    ].join("\n");
    const findings = check({ files: [{ path: "Dockerfile", content: singleStage }] });
    expect(rules(findings)).toContain("high elixir-runtime/baked-cookie");
  });

  it("fails closed when Dockerfile sets ENV or ARG RELEASE_COOKIE and never leaks its value", () => {
    const cookie = fakeSecret("generic-password");
    const withEnv = `${HARDENED_DOCKERFILE}\nENV RELEASE_COOKIE="${cookie}"\n`;
    const findings = check({ files: [{ path: "Dockerfile", content: withEnv }] });
    expect(rules(findings)).toEqual(["high elixir-runtime/baked-cookie"]);
    expect(JSON.stringify(findings)).not.toContain(cookie);

    const withArg = HARDENED_DOCKERFILE.replace(
      "ENV MIX_ENV=prod",
      `ARG RELEASE_COOKIE=${cookie}\nENV MIX_ENV=prod`,
    );
    const argFindings = check({ files: [{ path: "Dockerfile", content: withArg }] });
    expect(rules(argFindings)).toEqual(["high elixir-runtime/baked-cookie"]);
    expect(JSON.stringify(argFindings)).not.toContain(cookie);

    // Bare ARG RELEASE_COOKIE before a RUN step: medium in builder-only stage, high in final stage
    const argBeforeRunBuilder = HARDENED_DOCKERFILE.replace(
      "ENV MIX_ENV=prod",
      "ARG RELEASE_COOKIE\nENV MIX_ENV=prod",
    );
    expect(rules(check({ files: [{ path: "Dockerfile", content: argBeforeRunBuilder }] }))).toEqual(
      ["medium elixir-runtime/baked-cookie"],
    );
    const argBeforeRunFinal = HARDENED_DOCKERFILE.replace(
      "USER 10001:10001",
      "ARG RELEASE_COOKIE\nRUN echo ok\nUSER 10001:10001",
    );
    expect(rules(check({ files: [{ path: "Dockerfile", content: argBeforeRunFinal }] }))).toEqual([
      "high elixir-runtime/baked-cookie",
    ]);

    // ARG -> ENV $RELEASE_COOKIE indirection in final stage persists into Config.Env (B4)
    const argToEnv = `${HARDENED_DOCKERFILE}\nARG RELEASE_COOKIE\nENV RELEASE_COOKIE=$RELEASE_COOKIE\n`;
    expect(rules(check({ files: [{ path: "Dockerfile", content: argToEnv }] }))).toEqual([
      "high elixir-runtime/baked-cookie",
    ]);
  });

  it("fails closed on literal -setcookie in rel/vm.args* and RELEASE_COOKIE in rel/env.sh*", () => {
    const cookie = fakeSecret("generic-password");
    const findings = check({
      files: [
        {
          path: "rel/vm.args.eex",
          content: `# comment -setcookie ignored\n-setcookie ${cookie}\n`,
        },
        {
          path: "rel/env.sh.eex",
          content: `export RELEASE_COOKIE="${cookie}"\n`,
        },
      ],
    });
    expect(rules(findings)).toEqual([
      "high elixir-runtime/baked-cookie",
      "high elixir-runtime/baked-cookie",
    ]);
    expect(JSON.stringify(findings)).not.toContain(cookie);
  });

  it("allows dynamic RELEASE_COOKIE reference in rel/env.sh without a literal fallback", () => {
    const findings = check({
      files: [
        {
          path: "rel/vm.args.eex",
          content: "-setcookie ${RELEASE_COOKIE}\n",
        },
        {
          path: "rel/env.sh.eex",
          content: 'export RELEASE_COOKIE="$RELEASE_COOKIE"\n',
        },
      ],
    });
    expect(findings).toEqual([]);
  });
});

describe("checkElixirRuntimeConfig: Erlang distribution & EPMD exposure", () => {
  it("fails closed when Mix Release Dockerfile omits RELEASE_DISTRIBUTION=none by default", () => {
    const omitted = HARDENED_DOCKERFILE.replace('RELEASE_DISTRIBUTION="none" ', "");
    const findings = check({ files: [{ path: "Dockerfile", content: omitted }] });
    expect(rules(findings)).toEqual(["high elixir-runtime/erlang-distribution"]);
    expect(findings[0]?.category).toBe("exposure");
  });

  it("fails closed when RELEASE_DISTRIBUTION is sname or name without clustering opt-in", () => {
    const enabled = HARDENED_DOCKERFILE.replace(
      'RELEASE_DISTRIBUTION="none"',
      'RELEASE_DISTRIBUTION="sname"',
    );
    const findings = check({ files: [{ path: "Dockerfile", content: enabled }] });
    expect(rules(findings)).toEqual(["high elixir-runtime/erlang-distribution"]);
  });

  it("fails closed when clustering is enabled without inet_dist_use_interface or pinned port range", () => {
    const clusteringDockerfile = HARDENED_DOCKERFILE.replace(
      'RELEASE_DISTRIBUTION="none" ',
      'RELEASE_DISTRIBUTION="name" ',
    );
    const noConfig = check({
      clustering: true,
      files: [{ path: "Dockerfile", content: clusteringDockerfile }],
    });
    expect(rules(noConfig)).toEqual([
      "high elixir-runtime/erlang-distribution",
      "high elixir-runtime/erlang-distribution",
    ]);

    const wildcardInterface = check({
      clustering: true,
      files: [
        { path: "Dockerfile", content: clusteringDockerfile },
        {
          path: "rel/vm.args",
          content: [
            "-kernel inet_dist_use_interface '{0, 0, 0, 0}'",
            "-kernel inet_dist_listen_min 9100",
            "-kernel inet_dist_listen_max 9155",
          ].join("\n"),
        },
      ],
    });
    expect(rules(wildcardInterface)).toEqual(["high elixir-runtime/erlang-distribution"]);
    expect(wildcardInterface[0]?.description).toContain("inet_dist_use_interface");

    const missingMaxPort = check({
      clustering: true,
      files: [
        { path: "Dockerfile", content: clusteringDockerfile },
        {
          path: "config/runtime.exs",
          content: [
            "import Config",
            "config :kernel,",
            "  inet_dist_use_interface: {10, 0, 0, 2},",
            "  inet_dist_listen_min: 9100",
          ].join("\n"),
        },
      ],
    });
    expect(rules(missingMaxPort)).toEqual(["high elixir-runtime/erlang-distribution"]);
    expect(missingMaxPort[0]?.description).toContain("inet_dist_listen_max");
  });

  it("fails closed when ERL_EPMD_ADDRESS is 0.0.0.0 or EXPOSE 4369 is present", () => {
    const exposedEpmd = HARDENED_DOCKERFILE.replace(
      'ERL_EPMD_ADDRESS="127.0.0.1"',
      'ERL_EPMD_ADDRESS="0.0.0.0"',
    );
    expect(rules(check({ files: [{ path: "Dockerfile", content: exposedEpmd }] }))).toEqual([
      "high elixir-runtime/epmd-exposed",
    ]);

    const exposedPort = HARDENED_DOCKERFILE.replace("EXPOSE 4000", "EXPOSE 4000 4369");
    expect(rules(check({ files: [{ path: "Dockerfile", content: exposedPort }] }))).toEqual([
      "high elixir-runtime/epmd-exposed",
    ]);

    const envExposed = check({
      files: [{ path: "Dockerfile", content: HARDENED_DOCKERFILE }],
      env: { ERL_EPMD_ADDRESS: "::" },
    });
    expect(rules(envExposed)).toEqual(["high elixir-runtime/epmd-exposed"]);
  });
});

describe("checkElixirRuntimeConfig: baked SECRET_KEY_BASE", () => {
  it("fails closed when SECRET_KEY_BASE is baked in Dockerfile ENV, ARG, or container env", () => {
    const secret = fakeSecret("generic-password");
    const inEnv = `${HARDENED_DOCKERFILE}\nENV SECRET_KEY_BASE="${secret}"\n`;
    const envFindings = check({ files: [{ path: "Dockerfile", content: inEnv }] });
    expect(rules(envFindings)).toEqual(["high elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(envFindings)).not.toContain(secret);

    const inInputEnv = check({
      files: [{ path: "Dockerfile", content: HARDENED_DOCKERFILE }],
      env: { SECRET_KEY_BASE: secret },
    });
    expect(rules(inInputEnv)).toEqual(["high elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(inInputEnv)).not.toContain(secret);

    // ARG SECRET_KEY_BASE + ENV SECRET_KEY_BASE=$SECRET_KEY_BASE in final stage persists into Config.Env (B4)
    const argToEnv = `${HARDENED_DOCKERFILE}\nARG SECRET_KEY_BASE\nENV SECRET_KEY_BASE=$SECRET_KEY_BASE\n`;
    expect(rules(check({ files: [{ path: "Dockerfile", content: argToEnv }] }))).toEqual([
      "high elixir-runtime/baked-secret-key-base",
    ]);

    // Bare ARG SECRET_KEY_BASE before a RUN step: medium in builder-only stage, high in final stage
    const argBeforeRunBuilder = HARDENED_DOCKERFILE.replace(
      "ENV MIX_ENV=prod",
      "ARG SECRET_KEY_BASE\nENV MIX_ENV=prod",
    );
    expect(rules(check({ files: [{ path: "Dockerfile", content: argBeforeRunBuilder }] }))).toEqual(
      ["medium elixir-runtime/baked-secret-key-base"],
    );
    const argBeforeRunFinal = HARDENED_DOCKERFILE.replace(
      "USER 10001:10001",
      "ARG SECRET_KEY_BASE\nRUN echo ok\nUSER 10001:10001",
    );
    expect(rules(check({ files: [{ path: "Dockerfile", content: argBeforeRunFinal }] }))).toEqual([
      "high elixir-runtime/baked-secret-key-base",
    ]);
  });

  it("catches multi-line System.get_env fallback and downgrades legacy config/config.exs literal when runtime.exs overrides safely", () => {
    const secret = fakeSecret("generic-password");
    const multilineFallback = check({
      phoenix: true,
      https: false,
      files: [
        {
          path: "config/runtime.exs",
          content: [
            "import Config",
            "secret_key_base =",
            '  System.get_env("SECRET_KEY_BASE") ||',
            `    "${secret}"`,
            "config :demo, DemoWeb.Endpoint, secret_key_base: secret_key_base",
          ].join("\n"),
        },
      ],
    });
    expect(rules(multilineFallback)).toEqual(["high elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(multilineFallback)).not.toContain(secret);

    const legacyDowngraded = check({
      phoenix: true,
      https: false,
      files: [
        {
          path: "config/config.exs",
          content: [
            "import Config",
            "config :demo, DemoWeb.Endpoint,",
            `  secret_key_base: "${secret}"`,
          ].join("\n"),
        },
        {
          path: "config/runtime.exs",
          content: CLEAN_RUNTIME_EXS,
        },
      ],
    });
    expect(rules(legacyDowngraded)).toEqual(["medium elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(legacyDowngraded)).not.toContain(secret);
  });

  it("fails closed when secret_key_base is hardcoded or has a literal fallback in prod/runtime config", () => {
    const secret = fakeSecret("generic-password");
    const direct = check({
      phoenix: true,
      https: false,
      files: [
        {
          path: "config/prod.exs",
          content: [
            "import Config",
            "config :demo, DemoWeb.Endpoint,",
            `  secret_key_base: "${secret}"`,
          ].join("\n"),
        },
      ],
    });
    expect(rules(direct)).toEqual(["high elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(direct)).not.toContain(secret);

    const fallbackOr = check({
      phoenix: true,
      https: false,
      files: [
        {
          path: "config/runtime.exs",
          content: [
            "import Config",
            `secret_key_base = System.get_env("SECRET_KEY_BASE") || "${secret}"`,
            "config :demo, DemoWeb.Endpoint, secret_key_base: secret_key_base",
          ].join("\n"),
        },
      ],
    });
    expect(rules(fallbackOr)).toEqual(["high elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(fallbackOr)).not.toContain(secret);

    const fallbackDefaultArg = check({
      phoenix: true,
      https: false,
      files: [
        {
          path: "config/runtime.exs",
          content: [
            "import Config",
            "config :demo, DemoWeb.Endpoint,",
            `  secret_key_base: System.get_env("SECRET_KEY_BASE", "${secret}")`,
          ].join("\n"),
        },
      ],
    });
    expect(rules(fallbackDefaultArg)).toEqual(["high elixir-runtime/baked-secret-key-base"]);
    expect(JSON.stringify(fallbackDefaultArg)).not.toContain(secret);
  });

  it("ignores dev.exs and test.exs and commented-out secret_key_base lines", () => {
    const secret = fakeSecret("generic-password");
    const findings = check({
      phoenix: true,
      https: false,
      files: [
        {
          path: "config/dev.exs",
          content: `config :demo, DemoWeb.Endpoint, secret_key_base: "${secret}", check_origin: false\n`,
        },
        {
          path: "config/test.exs",
          content: `config :demo, DemoWeb.Endpoint, secret_key_base: "${secret}", check_origin: false\n`,
        },
        {
          path: "config/prod.exs",
          content: `# secret_key_base: "${secret}"\n# check_origin: false\nconfig :logger, level: :info\n`,
        },
      ],
    });
    expect(findings).toEqual([]);
  });
});

describe("checkElixirRuntimeConfig: Phoenix check_origin and force_ssl", () => {
  it("fails closed when check_origin: false is set in config/prod.exs or config/runtime.exs", () => {
    const inProd = check({
      phoenix: true,
      files: [
        {
          path: "config/prod.exs",
          content: [
            "import Config",
            "config :demo, DemoWeb.Endpoint,",
            "  force_ssl: [rewrite_on: [:x_forwarded_proto]],",
            "  check_origin: false",
          ].join("\n"),
        },
      ],
    });
    expect(rules(inProd)).toEqual(["high elixir-runtime/check-origin-disabled"]);
    expect(inProd[0]).toMatchObject({
      file: "config/prod.exs",
      line: 4,
      category: "exposure",
    });

    const inRuntime = check({
      phoenix: true,
      files: [
        {
          path: "config/runtime.exs",
          content: [
            "import Config",
            "config :demo, DemoWeb.Endpoint,",
            "  force_ssl: [rewrite_on: [:x_forwarded_proto]],",
            "  check_origin: false",
          ].join("\n"),
        },
      ],
    });
    expect(rules(inRuntime)).toEqual(["high elixir-runtime/check-origin-disabled"]);
    expect(inRuntime[0]?.file).toBe("config/runtime.exs");
  });

  it("warns (medium) when force_ssl is absent in Phoenix production config over HTTPS", () => {
    const findings = check({
      phoenix: true,
      https: true,
      files: [
        {
          path: "config/runtime.exs",
          content: CLEAN_RUNTIME_EXS,
        },
      ],
    });
    expect(rules(findings)).toEqual(["medium elixir-runtime/force-ssl-missing"]);
    expect(findings[0]?.remediation).toContain("force_ssl");
  });

  it("skips force_ssl warning when https is false or for non-Phoenix Plug apps", () => {
    expect(
      check({
        phoenix: true,
        https: false,
        files: [{ path: "config/runtime.exs", content: CLEAN_RUNTIME_EXS }],
      }),
    ).toEqual([]);

    expect(
      check({
        phoenix: false,
        https: true,
        files: [
          { path: "config/prod.exs", content: "import Config\nconfig :logger, level: :info\n" },
        ],
      }),
    ).toEqual([]);
  });
});
