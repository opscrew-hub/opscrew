// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The one server that an install tries before it turns scaling on (feature 100, T10008; ADR 0042,
 * amendment of 2026-12-23, point 14): it is made, the app starts there and is checked, it is deleted,
 * and the step waits until the provider's list is empty. So a credential that can only read, a firewall
 * in front of `app` or a release that doesn't start on a new server shows while the user watches, and
 * not under the first load.
 *
 * `opscrew-pool@<app>` makes and deletes the server, as it does for the scaling controller, which isn't
 * there yet or waits. This step only asks for it in `pool.wanted`. The program lists and deletes only
 * what carries the pool's id, so what is there before the try is the pool's too: an earlier try left it,
 * or it is from before `app` was made anew. Then it is deleted first.
 *
 * It costs money while it exists, so nothing may leave it behind. The step deletes it however the try
 * ends, also when the connection to it is lost. For a step that is killed, or a server that restarts,
 * there is `pool.rehearsal` in `.controllers`: the step holds a lock on it for as long as it runs, and
 * the program, which runs every minute, takes the server away once nobody does.
 */
import type { PoolResource } from "@opscrew/contracts";
import { APP_WAITS_FNS, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { poolSecretsDir } from "./autoscale-pool";
import { APPS_DIR, AUTOSCALE_COPY_PROXY_PORT } from "./constants";
import { COPY_CONTROL_BUSY_EXIT } from "./copy-control";
import { CREATED_NOT_PREPARED_EXIT } from "./created-copies";
import { CREATED_COPY_FAILED_EXIT } from "./created-copy";
import type { AutoscaleFacts } from "./facts";
import { controllersDir, POOL_LOCK_FILE } from "./pool-controller";
import {
  APP_LOCK_FNS,
  EMPTY_POOL_FN,
  EMPTY_POOL_SEC,
  LOCK_WITHIN_SEC,
  POOL_RUN_SEC,
  poolEmptyParams,
  SCALING_WAITS_FN,
  STOP_CREATED_FN,
  STOP_CREATED_SEC,
  STOP_ONE_SEC,
} from "./pool-empty";
import { POOL_REHEARSAL_FILE } from "./pool-files";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, type DesiredAutoscale, type HostStep } from "./types";

/** Root's: the provider and the location where a server was made, ran the app and was deleted. */
const rehearsedFile = (app: string) => `${poolSecretsDir(app)}/rehearsed`;

/** The provider's server has to run within this long; the program itself gives it up after 15 minutes. */
const MADE_WITHIN_SEC = 1500;
/** From then on, how long its first boot and the app's image may take. */
const STARTED_WITHIN_SEC = 1500;
/** The longest one round of `created-copies.sh`, and one start. */
const COPY_WITHIN_SEC = 660;
/** The health check from `app`: 30 requests of 5 seconds, with 2 between. */
const HEALTHY_WITHIN_SEC = 30 * 7;

/**
 * The longest the tried server exists when every wait takes as long as it may: from its create, over
 * both waits with what each may begin right before its end and the health check, to the last run that
 * deletes it. Only a provider that doesn't delete it, or an `app` that is off, makes it longer.
 */
export const LONGEST_TRY_SEC =
  MADE_WITHIN_SEC +
  POOL_RUN_SEC +
  STARTED_WITHIN_SEC +
  2 * COPY_WITHIN_SEC +
  LOCK_WITHIN_SEC +
  HEALTHY_WITHIN_SEC +
  STOP_ONE_SEC +
  LOCK_WITHIN_SEC +
  EMPTY_POOL_SEC;
const LONGEST_TRY_HOURS = Math.ceil(LONGEST_TRY_SEC / 3600);

/** What a try costs at least and at most, for the approval. */
function tryCostText(
  { amount, currency }: { amount: number; currency: string },
  startedHours: boolean,
): string {
  const one = `${amount} ${currency}`;
  const most = `${Number((LONGEST_TRY_HOURS * amount).toFixed(6))} ${currency}`;
  const cost = startedHours
    ? `It costs at least one started hour of that server (${one}), and at most ${LONGEST_TRY_HOURS} (${most}) when every wait takes as long as it may.`
    : `It costs ${one} for each hour that it runs, and at most ${most} when every wait takes as long as it may.`;
  return `${cost} It costs more only if your provider doesn't delete it or app goes off meanwhile.`;
}

