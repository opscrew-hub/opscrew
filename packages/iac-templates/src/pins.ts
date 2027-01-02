/**
 * Every version OpsCrew pins: images by the digest of their multi-arch index, tools by version and
 * SHA-256 (sops, for the user's machine, the GitHub Actions runner per platform, and Hugo), Wrangler
 * by its npm version, GitHub Actions by commit, the PECL extensions the PHP runtimes compile by
 * release and tarball SHA-256, the Python
 * packages and package managers the generated Dockerfiles install by version, the runtime defaults
 * and what the pinned Buildpacks builder offers. `scripts/update-pins.mjs` refreshes the digests, checksums and commits (change a tag or
 * version here first) and moves the packages and Wrangler to their newest releases; with
 * `--offers` it refreshes the Buildpacks offers instead:
 * `pnpm --filter @opscrew/iac-templates exec tsx scripts/update-pins.mjs [--offers]`.
 */
import type { LocalPlatform, LocalToolPin } from "@opscrew/core";
import type { AppBuild, RuntimeLanguage } from "@opscrew/plan-schema";

/** A CPU architecture OpsCrew builds images for. */
export type PinArch = "amd64" | "arm64";

/** An image as `repo:tag@sha256:<index digest>`. */
export interface ImagePin {
  ref: string;
}

/**
 * A tool binary: its release version and the SHA-256 of its Linux archive per architecture.
 * `sha256` is absent for a tool installed by an action that verifies it (cosign).
 */
export interface ToolPin {
  version: string;
  sha256?: Record<PinArch, string>;
}

/** A tool released as one archive for every architecture (Lynis, a shell script): URL and SHA-256. */
export interface ArchiveToolPin {
  version: string;
  url: string;
  sha256: string;
}

