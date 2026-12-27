import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  buildGameControlsScript,
  buildGameDialectScripts,
  DIALECT_BUNDLES,
} from "../scripts/gen-bundle";
import { GAME_CONTROL_HANDLERS } from "./game-controls/handlers";
import { PLAYERS_THREE } from "./game-rcon/__fixtures__/arma-reforger/answers";
import { ARMA_REFORGER_HANDLERS } from "./game-rcon/dialects/arma-reforger";
import { GAME_CONTROLS_SCRIPT } from "./generated/game-controls";
import { GAME_RCON_DIALECT_SCRIPTS } from "./generated/game-rcon-dialects";

const ALLOWED_BUILTINS = new Set(["node:net", "node:dgram", "node:crypto", "node:buffer"]);
const EXPECTED_BUILTINS = ["node:dgram", "node:net"];
const PASSWORD = fakeSecret("generic-password", "game-controls-bundle").replace("-", "");
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");

/** Unique code/data markers per dialect so cross-contamination fails loudly (T9138). */
const DIALECT_MARKERS: Readonly<Record<string, readonly string[]>> = {
  "arma-reforger": ["armarserver_config.json", "setArmaReforgerRcon", "ARMA_REFORGER_DIALECT"],
  "minecraft-java": ["banned-players.json", "MINECRAFT_JAVA_DIALECT", "execute as "],
  quake3: ["q3server", "QUAKE3_DIALECT"],
  rtcw: ["rtcwserver", "RTCW_DIALECT", "parseIortcwStatus"],
  "enemy-territory": ["etlserver", "ENEMY_TERRITORY_DIALECT", "parseEnemyTerritoryStatus"],
  quake2: ["q2server", "QUAKE2_DIALECT", "parseQuake2Status"],
  quakeworld: ["qwserver", "QUAKEWORLD_DIALECT", "parseQuakeWorldStatus"],
  cod4x: ["cod4server", "COD4X_DIALECT", "cod4xSteam3To64"],
  rust: ["rustserver", "RUST_DIALECT", "parseRustPlayers"],
  "source-engine": ["SOURCE_ENGINE_DIALECT", "parseSourceEngineStatus", "parseSourceEngineListId"],
  cs2: ["CS2_DIALECT", "parseCs2Status", "isCs2StatusComplete"],
  squad: ["SQUAD_DIALECT", "parseSquadPlayers", "isSquadListComplete"],
  ark: ["ARK_DIALECT", "parseArkPlayers", "BanPlayer "],
  sandstorm: ["SANDSTORM_DIALECT", "parseSandstormPlayers", "Insurgency/Config/Server/Bans.json"],
  factorio: ["FACTORIO_DIALECT", "parseFactorioPlayers", "server-banlist.json"],
  zomboid: ["ZOMBOID_DIALECT", "parseZomboidPlayers", "kickuser "],
  goldsrc: ["GOLDSRC_DIALECT", "parseGoldSrcStatus", "parseGoldSrcListId"],
  battleye: ["BATTLEYE_DIALECT", "parseBattlEyePlayers", "parseBattlEyeBans"],
  conan: ["CONAN_DIALECT", "parseConanPlayers", "kickplayer platformid"],
  palworld: ["PALWORLD_DIALECT", "parsePalworldPlayers", "ShowPlayers"],
  "seven-days": ["SEVEN_DAYS_DIALECT", "parseSevenDaysPlayers", "Total of "],
};

/**
 * An ESM host like the game agents: gives the fragments `require` through `createRequire`, embeds
 * `GAME_CONTROLS_SCRIPT` first (verifying it starts with zero dialects and passes a Source command
 * round trip on its own), then embeds `GAME_RCON_DIALECT_SCRIPTS["arma-reforger"]` (verifying
 * registration, deep immutability, duplicate-registration refusal, and a BERCon `players.kick`
 * round trip).
 */
