/**
 * The game config fragment's entry (plan.md D6). `gen:bundle` builds it into an IIFE for Node 18
 * (`GAME_CONFIG_SCRIPT`) that the game agents embed only when their bounds have a typed entry. It
 * sets one global, `OpsCrewGameConfig`, and reaches Node's built-ins through `require`, which an
 * ESM host gives it with `createRequire(import.meta.url)`.
 */
import {
  createGameConfigEditor,
  isHomeConfigPath,
  isTypedConfigRequest,
  nodeConfigFiles,
} from "./edit";

/** What the fragment gives its host. */
interface OpsCrewGameConfig {
  readonly createGameConfigEditor: typeof createGameConfigEditor;
  readonly isHomeConfigPath: typeof isHomeConfigPath;
  readonly isTypedConfigRequest: typeof isTypedConfigRequest;
  readonly nodeConfigFiles: typeof nodeConfigFiles;
}

const api: OpsCrewGameConfig = Object.freeze({
  createGameConfigEditor,
  isHomeConfigPath,
  isTypedConfigRequest,
  nodeConfigFiles,
});

(globalThis as { OpsCrewGameConfig?: OpsCrewGameConfig }).OpsCrewGameConfig = api;
