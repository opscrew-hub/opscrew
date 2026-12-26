/**
 * The game controls and RCON fragment's entry (feature 091, T9109, plan.md D6). `gen:bundle`
 * builds it into an IIFE for Node 18 (`GAME_CONTROLS_SCRIPT`) that the game agents embed only when
 * their bounds use `rcon.protocol`, `rcon.dialect` or `controls`. It sets one global,
 * `OpsCrewGameControls`, and reaches only `node:net` and `node:dgram` through `require`, which an
 * ESM host defines with `createRequire(import.meta.url)`.
 */
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { createCommandSessionAdapter, RCON_LIMITS, type RconAdapter } from "../game-rcon/adapter";
import { setArmaReforgerRcon } from "../game-rcon/arma-config";
import { berconAdapter as makeBerconAdapter } from "../game-rcon/bercon";
import {
  ARMA_REFORGER_DIALECT,
  ARMA_REFORGER_HANDLERS,
  createArmaReforgerDialect,
  type RconDialect,
} from "../game-rcon/dialects/arma-reforger";
import { COD4X_DIALECT, createCod4xDialect } from "../game-rcon/dialects/cod4x";
import type { RconDialectOptions, RconDialectSpec } from "../game-rcon/dialects/common";
import {
  createEnemyTerritoryDialect,
  createQuake2Dialect,
  createQuake3Dialect,
  createQuakeWorldDialect,
  createRtcwDialect,
  ENEMY_TERRITORY_DIALECT,
  QUAKE2_DIALECT,
  QUAKE3_DIALECT,
  QUAKEWORLD_DIALECT,
  RTCW_DIALECT,
} from "../game-rcon/dialects/id-games";
import {
  createMinecraftJavaDialect,
  MINECRAFT_JAVA_DIALECT,
} from "../game-rcon/dialects/minecraft-java";
import { createRustDialect, RUST_DIALECT } from "../game-rcon/dialects/rust";
import { sourceAdapter as makeSourceAdapter } from "../game-rcon/source";
import type { ConnectTcp, CreateUdpSocket } from "../game-rcon/transport";
import { checkControlArgs, controlParams } from "./args";
import { controlAuditEntry } from "./audit";
import {
  type ControlBounds,
  type ControlPorts,
  type ControlReply,
  type ControlRequest,
  createControlDispatcher as makeControlDispatcher,
} from "./dispatch";
import { type ControlHandler, GAME_CONTROL_HANDLERS } from "./handlers";

/**
 * Freezes `value` and everything reachable from it. An object already frozen at the top is still
 * walked, since what it holds may not be; `seen` stops cycles.
 */
function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && (typeof value === "object" || typeof value === "function")) {
    if (seen.has(value)) return value;
    seen.add(value);
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) deepFreeze(prop, seen);
  }
  return value;
}

const PROTOCOLS = deepFreeze(["source", "bercon"] as const);

const ALL_HANDLERS: Readonly<Record<string, ControlHandler>> = deepFreeze({
  ...GAME_CONTROL_HANDLERS,
  ...ARMA_REFORGER_HANDLERS,
});

const DIALECTS: Readonly<Record<string, RconDialectSpec>> = deepFreeze({
  "arma-reforger": ARMA_REFORGER_DIALECT,
  "minecraft-java": MINECRAFT_JAVA_DIALECT,
  quake3: QUAKE3_DIALECT,
  rtcw: RTCW_DIALECT,
  "enemy-territory": ENEMY_TERRITORY_DIALECT,
  quake2: QUAKE2_DIALECT,
  quakeworld: QUAKEWORLD_DIALECT,
  cod4x: COD4X_DIALECT,
  rust: RUST_DIALECT,
});

const FROZEN_RCON_LIMITS = deepFreeze({ ...RCON_LIMITS });

/** Options for {@link sourceAdapter}; defaults `connectTcp` to Node's `net.connect`. */
interface FragmentSourceOptions {
  readonly host: string;
  readonly port: number;
  readonly connectTcp?: ConnectTcp;
}

