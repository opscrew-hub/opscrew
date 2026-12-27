/**
 * The game controls and RCON fragment's entry (feature 091, T9109, T9138; plan.md D6, D11).
 * `gen:bundle` builds this into a dialect-free IIFE for Node 18 (`GAME_CONTROLS_SCRIPT`) that the
 * game agents embed only when their bounds use `rcon.protocol`, `rcon.dialect` or `controls`. It
 * sets one global, `OpsCrewGameControls`, and reaches only `node:net` and `node:dgram` through
 * `require`, which an ESM host defines with `createRequire(import.meta.url)`.
 *
 * Per-dialect fragments (`GAME_RCON_DIALECT_SCRIPTS[dialect]`) run right after this fragment when
 * a plan names a dialect and register themselves via `OpsCrewGameControls.registerDialect`, so
 * every agent carries only its own game's dialect (and none at all without one).
 */
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { GAME_RCON_PROTOCOLS } from "@opscrew/contracts";
import { createCommandSessionAdapter, RCON_LIMITS, type RconAdapter } from "../game-rcon/adapter";
import { berconAdapter as makeBerconAdapter } from "../game-rcon/bercon";
import type {
  DialectRconConfigPatch,
  DialectRconConfigSettings,
  RconDialect,
  RconDialectOptions,
  RconDialectSpec,
  SetDialectRconConfig,
} from "../game-rcon/dialects/common";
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

const PROTOCOLS = deepFreeze([...GAME_RCON_PROTOCOLS] as const);

interface DialectEntry {
  readonly spec: RconDialectSpec;
  readonly create: (options: RconDialectOptions) => RconDialect;
  readonly setConfig?: SetDialectRconConfig;
}

type RegisteredHandler = ControlHandler & { readonly moderation?: true };

const dialectRegistry: Record<string, DialectEntry> = Object.create(null);
let registeredDialects: Readonly<Record<string, RconDialectSpec>> = deepFreeze({});
let registeredHandlers: Readonly<Record<string, RegisteredHandler>> = deepFreeze({
  ...GAME_CONTROL_HANDLERS,
});

function registerDialect(id: string, entry: DialectEntry): void {
  if (Object.hasOwn(dialectRegistry, id)) {
    throw new Error(`RCON dialect "${id}" is already registered.`);
  }
  const frozenEntry = deepFreeze(entry);
  dialectRegistry[id] = frozenEntry;
  registeredDialects = deepFreeze({ ...registeredDialects, [id]: frozenEntry.spec });
  const nextHandlers: Record<string, RegisteredHandler> = { ...registeredHandlers };
  for (const [handlerId, handler] of Object.entries(frozenEntry.spec.handlers)) {
    if (!Object.hasOwn(nextHandlers, handlerId)) {
      nextHandlers[handlerId] = { moderation: true, params: handler.params };
    }
  }
  registeredHandlers = deepFreeze(nextHandlers);
}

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
  return Object.hasOwn(dialectRegistry, dialect)
    ? dialectRegistry[dialect]?.create(options)
    : undefined;
}

function setDialectRconConfig(
  dialect: string,
  bytes: Uint8Array,
  settings: DialectRconConfigSettings | "off",
): DialectRconConfigPatch {
  const writer = Object.hasOwn(dialectRegistry, dialect)
    ? dialectRegistry[dialect]?.setConfig
    : undefined;
  return writer === undefined ? undefined : writer(bytes, settings);
}

function createControlDispatcher(
  bounds: ControlBounds,
  ports: ControlPorts,
  handlers: Readonly<Record<string, ControlHandler>> = registeredHandlers,
  dialects: Readonly<Record<string, RconDialectSpec>> = registeredDialects,
): (request: ControlRequest) => Promise<ControlReply> {
  return makeControlDispatcher(bounds, ports, handlers, dialects);
}

/** What the fragment gives its host. */
interface OpsCrewGameControls {
  readonly protocols: typeof PROTOCOLS;
  readonly handlers: Readonly<Record<string, RegisteredHandler>>;
  readonly dialects: Readonly<Record<string, RconDialectSpec>>;
  readonly RCON_LIMITS: typeof FROZEN_RCON_LIMITS;
  readonly registerDialect: typeof registerDialect;
  readonly sourceAdapter: typeof sourceAdapter;
  readonly berconAdapter: typeof berconAdapter;
  readonly createRconAdapter: typeof createRconAdapter;
  readonly createCommandSessionAdapter: typeof createCommandSessionAdapter;
  readonly createRconDialect: typeof createRconDialect;
  readonly setDialectRconConfig: typeof setDialectRconConfig;
  readonly createControlDispatcher: typeof createControlDispatcher;
  readonly checkControlArgs: typeof checkControlArgs;
  readonly controlParams: typeof controlParams;
  readonly controlAuditEntry: typeof controlAuditEntry;
}

const api: OpsCrewGameControls = Object.freeze({
  protocols: PROTOCOLS,
  get handlers() {
    return registeredHandlers;
  },
  get dialects() {
    return registeredDialects;
  },
  RCON_LIMITS: FROZEN_RCON_LIMITS,
  registerDialect,
  sourceAdapter,
  berconAdapter,
  createRconAdapter,
  createCommandSessionAdapter,
  createRconDialect,
  setDialectRconConfig,
  createControlDispatcher,
  checkControlArgs,
  controlParams,
  controlAuditEntry,
});

(globalThis as { OpsCrewGameControls?: OpsCrewGameControls }).OpsCrewGameControls = api;
