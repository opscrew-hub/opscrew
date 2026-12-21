import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import {
  designGamePlanPair,
  FakeMigrationGitHub,
  FakeMigrationServer,
  type FixtureGameId,
  fixtureGamePassword,
  makeBaselineProbe,
  makeInspectFixture,
} from "./__fixtures__/plans";
import { previewGameMigration } from "./preview";

const EXPECTED_GOLDEN: Readonly<
  Record<`${FixtureGameId}:${"docker-to-native" | "native-to-docker"}`, string>
> = {
  "armarserver:docker-to-native": [
    "Game runtime migration preview: reforger (prod)",
    "Direction: Docker (docker-linuxgsm) -> native LinuxGSM",
    "Game: armarserver (Arma Reforger)",
    "",
    "Layouts:",
    "  Source: /srv/apps/reforger/game-data/data (owner: deploy:deploy)",
    "  Destination: /srv/gamesrv/reforger (owner: gamesrv-reforger:gamesrv-reforger, mode: 0750, currently: absent)",
    "  Carried as-is:",
    "    - .steam/ -> .steam/ (120.0 MB, 42 files)",
    "    - serverfiles/ -> serverfiles/ (5.0 GB, 1240 files)",
    "  Carried and renamed (credentials travel as bytes, never read or logged):",
    "    - config-lgsm/ -> lgsm/config-lgsm/ (16.0 KB, 4 files)",
    "  Skipped (not carried):",
    "    - .machine-id (33 bytes, 1 file): The Docker image generates its own machine id; native uses the host's.",
    "    - backup/ (256.0 MB, 3 files): LinuxGSM's own backups stay with the source until the finish.",
    "    - data/ (4.0 MB, 12 files): LinuxGSM fetches its own data files again.",
    "    - log/ (12.0 MB, 18 files): Logs are created fresh by the destination runtime.",
    "  Totals: 5.1 GB carried (1286 files), 272.0 MB skipped (34 files)",
    "",
    "Compatibility:",
    "  Game script: armarserver (matches both sides; not on denylist)",
    "  Docker layout: agent enabled, appDataPath=/data, console=linuxgsm",
    "  Docker image environment (verified from digest):",
    "    - GAMESERVER=armarserver",
    "    - LGSM_LOGDIR=/data/log",
    "    - LGSM_SERVERFILES=/data/serverfiles",
    "    - LGSM_DATADIR=/data/data",
    "    - LGSM_CONFIG=/data/config-lgsm",
    "    - LGSM_BACKUPDIR=/data/backup",
    "  A2S baseline (17777/udp): map=Everon, folder=armareforger, game=Arma Reforger, maxPlayers=32, advertisedPort=2001",
    "",
    "Disk space & destination:",
    "  Carried set: 5.1 GB (reserve: 1.0 GB)",
    "  Shared filesystem (/ on /dev/sda1): 11.2 GB needed (2x carried + reserve), 40.0 GB free",
    "  Destination folder: /srv/gamesrv/reforger (status: absent; after move: owner gamesrv-reforger:gamesrv-reforger, mode 0750)",
    "",
    "Public ports (firewall rules and DNS records are unchanged):",
    '  - 2001/udp (game): Docker container "app" (docker-proxy, root) -> native unit opscrew-gamesrv-reforger.service (gamesrv-reforger)',
    '  - 17777/udp (query (A2S)): Docker container "app" (docker-proxy, root) -> native unit opscrew-gamesrv-reforger.service (gamesrv-reforger)',
    "",
    "Downtime (estimate):",
    "  Estimated downtime: ~19 minutes (estimate) — about 3 minutes 30 seconds for two local copies at ~50 MB/s plus up to 15 minutes for the game to start and answer checks.",
    "",
    "Backup:",
    "  Root-only folder: /srv/opscrew/game-migrations/reforger/<id>/ (mode 0700, files 0600)",
    "  Archive: source.tar (~5.1 GB, uncompressed), manifest.json, source.tar.sha256",
    "  Verification: tar --compare against the held source and SHA-256 manifest before touching the destination.",
    "  Disclosure: during the move, root holds a full copy of the carried files (game credentials included) until `opscrew game migrate --finish` or `opscrew game migrate --discard`.",
    "",
    "Rollback:",
    "  Approved with the cutover before any change. If any step after `hold` or the post-move check fails, OpsCrew automatically stops the destination, verifies its ports are free, restores the source's agent bounds, restarts the source, and deletes nothing.",
    "  Manual abort: `opscrew game migrate --abort` returns to the source anytime until `opscrew game migrate --finish` is run.",
    "",
    'Finish (`opscrew game migrate --finish`, requires allowDestroy and typing "reforger"):',
    "  Deletes only after the native deploy pull request is merged and the new game is verified running:",
    "    - held Docker containers: app, opscrew-game-agent",
    "    - /srv/apps/reforger/game-data/data (5.4 GB)",
    "    - /srv/apps/reforger/game-backups/world-backups",
    "    - /srv/apps/reforger/game-control/data",
    "    - /srv/apps/reforger/game-config-recovery/data",
    "    - /srv/apps/reforger/.move.waiting",
    "    - /srv/opscrew/game-migrations/reforger/<id>/ (move backup, ~5.1 GB)",
  ].join("\n"),

  "armarserver:native-to-docker": [
    "Game runtime migration preview: reforger (prod)",
    "Direction: native LinuxGSM -> Docker (docker-linuxgsm)",
    "Game: armarserver (Arma Reforger)",
    "",
    "Layouts:",
    "  Source: /srv/gamesrv/reforger (owner: gamesrv-reforger:gamesrv-reforger)",
    "  Destination: /srv/apps/reforger/game-data/data (owner: deploy:deploy, mode: 0750, currently: absent)",
    "  Carried as-is:",
    "    - .steam/ -> .steam/ (120.0 MB, 42 files)",
    "    - serverfiles/ -> serverfiles/ (5.0 GB, 1240 files)",
    "  Carried and renamed (credentials travel as bytes, never read or logged):",
    "    - lgsm/config-lgsm/ -> config-lgsm/ (size inside lgsm/ not separately broken down; whole lgsm/ is 180.0 MB, 95 files including skipped lgsm runtime and backup folders)",
    "  Skipped (not carried):",
    "    - .opscrew-config-recovery/ (8.0 KB, 2 files): OpsCrew's config recovery copies stay with the source until the finish.",
    "    - .tmux/ (0 bytes, 0 files): OpsCrew creates a fresh private tmux folder for the native service.",
    "    - armarserver (14.0 KB, 1 file): The destination creates its own launcher.",
    "    - game-backups/ (512.0 MB, 4 files): OpsCrew's agent world backups stay with the source until the finish.",
    "    - linuxgsm.sh (24.0 KB, 1 file): The destination installs its own linuxgsm.sh.",
    "    - log/ (12.0 MB, 18 files): Logs are created fresh by the destination runtime.",
    "    - lgsm/* (except lgsm/config-lgsm/): LinuxGSM's own data, backups, modules, default configs, locks, and temp files under lgsm/ stay with the source or are recreated by the destination.",
    "  Totals: 5.1 GB carried (1282 files, plus lgsm/config-lgsm/ within 180.0 MB lgsm/), 524.0 MB skipped (26 files)",
    "",
    "Compatibility:",
    "  Game script: armarserver (not on denylist; destination Docker image GAMESERVER will be verified before cutover)",
    "  Docker layout: agent enabled, appDataPath=/data, console=linuxgsm",
    "  Docker destination image: built from Dockerfile (own-dockerfile); GAMESERVER and LGSM_* paths will be verified before cutover after the held deploy pulls the image.",
    "  A2S baseline (17777/udp): map=Everon, folder=armareforger, game=Arma Reforger, maxPlayers=32, advertisedPort=2001",
    "",
    "Disk space & destination:",
    "  Carried set (upper-bound estimate including whole lgsm/): 5.3 GB (reserve: 1.0 GB)",
    "  Shared filesystem (/ on /dev/sda1): 11.6 GB needed (2x upper bound + reserve), 40.0 GB free",
    "  Destination folder: /srv/apps/reforger/game-data/data (status: absent; after move: owner deploy:deploy, mode 0750)",
    "",
    "Public ports (firewall rules and DNS records are unchanged):",
    '  - 2001/udp (game): native unit opscrew-gamesrv-reforger.service (armarserver, gamesrv-reforger) -> Docker container "app" (deploy)',
    '  - 17777/udp (query (A2S)): native unit opscrew-gamesrv-reforger.service (armarserver, gamesrv-reforger) -> Docker container "app" (deploy)',
    "",
    "Downtime (estimate):",
    "  Estimated downtime: ~19 minutes (estimate) — about 3 minutes 30 seconds for two local copies at ~50 MB/s plus up to 15 minutes for the game to start and answer checks.",
    "",
    "Backup:",
    "  Root-only folder: /srv/opscrew/game-migrations/reforger/<id>/ (mode 0700, files 0600)",
    "  Archive: source.tar (~5.1 GB, uncompressed), manifest.json, source.tar.sha256",
    "  Verification: tar --compare against the held source and SHA-256 manifest before touching the destination.",
    "  Disclosure: during the move, root holds a full copy of the carried files (game credentials included) until `opscrew game migrate --finish` or `opscrew game migrate --discard`.",
    "",
    "Rollback:",
    "  Approved with the cutover before any change. If any step after `hold` or the post-move check fails, OpsCrew automatically stops the destination, verifies its ports are free, restores the source's agent bounds, restarts the source, and deletes nothing.",
    "  Manual abort: `opscrew game migrate --abort` returns to the source anytime until `opscrew game migrate --finish` is run.",
    "",
    'Finish (`opscrew game migrate --finish`, requires allowDestroy and typing "reforger"):',
    "  Deletes only after the new Docker game is verified running:",
    "    - /srv/gamesrv/reforger (5.8 GB; native install, LinuxGSM backups, and agent world backups)",
    "    - native user gamesrv-reforger, unit opscrew-gamesrv-reforger.service, and native agent unit opscrew-game-agent-reforger.service",
    "    - /srv/opscrew/game-migrations/reforger/<id>/ (move backup, ~5.1 GB)",
  ].join("\n"),

  "vhserver:docker-to-native": [
    "Game runtime migration preview: valheim (prod)",
    "Direction: Docker (docker-linuxgsm) -> native LinuxGSM",
    "Game: vhserver (Valheim)",
    "",
    "Layouts:",
    "  Source: /srv/apps/valheim/game-data/data (owner: deploy:deploy)",
    "  Destination: /srv/gamesrv/valheim (owner: gamesrv-valheim:gamesrv-valheim, mode: 0750, currently: absent)",
    "  Carried as-is:",
    "    - .config/ -> .config/ (48.0 MB, 12 files)",
    "    - serverfiles/ -> serverfiles/ (2.0 GB, 310 files)",
    "  Carried and renamed (credentials travel as bytes, never read or logged):",
    "    - config-lgsm/ -> lgsm/config-lgsm/ (12.0 KB, 4 files)",
    "  Skipped (not carried):",
    "    - .machine-id (33 bytes, 1 file): The Docker image generates its own machine id; native uses the host's.",
    "    - backup/ (128.0 MB, 2 files): LinuxGSM's own backups stay with the source until the finish.",
    "    - data/ (3.0 MB, 10 files): LinuxGSM fetches its own data files again.",
    "    - log/ (8.0 MB, 11 files): Logs are created fresh by the destination runtime.",
    "  Totals: 2.0 GB carried (326 files), 139.0 MB skipped (24 files)",
    "",
    "Compatibility:",
    "  Game script: vhserver (matches both sides; not on denylist)",
    "  Docker layout: agent enabled, appDataPath=/data, console=linuxgsm",
    "  Docker image environment (verified from digest):",
    "    - GAMESERVER=vhserver",
    "    - LGSM_LOGDIR=/data/log",
    "    - LGSM_SERVERFILES=/data/serverfiles",
    "    - LGSM_DATADIR=/data/data",
    "    - LGSM_CONFIG=/data/config-lgsm",
    "    - LGSM_BACKUPDIR=/data/backup",
    "  A2S baseline (2457/udp): map=Midgard, folder=valheim, game=Valheim, maxPlayers=10, advertisedPort=2456",
    "",
    "Disk space & destination:",
    "  Carried set: 2.0 GB (reserve: 1.0 GB)",
    "  Shared filesystem (/ on /dev/sda1): 5.1 GB needed (2x carried + reserve), 40.0 GB free",
    "  Destination folder: /srv/gamesrv/valheim (status: absent; after move: owner gamesrv-valheim:gamesrv-valheim, mode 0750)",
    "",
    "Public ports (firewall rules and DNS records are unchanged):",
    '  - 2456/udp (game): Docker container "app" (docker-proxy, root) -> native unit opscrew-gamesrv-valheim.service (gamesrv-valheim)',
    '  - 2457/udp (query (A2S)): Docker container "app" (docker-proxy, root) -> native unit opscrew-gamesrv-valheim.service (gamesrv-valheim)',
    "",
    "Downtime (estimate):",
    "  Estimated downtime: ~17 minutes (estimate) — about 1 minute 24 seconds for two local copies at ~50 MB/s plus up to 15 minutes for the game to start and answer checks.",
    "",
    "Backup:",
    "  Root-only folder: /srv/opscrew/game-migrations/valheim/<id>/ (mode 0700, files 0600)",
    "  Archive: source.tar (~2.0 GB, uncompressed), manifest.json, source.tar.sha256",
    "  Verification: tar --compare against the held source and SHA-256 manifest before touching the destination.",
    "  Disclosure: during the move, root holds a full copy of the carried files (game credentials included) until `opscrew game migrate --finish` or `opscrew game migrate --discard`.",
    "",
    "Rollback:",
    "  Approved with the cutover before any change. If any step after `hold` or the post-move check fails, OpsCrew automatically stops the destination, verifies its ports are free, restores the source's agent bounds, restarts the source, and deletes nothing.",
    "  Manual abort: `opscrew game migrate --abort` returns to the source anytime until `opscrew game migrate --finish` is run.",
    "",
    'Finish (`opscrew game migrate --finish`, requires allowDestroy and typing "valheim"):',
    "  Deletes only after the native deploy pull request is merged and the new game is verified running:",
    "    - held Docker containers: app, opscrew-game-agent",
    "    - /srv/apps/valheim/game-data/data (2.2 GB)",
    "    - /srv/apps/valheim/game-backups/world-backups",
    "    - /srv/apps/valheim/game-control/data",
    "    - /srv/apps/valheim/game-config-recovery/data",
    "    - /srv/apps/valheim/.move.waiting",
    "    - /srv/opscrew/game-migrations/valheim/<id>/ (move backup, ~2.0 GB)",
  ].join("\n"),

  "vhserver:native-to-docker": [
    "Game runtime migration preview: valheim (prod)",
    "Direction: native LinuxGSM -> Docker (docker-linuxgsm)",
    "Game: vhserver (Valheim)",
    "",
    "Layouts:",
    "  Source: /srv/gamesrv/valheim (owner: gamesrv-valheim:gamesrv-valheim)",
    "  Destination: /srv/apps/valheim/game-data/data (owner: deploy:deploy, mode: 0750, currently: absent)",
    "  Carried as-is:",
    "    - .config/ -> .config/ (48.0 MB, 12 files)",
    "    - serverfiles/ -> serverfiles/ (2.0 GB, 310 files)",
    "  Carried and renamed (credentials travel as bytes, never read or logged):",
    "    - lgsm/config-lgsm/ -> config-lgsm/ (size inside lgsm/ not separately broken down; whole lgsm/ is 160.0 MB, 88 files including skipped lgsm runtime and backup folders)",
    "  Skipped (not carried):",
    "    - .opscrew-config-recovery/ (8.0 KB, 2 files): OpsCrew's config recovery copies stay with the source until the finish.",
    "    - .tmux/ (0 bytes, 0 files): OpsCrew creates a fresh private tmux folder for the native service.",
    "    - game-backups/ (256.0 MB, 3 files): OpsCrew's agent world backups stay with the source until the finish.",
    "    - linuxgsm.sh (24.0 KB, 1 file): The destination installs its own linuxgsm.sh.",
    "    - log/ (8.0 MB, 11 files): Logs are created fresh by the destination runtime.",
    "    - vhserver (14.0 KB, 1 file): The destination creates its own launcher.",
    "    - lgsm/* (except lgsm/config-lgsm/): LinuxGSM's own data, backups, modules, default configs, locks, and temp files under lgsm/ stay with the source or are recreated by the destination.",
    "  Totals: 2.0 GB carried (322 files, plus lgsm/config-lgsm/ within 160.0 MB lgsm/), 264.0 MB skipped (18 files)",
    "",
    "Compatibility:",
    "  Game script: vhserver (not on denylist; destination Docker image GAMESERVER will be verified before cutover)",
    "  Docker layout: agent enabled, appDataPath=/data, console=linuxgsm",
    "  Docker destination image: built from Dockerfile (own-dockerfile); GAMESERVER and LGSM_* paths will be verified before cutover after the held deploy pulls the image.",
    "  A2S baseline (2457/udp): map=Midgard, folder=valheim, game=Valheim, maxPlayers=10, advertisedPort=2456",
    "",
    "Disk space & destination:",
    "  Carried set (upper-bound estimate including whole lgsm/): 2.2 GB (reserve: 1.0 GB)",
    "  Shared filesystem (/ on /dev/sda1): 5.4 GB needed (2x upper bound + reserve), 40.0 GB free",
    "  Destination folder: /srv/apps/valheim/game-data/data (status: absent; after move: owner deploy:deploy, mode 0750)",
    "",
    "Public ports (firewall rules and DNS records are unchanged):",
    '  - 2456/udp (game): native unit opscrew-gamesrv-valheim.service (vhserver, gamesrv-valheim) -> Docker container "app" (deploy)',
    '  - 2457/udp (query (A2S)): native unit opscrew-gamesrv-valheim.service (vhserver, gamesrv-valheim) -> Docker container "app" (deploy)',
    "",
    "Downtime (estimate):",
    "  Estimated downtime: ~17 minutes (estimate) — about 1 minute 24 seconds for two local copies at ~50 MB/s plus up to 15 minutes for the game to start and answer checks.",
    "",
    "Backup:",
    "  Root-only folder: /srv/opscrew/game-migrations/valheim/<id>/ (mode 0700, files 0600)",
    "  Archive: source.tar (~2.0 GB, uncompressed), manifest.json, source.tar.sha256",
    "  Verification: tar --compare against the held source and SHA-256 manifest before touching the destination.",
    "  Disclosure: during the move, root holds a full copy of the carried files (game credentials included) until `opscrew game migrate --finish` or `opscrew game migrate --discard`.",
    "",
    "Rollback:",
    "  Approved with the cutover before any change. If any step after `hold` or the post-move check fails, OpsCrew automatically stops the destination, verifies its ports are free, restores the source's agent bounds, restarts the source, and deletes nothing.",
    "  Manual abort: `opscrew game migrate --abort` returns to the source anytime until `opscrew game migrate --finish` is run.",
    "",
    'Finish (`opscrew game migrate --finish`, requires allowDestroy and typing "valheim"):',
    "  Deletes only after the new Docker game is verified running:",
    "    - /srv/gamesrv/valheim (2.5 GB; native install, LinuxGSM backups, and agent world backups)",
    "    - native user gamesrv-valheim, unit opscrew-gamesrv-valheim.service, and native agent unit opscrew-game-agent-valheim.service",
    "    - /srv/opscrew/game-migrations/valheim/<id>/ (move backup, ~2.0 GB)",
  ].join("\n"),
};

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const nextRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) await walk(full, nextRel);
      else if (entry.isFile()) {
        out[nextRel] = createHash("sha256")
          .update(await readFile(full))
          .digest("hex");
      }
    }
  }
  await walk(root, "");
  return out;
}

