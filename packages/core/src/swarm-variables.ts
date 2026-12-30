/**
 * Names a Swarm stack's value may not have. `docker stack deploy` fills a stack file from the
 * environment it runs in, so there a value with one of these names would change the command instead
 * of the stack. Shared by every deploy to a Docker Swarm that runs in a shell.
 */
import { OpsCrewError } from "./errors";

/**
 * What a shell, the Docker CLI or its Go runtime reads as its own setting: another Docker daemon,
 * other programs or libraries, another way to split the input, a proxy or certificate authorities
 * for the registry. Compared whatever their case, as proxies are read in both.
 */
export const COMMAND_SETTINGS = [
  "PATH",
  "IFS",
  "ENV",
  "BASH_ENV",
  "CDPATH",
  "HOME",
  "SHELL",
  "PS4",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GODEBUG",
] as const;

/** How every other such name starts. */
export const COMMAND_SETTING_PREFIXES = ["DOCKER_", "LD_"] as const;

/** What OpsCrew's own deploy script uses from its first value on, which a test compares. */
const DEPLOY_SCRIPT_NAMES = [
  "STACK_NAME",
  "STACK_FILE",
  "CLUSTER_ID",
  "_SWARM",
  "_K",
  "_B64",
  "_V",
  "_WHOLE",
  "_TRY",
  "_OUT",
];

const REFUSED = new Set<string>([...COMMAND_SETTINGS, ...DEPLOY_SCRIPT_NAMES]);

/**
 * Refuses variables of a Swarm stack whose name would change how the deploy runs rather than what
 * the stack gets.
 * @throws OpsCrewError `INVALID_INPUT` with the names, never a value.
 */
export function requireSwarmVariableNames(names: Iterable<string>): void {
  const refused = [...new Set(names)].filter((name) => {
    const upper = name.toUpperCase();
    return REFUSED.has(upper) || COMMAND_SETTING_PREFIXES.some((p) => upper.startsWith(p));
  });
  if (refused.length === 0) return;
  const one = refused.length === 1;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `The Swarm stack uses ${one ? "the variable" : "the variables"} ${refused.join(", ")}, which the deploy's shell or the Docker CLI would read as ${one ? "its" : "their"} own setting, so OpsCrew refuses to set ${one ? "it" : "them"} on the Swarm manager.`,
    {
      hint: `Rename ${refused.join(", ")} in the app and in its plan, then run the command again.`,
    },
  );
}