/**
 * What the provider has of the pool, for people: what this computer read there (`resources`) and what
 * the program on `app` had at its last look, as neither has to know of all of it yet. The try deletes it
 * first: while nothing scales yet, no copy of the app that serves is on it.
 */
function leftBeforeText(
  facts: AutoscaleFacts | undefined,
  app: string,
  resources: readonly PoolResource[],
): string {
  if (facts?.instances.some((one) => one.app === app && one.timer.active) === true) return "";
  const listed = facts?.pool?.listed?.[app] ?? [];
  // `app` has the ids as they are in its file.
  const servers = new Map([
    ...listed.flatMap(({ name, id }) => (id === undefined ? [] : [[id, { name, id }] as const])),
    ...resources
      .filter(({ kind }) => kind === "server")
      .map(({ name, id }) => [encodeURIComponent(id), { name, id }] as const),
  ]);
  const named = new Set([...servers.values()].map(({ name }) => name));
  const rest = [...resources, ...listed].map(({ name }) => name).filter((name) => !named.has(name));
  const texts = [
    ...[...servers.values()].map(({ name, id }) => `${name} (id ${id})`),
    ...[...new Set(rest)].map((name) => `what is left of ${name}`),
  ];
  if (texts.length === 0) return "";
  // Sorted, so that the plan has the same hash in whatever order they were listed.
  return `First it deletes what your provider still has of this pool, with addresses and disks, as that costs money: ${texts.sort().join(", ")}. `;
}

/** The start of a line that says how far the step is ({@link ApplyOptions.onProgress}). */
export const HOST_PROGRESS_PREFIX = "opscrew.progress=";

const RehearsalParamsSchema = z.strictObject({
  app: AppNameSchema,
  provider: z.string().regex(/^[a-z][a-z0-9-]*$/),
  location: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/),
  /** `app`, or a worker's name. */
  service: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /** The servers it may try, with a space between: `<name>/<address>`, the first free one is it. */
  servers: z
    .string()
    .regex(/^[a-z][a-z0-9-]*\/\d+\.\d+\.\d+\.\d+( [a-z][a-z0-9-]*\/\d+\.\d+\.\d+\.\d+)*$/),
  healthPath: z.string().startsWith("/").optional(),
  host: z.string().min(1).optional(),
});

/** Whether a server was made, ran `app` and was deleted, where the recipe has its servers. */
export function poolRehearsed(
  facts: AutoscaleFacts | undefined,
  app: string,
  at: { provider: string; location: string },
): boolean {
  return facts?.pool?.rehearsed?.[app] === `${at.provider} ${at.location}`;
}

/** Whether `app` has a release for the copies on created servers: none before a deploy with a pool. */
export function hasPoolRelease(facts: AutoscaleFacts | undefined, app: string): boolean {
  return facts?.pool?.releases?.includes(app) === true;
}

/** What the rehearsal makes, for a pool: the servers it may try, each of the same type and price. */
export function rehearsalOf(desired: DesiredAutoscale):
  | {
      service: string;
      servers: { name: string; address: string }[];
      serverType: string;
      hourlyPrice: { amount: number; currency: "EUR" | "USD" };
    }
  | undefined {
  const { pool } = desired;
  if (pool === undefined) return undefined;
  const all = pool.created.servers;
  const service = all.some((server) => server.service === "app") ? "app" : all[0]?.service;
  // The last first: the load asks for the first ones first, and a paid hour keeps this one's place.
  const servers = all.filter((server) => server.service === service).toReversed();
  const slot = pool.slots.find((item) => item.name === servers[0]?.name);
  if (service === undefined || slot === undefined) return undefined;
  const { serverType, hourlyPrice } = slot;
  return {
    service,
    servers: servers.map(({ name, address }) => ({ name, address })),
    serverType,
    hourlyPrice,
  };
}

/**
 * The step that tries one server; undefined for copies on servers that stay. `listed`: what the provider
 * has of the pool, when this computer could ask it.
 */
