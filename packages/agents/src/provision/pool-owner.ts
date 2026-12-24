/**
 * Whose the servers are that a provider lists for an app's pool (feature 100; ADR 0042, amendment of
 * 2026-12-23, points 14 and 16).
 *
 * The provider knows them by the labels with the app's name and environment. Another project of the user
 * with the same names has the same labels, and its servers would be taken for this app's and deleted. So
 * the names say nothing, however long they are planned. These do:
 *
 * - the program on `app` was asked for servers, and has this one's id in `pool.slots`. It writes down
 *   whatever is listed, so before anybody asked it for a server its record says nothing either;
 * - or this computer's record says that a plan with the try of a server was applied (`tried`). Then
 *   servers that nothing on `app` asked for are from before `app` was lost and made anew, and they are
 *   deleted only once an approval named each one by its id.
 */
import { posix } from "node:path";
import {
  type AutoscaleFacts,
  listedServerText,
  POOL_REHEARSAL_FILE,
  POOL_SLOTS_FILE,
  POOL_WANTED_FILE,
  poolDropInPath,
  poolRecipePath,
  poolRehearsed,
  serversNotAskedFor,
} from "@opscrew/connector-ssh-host";
import type { PoolResource, RemoteExec } from "@opscrew/contracts";
import { type PoolSlotRecord, type PoolSlotState, parsePoolSlots } from "@opscrew/controllers";
import { listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import { mayHaveMade, type PoolPlace, type PoolRecord } from "../shared/pool-record";
import { sections } from "../shared/server-output";
import type { PoolAccess } from "./autoscale-pool";
import { resourceText } from "./pool-from-here";

const MARK = "==opscrew-pool:";

/** The program for servers on demand, as `app` has it. */
export interface PoolProgram {
  /** Where it makes its servers, and their names. */
  place: PoolPlace;
  /** Whether it was ever asked for one since its provider's list was empty. */
  asked: boolean;
  /** Its record of them; undefined while there is no whole one. */
  slots: readonly PoolSlotRecord[] | undefined;
}

/** What {@link askPoolProgram} needs of the recipe on `app` (`pool.json`). */
const PlaceSchema = z.object({
  provider: z.string(),
  location: z.string(),
  slots: z.array(z.object({ name: z.string() })),
});

/** The program's record on `app`. */
export function poolSlotsFile(app: string): string {
  return `${posix.dirname(poolRecipePath(app))}/${POOL_SLOTS_FILE}`;
}

/**
 * Asks `app` for its program, without changing anything; undefined without one.
 * @throws OpsCrewError `COMMAND_FAILED` with nothing but the reason, for the caller's own message.
 */
export async function askPoolProgram(
  remote: RemoteExec,
  app: string,
): Promise<PoolProgram | undefined> {
  const recipePath = poolRecipePath(app);
  const ctrl = posix.dirname(recipePath);
  const command = [
    `echo '${MARK}program'`,
    `if [ -e '${poolDropInPath(app)}' ]; then echo yes; fi`,
    `echo '${MARK}recipe'`,
    `cat '${recipePath}' 2>/dev/null`,
    "echo",
    `echo '${MARK}asked'`,
    `if [ -e '${ctrl}/${POOL_WANTED_FILE}' ] || [ -e '${ctrl}/${POOL_REHEARSAL_FILE}' ]; then echo yes; fi`,
    `echo '${MARK}slots'`,
    `cat '${poolSlotsFile(app)}' 2>/dev/null`,
    "echo",
    `echo '${MARK}end'`,
  ].join("; ");
  const result = await remote.run(command, { timeoutMs: 30_000 });
  const read = sections(result.stdout, MARK);
  if (result.exitCode !== 0 || !read.has("end")) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      result.stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300) || "its answer was cut off",
    );
  }
  if (read.get("program")?.[0] !== "yes") return undefined;
  let recipe: unknown;
  try {
    recipe = JSON.parse((read.get("recipe") ?? []).join("\n"));
  } catch {
    return undefined;
  }
  const at = PlaceSchema.safeParse(recipe).data;
  if (at === undefined) return undefined;
  const { provider, location, slots } = at;
  return {
    place: { provider, location, names: slots.map((slot) => slot.name) },
    asked: read.get("asked")?.[0] === "yes",
    slots: parsePoolSlots(`${(read.get("slots") ?? []).join("\n")}\n`)?.slots,
  };
}