// Sources: the 012 spikes (2026-10-18) and the pins OpsCrew used before 012 (Trivy 2026-10-11,
// cloudflared 2026-10-14, curl 2026-10-15), each read from the registry API. The dates below say when a
// pin was added; the whole file was last refreshed on 2026-12-30 (docs/releasing.md, "Refresh the pins").
export const IMAGES = {
  /** Base of the generated Node Dockerfiles. */
  nodeAlpine: {
    ref: "node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f",
  },
  /**
   * The glibc Node.js whose `node` and npm the PHP runtimes' assets stage copies onto a Debian PHP
   * image (083; read from Docker Hub 2026-12-16, the index lists linux/amd64 and linux/arm64).
   */
  nodeDebian: {
    ref: "node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6",
  },
  /** Base of the generated Python Dockerfiles. */
  python: {
    ref: "python:3.14-slim@sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0",
  },
  caddy: {
    ref: "caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0",
  },
  /** Matching xcaddy builder image for DNS-01 plugins (e.g. AWS ec2-compose behind CloudFront, T3415). */
  caddyBuilder: {
    ref: "caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b",
  },
  // PostgreSQL, MySQL, MariaDB, MongoDB and Valkey are pinned by full version (124), so a pin in a
  // repository can be compared with ours. Before one of them, or another service's image, moves to
  // another digest, the one before it goes on the list in catalog/earlier-pins.ts.
  postgres: {
    ref: "postgres:17.12-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325",
  },
  /** Official pgvector image for PostgreSQL 17 (Debian Trixie, multi-arch amd64 + arm64). */
  pgvector: {
    ref: "pgvector/pgvector:1.0.0-pg17-trixie@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061",
  },
  /** Official PostGIS image for PostgreSQL 17 (Alpine, amd64 only). */
  postgis: {
    ref: "postgis/postgis:17-3.7-alpine@sha256:5e7de529a138ed368638dc22552de7e7de948789dee397ddf54587f64e4dedf0",
  },
  valkey: {
    ref: "valkey/valkey:8.1.13-alpine@sha256:082126f460d612af52b7266ca1b20e870a2f03487c680fabd1d6c053f6d2d6b1",
  },
  /**
   * The switch between app copies on a server (rolling deploys). The generated entrypoint
   * (`kamalProxyBase`) runs `/bin/sh`, `mkfifo`, `stdbuf` and GNU sed from this image and relies
   * on its JSON request log's `query` field staying the last field of each line (it masks from
   * the key to the line's end): when the pin changes, rerun
   * `edge/kamal-proxy-log.docker.test.ts` with `OPSCREW_DOCKER_TESTS=1`.
   */
  kamalProxy: {
    ref: "basecamp/kamal-proxy:v0.10.5@sha256:c148dadc4ff3dd24059421f0daa437c0aa2c963a3c532d205f989714cc4ee881",
  },
  cloudflared: {
    ref: "cloudflare/cloudflared:2026.5.1@sha256:a5b5e6fd9a372f054b9a843c219bfbcdceb54691605312a8b1ee72978bdf1aa1",
  },
  /** The report-only image scan; it runs with the Docker socket. */
  trivy: {
    ref: "aquasec/trivy:0.75.0@sha256:af6acf9a6b85dfe389a1941505c0ce9efef52a4719635e1a962f022a3d855daa",
  },
  /** Builds a release's image on its server, within a memory limit (read from Docker Hub 2027-01-02). */
  buildkit: {
    ref: "moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c",
  },
  curl: {
    ref: "curlimages/curl:8.23.0@sha256:3fb7e13e5d179a845c97d78204f3f1064d1907037f26a3ebf91710571151fd93",
  },
  /** Docker CLI for GitLab CI build and preview jobs (read from Docker Hub 2026-11-27). */
  dockerCli: {
    ref: "docker:28-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d",
  },
  /** Docker-in-Docker service for GitLab CI shared runners (read from Docker Hub 2026-11-27). */
  dockerDind: {
    ref: "docker:28-dind@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac",
  },
  /** Minimal Alpine image for GitLab CI SSH deploy, rollback, and preview cleanup jobs (read from Docker Hub 2026-11-27). */
  alpine: {
    ref: "alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab",
  },
  /**
   * The carrier a move mounts each volume in, to read, empty, write and hash it (read from the
   * registry 2026-11-05).
   */
  busybox: {
    ref: "busybox:1.38.0@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5",
  },
  /** Copies a bucket to another provider's storage during a move (read from the registry 2026-11-05). */
  rclone: {
    ref: "rclone/rclone:1.75.2@sha256:2687085f718d3c628f7fdfb77c52a1d344332aed543110bb88088f2c70d43eb5",
  },
  /**
   * The small Linux (glibc, CA certificates, no shell) that runs the Linux pack and Railpack CLIs
   * on a self-hosted runner that is not Linux, through Docker (read from the registry 2026-10-22).
   */
  linuxTools: {
    ref: "gcr.io/distroless/base-debian13:latest@sha256:923cd61432dc06a56a66d41059814c462411d341c2e5aec92f3f281667a6dd69",
  },
  /**
   * Paketo's Ubuntu 24.04 builder (lifecycle 0.21.30), amd64 and arm64: the newest one with
   * the same major version of every buildpack and the same Java vendor (0.0.248 drops BellSoft
   * Liberica, 0.0.239 moves .NET to a new major).
   */
  paketoBuilder: {
    ref: "paketobuildpacks/ubuntu-noble-builder:0.0.238@sha256:c5da00d7630811108a306c3b9aaf0c56164f4a20968a7874fa698ac4632815a0",
  },
  // Runs as 1002:1001, which BUILDPACKS_RUN_USER in workflow/build.ts repeats: when this pin
  // changes, rerun OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/docker/sqlite-volume.test.ts
  paketoRun: {
    ref: "paketobuildpacks/ubuntu-noble-run:0.0.183@sha256:97929cf1462dc237f9c4da641c4b4b87878263169bd19be45ab765b6c88bc535",
  },
  /** Portainer CE for the Portainer add-on on a server (the LTS release OpsCrew installs). */
  portainer: {
    ref: "portainer/portainer-ce:2.45.6@sha256:5f54937b7cd8db38d917f529153ad77bdd79752fc6beef9b34b45c6ef305ab9f",
  },
  /** Official rootless Gitea image (multi-arch amd64 + arm64, read from Docker Hub 2026-11-28). */
  gitea: {
    ref: "gitea/gitea:28.4.0-rootless@sha256:15ab7fadb44981a2b781f40c712cad07066197f395100ea1c6326e14e5bb073a",
  },
  /** Self-hosted Headscale coordinator (BSD-3-Clause, multi-arch amd64 + arm64, read from GHCR 2026-12-06). */
  headscale: {
    ref: "ghcr.io/juanfont/headscale:v0.29.9@sha256:283bc78297214ae91da36c90ac0ee71c81a98afc2d47e0f4bd1eecde049ae1c8",
  },
  /** The Dockerfile frontend named by the generated Dockerfile's `# syntax=` line. */
  dockerfileSyntax: {
    ref: "docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183",
  },
  /** Railpack's BuildKit frontend, matching the Railpack CLI in {@link TOOLS}. */
  railpackFrontend: {
    ref: "ghcr.io/railwayapp/railpack-frontend:v0.42.0@sha256:a42a12399fa9e83a09e475f69dbf8a45a8a74ea38a4485fcb401356d84317a14",
  },
  // The 013 services (2026-10-19): each image's LTS or stable line, never a rolling tag such as
  // `latest` (research.md R2, R3, R4 and R8).
  /**
   * MySQL 8.4 LTS (Docker's `latest` is an Innovation release). `8.4.13` alone has named two images, so
   * the tag has the fourth number.
   */
  mysql: {
    ref: "mysql:8.4.13.1@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea",
  },
  /** MariaDB's current LTS line, the one its `lts` tag points to. */
  mariadb: {
    ref: "mariadb:12.3.4@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021",
  },
  /**
   * 8.0.40. MongoDB refuses to start on Linux 6.19.0 to 7.0.13 (SERVER-121912). Ubuntu numbers its
   * 7.0 kernels 7.0.0-<build>: up to 8.0.36 MongoDB took each for 7.0.0, from 8.0.37 on it reads the
   * version the kernel comes from. `opscrew provision` checks it on the user's own servers
   * (`requireMongoKernel`).
   */
  mongodb: {
    ref: "mongo:8.0.40@sha256:409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c",
  },
  /** Without the management plugin. */
  rabbitmq: {
    ref: "rabbitmq:4.3@sha256:c753a7f0ff877ef3239894284932331d120dc09845b02c452408dd3ce49c2a17",
  },
  /** The alpine variant has the shell and `wget` a healthcheck needs; the default is scratch. */
  nats: {
    ref: "nats:2.15-alpine@sha256:fa092d225d8f01cf6a2e8dd0cb51f2dc9457a4cabc47996c18eb1c0bd79aa523",
  },
  /** Kafka publishes only version tags and `latest`, so this is an exact release. */
  kafka: {
    ref: "apache/kafka:4.3.2@sha256:852a0d49fc4e656b022e7f23785411802c9a088c78a7c5e39f33969de9c227a7",
  },
  redpanda: {
    ref: "redpandadata/redpanda:v26.2.8@sha256:4c1941bf2ed85373bca4fc1a290b0462738e0ef2369c018ef006e56461f77f5d",
  },
  garage: {
    ref: "dxflrs/garage:v2.4.1@sha256:9c96caa2612d3411acc5b0e6701fb238dbfba33e533a6d7d3d811a4b12d0d020",
  },
  // Next to Valkey (2026-10-20, research.md R9). Redis 8's image loads Search, JSON, Time Series
  // and Bloom (the engines check runs MODULE LIST); Dragonfly's releases are on its own
  // registry only (Docker Hub has no v2 tags).
  redis: {
    ref: "redis:8.10.5-alpine@sha256:2a58d42216369bf49c5054fd0c6dd01586c1805f84af3ec93a3bcb88f8d119cd",
  },
  dragonfly: {
    ref: "docker.dragonflydb.io/dragonflydb/dragonfly:v2.0.9@sha256:199b9b600b51c9956376d7bf3485ddb42da5702f1d9568a1b92c7a25b25a3689",
  },
  // The 013 search and analytics engines (2026-10-19, research.md R5): each one's current
  // release, or its LTS line.
  opensearch: {
    ref: "opensearchproject/opensearch:3.9.0@sha256:3bf4fe26aeb9f7b03c0ebcb1302bb24e855ee6b89fd926d26a71a83ef6f7e076",
  },
  /** Elastic's own image (Elastic License 2.0), as Docker Hub's official copy publishes it. */
  elasticsearch: {
    ref: "elasticsearch:9.5.9@sha256:6b7f2fdc9f50a8278b7ae6967ca404197f8b9fcef3c7b401f1aefc1d154107e2",
  },
  meilisearch: {
    ref: "getmeili/meilisearch:v1.55.1@sha256:88f2a08eb9532cc54a60d8fd014a23bf5cfda33d0c01ecbbaca9b4b463e17466",
  },
  typesense: {
    ref: "typesense/typesense:30.2@sha256:610f2d34b1f93d00762869da2c67736775e5798d19a2c8b91b014b8a0cc1e110",
  },
  /** ClickHouse's LTS line, the one its `lts` tag points to. */
  clickhouse: {
    ref: "clickhouse:26.3@sha256:d27ad63880a9959939df2995f2172bfc7dbdd3ec25a77eef0ca1c88630e1c9a3",
  },
  /** The Community edition, in calendar versions. */
  neo4j: {
    ref: "neo4j:2026.09-community@sha256:d6269a020149934597c8c3df926d080a612796dbbb48861ca9d5b1109cabf0d8",
  },
  /**
   * PgBouncer beside a PostgreSQL with `pooler: pgbouncer` (050): CloudNativePG's build, amd64 and
   * arm64, since the PgBouncer project publishes no image (read from the registry 2026-11-26). It
   * runs as its own user `pgbouncer`, and has `/bin/sh` and bash.
   */
  pgbouncer: {
    ref: "ghcr.io/cloudnative-pg/pgbouncer:1.26.2@sha256:8de393efefa500815547af9008474a8af5ae7b1d50ef2197a027443c345d7b28",
  },
  // The 106 benchmark's tools (2026-12-24, specs/106-benchmarks): each runs in a throwaway container
  // of `opscrew benchmark` only.
  /** NATS's own tools image (Apache-2.0), for `nats bench`; amd64 and arm64. */
  natsBox: {
    ref: "natsio/nats-box:0.20.2@sha256:5162fca0f56ebe6f78e612e1ded143ce978e088393476033020e6251358dba6f",
  },
  /** RabbitMQ's own load tool PerfTest, as its team publishes it; amd64 and arm64. */
  rabbitmqPerfTest: {
    ref: "pivotalrabbitmq/perf-test:2.26.0@sha256:2d371331163b50dbc23372b90c4065a13e0d255d30771b94a2aa5a4efb74c598",
  },
  // The 014 checks and edge (2026-10-21, research.md R1 and R5).
  /** ssh-audit, run on the user's machine against the server's SSH port (`secure --deep`). */
  sshAudit: {
    ref: "positronsecurity/ssh-audit:v3.9.0@sha256:6d5dee75fe91b5f6279f683f0e7d4374d2ba83e2227c8d9a17097aac2775127d",
  },
  /**
   * testssl.sh, run on the user's machine. The project tags its images by release line only, so
   * this is the 3.2 line (3.2.4 and its backported fixes).
   */
  testssl: {
    ref: "ghcr.io/testssl/testssl.sh:3.2@sha256:58f2a1aeca252dbc41b2cac0b04ddda1819ffcadbc60bc873f27b29eb61692dd",
  },
  /** The non-root nginx of the nginx edge (`target.edge: nginx`), the stable 1.30 line. */
  nginx: {
    ref: "nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03",
  },
  /**
   * OpenLiteSpeed for the OpenLiteSpeed edge (`target.edge: openlitespeed`, 027 research R12): the
   * current release, 1.9.6. Every tag carries PHP, which the edge does not use.
   */
  openlitespeed: {
    ref: "litespeedtech/openlitespeed:1.9.6-lsphp84@sha256:ed1f56d316dc77ee6598adbd50cdf6b3c5cccb2cde009591a5a8890e703f1ab7",
  },
  /** Obtains and renews the certificates of the nginx and OpenLiteSpeed edges. */
  certbot: {
    ref: "certbot/certbot:v5.8.0@sha256:f70ad0adbb7e117f0fe42a63c553f28ea451edabc0148757b6efcd9735acaa20",
  },
  /** Let's Encrypt's test ACME server, for OpsCrew's Docker tests only. */
  pebble: {
    ref: "ghcr.io/letsencrypt/pebble:2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef",
  },
  // The 017 add-ons (2026-10-28, research.md R6 and R7). Beszel's tags have no `v`; Alloy's do.
  /** Beszel's hub (dashboard), for the Beszel add-on in hub mode. */
  beszel: {
    ref: "henrygd/beszel:0.21.2@sha256:b0be90bd4aee2993fde763032a5098ce4386fba43cfe5031ec017b8d9e8c97a2",
  },
  /** Beszel's agent, connecting out to the hub over WebSocket. */
  beszelAgent: {
    ref: "henrygd/beszel-agent:0.21.2@sha256:343254226ae57a5cc6f8c23c755b1464730aba2abc7043116a2e222711ec6e1a",
  },
  /** Grafana Alloy, sending logs and server metrics to the user's Grafana Cloud stack. */
  alloy: {
    ref: "grafana/alloy:v1.21.3@sha256:8ab871206bd2d8f89277f53abffee5f452a293980788d52f85fa183a87a505a4",
  },
  // The 020 self-hosted monitoring stack (2026-11-04, research.md R1). Prometheus's tags have a `v`.
  /** Prometheus, keeping the metrics every server's Alloy pushes to the monitoring server. */
  prometheus: {
    ref: "prom/prometheus:v3.15.1@sha256:fa3302279710be2f21a8301ec17a8b4f2301fd829bd113839b3b6b02b6f191a2",
  },
  /** Loki, keeping the logs every server's Alloy pushes to the monitoring server. */
  loki: {
    ref: "grafana/loki:3.7.11@sha256:4c86f2ad5003304c8da84d29da2279b04eb999d716f8089c88e4fa4a44b0781e",
  },
  /** Grafana OSS, showing the monitoring server's metrics and logs. */
  grafana: {
    ref: "grafana/grafana:13.3.4@sha256:c6919b5b2ffb5faddc76c9080460a7048ae24b88978458248756841e510121b5",
  },
  // The 027 hosting build (2026-11-12): Composer runs in the PHP CLI image of the version the
  // hosting account serves the app with, one per version a hosting plan can choose.
  php74Cli: {
    ref: "php:7.4-cli@sha256:620a6b9f4d4feef2210026172570465e9d0c1de79766418d3affd09190a7fda5",
  },
  php80Cli: {
    ref: "php:8.0-cli@sha256:0569e384b9064c04dec55dc6e41be41b494a878dfbb6577a7d76bd50cfd5bc00",
  },
  php81Cli: {
    ref: "php:8.1-cli@sha256:76e563191d1ade120313a8736df24154d21da5155c0756f147c0b01bd19d9087",
  },
  php82Cli: {
    ref: "php:8.2-cli@sha256:c920cf7866c427c21c203fb0e7b1b7996554761bd1c34e5ea646054723df2abb",
  },
  php83Cli: {
    ref: "php:8.3-cli@sha256:19b402dd653a148ab6f93d2d7e001d17dab084563d6236c357539e105947e6be",
  },
  php84Cli: {
    ref: "php:8.4-cli@sha256:d651ca5519da2540f5c7c90488f6e6296a8a768abe6d379a6f53b73d5c413b89",
  },
  php85Cli: {
    ref: "php:8.5-cli@sha256:71fd4f9b2dfdc0d9398a8f5ee2318c71d94cbc5c21c4bb5f74e1d5e38732a807",
  },
  /**
   * Composer's release, whose `/usr/bin/composer` the hosting build runs in the PHP CLI image and
   * the PHP runtimes' build stage copies (083).
   */
  composer: {
    ref: "composer:2.11.4@sha256:e9b7acaf51666397cca0df2e570b7e1bf01a3bb8154737244025b6e215baaa0e",
  },
  // The 083 PHP runtimes (read from Docker Hub 2026-12-16, each index lists linux/amd64 and
  // linux/arm64), by PHP minor in PHP_RUNTIME_IMAGES. FrankenPHP runs on Debian because upstream
  // documents worker-mode problems on musl. Each tag follows a PHP minor line, so update-pins moves
  // it to the newest PHP patch with its digest; FrankenPHP's own release is changed here.
  frankenphp82: {
    ref: "dunglas/frankenphp:1.14.3-php8.2-trixie@sha256:00970b2b0567592cc417ae9118525e58ceacf5548a105dd09da7938263d28346",
  },
  frankenphp83: {
    ref: "dunglas/frankenphp:1.14.3-php8.3-trixie@sha256:2dcf2af5ffa289dd7914f8b2213649aeed4f04d39fa01d177803508a5f413750",
  },
  frankenphp84: {
    ref: "dunglas/frankenphp:1.14.3-php8.4-trixie@sha256:51d70a261599592f30930de11aff2621e81853121349b7a0becea105ed46052f",
  },
  frankenphp85: {
    ref: "dunglas/frankenphp:1.14.3-php8.5-trixie@sha256:844173728f930a0d5ce86a2b75255b32966b57842f2a302c63fa2c13db687ffb",
  },
  php82CliAlpine: {
    ref: "php:8.2-cli-alpine@sha256:f3a0714a115a032a080de9d1d7d09c4d9e414c25a8b9bdb49c6028a8d0474eb5",
  },
  php83CliAlpine: {
    ref: "php:8.3-cli-alpine@sha256:b81219eb5ea552160b50778b391694647dd49b75436365358052e1cbb01359a6",
  },
  php84CliAlpine: {
    ref: "php:8.4-cli-alpine@sha256:c9d55046ede7de592a7af08e95bad3d634c9872042ecc4dfc6c86309dc7a3f0e",
  },
  php85CliAlpine: {
    ref: "php:8.5-cli-alpine@sha256:1b48ad5ea01c402dc18f76243b8ff161212da7f344c4ebedef710a7d07961a13",
  },
  php82CliDebian: {
    ref: "php:8.2-cli-trixie@sha256:c920cf7866c427c21c203fb0e7b1b7996554761bd1c34e5ea646054723df2abb",
  },
  php83CliDebian: {
    ref: "php:8.3-cli-trixie@sha256:19b402dd653a148ab6f93d2d7e001d17dab084563d6236c357539e105947e6be",
  },
  php84CliDebian: {
    ref: "php:8.4-cli-trixie@sha256:d651ca5519da2540f5c7c90488f6e6296a8a768abe6d379a6f53b73d5c413b89",
  },
  php85CliDebian: {
    ref: "php:8.5-cli-trixie@sha256:71fd4f9b2dfdc0d9398a8f5ee2318c71d94cbc5c21c4bb5f74e1d5e38732a807",
  },
  php82FpmAlpine: {
    ref: "php:8.2-fpm-alpine@sha256:f5eed055ea05d8b1d035a8452b2482b1b56421cc10d51bdc00b0d3b40f1ccdcc",
  },
  php83FpmAlpine: {
    ref: "php:8.3-fpm-alpine@sha256:2034c02a428d1d63db405617ee61a5c2d8562fbecd4b05782c6324c87f2d2939",
  },
  php84FpmAlpine: {
    ref: "php:8.4-fpm-alpine@sha256:d17ceb771c11fd5d5afa8c5a520224a0dc21fa9ed86800e5d7d0b5dd53305a8f",
  },
  php85FpmAlpine: {
    ref: "php:8.5-fpm-alpine@sha256:5773ad51c021843cfb14c27c52b65ac090eb246ff49e46431379dee1b4cefe9c",
  },
  /**
   * RoadRunner, whose static `rr` the roadrunner runtime copies onto `PATH` (read from GHCR
   * 2026-12-16). It stays on the v2025 calendar line: Octane before 2.23 refuses any `rr` below
   * 2023.3.0 and offers to download another, and RoadRunner 3.x is below it by number.
   */
  roadrunner: {
    ref: "ghcr.io/roadrunner-server/roadrunner:2025.1.15@sha256:18378c1313a71ce1c3cfc493c99e75c189ef5fb2eaf85290b8a99080fcb0f64f",
  },
  /**
   * `install-php-extensions`, which the PHP runtimes' images copy to build the extensions an app
   * requires: {@link PHP_SOURCE_EXTENSIONS} and {@link PECL_EXTENSIONS} (read from Docker Hub
   * 2026-12-16).
   */
  phpExtensionInstaller: {
    ref: "mlocati/php-extension-installer:2.13.4@sha256:584fcc217b94a10187367552f6571cd8680ee4bf22bd752f1087a7d55e35e7de",
  },
  // The 085 Ruby runtimes' base, by Ruby minor in RUBY_RUNTIME_IMAGES (read from Docker Hub
  // 2026-12-17 with `docker buildx imagetools inspect`; each index lists linux/amd64 and
  // linux/arm64/v8, and held Ruby 3.3.14, 3.4.13 and 4.0.10). Debian trixie, as the Python image
  // is (`python:3.14-slim` is trixie, and `ruby:<minor>-slim` had the same digests as these), named
  // in the tag as 083's Debian images are, so a refresh can't move the Debian release under the
  // packages the image installs (libjemalloc2). Each tag follows a Ruby minor line, so update-pins
  // moves it to the newest Ruby patch with its digest.
  ruby33Slim: {
    ref: "ruby:3.3-slim-trixie@sha256:235852a5d3529a82660db16a96a8fb0360674bda461c2a031ade70a390da2039",
  },
  ruby34Slim: {
    ref: "ruby:3.4-slim-trixie@sha256:99bc83f8c9df265e93b92afda71c3a01af9e826b51208383c48619c1e57ef109",
  },
  ruby40Slim: {
    ref: "ruby:4.0-slim-trixie@sha256:a8dbaa17068941812c9eeee3cfccf8ee4e46ca862eb70edf12659bc261b49f57",
  },
  // The 086 JavaScript runtimes (read from Docker Hub 2026-12-23 with `docker buildx imagetools
  // inspect`; each index lists linux/amd64 and linux/arm64). Both tags name an exact release, so
  // update-pins refreshes only the digest and a move to a newer Bun or Deno is a change someone makes.
  /** Bun on Debian slim, the release {@link PACKAGE_MANAGERS} names too. */
  bunSlim: {
    ref: "oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643",
  },
  /** Only the `/deno` binary, which the image copies onto {@link IMAGES.debianBookwormSlim}. */
  denoBin: {
    ref: "denoland/deno:bin-2.9.10@sha256:dcadea25f8b10026c9242f00d966e51563ef3adaee5d25cc9d2ae416835980c6",
  },
  // The 087 Elixir Mix Release builder and runtime images (read from Docker Hub 2026-12-20; each
  // index lists linux/amd64 and linux/arm64). Builder tags pair every supported ELIXIR_OTP_COMPAT
  // (Elixir minor, Erlang/OTP major) combination on Debian Bookworm slim; Elixir 1.18 + OTP 28
  // requires Elixir 1.18.4+ (1.18.4 is the latest 1.18 patch hexpm/elixir publishes for OTP 28).
  debianBookwormSlim: {
    ref: "debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c",
  },
  elixir117Otp26: {
    ref: "hexpm/elixir:1.17.3-erlang-26.2.5.21-debian-bookworm-20261218-slim@sha256:0a7a5c8e0e43e99ad3e5d4a435db0984985b8d4c442047d542cb61839eb6dd67",
  },
  elixir117Otp27: {
    ref: "hexpm/elixir:1.17.3-erlang-27.3.4.21-debian-bookworm-20261218-slim@sha256:d08d27ec92c70a12a5d425fda31f6a29edfb6d3f2936c3831b871d5b200cff39",
  },
  elixir118Otp26: {
    ref: "hexpm/elixir:1.18.6-erlang-26.2.5.21-debian-bookworm-20261218-slim@sha256:df4143229bfb791a74ae2003afb2ef8b2d522a2c8dcbb087734bbf4ec32e8a02",
  },
  elixir118Otp27: {
    ref: "hexpm/elixir:1.18.6-erlang-27.3.4.21-debian-bookworm-20261218-slim@sha256:548099a1021005f745591cefc40b59c0204c976f53ced1fca397642389dbdef6",
  },
  /** Latest upstream hexpm/elixir tag published for Elixir 1.18 + OTP 28 (1.18.4, bookworm 20260610). */
  elixir118Otp28: {
    ref: "hexpm/elixir:1.18.4-erlang-28.5.0.2-debian-bookworm-20260610-slim@sha256:00f337791840142d1fdfee29204848c6fc558982145524a3426803ee81763ee9",
  },
  elixir119Otp26: {
    ref: "hexpm/elixir:1.19.7-erlang-26.2.5.21-debian-bookworm-20261218-slim@sha256:20700e5e2f0ad34a02000daa86bcaae9e3640340612b4e43a0ca86056c4df59a",
  },
  elixir119Otp27: {
    ref: "hexpm/elixir:1.19.7-erlang-27.3.4.21-debian-bookworm-20261218-slim@sha256:8b360de21362546c6a949fcafb96f2fc7e24f37c9c7b8b04d7ba5165dbfe1266",
  },
  elixir119Otp28: {
    ref: "hexpm/elixir:1.19.7-erlang-28.5.0.11-debian-bookworm-20261218-slim@sha256:6e655a0579e5dc3ab01473146c24c1399db79730d5f70f29bacfba8721b9404d",
  },
  // Feature 088 compiled & JVM/CLR runtimes (read from registries 2026-12-20; every index lists
  // linux/amd64 and linux/arm64). Distroless and .NET chiseled runtime images have no shell, no
  // package manager and no compiler, and run as non-root (uid 65532 for distroless, uid 1654 for
  // .NET chiseled).
  /** Zero-shell distroless JRE 17 (Debian 12, nonroot uid 65532). */
  distrolessJava17: {
    ref: "gcr.io/distroless/java17-debian12:nonroot@sha256:06484c2a9dcc9070aeafbc0fe752cb9f73bc0cea5c311f6a516e9010061998ad",
  },
  /** Zero-shell distroless JRE 21 (Debian 12, nonroot uid 65532). */
  distrolessJava21: {
    ref: "gcr.io/distroless/java21-debian12:nonroot@sha256:7e37784d94dccbf5ccb195c73b295f5ad00cd266512dfbac12eb9c3c28f8077d",
  },
  /** Zero-shell distroless JRE 25 (Debian 13, nonroot uid 65532). */
  distrolessJava25: {
    ref: "gcr.io/distroless/java25-debian13:nonroot@sha256:1824306a43ade0e23658a606e8b6bd4422778a5e5d437cfc7c4035dce32396ca",
  },
  /** Zero-shell distroless glibc base (Debian 12, nonroot uid 65532): Go CGO & GraalVM Native Image. */
  distrolessBase: {
    ref: "gcr.io/distroless/base-debian12:nonroot@sha256:7f0c72cd138b442ae0deeb69c08b1acf5525439ba251a49ad93c320a061567e5",
  },
  /** Zero-shell distroless static image (Debian 12, nonroot uid 65532): Go static (`CGO_ENABLED=0`). */
  distrolessStatic: {
    ref: "gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab",
  },
  /** Zero-shell distroless libgcc/glibc runtime (Debian 12, nonroot uid 65532): Rust binaries. */
  distrolessCc: {
    ref: "gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f",
  },
  temurin17Jdk: {
    ref: "eclipse-temurin:17-jdk-noble@sha256:e1023fefc4dc08fe5d48911edd23a43534c131cd06565857761a6485c59066c4",
  },
  temurin21Jdk: {
    ref: "eclipse-temurin:21-jdk-noble@sha256:94b1944cddd1829ecf6adec6f7b0dd9eb8727320d91309cf053ee9429baf5630",
  },
  temurin25Jdk: {
    ref: "eclipse-temurin:25-jdk-noble@sha256:4b8048a40721206a8880e8cd3a6a699fb3d94be4afb5c8ff587bbd8b303149a1",
  },
  maven17: {
    ref: "maven:3.9-eclipse-temurin-17@sha256:1a352420f7aba21f5ad08df31bab55f74c013fb491f1ae8ab1dd7ff9ed698584",
  },
  maven21: {
    ref: "maven:3.9-eclipse-temurin-21@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320",
  },
  maven25: {
    ref: "maven:3.9-eclipse-temurin-25@sha256:93b8a14ea2f412782e4e842651273b4d903e35cc496284f178fbbe2d67d00976",
  },
  gradle17: {
    ref: "gradle:8-jdk17@sha256:0da1c6e88b4ecd8bb23aeb8969dff86067e20370e7a8c6cf8dcd1d005d077401",
  },
  gradle21: {
    ref: "gradle:8-jdk21@sha256:443da3d1fae2b4da2f4ca1e2de1d232bed1efa8180a4d6788a32ce966d38f4b9",
  },
  gradle25: {
    ref: "gradle:9-jdk25@sha256:252142bf1c383d09281569bafad41e4cd4e5bb1e08f275fe3e735adb761e20e4",
  },
  graalvm21: {
    ref: "ghcr.io/graalvm/native-image-community:21@sha256:faed0fd6809b138254bdd6c7046e56894f4d9566ecbc7b0952aab43e65e16e0e",
  },
  graalvm25: {
    ref: "ghcr.io/graalvm/native-image-community:25@sha256:0d936f32bb8acb5bc60c41b33e05f064d7a6aaf36b726538296c54949bd4a3c0",
  },
  /** Go static builder (`CGO_ENABLED=0`), matching `RUNTIME_DEFAULTS.go`. */
  golangAlpine: {
    ref: "golang:1.26-alpine@sha256:4d2cf55d41880773be5cf6ad35fbdd53d3555d44e476a7892594482eac973bbe",
  },
  /** Go glibc builder (`CGO_ENABLED=1`), Debian 12 bookworm matching `distrolessBase`. */
  golangDebian: {
    ref: "golang:1.26-bookworm@sha256:d82c8c8dab5c865232fec0667bc1d1e7796800739ec1cac0c9ba88dd744adeb0",
  },
  /** Rust dependency-caching builder (`cargo-chef`, Debian 12 bookworm matching `distrolessCc`). */
  cargoChef: {
    ref: "lukemathwalker/cargo-chef:0.1.78-rust-1.98-slim-bookworm@sha256:9a2089c084b6f8b85b7cbc6dac81f38afcdcd87708fe5a5a1697da254d21c147",
  },
  dotnet8Sdk: {
    ref: "mcr.microsoft.com/dotnet/sdk:8.0-noble@sha256:3d5cad4bb76fd0130aefd6c629f7267c4aad40cccc86f7fbd1c81e277b58493b",
  },
  dotnet9Sdk: {
    ref: "mcr.microsoft.com/dotnet/sdk:9.0-noble@sha256:eeaa543fc683baaae7389e83786f749add545f68cd2fecff19212f23a3bec58f",
  },
  dotnet10Sdk: {
    ref: "mcr.microsoft.com/dotnet/sdk:10.0-noble@sha256:20ea3ff66cb468380b277c332b64cf816a385e44179a11f43fbd9385de4b0f60",
  },
  /** .NET 10 SDK with Native AOT toolchain (`clang`, `zlib1g-dev`) preinstalled. */
  dotnet10SdkAot: {
    ref: "mcr.microsoft.com/dotnet/sdk:10.0-noble-aot@sha256:216d5992f86bf6adbe3c635ccce4532d4adba091d138d318abc90ee2ad36950c",
  },
  dotnet8Aspnet: {
    ref: "mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled@sha256:d71357e76fc64ab5bd62a9d98ba335f746402e08004acad6561fd337ff83c0a4",
  },
  dotnet9Aspnet: {
    ref: "mcr.microsoft.com/dotnet/aspnet:9.0-noble-chiseled@sha256:06caf0e18ebd929e8fb7013b5514e097b62958335dd421b54ecf957dffa48758",
  },
  dotnet10Aspnet: {
    ref: "mcr.microsoft.com/dotnet/aspnet:10.0-noble-chiseled@sha256:b0d2fb5222beaf8dd6501192a8cafbef42a04fcfcc72602ecd4c4e756aacc2fb",
  },
  dotnet8RuntimeDeps: {
    ref: "mcr.microsoft.com/dotnet/runtime-deps:8.0-noble-chiseled@sha256:f5647b6da1c1c4b49e2867121bacb3a366e092c15afea801ba575446a48968df",
  },
  dotnet9RuntimeDeps: {
    ref: "mcr.microsoft.com/dotnet/runtime-deps:9.0-noble-chiseled@sha256:36512cc056b2493de5e5a234cd76f809782920a18be49d58610e340ac2d442b3",
  },
  dotnet10RuntimeDeps: {
    ref: "mcr.microsoft.com/dotnet/runtime-deps:10.0-noble-chiseled@sha256:60f122b04983d628ade272415da828786a987d929162c9e73c7e7baf6a8c2871",
  },
} as const satisfies Record<string, ImagePin>;

