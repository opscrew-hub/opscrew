// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The store of an app's deploy secrets on its own server (`environment.secrets: server`, feature
 * 122): one file per secret in a folder that only the deploy user enters, and the host plan that
 * writes it, approved by its hash. The plan holds the secrets' names, which of them are new, changed
 * or removed, and a random version id; no value, and nothing computed from one. Values go to the
 * server on standard input alone.
 *
 * `/srv/apps/<app>/.deploy-secrets` is a link to the folder of the set in use,
 * `.deploy-secrets-<version>`: a new set is written whole beside it, and the link then changes over in
 * one rename. A write that stops anywhere leaves the old set as it was.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { callOptions, type HostPrivilege, rootCall } from "./privilege";
import { asDeployUser, asLogin, buildScript, FAIL_FUNCTION } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
  spaceList,
} from "./types";

/** The store in the app's folder: a link to the folder of the set in use. */
export const DEPLOY_SECRETS_STORE = ".deploy-secrets";
/** Held alone while a set is written and removed, and shared while a deploy reads one. */
export const DEPLOY_SECRETS_LOCK = ".deploy-secrets.lock";
/** Beside the store: the version id of the set the last deploy that worked read. */
export const DEPLOY_SECRETS_USED = ".deploy-secrets.used";
/** The file beside a set's secrets with its version id, its time and its names. */
export const DEPLOY_SECRETS_VERSION_FILE = "version";

/** A set's version id: 16 random lower-case letters and digits. */
const VERSION_RE = /^[a-z0-9]{16}$/;
const NAME_RE = /^OPSCREW_[A-Z0-9_]{1,200}$/;
/** As much as any Git host takes for one, several times over. */
const MAX_VALUE_BYTES = 256 * 1024;
const LOOK_TIMEOUT_MS = 60_000;

/** True for a set's version id. */
export const isDeploySecretsVersion = (text: string): boolean => VERSION_RE.test(text);

/** True for deploy secrets the store takes, by their unprefixed names (`OPSCREW_APP_ENV`). */
export function areDeploySecrets(values: Readonly<Record<string, string>>): boolean {
  return Object.entries(values).every(
    ([name, value]) =>
      NAME_RE.test(name) &&
      !value.includes("\0") &&
      Buffer.byteLength(value, "utf8") <= MAX_VALUE_BYTES,
  );
}

/** `values` for a script's standard input: `<name> <base64>` a line, sorted by name. */
export function deploySecretLines(values: Readonly<Record<string, string>>): string {
  return Object.keys(values)
    .sort()
    .map((name) => `${name} ${Buffer.from(values[name] ?? "", "utf8").toString("base64")}\n`)
    .join("");
}

/** What the store on the server has, by names alone. */
export interface DeploySecretsLook {
  /**
   * `whole`: a set with its version id and every file it names, for the deploy user alone; `none`;
   * or `damaged`, which is written anew in full.
   */
  state: "whole" | "none" | "damaged";
  /** The set's version id; only of a whole store. */
  version?: string;
  /** When it was written, by the server's clock. */
  time?: string;
  /** The secrets in it. */
  names: string[];
  /** The version id of the set the last deploy that worked read; absent before the first one. */
  used?: string;
  /** Those of the given values that the store has already, byte for byte. */
  same: string[];
  /** The folder of another set is beside a whole store or none: a write or a removal was cut off. */
  left?: true;
}

/**
 * Shell functions over `$DIR`, the app's folder. `whole` succeeds when the store is, and then `$id`
 * and `$names` are its version id and names. `left` succeeds with the folder of a set beside the one
 * in use.
 */
const STORE_FUNCTIONS = `${FAIL_FUNCTION}
STORE="$DIR/${DEPLOY_SECRETS_STORE}"
whole() {
  id='' names=''
  [ -L "$STORE" ] && [ -d "$STORE/" ] && [ -f "$STORE/${DEPLOY_SECRETS_VERSION_FILE}" ] || return 1
  id=$(sed -n 's/^id=\\([a-z0-9]\\{16\\}\\)$/\\1/p' "$STORE/${DEPLOY_SECRETS_VERSION_FILE}") || return 1
  names=$(sed -n 's/^names=\\([A-Z0-9_ ]*\\)$/\\1/p' "$STORE/${DEPLOY_SECRETS_VERSION_FILE}") || return 1
  [ -n "$id" ] || return 1
  for name in $names; do [ -f "$STORE/$name" ] && [ -r "$STORE/$name" ] || return 1; done
  # Nothing in it, nor the folder itself, for anyone but this user.
  [ -z "$(find -H "$STORE" \\( -perm /077 -o ! -user "$(id -u)" \\) -print 2>/dev/null | head -n 1)" ]
}
# The folder of another set is there, and no write that is still going on made it.
left() {
  [ -r "$STORE.lock" ] && (
    flock -sn 7 || exit 1
    now=$(readlink "$STORE" || true)
    for other in "$STORE"-*; do
      if [ -e "$other" ] || [ -L "$other" ]; then [ "$other" = "$DIR/$now" ] || exit 0; fi
    done
    exit 1
  ) 7< "$STORE.lock"
}`;