/** The states of a slot whose server the program saw in the provider's list. */
const LISTED: readonly PoolSlotState[] = [
  "making",
  "ready",
  "spare",
  "down",
  "leaving",
  "deleting",
];

/** The slots of `program` that have a server at the provider. */
export function listedSlots(program: PoolProgram | undefined): readonly PoolSlotRecord[] {
  return (program?.slots ?? []).filter(
    ({ state, id }) => id !== undefined && LISTED.includes(state),
  );
}

/** Whether `program` made servers at `provider`, so that its record says which. */
export function askedFor(
  program: PoolProgram | undefined,
  provider: string,
): program is PoolProgram {
  return program?.asked === true && program.place.provider === provider;
}

/**
 * Those of `resources`, a provider's list of an app's pool, that nothing says are this app's. `program`
 * is what `app` said after the list was read.
 * @throws OpsCrewError `COMMAND_FAILED` while the program that made servers has no whole record of them.
 */
export function strangers(
  resources: readonly PoolResource[],
  known: { program: PoolProgram | undefined; record: PoolRecord | undefined; provider: string },
): readonly PoolResource[] {
  const { program, record, provider } = known;
  if (resources.length === 0) return [];
  if (!askedFor(program, provider)) {
    return mayHaveMade(
      record,
      provider,
      resources.map((resource) => resource.name),
    )
      ? []
      : resources;
  }
  const { slots } = program;
  if (slots === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The provider has ${listText(resources.map(resourceText))}, and the record of the program on app (.controllers/${POOL_SLOTS_FILE}) can't be read, so OpsCrew can't tell whether they are this app's. Nothing was changed.`,
      { hint: "The program writes it again within a minute. Then run this again." },
    );
  }
  const ids = new Set(slots.map((slot) => slot.id));
  const stateOf = (name: string) => slots.find((slot) => slot.name === name)?.state ?? "none";
  return resources.filter(({ kind, id, name }) => {
    const state = stateOf(name);
    if (kind !== "server") return state === "none";
    // A create on its way, or one that got no answer, has no id yet.
    return !ids.has(encodeURIComponent(id)) && state !== "asked" && state !== "unsure";
  });
}

/** What an approval has to say of the servers that nothing on `app` asked for. */
export interface EarlierServers {
  /** Each with its id, for people. */
  text: string;
  /** They are this app's, from before `app` was made anew; else nobody here knows whose they are. */
  own: boolean;
}

/** What the provider lists that nothing on `app` asked for, as the program there has it; undefined for nothing. */
export function earlierServers(
  facts: AutoscaleFacts | undefined,
  plan: DeployPlan,
  record: PoolRecord | undefined,
): EarlierServers | undefined {
  const app = plan.app.name;
  const servers = serversNotAskedFor(facts, app);
  if (servers.length === 0) return undefined;
  const names = servers.map((server) => server.name);
  return {
    text: listText(servers.map(listedServerText)),
    // Once a server was tried from this very `app`, the list was empty after it.
    own:
      record !== undefined &&
      !poolRehearsed(facts, app, record) &&
      mayHaveMade(record, facts?.pool?.recipes?.[app]?.provider ?? record.provider, names),
  };
}

/** The stop for servers with the app's labels that nobody here knows. */
export function strangersError(input: {
  plan: DeployPlan;
  access: PoolAccess;
  /** What the provider lists, or its text. */
  others: readonly PoolResource[] | string;
  command: string;
  /** What this stop left as it was, as a sentence. */
  unchanged: string;
}): OpsCrewError {
  const { plan, access, others, command, unchanged } = input;
  const { provider, envVars } = access;
  const app = plan.app.name;
  const what = typeof others === "string" ? others : listText(others.map(resourceText));
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${provider.displayName} has ${what} with the labels of ${app} (${plan.environment?.name ?? "prod"}), and neither this computer nor app has a record of making that. The program for servers on demand would take it for its own and delete it. ${unchanged}`,
    {
      hint: `If another app of yours has the same name and environment, make a project of its own at ${provider.displayName} (${provider.consoleUrl}) for this app's servers on demand and set ${listText(envVars)} to a token of that project. If nothing needs them, delete them there. If you set this app up on another computer, go on there. Then run \`${command}\` again.`,
    },
  );
}