/** A PHP minor OpsCrew builds images with (`app.build.phpVersion`). */
export type PhpMinor = NonNullable<AppBuild["phpVersion"]>;

/** The base images of the 083 PHP runtimes for one PHP minor, each an {@link IMAGES} entry. */
export interface PhpRuntimeImages {
  /** FrankenPHP on Debian (`frankenphp-octane`). */
  frankenphp: ImagePin;
  cliAlpine: ImagePin;
  cliDebian: ImagePin;
  /** PHP-FPM on Alpine (`php-fpm`). */
  fpmAlpine: ImagePin;
}

/** The base images of the PHP runtimes, for every PHP minor a plan takes. */
export const PHP_RUNTIME_IMAGES: Readonly<Record<PhpMinor, PhpRuntimeImages>> = {
  "8.2": {
    frankenphp: IMAGES.frankenphp82,
    cliAlpine: IMAGES.php82CliAlpine,
    cliDebian: IMAGES.php82CliDebian,
    fpmAlpine: IMAGES.php82FpmAlpine,
  },
  "8.3": {
    frankenphp: IMAGES.frankenphp83,
    cliAlpine: IMAGES.php83CliAlpine,
    cliDebian: IMAGES.php83CliDebian,
    fpmAlpine: IMAGES.php83FpmAlpine,
  },
  "8.4": {
    frankenphp: IMAGES.frankenphp84,
    cliAlpine: IMAGES.php84CliAlpine,
    cliDebian: IMAGES.php84CliDebian,
    fpmAlpine: IMAGES.php84FpmAlpine,
  },
  "8.5": {
    frankenphp: IMAGES.frankenphp85,
    cliAlpine: IMAGES.php85CliAlpine,
    cliDebian: IMAGES.php85CliDebian,
    fpmAlpine: IMAGES.php85FpmAlpine,
  },
};

