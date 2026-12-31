// OpsCrew's uptime check, a Cloudflare Worker (`opscrew-uptime`) that a Cron Trigger runs every
// 5 minutes. OpsCrew uploads the same script to every account that uses it, and replaces it.
//
// Each app that sets `observability.check.runner: cloudflare` has an entry in the Workers KV
// namespace bound as UPTIME (`entry:<id>`, its hostnames and health path) and its webhook's address
// in its own Worker secret. Each run fetches each hostname once, and one behind Cloudflare Access
// with a health path of its own at `/` too. The first failure marks it `suspect` in `state:<id>`; a
// second in a row marks it `down` and posts to the app's webhook; a success clears `suspect`
// silently and posts "up again" after `down`. Whether it is still behind Access has a state and
// posts of its own (`open`), so neither hides the other. The state is written only when it changes,
// and a change that posts only after the webhook accepted the post.
//
// The servers an entry lists check their own disk, snapshots, restore drills, certificates and
// credentials, and send `POST /report` to the Worker's workers.dev address on a change, and once a
// day: signed with the environment's report key (in the entry's secret), within 5 minutes of the
// Worker's clock, and newer than the last one kept. The `fetch` handler posts each check whose
// status changed, with the Actions check's texts, and only then keeps the report in
// `report:<id>/<server>`, with its time as the key's metadata. The cron posts once when a
// server's reports stop for more than 26 hours, and once when they resume. Each key has one
// writer: `report:` keys the `fetch` handler, `state:` keys the cron.
//
// A message holds only fixed sentences, names, hostnames, status codes, figures and times: never
// what the app answered, never an address, never a report's body and never a secret. It has no
// imports.

/** The free plan's subrequests per run: the fetches, then the posts. */
const SUBREQUESTS = 50;

/** The requests one run asks hostnames with ({@link requestsOf}), leaving 10 for posts. */
const MAX_REQUESTS = 40;

/** Fetches at once, under the 6 open connections a run has. */
const POOL = 5;

const TIMEOUT_MS = 10_000;

/** The most each webhook takes: Slack's and Discord's in characters, ntfy's in bytes. */
const WEBHOOK_LIMITS = { slack: 4000, discord: 2000, ntfy: 4096 };

const ENTRY = "entry:";
const STATE = "state:";
const REPORT = "report:";
const STOPPED = "stopped:";

/**
 * The most a report's body holds, in bytes: the largest report the servers' step allows (40
 * certificates and 64 credentials, each at its longest) is about 25 KB, well under it.
 */
export const MAX_BODY = 65_536;

/** How far a report's time may be from the Worker's clock. */
const SKEW_MS = 5 * 60_000;

/** How long a listed server may stay silent: its daily heartbeat, and two hours. */
const HEARTBEAT_MS = 26 * 3_600_000;

/** The test-only `heartbeatMinutes` an entry may set instead (the live test's), in minutes. */
const HEARTBEAT_MINUTES = { min: 5, max: 1560 };

/** The Actions check's thresholds (`CHECK_THRESHOLDS`), which the servers apply. */
export const DISK_WARN = 85;
export const DISK_HIGH = 95;
export const CERT_DAYS = 14;

/** `<owner>/<repo>/<app>/<env>`. */
const ENTRY_ID = /^[^/\s]+\/[^/\s]+\/[^/\s]+\/[^/\s]+$/;
const UNIX_SECONDS = /^\d{1,12}$/;
/** A report key, or an HMAC-SHA256: 32 bytes in hex. */
const HEX_32 = /^[0-9a-f]{64}$/i;

/** The statuses that fail; any other passes. */
const FAILING = new Set([
  "warn",
  "high",
  "failed",
  "copy-failed",
  "late",
  "expired",
  "old",
  "alert",
]);

/** Why the last scheduled drill failed, by its result: check.mjs's `DRILL_FAILURES`. */
export const DRILL_FAILURES = {
  "not-restored": "the snapshot did not restore.",
  unhealthy:
    "the app did not become healthy on the restored data, with no internet and none of production's .env values.",
  failed: "the copy could not be made, cut off from the internet or started.",
};

/** Fixed sentences for each controller alert action: check.mjs's `CONTROLLER_ALERTS`. */
export const CONTROLLER_ALERTS = {
  "rollback-once": {
    title: "rolled back after a crash loop",
    what: "rolled the app back once to the previous release after a crash loop and paused automatic deploys.",
  },
  "stop-schema-unknown": {
    title: "stopped rollback (unknown schema compatibility)",
    what: "stopped without rolling back because schema compatibility with the previous release could not be established.",
  },
  "stop-invalid-target": {
    title: "stopped rollback (invalid rollback target)",
    what: "stopped without rolling back because the recorded previous release digest was missing or invalid.",
  },
  disarmed: {
    title: "saw a new crash loop while disarmed",
    what: "detected a new crash loop while disarmed after an earlier automatic rollback, so it took no further action.",
  },
  "already-rolled-back": {
    title: "stopped rollback (release already rolled back once)",
    what: "stopped without rolling back again because this release has already been automatically rolled back once.",
  },
  "recipe-changed": {
    title: "refused to run (recipe hash changed)",
    what: "refused to run because its installed recipe file no longer matches the approved SHA-256 hash.",
  },
  "refused-state": {
    title: "refused to act (unreachable copy or invalid state)",
    what: "refused to act because a copy could not be reached or the observed state was invalid.",
  },
  "refused-budget": {
    title: "refused to scale out (monthly budget cap)",
    what: "refused to scale out while a trigger stayed hot because adding a copy would exceed the monthly budget cap.",
  },
  "rollback-failed": {
    title: "couldn't finish its rollback",
    what: "started to roll the app back after a crash loop and couldn't finish. It won't try again, deploys stay paused, and the app may be down or missing a server. `npx opscrew status` shows where it stopped; `npx opscrew rollback --env <env>` puts the app on an earlier release now, also while deploys are paused.",
  },
};

