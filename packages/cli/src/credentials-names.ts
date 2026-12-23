import { CREDENTIAL_VARIABLES } from "./mcp-clients/entry";

/** Settings among {@link CREDENTIAL_VARIABLES} that aren't tokens, so the credentials file never holds them. */
const SETTINGS = ["OPSCREW_HOME", "OPSCREW_APP_ENV_FILE"];

/**
 * The token names the credentials file may hold (`CredentialsIo.allowed`, plan D3): the
 * credential variables OpsCrew's MCP tools read, without the settings `OPSCREW_HOME` and
 * `OPSCREW_APP_ENV_FILE`.
 */
export const CREDENTIAL_TOKEN_NAMES: readonly string[] = CREDENTIAL_VARIABLES.filter(
  (name) => !SETTINGS.includes(name),
);