export function poolRehearsalStep(
  facts: AutoscaleFacts | undefined,
  app: string,
  desired: DesiredAutoscale,
  listed: readonly PoolResource[] = [],
): HostStep | undefined {
  const tries = rehearsalOf(desired);
  const { pool } = desired;
  if (tries === undefined || pool === undefined) return undefined;
  const { service, servers, serverType, hourlyPrice } = tries;
  const inPlace = poolRehearsed(facts, app, pool);
  const web = "copies" in desired ? desired : undefined;
  return {
    id: "pool-rehearsal",
    title: `Try one server on demand: make it (${serverType} at ${pool.provider} in ${pool.location}), start ${service === "app" ? app : `${app}'s worker ${service}`} there, check it and delete it`,
    scope: "app",
    state: inPlace ? "in-place" : "change",
    reason: inPlace
      ? "A server was made there, ran the app and was deleted."
      : `${leftBeforeText(facts, app, listed)}${tryCostText(hourlyPrice, pool.startedHours)} This shows that the pool's credential can make and delete servers, that a new one reaches app over the private network, and that this release starts there. ${service === "app" ? "It gets no request of a visitor." : `The worker may do a few of its jobs there, and ends them before the server is deleted.`} Scaling is only turned on when all of it worked. The server is deleted however the try ends, also if this computer loses its connection to app.`,
    params: {
      app,
      provider: pool.provider,
      location: pool.location,
      service,
      servers: servers.map(({ name, address }) => `${name}/${address}`).join(" "),
      ...(service !== "app" || web === undefined
        ? {}
        : {
            healthPath: web.healthCheckPath,
            ...(web.primaryHost === undefined ? {} : { host: web.primaryHost }),
          }),
    },
  };
}

/** The sentence that says it goes into one of `applyHostPlan`'s, which has its own full stop. */
const FAIL_FN = `fail() { echo "\${1%.}" >&2; exit "\${2:-1}"; }\n`;

/**
 * - `in_the_way`: whether no copy may start now, and why in WAY.
 * - `taken_over`: whether another run takes the whole pool away meanwhile, which deletes the server too.
 * - `slot <name>`: its state, until when, and how many creates in a row failed.
 * - `slot_id <name>`: the id of its server, or of its last one; `-` when it never had one.
 */
const LOOK_FNS = `say() { printf '${HOST_PROGRESS_PREFIX}%s\\n' "$1" 2>/dev/null || true; }
note() { printf 'opscrew.note=%s\\n' "$1" 2>/dev/null || true; }
now() { date -u +%s; }
in_the_way() {
  if data_locked "$APP_DIR" "$APP"; then WAY="the app's encrypted data is locked"
  elif app_held "$APP_DIR"; then WAY="a restore, a rotation, a move or a promotion holds the app"
  elif app_closed "$APP_DIR"; then WAY="the app is closed for maintenance"
  elif app_stopped "$APP_DIR"; then WAY="the app is stopped"
  elif deploys_paused "$APP_DIR"; then WAY="the app's deploys are paused"
  else return 1; fi
}
taken_over() {
  if [ ! -e "$DROPIN_FILE" ]; then return 0; fi
  case "$(head -n 1 "$WANTED_FILE" 2>/dev/null)" in "remove 1" | "remove 1 "*) return 0 ;; *) return 1 ;; esac
}
slot() {
  awk -v name="$1" '$1 == name && NF == 8 { print $2 " " $7 " " $8; found = 1; exit } END { if (!found) print "none - 0" }' "$SLOTS_FILE" 2>/dev/null || echo "none - 0"
}
slot_id() { awk -v name="$1" '$1 == name && NF == 8 { print $3; exit }' "$SLOTS_FILE" 2>/dev/null || true; }
hour_of() { # seconds; as people read it, or nothing
  case "$1" in "" | *[!0-9]*) ;; *) date -u -d "@$1" '+%H:%M UTC' 2>/dev/null || true ;; esac
}
`;

