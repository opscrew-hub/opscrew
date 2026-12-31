// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Go templates and shell variables are passed to Docker over SSH.
/**
 * A game in Docker on LinuxGSM's image starts with the same public first password as on bare metal
 * (plan-schema's `LINUXGSM_FIRST_PASSWORDS`). There the owner sets their own: OpsCrew only says so,
 * with `design` and `provision` when the Dockerfile or the plan names such a game, and with `verify`
 * from the game's container. The password itself never leaves the server.
 */
import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { swarmServiceName, swarmStackName } from "@opscrew/connector-ssh-host";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { dockerfileBase } from "@opscrew/detect";
import { isOwnSwarmPlan } from "@opscrew/iac-templates";
import {
  companionsOf,
  type DeployPlan,
  linuxGsmFirstPassword,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { hasGameMigration } from "../game-migrate";
import { checkResult } from "../shared";
import { isDockerGame } from "../shared/docker-32bit";
import { trackedFiles } from "../shared/github";
import { FIRST_PASSWORD_GAMES } from "./first-password";

/** One of the games in a service of the plan, by what the repository says. */
interface DockerGame {
  /** Its Compose service: `app`, or a companion's name. */
  service: string;
  script: string;
}

const MAX_FILE_BYTES = 1024 * 1024;

/** LinuxGSM's image and its tag, a game's short name (`pz` for `pzserver`). */
const IMAGE = /^(?:[^/]+\/)?gameservermanagers\/gameserver(?::([a-z0-9]+))?(?:[-@].*)?$/;

/** The game's script by its `GAMESERVER` value, else by its image; undefined for any other. */
function scriptOf(image: string | undefined, gameServer: string | undefined): string | undefined {
  const tag = IMAGE.exec(image ?? "")?.[1];
  const script = gameServer ?? (tag === undefined ? undefined : `${tag}server`);
  return linuxGsmFirstPassword(script) === undefined ? undefined : script;
}

/** A repository file's text, or undefined when it isn't a plain file of a sane size. */
async function repositoryText(deps: Pick<PhaseDeps, "paths">, path: string) {
  try {
    const file = join(deps.paths.root, ...path.split("/"));
    const facts = await lstat(file);
    if (!facts.isFile() || facts.size > MAX_FILE_BYTES) return undefined;
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The app's own Dockerfile; undefined for a native game or another builder. */
async function dockerfileText(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan) {
  const builder = plan.app.build?.builder ?? "own-dockerfile";
  if (linuxGsmOf(plan) !== undefined || builder !== "own-dockerfile") return undefined;
  return repositoryText(deps, posix.join(plan.app.buildContext, plan.app.dockerfile));
}

/** Each service's image and `GAMESERVER`, as the Dockerfile and the companions give them. */
function serviceImages(
  plan: DeployPlan,
  dockerfile: string | undefined,
): { service: string; image: string | undefined; gameServer: string | undefined }[] {
  const base = dockerfile === undefined ? undefined : dockerfileBase(dockerfile, "GAMESERVER");
  return [
    { service: "app", image: base?.image, gameServer: base?.value },
    ...companionsOf(plan).map(({ name, image, env }) => ({
      service: name,
      image: `${image.repository}:${image.tag}`,
      gameServer: env?.GAMESERVER,
    })),
  ];
}

/** The games with a public first password that the Dockerfile and the companions name. */
function namedGames(plan: DeployPlan, dockerfile: string | undefined): DockerGame[] {
  return serviceImages(plan, dockerfile).flatMap(({ service, image, gameServer }) => {
    const script = scriptOf(image, gameServer);
    return script === undefined ? [] : [{ service, script }];
  });
}

/**
 * The plan's services that run a game, whose start command can carry a password: the app with
 * `gameServer`, LinuxGSM's health check or a game in `opscrew/declared.yaml`, and each service
 * whose image (from the Dockerfile, or a companion's) is LinuxGSM's or that sets `GAMESERVER`,
 * whatever the game. Where the app is one, so are the parts that run its image: the workers, the
 * cron jobs and the release command.
 */
export async function gameServices(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<ReadonlySet<string>> {
  const games = serviceImages(plan, await dockerfileText(deps, plan)).filter(
    ({ image, gameServer }) => IMAGE.test(image ?? "") || (gameServer ?? "") !== "",
  );
  const services = new Set(games.map(({ service }) => service));
  if (
    plan.gameServer !== undefined ||
    plan.app.healthCheck?.kind === "linuxgsm" ||
    (await isDockerGame(deps, plan))
  ) {
    services.add("app");
  }
  if (services.has("app")) {
    for (const { name } of [...plan.processes.workers, ...plan.processes.cron]) services.add(name);
    services.add("release");
  }
  return services;
}

/**
 * True when a line of `text` gives `setting` a value that isn't a public or an empty one. The
 * public value counts whatever follows it; `NOT`, `NOT SET` and nothing only as the whole value,
 * which a space, a `;`, the line's end or printf's `\n` ends. Few quotes are taken, so a long run of
 * them costs no more than any other line.
 */
function hasOwnValue(text: string, setting: string): boolean {
  const quotes = `[\\\\"']{0,4}`;
  const own = new RegExp(
    `^[^#\\r\\n]*\\b${setting}=(?!${quotes}(?:CHANGE_ME\\b|(?:NOT(?: SET)?)?${quotes}(?:[\\s;]|\\\\n|$)))\\S`,
    "m",
  );
  return own.test(text);
}

/**
 * The Dockerfile without its `ENV` and `ARG` instructions: LinuxGSM takes the setting from its
 * config files, whose default assigns over a variable of the same name.
 */
function withoutVariables(dockerfile: string): string {
  return dockerfile.replace(/\\[ \t]*\r?\n/g, " ").replace(/^[ \t]*(?:ENV|ARG)[ \t].*$/gim, "");
}

/** True when the Dockerfile or a LinuxGSM config file in the repository sets the password. */
async function ownValueVisible(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  { script }: DockerGame,
  dockerfile: string | undefined,
): Promise<boolean> {
  const setting = linuxGsmFirstPassword(script) ?? "";
  if (dockerfile !== undefined && hasOwnValue(withoutVariables(dockerfile), setting)) return true;
  const names = ["common", "secrets-common", script, `secrets-${script}`];
  const files = await trackedFiles(
    deps,
    names.map((name) => `:(glob)**/${name}.cfg`),
  );
  for (const file of files) {
    const text = await repositoryText(deps, file);
    if (text !== undefined && hasOwnValue(text, setting)) return true;
  }
  return false;
}

/** Where the owner sets a password of their own. */
function howToSet(script: string): string {
  const setting = linuxGsmFirstPassword(script);
  return `Set a password of your own as ${setting} in config-lgsm/${script}/secrets-${script}.cfg in the game's data folder (/data in LinuxGSM's image), never in the repository, and restart the game.`;
}

/**
 * What `design` and `provision` say of each such game in Docker, unless the repository shows that
 * the owner sets its password. From the repository alone, so it is no part of a plan or its hash.
 */
export async function dockerFirstPasswordNotes(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
): Promise<string[]> {
  const dockerfile = await dockerfileText(deps, plan);
  const notes: string[] = [];
  for (const game of namedGames(plan, dockerfile)) {
    if (await ownValueVisible(deps, game, dockerfile)) continue;
    const words = FIRST_PASSWORD_GAMES[game.script];
    notes.push(
      `Note: LinuxGSM starts this game (${game.script}) with a first password (${linuxGsmFirstPassword(game.script)}) that everybody can look up, and it opens ${words?.opens}. In Docker, OpsCrew doesn't change it. If you haven't yet: ${howToSet(game.script)} \`opscrew verify\` looks at the running game.`,
    );
  }
  return notes;
}

/** A Compose name as Compose allows it (checked before it reaches a shell command). */
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * `case` branches that set `parameter` to the start parameter of each game (its name in
 * {@link FIRST_PASSWORD_GAMES}, without dashes and `=`) as an extended pattern.
 *
 * Made when asked: the log readers import this module too, and `./first-password` may not have run
 * yet when it loads.
 */
const parameters = () =>
  Object.entries(FIRST_PASSWORD_GAMES)
    .map(([script, { parameter }]) => {
      const name = parameter.replace(/^[-+]+|=$/g, "").replaceAll(".", "\\.");
      return `${script}) parameter='${name}' ;;`;
    })
    .join(" ");
/** An optional quote, escaped or not: LinuxGSM's own command has one, the game's arguments don't. */
const QUOTE = `\\\\*["'"'"']?`;
/** After the parameter and `[ =]`: the public value whatever follows it, or `NOT`, `NOT SET` or none. */
const PUBLIC_VALUE = `${QUOTE}(CHANGE_ME|(NOT|NOT SET)?${QUOTE}( |$))`;
/** Any other value. */
const OWN_VALUE = `["'"'"']?[^"'"'"' \\\\]`;

/**
 * The fixed read-only command that finds `service`'s running container and prints one line: its
 * game when it is one of the seven, and `public`, `own` or `unknown` for the password its processes
 * got. The arguments and the container's variables are read on the server and never printed. On a
 * Swarm it prints `elsewhere` when the service runs, but on another node than the one asked.
 */
export function dockerFirstPasswordCommand(app: string, service: string, swarm = false): string {
  if (!NAME.test(app) || !NAME.test(service)) {
    throw new OpsCrewError("INTERNAL", `Not a Compose name: ${app} ${service}`);
  }
  let filters = `--filter label=com.docker.compose.project=${app} --filter label=com.docker.compose.service=${service} --filter label=com.docker.compose.oneoff=False`;
  let missing = "echo none";
  if (swarm) {
    const stack = swarmStackName(app);
    const full = swarmServiceName(stack, service);
    filters = `--filter label=com.docker.stack.namespace=${stack} --filter label=com.docker.swarm.service.name=${full}`;
    missing = `if docker service ps --filter desired-state=running --format '{{.CurrentState}}' ${full} 2>/dev/null | grep -q '^Running'; then echo elsewhere; else echo none; fi`;
  }
  return `ids="$(docker ps -q ${filters})" || exit 1
id="$(printf '%s\\n' "$ids" | head -n 1)"
[ -n "$id" ] || { ${missing}; exit 0; }
game="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null | sed -n 's/^GAMESERVER=//p' | head -n 1)"
case "$game" in ${parameters()} *) echo other; exit 0 ;; esac
args="$(docker top "$id" -eo pid,args 2>/dev/null)" || args=''
if printf '%s\\n' "$args" | grep -Eq -- "$parameter"'[ =]${PUBLIC_VALUE}'; then echo "$game public"
elif printf '%s\\n' "$args" | grep -Eq -- "$parameter"'[ =]${OWN_VALUE}'; then echo "$game own"
else echo "$game unknown"; fi`;
}

/**
 * What the container says: no such game, or the game and its password's state; `elsewhere` when
 * it runs on another node of the Swarm.
 */
type Seen =
  | "other"
  | "elsewhere"
  | { script: string; password: "public" | "own" | "unknown" }
  | undefined;

/** Undefined when the container couldn't be read or doesn't run. */
async function lookAt(
  remote: RemoteExec,
  app: string,
  service: string,
  swarm: boolean,
): Promise<Seen> {
  const result = await remote
    .run(dockerFirstPasswordCommand(app, service, swarm), { timeoutMs: 30_000 })
    .catch(() => undefined);
  if (result === undefined || result.exitCode !== 0 || result.timedOut) return undefined;
  const line = result.stdout.trim();
  if (line === "other" || line === "elsewhere") return line;
  const [, script, password] = /^([a-z0-9]+) (public|own|unknown)$/.exec(line) ?? [];
  if (script === undefined || linuxGsmFirstPassword(script) === undefined) return undefined;
  return { script, password: password as "public" | "own" | "unknown" };
}

/**
 * `verify`'s check for a game in Docker, for each service that has one or may have: read-only, and
 * none for any other app. OpsCrew doesn't look into the user's Portainer: the check says how to.
 */
export async function dockerFirstPasswordChecks(
  deps: Pick<PhaseDeps, "audit" | "paths">,
  plan: DeployPlan,
  shell: () => Promise<RemoteExec | undefined>,
  flag: string,
): Promise<CheckResult[]> {
  // While a migration runs, which side has the game is the migration's to say.
  if (hasGameMigration(plan)) return [];
  const named = namedGames(plan, await dockerfileText(deps, plan));
  const services = new Set(named.map(({ service }) => service));
  if (
    linuxGsmOf(plan) === undefined &&
    (plan.app.healthCheck?.kind === "linuxgsm" || (await isDockerGame(deps, plan)))
  ) {
    services.add("app");
  }
  if (services.size === 0) return [];
  const portainer = plan.target.provider === "portainer";
  const remote = portainer ? undefined : await shell().catch(() => undefined);
  const checks: CheckResult[] = [];
  for (const service of services) {
    const answer =
      remote === undefined
        ? undefined
        : await lookAt(remote, plan.app.name, service, isOwnSwarmPlan(plan));
    if (answer === "other") continue;
    const elsewhere = answer === "elsewhere";
    const seen = answer === "elsewhere" ? undefined : answer;
    const script = seen?.script ?? named.find((game) => game.service === service)?.script;
    const words = script === undefined ? undefined : FIRST_PASSWORD_GAMES[script];
    if (script === undefined || words === undefined) continue;
    const setting = linuxGsmFirstPassword(script);
    const result = (status: CheckResult["status"], detail: string, remediation?: string) =>
      checkResult(
        service === "app" ? "game-first-password" : `game-first-password-${service}`,
        "The game's first password isn't a public one",
        "high",
        status,
        detail,
        remediation === undefined ? {} : { remediation },
      );
    const rights = `A new password takes no rights back: then check ${words.leftovers}.`;
    if (seen?.password === "own") {
      checks.push(
        result("pass", `The running game's ${setting} is neither LinuxGSM's public one nor empty.`),
      );
    } else if (seen?.password === "public") {
      checks.push(
        result(
          "warn",
          `The game runs with LinuxGSM's public ${setting} or an empty one, so others can guess it. It opens ${words.opens}.`,
          `${howToSet(script)} ${rights}`,
        ),
      );
    } else {
      const why = portainer
        ? ", because it doesn't look into containers in your Portainer"
        : elsewhere
          ? ", because the game runs on another node of your Swarm than the one OpsCrew is connected to"
          : "";
      const run = "run `docker top <the game's container> -eo pid,args`";
      const look = portainer
        ? "In Portainer, open the game's container and then Stats"
        : elsewhere
          ? `On the node that runs it (\`docker service ps ${swarmServiceName(swarmStackName(plan.app.name), service)}\` names it), ${run}`
          : `On the server, ${run}`;
      checks.push(
        result(
          "warn",
          `OpsCrew couldn't tell whether the game's ${setting} is LinuxGSM's public one${why}. It opens ${words.opens}.`,
          `Look while the game runs. ${look}: in the list of processes, the password follows ${words.parameter}. If it is CHANGE_ME, NOT SET or empty: ${howToSet(script)} ${rights}${portainer || elsewhere ? "" : ` Then run \`opscrew verify${flag}\` again.`}`,
        ),
      );
    }
  }
  if (remote !== undefined) {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "check the game's first password (read-only)",
      target: plan.target.provider === "own" ? "own server" : "server",
      decision: "allow",
    });
  }
  return checks;
}
