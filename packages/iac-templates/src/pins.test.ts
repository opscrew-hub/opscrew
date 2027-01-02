import { readFile } from "node:fs/promises";
import {
  AppBuildSchema,
  ELIXIR_OTP_COMPAT,
  ELIXIR_VERSIONS,
  OTP_VERSIONS,
  RUBY_VERSIONS,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  assetSha256,
  buildpackTomlUrl,
  buildpackVersion,
  checkedAssetSha256,
  checksumsFileSha256,
  dependencyVersions,
  formatActionPin,
  installerPhpMinors,
  latestReleaseUrl,
  latestReleaseVersion,
  lynisPublished,
  nextPeclChecksum,
  OFFER_SOURCES,
  parseActionPin,
  parseImageRef,
  peclPhpMinors,
  platformManifest,
  readBuilderConfig,
  releaseBodySha256,
  releaseNotesSha1,
  replaceOffers,
  replacePin,
  setAssetChecksum,
  setPackageVersion,
  setPeclChecksum,
  setToolChecksum,
  setToolVersion,
  verifiedSha256,
} from "../scripts/update-pins-lib";
import {
  ACTIONS,
  BUILDPACKS_OFFERS,
  DOTNET_RUNTIME_IMAGES,
  detectStack,
  ELIXIR_DEFAULT_OTP,
  ELIXIR_RUNTIME_BASE,
  ELIXIR_RUNTIME_IMAGES,
  elixirBuilderImage,
  GITHUB_RUNNER_RELEASE,
  HUGO_RELEASE,
  IMAGES,
  JAVA_RUNTIME_IMAGES,
  LINUXGSM_RELEASE,
  LOCAL_TOOLS,
  LYNIS_DOWNLOADS_PAGE,
  MAILCOW,
  PACKAGE_MANAGERS,
  PECL_EXTENSIONS,
  PHP_RUNTIME_IMAGES,
  PHP_SOURCE_EXTENSIONS,
  PLATFORM_RUNNERS,
  PYPI_PACKAGES,
  peclTarballUrl,
  RUBY_RUNTIME_IMAGES,
  RUNTIME_DEFAULTS,
  SOPS_RELEASE,
  TOOL_RELEASES,
  TOOLS,
  toolDownloadUrl,
} from "./index";

const SOURCE = readFile(new URL("./pins.ts", import.meta.url), "utf8");
const FIXTURES = new URL("./__fixtures__/pins/", import.meta.url);
const HEX64 = /^[0-9a-f]{64}$/;

