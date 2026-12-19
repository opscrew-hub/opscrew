/**
 * The facts of the server OpsCrew created for a first app, as a second app needs them without the
 * first app's folder (feature 095): its plan, its server's address, its deploy login and the
 * server's pinned host key. Exported in the first app's project, read in the second app's. Not
 * secret, but private: they hold the server's address, so they are never committed, and in CI
 * they travel sealed to the second app's repository.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { sealSecret } from "@opscrew/connector-github";
import type { RunReportSecret } from "@opscrew/contracts";
import { type ProjectPaths, stripBom, validateSealedKeyPair, writeFileAtomic } from "@opscrew/core";
import {
  AppKeySchema,
  DeployPlanSchema,
  EnvironmentNameSchema,
  isCloudTarget,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { refusedBeforeChange } from "../previews/host";
import { hostKeyFingerprint } from "../shared/wait";
import { firstApp, type FirstAppDeps } from "./first-app";

/** The name of the secret the sealed facts are stored as, and of the variable a run reads. */
export const SHARED_SERVER_SECRET = "OPSCREW_SHARED_SERVER";

/**
 * The server's facts (data-model.md "Server facts"): the first app's key and environment, its
 * plan as parsed, its server's addresses, where its deploy login reaches the server and the host
 * key it pinned. Strict: no key file path, no token, no secret, and no fingerprint taken on trust.
 */
export const SharedServerFactsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("opscrew-shared-server"),
  app: AppKeySchema.optional(),
  environment: EnvironmentNameSchema,
  plan: DeployPlanSchema,
  address: z.strictObject({ ipv4: z.ipv4(), ipv6: z.ipv6().optional() }),
  login: z.strictObject({ host: z.union([z.ipv4(), z.ipv6()]), port: z.int().min(1).max(65535) }),
  hostKey: z.strictObject({
    type: z.string().regex(/^[a-z0-9@.-]+$/),
    key: z.string().regex(/^[A-Za-z0-9+/]+={0,3}$/),
  }),
});

/** The server's facts ({@link SharedServerFactsSchema}). */
export type SharedServerFacts = z.output<typeof SharedServerFactsSchema>;

/** Facts as {@link readFacts} read them, with the host key's fingerprint computed from its key. */
export interface ReadFacts {
  facts: SharedServerFacts;
  /** `SHA256:` and the key's digest, as `ssh-keygen -lf` prints it. */
  fingerprint: string;
}

const EXPORT_AGAIN =
  "Export the facts again in the first app's project with `opscrew shares export`, and use what it wrote.";
const UPDATE_BOTH =
  "Update OpsCrew in both repositories to the same release, export the facts again in the first app's project with `opscrew shares export`, and run this command again.";
const ANOTHER_FIRST_APP =
  "Export the facts in the project of an app whose server OpsCrew created, or choose another server with `opscrew interview`.";

/**
 * The facts of this project's app and environment (`deps.paths`), from `firstApp` on the project
 * itself: every refusal of a first app that can't take a second app refuses the export too, before
 * any change. Changes nothing on the server and writes nothing in the repository.
 * @throws OpsCrewError `PHASE_PRECONDITION`, ending "Nothing was changed.".
 */
export async function exportFacts(deps: FirstAppDeps): Promise<SharedServerFacts> {
  const { app, environment } = deps.paths;
  const which = app === undefined ? {} : { app };
  const first = await firstApp(deps, { root: deps.paths.root, ...which, environment });
  return {
    schemaVersion: 1,
    kind: "opscrew-shared-server",
    ...which,
    environment,
    plan: first.plan,
    address: first.address,
    login: first.login,
    hostKey: { type: first.hostKey.type, key: first.hostKey.key },
  };
}

/**
 * Writes `facts` to `file` (mode 0600) and returns its full path. A relative `file` is taken from
 * the repository folder `paths.root`; a file inside that folder is refused before anything is
 * written, since it could be committed with the server's address.
 * @throws OpsCrewError `INVALID_INPUT`, ending "Nothing was changed.".
 */