/** How the try ends: its server is deleted, whatever it was that ended it. */
const END_FNS = `# False when something is left. Then the program goes on by itself, as pool.rehearsal stays.
clean_up() {
  stop_created
  # Whoever has the lock starts nothing on a server of a pool that goes.
  if take_lock; then write_wanted "remove 1 $BOOT"; leave_lock; else write_wanted "remove 1 $BOOT"; fi
  if ! empty_pool; then what_is_left; return 1; fi
  # Without its mark another run has taken the pool over, with what it asks for.
  if [ -e "$MARK_FILE" ]; then rm -f "$WANTED_FILE"; fi
}
still_there() { # why the try failed, if it did
  fail "\${LEFT:-Something of the pool} couldn't be deleted at your provider and costs money, so scaling isn't on. app tries it again every minute. If it stays, delete it there.\${WHY:+ $WHY.}\${1:+ Before that: $1}"
}
give_up() { # why
  if taken_over; then
    rm -f "$MARK_FILE"
    fail "Another run takes the servers on demand away, so this one stopped trying them. That run deletes what is there"
  fi
  # A create that failed at the provider may still make the server there, long after this.
  _gu_id=''
  case "$(slot "$NAME")" in "unsure "* | "asked "*) _gu_id=$(slot_id "$NAME"); _gu_id=\${_gu_id:--} ;; esac
  say "It didn't work, so what was made is deleted now."
  if ! clean_up; then still_there "$1"; fi
  rm -f "$MARK_FILE"
  if [ -n "$_gu_id" ]; then
    # With an id of its own it came meanwhile, and is deleted.
    case "$(slot_id "$NAME")" in "" | - | "$_gu_id") fail "The try of a server on demand failed, so scaling isn't on. Your provider lists nothing of it now, and app looks again every minute. $1" ;; esac
  fi
  fail "The try of a server on demand failed, so scaling isn't on. Nothing of it is left at your provider. $1"
}
done_with() {
  # Not after another run took the credential away with the pool.
  [ -e "$DROPIN_FILE" ] || fail "Another run took the servers on demand away meanwhile, so scaling isn't on"
  tmp=$(mktemp "$(dirname "$DONE_FILE")/.rehearsed.XXXXXX")
  printf '%s\\n' "$PROVIDER $LOCATION" > "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$DONE_FILE"
  rm -f "$MARK_FILE"
}
`;