describe("pins.ts", () => {
  it("is exported from the package root, next to detectStack", () => {
    expect(typeof detectStack).toBe("function");
    for (const table of [IMAGES, TOOLS, ACTIONS, RUNTIME_DEFAULTS, BUILDPACKS_OFFERS]) {
      expect(Object.keys(table).length).toBeGreaterThan(0);
    }
  });

  it("pins every image as repo:tag@sha256", () => {
    for (const [key, { ref }] of Object.entries(IMAGES)) {
      expect(parseImageRef(ref).digest, key).toMatch(HEX64);
    }
    const tags = Object.fromEntries(
      Object.entries(IMAGES).map(([key, { ref }]) => [key, parseImageRef(ref).tag]),
    );
    expect(tags).toMatchObject({
      nodeAlpine: "24-alpine",
      nodeDebian: "24-trixie-slim",
      kamalProxy: "v0.10.5",
      railpackFrontend: "v0.42.0",
      paketoBuilder: "0.0.238",
      paketoRun: "0.0.183",
      postgres: "17.12-alpine",
      valkey: "8.1.13-alpine",
      mysql: "8.4.13.1",
      mariadb: "12.3.4",
      mongodb: "8.0.40",
      rabbitmq: "4.3",
      nats: "2.15-alpine",
      kafka: "4.3.2",
      redpanda: "v26.2.8",
      garage: "v2.4.1",
      redis: "8.10.5-alpine",
      dragonfly: "v2.0.9",
      opensearch: "3.9.0",
      elasticsearch: "9.5.9",
      meilisearch: "v1.55.1",
      typesense: "30.2",
      clickhouse: "26.3",
      neo4j: "2026.09-community",
      pgbouncer: "1.26.2",
      sshAudit: "v3.9.0",
      testssl: "3.2",
      nginx: "1.30.6-alpine",
      openlitespeed: "1.9.6-lsphp84",
      certbot: "v5.8.0",
      pebble: "2.10.3",
      linuxTools: "latest",
      beszel: "0.21.2",
      beszelAgent: "0.21.2",
      gitea: "28.4.0-rootless",
      headscale: "v0.29.9",
      alloy: "v1.21.3",
      prometheus: "v3.15.1",
      loki: "3.7.11",
      grafana: "13.3.4",
      php74Cli: "7.4-cli",
      php80Cli: "8.0-cli",
      php81Cli: "8.1-cli",
      php82Cli: "8.2-cli",
      php83Cli: "8.3-cli",
      php84Cli: "8.4-cli",
      php85Cli: "8.5-cli",
      pgvector: "1.0.0-pg17-trixie",
      postgis: "17-3.7-alpine",
      composer: "2.11.4",
      bunSlim: "1.4.5-slim",
      denoBin: "bin-2.9.10",
      debianBookwormSlim: "bookworm-slim",
      roadrunner: "2025.1.15",
      phpExtensionInstaller: "2.13.4",
      distrolessJava17: "nonroot",
      distrolessJava21: "nonroot",
      distrolessJava25: "nonroot",
      distrolessBase: "nonroot",
      distrolessStatic: "nonroot",
      distrolessCc: "nonroot",
      temurin17Jdk: "17-jdk-noble",
      temurin21Jdk: "21-jdk-noble",
      temurin25Jdk: "25-jdk-noble",
      maven17: "3.9-eclipse-temurin-17",
      maven21: "3.9-eclipse-temurin-21",
      maven25: "3.9-eclipse-temurin-25",
      gradle17: "8-jdk17",
      gradle21: "8-jdk21",
      gradle25: "9-jdk25",
      graalvm21: "21",
      graalvm25: "25",
      golangAlpine: "1.26-alpine",
      golangDebian: "1.26-bookworm",
      cargoChef: "0.1.78-rust-1.98-slim-bookworm",
      dotnet8Sdk: "8.0-noble",
      dotnet9Sdk: "9.0-noble",
      dotnet10Sdk: "10.0-noble",
      dotnet10SdkAot: "10.0-noble-aot",
      dotnet8Aspnet: "8.0-noble-chiseled",
      dotnet9Aspnet: "9.0-noble-chiseled",
      dotnet10Aspnet: "10.0-noble-chiseled",
      dotnet8RuntimeDeps: "8.0-noble-chiseled",
      dotnet9RuntimeDeps: "9.0-noble-chiseled",
      dotnet10RuntimeDeps: "10.0-noble-chiseled",
    });
    // One Bun installs the packages everywhere: in a Node.js image and in Bun's own.
    expect(IMAGES.bunSlim.ref).toContain(`oven/bun:${PACKAGE_MANAGERS.bun}-slim@`);
    // Distroless publishes no versioned tags; the digest pins it, update-pins refreshes it.
    expect(parseImageRef(IMAGES.pgvector.ref).repo).toBe("pgvector/pgvector");
    expect(parseImageRef(IMAGES.postgis.ref).repo).toBe("postgis/postgis");
    expect(parseImageRef(IMAGES.linuxTools.ref).repo).toBe("gcr.io/distroless/base-debian13");
    expect(parseImageRef(IMAGES.sshAudit.ref).repo).toBe("positronsecurity/ssh-audit");
    expect(parseImageRef(IMAGES.testssl.ref).repo).toBe("ghcr.io/testssl/testssl.sh");
    expect(parseImageRef(IMAGES.nginx.ref).repo).toBe("nginxinc/nginx-unprivileged");
    expect(parseImageRef(IMAGES.openlitespeed.ref).repo).toBe("litespeedtech/openlitespeed");
    expect(parseImageRef(IMAGES.certbot.ref).repo).toBe("certbot/certbot");
    expect(parseImageRef(IMAGES.pebble.ref).repo).toBe("ghcr.io/letsencrypt/pebble");
    expect(parseImageRef(IMAGES.kafka.ref).repo).toBe("apache/kafka");
    expect(parseImageRef(IMAGES.redpanda.ref).repo).toBe("redpandadata/redpanda");
    expect(parseImageRef(IMAGES.garage.ref).repo).toBe("dxflrs/garage");
    expect(parseImageRef(IMAGES.redis.ref).repo).toBe("redis");
    expect(parseImageRef(IMAGES.dragonfly.ref).repo).toBe(
      "docker.dragonflydb.io/dragonflydb/dragonfly",
    );
    expect(parseImageRef(IMAGES.beszel.ref).repo).toBe("henrygd/beszel");
    expect(parseImageRef(IMAGES.beszelAgent.ref).repo).toBe("henrygd/beszel-agent");
    expect(parseImageRef(IMAGES.alloy.ref).repo).toBe("grafana/alloy");
    expect(parseImageRef(IMAGES.prometheus.ref).repo).toBe("prom/prometheus");
    expect(parseImageRef(IMAGES.loki.ref).repo).toBe("grafana/loki");
    expect(parseImageRef(IMAGES.grafana.ref).repo).toBe("grafana/grafana");
    expect(parseImageRef(IMAGES.gitea.ref).repo).toBe("gitea/gitea");
    expect(parseImageRef(IMAGES.headscale.ref).repo).toBe("ghcr.io/juanfont/headscale");
    expect(parseImageRef(IMAGES.roadrunner.ref).repo).toBe("ghcr.io/roadrunner-server/roadrunner");
    expect(parseImageRef(IMAGES.phpExtensionInstaller.ref).repo).toBe(
      "mlocati/php-extension-installer",
    );
    const phpImages = ["frankenphp", "php"].flatMap((name) =>
      ["82", "83", "84", "85"].flatMap((minor) =>
        name === "frankenphp"
          ? [`frankenphp${minor}`]
          : [`php${minor}CliAlpine`, `php${minor}CliDebian`, `php${minor}FpmAlpine`],
      ),
    );
    expect(Object.keys(IMAGES).sort()).toEqual(
      [
        "alloy",
        "natsBox",
        "rabbitmqPerfTest",
        "alpine",
        "beszel",
        "beszelAgent",
        "buildkit",
        "busybox",
        "caddy",
        "caddyBuilder",
        "cargoChef",
        "certbot",
        "composer",
        "cloudflared",
        "curl",
        "bunSlim",
        "debianBookwormSlim",
        "denoBin",
        "distrolessBase",
        "distrolessCc",
        "distrolessJava17",
        "distrolessJava21",
        "distrolessJava25",
        "distrolessStatic",
        "dockerCli",
        "dockerDind",
        "dockerfileSyntax",
        "dotnet10Aspnet",
        "dotnet10RuntimeDeps",
        "dotnet10Sdk",
        "dotnet10SdkAot",
        "dotnet8Aspnet",
        "dotnet8RuntimeDeps",
        "dotnet8Sdk",
        "dotnet9Aspnet",
        "dotnet9RuntimeDeps",
        "dotnet9Sdk",
        "dragonfly",
        "elixir117Otp26",
        "elixir117Otp27",
        "elixir118Otp26",
        "elixir118Otp27",
        "elixir118Otp28",
        "elixir119Otp26",
        "elixir119Otp27",
        "elixir119Otp28",
        "redis",
        "garage",
        "gitea",
        "golangAlpine",
        "golangDebian",
        "graalvm21",
        "graalvm25",
        "gradle17",
        "gradle21",
        "gradle25",
        "grafana",
        "headscale",
        "kafka",
        "kamalProxy",
        "linuxTools",
        "loki",
        "mariadb",
        "maven17",
        "maven21",
        "maven25",
        "mongodb",
        "mysql",
        "nats",
        "nodeAlpine",
        "nodeDebian",
        "opensearch",
        "elasticsearch",
        "meilisearch",
        "typesense",
        "clickhouse",
        "neo4j",
        "nginx",
        "openlitespeed",
        "paketoBuilder",
        "paketoRun",
        "pebble",
        "pgbouncer",
        ...phpImages,
        "phpExtensionInstaller",
        "php74Cli",
        "php80Cli",
        "php81Cli",
        "php82Cli",
        "php83Cli",
        "php84Cli",
        "php85Cli",
        "pgvector",
        "portainer",
        "postgis",
        "postgres",
        "prometheus",
        "python",
        "railpackFrontend",
        "rabbitmq",
        "roadrunner",
        "rclone",
        "redpanda",
        "ruby33Slim",
        "ruby34Slim",
        "ruby40Slim",
        "sshAudit",
        "temurin17Jdk",
        "temurin21Jdk",
        "temurin25Jdk",
        "testssl",
        "trivy",
        "valkey",
      ].sort(),
    );
  });

  it("pins pack, Railpack, supercronic and age by version and a SHA-256 per architecture, cosign by version", async () => {
    expect(TOOLS.pack.version).toBe("0.40.11");
    expect(Object.keys(TOOLS.age).sort()).toEqual(["sha256", "version"]);
    expect(Object.keys(TOOLS.age.sha256).sort()).toEqual(["amd64", "arm64"]);
    expect(TOOLS.railpack.version).toBe("0.42.0");
    expect(TOOLS.supercronic.version).toBe("0.2.52");
    expect(TOOLS.tini.version).toBe("0.19.0");
    expect(Object.keys(TOOLS.tini.sha256).sort()).toEqual(["amd64", "arm64"]);
    expect(TOOLS.cosign).not.toHaveProperty("sha256");
    for (const [tool, pin] of Object.entries(TOOLS)) {
      if (!("sha256" in pin) || typeof pin.sha256 === "string") continue;
      for (const [arch, value] of Object.entries(pin.sha256)) {
        expect(value, `${tool} ${arch}`).toMatch(HEX64);
      }
    }
    const lines = (await SOURCE).split("\n");
    expect(lines.filter((line) => /^\s+(amd64|arm64|version|sha256): ""/.test(line))).toEqual([]);
    expect(
      lines.filter((line) => /^\s+"",?$|(sops|runner)Asset\("[\w-]+", ""\)/.test(line)),
    ).toEqual([]);
  });

  it("pins the GitHub Actions runner 2.338.2: each platform's release archive and its SHA-256", () => {
    const runner = TOOLS.githubRunner;
    expect(runner.version).toBe("2.338.2");
    expect(Object.keys(runner.assets).sort()).toEqual([
      "linux-arm64",
      "linux-x64",
      "osx-arm64",
      "osx-x64",
      "win-x64",
    ]);
    const base = "https://github.com/actions/runner/releases/download/v2.338.2/";
    expect(runner.assets["linux-x64"].url).toBe(`${base}actions-runner-linux-x64-2.338.2.tar.gz`);
    expect(runner.assets["linux-arm64"].url).toBe(
      `${base}actions-runner-linux-arm64-2.338.2.tar.gz`,
    );
    expect(runner.assets["win-x64"].url).toBe(`${base}actions-runner-win-x64-2.338.2.zip`);
    expect(runner.assets["osx-x64"].url).toBe(`${base}actions-runner-osx-x64-2.338.2.tar.gz`);
    expect(runner.assets["osx-arm64"].url).toBe(`${base}actions-runner-osx-arm64-2.338.2.tar.gz`);
    for (const [platform, asset] of Object.entries(runner.assets)) {
      expect(asset.sha256, platform).toMatch(HEX64);
    }
    expect(new Set(Object.values(runner.assets).map((asset) => asset.sha256)).size).toBe(5);
    expect(GITHUB_RUNNER_RELEASE.repo).toBe("actions/runner");
    expect(GITHUB_RUNNER_RELEASE.tag("2.338.2")).toBe("v2.338.2");
  });

  it("pins GitLab's, Forgejo's and Gitea's runners: a binary and its SHA-256 per CPU, and the oldest host", () => {
    expect(
      Object.entries(PLATFORM_RUNNERS).map(([id, pin]) => [id, pin?.version, pin?.minimumHost]),
    ).toEqual([
      ["gitlab", "19.7.0", undefined],
      ["forgejo", "13.3.0", "15.0.0"],
      ["gitea", "6.2.1", "1.26.2"],
    ]);
    const sums: string[] = [];
    for (const [id, pin] of Object.entries(PLATFORM_RUNNERS)) {
      for (const part of [pin, pin?.node]) {
        if (part === undefined) continue;
        expect(Object.keys(part.assets).sort(), id).toEqual(["linux-arm64", "linux-x64"]);
        for (const { url, sha256 } of Object.values(part.assets)) {
          expect(url, id).toMatch(/^https:\/\//);
          expect(url, id).toContain(`v${part.version}/`);
          expect(sha256, id).toMatch(HEX64);
          sums.push(sha256);
        }
      }
    }
    expect(new Set(sums).size).toBe(8);
    // Forgejo's runner brings no Node.js, which its actions need; the others do or need none.
    expect(PLATFORM_RUNNERS.forgejo?.node?.version).toBe("24.24.0");
  });

  it("pins Lynis by its tarball and SHA-256", () => {
    expect(TOOLS.lynis).toEqual({
      version: "3.1.7",
      url: "https://downloads.cisofy.com/lynis/lynis-3.1.7.tar.gz",
      sha256: expect.stringMatching(HEX64),
    });
    expect(LYNIS_DOWNLOADS_PAGE).toBe("https://cisofy.com/downloads/lynis/");
  });

  it("pins LinuxGSM linuxgsm.sh by release version, commit SHA, and SHA-256", () => {
    expect(TOOLS.linuxgsm).toEqual({
      version: "v26.6.0",
      url: `https://raw.githubusercontent.com/${LINUXGSM_RELEASE.repo}/${LINUXGSM_RELEASE.commit}/linuxgsm.sh`,
      sha256: "f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e",
    });
    expect(LINUXGSM_RELEASE.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("pins mailcow by its release tag and the commit the tag must name (103)", () => {
    expect(MAILCOW).toEqual({
      url: "https://github.com/mailcow/mailcow-dockerized",
      tag: expect.stringMatching(/^\d{4}-\d{2}[a-z]?$/),
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
  });

  it("pins sops for the user's machine: each platform's release binary and its SHA-256", () => {
    const sops = LOCAL_TOOLS.sops;
    expect(sops).toMatchObject({
      name: "sops",
      version: "3.13.3",
      envOverride: "OPSCREW_SOPS_BIN",
    });
    expect(Object.keys(sops.assets).sort()).toEqual([
      "darwin-amd64",
      "darwin-arm64",
      "linux-amd64",
      "linux-arm64",
      "windows-amd64",
      "windows-arm64",
    ]);
    const base = "https://github.com/getsops/sops/releases/download/v3.13.3/";
    expect(sops.assets["linux-amd64"].url).toBe(`${base}sops-v3.13.3.linux.amd64`);
    expect(sops.assets["linux-arm64"].url).toBe(`${base}sops-v3.13.3.linux.arm64`);
    expect(sops.assets["darwin-amd64"].url).toBe(`${base}sops-v3.13.3.darwin.amd64`);
    expect(sops.assets["darwin-arm64"].url).toBe(`${base}sops-v3.13.3.darwin.arm64`);
    expect(sops.assets["windows-amd64"].url).toBe(`${base}sops-v3.13.3.amd64.exe`);
    expect(sops.assets["windows-arm64"].url).toBe(`${base}sops-v3.13.3.arm64.exe`);
    for (const [platform, asset] of Object.entries(sops.assets)) {
      expect(asset.sha256, platform).toMatch(HEX64);
    }
    expect(new Set(Object.values(sops.assets).map((asset) => asset.sha256)).size).toBe(6);
    expect(SOPS_RELEASE.checksums("3.13.3")).toBe("sops-v3.13.3.checksums.txt");
  });

  it("pins every action by commit with its tag in a comment", () => {
    for (const value of Object.values(ACTIONS)) {
      expect(formatActionPin(parseActionPin(value))).toBe(value);
    }
    expect(parseActionPin(ACTIONS.checkout)).toEqual({
      action: "actions/checkout",
      repo: "actions/checkout",
      sha: "3d3c42e5aac5ba805825da76410c181273ba90b1",
      tag: "v7.0.1",
    });
    const actions = Object.values(ACTIONS).map((value) => parseActionPin(value).action);
    expect(actions.sort()).toEqual([
      "actions/checkout",
      "actions/configure-pages",
      "actions/deploy-pages",
      "actions/download-artifact",
      "actions/setup-node",
      "actions/upload-artifact",
      "actions/upload-pages-artifact",
      "cloudflare/wrangler-action",
      "docker/build-push-action",
      "docker/login-action",
      "docker/setup-buildx-action",
      "oven-sh/setup-bun",
      "sigstore/cosign-installer",
    ]);
  });

  it("pins the server-less workflows' actions at the majors chosen for them", () => {
    const major = (value: string) => parseActionPin(value).tag.split(".")[0];
    expect(major(ACTIONS.wranglerAction)).toBe("v4");
    expect(major(ACTIONS.configurePages)).toBe("v6");
    expect(major(ACTIONS.uploadPagesArtifact)).toBe("v5");
    expect(major(ACTIONS.deployPages)).toBe("v5");
    for (const key of [
      "wranglerAction",
      "setupNode",
      "setupBun",
      "uploadArtifact",
      "downloadArtifact",
      "configurePages",
      "uploadPagesArtifact",
      "deployPages",
    ] as const) {
      expect(parseActionPin(ACTIONS[key]).tag, key).toMatch(/^v\d+\.\d+\.\d+$/);
      expect(parseActionPin(ACTIONS[key]).sha, key).not.toBe("0".repeat(40));
    }
  });

  it("pins Wrangler by its npm version and Hugo extended by its tarball and SHA-256", () => {
    expect(TOOLS.wrangler).toEqual({ version: expect.stringMatching(/^4\.\d+\.\d+$/) });
    const { version } = TOOLS.hugo;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(TOOLS.hugo).toEqual({
      version,
      url: `https://github.com/gohugoio/hugo/releases/download/v${version}/hugo_extended_${version}_linux-amd64.tar.gz`,
      sha256: expect.stringMatching(HEX64),
    });
    expect(HUGO_RELEASE.checksums("0.168.0")).toBe("hugo_0.168.0_checksums.txt");
  });

  it("pins FrankenPHP on Debian, the PHP CLI on Alpine and Debian and PHP-FPM on Alpine for every PHP minor a plan takes", () => {
    const minors = AppBuildSchema.shape.phpVersion.unwrap().options;
    expect(Object.keys(PHP_RUNTIME_IMAGES)).toEqual([...minors]);
    const pinned = Object.values(IMAGES).map(({ ref }) => ref);
    const frankenphpReleases = new Set<string>();
    for (const minor of minors) {
      const images = PHP_RUNTIME_IMAGES[minor];
      expect(Object.keys(images).sort(), minor).toEqual([
        "cliAlpine",
        "cliDebian",
        "fpmAlpine",
        "frankenphp",
      ]);
      // Each is an IMAGES entry, so update-pins refreshes its digest.
      for (const { ref } of Object.values(images)) expect(pinned, ref).toContain(ref);
      const frankenphp = parseImageRef(images.frankenphp.ref);
      expect(frankenphp.repo).toBe("dunglas/frankenphp");
      const [, release, php] = /^(\d+\.\d+\.\d+)-php(\d+\.\d+)-trixie$/.exec(frankenphp.tag) ?? [];
      expect(php, frankenphp.tag).toBe(minor);
      frankenphpReleases.add(release as string);
      expect(parseImageRef(images.cliAlpine.ref)).toMatchObject({
        repo: "php",
        tag: `${minor}-cli-alpine`,
      });
      expect(parseImageRef(images.cliDebian.ref)).toMatchObject({
        repo: "php",
        tag: `${minor}-cli-trixie`,
      });
      expect(parseImageRef(images.fpmAlpine.ref)).toMatchObject({
        repo: "php",
        tag: `${minor}-fpm-alpine`,
      });
    }
    expect([...frankenphpReleases]).toEqual(["1.14.3"]);
  });

  it("pins Ruby's slim image on Debian trixie for every rubyVersion the schema takes, and no other", () => {
    // The schema's list and the rubyVersion field it builds agree, and the pins follow them.
    expect([...AppBuildSchema.shape.rubyVersion.unwrap().options]).toEqual([...RUBY_VERSIONS]);
    expect(Object.keys(RUBY_RUNTIME_IMAGES)).toEqual([...RUBY_VERSIONS]);
    const pinned = Object.values(IMAGES).map(({ ref }) => ref);
    const rubyPins = Object.values(IMAGES).filter(({ ref }) => parseImageRef(ref).repo === "ruby");
    expect(rubyPins.length).toBe(RUBY_VERSIONS.length);
    for (const minor of RUBY_VERSIONS) {
      const { ref } = RUBY_RUNTIME_IMAGES[minor];
      // Each is an IMAGES entry, so update-pins refreshes its digest.
      expect(pinned, ref).toContain(ref);
      expect(parseImageRef(ref), minor).toMatchObject({
        repo: "ruby",
        tag: `${minor}-slim-trixie`,
        digest: expect.stringMatching(HEX64),
      });
    }
  });

  it("pins hexpm/elixir on Debian Bookworm slim for every ELIXIR_OTP_COMPAT pair and debian:bookworm-slim for runtime", () => {
    expect([...AppBuildSchema.shape.elixirVersion.unwrap().options]).toEqual([...ELIXIR_VERSIONS]);
    expect([...AppBuildSchema.shape.otpVersion.unwrap().options]).toEqual([...OTP_VERSIONS]);
    expect(Object.keys(ELIXIR_RUNTIME_IMAGES)).toEqual([...ELIXIR_VERSIONS]);

    const pinned = Object.values(IMAGES).map(({ ref }) => ref);
    expect(pinned).toContain(ELIXIR_RUNTIME_BASE.ref);
    expect(parseImageRef(ELIXIR_RUNTIME_BASE.ref)).toMatchObject({
      repo: "debian",
      tag: "bookworm-slim",
      digest: expect.stringMatching(HEX64),
    });

    const elixirPins = Object.values(IMAGES).filter(
      ({ ref }) => parseImageRef(ref).repo === "hexpm/elixir",
    );
    const totalPairs = ELIXIR_VERSIONS.reduce(
      (sum, minor) => sum + ELIXIR_OTP_COMPAT[minor].length,
      0,
    );
    expect(elixirPins.length).toBe(totalPairs);

    for (const elixir of ELIXIR_VERSIONS) {
      const compatible = ELIXIR_OTP_COMPAT[elixir];
      expect(compatible).toContain(ELIXIR_DEFAULT_OTP[elixir]);
      expect(Object.keys(ELIXIR_RUNTIME_IMAGES[elixir]).sort()).toEqual([...compatible].sort());

      for (const otp of OTP_VERSIONS) {
        const pin = elixirBuilderImage(elixir, otp);
        if (!compatible.includes(otp)) {
          expect(pin, `${elixir}+${otp}`).toBeUndefined();
          continue;
        }
        expect(pin, `${elixir}+${otp}`).toBeDefined();
        const ref = pin?.ref as string;
        expect(pinned, ref).toContain(ref);
        const parsed = parseImageRef(ref);
        expect(parsed).toMatchObject({
          repo: "hexpm/elixir",
          digest: expect.stringMatching(HEX64),
        });
        const match = /^(\d+\.\d+)\.(\d+)-erlang-(\d+)\.\d+.*-debian-bookworm-\d+-slim$/.exec(
          parsed.tag,
        );
        expect(match, parsed.tag).not.toBeNull();
        expect(match?.[1]).toBe(elixir);
        expect(match?.[3]).toBe(otp);
        // Elixir 1.18 + OTP 28 requires Elixir 1.18.4+
        if (elixir === "1.18" && otp === "28") {
          expect(Number(match?.[2])).toBeGreaterThanOrEqual(4);
        }
      }
    }
  });

  it("pins Java LTS builders, GraalVM native image builders and zero-shell distroless JREs (088)", () => {
    expect(Object.keys(JAVA_RUNTIME_IMAGES).sort()).toEqual(["17", "21", "25"]);
    const pinned = Object.values(IMAGES).map(({ ref }) => ref);
    for (const [major, set] of Object.entries(JAVA_RUNTIME_IMAGES)) {
      for (const { ref } of Object.values(set)) expect(pinned, ref).toContain(ref);
      expect(parseImageRef(set.jdk.ref), major).toMatchObject({
        repo: "eclipse-temurin",
        tag: `${major}-jdk-noble`,
        digest: expect.stringMatching(HEX64),
      });
      expect(parseImageRef(set.maven.ref), major).toMatchObject({
        repo: "maven",
        tag: `3.9-eclipse-temurin-${major}`,
        digest: expect.stringMatching(HEX64),
      });
      expect(parseImageRef(set.runtime.ref), major).toMatchObject({
        repo: `gcr.io/distroless/java${major}-debian${major === "25" ? "13" : "12"}`,
        tag: "nonroot",
        digest: expect.stringMatching(HEX64),
      });
    }
    expect(parseImageRef(IMAGES.distrolessBase.ref).repo).toBe("gcr.io/distroless/base-debian12");
    expect(parseImageRef(IMAGES.distrolessStatic.ref).repo).toBe(
      "gcr.io/distroless/static-debian12",
    );
    expect(parseImageRef(IMAGES.distrolessCc.ref).repo).toBe("gcr.io/distroless/cc-debian12");
    expect(parseImageRef(IMAGES.cargoChef.ref)).toMatchObject({
      repo: "lukemathwalker/cargo-chef",
      tag: `0.1.78-rust-${RUNTIME_DEFAULTS.rust}-slim-bookworm`,
      digest: expect.stringMatching(HEX64),
    });
  });

  it("pins .NET SDK and non-root chiseled runtime images for 8.0, 9.0 and 10.0 (088)", () => {
    expect(Object.keys(DOTNET_RUNTIME_IMAGES)).toEqual(["8.0", "9.0", "10.0"]);
    const pinned = Object.values(IMAGES).map(({ ref }) => ref);
    for (const [ver, set] of Object.entries(DOTNET_RUNTIME_IMAGES)) {
      for (const { ref } of Object.values(set)) expect(pinned, ref).toContain(ref);
      expect(parseImageRef(set.sdk.ref), ver).toMatchObject({
        repo: "mcr.microsoft.com/dotnet/sdk",
        tag: `${ver}-noble`,
        digest: expect.stringMatching(HEX64),
      });
      expect(parseImageRef(set.aspnet.ref), ver).toMatchObject({
        repo: "mcr.microsoft.com/dotnet/aspnet",
        tag: `${ver}-noble-chiseled`,
        digest: expect.stringMatching(HEX64),
      });
      expect(parseImageRef(set.runtimeDeps.ref), ver).toMatchObject({
        repo: "mcr.microsoft.com/dotnet/runtime-deps",
        tag: `${ver}-noble-chiseled`,
        digest: expect.stringMatching(HEX64),
      });
    }
  });

  it("pins RoadRunner at a release every Octane takes without downloading another", () => {
    // Octane before 2.23 offers to download another rr for any version below 2023.3.0, which
    // RoadRunner 3.x is by number; a calendar release from 2023.3.0 passes every Octane's check.
    const [year = 0, minor = 0] = parseImageRef(IMAGES.roadrunner.ref).tag.split(".").map(Number);
    expect(year * 100 + minor).toBeGreaterThanOrEqual(2023 * 100 + 3);
  });

  it("pins every PECL extension by release, tarball SHA-256 and the PHP minors it builds on", () => {
    const minors: readonly string[] = AppBuildSchema.shape.phpVersion.unwrap().options;
    expect(Object.keys(PECL_EXTENSIONS).sort()).toEqual([
      "amqp",
      "apcu",
      "igbinary",
      "imagick",
      "memcached",
      "mongodb",
      "msgpack",
      "openswoole",
      "redis",
      "swoole",
    ]);
    const shas = new Set<string>();
    for (const [name, pin] of Object.entries(PECL_EXTENSIONS)) {
      expect(pin.version, name).toMatch(/^\d+\.\d+\.\d+(?:RC\d+)?$/);
      expect(pin.sha256, name).toMatch(HEX64);
      shas.add(pin.sha256);
      expect(pin.php.length, name).toBeGreaterThan(0);
      expect(
        pin.php.every((m) => minors.includes(m)),
        name,
      ).toBe(true);
      expect([...pin.php], name).toEqual(minors.filter((m) => pin.php.includes(m as never)));
    }
    expect(shas.size).toBe(Object.keys(PECL_EXTENSIONS).length);
    // The compile-time curl hooks of each Swoole flavour.
    expect(PECL_EXTENSIONS.swoole.configure).toEqual(["--enable-swoole-curl"]);
    expect(PECL_EXTENSIONS.openswoole.configure).toEqual([
      "--enable-hook-curl",
      "--enable-openssl",
    ]);
    // OpenSwoole 26 needs PHP 8.3 or later.
    expect(PECL_EXTENSIONS.openswoole.php).toEqual(["8.3", "8.4", "8.5"]);
    expect(PECL_EXTENSIONS.swoole.php).toEqual(minors);
    expect(peclTarballUrl("swoole", PECL_EXTENSIONS.swoole.version)).toBe(
      `https://pecl.php.net/get/swoole-${PECL_EXTENSIONS.swoole.version}.tgz`,
    );
  });

  it("lists the extensions built from the pinned image's own PHP source, without a version", () => {
    for (const name of [
      "intl",
      "gd",
      "ldap",
      "pcntl",
      "opcache",
      "pdo_mysql",
      "pdo_pgsql",
      "tidy",
      "zip",
    ]) {
      expect(PHP_SOURCE_EXTENSIONS, name).toContain(name);
    }
    expect(PHP_SOURCE_EXTENSIONS.filter((name) => name in PECL_EXTENSIONS)).toEqual([]);
    expect([...PHP_SOURCE_EXTENSIONS]).toEqual([...PHP_SOURCE_EXTENSIONS].sort());
  });

  it("pins the Python packages and package managers the Dockerfiles install by exact version", () => {
    expect(Object.keys(PYPI_PACKAGES).sort()).toEqual([
      "daphne",
      "granian",
      "gunicorn",
      "hypercorn",
      "pipenv",
      "poetry",
      "uv",
      "uvicorn",
      "uvicorn_worker",
    ]);
    expect(Object.keys(PACKAGE_MANAGERS).sort()).toEqual(["bun", "pnpm", "yarn"]);
    for (const [name, version] of Object.entries({ ...PYPI_PACKAGES, ...PACKAGE_MANAGERS })) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
    // Projects without packageManager have Yarn 1 lockfiles.
    expect(PACKAGE_MANAGERS.yarn).toMatch(/^1\./);
  });

  it("defaults each language by FR-1228 rule 4, to a version a plan accepts", () => {
    expect(RUNTIME_DEFAULTS).toEqual({
      node: "24",
      python: "3.14",
      go: "1.26",
      php: "8.4",
      ruby: "3.4",
      rust: "1.98",
      dotnet: "10.0",
      java: "25",
      elixir: "1.18",
    });
    const version = AppBuildSchema.shape.runtime.shape.version;
    for (const [language, value] of Object.entries(RUNTIME_DEFAULTS)) {
      expect(version.safeParse(value).success, language).toBe(true);
    }
  });

  it("offers each Buildpacks language's default from the pinned builder, matched by prefix", () => {
    expect(Object.keys(BUILDPACKS_OFFERS).sort()).toEqual(Object.keys(OFFER_SOURCES).sort());
    for (const [language, versions] of Object.entries(BUILDPACKS_OFFERS)) {
      const wanted = RUNTIME_DEFAULTS[language as keyof typeof BUILDPACKS_OFFERS];
      expect(versions.length, language).toBeGreaterThan(0);
      expect(
        versions.some((v) => v === wanted || v.startsWith(`${wanted}.`)),
        `${language} ${wanted}`,
      ).toBe(true);
    }
    expect(BUILDPACKS_OFFERS.ruby).not.toContain("4.0.11");
  });
});

describe("the pin script's offers helpers", () => {
  const NOBLE = "io.buildpacks.stacks.noble";

  it("picks one architecture's manifest from an image index", () => {
    const index = {
      manifests: [
        { digest: `sha256:${"1".repeat(64)}`, platform: { architecture: "amd64", os: "linux" } },
        { digest: `sha256:${"2".repeat(64)}`, platform: { architecture: "arm64", os: "linux" } },
      ],
    };
    expect(platformManifest(index, "arm64")).toBe(`sha256:${"2".repeat(64)}`);
    expect(() => platformManifest({ manifests: [] }, "amd64")).toThrow(/linux\/amd64/);
  });

  it("reads the builder's stack and buildpack versions from its metadata label", async () => {
    const config = JSON.parse(await readFile(new URL("builder-config.json", FIXTURES), "utf8"));
    const builder = readBuilderConfig(config);
    expect(builder.stack).toBe(NOBLE);
    expect(buildpackVersion(builder, "paketo-buildpacks/go-dist")).toBe("2.10.31");
    expect(buildpackVersion(builder, "paketo-buildpacks/mri")).toBe("2.0.8");
    expect(() => buildpackVersion(builder, "paketo-buildpacks/ca-certificates")).toThrow(
      /3\.14\.0, 3\.13\.0/,
    );
    expect(() => buildpackVersion(builder, "paketo-buildpacks/bellsoft-liberica")).toThrow(
      /does not list/,
    );
    expect(() => readBuilderConfig({ config: { Labels: {} } })).toThrow(/metadata/);
    expect(buildpackTomlUrl("paketo-buildpacks/mri", "2.0.8")).toBe(
      "https://raw.githubusercontent.com/paketo-buildpacks/mri/v2.0.8/buildpack.toml",
    );
  });

  it("lists a dependency's versions for the builder's stack, oldest first", async () => {
    const toml = await readFile(new URL("mri-buildpack.toml", FIXTURES), "utf8");
    expect(dependencyVersions(toml, "ruby", NOBLE)).toEqual(["3.4.9", "3.4.10", "4.0.6"]);
    expect(dependencyVersions(toml, "ruby", "io.buildpacks.stacks.jammy")).toEqual(["3.3.11"]);
    expect(dependencyVersions(toml, "bundler", NOBLE)).toEqual(["2.6.9"]);
    expect(() => dependencyVersions(toml, "go", NOBLE)).toThrow(/no go/);
  });

  it("rewrites only the BUILDPACKS_OFFERS table", async () => {
    const source = await SOURCE;
    const offers = { go: ["1.26.8"], java: ["21.0.12", "25.0.4"], dotnet: ["10.0.401"], ruby: [] };
    const next = replaceOffers(source, offers);
    const at = source.indexOf("export const BUILDPACKS_OFFERS");
    expect(next.slice(0, at)).toBe(source.slice(0, at));
    expect(next.slice(at)).toContain('java: ["21.0.12", "25.0.4"],');
    expect(next.slice(at)).toContain("ruby: [],");
    expect(replaceOffers(next, BUILDPACKS_OFFERS)).toBe(replaceOffers(source, BUILDPACKS_OFFERS));
  });
});

describe("the pin script's helpers", () => {
  it("splits image references into repository, tag and digest", () => {
    const digest = "a".repeat(64);
    expect(parseImageRef("node:24-slim")).toEqual({ repo: "node", tag: "24-slim" });
    expect(parseImageRef(`basecamp/kamal-proxy:v0.10.2@sha256:${digest}`)).toEqual({
      repo: "basecamp/kamal-proxy",
      tag: "v0.10.2",
      digest,
    });
    expect(parseImageRef("ghcr.io/railwayapp/railpack-frontend:v0.42.0")).toEqual({
      repo: "ghcr.io/railwayapp/railpack-frontend",
      tag: "v0.42.0",
    });
    for (const bad of ["node", "node@sha256:abc", "node:24@sha256:xyz", "Node:24"]) {
      expect(() => parseImageRef(bad), bad).toThrow(/image reference/);
    }
  });

  it("reads an action in a subfolder, whose commit comes from its repository's tag", () => {
    const sha = "f".repeat(40);
    const setupPack = parseActionPin(`buildpacks/github-actions/setup-pack@${sha} # v5.9.0`);
    expect(setupPack).toEqual({
      action: "buildpacks/github-actions/setup-pack",
      repo: "buildpacks/github-actions",
      tag: "v5.9.0",
      sha,
    });
    expect(formatActionPin(setupPack)).toBe(`buildpacks/github-actions/setup-pack@${sha} # v5.9.0`);
    for (const bad of ["docker/build-push-action@v7", "checkout@v7"]) {
      expect(() => parseActionPin(bad), bad).toThrow(/action pin/);
    }
  });

  it("names the release assets of each tool, and reads their SHA-256", () => {
    const railpack = TOOL_RELEASES.railpack;
    expect(railpack.repo).toBe("railwayapp/railpack");
    expect(railpack.tag("0.42.0")).toBe("v0.42.0");
    expect(railpack.asset.amd64("0.42.0")).toBe(
      "railpack-v0.42.0-x86_64-unknown-linux-musl.tar.gz",
    );
    expect(TOOL_RELEASES.pack.asset.arm64("0.40.9")).toBe("pack-v0.40.9-linux-arm64.tgz");
    expect(Object.keys(TOOL_RELEASES).sort()).toEqual([
      "age",
      "cloudflared",
      "oha",
      "pack",
      "railpack",
      "supercronic",
      "tini",
    ]);
    expect(toolDownloadUrl("tini", "arm64")).toBe(
      "https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-arm64",
    );
    expect(TOOL_RELEASES.tini.sha256SumFile).toBe(true);
    expect(TOOL_RELEASES.pack.sha256SumFile).toBeUndefined();
    expect(toolDownloadUrl("supercronic", "arm64")).toBe(
      `https://github.com/aptible/supercronic/releases/download/v${TOOLS.supercronic.version}/supercronic-linux-arm64`,
    );
    expect(TOOL_RELEASES.supercronic.sha1InReleaseNotes).toBe(true);
    expect(TOOL_RELEASES.pack.sha1InReleaseNotes).toBeUndefined();
    expect(toolDownloadUrl("railpack", "arm64")).toBe(
      `https://github.com/railwayapp/railpack/releases/download/v${TOOLS.railpack.version}/railpack-v${TOOLS.railpack.version}-arm64-unknown-linux-musl.tar.gz`,
    );
    for (const arch of ["amd64", "arm64"] as const) {
      expect(toolDownloadUrl("age", arch)).toBe(
        `https://github.com/FiloSottile/age/releases/download/v${TOOLS.age.version}/age-v${TOOLS.age.version}-linux-${arch}.tar.gz`,
      );
    }
    expect(toolDownloadUrl("cloudflared", "amd64")).toBe(
      `https://github.com/cloudflare/cloudflared/releases/download/${TOOLS.cloudflared.version}/cloudflared-linux-amd64`,
    );

    const sha = "b".repeat(64);
    const release = {
      assets: [
        { name: "checksums.txt", digest: `sha256:${"c".repeat(64)}` },
        { name: "pack-v0.40.9-linux.tgz", digest: `sha256:${sha}` },
      ],
    };
    expect(assetSha256(release, "pack-v0.40.9-linux.tgz")).toBe(sha);
    expect(() => assetSha256(release, "pack-v0.40.9-macos.tgz")).toThrow(
      /checksums\.txt, pack-v0\.40\.9-linux\.tgz/,
    );
    const noDigest = { assets: [{ name: "pack-v0.40.9-linux.tgz", digest: null }] };
    expect(() => assetSha256(noDigest, "pack-v0.40.9-linux.tgz")).toThrow(/SHA-256/);
  });

  it("replaces one pinned value", async () => {
    const source = await SOURCE;
    const { ref } = IMAGES.nodeAlpine;
    const filled = `${parseImageRef(ref).repo}:${parseImageRef(ref).tag}@sha256:${"d".repeat(64)}`;
    const before = source.split("\n");
    const changed = replacePin(source, ref, filled)
      .split("\n")
      .filter((line, i) => line !== before[i]);
    expect(changed).toEqual([before.find((line) => line.includes(ref))?.replace(ref, filled)]);
    expect(replacePin(source, IMAGES.trivy.ref, IMAGES.trivy.ref)).toBe(source);
    expect(() => replacePin(source, "node:99", "node:100")).toThrow(/once/);
    expect(() => replacePin('a: "x",\nb: "x",\n', "x", "y")).toThrow(/once/);
  });

  it("sets one tool checksum in the TOOLS table and leaves the rest alone", async () => {
    const source = await SOURCE;
    const sha = "e".repeat(64);
    const next = setToolChecksum(source, "railpack", "arm64", sha);
    const railpackBlock = next.slice(next.indexOf("  railpack: {"));
    expect(railpackBlock).toMatch(new RegExp(`arm64: "${sha}",\\n`));
    expect(railpackBlock).toContain(`amd64: "${TOOLS.railpack.sha256.amd64}"`);
    expect(next.split("\n").length).toBe(source.split("\n").length);
    const packFirst = setToolChecksum(source, "pack", "amd64", sha);
    expect(packFirst.slice(0, packFirst.indexOf("  railpack: {"))).toContain(`amd64: "${sha}",`);
    expect(() => setToolChecksum(source, "cosign", "amd64", sha)).toThrow(/cosign/);
  });

  it("reads a package's newest release from PyPI's JSON and npm's latest", () => {
    expect(latestReleaseUrl("pypi", "poetry")).toBe("https://pypi.org/pypi/poetry/json");
    expect(latestReleaseUrl("npm", "pnpm")).toBe("https://registry.npmjs.org/pnpm/latest");
    expect(latestReleaseVersion("pypi", { info: { version: "2.5.1" } })).toBe("2.5.1");
    expect(latestReleaseVersion("npm", { name: "yarn", version: "1.22.22" })).toBe("1.22.22");
    for (const bad of [{ info: { version: "3.0.0b1" } }, { info: {} }, {}, null]) {
      expect(() => latestReleaseVersion("pypi", bad), JSON.stringify(bad)).toThrow(/release/);
    }
    expect(() => latestReleaseVersion("npm", { version: "13.0.0-rc.1" })).toThrow(/release/);
  });

  it("sets one package version in its table and leaves the rest alone", async () => {
    const source = await SOURCE;
    const next = setPackageVersion(source, "PYPI_PACKAGES", "uv", "9.9.9");
    const before = source.split("\n");
    expect(next.split("\n").filter((line, i) => line !== before[i])).toEqual(['  uv: "9.9.9",']);
    // pnpm is only in PACKAGE_MANAGERS.
    expect(setPackageVersion(source, "PACKAGE_MANAGERS", "pnpm", "9.9.9")).toContain(
      '  pnpm: "9.9.9",',
    );
    expect(() => setPackageVersion(source, "PYPI_PACKAGES", "pnpm", "1.0.0")).toThrow(/pnpm/);
    expect(() => setPackageVersion(source, "NOPE", "uv", "1.0.0")).toThrow(/NOPE/);
  });

  it("reads the SHA-1 a release's notes list for one asset", async () => {
    const release = JSON.parse(
      await readFile(new URL("supercronic-release.json", FIXTURES), "utf8"),
    ) as { body: string };
    expect(releaseNotesSha1(release.body, "supercronic-linux-amd64")).toBe(
      "0795da10bf6303e9680a2c2bd8dd6b9aa33ebda2",
    );
    expect(releaseNotesSha1(release.body, "supercronic-linux-arm64")).toBe(
      "e0023a0346354a153a4a2708c657308890823d14",
    );
    // The arm asset's name is a prefix of arm64's, and it has its own checksum.
    expect(releaseNotesSha1(release.body, "supercronic-linux-arm")).toBe(
      "1d03803120f035569dc528cee117b9220ee959b8",
    );
    const lf = release.body.replaceAll("\r\n", "\n");
    expect(releaseNotesSha1(lf, "supercronic-linux-arm64")).toBe(
      "e0023a0346354a153a4a2708c657308890823d14",
    );
    expect(() => releaseNotesSha1(release.body, "supercronic-darwin-arm64")).toThrow(
      /no SHA-1 for supercronic-darwin-arm64/,
    );
    expect(() => releaseNotesSha1("", "supercronic-linux-amd64")).toThrow(/SHA-1/);
  });

  it("gives an asset's SHA-256 only when its SHA-1 matches", () => {
    // The FIPS 180 test vectors for "abc".
    const abc = new TextEncoder().encode("abc");
    const sha1 = "a9993e364706816aba3e25717850c26c9cd0d89d";
    expect(verifiedSha256(abc, sha1, "abc.bin")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const other = new TextEncoder().encode("abd");
    expect(() => verifiedSha256(other, sha1, "abc.bin")).toThrow(/abc\.bin.*SHA-1/);
  });

  it("checks a download against a published SHA-256 too", () => {
    const abc = new TextEncoder().encode("abc");
    const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(verifiedSha256(abc, sha256, "lynis.tar.gz")).toBe(sha256);
    const other = new TextEncoder().encode("abd");
    expect(() => verifiedSha256(other, sha256, "lynis.tar.gz")).toThrow(
      /lynis\.tar\.gz does not match its published SHA-256/,
    );
  });

  it("takes sops's SHA-256 from GitHub only when the release's checksums file agrees", () => {
    const [a, b] = ["a".repeat(64), "b".repeat(64)];
    const name = SOPS_RELEASE.asset["linux-arm64"]("3.13.3");
    expect(name).toBe("sops-v3.13.3.linux.arm64");
    const release = {
      assets: [
        { name, digest: `sha256:${a}` },
        { name: "sops-v3.13.3.linux.arm64.spdx.sbom.json", digest: `sha256:${b}` },
      ],
    };
    const checksums = `${b}  sops-v3.13.3.linux.arm64.spdx.sbom.json\r\n${a}  ${name}\r\n`;
    expect(checkedAssetSha256(release, checksums, name)).toBe(a);
    expect(() => checkedAssetSha256(release, `${b}  ${name}\n`, name)).toThrow(
      /differs from the checksums file/,
    );
    expect(() => checkedAssetSha256(release, `${a}  ${name}.spdx.sbom.json\n`, name)).toThrow(
      /lists no sops-v3\.13\.3\.linux\.arm64/,
    );
  });

  it("takes Hugo's SHA-256 from GitHub only when the release's checksums file agrees", () => {
    const [a, b] = ["a".repeat(64), "b".repeat(64)];
    const name = HUGO_RELEASE.asset("0.168.0");
    expect(name).toBe("hugo_extended_0.168.0_linux-amd64.tar.gz");
    const plain = "hugo_0.168.0_linux-amd64.tar.gz";
    const withDeploy = "hugo_extended_withdeploy_0.168.0_linux-amd64.tar.gz";
    const release = {
      assets: [
        { name: plain, digest: `sha256:${b}` },
        { name, digest: `sha256:${a}` },
        { name: withDeploy, digest: `sha256:${b}` },
      ],
    };
    const checksums = `${b}  ${plain}\n${a}  ${name}\n${b}  ${withDeploy}\n`;
    expect(checkedAssetSha256(release, checksums, name)).toBe(a);
    expect(() => checkedAssetSha256(release, `${b}  ${name}\n`, name)).toThrow(
      /differs from the checksums file/,
    );
    expect(() => checkedAssetSha256(release, `${a}  ${withDeploy}\n`, name)).toThrow(
      /lists no hugo_extended_0\.168\.0/,
    );
  });

  it("sets Hugo's checksum and Wrangler's version in TOOLS, and leaves the rest alone", async () => {
    const source = await SOURCE;
    const sha = "f".repeat(64);
    const before = source.split("\n");
    const changed = (next: string) => next.split("\n").filter((line, i) => line !== before[i]);
    expect(changed(setToolChecksum(source, "hugo", "sha256", sha))).toEqual([
      `    sha256: "${sha}",`,
    ]);
    expect(changed(setToolVersion(source, "wrangler", "4.999.0"))).toEqual([
      '    version: "4.999.0",',
    ]);
    expect(latestReleaseVersion("npm", { name: "wrangler", version: "4.152.0" })).toBe("4.152.0");
    expect(() => setToolVersion(source, "hugo", "1.0.0")).toThrow(/hugo version/);
  });

  it("reads one file's SHA-256 from a checksums file, as tini publishes one beside each asset", () => {
    const sha = "a".repeat(64);
    expect(checksumsFileSha256(`${sha}  tini-static-arm64\n`, "tini-static-arm64")).toBe(sha);
    expect(checksumsFileSha256(`${sha} *tini-static-arm64\r\n`, "tini-static-arm64")).toBe(sha);
    expect(() => checksumsFileSha256(`${sha}  tini-static-arm64\n`, "tini-static-arm")).toThrow(
      /lists no tini-static-arm\./,
    );
  });

  it("reads the PHP minors a PECL release's package.xml allows", () => {
    const minors = ["8.2", "8.3", "8.4", "8.5"];
    const xml = (php: string) =>
      `<package><dependencies><required>\r\n<php>${php}</php>\r\n<pearinstaller><min>1.4.0</min></pearinstaller></required>` +
      `<optional><php><min>9.0.0</min></php></optional></dependencies></package>`;
    expect(peclPhpMinors(xml("<min>8.3.0</min>"), minors)).toEqual(["8.3", "8.4", "8.5"]);
    expect(peclPhpMinors(xml("<min>8.2.0</min><max>8.5.99</max>"), minors)).toEqual(minors);
    expect(peclPhpMinors(xml("<min>7.0.0-dev</min>\n <max>8.3.99</max>"), minors)).toEqual([
      "8.2",
      "8.3",
    ]);
    expect(() => peclPhpMinors("<package></package>", minors)).toThrow(/package\.xml/);
  });

  it("reads the PHP minors the extension installer supports for one extension", () => {
    const supported = "amqp 8.2 8.3 8.4 8.5\napcu 8.3 8.4\r\napcu2 8.2\n";
    expect(installerPhpMinors(supported, "apcu")).toEqual(["8.3", "8.4"]);
    expect(installerPhpMinors(supported, "amqp")).toEqual(["8.2", "8.3", "8.4", "8.5"]);
    expect(installerPhpMinors(supported, "redis")).toEqual([]);
  });

  it("fills an empty PECL checksum and refuses a tarball that changed under a pinned one", () => {
    const [pinned, other] = ["a".repeat(64), "b".repeat(64)];
    expect(nextPeclChecksum("redis", "6.3.0", "", pinned)).toBe(pinned);
    expect(nextPeclChecksum("redis", "6.3.0", pinned, pinned)).toBe(pinned);
    expect(() => nextPeclChecksum("redis", "6.3.0", pinned, other)).toThrow(
      /redis 6\.3\.0's tarball hashes to b{64}, not the pinned a{64}/,
    );
  });

  it("sets one PECL tarball checksum and leaves the rest alone", async () => {
    const source = await SOURCE;
    const sha = "f".repeat(64);
    const before = source.split("\n");
    const next = setPeclChecksum(source, "openswoole", sha);
    expect(next.split("\n").filter((line, i) => line !== before[i])).toEqual([
      before
        .find((line) => line.includes(PECL_EXTENSIONS.openswoole.sha256))
        ?.replace(PECL_EXTENSIONS.openswoole.sha256, sha),
    ]);
    expect(() => setPeclChecksum(source, "xdebug", sha)).toThrow(/xdebug/);
  });

  it("reads the version and SHA-256 from Lynis's downloads page", () => {
    const sha = "c".repeat(64);
    const page = `<ul><li>Package: Lynis</li><li>Version: 3.1.7</li><li>SHA256 hash: ${sha}</li></ul>`;
    expect(lynisPublished(page)).toEqual({ version: "3.1.7", sha256: sha });
    expect(() => lynisPublished("<p>Our website is getting an overhaul.</p>")).toThrow(/Lynis/);
  });

  it("sets the Lynis checksum and one sops checksum, and leaves the rest alone", async () => {
    const source = await SOURCE;
    const sha = "f".repeat(64);
    const before = source.split("\n");
    const lynis = setToolChecksum(source, "lynis", "sha256", sha);
    expect(lynis.split("\n").filter((line, i) => line !== before[i])).toEqual([
      `    sha256: "${sha}",`,
    ]);
    expect(() => setToolChecksum(source, "pack", "sha256", sha)).toThrow(/pack sha256/);

    const sops = setAssetChecksum(source, "sopsAsset", "darwin-arm64", sha);
    const changed = sops.split("\n").filter((line, i) => line !== before[i]);
    expect(changed).toEqual([
      before
        .find((line) => line.includes(LOCAL_TOOLS.sops.assets["darwin-arm64"].sha256))
        ?.replace(LOCAL_TOOLS.sops.assets["darwin-arm64"].sha256, sha),
    ]);
  });

  it("sets one runner checksum in TOOLS and leaves the rest alone", async () => {
    const source = await SOURCE;
    const sha = "a".repeat(64);
    const before = source.split("\n");
    const { sha256 } = TOOLS.githubRunner.assets["osx-arm64"];
    const next = setAssetChecksum(source, "runnerAsset", "osx-arm64", sha);
    expect(next.split("\n").filter((line, i) => line !== before[i])).toEqual([
      before.find((line) => line.includes(sha256))?.replace(sha256, sha),
    ]);
    expect(() => setAssetChecksum(source, "runnerAsset", "linux-amd64", sha)).toThrow(
      /no runnerAsset linux-amd64 checksum/,
    );
  });

  it("reads each runner platform's SHA-256 between the release body's BEGIN SHA and END SHA markers", () => {
    const [x64, arm, arm64] = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
    const body = [
      "## SHA-256 Checksums",
      "",
      `- actions-runner-linux-x64-2.338.0.tar.gz <!-- BEGIN SHA linux-x64 -->${x64}<!-- END SHA linux-x64 -->`,
      `- actions-runner-linux-arm-2.338.0.tar.gz <!-- BEGIN SHA linux-arm -->${arm}<!-- END SHA linux-arm -->`,
      `- actions-runner-linux-arm64-2.338.0.tar.gz <!-- BEGIN SHA linux-arm64 -->${arm64}<!-- END SHA linux-arm64 -->`,
    ].join("\r\n");
    expect(releaseBodySha256(body, "linux-x64")).toBe(x64);
    // linux-arm's marker is a prefix of linux-arm64's, and has its own checksum.
    expect(releaseBodySha256(body, "linux-arm64")).toBe(arm64);
    expect(() => releaseBodySha256(body, "osx-arm64")).toThrow(
      /release body gives no SHA-256 for osx-arm64/,
    );
    const unclosed = `<!-- BEGIN SHA win-x64 -->${x64}`;
    expect(() => releaseBodySha256(unclosed, "win-x64")).toThrow(/win-x64/);
    const short = `<!-- BEGIN SHA win-x64 -->${x64.slice(1)}<!-- END SHA win-x64 -->`;
    expect(() => releaseBodySha256(short, "win-x64")).toThrow(/win-x64/);
  });
});