/** A Ruby minor OpsCrew builds images with (`app.build.rubyVersion`). */
export type RubyMinor = NonNullable<AppBuild["rubyVersion"]>;

/**
 * The base image of the 085 Ruby runtimes (`ruby:<minor>-slim-trixie`, an {@link IMAGES} entry),
 * for every Ruby minor a plan takes.
 */
export const RUBY_RUNTIME_IMAGES: Readonly<Record<RubyMinor, ImagePin>> = {
  "3.3": IMAGES.ruby33Slim,
  "3.4": IMAGES.ruby34Slim,
  "4.0": IMAGES.ruby40Slim,
};

/** An Elixir minor OpsCrew builds Mix Release images with (`app.build.elixirVersion`). */
export type ElixirMinor = NonNullable<AppBuild["elixirVersion"]>;

/** An Erlang/OTP major OpsCrew builds Mix Release images with (`app.build.otpVersion`). */
export type OtpMajor = NonNullable<AppBuild["otpVersion"]>;

/** Default Erlang/OTP major for each supported Elixir minor when `app.build.otpVersion` is omitted. */
export const ELIXIR_DEFAULT_OTP: Readonly<Record<ElixirMinor, OtpMajor>> = {
  "1.17": "27",
  "1.18": "27",
  "1.19": "28",
};