function hostScript(): string {
  const armaDialect = GAME_RCON_DIALECT_SCRIPTS["arma-reforger"];
  if (armaDialect === undefined) throw new Error("Missing arma-reforger dialect fragment.");
  return [
    'import { createRequire } from "node:module";',
    'import { createSocket } from "node:dgram";',
    'import { createServer } from "node:net";',
    'import { crc32 } from "node:zlib";',
    "const require = createRequire(import.meta.url);",
    "const before = new Set(Object.getOwnPropertyNames(globalThis));",
    GAME_CONTROLS_SCRIPT,
    "const added = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name));",
    "const api = globalThis.OpsCrewGameControls;",
    "const beforeDialect = {",
    "  dialects: Object.keys(api.dialects),",
    "  hasModerationHandler: Object.hasOwn(api.handlers, 'players.kick'),",
    "};",
    `const LOOPBACK = ${JSON.stringify(LOOPBACK)};`,
    `const PASSWORD = ${JSON.stringify(PASSWORD)};`,
    `const ROSTER = ${JSON.stringify(PLAYERS_THREE)};`,
    "",
    "// 1. Fake Source server + command round trip works with zero dialects loaded.",
    "function srcPacket(id, type, body) {",
    "  const text = Buffer.from(body, 'utf8');",
    "  const out = Buffer.alloc(14 + text.length);",
    "  out.writeInt32LE(10 + text.length, 0);",
    "  out.writeInt32LE(id, 4);",
    "  out.writeInt32LE(type, 8);",
    "  text.copy(out, 12);",
    "  return out;",
    "}",
    "const sourceSeen = [];",
    "const tcp = createServer((socket) => {",
    "  let buf = Buffer.alloc(0);",
    "  socket.on('data', (chunk) => {",
    "    buf = Buffer.concat([buf, chunk]);",
    "    while (buf.length >= 4) {",
    "      const size = buf.readInt32LE(0);",
    "      if (buf.length < 4 + size) break;",
    "      const id = buf.readInt32LE(4);",
    "      const type = buf.readInt32LE(8);",
    "      const body = buf.toString('utf8', 12, 4 + size - 2);",
    "      buf = buf.subarray(4 + size);",
    "      sourceSeen.push({ id, type, body: type === 3 ? '<redacted>' : body });",
    "      if (type === 3) {",
    "        const okId = body === PASSWORD ? id : -1;",
    "        socket.write(Buffer.concat([srcPacket(id, 0, ''), srcPacket(okId, 2, '')]));",
    "      } else if (type === 2) {",
    "        socket.write(srcPacket(id, 0, 'hostname: Fixture Server'));",
    "      }",
    "    }",
    "  });",
    "});",
    "await new Promise((resolve) => tcp.listen(0, LOOPBACK, resolve));",
    "const sourcePort = tcp.address().port;",
    "const source = api.createRconAdapter({ protocol: 'source', host: LOOPBACK, port: sourcePort });",
    "const sourceResults = await source.runSession([{ command: 'status' }], { password: PASSWORD });",
    "await new Promise((resolve) => tcp.close(() => resolve()));",
    "",
    "// Load the single arma-reforger dialect fragment right after GAME_CONTROLS_SCRIPT.",
    armaDialect,
    "const addedAfterDialect = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name));",
    "const afterDialect = {",
    "  dialects: Object.keys(api.dialects),",
    "  hasModerationHandler: Object.hasOwn(api.handlers, 'players.kick'),",
    "};",
    "let duplicateRejected = false;",
    "try { api.registerDialect('arma-reforger', { spec: api.dialects['arma-reforger'], create: () => { throw new Error('unused'); } }); } catch { duplicateRejected = true; }",
    "",
    "// Verify deep-freeze on handlers, dialects, protocols and RCON_LIMITS in strict mode.",
    "function throwsTypeError(fn) {",
    "  try { fn(); return false; } catch (err) { return err instanceof TypeError; }",
    "}",
    "const frozenChecks = {",
    "  handlerParam: throwsTypeError(() => { api.handlers['players.kick'].params.playerId.max = 1; }),",
    "  dialectPermission: throwsTypeError(() => { api.dialects['arma-reforger'].handlers['players.list'].permission = 'admin'; }),",
    "  dialectUnsupported: throwsTypeError(() => { api.dialects['arma-reforger'].unsupported.push('x'); }),",
    "  rconLimits: throwsTypeError(() => { api.RCON_LIMITS.maxSteps = 99; }),",
    "  protocols: throwsTypeError(() => { api.protocols.push('x'); }),",
    "  everyHandlerParam: Object.values(api.handlers).every((h) => Object.isFrozen(h) && Object.isFrozen(h.params) && Object.values(h.params).every((p) => Object.isFrozen(p))),",
    "};",
    "",
    "// Independent BERCon framing for the fake UDP server.",
    "function beFrame(...parts) {",
    "  const body = Buffer.concat(parts.map((p) => typeof p === 'number' ? Buffer.of(p) : Buffer.from(p, 'utf8')));",
    "  const out = Buffer.alloc(7 + body.length);",
    "  out.write('BE', 0, 'latin1');",
    "  out[6] = 0xff;",
    "  body.copy(out, 7);",
    "  out.writeUInt32LE(crc32(out.subarray(6)), 2);",
    "  return out;",
    "}",
    "function readBe(buf) {",
    "  const valid = buf.length >= 8 && buf[0] === 0x42 && buf[1] === 0x45 && buf[6] === 0xff && buf.readUInt32LE(2) === crc32(buf.subarray(6));",
    "  if (!valid) return { valid: false, kind: 'other', body: '' };",
    "  const type = buf[7];",
    "  if (type === 0x00) return { valid: true, kind: 'login', body: buf.toString('utf8', 8) };",
    "  if (type === 0x01) {",
    "    const seq = buf[8];",
    "    const body = buf.toString('utf8', 9);",
    "    return { valid: true, kind: body === '@logout' ? 'logout' : 'command', seq, body };",
    "  }",
    "  return { valid: true, kind: 'other', body: '' };",
    "}",
    "",
    "// 2. Fake BERCon server + players.kick round trip through createControlDispatcher.",
    "const berconSeen = [];",
    "let resolveLogout;",
    "const logoutSeen = new Promise((resolve) => { resolveLogout = resolve; });",
    "const udp = createSocket('udp4');",
    "udp.on('message', (msg, rinfo) => {",
    "  const d = readBe(msg);",
    "  berconSeen.push({ valid: d.valid, kind: d.kind, seq: d.seq, body: d.kind === 'login' ? '<redacted>' : d.body });",
    "  if (d.kind === 'login') {",
    "    const ok = d.body === PASSWORD ? 0x01 : 0x00;",
    "    udp.send(beFrame(0x00, ok), rinfo.port, rinfo.address);",
    "  } else if (d.kind === 'command') {",
    "    if (d.body === '#players') udp.send(beFrame(0x01, d.seq, ROSTER), rinfo.port, rinfo.address);",
    "    else udp.send(beFrame(0x01, d.seq), rinfo.port, rinfo.address);",
    "  } else if (d.kind === 'logout') {",
    "    resolveLogout();",
    "  }",
    "});",
    "await new Promise((resolve) => udp.bind(0, LOOPBACK, resolve));",
    "const berconPort = udp.address().port;",
    "const bercon = api.createRconAdapter({ protocol: 'bercon', host: LOOPBACK, port: berconPort });",
    "const dialect = api.createRconDialect('arma-reforger', {",
    "  adapter: bercon,",
    "  redact: (text) => text.replaceAll(PASSWORD, '[redacted]'),",
    "});",
    "const audits = [];",
    "const dispatch = api.createControlDispatcher(",
    "  {",
    "    allowedActions: ['status'],",
    "    controls: [{ id: 'players.kick', version: 1, handler: 'players.kick' }],",
    "  },",
    "  {",
    "    withinRateLimit: () => true,",
    "    hostBusy: () => false,",
    "    runAction: async () => ({ ok: true }),",
    "    rcon: {",
    "      state: () => 'ready',",
    "      supports: (h) => dialect.supports(h),",
    "      gameRunning: async () => true,",
    "      run: (h, args) => dialect.run(h, args, { password: PASSWORD }),",
    "    },",
    "    audit: (entry) => audits.push(entry),",
    "  },",
    ");",
    "const kickReply = await dispatch({",
    "  requestId: 'kick-1',",
    "  controlId: 'players.kick',",
    "  controlVersion: 1,",
    "  args: { playerId: 17, playerName: 'Player Bravo' },",
    "});",
    "await logoutSeen;",
    "await new Promise((resolve) => udp.close(() => resolve()));",
    "",
    "process.stdout.write(JSON.stringify({ added, addedAfterDialect, beforeDialect, afterDialect, duplicateRejected, frozenChecks, protocols: api.protocols, berconSeen, kickReply, audits, sourceSeen, sourceResults }));",
  ].join("\n");
}