/** check.mjs's hints, by check. */
export const HINTS = {
  disk: "Old container images and logs usually fill it. To see more, run `npx opscrew status` in this repository; on the server, `docker system df` shows what Docker keeps.",
  snapshot:
    "To see why, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. The snapshot's output stays on the server, in .snapshots/scheduled.log in the app's folder.",
  drill:
    "To see why, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod; `npx opscrew restore --drill` runs a drill now. Each drill's line stays on the server, in .snapshots/drills.log in the app's folder.",
  certificate:
    "Certificates are normally renewed 30 days before they expire, so this one's renewal is failing. To see why, run `npx opscrew status` in this repository; on a server, `npx opscrew logs --service edge` shows the reverse proxy's lines.",
  controller:
    "To see the controller state and recent actions, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. After an automatic rollback, push a fix and run `npx opscrew rollback --env <env> --resume` to resume deploys and re-arm the controller. Each action stays on the server, in .controllers/actions.log in the app's folder.",
};

/** The same for `pool`, the program that makes and deletes the servers on demand: check.mjs's. */
export const POOL_ALERTS = {
  "refused-state": {
    title: "has a server on demand that needs a look",
    what: "couldn't make, check or delete a server on demand for 10 minutes. A server it made costs money until it is deleted.",
  },
  "refused-budget": {
    title: "refused to make a server on demand (its price)",
    what: "made no server on demand, because its price is above the one you approved, is in another currency or can't be read.",
  },
};

export const POOL_HINT =
  "To see which server it is about and why, run `npx opscrew status` in this repository, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod. Each action stays on the server, in .controllers/actions.log in the app's folder.";

/** How a credential's date came about: check.mjs's `CREDENTIAL_DATES`. */
export const CREDENTIAL_DATES = {
  rotated: "was last rotated",
  made: "was made",
  "first-deploy": "dates from the first deploy,",
};

/**
 * One run: every entry's hostnames, their posts, the servers whose reports stopped or resumed,
 * and the states that changed.
 */
