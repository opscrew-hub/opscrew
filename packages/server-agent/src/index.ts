/**
 * `@opscrew/server-agent`: OpsCrew's read-only agent on the server, which streams logs and status
 * to the dashboard (ADR 0036).
 */

export {
  type ConfigRefusal as GameConfigRefusal,
  type GameConfigField as ListedGameConfigField,
  isConfigRefusal as isGameConfigRefusal,
  MAX_CONFIG_BYTES,
} from "./game-config/adapter";
export { ADAPTERS as GAME_CONFIG_ADAPTERS } from "./game-config/edit";
export {
  type ListedValue,
  listGameConfig,
  TEXT_FORMATS as GAME_CONFIG_TEXT_FORMATS,
} from "./game-config/list";
export {
  type ControlCode,
  GAME_CONTROL_REFUSAL_CODES,
  MODERATION_REFUSAL_CODES,
  type ModerationRefusalCode,
} from "./game-controls/dispatch";
export { GAME_CONTROL_HANDLERS } from "./game-controls/handlers";
export type { A2sInfo } from "./game-query/a2s";
export {
  type A2sInfoResult,
  type CreateQuerySocket,
  type QueryA2sInfoOptions,
  type QuerySocket,
  queryA2sInfo,
} from "./game-query/exchange";
export { GAME_QUERY_PROTOCOLS_SPOKEN } from "./game-query/reuse";
export { type GameQuerySample, GameQuerySampleSchema } from "./game-query/schema";
export { ARK_DIALECT } from "./game-rcon/dialects/ark";
export {
  ARMA_REFORGER_DIALECT,
  ARMA_REFORGER_HANDLERS,
} from "./game-rcon/dialects/arma-reforger";
export { BATTLEYE_DIALECT } from "./game-rcon/dialects/battleye";
export { COD4X_DIALECT } from "./game-rcon/dialects/cod4x";
export { CONAN_DIALECT } from "./game-rcon/dialects/conan";
export { CS2_DIALECT } from "./game-rcon/dialects/cs2";
export { FACTORIO_DIALECT } from "./game-rcon/dialects/factorio";
export { GOLDSRC_DIALECT } from "./game-rcon/dialects/goldsrc";
export {
  ENEMY_TERRITORY_DIALECT,
  QUAKE2_DIALECT,
  QUAKE3_DIALECT,
  QUAKEWORLD_DIALECT,
  RTCW_DIALECT,
} from "./game-rcon/dialects/id-games";
export { MINECRAFT_JAVA_DIALECT } from "./game-rcon/dialects/minecraft-java";
export { PALWORLD_DIALECT } from "./game-rcon/dialects/palworld";
export { RUST_DIALECT } from "./game-rcon/dialects/rust";
export { SANDSTORM_DIALECT } from "./game-rcon/dialects/sandstorm";
export { SEVEN_DAYS_DIALECT } from "./game-rcon/dialects/seven-days";
export { SOURCE_ENGINE_DIALECT } from "./game-rcon/dialects/source-engine";
export { SQUAD_DIALECT } from "./game-rcon/dialects/squad";
export { ZOMBOID_DIALECT } from "./game-rcon/dialects/zomboid";
export { AGENT_SCRIPT } from "./generated/bundle";
export { ENCRYPTED_READER_SCRIPT } from "./generated/encrypted-reader";
export { GAME_CONFIG_SCRIPT } from "./generated/game-config";
export { GAME_CONTROLS_SCRIPT } from "./generated/game-controls";
export { GAME_QUERY_SCRIPT } from "./generated/game-query";
export { GAME_RCON_SCRIPT } from "./generated/game-rcon";
export { GAME_RCON_DIALECT_SCRIPTS } from "./generated/game-rcon-dialects";
export { VERIFIER_SCRIPT } from "./generated/verifier";
export { AGENT_VERSION } from "./generated/version";
export {
  type AgentMessage,
  AgentMessageSchema,
  type DashboardMessage,
  DashboardMessageSchema,
  ERROR_CODES,
  type ErrorCode,
  type ErrorMessage,
  LIMITS,
  type ParsedDashboardMessage,
  PROTOCOL_VERSION,
  parseDashboardMessage,
  protocolJsonSchema,
} from "./protocol";
export { VERIFIER_KEYS_DIR } from "./verifier/keys";
export { signLink } from "./verifier/sign";