interface HostRun {
  added: string[];
  addedAfterDialect: string[];
  beforeDialect: { dialects: string[]; hasModerationHandler: boolean };
  afterDialect: { dialects: string[]; hasModerationHandler: boolean };
  duplicateRejected: boolean;
  frozenChecks: Record<string, boolean>;
  protocols: string[];
  berconSeen: { valid: boolean; kind: string; seq?: number; body: string }[];
  kickReply: Record<string, unknown>;
  audits: Record<string, unknown>[];
  sourceSeen: { id: number; type: number; body: string }[];
  sourceResults: { receipt: string; answer?: string }[];
}

async function runFragment(): Promise<HostRun> {
  const dir = await tempDir("opscrew-game-controls-bundle-");
  const script = join(dir, "host.mjs");
  await writeFile(script, hostScript(), "utf8");
  const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const run = spawnSync(process.execPath, [script], {
    env: system,
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  expect(run.stdout).not.toContain(PASSWORD);
  return JSON.parse(run.stdout) as HostRun;
}

describe("the game controls fragment (dialect-free, T9138)", () => {
  it("is the committed one: run gen:bundle after changing game controls or RCON", async () => {
    expect(GAME_CONTROLS_SCRIPT).toBe(await buildGameControlsScript());
  }, 30_000);

  it("says how it is made, that it is for Node 18, and names its exact Node built-ins", () => {
    const header = GAME_CONTROLS_SCRIPT.split("\n").slice(0, 4).join("\n");
    expect(header).toContain("src/game-controls/main.ts");
    expect(header).toContain("Node 18");
    expect(header).toContain("node:net");
    expect(header).toContain("node:dgram");
    expect(header).toContain("pnpm --filter @opscrew/server-agent gen:bundle");
  });

  it("is one IIFE that sets only OpsCrewGameControls", () => {
    const code = GAME_CONTROLS_SCRIPT.split("\n")
      .filter((line) => !line.startsWith("//") && line.trim() !== "")
      .join("\n");
    expect(code).toMatch(/^\(\(\) => \{\n"use strict";\n/);
    expect(code).toMatch(/\}\)\(\);$/);
    expect(GAME_CONTROLS_SCRIPT).toContain("globalThis.OpsCrewGameControls =");
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/^\s*(?:import|export)\b/m);
  });

  it("requires only its exact Node built-ins (within node:net, node:dgram, node:crypto, node:buffer), with no eval, Function or dynamic import", () => {
    const specifiers = [
      ...GAME_CONTROLS_SCRIPT.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1] ?? "");
    expect(specifiers.filter((specifier) => !ALLOWED_BUILTINS.has(specifier))).toEqual([]);
    expect([...new Set(specifiers)].sort()).toEqual(EXPECTED_BUILTINS);
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/\brequire\(\s*[^"'\s]/);
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/Dynamic require of/);
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/\beval\b/);
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/(?<![\w$.])Function\s*\(/);
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/\bimport\s*\(/);
  });

  it("keeps ARMA_REFORGER_HANDLERS and GAME_CONTROL_HANDLERS disjoint (or deep-equal on any overlap)", () => {
    for (const [key, dialectHandler] of Object.entries(ARMA_REFORGER_HANDLERS)) {
      if (Object.hasOwn(GAME_CONTROL_HANDLERS, key)) {
        expect(dialectHandler).toEqual(
          GAME_CONTROL_HANDLERS[key as keyof typeof GAME_CONTROL_HANDLERS],
        );
      }
    }
  });

  it("carries no dialect code, holds no zod, and stays under 48 KiB", () => {
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/zod/i);
    expect(Buffer.byteLength(GAME_CONTROLS_SCRIPT, "utf8")).toBeLessThan(48 * 1024);
    for (const [dialect, markers] of Object.entries(DIALECT_MARKERS)) {
      for (const marker of markers) {
        expect(GAME_CONTROLS_SCRIPT, `${dialect}:${marker}`).not.toContain(marker);
      }
    }
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = GAME_CONTROLS_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });

  it("run under Node, starts dialect-free, passes Source command round trip, then loads arma-reforger and passes BERCon players.kick", async () => {
    const {
      added,
      addedAfterDialect,
      beforeDialect,
      afterDialect,
      duplicateRejected,
      frozenChecks,
      protocols,
      berconSeen,
      kickReply,
      audits,
      sourceSeen,
      sourceResults,
    } = await runFragment();

    expect(added).toEqual(["OpsCrewGameControls"]);
    expect(addedAfterDialect).toEqual(["OpsCrewGameControls"]);
    expect(beforeDialect).toEqual({ dialects: [], hasModerationHandler: false });
    expect(afterDialect).toEqual({ dialects: ["arma-reforger"], hasModerationHandler: true });
    expect(duplicateRejected).toBe(true);
    expect(frozenChecks).toEqual({
      handlerParam: true,
      dialectPermission: true,
      dialectUnsupported: true,
      rconLimits: true,
      protocols: true,
      everyHandlerParam: true,
    });
    expect(protocols).toEqual(["source", "bercon"]);

    expect(berconSeen).toEqual([
      { valid: true, kind: "login", body: "<redacted>" },
      { valid: true, kind: "command", seq: 0, body: "#players" },
      { valid: true, kind: "command", seq: 1, body: "#kick 17" },
      { valid: true, kind: "logout", seq: 2, body: "@logout" },
    ]);
    expect(kickReply).toEqual({
      ok: true,
      requestId: "kick-1",
      controlId: "players.kick",
      controlVersion: 1,
      receipt: "acknowledged",
      note: "The game took the command without saying what it did; read the roster to confirm.",
    });
    const kick = {
      requestId: "kick-1",
      action: "control",
      controlId: "players.kick",
      controlVersion: 1,
      handler: "players.kick",
      args: { playerId: 17, playerName: { length: 12 } },
    };
    expect(audits).toEqual([
      { ...kick, outcome: "requested" },
      { ...kick, outcome: "ok", receipt: "acknowledged" },
    ]);
    expect(JSON.stringify(audits)).not.toContain("Player Bravo");

    expect(sourceSeen).toEqual([
      { id: 1, type: 3, body: "<redacted>" },
      { id: 2, type: 2, body: "status" },
    ]);
    expect(sourceResults).toEqual([{ receipt: "answered", answer: "hostname: Fixture Server" }]);
  }, 30_000);
});