export async function runUptime(env, io) {
  const kv = env.UPTIME;
  const now = io.now();
  // One list of every key: the entries, and each server's last report time, in its metadata.
  const { keys } = await kv.list();
  const reported = new Map(
    keys
      .filter(({ name }) => name.startsWith(REPORT))
      .map(({ name, metadata }) => [name, metadata]),
  );
  const stoppedKeys = new Set(
    keys.filter(({ name }) => name.startsWith(STOPPED)).map(({ name }) => name),
  );
  const loaded = await Promise.all(
    keys
      .filter(({ name }) => name.startsWith(ENTRY))
      .map(async ({ name }) => {
        const id = name.slice(ENTRY.length);
        const [entry, state, appStopped] = await Promise.all([
          kv.get(name, "json"),
          kv.get(STATE + id, "json"),
          stoppedKeys.has(STOPPED + id) ? kv.get(STOPPED + id, "json") : Promise.resolve(null),
        ]);
        return { id, entry, state, appStopped };
      }),
  );

  const entries = [];
  for (const { id, entry, state, appStopped } of loaded) {
    if (entry === null) continue; // removed since the list
    const secret = env[entry.secret];
    if (typeof secret !== "string") {
      console.log(`${id}: its webhook secret ${entry.secret} is not set, so this run skips it.`);
      continue;
    }
    const hook = hookOf(secret);
    if (hook === undefined) {
      console.log(`${id}: its webhook secret ${entry.secret} is not valid, so this run skips it.`);
      continue;
    }
    const old = state?.hosts ?? {};
    // A hostname or server no longer in the entry leaves the state now, with no message.
    const next = {};
    for (const { hostname } of entry.hosts) if (old[hostname]) next[hostname] = old[hostname];
    const wasStopped = state?.stopped ?? {};
    const stopped = {};
    for (const { id: server } of entry.servers ?? []) {
      if (wasStopped[server]) stopped[server] = wasStopped[server];
    }
    const wasUnasked = state?.unasked ?? {};
    const unasked = {};
    const wasOpen = state?.open ?? {};
    const open = {};
    for (const { hostname, access } of entry.hosts) {
      if (wasUnasked[hostname]) unasked[hostname] = wasUnasked[hostname];
      if (access === true && wasOpen[hostname]) open[hostname] = wasOpen[hostname];
    }
    const changed =
      Object.keys(old).some((hostname) => next[hostname] === undefined) ||
      Object.keys(wasStopped).some((server) => stopped[server] === undefined) ||
      Object.keys(wasUnasked).some((hostname) => unasked[hostname] === undefined) ||
      Object.keys(wasOpen).some((hostname) => open[hostname] === undefined);
    entries.push({
      id,
      entry,
      hook,
      old,
      next,
      stopped,
      unasked,
      open,
      appStopped: typeof appStopped?.since === "string" ? appStopped : null,
      clearStopped: false,
      changed,
      tried: new Set(),
    });
  }

  const tries = entries.flatMap((e) => e.entry.hosts.map((host) => ({ e, host })));
  let requests = 0;
  const past = tries.findIndex(({ host }) => {
    if (requests + requestsOf(host) > MAX_REQUESTS) return true;
    requests += requestsOf(host);
    return false;
  });
  if (past !== -1) {
    console.log(
      `${tries.length} hostnames are listed, more than one run can check with ${MAX_REQUESTS} requests, so the last ${tries.length - past} are not checked.`,
    );
    tries.length = past;
  }
  for (const { e, host } of tries) e.tried.add(host.hostname);
  const answers = await pool(tries, ({ host }) => tryHost(host, io.fetch));

  let budget = SUBREQUESTS - requests;
  for (const [i, { e, host }] of tries.entries()) {
    const { hostname } = host;
    const { app: reason, open } = answers[i];
    const current = e.old[hostname];
    const name = label(e.entry);
    if (host.access === true) budget = await followAccess(e, hostname, open, budget, now, io.fetch);
    // What this run couldn't ask: the app, or whether Access is in front of an app that answers.
    const unsure = host.access === true && open === undefined && reason === null;
    const unasked = reason === LOGIN ? LOGIN : unsure ? UNSURE : null;
    if (unasked !== null) {
      console.log(`${e.id}: ${hostname} was not fully checked: ${unasked}.`);
    }
    if ((e.unasked[hostname]?.reason ?? null) !== unasked) {
      if (unasked === null) delete e.unasked[hostname];
      else e.unasked[hostname] = { since: iso(now), reason: unasked };
      e.changed = true;
    }
    // Nothing is known of the app, so its state stays as it was.
    if (reason === LOGIN) continue;
    if (reason === CLOSED) {
      // `opscrew maintenance on` closed the app, whatever it was before: said once, never as down.
      if (current?.status === "closed" || budget === 0) continue;
      budget--;
      const message = {
        down: false,
        title: `OpsCrew uptime check: ${name} is closed for maintenance`,
        text: `OpsCrew uptime check: ${name} is closed for maintenance on ${hostname} and shows its maintenance page there.`,
      };
      if (!(await post(e, message, io.fetch))) continue;
      e.next[hostname] = { status: "closed", since: iso(now), reason };
      e.changed = true;
      continue;
    }
    if (reason !== null) {
      if (current?.status === "down") continue;
      if (current?.status === "stopped") {
        if (e.appStopped !== null) continue;
        // The server reported running (stopped:<id> cleared), yet the probe still fails:
        // treat as a new failure so a real outage after a failed deploy is never swallowed,
        // while keeping `stoppedSince` so a prompt recovery still posts "runs again" (N2).
        e.next[hostname] = {
          status: "suspect",
          since: iso(now),
          reason,
          stoppedSince: current.since,
        };
        e.changed = true;
        continue;
      }
      if (e.appStopped !== null) {
        if (budget === 0) continue;
        budget--;
        const locked = e.appStopped.locked === true;
        const message = locked
          ? {
              down: false,
              title: `OpsCrew uptime check: ${name} is locked after a restart`,
              text: `OpsCrew uptime check: ${name} on ${hostname} is waiting for its encrypted data to unlock (since ${utc(e.appStopped.since)}).`,
            }
          : {
              down: false,
              title: `OpsCrew uptime check: ${name} is stopped on purpose`,
              text: `OpsCrew uptime check: ${name} is stopped on purpose on ${hostname} (since ${utc(e.appStopped.since)}).`,
            };
        if (!(await post(e, message, io.fetch))) continue;
        e.next[hostname] = {
          status: "stopped",
          since: e.appStopped.since,
          reason,
          ...(locked ? { locked: true } : {}),
        };
        e.changed = true;
        continue;
      }
      if (current === undefined || current.status === "closed") {
        e.next[hostname] = { status: "suspect", since: iso(now), reason };
        e.changed = true;
        continue;
      }
      // From suspect to down: the change counts once its post is accepted.
      if (budget === 0) continue;
      budget--;
      const message = {
        down: true,
        title: `OpsCrew uptime check: ${name} is down`,
        text: `OpsCrew uptime check: ${name} is down on ${hostname}: ${reason}, since ${utc(current.since)}. Run npx opscrew status to see more.`,
      };
      if (!(await post(e, message, io.fetch))) continue;
      e.next[hostname] = { status: "down", since: current.since, reason };
      e.changed = true;
      continue;
    }
    if (current === undefined) continue;
    if (current.status === "suspect") {
      if (current.stoppedSince !== undefined) {
        if (budget === 0) continue;
        budget--;
        const message = {
          down: false,
          title: `OpsCrew uptime check: ${name} runs again`,
          text: `OpsCrew uptime check: ${name} runs again on ${hostname}, after ${duration(now - Date.parse(current.stoppedSince))}.`,
        };
        if (!(await post(e, message, io.fetch))) continue;
      }
      delete e.next[hostname];
      e.changed = true;
      continue;
    }
    // From down or stopped to up: the change counts once its post is accepted.
    if (budget === 0) continue;
    budget--;
    // With the health path `/` behind Access, its login page ends an outage, and hides the app.
    const hidden = host.access === true && host.healthPath === "/" && open === false;
    const message =
      hidden && current.status === "down"
        ? {
            down: false,
            title: `OpsCrew uptime check: ${name} shows Cloudflare Access's login page again`,
            text: `OpsCrew uptime check: ${name} shows Cloudflare Access's login page again on ${hostname}, after ${duration(now - Date.parse(current.since))}. The app itself can't be asked behind it. Run npx opscrew status to see whether it runs.`,
          }
        : current.status === "stopped"
          ? {
              down: false,
              title: `OpsCrew uptime check: ${name} runs again`,
              text: `OpsCrew uptime check: ${name} runs again on ${hostname}, after ${duration(now - Date.parse(current.since))}.`,
            }
          : {
              down: false,
              title: `OpsCrew uptime check: ${name} is ${current.status === "closed" ? "open" : "up"} again`,
              text: `OpsCrew uptime check: ${name} is ${current.status === "closed" ? "open" : "up"} again on ${hostname}, after ${duration(now - Date.parse(current.since))}.`,
            };
    if (!(await post(e, message, io.fetch))) continue;
    delete e.next[hostname];
    if (current.status === "stopped") e.clearStopped = true;
    e.changed = true;
  }

  // The servers' reports: "stopped" once one is silent past the limit, "resumed" once it isn't,
  // in what is left of the budget. A post that fails, or doesn't fit, waits for the next run.
  for (const e of entries) {
    const limit = heartbeatLimit(e.entry);
    for (const server of e.entry.servers ?? []) {
      const at = reported.get(`${REPORT}${e.id}/${server.id}`)?.at;
      const last = typeof at === "number" ? at * 1000 : Date.parse(server.since);
      const silent = now - last > limit;
      if (silent === (e.stopped[server.id] !== undefined)) continue;
      if (budget === 0) continue;
      budget--;
      const message = silent
        ? stoppedMessage(e.entry, server, at, limit)
        : resumedMessage(e.entry, server, last);
      if (!(await post(e, message, io.fetch))) continue;
      if (silent) e.stopped[server.id] = iso(now);
      else delete e.stopped[server.id];
      e.changed = true;
    }
  }

  for (const e of entries) {
    if (e.changed) {
      const [stopped, unasked, open] = [e.stopped, e.unasked, e.open].map((each) =>
        Object.keys(each).length === 0 ? undefined : each,
      );
      const state = { hosts: e.next, stopped, unasked, open };
      const empty = Object.keys(e.next).length === 0 && !stopped && !unasked && !open;
      if (empty) await kv.delete(STATE + e.id);
      else await kv.put(STATE + e.id, JSON.stringify(state));
    }
    if (e.clearStopped && e.appStopped !== null) await kv.delete(STOPPED + e.id);
    // The counts are of the hostnames this run tried; those past the cap are not checked.
    const asked = [...e.tried].filter((hostname) => e.unasked[hostname]?.reason !== LOGIN);
    const states = asked.flatMap((hostname) => e.next[hostname] ?? []);
    const suspect = states.filter((s) => s.status === "suspect").length;
    const stoppedHosts = states.filter((s) => s.status === "stopped").length;
    const closed = states.filter((s) => s.status === "closed").length;
    const down = states.length - suspect - stoppedHosts - closed;
    const unchecked = e.entry.hosts.length - asked.length;
    const open = [...e.tried].filter((hostname) => e.open[hostname]?.status === "open").length;
    console.log(
      `${e.id}: ${asked.length - states.length} up, ${suspect} suspect, ${down} down${stoppedHosts === 0 ? "" : `, ${stoppedHosts} stopped`}${closed === 0 ? "" : `, ${closed} closed`}${open === 0 ? "" : `, ${open} ${OPEN}`}${unchecked === 0 ? "" : `, ${unchecked} not checked`}.`,
    );
  }
}