/** Options for {@link berconAdapter}; defaults `createUdpSocket` to Node's `dgram.createSocket`. */
interface FragmentBerconOptions {
  readonly host: string;
  readonly port: number;
  readonly createUdpSocket?: CreateUdpSocket;
}

/** Options for {@link createRconAdapter}. */
type FragmentRconAdapterOptions =
  | ({ readonly protocol: "source" } & FragmentSourceOptions)
  | ({ readonly protocol: "bercon" } & FragmentBerconOptions);

function sourceAdapter(options: FragmentSourceOptions): RconAdapter {
  return makeSourceAdapter({
    host: options.host,
    port: options.port,
    connectTcp: options.connectTcp ?? connect,
  });
}

function berconAdapter(options: FragmentBerconOptions): RconAdapter {
  return makeBerconAdapter({
    host: options.host,
    port: options.port,
    createUdpSocket: options.createUdpSocket ?? createSocket,
  });
}

function createRconAdapter(options: FragmentRconAdapterOptions): RconAdapter {
  if (options.protocol === "source") return sourceAdapter(options);
  if (options.protocol === "bercon") return berconAdapter(options);
  throw new Error(
    `Unsupported RCON protocol "${String((options as { protocol?: unknown }).protocol)}"; only source and bercon are built in.`,
  );
}

function createRconDialect(dialect: string, options: RconDialectOptions): RconDialect | undefined {
  switch (dialect) {
    case "arma-reforger":
      return createArmaReforgerDialect(options);
    case "minecraft-java":
      return createMinecraftJavaDialect(options);
    case "quake3":
      return createQuake3Dialect(options);
    case "rtcw":
      return createRtcwDialect(options);
    case "enemy-territory":
      return createEnemyTerritoryDialect(options);
    case "quake2":
      return createQuake2Dialect(options);
    case "quakeworld":
      return createQuakeWorldDialect(options);
    case "cod4x":
      return createCod4xDialect(options);
    case "rust":
      return createRustDialect(options);
    default:
      return undefined;
  }
}

function createControlDispatcher(
  bounds: ControlBounds,
  ports: ControlPorts,
  handlers: Readonly<Record<string, ControlHandler>> = ALL_HANDLERS,
  dialects: Readonly<Record<string, RconDialectSpec>> = DIALECTS,
): (request: ControlRequest) => Promise<ControlReply> {
  return makeControlDispatcher(bounds, ports, handlers, dialects);
}

/** What the fragment gives its host. */
interface OpsCrewGameControls {
  readonly protocols: typeof PROTOCOLS;
  readonly handlers: typeof ALL_HANDLERS;
  readonly dialects: typeof DIALECTS;
  readonly RCON_LIMITS: typeof FROZEN_RCON_LIMITS;
  readonly sourceAdapter: typeof sourceAdapter;
  readonly berconAdapter: typeof berconAdapter;
  readonly createRconAdapter: typeof createRconAdapter;
  readonly createCommandSessionAdapter: typeof createCommandSessionAdapter;
  readonly createArmaReforgerDialect: typeof createArmaReforgerDialect;
  readonly createRconDialect: typeof createRconDialect;
  readonly setArmaReforgerRcon: typeof setArmaReforgerRcon;
  readonly createControlDispatcher: typeof createControlDispatcher;
  readonly checkControlArgs: typeof checkControlArgs;
  readonly controlParams: typeof controlParams;
  readonly controlAuditEntry: typeof controlAuditEntry;
}

const api: OpsCrewGameControls = Object.freeze({
  protocols: PROTOCOLS,
  handlers: ALL_HANDLERS,
  dialects: DIALECTS,
  RCON_LIMITS: FROZEN_RCON_LIMITS,
  sourceAdapter,
  berconAdapter,
  createRconAdapter,
  createCommandSessionAdapter,
  createArmaReforgerDialect,
  createRconDialect,
  setArmaReforgerRcon,
  createControlDispatcher,
  checkControlArgs,
  controlParams,
  controlAuditEntry,
});

(globalThis as { OpsCrewGameControls?: OpsCrewGameControls }).OpsCrewGameControls = api;
