/**
 * The services of a Swarm stack that run once and end (#619): a service's one-time setup
 * (`<service>-init`) and the app's release command. A Swarm has no `depends_on` and no
 * `docker compose exec` that a deploy could use, so each is a service of its own, and whoever sends
 * the stack waits until its task has ended.
 */
import type { PlanService } from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { composeLiteral, serviceLogging, shellQuote } from "../runtime/services";
import type { ServiceInitStep } from "../workflow/switch";

/** The service that runs `service`'s one-time setup. */
export function swarmInitService(service: string): string {
  return `${service}-init`;
}

/** The service that runs the app's release command. */
export const SWARM_RELEASE_SERVICE = "release";

/** The service that runs a preview's seed command (`environment.previews.seed`), once. */
export const SWARM_SEED_SERVICE = "seed";

/** What tells one run of a one-shot service from the next: Swarm starts it again on a new value. */
export const SWARM_RUN_VARIABLE = "OPSCREW_RUN";

/** Whether {@link SWARM_RELEASE_SERVICE} holds the release command (`run`) or is at rest (`skip`). */
export const SWARM_RELEASE_VARIABLE = "OPSCREW_RELEASE";

/**
 * The service label of a companion that a stage started and no finished deploy has used yet: the
 * whole stack file has it no more. The next deploy's fix must reach such a companion before the
 * release command, while one that a version uses only changes after it. Swarm starts no task again
 * for a service's label.
 */
export const SWARM_NEW_COMPANION = "opscrew.companion.new";

/** How often a setup is tried, and the seconds between two tries. */
const TRIES = 3;
const TRY_AGAIN_SECONDS = 5;

/** How long a setup waits for its service, which may still pull its image: 10 minutes. */
const READY_POLLS = 300;
const READY_POLL_SECONDS = 2;

/**
 * The `deploy` block of a service that runs once: one task, never started again by Swarm, and a new
 * run stops an old one first. `max_attempts: 1` keeps the ended task, whose state and output are
 * read afterwards, also on a Swarm that keeps no task history (research R5). `dataNodeId` pins it.
 */
export function oneShotDeploy(memory: string, dataNodeId?: string): Record<string, unknown> {
  return {
    mode: "replicated",
    replicas: 1,
    update_config: { parallelism: 1, order: "stop-first" },
    restart_policy: { condition: "none", max_attempts: 1 },
    resources: { limits: { memory } },
    ...(dataNodeId === undefined
      ? {}
      : { placement: { constraints: [`node.id == ${dataNodeId}`] } }),
  };
}

/**
 * The script of `<service>-init`, for dash, BusyBox and bash alike: it waits until the service
 * answers with the version of this very image (the steps' `ready`), since Swarm starts it beside the
 * service and the old container still serves while the new image is pulled; then it does the steps
 * whose check fails, in order. A step that fails is tried again, after the same wait: the service
 * may just have been replaced. The checks make it safe to run again at any time.
 */
export function swarmInitScript(service: string, steps: readonly ServiceInitStep[]): string {
  const words = (list: readonly string[]) => list.map(shellQuote).join(" ");
  const ready = steps.flatMap((step) => (step.ready === undefined ? [] : [words(step.ready)]));
  return [
    "wait_ready() {",
    "  polls=0",
    `  until ${ready.length === 0 ? "true" : [...new Set(ready)].map((probe) => `${probe} > /dev/null 2>&1`).join(" && ")}; do`,
    "    polls=$((polls + 1))",
    `    if [ "$polls" -ge ${READY_POLLS} ]; then`,
    `      echo "The service ${service} did not answer within ${(READY_POLLS * READY_POLL_SECONDS) / 60} minutes, so its one-time setup did not run." >&2`,
    "      exit 1",
    "    fi",
    `    sleep ${READY_POLL_SECONDS}`,
    "  done",
    "}",
    ...steps.flatMap(({ check, run }, index) => [
      "wait_ready",
      "tries=1",
      `until ${words(check)} > /dev/null 2>&1 || ${words(run)}; do`,
      `  if [ "$tries" -ge ${TRIES} ]; then`,
      `    echo "Step ${index + 1} of the one-time setup of ${service} failed ${TRIES} times." >&2`,
      "    exit 1",
      "  fi",
      "  tries=$((tries + 1))",
      `  sleep ${TRY_AGAIN_SECONDS}`,
      "  wait_ready",
      "done",
    ]),
    `echo "The one-time setup of ${service} is done."`,
  ].join("\n");
}