/** How long a server of `entry` may stay silent: 26 hours, or the test-only `heartbeatMinutes`. */
function heartbeatLimit(entry) {
  const minutes = entry.heartbeatMinutes;
  return typeof minutes === "number" &&
    minutes >= HEARTBEAT_MINUTES.min &&
    minutes <= HEARTBEAT_MINUTES.max
    ? minutes * 60_000
    : HEARTBEAT_MS;
}

/** "reports … stopped": `at`, the last report's Unix seconds, or none since it was listed. */
function stoppedMessage(entry, server, at, limit) {
  const about = `reports from ${label(entry)} on ${server.id} stopped`;
  const last =
    typeof at === "number"
      ? `the last came at ${utc(iso(at * 1000))}`
      : `none came since it was listed at ${utc(server.since)}`;
  return {
    down: true,
    title: `OpsCrew uptime check: ${about}`,
    text: `OpsCrew uptime check: ${about}: ${last}, more than ${duration(limit)} ago. The server may be down, or its timer stopped. Run npx opscrew status to see more.`,
  };
}

/** "reports resumed": `last`, the newest report's time in milliseconds. */
function resumedMessage(entry, server, last) {
  const about = `reports resumed from ${label(entry)} on ${server.id}`;
  return {
    down: false,
    title: `OpsCrew uptime check: ${about}`,
    text: `OpsCrew uptime check: ${about}: the last came at ${utc(iso(last))}.`,
  };
}

/** `<app> (<env>)`. */
function label(entry) {
  return `${entry.app} (${entry.environment})`;
}

/**
 * A request to the Worker's address. Only `POST /report` is served, and 404 answers anything
 * else. Before any KV operation it refuses a body over {@link MAX_BODY} bytes (413), and a
 * report not signed with the entry's report key, or more than 5 minutes off this clock (401), or
 * not in the report's shape (400). It then refuses a server the entry doesn't list (401), and a report no newer than
 * the one kept (409). It posts each check whose status changed, and keeps the report once every
 * post was accepted (204): a failed post answers 502 and keeps nothing, so the server sends again.
 */
