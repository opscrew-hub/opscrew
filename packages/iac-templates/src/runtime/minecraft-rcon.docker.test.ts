/**
 * Feature 091 (T9120, #634): the `minecraft-java` RCON dialect against a real Mojang Minecraft Java
 * server (`server.jar` 26.4.1, SHA-1 verified) in Docker, started with no players connected.
 *
 * Verifies through the rendered Docker `game-agent.mjs` (running as uid 1000 with a read-only root
 * on an `--internal` network with the Minecraft container):
 * 1. `players.list` returns an empty roster from real `list uuids`;
 * 2. `players.kick` for an absent UUID fails closed with `player-gone` and `receipt: "none"` before
 *    any kick command is sent;
 * 3. `bans.list` reads the real `banned-players.json` (`[]`) from `/game-data:ro`;
 * 4. Direct console checks against the real Brigadier parser confirm `execute as <uuid> run kick
 *    @s[type=player]` and `execute as <uuid> run ban @s[type=player]` are accepted (empty reply for
 *    0 online matches), while bare `kick <uuid>` and `execute as <uuid> run ban @s` fail
 *    `Only players may be affected`, and `pardon <uuid>` never unbans by UUID (offline-mode
 *    `server.jar` synthesizes a profile named literally `<uuid>` and answers `Nothing changed. The
 *    player isn't banned`, confirming why `bans.remove` resolves the name from `banned-players.json`
 *    under ADR 0043's 2026-12-26 exception).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`; skips cleanly otherwise.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderGameAgentBounds, renderGameAgentFiles } from "./game-agent";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  return undefined;
}

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping Minecraft Java RCON container test (T9120): ${reason}`);
}

const MOJANG_SERVER_JAR_URL =
  "https://piston-data.mojang.com/v1/objects/20079a472e74225dc17f924ae69eb7710b372f58/server.jar";
const MOJANG_SERVER_JAR_SHA1 = "20079a472e74225dc17f924ae69eb7710b372f58";
const RUN = randomBytes(3).toString("hex");
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
const RCON_PORT = 25575;
const RCON_PASSWORD = fakeSecret("generic-password", "mc-docker-rcon").replaceAll("-", "");
const ABSENT_UUID = "550e8400-e29b-41d4-a716-446655440099";

const containers: string[] = [];
const networks: string[] = [];
const folders: string[] = [];
const pulled: string[] = [];

type Reply = Record<string, unknown>;

function pull(ref: string): void {
  if (hasImage(ref)) return;
  docker(["pull", "-q", ref]);
  pulled.push(ref);
}

function tempFolder(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `opscrew-t9120-${name}-`)).replaceAll("\\", "/");
  folders.push(dir);
  return dir;
}

function start(name: string, args: string[]): string {
  const container = `opscrew-t9120-${name}-${RUN}`;
  containers.push(container);
  docker(["run", "-d", "--name", container, ...args]);
  return container;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));

function moduleOf(script: string, marker: string, exports: string): string {
  const idx = script.indexOf(marker);
  expect(idx).toBeGreaterThan(0);
  return `${script.slice(0, idx)}export { ${exports} };\n`;
}

class Runner {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private waiting: { line(line: string): void; closed(): void } | undefined;
  private closed = false;
  private readonly exited: Promise<number | null>;
  private output = "";
  private id = 0;

  constructor(args: string[]) {
    this.child = spawn("docker", ["exec", "-i", ...args], { env: DOCKER_ENV });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.output += chunk.toString("utf8");
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.output += `${line}\n`;
      const w = this.waiting;
      this.waiting = undefined;
      if (w) w.line(line);
      else this.lines.push(line);
    });
    this.exited = new Promise((resolve) => this.child.on("close", resolve));
    this.exited.then(() => {
      this.closed = true;
      this.waiting?.closed();
    });
  }

  next(): Promise<Reply> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(JSON.parse(queued));
    return new Promise((resolve, reject) => {
      const fail = (what: string) => {
        this.waiting = undefined;
        clearTimeout(timer);
        reject(new Error(`Runner ${what}:\n${this.output}`));
      };
      const timer = setTimeout(() => fail("answered nothing in 50 s"), 50_000);
      this.waiting = {
        line: (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        },
        closed: () => fail("ended without an answer"),
      };
      if (this.closed) this.waiting.closed();
    });
  }

  ask(request: Reply): Promise<Reply> {
    this.child.stdin.write(`${JSON.stringify({ requestId: `mc-${++this.id}`, ...request })}\n`);
    return this.next();
  }

  control(controlId: string, controlVersion: number, args: Reply = {}): Promise<Reply> {
    return this.ask({ action: "control", controlId, controlVersion, args });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await this.exited;
  }
}

function minecraftPlan(): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [...base.app.env, { name: "RCON_PASSWORD", secret: true, source: "generated" }],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      agent: {
        enabled: true,
        console: "rcon",
        rcon: {
          port: RCON_PORT,
          passwordVar: "RCON_PASSWORD",
          protocol: "source",
          dialect: "minecraft-java",
        },
        allowedActions: ["status", "console-command"],
        controls: [
          { id: "players.list", version: 1, handler: "players.list" },
          { id: "players.kick", version: 1, handler: "players.kick" },
          { id: "players.ban-permanent", version: 1, handler: "players.ban-permanent" },
          { id: "bans.list", version: 1, handler: "bans.list" },
          { id: "bans.remove", version: 1, handler: "bans.remove" },
        ],
      },
    },
  });
}

afterAll(() => {
  const remove = (args: string[]) =>
    spawnSync("docker", args, { env: DOCKER_ENV, stdio: "ignore" });
  for (const name of containers.reverse()) remove(["rm", "-f", "-v", name]);
  for (const name of networks) remove(["network", "rm", name]);
  // The Minecraft container creates root-owned files inside its bind-mounted folder, which a
  // non-root host user (such as GitHub Actions' runner) cannot unlink directly. Wipe each temp
  // folder's contents through the already-pulled Alpine image before removing the empty folder.
  for (const dir of folders) {
    if (hasImage(IMAGES.nodeAlpine.ref)) {
      remove([
        "run",
        "--rm",
        "-v",
        `${dir}:/cleanup`,
        IMAGES.nodeAlpine.ref,
        "sh",
        "-c",
        "rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?* 2>/dev/null || true",
      ]);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  for (const ref of pulled) remove(["image", "rm", ref]);
}, 120_000);

describe.skipIf(reason !== undefined)(
  "Minecraft Java RCON dialect against real server.jar (T9120)",
  () => {
    let mcContainer: string;
    let agentContainer: string;
    let runner: Runner;

    beforeAll(async () => {
      pull(IMAGES.nodeAlpine.ref);
      pull(IMAGES.temurin25Jdk.ref);

      // Download Mojang's official 26.4.1 server.jar and verify its exact SHA-1.
      const dataDir = tempFolder("mc-data");
      chmodSync(dataDir, 0o777);
      const res = await fetch(MOJANG_SERVER_JAR_URL);
      expect(res.ok).toBe(true);
      const jarBytes = Buffer.from(await res.arrayBuffer());
      expect(createHash("sha1").update(jarBytes).digest("hex")).toBe(MOJANG_SERVER_JAR_SHA1);
      writeFileSync(`${dataDir}/server.jar`, jarBytes);
      writeFileSync(`${dataDir}/eula.txt`, "eula=true\n");
      writeFileSync(
        `${dataDir}/server.properties`,
        `${[
          "enable-rcon=true",
          `rcon.port=${RCON_PORT}`,
          `rcon.password=${RCON_PASSWORD}`,
          "online-mode=false",
          "level-type=minecraft\\:flat",
          "spawn-monsters=false",
          "spawn-animals=false",
          "spawn-npcs=false",
          "view-distance=2",
          "simulation-distance=2",
          "max-tick-time=-1",
          "pause-when-empty-seconds=-1",
        ].join("\n")}\n`,
      );

      const network = `opscrew-t9120-net-${RUN}`;
      networks.push(network);
      docker(["network", "create", "--internal", network]);

      mcContainer = start("mc", [
        "--cpus",
        "2",
        "--memory",
        "1024m",
        "--network",
        network,
        "--network-alias",
        "app",
        "-w",
        "/data",
        "-v",
        `${dataDir}:/data`,
        IMAGES.temurin25Jdk.ref,
        "java",
        "-Xmx768M",
        "-jar",
        "/data/server.jar",
        "nogui",
      ]);

      // Wait for Mojang's server to open RCON.
      let ready = false;
      for (let attempt = 0; attempt < 180; attempt += 1) {
        const logs = docker(["logs", mcContainer]);
        if (logs.includes("RCON running on")) {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (!ready) {
        throw new Error(
          `Minecraft server did not open RCON in time:\n${docker(["logs", mcContainer])}`,
        );
      }

      const plan = minecraftPlan();
      const bounds = renderGameAgentBounds(plan)?.content;
      if (bounds === undefined) throw new Error("No bounds rendered.");
      const script = renderGameAgentFiles(plan).find((f) =>
        f.path.endsWith("/game-agent.mjs"),
      )?.content;
      if (script === undefined) throw new Error("No game-agent.mjs rendered.");

      const optDir = tempFolder("mc-agent");
      chmodSync(optDir, 0o755);
      mkdirSync(`${optDir}/opt`, { mode: 0o755 });
      writeFileSync(
        `${optDir}/opt/agent.mjs`,
        moduleOf(script, "main().catch(", "handleAction, loadBounds, controlsHello"),
      );
      writeFileSync(`${optDir}/opt/runner.mjs`, fixture("game-rcon-runner.mjs"));
      writeFileSync(`${optDir}/bounds.json`, bounds);
      chmodSync(`${optDir}/bounds.json`, 0o644);
      writeFileSync(
        `${optDir}/opt/inspect.json`,
        JSON.stringify({
          State: { Status: "running", Running: true, StartedAt: "2026-12-26T10:00:00.000000000Z" },
          Config: { Env: [`RCON_PASSWORD=${RCON_PASSWORD}`] },
        }),
      );

      agentContainer = start("agent", [
        "--cpus",
        "1",
        "--memory",
        "512m",
        "--network",
        network,
        "--user",
        "1000:1000",
        "--read-only",
        "--tmpfs",
        "/run/opscrew-game-docker:mode=1777",
        "--tmpfs",
        "/var/log/opscrew:uid=1000,gid=1000,mode=0750",
        "-e",
        `OPSCREW_PROJECT=${plan.app.name}`,
        "-e",
        "OPSCREW_GAME_BOUNDS_FILE=/etc/opscrew/game-agent.bounds.json",
        "-e",
        `OPSCREW_GAME_BOUNDS_SHA256=${sha256(bounds)}`,
        "-e",
        "OPSCREW_GAME_AUDIT_LOG=/var/log/opscrew/game-agent.audit.jsonl",
        "-v",
        `${optDir}/bounds.json:/etc/opscrew/game-agent.bounds.json:ro`,
        "-v",
        `${optDir}/opt:/opt/t9120:ro`,
        "-v",
        `${dataDir}:/game-data:ro`,
        IMAGES.nodeAlpine.ref,
        "tail",
        "-f",
        "/dev/null",
      ]);

      runner = new Runner([
        "-e",
        "DOCKER_HOST=unix:///run/opscrew-game-docker/mc.sock",
        agentContainer,
        "node",
        "/opt/t9120/runner.mjs",
        "docker",
        "/opt/t9120/agent.mjs",
        "/opt/t9120/inspect.json",
      ]);
      const hello = await runner.next();
      expect(hello).toMatchObject({
        type: "hello",
        rcon: { protocol: "source", dialect: "minecraft-java", state: "ready" },
        controls: [
          { id: "players.list", version: 1 },
          { id: "players.kick", version: 1 },
          { id: "players.ban-permanent", version: 1 },
          { id: "bans.list", version: 1 },
          { id: "bans.remove", version: 1 },
        ],
      });
    }, 300_000);

    afterAll(async () => {
      await runner?.close();
    });

    it("reads an empty roster, refuses kicking someone gone, and reads banned-players.json", async () => {
      expect(await runner.control("players.list", 1)).toMatchObject({
        ok: true,
        receipt: "answered",
        players: [],
      });

      expect(
        await runner.control("players.kick", 1, { playerId: ABSENT_UUID, playerName: "Ghost" }),
      ).toMatchObject({
        ok: false,
        receipt: "none",
        code: "player-gone",
      });

      expect(
        await runner.control("players.ban-permanent", 1, {
          playerId: ABSENT_UUID,
          playerName: "Ghost",
        }),
      ).toMatchObject({
        ok: false,
        receipt: "none",
        code: "player-gone",
      });

      expect(await runner.control("bans.list", 1)).toMatchObject({
        ok: true,
        receipt: "answered",
        bans: [],
      });

      expect(await runner.control("bans.remove", 1, { identityId: ABSENT_UUID })).toMatchObject({
        ok: false,
        receipt: "none",
        code: "ban-gone",
      });

      // Confirm live against Mojang's Brigadier parser (1.13+) that both execute-as-UUID commands
      // with @s[type=player] parse cleanly against an offline UUID (empty reply = 0 entities matched,
      // changing nothing), while bare UUID kick, @s ban, and UUID pardon are rejected by server.jar.
      expect(
        await runner.ask({
          action: "console-command",
          command: `execute as ${ABSENT_UUID} run kick @s[type=player]`,
        }),
      ).toMatchObject({ ok: true, delivery: "rcon", receipt: "acknowledged" });

      expect(
        await runner.ask({
          action: "console-command",
          command: `execute as ${ABSENT_UUID} run ban @s[type=player]`,
        }),
      ).toMatchObject({ ok: true, delivery: "rcon", receipt: "acknowledged" });

      // Confirm neither offline-UUID command changed anything on the server.
      expect(await runner.control("players.list", 1)).toMatchObject({
        ok: true,
        receipt: "answered",
        players: [],
      });
      expect(await runner.control("bans.list", 1)).toMatchObject({
        ok: true,
        receipt: "answered",
        bans: [],
      });

      expect(await runner.control("bans.remove", 1, { identityId: ABSENT_UUID })).toMatchObject({
        ok: false,
        receipt: "none",
        code: "ban-gone",
      });

      const bareKick = await runner.ask({
        action: "console-command",
        command: `kick ${ABSENT_UUID}`,
      });
      expect(bareKick).toMatchObject({ ok: true, delivery: "rcon", receipt: "answered" });
      expect(String(bareKick.reply)).toContain("Only players may be affected");

      const bareSelfBan = await runner.ask({
        action: "console-command",
        command: `execute as ${ABSENT_UUID} run ban @s`,
      });
      expect(bareSelfBan).toMatchObject({ ok: true, delivery: "rcon", receipt: "answered" });
      expect(String(bareSelfBan.reply)).toContain("Only players may be affected");

      // In offline-mode server.jar, `pardon <uuid>` treats the UUID string as a literal username
      // instead of matching by UUID, answering "Nothing changed. The player isn't banned" (in
      // online mode it answers "That player does not exist").
      const uuidPardon = await runner.ask({
        action: "console-command",
        command: `pardon ${ABSENT_UUID}`,
      });
      expect(uuidPardon).toMatchObject({ ok: true, delivery: "rcon", receipt: "answered" });
      expect(String(uuidPardon.reply)).toMatch(
        /Nothing changed\. The player isn't banned|That player does not exist/,
      );

      // Ensure the RCON password never appears in the audit log.
      const auditText = docker([
        "exec",
        "-u",
        "0",
        agentContainer,
        "cat",
        "/var/log/opscrew/game-agent.audit.jsonl",
      ]);
      expect(auditText).not.toContain(RCON_PASSWORD);
    }, 60_000);
  },
);
