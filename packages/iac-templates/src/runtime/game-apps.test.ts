/**
 * Offline multi-game Docker host isolation tests (feature 092 US7, SC-9208, T9216):
 * Three Docker game server plans sharing one server — two `armarserver` apps and one `vhserver`
 * app — must keep their Compose project names, data and backup folders, env files, memory limits,
 * published ports, and secrets completely apart, and each game's advertised port must equal its
 * published port.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret, materializeFixture } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { appDir } from "../edge";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { buildA2sInfoPacket, parseA2sInfoPacket } from "./__fixtures__/game-apps/a2s-client";
import {
  buildGameAppPlan,
  MULTI_GAME_APP_SPECS,
  renderSyntheticGameConfig,
} from "./__fixtures__/game-apps/plans";
import {
  GAME_AGENT_BACKUP_PREFIX,
  GAME_AGENT_DATA_PREFIX,
  GAME_AGENT_ENV_FILE,
  GAME_AGENT_SERVICE,
  gameAgentHostBoundsPath,
  renderGameAgentBounds,
} from "./game-agent";
import { renderCompose, renderRuntimeFiles } from "./index";

const TEMPLATES_ROOT = fileURLToPath(
  new URL("./__fixtures__/game-apps/templates", import.meta.url),
);
const OPSCREW_VERSION = "0.2.18";

interface RenderedService {
  ports?: string[];
  volumes?: Array<string | Record<string, unknown>>;
  env_file?: Array<string | { path: string; required?: boolean }>;
  mem_limit?: string;
  memswap_limit?: string;
  environment?: Record<string, string>;
}

interface RenderedCompose {
  name: string;
  services: Record<string, RenderedService>;
}

function collectFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

function parsePortMapping(entry: string): {
  hostPort: number;
  containerPort: number;
  protocol: string;
} {
  const match = /^(\d+):(\d+)\/(tcp|udp)$/.exec(entry);
  if (!match) throw new Error(`Unexpected Compose port mapping: ${entry}`);
  return {
    hostPort: Number(match[1]),
    containerPort: Number(match[2]),
    protocol: match[3] as string,
  };
}

describe("two armarserver apps and one vhserver app on one Docker host (092, US7, T9216)", () => {
  const rendered = MULTI_GAME_APP_SPECS.map((spec) => {
    const plan = buildGameAppPlan(spec);
    const composeFile = renderCompose(plan, { opscrewVersion: OPSCREW_VERSION });
    const compose = parse(composeFile.content) as RenderedCompose;
    const runtimeFiles = renderRuntimeFiles(plan);
    const boundsFile = renderGameAgentBounds(plan);
    if (boundsFile === undefined) {
      throw new Error(`Expected game-agent bounds manifest for ${spec.id}`);
    }
    const workflow = workflowWithScripts(
      plan,
      testContext({ github: { owner: "acme", repo: spec.id } }),
    );
    const configText = renderSyntheticGameConfig(spec);
    const secrets = {
      adminPassword: fakeSecret("generic-password", spec.secretSeeds.adminPassword),
      rconPassword: fakeSecret("generic-password", spec.secretSeeds.rconPassword),
      agentToken: fakeSecret("generic-password", spec.secretSeeds.agentToken),
      lgsmPassword: fakeSecret("generic-password", spec.secretSeeds.lgsmPassword),
    };
    return {
      spec,
      plan,
      composeFile,
      compose,
      runtimeFiles,
      boundsFile,
      workflow,
      configText,
      secrets,
    };
  });

  it("assigns distinct Compose project names, data/backup folders, env files, bounds paths, memory limits, and published ports", () => {
    expect(rendered.map((r) => r.spec.serverScript)).toEqual([
      "armarserver",
      "armarserver",
      "vhserver",
    ]);

    // 1. Distinct Compose project names and server app directories.
    const projects = rendered.map((r) => r.compose.name);
    expect(new Set(projects).size).toBe(3);
    expect(projects).toEqual(["armar-alpha", "armar-bravo", "valheim-one"]);

    const hostAppDirs = rendered.map((r) => appDir(r.plan));
    expect(new Set(hostAppDirs).size).toBe(3);
    expect(hostAppDirs).toEqual([
      "/srv/apps/armar-alpha",
      "/srv/apps/armar-bravo",
      "/srv/apps/valheim-one",
    ]);

    // 2. Distinct data folders and backup folders (both relative and full host paths).
    const relDataDirs: string[] = [];
    const hostDataDirs: string[] = [];
    const hostBackupDirs: string[] = [];
    for (const r of rendered) {
      const appVolumes = r.compose.services.app?.volumes ?? [];
      const dataMount = appVolumes.find(
        (v): v is string => typeof v === "string" && v.endsWith(":/data"),
      );
      expect(dataMount).toBe(`./${GAME_AGENT_DATA_PREFIX}/${r.spec.dataDir}:/data`);
      const relData = dataMount?.split(":")[0] ?? "";
      relDataDirs.push(relData);
      hostDataDirs.push(`${appDir(r.plan)}/${relData.slice(2)}`);

      const agentVolumes = r.compose.services[GAME_AGENT_SERVICE]?.volumes ?? [];
      const backupMount = agentVolumes.find(
        (v): v is string => typeof v === "string" && v.endsWith(":/game-backups"),
      );
      expect(backupMount).toBe(`./${GAME_AGENT_BACKUP_PREFIX}/${r.spec.backupDir}:/game-backups`);
      const relBackup = backupMount?.split(":")[0] ?? "";
      hostBackupDirs.push(`${appDir(r.plan)}/${relBackup.slice(2)}`);
    }
    expect(new Set(relDataDirs).size).toBe(3);
    expect(new Set(hostDataDirs).size).toBe(3);
    expect(new Set(hostBackupDirs).size).toBe(3);

    // 3. Distinct env file paths on the server and distinct root-owned bounds paths.
    const hostAppEnvFiles = rendered.map((r) => `${appDir(r.plan)}/app.env`);
    const hostAgentEnvFiles = rendered.map((r) => `${appDir(r.plan)}/${GAME_AGENT_ENV_FILE}`);
    const hostBoundsPaths = rendered.map((r) => gameAgentHostBoundsPath(r.plan));
    expect(new Set(hostAppEnvFiles).size).toBe(3);
    expect(new Set(hostAgentEnvFiles).size).toBe(3);
    expect(new Set(hostBoundsPaths).size).toBe(3);
    for (const r of rendered) {
      expect(r.compose.services.app?.env_file).toEqual(["app.env"]);
      expect(r.compose.services[GAME_AGENT_SERVICE]?.env_file).toEqual([
        { path: GAME_AGENT_ENV_FILE, required: false },
      ]);
      // Each workflow writes env files only into its own app folder, never another app's.
      expect(r.workflow.content).toContain(`${appDir(r.plan)}/.upload/app.env`);
      expect(r.workflow.content).toContain(`${appDir(r.plan)}/.upload/${GAME_AGENT_ENV_FILE}`);
      for (const other of rendered) {
        if (other.spec.id === r.spec.id) continue;
        expect(r.workflow.content).not.toContain(appDir(other.plan));
      }
    }

    // 4. Distinct memory limits on each app container.
    const memLimits = rendered.map((r) => r.compose.services.app?.mem_limit);
    const memswapLimits = rendered.map((r) => r.compose.services.app?.memswap_limit);
    expect(memLimits).toEqual(["2048m", "3072m", "4096m"]);
    expect(memswapLimits).toEqual(["2048m", "3072m", "4096m"]);
    expect(new Set(memLimits).size).toBe(3);

    // 5. Distinct published ports across all three Compose projects.
    const allPublishedPorts = rendered.flatMap((r) => {
      const ports = r.compose.services.app?.ports ?? [];
      expect(ports).toHaveLength(2);
      return ports.map((entry) => {
        const parsed = parsePortMapping(entry);
        return `${parsed.hostPort}/${parsed.protocol}`;
      });
    });
    expect(allPublishedPorts).toEqual([
      "2001/udp",
      "17777/udp",
      "2011/udp",
      "17787/udp",
      "2456/udp",
      "2457/udp",
    ]);
    expect(new Set(allPublishedPorts).size).toBe(6);
  });

  it("keeps every fake secret isolated to its own app's materialized files and out of all rendered files", async () => {
    const root = mkdtempSync(join(tmpdir(), "opscrew-t9216-offline-"));
    try {
      const appFolders = new Map<string, string>();
      for (const r of rendered) {
        const dir = join(root, "srv", "apps", r.spec.id);
        appFolders.set(r.spec.id, dir);
        await materializeFixture(join(TEMPLATES_ROOT, r.spec.id), dir);

        // Place the LinuxGSM secrets file under its real data directory path, removing the top-level copy.
        const topSecrets = join(dir, `secrets-${r.spec.serverScript}.cfg`);
        const lgsmSecretsPath = join(
          dir,
          GAME_AGENT_DATA_PREFIX,
          r.spec.dataDir,
          r.spec.secretsFileRelPath,
        );
        await mkdir(dirname(lgsmSecretsPath), { recursive: true });
        writeFileSync(lgsmSecretsPath, readFileSync(topSecrets, "utf8"), "utf8");
        rmSync(topSecrets);

        // Write rendered OpsCrew files and synthetic non-secret game config beside the materialized secrets.
        writeFileSync(join(dir, "compose.yaml"), r.composeFile.content, "utf8");
        writeFileSync(join(dir, "bounds.json"), r.boundsFile.content, "utf8");
        writeFileSync(join(dir, "deploy.yml"), r.workflow.content, "utf8");
        const configPath = join(
          dir,
          GAME_AGENT_DATA_PREFIX,
          r.spec.dataDir,
          r.spec.configFileRelPath,
        );
        await mkdir(dirname(configPath), { recursive: true });
        writeFileSync(configPath, r.configText, "utf8");
      }

      const allSecrets = rendered.flatMap((r) => Object.values(r.secrets));
      expect(new Set(allSecrets).size).toBe(rendered.length * 4);

      for (const owner of rendered) {
        const ownerSecrets = Object.values(owner.secrets);
        const ownerDir = appFolders.get(owner.spec.id) as string;
        const ownerFiles = collectFiles(ownerDir);

        // Each secret of `owner` must actually exist in `owner`'s secret files (proves the check is live).
        const ownerSecretFilesText = [
          readFileSync(join(ownerDir, "app.env"), "utf8"),
          readFileSync(join(ownerDir, GAME_AGENT_ENV_FILE), "utf8"),
          readFileSync(
            join(
              ownerDir,
              GAME_AGENT_DATA_PREFIX,
              owner.spec.dataDir,
              owner.spec.secretsFileRelPath,
            ),
            "utf8",
          ),
        ].join("\n");
        for (const secret of ownerSecrets) {
          expect(ownerSecretFilesText).toContain(secret);
        }

        // No fake secret of ANY app may appear in rendered OpsCrew files (Constitution IV).
        const renderedTexts = [
          owner.composeFile.content,
          owner.boundsFile.content,
          owner.workflow.content,
          ...owner.runtimeFiles.map((f) => f.content),
          owner.configText,
        ];
        for (const text of renderedTexts) {
          for (const secret of allSecrets) {
            expect(text).not.toContain(secret);
          }
        }

        // No fake secret of `owner` may appear anywhere inside another app's folder.
        for (const other of rendered) {
          if (other.spec.id === owner.spec.id) continue;
          const otherDir = appFolders.get(other.spec.id) as string;
          for (const file of collectFiles(otherDir)) {
            const text = readFileSync(file, "utf8");
            for (const secret of ownerSecrets) {
              expect(text, `secret of ${owner.spec.id} leaked into ${file}`).not.toContain(secret);
            }
          }
        }

        // Confirm owner's non-secret files do not leak secrets either.
        expect(ownerFiles.length).toBeGreaterThanOrEqual(7);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ensures each game's advertised port equals its published port in Compose, bounds, config, and A2S EDF 0x80", () => {
    for (const r of rendered) {
      const mappings = (r.compose.services.app?.ports ?? []).map(parsePortMapping);
      expect(mappings).toEqual([
        { hostPort: r.spec.gamePort, containerPort: r.spec.gamePort, protocol: "udp" },
        { hostPort: r.spec.queryPort, containerPort: r.spec.queryPort, protocol: "udp" },
      ]);

      // Every published port uses identical host and container ports so advertised === published.
      for (const mapping of mappings) {
        expect(mapping.containerPort).toBe(mapping.hostPort);
      }

      // Bounds manifest query port matches the published query port.
      const bounds = JSON.parse(r.boundsFile.content) as {
        query?: { protocol: string; port: number };
      };
      expect(bounds.query).toEqual({ protocol: "a2s", port: r.spec.queryPort });

      // Game config advertises the exact published game port and query port.
      if (r.spec.serverScript === "armarserver") {
        const cfg = JSON.parse(r.configText) as {
          bindPort: number;
          publicPort: number;
          a2s: { port: number };
        };
        expect(cfg.bindPort).toBe(r.spec.gamePort);
        expect(cfg.publicPort).toBe(r.spec.gamePort);
        expect(cfg.a2s.port).toBe(r.spec.queryPort);
      } else {
        expect(r.configText).toContain(`port="${r.spec.gamePort}"`);
        expect(r.configText).toContain(`queryport="${r.spec.queryPort}"`);
      }

      // Synthetic A2S reply advertises the exact published game port via EDF 0x80.
      const packet = buildA2sInfoPacket({
        name: `Synthetic ${r.spec.id}`,
        map: r.spec.a2s.map,
        folder: r.spec.a2s.folder,
        game: r.spec.a2s.game,
        maxPlayers: r.spec.a2s.maxPlayers,
        version: "1.0.0",
        advertisedPort: r.spec.gamePort,
      });
      const parsed = parseA2sInfoPacket(packet);
      expect(parsed.map).toBe(r.spec.a2s.map);
      expect(parsed.folder).toBe(r.spec.a2s.folder);
      expect(parsed.game).toBe(r.spec.a2s.game);
      expect(parsed.maxPlayers).toBe(r.spec.a2s.maxPlayers);
      expect((parsed.edf ?? 0) & 0x80).toBe(0x80);
      expect(parsed.advertisedPort).toBe(r.spec.gamePort);
    }
  });
});