/**
 * The pinned `hexpm/elixir` Debian Bookworm slim builder images for every supported
 * `(elixirVersion, otpVersion)` pair in `ELIXIR_OTP_COMPAT` (feature 087).
 */
export const ELIXIR_RUNTIME_IMAGES: Readonly<
  Record<ElixirMinor, Readonly<Partial<Record<OtpMajor, ImagePin>>>>
> = {
  "1.17": {
    "26": IMAGES.elixir117Otp26,
    "27": IMAGES.elixir117Otp27,
  },
  "1.18": {
    "26": IMAGES.elixir118Otp26,
    "27": IMAGES.elixir118Otp27,
    "28": IMAGES.elixir118Otp28,
  },
  "1.19": {
    "26": IMAGES.elixir119Otp26,
    "27": IMAGES.elixir119Otp27,
    "28": IMAGES.elixir119Otp28,
  },
};

/** The slim Debian Bookworm runtime base image for compiled Elixir Mix Releases (feature 087). */
export const ELIXIR_RUNTIME_BASE: ImagePin = IMAGES.debianBookwormSlim;

/** Looks up the pinned `hexpm/elixir` builder image for `(elixir, otp)`, or undefined if unsupported. */
export function elixirBuilderImage(elixir: ElixirMinor, otp: OtpMajor): ImagePin | undefined {
  return ELIXIR_RUNTIME_IMAGES[elixir]?.[otp];
}

/** Java LTS majors OpsCrew pins hardened builder and distroless runtime images for (feature 088). */
export type JavaMajor = "17" | "21" | "25";

/** Builder and distroless runtime images for one Java LTS major, each an {@link IMAGES} entry. */
export interface JavaRuntimeImages {
  jdk: ImagePin;
  maven: ImagePin;
  gradle: ImagePin;
  runtime: ImagePin;
  graalvm?: ImagePin;
}

/** Pinned Java/Kotlin builder and distroless JRE images by LTS major. */
export const JAVA_RUNTIME_IMAGES: Readonly<Record<JavaMajor, JavaRuntimeImages>> = {
  "17": {
    jdk: IMAGES.temurin17Jdk,
    maven: IMAGES.maven17,
    gradle: IMAGES.gradle17,
    runtime: IMAGES.distrolessJava17,
  },
  "21": {
    jdk: IMAGES.temurin21Jdk,
    maven: IMAGES.maven21,
    gradle: IMAGES.gradle21,
    runtime: IMAGES.distrolessJava21,
    graalvm: IMAGES.graalvm21,
  },
  "25": {
    jdk: IMAGES.temurin25Jdk,
    maven: IMAGES.maven25,
    gradle: IMAGES.gradle25,
    runtime: IMAGES.distrolessJava25,
    graalvm: IMAGES.graalvm25,
  },
};

/** .NET versions OpsCrew pins hardened SDK and chiseled runtime images for (feature 088). */
export type DotnetVersion = "8.0" | "9.0" | "10.0";

/** SDK and chiseled runtime images for one .NET release, each an {@link IMAGES} entry. */
export interface DotnetRuntimeImages {
  sdk: ImagePin;
  sdkAot?: ImagePin;
  aspnet: ImagePin;
  runtimeDeps: ImagePin;
}

/** Pinned .NET SDK and non-root chiseled runtime images by .NET version. */
export const DOTNET_RUNTIME_IMAGES: Readonly<Record<DotnetVersion, DotnetRuntimeImages>> = {
  "8.0": {
    sdk: IMAGES.dotnet8Sdk,
    aspnet: IMAGES.dotnet8Aspnet,
    runtimeDeps: IMAGES.dotnet8RuntimeDeps,
  },
  "9.0": {
    sdk: IMAGES.dotnet9Sdk,
    aspnet: IMAGES.dotnet9Aspnet,
    runtimeDeps: IMAGES.dotnet9RuntimeDeps,
  },
  "10.0": {
    sdk: IMAGES.dotnet10Sdk,
    sdkAot: IMAGES.dotnet10SdkAot,
    aspnet: IMAGES.dotnet10Aspnet,
    runtimeDeps: IMAGES.dotnet10RuntimeDeps,
  },
};

/** The modules every pinned official PHP image loads, by their `php -m` names in lower case. */
const PHP_IMAGE_MODULES = [
  "core",
  "ctype",
  "curl",
  "date",
  "dom",
  "fileinfo",
  "filter",
  "hash",
  "iconv",
  "json",
  "libxml",
  "mbstring",
  "mysqlnd",
  "opcache",
  "openssl",
  "pcre",
  "pdo",
  "pdo_sqlite",
  "phar",
  "posix",
  "random",
  "readline",
  "reflection",
  "session",
  "simplexml",
  "sodium",
  "spl",
  "sqlite3",
  "standard",
  "tokenizer",
  "xml",
  "xmlreader",
  "xmlwriter",
  "zlib",
];

/**
 * The modules the pinned PHP images of each PHP minor already load: on Alpine both
 * `php:<minor>-fpm-alpine` (`PHP_RUNTIME_IMAGES[minor].fpmAlpine`, the php-fpm runtime's) and
 * `php:<minor>-cli-alpine` (`.cliAlpine`, the swoole runtime's), and on Debian FrankenPHP's
 * (`.frankenphp`, the frankenphp-octane runtime's), as `php -m` lists them in lower case
 * (`Zend OPcache` as `opcache`), read from each pinned digest on 2026-12-16. The php-fpm, swoole
 * and frankenphp-octane smoke tests check each list against their pinned images, so a pin that
 * drops a module fails them.
 */
export const PHP_IMAGE_EXTENSIONS: Readonly<Record<PhpMinor, ReadonlySet<string>>> = {
  "8.2": new Set(PHP_IMAGE_MODULES),
  "8.3": new Set(PHP_IMAGE_MODULES),
  "8.4": new Set(PHP_IMAGE_MODULES),
  "8.5": new Set([...PHP_IMAGE_MODULES, "lexbor", "uri"]),
};

/**
 * The extensions `install-php-extensions` builds from the PHP source of the pinned image: their
 * version is that image's PHP release, so they carry none of their own.
 */
export const PHP_SOURCE_EXTENSIONS = [
  "bcmath",
  "bz2",
  "calendar",
  "exif",
  "ffi",
  "gd",
  "gettext",
  "gmp",
  "intl",
  "ldap",
  "mysqli",
  "opcache",
  "pcntl",
  "pdo_mysql",
  "pdo_pgsql",
  "pgsql",
  "shmop",
  "soap",
  "sockets",
  "sysvmsg",
  "sysvsem",
  "sysvshm",
  "tidy",
  "xsl",
  "zip",
] as const;

