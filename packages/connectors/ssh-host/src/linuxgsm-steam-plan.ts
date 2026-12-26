/**
 * The host plan of `opscrew game steam-guard` (#636): one step that logs the game's user in to
 * Steam once with a Steam Guard code, approved by its hash like every other plan. The login and the
 * code are supplied when it is applied, on standard input, and are never in the plan.
 */
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { LINUXGSM_ETC_DIR, linuxGsmHomeDir, linuxGsmUser } from "./linuxgsm";
import { steamGuardScripts } from "./linuxgsm-steam";
import type { StepScripts } from "./steps";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

export {
  STEAM_LOGIN_BEGIN,
  STEAM_LOGIN_END,
  type SteamLogin,
  steamMessages,
  steamValueIssue,
} from "./linuxgsm-steam";

const ParamsSchema = z.strictObject({ app: AppNameSchema, user: z.string(), home: z.string() });

/** The plan that logs the game's user of `app` in to Steam once. */
export function planSteamGuardLogin(app: string): HostPlan {
  AppNameSchema.parse(app);
  const user = linuxGsmUser(app);
  const home = linuxGsmHomeDir(app);
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [
      {
        id: "steam-login",
        title: `Log ${user} in to Steam once with the game's Steam login and the Steam Guard code you typed (SteamCMD remembers the login in ${home}; the code is used once and kept nowhere)`,
        state: "change",
        scope: "app",
        params: { app, user, home },
      },
    ],
  };
}

/** The check, apply and verify scripts of the `steam-login` step. */
export function steamGuardStepScripts(step: HostStep): StepScripts {
  const parsed = ParamsSchema.safeParse(step.params);
  if (
    !parsed.success ||
    parsed.data.user !== linuxGsmUser(parsed.data.app) ||
    parsed.data.home !== linuxGsmHomeDir(parsed.data.app)
  ) {
    throw new OpsCrewError("INVALID_INPUT", 'The host plan\'s "steam-login" step is invalid.');
  }
  return {
    ...steamGuardScripts({ ...parsed.data, etcDir: LINUXGSM_ETC_DIR }),
    secrets: { names: ["steamUser", "steamPassword", "steamGuardCode"], required: true },
    doing: `logging ${parsed.data.user} in to Steam`,
    // SteamCMD may update itself first; the login itself gets 5 minutes.
    timeoutMs: 10 * 60_000,
  };
}
