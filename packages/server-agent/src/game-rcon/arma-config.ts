/**
 * RCON's settings in Arma Reforger's own config file (feature 091, spec FR-9113, plan.md D3): sets
 * exactly the four `/rcon` fields through feature 089's JSON adapter, so every other byte stays.
 * Works on bytes alone: the game user's helper reads and writes the file. No Node built-in imports:
 * this is bundled into the agents' fragment.
 */
import { type FieldValue, type GameConfigField, isConfigRefusal } from "../game-config/adapter";
import { jsonAdapter } from "../game-config/json";

/** The four fields OpsCrew writes; the address, the port and the permission come from the bounds. */
export interface ArmaReforgerRconSettings {
  readonly address: string;
  readonly port: number;
  readonly password: string;
  readonly permission: "monitor" | "admin";
}

/** The config with RCON's settings in it; `undefined` when the file can't take them safely. */
export type ArmaReforgerConfigPatch =
  | { readonly changed: boolean; readonly bytes: Uint8Array }
  | undefined;

const PASSWORD_FIELD: GameConfigField = {
  pointer: "/rcon/password",
  type: "string",
  maxLength: 128,
  access: "read-write",
};

const FIELDS: readonly GameConfigField[] = [
  { pointer: "/rcon/address", type: "string", maxLength: 64, access: "read-write" },
  { pointer: "/rcon/port", type: "integer", min: 1, max: 65535, access: "read-write" },
  PASSWORD_FIELD,
  { pointer: "/rcon/permission", type: "string", maxLength: 16, access: "read-write" },
];

/**
 * Sets RCON's four fields in the config's `bytes`, or with `off` empties a password that is there,
 * which keeps RCON off from the game's next start. `undefined` for a file that isn't strict JSON,
 * has no `rcon` object, or names one of the fields twice: nothing is guessed.
 */
export function setArmaReforgerRcon(
  bytes: Uint8Array,
  settings: ArmaReforgerRconSettings | "off",
): ArmaReforgerConfigPatch {
  const doc = jsonAdapter.parse(bytes);
  if (isConfigRefusal(doc)) return undefined;
  let set: ReadonlyMap<string, FieldValue>;
  if (settings === "off") {
    const [password] = jsonAdapter.read(doc, [PASSWORD_FIELD]);
    if (password?.state === "ambiguous") return undefined;
    if (password?.state !== "set" || password.value === "") return { changed: false, bytes };
    set = new Map([[PASSWORD_FIELD.pointer, ""]]);
  } else {
    set = new Map<string, FieldValue>([
      ["/rcon/address", settings.address],
      ["/rcon/port", settings.port],
      ["/rcon/password", settings.password],
      ["/rcon/permission", settings.permission],
    ]);
  }
  const patched = jsonAdapter.patch(doc, set, FIELDS);
  if (isConfigRefusal(patched)) return undefined;
  return {
    changed: Buffer.compare(Buffer.from(bytes), Buffer.from(patched)) !== 0,
    bytes: patched,
  };
}