/** Reads what the store has: values on standard input are only compared there, never written. */
function lookScript(app: string): string {
  return buildScript(
    "deploy-secrets.look",
    { DIR: `${APPS_DIR}/${app}` },
    `${STORE_FUNCTIONS}
sed -n '1s/^\\([a-z0-9]\\{16\\}\\)$/used=\\1/p' "$DIR/${DEPLOY_SECRETS_USED}" 2>/dev/null || true
if whole; then
  echo state=whole
  echo "version=$id"
  sed -n 's/^time=\\([0-9TZ:-]*\\)$/time=\\1/p' "$STORE/${DEPLOY_SECRETS_VERSION_FILE}"
  for name in $names; do echo "name=$name"; done
  while read -r name data; do
    case " $names " in *" $name "*) ;; *) continue ;; esac
    if printf '%s' "$data" | base64 -d | cmp -s - "$STORE/$name"; then echo "same=$name"; fi
  done
  if left; then echo left=yes; fi
else
  cat > /dev/null
  if [ -e "$STORE" ] || [ -L "$STORE" ]; then
    echo state=damaged
  else
    echo state=none
    if left; then echo left=yes; fi
  fi
fi`,
  );
}

const LookLinesSchema = z.array(
  z.tuple([z.enum(["state", "version", "time", "name", "same", "used", "left"]), z.string()]),
);

/**
 * Looks at the store of `app` over `remote`, the deploy user's login, or with `privilege` the login
 * that becomes root that way and then the deploy user; changes nothing. `values`, the deploy secrets
 * as they should be, are compared on the server, so the answer names those it has.
 * @throws OpsCrewError `COMMAND_FAILED`, without the command's own error: it carried the values.
 */
export async function readDeploySecrets(
  remote: RemoteExec,
  app: string,
  values: Readonly<Record<string, string>> = {},
  privilege?: Exclude<HostPrivilege, "docker">,
): Promise<DeploySecretsLook> {
  AppNameSchema.parse(app);
  if (!areDeploySecrets(values)) throw invalidValues();
  const failed = () =>
    new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew couldn't read which deploy secrets the app's server has. Nothing was changed.",
      { hint: "Check that the server is reachable over SSH, then run the command again." },
    );
  let stdout: string;
  try {
    const script = lookScript(app);
    const input = deploySecretLines(values);
    const call =
      privilege === undefined
        ? { command: asLogin(script), input }
        : rootCall(privilege, asDeployUser(script), input, undefined);
    const result = await remote.run(call.command, callOptions(call, LOOK_TIMEOUT_MS));
    if (result.exitCode !== 0) throw failed();
    stdout = result.stdout;
  } catch {
    throw failed();
  }
  const lines = LookLinesSchema.safeParse(
    stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const all = (key: string) =>
    (lines.data ?? []).filter(([name]) => name === key).map(([, value]) => value);
  const [state] = all("state");
  const [version] = all("version");
  const [time] = all("time");
  const [used] = all("used");
  if (state !== "whole" && state !== "none" && state !== "damaged") throw failed();
  return {
    state,
    ...(version === undefined ? {} : { version }),
    ...(time === undefined ? {} : { time }),
    names: all("name"),
    same: all("same"),
    ...(used === undefined ? {} : { used }),
    ...(all("left").length === 0 ? {} : { left: true as const }),
  };
}

/** How a new set differs from the one on the server, by names. */
export interface DeploySecretsChange {
  /** The id of the set to write; the server's own when nothing changes. */
  version: string;
  /** What {@link readDeploySecrets} found, with `values` given. */
  look: DeploySecretsLook;
  /** The names of the values given: those the new set has with these values. */
  given: readonly string[];
  /**
   * The store's other names that stay as they are there. A damaged store can't be relied on for
   * them, so they go with it, and the plan names them.
   */
  keep: readonly string[];
  /** `root`: the login becomes root and runs the step as the deploy user; default: it is deploy's own. */
  runAs?: "login" | "root";
}