export async function handleReport(request, env, io) {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/report") return answer(404);
  const body = await readBody(request);
  if (body === undefined) return answer(413);
  const id = request.headers.get("x-opscrew-entry") ?? "";
  const time = request.headers.get("x-opscrew-time") ?? "";
  const signature = request.headers.get("x-opscrew-signature") ?? "";
  if (!ENTRY_ID.test(id) || !UNIX_SECONDS.test(time) || !HEX_32.test(signature)) {
    return answer(401);
  }
  // The entry's secret, by the name OpsCrew gives it: `HOOK_<16 hex of the id's SHA-256>`.
  const secret = env[`HOOK_${hex(await sha256(id)).slice(0, 16)}`];
  const hook = typeof secret === "string" ? hookOf(secret) : undefined;
  if (typeof hook?.report !== "string" || !HEX_32.test(hook.report)) return answer(401);
  if (!(await verify(hook.report, signature, `${time}\n`, body))) return answer(401);
  const at = Number(time);
  if (Math.abs(io.now() - at * 1000) > SKEW_MS) return answer(401);
  const report = parseReport(body);
  if (report === undefined) return answer(400);

  const kv = env.UPTIME;
  const entry = await kv.get(ENTRY + id, "json");
  const server = entry?.servers?.find((each) => each.id === report.server);
  if (server === undefined) {
    console.log(
      `${id}: a report from ${report.server}, a server the entry doesn't list, was refused.`,
    );
    return answer(401);
  }
  const key = `${REPORT}${id}/${server.id}`;
  const stored = await kv.get(key, "json");
  if (stored !== null && at <= stored.at) {
    console.log(`${id}: a report from ${server.id} no newer than the last one kept was refused.`);
    return answer(409);
  }
  const { kept, changes } = merge(report, stored, at);
  const e = { id, entry, hook };
  for (const change of changes) {
    if (!(await post(e, serverMessage(entry, server, change, at), io.fetch))) return answer(502);
  }
  if (report.app?.status === "stopped") {
    const stoppedSince = report.app.since;
    const stoppedMs = Date.parse(stoppedSince);
    const state = await kv.get(STATE + id, "json");
    if (state?.hosts !== undefined) {
      const nextHosts = { ...state.hosts };
      let switched = false;
      for (const [hostname, hostState] of Object.entries(state.hosts)) {
        if (hostState?.status !== "down") continue;
        if (Date.parse(hostState.since) < stoppedMs) continue;
        const name = label(entry);
        const correction = {
          down: false,
          title: `OpsCrew uptime check: ${name} is stopped on purpose`,
          text: `OpsCrew uptime check: ${name} on ${hostname} is stopped on purpose (since ${utc(stoppedSince)}): the down message at ${utc(hostState.since)} was this stop.`,
        };
        if (!(await post(e, correction, io.fetch))) return answer(502);
        nextHosts[hostname] = {
          status: "stopped",
          since: stoppedSince,
          reason: hostState.reason,
        };
        switched = true;
      }
      if (switched) {
        await kv.put(STATE + id, JSON.stringify({ ...state, hosts: nextHosts }));
      }
    }
    await kv.put(STOPPED + id, JSON.stringify({ since: stoppedSince, at }));
  } else if (report.app?.status === "locked") {
    const existing = await kv.get(STOPPED + id, "json");
    const lockedSince =
      existing?.locked === true && typeof existing.since === "string"
        ? existing.since
        : iso(at * 1000);
    await kv.put(STOPPED + id, JSON.stringify({ since: lockedSince, at, locked: true }));
  } else if (report.app?.status === "running") {
    const existing = await kv.get(STOPPED + id, "json");
    if (existing !== null) await kv.delete(STOPPED + id);
  }
  await kv.put(key, JSON.stringify(kept), { metadata: { at } });
  console.log(
    `${id}: a ${report.kind} report from ${server.id}, with ${plural(changes.length, "change")} posted.`,
  );
  return answer(204);
}

/** An answer with no body. */
function answer(status) {
  return new Response(null, { status });
}

/** The request's body, or `undefined` once it holds more than {@link MAX_BODY} bytes. */
async function readBody(request) {
  const chunks = [];
  let size = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytesOf(hexText) {
  return Uint8Array.from(hexText.match(/../g), (pair) => Number.parseInt(pair, 16));
}

/** Whether `signature` is the HMAC-SHA256 of `prefix` and `body` with `key`, in constant time. */
async function verify(key, signature, prefix, body) {
  const hmac = await crypto.subtle.importKey(
    "raw",
    bytesOf(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const start = new TextEncoder().encode(prefix);
  const data = new Uint8Array(start.length + body.length);
  data.set(start);
  data.set(body, start.length);
  return crypto.subtle.verify("HMAC", hmac, bytesOf(signature), data);
}

const oneOf =
  (...values) =>
  (value) =>
    values.includes(value);
const integer = (value) => Number.isSafeInteger(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const matches = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const listOf = (test) => (value) => Array.isArray(value) && value.every(test);

/** An object with only `fields`' keys, each passing its test, and each of `required`. */
function shaped(value, fields, required) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, field]) => Object.hasOwn(fields, key) && fields[key](field))
  );
}

/** A check's test: `fields`, with `status` and `required`, and the figures its status `needs`. */
function check(fields, required = [], needs = {}) {
  return (value) =>
    shaped(value, fields, [
      "status",
      ...required,
      ...(Object.hasOwn(needs, value?.status) ? needs[value.status] : []),
    ]);
}

const FIGURES = ["percent", "free", "total"];

/**
 * data-model.md's report: its fields, and nothing else. The names are those the server's script
 * accepts in its config.
 */
const REPORT_FIELDS = {
  version: (value) => value === 1,
  server: matches(/^[A-Za-z0-9._-]+$/),
  kind: oneOf("change", "heartbeat"),
  disk: check(
    { status: oneOf("ok", "warn", "high", "unknown"), percent: count, free: count, total: count },
    [],
    { warn: FIGURES, high: FIGURES },
  ),
  snapshot: check(
    {
      status: oneOf("ok", "failed", "copy-failed", "none", "unknown"),
      id: matches(/^\d{8}T\d{6}Z$/),
    },
    [],
    { "copy-failed": ["id"] },
  ),
  drill: (value) =>
    check(
      {
        status: oneOf("ok", "failed", "late", "none", "unknown"),
        result: oneOf("healthy", ...Object.keys(DRILL_FAILURES)),
        at: matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      },
      [],
      { failed: ["result", "at"] },
    )(value) &&
    (value.status !== "failed" || Object.hasOwn(DRILL_FAILURES, value.result)),
  controller: check(
    {
      status: oneOf("ok", "alert", "none", "unknown"),
      controller: oneOf("crash-loop", "autoscale", "pool"),
      action: matches(/^[a-z][a-z0-9-]{0,39}$/),
      at: matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    },
    [],
    { alert: ["controller", "action", "at"] },
  ),
  app: check(
    {
      status: oneOf("running", "stopped", "locked"),
      since: matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
    },
    [],
    { stopped: ["since"] },
  ),
  certificates: listOf(
    check(
      {
        hostname: matches(/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/),
        status: oneOf("ok", "warn", "expired", "none"),
        days: integer,
      },
      ["hostname"],
      { warn: ["days"], expired: ["days"] },
    ),
  ),
  credentials: listOf(
    check(
      {
        // The script's names, and the plan's (`grant:laptop/cache`).
        name: matches(/^[A-Za-z0-9._:/-]+$/),
        status: oneOf("ok", "old"),
        // Below 0 for a date a little ahead of the server's clock.
        days: integer,
        source: oneOf(...Object.keys(CREDENTIAL_DATES)),
      },
      ["name", "days", "source"],
    ),
  ),
};

