/**
 * The cloud server providers as the tools' texts name them, from the registry (ADR 0029), so a
 * provider added there is listed everywhere.
 */
import { CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";

/**
 * The ids of the cloud providers a move can go to, in the registry's order: not those whose servers
 * are set up by host plans (ADR 0029, D15).
 */
export const CLOUD_IDS = CLOUD_TARGET_PROVIDERS.map((provider) => provider.id);
