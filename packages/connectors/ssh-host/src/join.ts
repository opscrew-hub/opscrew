/**
 * The `join` host plan (feature 095, research R5): in its own project, the first app on a server
 * OpsCrew created authorizes a second app's deploy key from that app's join request, so the second
 * app sets itself up (from CI too) without the first app's folder. One step, the second app's
 * `deploy-key` as the login: only that app's own lines change.
 */
import type { RunReportJoinRequest } from "@opscrew/contracts";
import {
  APP_KEY_PATTERN,
  ENVIRONMENT_NAME_PATTERN,
  JoinRepositorySchema,
  listText,
} from "@opscrew/core";
import { z } from "zod";
import { keyFingerprint } from "./addons";
import type { HostFacts } from "./facts";
import { hostFindings } from "./findings";
import { keyBlob, parseFacts, parseInput, secondAppKeyStep, secondAppPrivilege } from "./plan";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostFinding,
  type HostPlan,
  type HostStep,
  PublicKeyLineSchema,
  RepositoryUrlSchema,
  sameRepository,
} from "./types";

/** The command a join's findings say to run again. */
const JOIN_COMMAND = "opscrew shares join";

/** What the joined key can do (ADR 0035 D7), said in the plan as the terminal route says it. */
const DISCLOSURE =
  "This key can run Docker on the server, so it can reach the data of every app there, this app's included.";

/**
 * The first app as a join request names it, and as it plans the join in its own project: its app
 * key (absent: the repository's first app), its environment and its name.
 */
export type JoinFirstApp = RunReportJoinRequest["first"];

const FirstAppSchema = z.strictObject({
  app: z.string().regex(APP_KEY_PATTERN).optional(),
  environment: z.string().regex(ENVIRONMENT_NAME_PATTERN),
  name: AppNameSchema,
});

/** The URL an app's record on the server names the request's `repository` by. */
function recordedUrl(repository: string): string {
  return repository.startsWith("https://") ? repository : `https://github.com/${repository}`;
}

/** A join request (data-model.md "Join request"); the key is one line without options. */
const JoinRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("opscrew-join-request"),
  app: AppNameSchema,
  environment: z.string().regex(ENVIRONMENT_NAME_PATTERN),
  repository: JoinRepositorySchema.refine(
    (repository) => RepositoryUrlSchema.safeParse(recordedUrl(repository)).success,
    { message: "must be a repository the server's record can name" },
  ),
  publicKey: PublicKeyLineSchema,
  first: FirstAppSchema,
});

/** The first app for findings: `"inventory" (environment prod)`. */
function described(first: JoinFirstApp): string {
  const key = first.app === undefined ? "" : `app key ${first.app}, `;
  return `"${first.name}" (${key}environment ${first.environment})`;
}

const NEW_REQUEST = `make a new join request with opscrew shares request in the second app's project, then run ${JOIN_COMMAND} again with it`;

function appTaken(app: string, recorded: string | undefined, requested: string): HostFinding {
  return {
    code: "join-app-taken",
    message: `This server already has the OpsCrew app "${app}" from ${recorded ?? "a project with no repository on record"}, and this join request is from ${requested}. An app name belongs to one app, so OpsCrew does not add this key.`,
    hint: `Give the app in ${requested} another name (opscrew interview there), ${NEW_REQUEST}.`,
  };
}

function otherServer(asked: JoinFirstApp, first: JoinFirstApp): HostFinding {
  return {
    code: "join-other-server",
    message: `This join request asks to join ${described(asked)}, but this project's app is ${described(first)}, so OpsCrew does not add its key to this server.`,
    hint: `Run ${JOIN_COMMAND} in the project and environment the request names, or have the second app take this app's facts (opscrew shares export) and ${NEW_REQUEST}.`,
  };
}

function keyTaken(holder: string): HostFinding {
  return {
    code: "join-key-taken",
    message: `This join request's key is already the deploy key of "${holder}" on this server, so OpsCrew does not add it as the key of another app.`,
    hint: `Make the join request in the second app's own project (opscrew shares request), whose deploy key no other app uses, then run ${JOIN_COMMAND} again with it.`,
  };
}

/** What the plan says of the keys of `app` it replaces (their lines on the server), "" for none. */
function replacedKeys(app: string, lines: readonly string[]): string {
  if (lines.length === 0) return "";
  const prints = listText(lines.map(keyFingerprint));
  return lines.length === 1
    ? `It replaces the key "${app}" logged in with until now, ${prints}: it stops working, so anything that still uses it can no longer log in.`
    : `It replaces the keys "${app}" logged in with until now, ${prints}: they stop working, so anything that still uses them can no longer log in.`;
}