const ParamsSchema = z.strictObject({
  app: AppNameSchema,
  runAs: z.enum(["login", "root"]),
  /** Empty for a plan that removes the store. */
  version: z.union([z.literal(""), z.string().regex(VERSION_RE)]),
  /** The version on the server when the plan was made; empty for none, or a damaged one. */
  before: z.union([z.literal(""), z.string().regex(VERSION_RE)]),
  /** The names whose values are sent. */
  write: spaceList.pipe(z.array(z.string().regex(NAME_RE))),
  /** The names taken over from the set on the server. */
  keep: spaceList.pipe(z.array(z.string().regex(NAME_RE))),
});

const CUT_OFF = "what a cut-off write left of another set is removed";

/** The host plan that writes the store of `app`: one step, or one in place when nothing changes. */
export function planDeploySecrets(app: string, change: DeploySecretsChange): HostPlan {
  AppNameSchema.parse(app);
  const { look, given, version } = change;
  const sorted = (names: Iterable<string>) => [...new Set(names)].sort();
  const there = look.state === "whole" ? look.names : [];
  const kept = there.filter((name) => !given.includes(name) && change.keep.includes(name));
  const same = given.filter((name) => there.includes(name) && look.same.includes(name));
  const added = sorted(given.filter((name) => !there.includes(name)));
  const changed = sorted(given.filter((name) => there.includes(name) && !same.includes(name)));
  const removed = sorted(there.filter((name) => !given.includes(name) && !kept.includes(name)));
  const unchanged =
    look.state === "whole" &&
    look.left !== true &&
    added.length + changed.length + removed.length === 0;
  const unknown = sorted(change.keep.filter((name) => !given.includes(name)));
  const list = (what: string, names: readonly string[]) =>
    names.length === 0 ? [] : [`${what}: ${names.join(", ")}`];
  const reason = [
    ...(look.state === "damaged"
      ? [
          "what is there is damaged or open to others, so every secret this computer has is written again",
          ...list("not kept if it was there, since this computer doesn't have it", unknown),
        ]
      : []),
    ...(look.left === true ? [CUT_OFF] : []),
    ...list("new", added),
    ...list("changed", changed),
    ...list("removed", removed),
    ...list("unchanged", sorted([...same, ...kept])),
  ].join("; ");
  const step: HostStep = {
    id: "deploy-secrets",
    title: `Keep the app's deploy secrets in ${APPS_DIR}/${app}/${DEPLOY_SECRETS_STORE}, which only the login deploy can read (version ${version})`,
    state: unchanged ? "in-place" : "change",
    scope: "app",
    ...(reason === "" ? {} : { reason }),
    params: {
      app,
      runAs: change.runAs ?? "login",
      version,
      before: look.state === "whole" ? (look.version ?? "") : "",
      write: [...added, ...changed].sort().join(" "),
      keep: sorted([...same, ...kept]).join(" "),
    },
  };
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [step],
  };
}

/**
 * The host plan that removes the store of `app`, once its deploys read their secrets at the Git host
 * again: one step, in place when there is nothing to remove.
 */
export function planDeploySecretsRemoval(
  app: string,
  look: DeploySecretsLook,
  runAs: "login" | "root" = "login",
): HostPlan {
  AppNameSchema.parse(app);
  const names = [...look.names].sort();
  const reason = [
    ...(names.length === 0 ? [] : [`removed: ${names.join(", ")}`]),
    ...(look.left === true ? [CUT_OFF] : []),
  ].join("; ");
  const step: HostStep = {
    id: "deploy-secrets",
    title: `Remove the app's deploy secrets from ${APPS_DIR}/${app}/${DEPLOY_SECRETS_STORE}`,
    state: look.state === "none" && look.left !== true ? "in-place" : "change",
    scope: "app",
    ...(reason === "" ? {} : { reason }),
    params: {
      app,
      runAs,
      version: "",
      before: look.state === "whole" ? (look.version ?? "") : "",
      write: "",
      keep: "",
    },
  };
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    findings: [],
    steps: [step],
  };
}

/** The names of the values a plan's `deploy-secrets` step sends: what its apply has to be given. */
export function deploySecretsToSend(plan: HostPlan): string[] {
  const step = plan.steps.find(({ id, state }) => id === "deploy-secrets" && state === "change");
  return step === undefined ? [] : paramsOf(step).write;
}

function paramsOf(step: HostStep): z.output<typeof ParamsSchema> {
  const parsed = ParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", 'The host plan\'s "deploy-secrets" step is invalid.');
  }
  return parsed.data;
}

function invalidValues(): OpsCrewError {
  return new OpsCrewError("INVALID_INPUT", INVALID_DEPLOY_SECRETS);
}

/** What an unusable set is told; never with a value. */
export const INVALID_DEPLOY_SECRETS = `Each deploy secret needs a name that starts with OPSCREW_, and a text without NUL bytes of at most ${MAX_VALUE_BYTES / 1024} KiB.`;