/**
 * A PECL extension the PHP runtimes compile: its release, the SHA-256 of its tarball
 * ({@link peclTarballUrl}), the PHP minors it builds on, and the `configure` flags it is built
 * with. A PHP minor it leaves out is refused for it.
 */
export interface PeclExtensionPin {
  version: string;
  sha256: string;
  php: readonly PhpMinor[];
  configure?: readonly string[];
}

// The PECL extensions (2026-12-16): each one's newest release on pecl.php.net (igbinary's
// 3.2.17RC1, which PECL marks stable, is its first with PHP 8.5). PECL publishes no checksum, so
// each SHA-256 is of the tarball downloaded from pecl.php.net that day. update-pins hashes it
// again and refuses a tarball that no longer matches; to change a version, set its sha256 to ""
// and update-pins fills it. The PHP minors are those both the release's package.xml and the pinned installer's
// `data/supported-extensions` allow: OpenSwoole 26 requires PHP 8.3 or later.
export const PECL_EXTENSIONS = {
  amqp: {
    version: "2.3.0",
    sha256: "05120c822763743d5f2d527d9a57e6d570f00004f21872afc052d098ed0b621a",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  apcu: {
    version: "5.1.28",
    sha256: "ca9c1820810a168786f8048a4c3f8c9e3fd941407ad1553259fb2e30b5f057bf",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  igbinary: {
    version: "3.2.17RC1",
    sha256: "91da821443db125282a6aea039f24588dd28ff5d71e8187f6ecc41165bceafbc",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  imagick: {
    version: "3.8.1",
    sha256: "3a3587c0a524c17d0dad9673a160b90cd776e836838474e173b549ed864352ee",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  memcached: {
    version: "3.4.0",
    sha256: "c163434eb0da97c8f45c7ad41d979d381f8b81c49402b1b90b063987fb37972e",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  mongodb: {
    version: "2.5.11",
    sha256: "0c68e831b0a881c9030b606c794ddd89ed1eade5893e8e5822959fbbf89c8d7e",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  msgpack: {
    version: "3.0.2",
    sha256: "ed1493e7148da6397c36c4f93df1c34073ff9ab43c9e156ccbdcb3d906d05d1e",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  /**
   * Built with its native curl hook, so curl calls yield to other coroutines, and with OpenSSL,
   * without which its TLS streams fail under the coroutine hooks.
   */
  openswoole: {
    version: "26.11.1",
    sha256: "0b3b05abfa1b57cc45fc303ec88c9eb33f5a4a90a7f7f125f960e009880d5f60",
    php: ["8.3", "8.4", "8.5"],
    configure: ["--enable-hook-curl", "--enable-openssl"],
  },
  redis: {
    version: "6.3.0",
    sha256: "0d5141f634bd1db6c1ddcda053d25ecf2c4fc1c395430d534fd3f8d51dd7f0b5",
    php: ["8.2", "8.3", "8.4", "8.5"],
  },
  /** Built with its native curl hook, so curl calls yield to other coroutines. */
  swoole: {
    version: "6.3.3",
    sha256: "2d3b3d021dc241e59f3c81d1d02f530fa50fc5e2666a32a6eb3b42dade0b114e",
    php: ["8.2", "8.3", "8.4", "8.5"],
    configure: ["--enable-swoole-curl"],
  },
} as const satisfies Record<string, PeclExtensionPin>;

/** The pecl.php.net tarball of a PECL extension's release. */
export function peclTarballUrl(name: string, version: string): string {
  return `https://pecl.php.net/get/${name}-${version}.tgz`;
}

/** A platform the GitHub Actions runner is released for, as its release assets name it. */
export type RunnerPlatform = "linux-x64" | "linux-arm64" | "win-x64" | "osx-x64" | "osx-arm64";

/** The GitHub Actions runner: its version, and per platform the release archive and its SHA-256. */
export interface RunnerPin {
  version: string;
  assets: Record<RunnerPlatform, { url: string; sha256: string }>;
}

/**
 * Where the GitHub Actions runner releases: a `.zip` on Windows, a tarball elsewhere. The release
 * body gives each archive's SHA-256 between `<!-- BEGIN SHA <platform> -->` and
 * `<!-- END SHA <platform> -->`, which the pin script reads.
 */
export const GITHUB_RUNNER_RELEASE = {
  repo: "actions/runner",
  tag: (v: string) => `v${v}`,
  asset: (platform: RunnerPlatform, v: string) =>
    `actions-runner-${platform}-${v}.${platform === "win-x64" ? "zip" : "tar.gz"}`,
};

const GITHUB_RUNNER_VERSION = "2.338.2";

/** The pinned runner release archive for `platform`, with its SHA-256. */
function runnerAsset(platform: RunnerPlatform, sha256: string): { url: string; sha256: string } {
  const { repo, tag, asset } = GITHUB_RUNNER_RELEASE;
  return {
    url: `https://github.com/${repo}/releases/download/${tag(GITHUB_RUNNER_VERSION)}/${asset(platform, GITHUB_RUNNER_VERSION)}`,
    sha256,
  };
}

/**
 * Where Hugo releases: the extended Linux amd64 tarball, and the checksums file the pin script
 * checks GitHub's SHA-256 of it against.
 */
export const HUGO_RELEASE = {
  repo: "gohugoio/hugo",
  tag: (v: string) => `v${v}`,
  asset: (v: string) => `hugo_extended_${v}_linux-amd64.tar.gz`,
  checksums: (v: string) => `hugo_${v}_checksums.txt`,
};

const HUGO_VERSION = "0.168.0";

/** The download URL of the Hugo release tarball at `version`. */
function hugoUrl(version: string): string {
  const { repo, tag, asset } = HUGO_RELEASE;
  return `https://github.com/${repo}/releases/download/${tag(version)}/${asset(version)}`;
}

export const TOOLS = {
  /** The Cloud Native Buildpacks CLI. */
  pack: {
    version: "0.40.11",
    sha256: {
      amd64: "280a53ff6526f1aa26cc903b5c5aab515afef25e3d7abac977fe193331d3b301",
      arm64: "3f8ccaacd512a203849944b3591f19f3ec5994188203386cb0f7abfb5fa93c56",
    },
  },
  /** The Railpack CLI (musl build), which writes the build plan the frontend runs. */
  railpack: {
    version: "0.42.0",
    sha256: {
      amd64: "81bca91d0577c7650378762609116d12d8630e2cfc1779e41d3ac3964fc7194b",
      arm64: "63c0417d6c0a437162fa2c688ddf58aabf9e4433eeffb69d8c3fb498603e2c3b",
    },
  },
  /**
   * The cloudflared Linux binary the deploy workflow installs in tunnel mode (the release assets
   * `cloudflared-linux-amd64` and `cloudflared-linux-arm64`). 2026.6.0 ignores service tokens for
   * `access ssh` and falls back to a browser login (cloudflare/cloudflared#1673), so CI would hang;
   * change the version only after a smoke test proves service tokens work.
   */
  cloudflared: {
    version: "2026.5.1",
    sha256: {
      amd64: "3c6a5ba995a258dbe90f98e5fdb2c2620b7be72c3ca761614f6eb52aee252cea",
      arm64: "7b7a8b9a2764acab0fecda633cb54a6c0df42d7f8ca1ec45c78333c2227d8d91",
    },
  },
  /**
   * The cron runner built into app images that have cron jobs (the release assets
   * `supercronic-linux-amd64` and `supercronic-linux-arm64`). Upstream publishes only SHA-1s, so
   * the pin script checks those and records the SHA-256 of the downloaded binary.
   */
  supercronic: {
    version: "0.2.52",
    sha256: {
      amd64: "e618162b8c48b42027460defcfebf68349011c99c65e263a9965623a035be48f",
      arm64: "24b5a952bd025cb4d49f900b9c68e3d7c525e155296b08457cb9bc6514be2a1d",
    },
  },
  /**
   * age, which encrypts each snapshot before it leaves the server (the release tarballs
   * `age-v<version>-linux-amd64.tar.gz` and `-arm64`, which the server checks before each use).
   */
  age: {
    version: "1.3.2",
    sha256: {
      amd64: "cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10",
      arm64: "6b8dc4333c53a5a57c9e5834e3a48f92605d7154014cd07269ff3327db5d37f4",
    },
  },
  /**
   * tini, PID 1 of the PHP and Python runtimes' containers (the static release assets
   * `tini-static-amd64` and `tini-static-arm64`). Each has a `.sha256sum` file beside it, which
   * the pin script checks the download against.
   */
  tini: {
    version: "0.19.0",
    sha256: {
      amd64: "c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee",
      arm64: "eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9",
    },
  },
  /**
   * oha (MIT), the HTTP load tool of `opscrew benchmark` (feature 106): it can keep a fixed rate and
   * count an answer's delay from when its request was due (the release assets `oha-linux-<arch>`).
   */
  oha: {
    version: "1.17.0",
    sha256: {
      amd64: "85c6eb98066b8c8bd513b2dd96fafd8f9863249ea653606bae1ca2e3a75c43d2",
      arm64: "0b360c858f6277a5fca691d38adbd2dbc8c344d049ddf1a12fee8a762351ea24",
    },
  },
  /**
   * M-Lab's own JavaScript client of its NDT 7 speed test (Apache-2.0, no dependencies), for
   * `opscrew benchmark --internet` (feature 106). Its Go client is published as source only. When
   * the version changes, change the URL and the SHA-256 of the npm tarball with it.
   */
  mlabNdt7: {
    version: "0.1.5",
    url: "https://registry.npmjs.org/@m-lab/ndt7/-/ndt7-0.1.5.tgz",
    sha256: "fec1c72e4d5b45636d867faf6cccc60605f8837049c0a2df0c5e961bdb7bbfdf",
  },
  /** The cosign release `sigstore/cosign-installer` installs; the installer verifies it. */
  cosign: {
    version: "v3.1.7",
  },
  /**
   * Lynis, streamed to the server for `secure --deep`. CISOfy publishes the tarball's SHA-256 on
   * its downloads page ({@link LYNIS_DOWNLOADS_PAGE}), which the pin script checks the download
   * against; change `url` with `version`.
   */
  lynis: {
    version: "3.1.7",
    url: "https://downloads.cisofy.com/lynis/lynis-3.1.7.tar.gz",
    sha256: "b5314a07fd85fa3ffc7da57b508f0108ec3280d84e4af823f805d95cbbc2428c",
  },
  /**
   * The Wrangler release on npm that `cloudflare/wrangler-action` installs (its `wranglerVersion`
   * input); the pin script moves it to npm's latest.
   */
  wrangler: {
    version: "4.152.0",
  },
  /**
   * Hugo extended for Linux amd64, which the server-less build job installs for a Hugo site
   * ({@link HUGO_RELEASE}); change the version in `HUGO_VERSION`.
   */
  hugo: {
    version: HUGO_VERSION,
    url: hugoUrl(HUGO_VERSION),
    sha256: "787f100057328824f38c6ad7c87ff10d6451ae0a7bc39cedaad0dd2bcde17e53",
  },
  /**
   * LinuxGSM bootstrap script (`linuxgsm.sh`) pinned by release tag, commit SHA, and SHA-256
   * (ADR 0043 bare-metal LinuxGSM amendment, feature 082).
   */
  linuxgsm: {
    version: "v26.6.0",
    url: "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
    sha256: "f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e",
  },
  /**
   * The GitHub Actions runner for self-hosted runners, on the server and on the user's machine
   * ({@link GITHUB_RUNNER_RELEASE}); change the version in `GITHUB_RUNNER_VERSION`.
   */
  githubRunner: {
    version: GITHUB_RUNNER_VERSION,
    assets: {
      "linux-x64": runnerAsset(
        "linux-x64",
        "baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40",
      ),
      "linux-arm64": runnerAsset(
        "linux-arm64",
        "670adb2f268fe21dcbb58b3db0e0aa9d5b3bddfe2c651481336e561ff86de945",
      ),
      "win-x64": runnerAsset(
        "win-x64",
        "a1f17aa987fc8158bc7521d284912267a0d01b7c2c4684b33c86783b5e8221cc",
      ),
      "osx-x64": runnerAsset(
        "osx-x64",
        "109fff505a34014a7e8d1acb850c33d404811102f572b8fb9788e2fff013cc49",
      ),
      "osx-arm64": runnerAsset(
        "osx-arm64",
        "25a065af409ffa317ab4d5a3b614dd15fc9c40f2172bc1b35a1b1258e919a388",
      ),
    },
  },
} as const satisfies Record<string, ToolPin | ArchiveToolPin | RunnerPin>;
export type ToolKey = keyof typeof TOOLS;

/** The page where CISOfy publishes the current Lynis release and its SHA-256. */
export const LYNIS_DOWNLOADS_PAGE = "https://cisofy.com/downloads/lynis/";

/**
 * The upstream GitHub repository and commit SHA pinned for {@link TOOLS.linuxgsm}.
 *
 * When bumping this pin to a newer LinuxGSM release:
 * 1. Diff the new release's `lgsm/data/ubuntu-24.04.csv` against `ALLOWED_LINUXGSM_APT_PACKAGES`
 *    (`packages/plan-schema/src/game-server.ts`) and `LINUXGSM_BASE_APT_PACKAGES`
 *    (`packages/connectors/ssh-host/src/linuxgsm.ts`).
 * 2. Review and add any new legitimate Ubuntu runtime packages to `ALLOWED_LINUXGSM_APT_PACKAGES`
 *    (never auto-accept arbitrary package names or apt flags).
 * 3. Run `pnpm --filter @opscrew/plan-schema gen:schemas` to update `declared.schema.json` and
 *    `plan.schema.json`, then sync Control Plane / `templates` / `gamesrv` after releasing Core.
 */
export const LINUXGSM_RELEASE = {
  repo: "GameServerManagers/LinuxGSM",
  commit: "9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f",
} as const;

/**
 * mailcow's release (feature 103, D3): the tag and the commit it must name. mailcow has no release
 * archive: its installer runs from a clone, which the `mailcow-install` host step checks against
 * the commit before anything in it runs.
 *
 * When bumping it, read what the host steps rely on in the new release again
 * (`packages/connectors/ssh-host/src/mailcow.ts`): `generate_config.sh`'s questions and settings,
 * `docker-compose.yml`'s published ports, `data/web/json_api.php`'s `edit/admin`, `add/domain` and
 * `get/dkim`, and the answers of `data/web/inc/triggers.admin.inc.php` to a login.
 */
export const MAILCOW = {
  url: "https://github.com/mailcow/mailcow-dockerized",
  tag: "2026-12c",
  commit: "0219af297fcdc09f691b25137fda90aa7f881285",
} as const;

/** One file a platform's runner install downloads, checked against its SHA-256 before it is used. */
export interface PlatformRunnerAsset {
  url: string;
  sha256: string;
}

/** The pinned runner of a Git platform other than GitHub (feature 102). */
export interface PlatformRunnerPin {
  version: string;
  assets: Record<"linux-x64" | "linux-arm64", PlatformRunnerAsset>;
  /** The oldest version of the platform's host this runner works with; absent: any supported one. */
  minimumHost?: string;
  /** The Node.js its jobs' JavaScript actions need, where the runner brings none (Forgejo). */
  node?: { version: string; assets: Record<"linux-x64" | "linux-arm64", PlatformRunnerAsset> };
}

/**
 * Each Git platform's official runner for `runner: server` and `runner: host`, by platform id, from
 * the project's own releases (checksums from the files published beside them; specs/102
 * research.md, section 3). A platform absent here has no runner OpsCrew installs.
 */
export const PLATFORM_RUNNERS: Readonly<Partial<Record<string, PlatformRunnerPin>>> = {
  gitlab: {
    version: "19.7.0",
    assets: {
      "linux-x64": {
        url: "https://gitlab-runner-downloads.s3.amazonaws.com/v19.7.0/binaries/gitlab-runner-linux-amd64",
        sha256: "b6136a264e6576c6ac9df727d1922d39988e85e6163f39009d8bc529d64e8aa1",
      },
      "linux-arm64": {
        url: "https://gitlab-runner-downloads.s3.amazonaws.com/v19.7.0/binaries/gitlab-runner-linux-arm64",
        sha256: "496934e52fe0e86cd8b53e4bbcf69635f711f7a9f7f4e55b4257e5612ff13153",
      },
    },
  },
  forgejo: {
    version: "13.3.0",
    minimumHost: "15.0.0",
    assets: {
      "linux-x64": {
        url: "https://code.forgejo.org/forgejo/runner/releases/download/v13.3.0/forgejo-runner-13.3.0-linux-amd64",
        sha256: "29c95bf65db9444abdd08851c46c26fd81fc6849033d2b055cadcedb1014c5de",
      },
      "linux-arm64": {
        url: "https://code.forgejo.org/forgejo/runner/releases/download/v13.3.0/forgejo-runner-13.3.0-linux-arm64",
        sha256: "ab81eb1bf3e473b7c18be44810e1ff4d73467f93d181754dcab20bd495152a6d",
      },
    },
    node: {
      version: "24.24.0",
      assets: {
        "linux-x64": {
          url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz",
          sha256: "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
        },
        "linux-arm64": {
          url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.xz",
          sha256: "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31",
        },
      },
    },
  },
  gitea: {
    version: "6.2.1",
    minimumHost: "1.26.2",
    assets: {
      "linux-x64": {
        url: "https://gitea.com/gitea/runner/releases/download/v6.2.1/gitea-runner-6.2.1-linux-amd64.xz",
        sha256: "33bc8cbfa9ae8f509f82c9a998000d041bb6e6d735dc444955739321957e297a",
      },
      "linux-arm64": {
        url: "https://gitea.com/gitea/runner/releases/download/v6.2.1/gitea-runner-6.2.1-linux-arm64.xz",
        sha256: "fa221a0a64e56acabec12f6c1037509e9b4501f5d2709a4cf5cb882005e4a0ce",
      },
    },
  },
};

/** A tool {@link TOOL_RELEASES} lists: every tool with a checksum per architecture. */
export type ReleasedTool = Exclude<
  ToolKey,
  "cosign" | "lynis" | "githubRunner" | "wrangler" | "hugo" | "linuxgsm" | "mlabNdt7"
>;

/**
 * Where each tool with a checksum releases: the GitHub repository, its tag and archive per
 * architecture. cosign has none: `sigstore/cosign-installer` verifies the binary it installs.
 * `sha1InReleaseNotes` marks a release whose notes give only a SHA-1 per asset, `sha256SumFile` one
 * with a `<asset>.sha256sum` file beside each asset and no digest on GitHub.
 */
export const TOOL_RELEASES: Record<
  ReleasedTool,
  {
    repo: string;
    tag: (version: string) => string;
    asset: Record<PinArch, (version: string) => string>;
    sha1InReleaseNotes?: true;
    sha256SumFile?: true;
  }
> = {
  pack: {
    repo: "buildpacks/pack",
    tag: (v) => `v${v}`,
    asset: { amd64: (v) => `pack-v${v}-linux.tgz`, arm64: (v) => `pack-v${v}-linux-arm64.tgz` },
  },
  cloudflared: {
    repo: "cloudflare/cloudflared",
    tag: (v) => v,
    asset: { amd64: () => "cloudflared-linux-amd64", arm64: () => "cloudflared-linux-arm64" },
  },
  railpack: {
    repo: "railwayapp/railpack",
    tag: (v) => `v${v}`,
    asset: {
      amd64: (v) => `railpack-v${v}-x86_64-unknown-linux-musl.tar.gz`,
      arm64: (v) => `railpack-v${v}-arm64-unknown-linux-musl.tar.gz`,
    },
  },
  supercronic: {
    repo: "aptible/supercronic",
    tag: (v) => `v${v}`,
    asset: { amd64: () => "supercronic-linux-amd64", arm64: () => "supercronic-linux-arm64" },
    sha1InReleaseNotes: true,
  },
  age: {
    repo: "FiloSottile/age",
    tag: (v) => `v${v}`,
    asset: {
      amd64: (v) => `age-v${v}-linux-amd64.tar.gz`,
      arm64: (v) => `age-v${v}-linux-arm64.tar.gz`,
    },
  },
  tini: {
    repo: "krallin/tini",
    tag: (v) => `v${v}`,
    asset: { amd64: () => "tini-static-amd64", arm64: () => "tini-static-arm64" },
    sha256SumFile: true,
  },
  oha: {
    repo: "hatoo/oha",
    tag: (v) => `v${v}`,
    asset: { amd64: () => "oha-linux-amd64", arm64: () => "oha-linux-arm64" },
  },
};

/** The download URL of the release asset of `tool` at its pinned version, for `arch`. */
export function toolDownloadUrl(tool: ReleasedTool, arch: PinArch): string {
  const { version } = TOOLS[tool];
  const release = TOOL_RELEASES[tool];
  return `https://github.com/${release.repo}/releases/download/${release.tag(version)}/${release.asset[arch](version)}`;
}

/**
 * Where sops releases: the raw binary per platform, and the checksums file the pin script checks
 * GitHub's SHA-256 of each binary against.
 */
export const SOPS_RELEASE: {
  repo: string;
  tag: (version: string) => string;
  asset: Record<LocalPlatform, (version: string) => string>;
  checksums: (version: string) => string;
} = {
  repo: "getsops/sops",
  tag: (v) => `v${v}`,
  asset: {
    "linux-amd64": (v) => `sops-v${v}.linux.amd64`,
    "linux-arm64": (v) => `sops-v${v}.linux.arm64`,
    "darwin-amd64": (v) => `sops-v${v}.darwin.amd64`,
    "darwin-arm64": (v) => `sops-v${v}.darwin.arm64`,
    "windows-amd64": (v) => `sops-v${v}.amd64.exe`,
    "windows-arm64": (v) => `sops-v${v}.arm64.exe`,
  },
  checksums: (v) => `sops-v${v}.checksums.txt`,
};

const SOPS_VERSION = "3.13.3";

/** The pinned sops release asset for `platform`, with its SHA-256. */
function sopsAsset(platform: LocalPlatform, sha256: string): { url: string; sha256: string } {
  const { repo, tag, asset } = SOPS_RELEASE;
  return {
    url: `https://github.com/${repo}/releases/download/${tag(SOPS_VERSION)}/${asset[platform](SOPS_VERSION)}`,
    sha256,
  };
}

/** Tools OpsCrew fetches onto the user's machine (`fetchPinnedTool` in `@opscrew/core`). */
export const LOCAL_TOOLS = {
  /** sops, which writes and reads the recovery copy (`opscrew/secrets.sops.json`). */
  sops: {
    name: "sops",
    version: SOPS_VERSION,
    envOverride: "OPSCREW_SOPS_BIN",
    assets: {
      "linux-amd64": sopsAsset(
        "linux-amd64",
        "e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b",
      ),
      "linux-arm64": sopsAsset(
        "linux-arm64",
        "53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77",
      ),
      "darwin-amd64": sopsAsset(
        "darwin-amd64",
        "42162d5cef10b74fcf80a045a70e658d7ce6e63d6ea1be6f347e44015714468d",
      ),
      "darwin-arm64": sopsAsset(
        "darwin-arm64",
        "b97c0d434aab577dc40310e8d22ff9e45eef4c80638ab978daae9b4681c59286",
      ),
      "windows-amd64": sopsAsset(
        "windows-amd64",
        "a4a9a398858fe8b2ef72d9686d930bf7c5cece9be74ad83ac3b53cfdd70e6b1c",
      ),
      "windows-arm64": sopsAsset(
        "windows-arm64",
        "7f936a0d08edbeba3eb8f50bad1fe71eba83a140a80dfd17051f3bdb4facb08a",
      ),
    },
  },
} as const satisfies Record<string, LocalToolPin>;

/** GitHub Actions the workflows use, as `owner/name@<commit> # <tag>`. */
export const ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  setupBuildx: "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1",
  buildPush: "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0",
  cosignInstaller: "sigstore/cosign-installer@881c63bd87e38389154debd8331404ce7ca8a3ab # v4.1.4",
  login: "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0",
  // The server-less targets' workflows (016).
  wranglerAction: "cloudflare/wrangler-action@953926a2e2182532811c01a25e53647d93bf07c0 # v4.1.3",
  setupNode: "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
  setupBun: "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0",
  uploadArtifact: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
  downloadArtifact: "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2",
  configurePages: "actions/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d # v6.0.0",
  uploadPagesArtifact:
    "actions/upload-pages-artifact@184611a949513b20f61dfa428290541c8711cfdf # v5.0.1",
  deployPages: "actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346 # v5.0.1",
} as const satisfies Record<string, string>;

/**
 * Python packages the generated Dockerfiles install with pip, by version on PyPI: the installers
 * Poetry, uv and Pipenv, and the servers gunicorn (Django) and uvicorn (FastAPI), which are added
 * only when the app's dependencies do not install them, as are `uvicorn_worker` (PyPI's
 * `uvicorn-worker`), Uvicorn's worker class for Gunicorn, which the `gunicorn-uvicorn` runtime (084)
 * runs: Uvicorn 0.54's own `uvicorn.workers` is deprecated in its favour, and the servers of
 * feature 084's `granian`, `hypercorn` and `daphne` runtimes.
 */
export const PYPI_PACKAGES = {
  daphne: "4.2.3",
  granian: "2.8.10",
  gunicorn: "26.2.0",
  hypercorn: "0.18.0",
  pipenv: "2026.10.6",
  poetry: "2.5.4",
  uv: "0.13.17",
  uvicorn: "0.54.0",
  uvicorn_worker: "0.4.0",
} as const satisfies Record<string, string>;

/**
 * The package managers' releases on npm OpsCrew installs when package.json names no
 * `packageManager`: pnpm and Yarn in the generated Dockerfiles and the server-less build job, Bun
 * (npm's `bun` package, the same releases as Bun's own) in the server-less build job. Yarn's is the
 * last Yarn 1 release, the one whose lockfiles such projects have.
 */
export const PACKAGE_MANAGERS = {
  bun: "1.4.5",
  pnpm: "12.15.0",
  yarn: "1.22.22",
} as const satisfies Record<string, string>;

// FR-1228 rule 4: when the app declares no version, each language defaults to an LTS release that
// has been out for at least 6 months, otherwise to the second-newest minor release. For a
// Buildpacks language the default must also be in BUILDPACKS_OFFERS (Java 25 is offered).
/** The runtime version a builder gets when the app declares none. */
export const RUNTIME_DEFAULTS = {
  node: "24",
  python: "3.14",
  go: "1.26",
  php: "8.4",
  ruby: "3.4",
  rust: "1.98",
  dotnet: "10.0",
  java: "25",
  elixir: "1.18",
} as const satisfies Record<Exclude<RuntimeLanguage, "other">, string>;

/**
 * Versions the pinned Paketo builder provides, per language Buildpacks builds, in full as its
 * dependency buildpacks list them for its stack (`--offers` writes them). T1203 matches a declared
 * version by prefix at the app's precision: `3.4` matches `3.4.10`, `4.0.7` matches nothing.
 */
export const BUILDPACKS_OFFERS: Readonly<
  Record<"go" | "java" | "dotnet" | "ruby", readonly string[]>
> = {
  go: ["1.26.10", "1.26.11", "1.27.3", "1.27.4"],
  java: ["8.0.513", "8.0.514", "11.0.33", "17.0.21", "21.0.13", "25.0.5", "27.0.1"],
  dotnet: ["8.0.428", "9.0.321", "10.0.404"],
  ruby: ["3.3.13", "3.3.14", "3.4.12", "3.4.13", "4.0.9", "4.0.10"],
};