function keyType(type: string): HostFinding {
  return {
    code: "join-key-type",
    message: `This join request's key is a ${type} key, and OpsCrew's deploy keys are ssh-ed25519 keys only.`,
    hint: `Let OpsCrew make the second app's deploy key: ${NEW_REQUEST}.`,
  };
}

/**
 * The host plan (`purpose: "join"`) that authorizes the deploy key of `request.app` on the server
 * OpsCrew created for `firstApp`, inspected with the first app's own login. Its one `deploy-key`
 * step, run as that login, writes the line `ssh-ed25519 <key> opscrew-join <app>` (the request's
 * comment never reaches the server) and drops the request's key and the keys of the app's record,
 * when one from the same repository is there (the app joined again with another key); every other
 * line stays, pinned. Its reason names the app, its repository and the key's fingerprint, the
 * fingerprint of each key of the record it replaces (that key stops working), and what the key can
 * reach. Blocked, with a finding: the first app's own name, an app whose record is damaged or names
 * another repository, a request for another first app or environment, a key other than
 * ssh-ed25519, a key that is another app's recorded deploy key or the first app's own `firstKey`
 * (its deploy public key), and a login other than the deploy user that becomes root through Docker.
 * Throws INVALID_INPUT for a request that is not one (a key line with options included).
 */
export function planJoin(
  facts: HostFacts,
  request: RunReportJoinRequest,
  firstApp: JoinFirstApp,
  firstKey: string,
): HostPlan {
  const f = parseFacts(facts);
  const r = parseInput(
    JoinRequestSchema,
    request,
    "The join request is not valid",
    `Make a new join request with opscrew shares request in the second app's project, then run ${JOIN_COMMAND} again with it.`,
  );
  const first = parseInput(
    FirstAppSchema,
    firstApp,
    "The first app's name is not valid",
    "This is a problem in OpsCrew; please report it.",
  );
  const findings = hostFindings(JOIN_COMMAND);
  const found = secondAppPrivilege(f, findings, first.name);
  if (r.app === first.name) found.push(findings.firstAppName(first.name));
  const sameFirst =
    r.first.app === first.app &&
    r.first.environment === first.environment &&
    r.first.name === first.name;
  if (!sameFirst) found.push(otherServer(r.first, first));
  const [type = "", blob = ""] = r.publicKey.split(" ");
  if (type !== "ssh-ed25519") found.push(keyType(type));
  // Every other app's recorded keys, and the first app's own: never taken as this app's line.
  const keys: [string, string | undefined][] = [
    ...f.apps
      .filter((item) => item.name !== r.app)
      .flatMap(({ name, record }): [string, string | undefined][] => [
        [name, record?.deployKey],
        [name, record?.previousDeployKey],
      ]),
    [first.name, firstKey],
  ];
  const taken = keys.find(([, key]) => key !== undefined && key !== "" && keyBlob(key) === blob);
  if (taken !== undefined) found.push(keyTaken(taken[0]));
  const entry = f.apps.find((item) => item.name === r.app);
  if (entry !== undefined && entry.record === null) {
    found.push(findings.appRecordDamaged([r.app]));
  }
  const record = entry?.record ?? undefined;
  const repository = recordedUrl(r.repository);
  if (record !== undefined && !sameRepository(record.repository ?? "", repository)) {
    found.push(appTaken(r.app, record.repository, r.repository));
  }
  const title = `Authorize the deploy key of "${r.app}" for the deploy user`;
  const plan = (step: HostStep): HostPlan => ({
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "join",
    app: r.app,
    steps: [step],
    findings: found,
  });
  if (found.length > 0) {
    const reason = "OpsCrew cannot add this key; see the findings.";
    return plan({ id: "deploy-key", title, state: "blocked", scope: "app", reason, params: {} });
  }
  const line = `ssh-ed25519 ${blob} opscrew-join ${r.app}`;
  const recorded = [record?.deployKey ?? "", record?.previousDeployKey ?? ""];
  const drop = [line, ...recorded.filter((key) => key !== "")];
  const old = new Set(drop.map(keyBlob).filter((key) => key !== blob));
  const replaced = (f.deployUser?.keys ?? []).filter(
    (key) => !key.startsWith("#") && old.has(keyBlob(key)),
  );
  const authorized = secondAppKeyStep(f, r.app, first.name, [line], drop, repository);
  // Only a removal with no line of the app's there has no step.
  if (authorized === undefined) throw new Error("A key to add always has a deploy-key step.");
  const intro = `Lets "${r.app}" (its ${r.environment} environment) from the repository ${r.repository} log in to this server as the deploy user with its own key, ${keyFingerprint(line)}.`;
  const reason = [intro, replacedKeys(r.app, replaced), DISCLOSURE, authorized.reason].filter(
    (text) => text !== undefined && text !== "",
  );
  return plan({ ...authorized, reason: reason.join(" ") });
}
