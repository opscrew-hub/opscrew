import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { APPS_DIR, appDir } from "../edge";
import { writeCompanionEnvFilesScript } from "../runtime/companions";
import { linuxGsmProcessCommand, linuxGsmService } from "../runtime/linuxgsm";
import { snapshotScript } from "./snapshot-script";
import { SNAPSHOT_SCRIPT, snapshotParts, snapshotScheduleLines } from "./snapshots";

/**
 * CI can deploy supporting services and check the game. Only the approved host
 * plan installs or starts the game. Actions already uploads snapshot.sh in setup.
 */
export function linuxGsmCheckScript(
  plan: DeployPlan,
  supporting: boolean,
  snapshotsUploaded = false,
): string[] {
  const upload = supporting && !snapshotsUploaded && snapshotParts(plan, APP_SERVER).length > 0;
  return [
    "set -eu",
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
          "docker compose up -d",
          `APPS_DIR=${APPS_DIR}`,
          ...snapshotScheduleLines(plan, APP_SERVER),
        ]
      : []),
    `if ! ( ${linuxGsmProcessCommand(plan)} ); then`,
    `  echo "Could not confirm live tasks for ${linuxGsmService(plan)}. Check the service on the server and run opscrew verify." >&2`,
    "  exit 1",
    "fi",
  ];
}