describe("the per-dialect RCON fragments (T9138)", () => {
  it("are the committed ones: run gen:bundle after changing any dialect", async () => {
    expect(GAME_RCON_DIALECT_SCRIPTS).toEqual(await buildGameDialectScripts());
    expect(Object.keys(GAME_RCON_DIALECT_SCRIPTS)).toEqual(DIALECT_BUNDLES.map((b) => b.id));
    expect(Object.keys(DIALECT_MARKERS).sort()).toEqual(
      Object.keys(GAME_RCON_DIALECT_SCRIPTS).sort(),
    );
  }, 30_000);

  it("each dialect fragment is a safe IIFE with only allowed built-ins, no secrets, bounded size, and zero other-dialect code", () => {
    for (const [id, script] of Object.entries(GAME_RCON_DIALECT_SCRIPTS)) {
      const code = script
        .split("\n")
        .filter((line) => !line.startsWith("//") && line.trim() !== "")
        .join("\n");
      expect(code, id).toMatch(/^\(\(\) => \{\n"use strict";\n/);
      expect(code, id).toMatch(/\}\)\(\);$/);
      expect(script, id).toContain(`registerDialect(${JSON.stringify(id)},`);
      expect(script, id).not.toMatch(/^\s*(?:import|export)\b/m);
      expect(script, id).not.toMatch(/zod/i);

      const specifiers = [...script.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(
        (match) => match[1] ?? "",
      );
      expect(
        specifiers.filter((specifier) => !ALLOWED_BUILTINS.has(specifier)),
        id,
      ).toEqual([]);
      expect(script, id).not.toMatch(/\brequire\(\s*[^"'\s]/);
      expect(script, id).not.toMatch(/Dynamic require of/);
      expect(script, id).not.toMatch(/\beval\b/);
      expect(script, id).not.toMatch(/(?<![\w$.])Function\s*\(/);
      expect(script, id).not.toMatch(/\bimport\s*\(/);

      // Arma Reforger embeds jsonc-parser for its native config sync (~61.5 KiB); every other
      // dialect stays well under 40 KiB (measured 9.5 - 23.4 KiB, plan.md D11).
      const maxBytes = id === "arma-reforger" ? 80 * 1024 : 40 * 1024;
      expect(Buffer.byteLength(script, "utf8"), id).toBeLessThan(maxBytes);

      for (const [secretId, pattern] of Object.entries(TOKEN_PATTERNS)) {
        const found = script.match(new RegExp(pattern.source, pattern.flags));
        expect(found, `${id}:${secretId}`).toBeNull();
      }

      // Contains none of any other dialect's code or markers.
      for (const [other, markers] of Object.entries(DIALECT_MARKERS)) {
        if (other === id) continue;
        for (const marker of markers) {
          expect(script, `${id} must not contain ${other}:${marker}`).not.toContain(marker);
        }
      }
    }
  });

  it("refuses to load a dialect fragment before OpsCrewGameControls is defined", async () => {
    const dir = await tempDir("opscrew-dialect-order-");
    const script = join(dir, "bad-order.mjs");
    const rustDialect = GAME_RCON_DIALECT_SCRIPTS.rust;
    if (rustDialect === undefined) throw new Error("Missing rust dialect fragment.");
    await writeFile(script, rustDialect, "utf8");
    const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
    const run = spawnSync(process.execPath, [script], {
      env: system,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("OpsCrewGameControls must be loaded before a dialect fragment");
  });
});