describe("game-migrate preview & --plan-only (T9209, FR-9210, FR-9211)", () => {
  it.each([
    ["armarserver", "docker-to-native"],
    ["armarserver", "native-to-docker"],
    ["vhserver", "docker-to-native"],
    ["vhserver", "native-to-docker"],
  ] as const)(
    "renders the exact golden preview text and stops cleanly on --plan-only (%s, %s)",
    async (gameId, direction) => {
      const pair = await designGamePlanPair(gameId, { direction });
      const source = direction === "docker-to-native" ? pair.docker : pair.native;
      const dest = direction === "docker-to-native" ? pair.native : pair.docker;

      const deps = await createTestPhaseDeps();
      await writeArtifact("plan", deps.paths.files.plan, dest);
      await writeFile(
        join(deps.paths.root, "Dockerfile"),
        `FROM gameservermanagers/gameserver:${gameId === "armarserver" ? "armar" : "vh"}\n`,
        "utf8",
      );

      const github = new FakeMigrationGitHub();
      github.setPlan(dest.cicd.branch, "opscrew/plan.yaml", source);
      const server = new FakeMigrationServer();
      const beforeTree = await snapshotTree(deps.paths.root);
      const secret = fixtureGamePassword();

      const result = await previewGameMigration(deps, {
        github,
        owner: "acme",
        repo: `${gameId}-repo`,
        planOnly: true,
        inspect: async () => {
          server.recordInspect("inspect");
          return makeInspectFixture(gameId, direction);
        },
        probeBaseline: makeBaselineProbe(gameId),
        otherApps: [],
      });

      expect(result.planOnly).toBe(true);
      expect(result.text).toBe(EXPECTED_GOLDEN[`${gameId}:${direction}`]);
      expect(deps.reporter.lines.some((l) => l.level === "info" && l.message === result.text)).toBe(
        true,
      );

      // Zero mutations on --plan-only.
      expect(server.applies).toEqual([]);
      expect(github.writes).toEqual([]);
      expect(await snapshotTree(deps.paths.root)).toEqual(beforeTree);

      // Zero secrets in preview text or serialized preview object.
      expect(result.text).not.toContain(secret);
      expect(JSON.stringify(result.preview)).not.toContain(secret);
    },
  );

  it("never includes an A2S server name even if a custom probe attaches extra fields", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, pair.native);
    await writeFile(
      join(deps.paths.root, "Dockerfile"),
      "FROM gameservermanagers/gameserver:armar\n",
      "utf8",
    );

    const github = new FakeMigrationGitHub();
    github.setPlan(pair.native.cicd.branch, "opscrew/plan.yaml", pair.docker);
    const sentinelServerName = "DISTINCTIVE-PRIVATE-SERVER-NAME-9209";

    const result = await previewGameMigration(deps, {
      github,
      owner: "acme",
      repo: "reforger-repo",
      planOnly: true,
      inspect: async () => makeInspectFixture("armarserver", "docker-to-native"),
      probeBaseline: async () => ({
        ok: true,
        baseline: {
          map: "Everon",
          folder: "armareforger",
          game: "Arma Reforger",
          maxPlayers: 32,
          gamePort: 2001,
          // Simulate an untrusted extra field that must never leak.
          ...({ name: sentinelServerName, serverName: sentinelServerName } as Record<
            string,
            unknown
          >),
        },
      }),
      otherApps: [],
    });

    expect(result.text).not.toContain(sentinelServerName);
    expect(JSON.stringify(result.preview)).not.toContain(sentinelServerName);
  });

  it("strictly allowlists imageEnv at build time so secret-looking env vars never enter preview or text (B2, Constitution IV)", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, pair.native);
    await writeFile(
      join(deps.paths.root, "Dockerfile"),
      "FROM gameservermanagers/gameserver:armar\n",
      "utf8",
    );

    const github = new FakeMigrationGitHub();
    github.setPlan(pair.native.cicd.branch, "opscrew/plan.yaml", pair.docker);
    const leakedSecret = fixtureGamePassword();
    const baseInspect = makeInspectFixture("armarserver", "docker-to-native");

    const result = await previewGameMigration(deps, {
      github,
      owner: "acme",
      repo: "reforger-repo",
      planOnly: true,
      inspect: async () => ({
        ...baseInspect,
        imageEnv: {
          ...baseInspect.imageEnv,
          STEAM_API_KEY: leakedSecret,
          RCON_PASSWORD: leakedSecret,
          UNEXPECTED_ENV: "should-not-pass-allowlist",
        },
      }),
      probeBaseline: makeBaselineProbe("armarserver"),
      otherApps: [],
    });

    expect(result.preview.imageEnv).toBeDefined();
    expect("STEAM_API_KEY" in (result.preview.imageEnv ?? {})).toBe(false);
    expect("RCON_PASSWORD" in (result.preview.imageEnv ?? {})).toBe(false);
    expect("UNEXPECTED_ENV" in (result.preview.imageEnv ?? {})).toBe(false);
    expect("STEAM_API_KEY" in result.inspect.imageEnv).toBe(false);
    expect("RCON_PASSWORD" in result.inspect.imageEnv).toBe(false);
    expect("UNEXPECTED_ENV" in result.inspect.imageEnv).toBe(false);
    expect(result.text).not.toContain(leakedSecret);
    expect(result.text).not.toContain("STEAM_API_KEY");
    expect(JSON.stringify(result.preview)).not.toContain(leakedSecret);
    expect(JSON.stringify(result.preview)).not.toContain("STEAM_API_KEY");
    expect(JSON.stringify(result.inspect)).not.toContain(leakedSecret);
    expect(JSON.stringify(result.inspect)).not.toContain("STEAM_API_KEY");
  });

  it("uses exact lgsm/config-lgsm bytes when reported separately without upper-bound inflation (B3)", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, pair.docker);
    await writeFile(
      join(deps.paths.root, "Dockerfile"),
      "FROM gameservermanagers/gameserver:vh\n",
      "utf8",
    );

    const github = new FakeMigrationGitHub();
    github.setPlan(pair.docker.cicd.branch, "opscrew/plan.yaml", pair.native);
    const baseInspect = makeInspectFixture("vhserver", "native-to-docker");
    const splitEntries = [
      ...baseInspect.source.entries.filter((e) => e.name !== "lgsm"),
      { name: "lgsm/config-lgsm", kind: "dir" as const, bytes: 12 * 1024, files: 4 },
      { name: "lgsm/backup", kind: "dir" as const, bytes: 150 * 1024 * 1024, files: 5 },
    ];

    const result = await previewGameMigration(deps, {
      github,
      owner: "acme",
      repo: "valheim-repo",
      planOnly: true,
      inspect: async () => ({
        ...baseInspect,
        source: { ...baseInspect.source, entries: splitEntries },
      }),
      probeBaseline: makeBaselineProbe("vhserver"),
      otherApps: [],
    });

    expect(result.preview.unsplitLgsmBytes).toBe(0);
    expect(result.preview.disk.isUpperBoundEstimate).toBe(false);
    expect(result.preview.renamed).toEqual([
      {
        sourcePath: "lgsm/config-lgsm/",
        destinationPath: "config-lgsm/",
        bytes: 12 * 1024,
        files: 4,
      },
    ]);
    expect(result.text).toContain("lgsm/config-lgsm/ -> config-lgsm/ (12.0 KB, 4 files)");
    expect(result.text).toContain("lgsm/backup/ (150.0 MB, 5 files)");
    expect(result.text).not.toContain("lgsm/modules/");
    expect(result.text).not.toContain("upper-bound estimate");
  });
});
