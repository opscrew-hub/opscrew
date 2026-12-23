/**
 * The join (feature 095, plan D6): in its own project, the first app on a server OpsCrew created
 * authorizes a second app's deploy key from that app's join request, so the second app sets
 * itself up (from CI too) without the first app's folder. The first app's own login inspects the
 * server as a second app's does, plans the `join` host plan (ssh-host's `planJoin`), shows it with
 * what the key can reach, and applies it only once approved by its hash.
 */
import { planJoin } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { RunReportJoinRequestSchema, stripBom } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { refusedBeforeChange } from "../previews/host";
import { secondAppAdapter } from "../provision/own";
import {
  approveAndApplyHostPlan,
  type HostAdapterApi,
  type HostPlanOutcome,
} from "../shared/host-plan";
import { inspectOwnHost } from "../shared/own-server";
import { appServerShell } from "../shared/server-address";
import { readDeployPublicKey } from "../shared/ssh-keys";
import { firstApp } from "./first-app";
import { readShares } from "./reference";
import type { JoinRequest } from "./request";

/** Stand-ins for the server in tests. */
export interface JoinServices {
  /** The deploy login's shell at `host` (default: ssh with this project's deploy key, pinned). */
  remote?: (host: string) => RemoteExec;
  /** Inspection and apply (default ssh-host's, root through Docker in the second apps' image). */
  host?: HostAdapterApi;
}

const NEW_REQUEST =
  "Make a new join request with `opscrew shares request` in the second app's project, and run `opscrew shares join` again with it.";
const UPDATE_BOTH =
  "Update OpsCrew in both repositories to the same release, make a new join request with `opscrew shares request` in the second app's project, and run `opscrew shares join` again with it.";

/**
 * The join request in `text` (a file's content, or `--request`'s JSON), read with the report's
 * own schema (`RunReportJoinRequestSchema`) and named `source` in its refusals. Refused before any
 * change: text that is not JSON or not a join request, another version of one, a key that is not
 * `ssh-ed25519` and the key alone (options or a comment included), and a damaged field.
 * @throws OpsCrewError `INVALID_INPUT`, ending "Nothing was changed.".
 */
export function readJoinRequest(text: string, source: string): JoinRequest {
  let json: unknown;
  try {
    json = JSON.parse(stripBom(text));
  } catch {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The join request in ${source} is not valid JSON.`,
      NEW_REQUEST,
    );
  }
  const header = (typeof json === "object" && json !== null ? json : {}) as {
    kind?: unknown;
    schemaVersion?: unknown;
  };
  if (header.kind !== "opscrew-join-request") {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `${source} does not hold a join request as \`opscrew shares request\` writes it.`,
      NEW_REQUEST,
    );
  }
  if (header.schemaVersion !== 1) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The join request in ${source} was written by another release of OpsCrew.`,
      UPDATE_BOTH,
    );
  }
  const parsed = RunReportJoinRequestSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  if (issue?.path[0] === "publicKey") {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The deploy key in the join request in ${source} is not one OpsCrew takes: it must be "ssh-ed25519" and the key alone, with no options or comment.`,
      NEW_REQUEST,
    );
  }
  const field = issue?.path.map(String).join(".") ?? "";
  const why = field === "" ? issue?.message : `${field}: ${issue?.message}`;
  throw refusedBeforeChange(
    "INVALID_INPUT",
    `The join request in ${source} is damaged (${why}).`,
    NEW_REQUEST,
  );
}

/**
 * Authorizes the deploy key of the second app that sent `request` on the server OpsCrew created
 * for this project's app and environment (`deps.paths`). Refused before any login: a project that
 * itself runs on another app's server, and every refusal of `firstApp` on this project. Then logs
 * in with this app's own deploy login, inspects the server read-only as a second app does (the
 * deploy user, root through Docker in `SECOND_APP_ROOT_IMAGE`), audited, and plans the join
 * (`planJoin`, given this app's own deploy public key, which the request's key must not be: its
 * findings stop it before any change). The plan is saved and shown (the second
 * app, its repository, its key's fingerprint and what the key can reach), approved by its hash
 * (`host-apply`) and applied as the deploy login; an applied join is audited with the hash, the
 * app and its repository. With `planOnly` it stops after showing the plan.
 * @throws OpsCrewError `PHASE_PRECONDITION` before any change; `APPROVAL_REFUSED` when the plan is
 * not approved, nothing changed.
 */
export async function joinPhase(
  deps: PhaseDeps,
  request: JoinRequest,
  options: { planOnly?: boolean; services?: JoinServices } = {},
): Promise<HostPlanOutcome> {
  const { paths } = deps;
  const ref = await readShares(paths);
  if (ref !== undefined) {
    const first = "facts" in ref ? `"${ref.facts.plan.app.name}"` : `the app in ${ref.root}`;
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `This app itself runs on the server of ${first}, so it can't let another app join that server.`,
      `Run \`opscrew shares join\` in the project of ${first}, whose server OpsCrew created, with this join request.`,
    );
  }
  const which = paths.app === undefined ? {} : { app: paths.app };
  const { environment } = paths;
  const first = await firstApp(deps, { root: paths.root, ...which, environment });
  const name = first.plan.app.name;
  const server = `the server of "${name}"`;
  const firstKey = await readDeployPublicKey(deps, `cannot let another app join ${server}`);
  const { remote, host } = options.services ?? {};
  deps.reporter.step(`Connecting to ${server}`);
  const shell = await appServerShell(
    deps,
    first.plan,
    first.login,
    remote === undefined ? {} : { remote },
  );
  const adapter = secondAppAdapter(host);
  const facts = await inspectOwnHost(
    deps,
    { remote: shell },
    {
      services: { host: adapter },
      phase: "provision",
      detail: `join of "${request.app}"`,
      machine: { noun: server, target: "server" },
    },
  );
  const plan = planJoin(facts, request, { ...which, environment, name }, firstKey);
  const flags = await commandFlags(paths.root, environment, paths.app);
  const command = `opscrew shares join${flags} --request <the same join request>`;
  const outcome = await approveAndApplyHostPlan(deps, {
    plan,
    remote: shell,
    apply: adapter.apply,
    // The step changes only the joined app's lines of the deploy user's keys: no SSH or firewall
    // setting, and this app's own key line stays, pinned.
    verifyLogin: async () => true,
    title: `Let "${request.app}" from ${request.repository} log in to ${server} with its own deploy key`,
    server: "the server",
    planOf: server,
    upToDate: `The deploy key of "${request.app}" is already on ${server}; nothing on it changes.`,
    command,
    phase: "provision",
    secrets: async () => ({}),
    applying: `Authorizing the deploy key of "${request.app}" on ${server}`,
    ...(options.planOnly === true ? { planOnly: true } : {}),
  });
  if (!outcome.applied) return outcome;
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "host join",
    phase: "provision",
    target: outcome.hash,
    decision: "approved",
    detail: `authorized the deploy key of "${request.app}" (environment ${request.environment}) from ${request.repository}`,
  });
  deps.reporter.success(
    `"${request.app}" can now log in to ${server} with its own deploy key. Run \`opscrew design\` and \`opscrew provision\` in its project.`,
  );
  return outcome;
}
