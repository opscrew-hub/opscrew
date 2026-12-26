import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { APPS_DIR, appDir } from "../edge";
import { companionFolderLines } from "../runtime/companion-folders";
import {
  companionsWrite,
  forgetReplacedLines,
  takenBackLines,
  takeoverDone,
  takeoverFunctions,
  takeoverLines,
} from "../runtime/companion-takeover";
import { writeCompanionEnvFilesScript } from "../runtime/companions";
import { linuxGsmProcessCommand, linuxGsmService, nativeRemoteServices } from "../runtime/linuxgsm";
import { shellQuote } from "../runtime/services";
import { agentRemoval } from "./agent";
import { opscrew } from "./shared";
import { snapshotScript } from "./snapshot-script";
import { SNAPSHOT_SCRIPT, snapshotParts, snapshotScheduleLines } from "./snapshots";
import { endEncryptionHold } from "./switch";

/**
 * For each service on another server, that the game host reaches it over the private network: one
 * TCP connect to its private address and the port the app's login uses, with no login (093 D6).
 * A failure names the service and its server, says to run `opscrew status`, and exits 1.
 */
function reachLines(plan: DeployPlan): string[] {
  return nativeRemoteServices(plan).flatMap(({ service, server, address, port }) => [
    `if ! nc -z -w 5 ${address} ${port}; then`,
    `  echo ${shellQuote(`The game server can't reach ${service} on the server ${server} over the private network. Run ${opscrew(plan, "status")} to see the link.`)} >&2`,
    "  exit 1",
    "fi",
  ]);
}

/**
 * CI can deploy supporting services and check the game. Only the approved host
 * plan installs or starts the game. Actions already uploads snapshot.sh in setup.
 * The game host first checks it reaches each service on another server ({@link reachLines}).
 */
export function linuxGsmCheckScript(
  plan: DeployPlan,
  supporting: boolean,
  o: {
    snapshotsUploaded?: boolean;
    /** OpsCrew's agent for the dashboard: `removed` takes its containers and files away. */
    serverAgent?: "on" | "removed" | undefined;
  } = {},
): string[] {
  const upload =
    supporting && o.snapshotsUploaded !== true && snapshotParts(plan, APP_SERVER).length > 0;
  return [
    "set -eu",
    ...(o.serverAgent === "removed"
      ? [
          `if [ -d ${appDir(plan)} ]; then`,
          `  cd ${appDir(plan)}`,
          ...agentRemoval(plan.app.name).map((line) => `  ${line}`),
          "fi",
        ]
      : []),
    ...(supporting
      ? [
          `cd ${appDir(plan)}`,
          ...writeCompanionEnvFilesScript(plan),
          ...(upload
            ? [
                `umask 077 && cat > ${SNAPSHOT_SCRIPT}.new <<'OPSCREW_SNAPSHOT'`,
                ...snapshotScript(plan),
                "OPSCREW_SNAPSHOT",
                `mv -f ${SNAPSHOT_SCRIPT}.new ${SNAPSHOT_SCRIPT}`,
              ]
            : []),
          ...takeoverFunctions(plan),
          ...forgetReplacedLines(plan),
          ...takeoverLines(plan),
          ...companionFolderLines(plan, takenBackLines(plan)),
          ...(companionsWrite(plan)
            ? [
                "if ! docker compose up -d; then",
                ...takenBackLines(plan).map((line) => `  ${line}`),
                "  exit 1",
                "fi",
              ]
            : ["docker compose up -d"]),
          ...takeoverDone(plan),
          `APPS_DIR=${APPS_DIR}`,
          ...snapshotScheduleLines(plan, APP_SERVER),
        ]
      : []),
    ...reachLines(plan),
    `if ! ( ${linuxGsmProcessCommand(plan)} ); then`,
    `  echo "Could not confirm live tasks for ${linuxGsmService(plan)}. Check the service on the server and run opscrew verify." >&2`,
    "  exit 1",
    "fi",
    ...endEncryptionHold(plan),
  ];
}