/** The report in `body`, or `undefined` when it isn't JSON in data-model.md's shape. */
function parseReport(body) {
  let report;
  try {
    report = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
  const required = ["version", "server", "kind", "disk", "snapshot", "drill", "certificates"];
  return shaped(report, REPORT_FIELDS, required) ? report : undefined;
}

/**
 * The report as the Worker keeps it, and the checks whose status changed. An `unknown` status,
 * and a certificate's `none`, keep the last known one, so they never post. A failing check keeps
 * `since`, when it started failing; one the report no longer holds leaves with no message. A controller
 * says an alert that lasts again every hour, and two of them take turns as the newest one: `said` holds
 * those that were posted since the last time all was well ({@link alertsSaid}), each with when its
 * controller last said it. One that it says again after {@link ALERT_LASTS_MS} came back, so it is news.
 */
function merge(report, stored, at) {
  const before = new Map(
    stored === null ? [] : checksOf(stored).map(([kind, item]) => [keyOf(kind, item), item]),
  );
  const changes = [];
  const next = (kind, item) => {
    const last = before.get(keyOf(kind, item));
    if (
      last !== undefined &&
      (item.status === "unknown" || (kind === "certificate" && item.status === "none"))
    ) {
      return last;
    }
    const failed = last !== undefined && FAILING.has(last.status);
    if (!FAILING.has(item.status)) {
      if (failed) changes.push({ kind, item, since: last.since });
      return item;
    }
    const since = failed ? last.since : iso(at * 1000);
    if (kind === "controller") {
      const said = failed ? alertsSaid(last, item) : [];
      const alert = alertName(item);
      const earlier = said.find((each) => each.alert === alert);
      const lasts =
        earlier !== undefined &&
        Math.abs(Date.parse(item.at) - Date.parse(earlier.at)) <= ALERT_LASTS_MS;
      if (!lasts) changes.push({ kind, item, since });
      const others = said.filter((each) => each !== earlier);
      return { ...item, since, said: [...others, { alert, at: item.at }].slice(-20) };
    }
    if (last?.status !== item.status) changes.push({ kind, item, since });
    return { ...item, since };
  };
  const kept = {
    ...report,
    disk: next("disk", report.disk),
    snapshot: next("snapshot", report.snapshot),
    drill: next("drill", report.drill),
    ...(report.controller === undefined
      ? {}
      : { controller: next("controller", report.controller) }),
    certificates: report.certificates.map((item) => next("certificate", item)),
    ...(report.credentials === undefined
      ? {}
      : { credentials: report.credentials.map((item) => next("credential", item)) }),
    at,
  };
  return { kept, changes };
}

/** The longest time between two lines of one alert that lasts: an hour, and half of one to spare. */
const ALERT_LASTS_MS = 90 * 60_000;

/** What a controller's alert is about. Each rollback is news, and any other alert only says that it lasts. */
function alertName({ controller, action, at }) {
  return [controller, action, ...(action === "rollback-once" ? [at] : [])].join(" ");
}

/**
 * The alerts of `last` that were posted and that `item`, the newest one now, leaves open. When it is
 * the older of the two, the other's controller has nothing open any more.
 */
function alertsSaid(last, item) {
  const said = last.said ?? [{ alert: alertName(last), at: last.at }];
  return item.at < last.at
    ? said.filter(({ alert }) => !alert.startsWith(`${last.controller} `))
    : said;
}

/** A report's checks, each with its kind. */
function checksOf(report) {
  return [
    ["disk", report.disk],
    ["snapshot", report.snapshot],
    ["drill", report.drill],
    ...(report.controller === undefined ? [] : [["controller", report.controller]]),
    ...report.certificates.map((item) => ["certificate", item]),
    ...(report.credentials ?? []).map((item) => ["credential", item]),
  ];
}

/** A check's key: its kind, and a certificate's hostname or a credential's name. */
function keyOf(kind, item) {
  return `${kind}/${item.hostname ?? item.name ?? ""}`;
}

/**
 * The message of a check whose status changed: the Actions check's title and text when it fails,
 * and when it passes again, the check and how long it failed.
 */
function serverMessage(entry, server, { kind, item, since }, at) {
  const name = label(entry);
  if (!FAILING.has(item.status)) {
    const what = {
      disk: `the disk on ${server.id}`,
      snapshot: `the scheduled snapshot on ${server.id}`,
      drill: `the scheduled restore drill on ${server.id}`,
      controller: `the scaling controller on ${server.id}`,
      certificate: `the certificate on ${item.hostname}`,
      credential: `the age of the credential ${item.name}`,
    }[kind];
    return withTitle(
      false,
      `OpsCrew check: resolved, ${name}, ${what}`,
      `Resolved after ${duration(at * 1000 - Date.parse(since))}.`,
    );
  }
  const { title, what, hint } = failure(entry, server, kind, item);
  return withTitle(
    true,
    `OpsCrew check: ${name} ${title}`,
    `${what}\n\nSince ${utc(since)}.\n\n${hint}`,
  );
}

/** A message whose chat text starts with its title, and whose ntfy body doesn't. */
function withTitle(down, title, body) {
  return { down, title, text: `${title}\n${body}`, body };
}

/** check.mjs's title (after the app), what-line and hint of a failing check. */
function failure(entry, server, kind, item) {
  const { app } = entry;
  const on = server.id;
  if (kind === "disk") {
    return {
      title: `disk over ${item.status === "high" ? DISK_HIGH : DISK_WARN}% full on ${on}`,
      what: `The disk of the server ${on} is ${item.percent}% full: ${gigabytes(item.free)} free of ${gigabytes(item.total)}.`,
      hint: HINTS.disk,
    };
  }
  if (kind === "snapshot") {
    if (item.status === "failed") {
      return {
        title: `scheduled snapshot failed on ${on}`,
        what: `The last scheduled snapshot of ${app} on the server ${on} failed: OpsCrew took no snapshot.`,
        hint: HINTS.snapshot,
      };
    }
    const { id } = item;
    const due = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)} ${id.slice(9, 11)}:${id.slice(11, 13)} UTC`;
    return {
      title: `scheduled snapshot's off-server copy failed on ${on}`,
      what: `The scheduled snapshot ${id} of ${app}, due at ${due}, was taken on the server ${on}, but its copy off the server failed.`,
      hint: HINTS.snapshot,
    };
  }
  if (kind === "drill") {
    if (item.status === "failed") {
      return {
        title: `scheduled restore drill failed on ${on}`,
        what: `The last scheduled restore drill of ${app} on the server ${on} failed, at ${utc(item.at)}: ${DRILL_FAILURES[item.result]}`,
        hint: HINTS.drill,
      };
    }
    const schedule = server.drill === undefined ? "schedule" : `${server.drill} schedule`;
    return {
      title: `no scheduled restore drill on ${on}`,
      what:
        item.at === undefined
          ? `No scheduled restore drill of ${app} has run on the server ${on} within twice its ${schedule}: each was skipped or did not start.`
          : `No scheduled restore drill of ${app} has run on the server ${on} since ${utc(item.at)}, more than twice its ${schedule}: each was skipped or did not start.`,
      hint: HINTS.drill,
    };
  }
  if (kind === "controller") {
    const onDemand = item.controller === "pool";
    const alerts = onDemand ? { ...CONTROLLER_ALERTS, ...POOL_ALERTS } : CONTROLLER_ALERTS;
    const desc = Object.hasOwn(alerts, item.action)
      ? alerts[item.action]
      : {
          title: "raised an alert",
          what: "recorded an alert that requires owner attention.",
        };
    return {
      title: `${item.controller} controller ${desc.title} on ${on}`,
      what: `The ${item.controller} controller of ${app} on the server ${on} at ${utc(item.at)}: ${desc.what}`,
      hint: onDemand ? POOL_HINT : HINTS.controller,
    };
  }
  if (kind === "certificate") {
    const { hostname, days } = item;
    return item.status === "expired"
      ? {
          title: `certificate has expired on ${hostname}`,
          what: `The certificate of ${hostname} expired ${plural(-days, "day")} ago.`,
          hint: HINTS.certificate,
        }
      : {
          title: `certificate expires within ${CERT_DAYS} days on ${hostname}`,
          what: `The certificate of ${hostname} expires in ${plural(days, "day")}.`,
          hint: HINTS.certificate,
        };
  }
  return {
    title: `credential ${item.name} is due for rotation`,
    what: `The credential ${item.name} of ${label(entry)} ${CREDENTIAL_DATES[item.source]} ${plural(item.days, "day")} ago, more than the plan's credentials.maxAgeDays.`,
    hint: `To rotate it, run \`npx opscrew rotate ${item.name}${entry.rotate ?? ""}\` in this repository.`,
  };
}

