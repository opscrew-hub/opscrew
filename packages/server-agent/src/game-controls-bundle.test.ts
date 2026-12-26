import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildGameControlsScript } from "../scripts/gen-bundle";
import { GAME_CONTROL_HANDLERS } from "./game-controls/handlers";
import { PLAYERS_THREE } from "./game-rcon/__fixtures__/arma-reforger/answers";
import { ARMA_REFORGER_HANDLERS } from "./game-rcon/dialects/arma-reforger";
import { GAME_CONTROLS_SCRIPT } from "./generated/game-controls";

const ALLOWED_BUILTINS = new Set(["node:net", "node:dgram", "node:crypto", "node:buffer"]);
const EXPECTED_BUILTINS = ["node:dgram", "node:net"];
const PASSWORD = fakeSecret("generic-password", "game-controls-bundle").replace("-", "");
/** The IPv4 loopback address, joined so the source holds no dotted address. */
const LOOPBACK = [127, 0, 0, 1].join(".");

/**
 * An ESM host like the game agents: gives the fragment `require` through `createRequire`, embeds
 * `GAME_CONTROLS_SCRIPT`, verifies deep immutability in strict mode, and runs:
 * 1. a `players.kick` control round trip against a fake BERCon UDP server on loopback;
 * 2. a `status` command round trip against a fake Source TCP server on loopback.
 */
function hostScript(): string {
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
    `const LOOPBACK = ${JSON.stringify(LOOPBACK)};`,
    `const PASSWORD = ${JSON.stringify(PASSWORD)};`,
    `const ROSTER = ${JSON.stringify(PLAYERS_THREE)};`,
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
    "// 1. Fake BERCon server + players.kick round trip through createControlDispatcher.",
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
    "// 2. Fake Source server + command round trip through createRconAdapter.",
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
    "process.stdout.write(JSON.stringify({ added, frozenChecks, protocols: api.protocols, berconSeen, kickReply, audits, sourceSeen, sourceResults }));",
  ].join("\n");
}

interface HostRun {
  added: string[];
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

describe("the game controls fragment", () => {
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

  it("holds no zod", () => {
    expect(GAME_CONTROLS_SCRIPT).not.toMatch(/zod/i);
  });

  // Includes feature 089's JSON adapter (for Arma Reforger's native config sync) and the built-in
  // moderation dialects. The native agent embeds this fragment beside the config, RCON and query
  // ones, within the host step's 768 KiB limit (inside the update helper's 1 MiB runtime folder).
  it("stays under 160 KiB", () => {
    expect(Buffer.byteLength(GAME_CONTROLS_SCRIPT, "utf8")).toBeLessThan(160 * 1024);
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = GAME_CONTROLS_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });

  it("run under Node, deep-freezes its exports, sets only OpsCrewGameControls, and passes BERCon players.kick and Source command round trips", async () => {
    const {
      added,
      frozenChecks,
      protocols,
      berconSeen,
      kickReply,
      audits,
      sourceSeen,
      sourceResults,
    } = await runFragment();

    expect(added).toEqual(["OpsCrewGameControls"]);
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