/**
 * The service `<service>-init`: `service`'s own image, so its tools fit, with its environment (its
 * passwords, as the stack's variables) and none of its data. It reaches the service over `internal`
 * alone and runs on the data node, where the image is already. Its health check is off: the image's
 * own would look for a server in it.
 */
export function swarmInit(
  service: PlanService,
  steps: readonly ServiceInitStep[],
  rendered: { image: string; environment?: Record<string, string>; volumes?: readonly string[] },
  options: { dataNodeId: string; run: string },
): Record<string, unknown> {
  return {
    image: rendered.image,
    environment: { ...rendered.environment, [SWARM_RUN_VARIABLE]: options.run },
    entrypoint: ["sh", "-c", composeLiteral(swarmInitScript(service.name, steps))],
    // The image declares its data folders as volumes; Docker would add an anonymous one for each.
    ...(rendered.volumes === undefined || rendered.volumes.length === 0
      ? {}
      : {
          volumes: rendered.volumes.map((volume) => ({
            type: "tmpfs",
            target: volume.split(":")[1] ?? volume,
          })),
        }),
    healthcheck: { disable: true },
    cap_drop: ["ALL"],
    logging: serviceLogging(),
    deploy: oneShotDeploy(`${service.memoryMb}M`, options.dataNodeId),
    networks: ["internal"],
  };
}

/** The memory limit of an idle {@link SWARM_RELEASE_SERVICE}, which runs `/bin/true`. */
const IDLE_MEMORY_MB = 16;

/** How long a stopped release command may take to end by itself. */
const RELEASE_STOP_GRACE_SECONDS = 30;

/**
 * `release` at rest: the pinned curl image runs `/bin/true`. A stack keeps this service so that the
 * command's output stays readable; it holds no password, and no later change of the stack can run
 * the command again.
 */
export function swarmReleaseIdle(run: string, dataNodeId: string): Record<string, unknown> {
  return {
    image: IMAGES.curl.ref,
    entrypoint: ["/bin/true"],
    environment: { [SWARM_RELEASE_VARIABLE]: "skip", [SWARM_RUN_VARIABLE]: run },
    cap_drop: ["ALL"],
    logging: serviceLogging(),
    deploy: oneShotDeploy(`${IDLE_MEMORY_MB}M`, dataNodeId),
    networks: ["internal"],
  };
}

/** What a container of the app gets: its image, environment, volumes and capabilities. */
type AppContainer = {
  image: string;
  environment: Record<string, string | null>;
} & Record<string, unknown>;

interface AppOneShotOptions {
  start: { entrypoint?: string[]; command: string[] };
  run: string;
  memoryMb: number;
  /** Set when the app keeps data in volumes there. */
  dataNodeId: string | undefined;
}

/** A service that runs one command in a container of the `app`, with `variables` of its own. */
function appOneShot(
  app: AppContainer,
  options: AppOneShotOptions,
  variables: Record<string, string>,
): Record<string, unknown> {
  return {
    ...app,
    environment: { ...app.environment, ...variables, [SWARM_RUN_VARIABLE]: options.run },
    ...options.start,
    healthcheck: { disable: true },
    logging: serviceLogging(),
    stop_grace_period: `${RELEASE_STOP_GRACE_SECONDS}s`,
    deploy: oneShotDeploy(`${options.memoryMb}M`, options.dataNodeId),
    networks: ["edge", "internal"],
  };
}

/**
 * `release` with the app's release command: the new image, `app` and the owner's logins (`owner`,
 * the catalog's `releaseVariables`), which no other service of the stack has.
 */
export function swarmRelease(
  app: AppContainer,
  options: AppOneShotOptions & { owner: Record<string, string> },
): Record<string, unknown> {
  return appOneShot(app, options, { ...options.owner, [SWARM_RELEASE_VARIABLE]: "run" });
}

/** `seed` with a preview's seed command, with the app's own logins. */
export function swarmSeed(app: AppContainer, options: AppOneShotOptions): Record<string, unknown> {
  return appOneShot(app, options, {});
}