/**
 * Whether `hostname` is behind Cloudflare Access, apart from whether its app answers; `open` is
 * {@link tryHost}'s. Two runs in a row that find it open post it, and the login page after that
 * posts its end. A run that can't tell keeps what is known; after two of them, a first run that
 * found it open no longer counts. Returns what is left of the posts' `budget`.
 */
async function followAccess(e, hostname, open, budget, now, fetch) {
  const current = e.open[hostname];
  const keep = (next) => {
    if (next === undefined) delete e.open[hostname];
    else e.open[hostname] = next;
    e.changed = true;
  };
  const said = current?.status === "open";
  if (current === undefined) {
    if (open) keep({ status: "suspect", since: iso(now) });
    return budget;
  }
  if (!said && !open) {
    keep(open === false || current.unsure ? undefined : { ...current, unsure: true });
    return budget;
  }
  if ((said && open !== false) || budget === 0) return budget;
  // The change counts once its post is accepted.
  const name = label(e.entry);
  const message = open
    ? {
        down: true,
        title: `OpsCrew uptime check: ${name} is ${OPEN}`,
        text: `OpsCrew uptime check: ${name} is ${OPEN} on ${hostname}: it did not send a visitor to Cloudflare Access, so whoever knows the address reaches the app, since ${utc(current.since)}. Run npx opscrew provision to put Access back.`,
      }
    : {
        down: false,
        title: `OpsCrew uptime check: ${name} is behind Cloudflare Access again`,
        text: `OpsCrew uptime check: ${name} is behind Cloudflare Access again on ${hostname}, after ${duration(now - Date.parse(current.since))}.`,
      };
  if (await post(e, message, fetch)) {
    keep(open ? { status: "open", since: current.since } : undefined);
  }
  return budget - 1;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function gigabytes(bytes) {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** The webhook secret's value, or `undefined` when it isn't JSON with a string `url`. */
function hookOf(secret) {
  try {
    const hook = JSON.parse(secret);
    return typeof hook?.url === "string" ? hook : undefined;
  } catch {
    return undefined;
  }
}

/** `fn` over `items`, {@link POOL} at once, the results in their order. */
async function pool(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL, items.length) }, work));
  return results;
}