const MAIN = `# A lost connection ends nothing: this goes on, and deletes the server it made.
trap '' HUP PIPE
trap 'exit 143' INT TERM
APP_DIR="$APPS_DIR/$APP"
ctrl="$APP_DIR/.controllers"
recipe="$ctrl/autoscale.json"
for f in "$ctrl" "$APP_LOCK" "$POOL_LOCK" "$MARK_FILE" "$DONE_FILE" "$WANTED_FILE" "$SLOTS_FILE"; do
  [ ! -L "$f" ] || fail "$f must not be a symlink."
done
[ -e "$DROPIN_FILE" ] && [ -f "$POOL_LOCK" ] || fail "The program for servers on demand isn't on app, so none was tried"
if in_the_way; then fail "No server was tried, as $WAY. Run this again once that is over"; fi
[ -f "$ctrl/created/image" ] || fail "No server was tried: app has no release for one yet. Merge OpsCrew's pull request, let it deploy, then run this again"

# With the program's lock, which only then looks at the mark: no run of it sees a mark that nobody holds.
exec 8< "$POOL_LOCK"
flock -w ${LOCK_WITHIN_SEC} 8 || fail "The program for servers on demand is still at work. No server was tried. Run this again in a few minutes"
left_over=no
if [ -e "$MARK_FILE" ]; then left_over=yes; fi
exec 6<> "$MARK_FILE"
chmod 0644 "$MARK_FILE"
flock -n 6 || fail "Another run of OpsCrew is trying a server on demand right now. Run this again once it is done, which can take more than two hours"
exec 8<&-
touch -c "$MARK_FILE"
${SCALING_WAITS_FN}trap scale_again EXIT
if [ "$timer_was" = active ]; then stop_scaling; fi

LEFT="" WHY=""
if ! run_pool; then
  what_is_left
  if [ "$left_over" = no ]; then rm -f "$MARK_FILE"; fi
  fail "No server was tried, as app couldn't ask your provider what the pool has\${WHY:+. $WHY}"
fi
if ! pool_free "$SLOTS_FILE" "$BOOT"; then
  # The scaling controller has servers there: this credential made them, and they run the app.
  if [ "$left_over" = no ] && [ "$timer_was" = active ]; then done_with; exit 0; fi
  say "Deleting what is left from an earlier try, or from before app was made anew."
  if ! clean_up; then still_there ""; fi
fi

NAME="" ADDRESS="" FAILS=0 soonest=""
for f in $SERVERS; do
  IFS=' ' read -r s_state s_until s_fails <<EOL
$(slot "\${f%%/*}")
EOL
  if [ "$s_state" = none ]; then NAME=\${f%%/*} ADDRESS=\${f#*/} FAILS=$s_fails; break; fi
  case "$s_until" in "" | *[!0-9]*) ;; *) if [ -z "$soonest" ] || [ "$s_until" -lt "$soonest" ]; then soonest=$s_until; fi ;; esac
done
if [ -z "$NAME" ]; then
  if [ -e "$MARK_FILE" ]; then rm -f "$WANTED_FILE"; fi
  rm -f "$MARK_FILE"
  when=$(hour_of "$soonest")
  fail "No server was tried: each one of the pool waits until the hour paid for its last one is over, or for its next try. Run this again after \${when:-an hour}"
fi

if ! take_lock; then
  # The program ends what an earlier try asked for, as nothing is left of it.
  if [ "$left_over" = no ]; then rm -f "$MARK_FILE"; fi
  fail "No server was tried: a deploy, a snapshot or another command is at work on app. Run this again in a few minutes"
fi
# What an earlier try asked for is over. Without its mark it is a removal's, which goes first.
if { [ "$left_over" = no ] || [ ! -e "$MARK_FILE" ]; } && taken_over; then give_up ""; fi
if in_the_way; then
  if [ "$left_over" = no ]; then rm -f "$MARK_FILE"; fi
  fail "No server was tried, as $WAY. Run this again once that is over"
fi
write_wanted "wanted 1 $BOOT
$NAME new"
leave_lock
say "Asking your provider for the server $NAME."
until=$(( $(now) + ${MADE_WITHIN_SEC} ))
while :; do
  run_pool || true
  IFS=' ' read -r s_state s_until s_fails <<EOL
$(slot "$NAME")
EOL
  if [ "$s_state" = ready ]; then break; fi
  if [ "$s_fails" != "$FAILS" ] && [ "$s_fails" != 0 ]; then
    why=$(awk -v key="create:$NAME" '$2 == key { sub(/^[^ ]+ [^ ]+ [^ ]+ /, ""); print; exit }' "$ctrl/pool.trouble" 2>/dev/null | sed 's/ OpsCrew tries again in [0-9]* minutes.*$//') || why=""
    give_up "\${why:-No server could be made for $NAME.}"
  fi
  if taken_over; then give_up ""; fi
  if in_the_way; then give_up "It ended early, as $WAY."; fi
  if [ "$(now)" -ge "$until" ]; then
    what_is_left
    give_up "$NAME didn't run within ${MADE_WITHIN_SEC / 60} minutes.\${WHY:+ $WHY.}"
  fi
  sleep 10
done

say "$NAME runs. It installs Docker and joins the private network, then it gets the app's image."
until=$(( $(now) + ${STARTED_WITHIN_SEC} ))
while :; do
  # The image and the files, once the server answers.
  as_deploy timeout ${COPY_WITHIN_SEC} sh "$CREATED_COPIES_SCRIPT" "$APP" round 600 < /dev/null >/dev/null 2>&1 || true
  if taken_over; then give_up ""; fi
  if in_the_way; then give_up "It ended early, as $WAY."; fi
  code=${COPY_CONTROL_BUSY_EXIT} said=""
  if take_lock; then
    # Whoever had the lock may have changed what may run.
    if taken_over; then give_up ""; fi
    if in_the_way; then leave_lock; give_up "It ended early, as $WAY."; fi
    write_wanted "wanted 1 $BOOT
$NAME used"
    # A worker's job gets its time from here on if this is killed.
    touch -c "$MARK_FILE"
    code=0
    said=$(as_deploy timeout ${COPY_WITHIN_SEC} sh "$CREATED_COPIES_SCRIPT" "$APP" start "$NAME" < /dev/null 2>/dev/null 9<&-) || code=$?
    leave_lock
  fi
  case "$code" in
    0) break ;;
    ${CREATED_COPY_FAILED_EXIT}) give_up "The app didn't start on $NAME\${said:+: $said}" ;;
  esac
  if [ "$(now)" -ge "$until" ]; then
    case "$code" in
      ${COPY_CONTROL_BUSY_EXIT}) why="a deploy or another command was at work all the time." ;;
      ${CREATED_NOT_PREPARED_EXIT}) why="the app's image or its files didn't get there." ;;
      *) why="it didn't answer over the private network. Check that nothing in front of app blocks its WireGuard port (UDP)." ;;
    esac
    give_up "The app didn't start on $NAME within ${STARTED_WITHIN_SEC / 60} minutes: $why"
  fi
  sleep 15
done

touch -c "$MARK_FILE"

if [ "$SERVICE" = app ]; then
  # As the scaling controller checks a copy before it gets the first request.
  url="http://$ADDRESS:${AUTOSCALE_COPY_PROXY_PORT}$HEALTH_PATH" healthy=no try=0
  while [ "$try" -lt 30 ]; do
    if [ -n "$PRIMARY_HOST" ]; then
      if curl -fsS --max-time 5 -H "Host: $PRIMARY_HOST" "$url" >/dev/null 2>&1; then healthy=yes; break; fi
    elif curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then healthy=yes; break; fi
    try=$((try + 1))
    sleep 2
  done
  if [ "$healthy" = no ]; then give_up "The app started on $NAME, but its health check ($HEALTH_PATH) didn't answer app's server there."; fi
fi
say "$SERVICE_TEXT works on $NAME. Now it is stopped, and the server is deleted."
if ! clean_up; then still_there ""; fi
IFS=' ' read -r s_state s_until s_fails <<EOL
$(slot "$NAME")
EOL
s_until=$(hour_of "$s_until")
done_with
if [ -n "$s_until" ]; then note "$NAME was made, ran the app and is deleted. The hour paid for it counts until $s_until, and only then OpsCrew makes the next server of that name."; fi`;