/** The check, apply and verify scripts of the `deploy-secrets` step, all run as the deploy user. */
export function deploySecretsStepScripts(step: HostStep): StepScripts {
  const { app, version, before, write, keep } = paramsOf(step);
  if (version === "") return removalScripts(app, before);
  const params = {
    DIR: `${APPS_DIR}/${app}`,
    VERSION: version,
    BEFORE: before,
    WRITE: write.join(" "),
    KEEP: keep.join(" "),
    NAMES: [...write, ...keep].sort().join(" "),
  };
  const done = `whole && [ "$id" = "$VERSION" ] && [ "$names" = "$NAMES" ]`;
  return {
    check: buildScript(
      "deploy-secrets.check",
      params,
      `${STORE_FUNCTIONS}
if ${done}; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "deploy-secrets.apply",
      params,
      `umask 077
trap '' HUP
${STORE_FUNCTIONS}
[ "$(id -un)" = deploy ] || fail "the deploy secrets are written as the login deploy, and this is another one"
cd "$DIR" 2>/dev/null || fail "the app's folder $DIR isn't there"
exec 9>${DEPLOY_SECRETS_LOCK}
flock -w 60 9 || fail "another command or a deploy still uses the deploy secrets"
if whole; then now=$id; else now=''; fi
[ "$now" = "$BEFORE" ] || fail "the deploy secrets on the server changed since this plan was made, so nothing was written"
new="${DEPLOY_SECRETS_STORE}-$VERSION"
link="$new.link"
trap 'rm -rf "$new" "$link"' EXIT
rm -rf "$new" "$link"
mkdir "$new"
for name in $WRITE; do
  given='' data=''
  # A line cut off by a lost connection has no end, and read says so.
  read -r given data && [ "$given" = "$name" ] || fail "the values didn't arrive as planned, so nothing was written"
  printf '%s' "$data" | base64 -d > "$new/$name" || fail "$name couldn't be written"
done
for name in $KEEP; do cat "$STORE/$name" > "$new/$name" || fail "$name couldn't be kept"; done
{
  echo "id=$VERSION"
  echo "time=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "names=$NAMES"
} > "$new/${DEPLOY_SECRETS_VERSION_FILE}"
# On the disk before it is the one in use.
sync
ln -s "$new" "$link"
# Never OpsCrew's own: the store is a link.
[ -L "$STORE" ] || rm -rf "$STORE"
mv -fT "$link" "$STORE"
trap - EXIT
for old in ${DEPLOY_SECRETS_STORE}-*; do
  [ "$old" = "$new" ] || rm -rf "$old"
done`,
    ),
    verify: buildScript(
      "deploy-secrets.verify",
      params,
      `${STORE_FUNCTIONS}
${done} || fail "the deploy secrets on the server aren't the ones this plan wrote"`,
    ),
    secrets: { names: ["deploySecrets"], required: write.length > 0 },
    asDeploy: true,
    doing: "writing the app's deploy secrets",
    timeoutMs: 2 * 60_000,
  };
}

/** The scripts of a `deploy-secrets` step that removes the store ({@link planDeploySecretsRemoval}). */
function removalScripts(app: string, before: string): StepScripts {
  const params = { DIR: `${APPS_DIR}/${app}`, BEFORE: before };
  const gone = `[ ! -e "$STORE" ] && [ ! -L "$STORE" ] && ! left`;
  return {
    check: buildScript(
      "deploy-secrets.check",
      params,
      `${STORE_FUNCTIONS}
if ${gone}; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "deploy-secrets.apply",
      params,
      `trap '' HUP
${STORE_FUNCTIONS}
[ "$(id -un)" = deploy ] || fail "the deploy secrets are removed as the login deploy, and this is another one"
cd "$DIR" 2>/dev/null || fail "the app's folder $DIR isn't there"
exec 9>${DEPLOY_SECRETS_LOCK}
flock -w 60 9 || fail "another command or a deploy still uses the deploy secrets"
if whole; then now=$id; else now=''; fi
[ "$now" = "$BEFORE" ] || fail "the deploy secrets on the server changed since this plan was made, so nothing was removed"
rm -f ${DEPLOY_SECRETS_USED}
if [ -L "$STORE" ]; then rm -f "$STORE"; else rm -rf "$STORE"; fi
for old in ${DEPLOY_SECRETS_STORE}-*; do
  rm -rf "$old"
done`,
    ),
    verify: buildScript(
      "deploy-secrets.verify",
      params,
      `${STORE_FUNCTIONS}
${gone} || fail "the deploy secrets are still on the server"`,
    ),
    secrets: { names: ["deploySecrets"], required: false },
    asDeploy: true,
    doing: "removing the app's deploy secrets",
    timeoutMs: 2 * 60_000,
  };
}