/** What {@link tryHost} says of a hostname that shows the page of `opscrew maintenance on` (107). */
const CLOSED = "closed for maintenance";

/** What {@link tryHost} says where the app can't be asked: its health path is behind Access. */
const LOGIN = "Cloudflare Access's login page answers there instead of the app";

/** What {@link tryHost} says where the app is up and its front page shows nothing of Access. */
const UNSURE =
  "the app answers, but its front page doesn't show whether Cloudflare Access is in front of it";

/** The reason of a hostname that belongs behind Cloudflare Access and answers by itself. */
const OPEN = "not behind Cloudflare Access";

/** A copy of check.mjs's `isAccessLogin`: whether an answer sends the visitor to Access's login. */
export function isAccessLogin({ status, headers }) {
  if (status < 300 || status > 399) return false;
  try {
    const { protocol, hostname, pathname } = new URL(headers.get("location"));
    return (
      protocol === "https:" &&
      hostname.endsWith(".cloudflareaccess.com") &&
      !pathname.startsWith("/cdn-cgi/access/sso/")
    );
  } catch {
    return false;
  }
}

/** A copy of check.mjs's `isOpenAnswer`: whether a status there shows that the app is open. */
export function isOpenAnswer(status) {
  return status < 500 && status !== 403 && status !== 429;
}

/** The requests {@link tryHost} asks a hostname with. */
function requestsOf({ healthPath, access }) {
  return access === true && healthPath !== "/" ? 2 : 1;
}

/**
 * One try. `app`: `null` when up, else the failure's reason. `open`, for a hostname that belongs
 * behind Cloudflare Access (`access`): whether `/` answers by itself instead of with Access's login
 * page, undefined when its answer doesn't show it. The app is asked at a health path of its own,
 * which OpsCrew leaves open; with `/`, either answer passes, as the login page is all there is.
 */
async function tryHost({ hostname, healthPath, access }, fetch) {
  const asked = (path, behind) => ask(`https://${hostname}${path}`, behind, fetch);
  if (access !== true) return { app: await asked(healthPath, false) };
  const front = await asked("/", true);
  const open = front === OPEN ? true : front === LOGIN ? false : undefined;
  if (healthPath !== "/") return { app: await asked(healthPath, false), open };
  return { app: open === undefined ? front : null, open };
}

/**
 * One request, which never reads the answer's body: `null` for the app's own answer, else what came
 * instead. At a page `behind` Access the app's own answer is {@link OPEN}.
 */
async function ask(url, behind, fetch) {
  let status;
  let closed = false;
  let login = false;
  try {
    const response = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": "OpsCrew uptime check" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    closed = response.headers.get("x-opscrew-maintenance") === "on";
    login = isAccessLogin(response);
    await response.body?.cancel();
  } catch {
    if (status === undefined) return "not reachable";
  }
  if (login) return LOGIN;
  if (closed) return CLOSED;
  if (behind && isOpenAnswer(status)) return OPEN;
  if (status >= 200 && status < 400) return null;
  // Cloudflare's own errors: the origin's certificate, or the origin not answering.
  if (status === 525 || status === 526) return "an invalid certificate";
  if ((status >= 520 && status <= 524) || status === 530) return "not reachable";
  return `answered with status ${status}`;
}

/**
 * Posts `message` to the entry's webhook, cut to its limit: its `text` to Slack and Discord, and
 * to ntfy its `title` and its `body` (or its `text`). True once it was accepted.
 */
async function post(e, message, fetch) {
  const kind = e.entry.webhook;
  let init;
  if (kind === "slack") {
    init = json({ text: cut(message.text, WEBHOOK_LIMITS.slack) });
  } else if (kind === "discord") {
    init = json({
      content: cut(message.text, WEBHOOK_LIMITS.discord),
      allowed_mentions: { parse: [] },
    });
  } else {
    init = {
      headers: {
        title: message.title,
        priority: message.down ? "4" : "3",
        ...(e.hook.token ? { authorization: `Bearer ${e.hook.token}` } : {}),
      },
      body: cutBytes(message.body ?? message.text, WEBHOOK_LIMITS.ntfy),
    };
  }
  let why;
  try {
    const response = await fetch(e.hook.url, {
      method: "POST",
      ...init,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (response.ok) return true;
    why = `HTTP ${response.status}`;
  } catch {
    why = "not reachable";
  }
  console.log(`${e.id}: the ${kind} webhook failed (${why}).`);
  return false;
}

function json(value) {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(value) };
}

/** `2026-11-25T10:05:00Z`, to the second. */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** `2026-11-25 10:05 UTC`. */
function utc(isoTime) {
  return `${isoTime.slice(0, 16).replace("T", " ")} UTC`;
}

/** `15 minutes`, `1 hour 5 minutes`, `2 days 3 hours`. */
function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const parts =
    days > 0
      ? [
          [days, "day"],
          [hours, "hour"],
        ]
      : [
          [hours, "hour"],
          [minutes % 60, "minute"],
        ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`)
    .join(" ");
}

/** `text` cut to `limit` characters. */
function cut(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** `text` cut to `limit` bytes of UTF-8, never inside a character. */
function cutBytes(text, limit) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= limit) return text;
  let end = limit - 3; // room for "…"
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${new TextDecoder().decode(bytes.slice(0, end))}…`;
}

export default {
  /** The Cron Trigger's handler. */
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runUptime(env, { fetch: (input, init) => fetch(input, init), now: Date.now }));
  },

  /** The workers.dev address's handler: the servers' reports. */
  async fetch(request, env) {
    return handleReport(request, env, {
      fetch: (input, init) => fetch(input, init),
      now: Date.now,
    });
  },
};