/** The scripts of the `pool-rehearsal` step. */
export function poolRehearsalStepScripts(step: HostStep): StepScripts {
  const parsed = RehearsalParamsSchema.safeParse(step.params);
  if (
    !parsed.success ||
    (parsed.data.service === "app") !== (parsed.data.healthPath !== undefined)
  ) {
    throw new OpsCrewError("INVALID_INPUT", 'The "pool-rehearsal" step is invalid.');
  }
  const { app, provider, location, service, servers, healthPath, host } = parsed.data;
  const params = {
    ...poolEmptyParams(app),
    APPS_DIR,
    PROVIDER: provider,
    LOCATION: location,
    SERVICE: service,
    SERVICE_TEXT: service === "app" ? "The app" : `The worker ${service}`,
    SERVERS: servers,
    HEALTH_PATH: healthPath ?? "",
    PRIMARY_HOST: host ?? "",
    POOL_LOCK: `${controllersDir(app)}/${POOL_LOCK_FILE}`,
    MARK_FILE: `${controllersDir(app)}/${POOL_REHEARSAL_FILE}`,
    DONE_FILE: rehearsedFile(app),
  };
  const done = `[ "$(head -n 1 "$DONE_FILE" 2>/dev/null)" = "$PROVIDER $LOCATION" ]`;
  return {
    check: buildScript(
      "pool-rehearsal.check",
      params,
      `if ${done}; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "pool-rehearsal.apply",
      params,
      `${FAIL_FN}${APP_WAITS_FNS}${LOOK_FNS}${APP_LOCK_FNS}${EMPTY_POOL_FN}${STOP_CREATED_FN}${END_FNS}${MAIN}`,
    ),
    verify: buildScript(
      "pool-rehearsal.verify",
      params,
      `${FAIL_FN}${done} || fail "No server on demand was tried for $APP." 5`,
    ),
    doing: `trying a server on demand for ${app}`,
    // Two waits for a lock and one more run of the program at the start, what an earlier try left, both
    // waits with what each may begin right before its end, the health check, and the end.
    timeoutMs:
      (3 * LOCK_WITHIN_SEC +
        POOL_RUN_SEC +
        2 * (STOP_CREATED_SEC + LOCK_WITHIN_SEC + EMPTY_POOL_SEC) +
        MADE_WITHIN_SEC +
        POOL_RUN_SEC +
        STARTED_WITHIN_SEC +
        2 * COPY_WITHIN_SEC +
        LOCK_WITHIN_SEC +
        HEALTHY_WITHIN_SEC) *
      1000,
  };
}