export async function writeFactsFile(
  paths: Pick<ProjectPaths, "root">,
  file: string,
  facts: SharedServerFacts,
): Promise<string> {
  const full = resolve(paths.root, file);
  const rel = relative(paths.root, full);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The server's facts would be written inside the repository folder (${full}), where they could be committed, and they hold the server's address.`,
      "Pick a file outside the repository folder, for example in your home folder, and run the command again.",
    );
  }
  await writeFileAtomic(full, factsText(facts), { mode: 0o600 });
  return full;
}

/**
 * `facts` sealed to the second app's repository's Actions secrets public key (non-secret, from
 * GitHub's secrets public-key API) with 041's `sealSecret`: the `secrets[]` entry of `report.json`
 * the dashboard stores there as {@link SHARED_SERVER_SECRET}. The report holds only the sealed box.
 * @throws OpsCrewError `INVALID_INPUT` when the key id or the key is missing or not a Curve25519
 * key in base64.
 */
export async function sealFacts(
  facts: SharedServerFacts,
  target: { repository: string; keyId: string; key: string },
): Promise<RunReportSecret> {
  const { keyId, publicKey } = validateSealedKeyPair(
    target.keyId,
    target.key,
    `secrets public key of ${target.repository}`,
  );
  return {
    name: SHARED_SERVER_SECRET,
    keyId,
    encryptedValue: await sealSecret(publicKey, factsText(facts)),
    place: { kind: "repository", repository: target.repository },
  };
}

/**
 * The server's facts in `text` (a file's content or a variable's value), named `source` in its
 * refusals (the file's path, or `$OPSCREW_SHARED_SERVER`), with the host key's fingerprint
 * computed from the key. Refused before any change: text that is not JSON or not the facts,
 * another version of them, a plan this release can't parse, a damaged field, and a first app that
 * can't take a second app (itself a second app, in the middle of a move, not on a server OpsCrew
 * created, or a preview environment).
 * @throws OpsCrewError `INVALID_INPUT`, ending "Nothing was changed.".
 */
export function readFacts(text: string, source: string): ReadFacts {
  let json: unknown;
  try {
    json = JSON.parse(stripBom(text));
  } catch {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The server's facts in ${source} are not valid JSON.`,
      EXPORT_AGAIN,
    );
  }
  const header = (typeof json === "object" && json !== null ? json : {}) as {
    kind?: unknown;
    schemaVersion?: unknown;
  };
  if (header.kind !== "opscrew-shared-server") {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `${source} does not hold a shared server's facts as \`opscrew shares export\` writes them.`,
      EXPORT_AGAIN,
    );
  }
  if (header.schemaVersion !== 1) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The server's facts in ${source} were written by another release of OpsCrew.`,
      UPDATE_BOTH,
    );
  }
  const parsed = SharedServerFactsSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues;
    if (issues.some((issue) => issue.path[0] === "plan")) {
      throw refusedBeforeChange(
        "INVALID_INPUT",
        `The first app's plan in the server's facts in ${source} can't be read by this release of OpsCrew.`,
        UPDATE_BOTH,
      );
    }
    const [issue] = issues;
    const field = issue?.path.map(String).join(".") ?? "";
    const why = field === "" ? issue?.message : `${field}: ${issue?.message}`;
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The server's facts in ${source} are damaged (${why}).`,
      EXPORT_AGAIN,
    );
  }
  const facts = parsed.data;
  const problem = planProblem(facts.plan);
  if (problem !== undefined) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The server's facts in ${source} describe ${problem.what}`,
      problem.hint,
    );
  }
  return { facts, fingerprint: hostKeyFingerprint(facts.hostKey.key) };
}

/**
 * Why the first app `plan` can't take a second app, as the reader sees it from its plan alone,
 * or `undefined` when it can.
 */
function planProblem(plan: SharedServerFacts["plan"]): { what: string; hint: string } | undefined {
  const name = `"${plan.app.name}"`;
  const itsFirst = plan.target.provider === "own" ? plan.target.shares?.app : undefined;
  if (itsFirst !== undefined) {
    return {
      what: `${name}, which itself runs on the server of "${itsFirst}", which OpsCrew created for that app.`,
      hint: `Export the facts in the project of "${itsFirst}" instead, and use what it wrote.`,
    };
  }
  if (plan.retarget !== undefined) {
    return {
      what: `${name}, which is in the middle of a move to another server, so its server can't take another app now.`,
      hint: "Finish or abort the move in the first app's project, export the facts again there with `opscrew shares export`, and use what it wrote.",
    };
  }
  if (!isCloudTarget(plan.target)) {
    return {
      what: `${name}, which does not run on a server OpsCrew created, so this app can't share it this way.`,
      hint: ANOTHER_FIRST_APP,
    };
  }
  if (plan.environment?.previews !== undefined) {
    return {
      what: `${name}, a preview environment, whose server runs pull requests' code.`,
      hint: ANOTHER_FIRST_APP,
    };
  }
  return undefined;
}

/** The facts as written to a file or sealed: JSON, two-space indented, one trailing newline. */
function factsText(facts: SharedServerFacts): string {
  return `${JSON.stringify(facts, null, 2)}\n`;
}
