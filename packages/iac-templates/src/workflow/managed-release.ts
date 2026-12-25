/**
 * The release command on a server of a managed cloud that OpsCrew's own server workflow deploys
 * (AWS EC2 with Compose, feature 104, FR-10412): as on the clouds' other compute, it has a time
 * limit, and the run shows its last lines, without the app's secrets, when it fails.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { releaseTask } from "../release-task";
import { oneOffShell } from "../runtime/components";
import { planFilePath, RELEASE_DB_ENV, RELEASE_LOG, runbookFilePath } from "./shared";

/**
 * Whether the start script runs the release command with {@link managedReleaseCommands}: never on
 * OpsCrew's own servers, whose script stays as it is. Design has no Railpack or Buildpacks on a
 * managed cloud, whose images take a command in another form.
 */
export function hasManagedRelease(plan: DeployPlan): boolean {
  return (
    plan.target.provider === "aws" &&
    plan.target.compute === "ec2-compose" &&
    oneOffShell(plan).length > 0
  );
}

/**
 * The start script's lines that run `command` in a one-off container of the new image and end the
 * script when it fails, in the app's folder with `APP_IMAGE` set. The names of the values to take
 * out of its output come from the env files there: all but the plan's plain settings.
 */
export function managedReleaseCommands(plan: DeployPlan, command: string): string[] {
  const release = releaseTask(command);
  const plain = plan.app.env.filter((one) => !one.secret).map((one) => one.name);
  const program = `${release.program}
folder = os.getcwd()
names = []
for file in ("app.env", ${JSON.stringify(RELEASE_DB_ENV.file)}):
    if os.path.exists(file):
        with open(file, encoding="utf-8") as lines:
            names += [line.split("=", 1)[0] for line in lines if "=" in line]
names = [name for name in names if name.isidentifier() and name not in ${JSON.stringify(plain)}]
status = in_compose(
    ["docker", "compose"],
    os.environ["APP_IMAGE"],
    ${JSON.stringify(release.command).replaceAll("${{", "$\\u007b{")},
    names,
    ${JSON.stringify(RELEASE_LOG)},
    service="release",
    name="opscrew-release-" + os.path.basename(folder),
)
if status != 0:
    how = LATE if status is None else f"The release command (app.releaseCommand in ${planFilePath(plan)}) ended with status {status}."
    stop(f"{how} All it wrote is on the server, in {folder}/${RELEASE_LOG} (${runbookFilePath(plan)} has the SSH command).")`;
  return [
    "if ! python3 - <<'OPSCREW_RELEASE'",
    ...program.split("\n"),
    "OPSCREW_RELEASE",
    "then",
    "  exit 1",
    "fi",
  ];
}
