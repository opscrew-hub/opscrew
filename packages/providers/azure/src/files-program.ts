import type { MIN_FILE_VERSION_DAYS } from "@opscrew/contracts";

/** The days this package keeps a file's old version at the least: the contract's. */
export const LEAST_FILE_VERSION_DAYS: typeof MIN_FILE_VERSION_DAYS = 7;

/** What each line that OpsCrew reads of the files task starts with. */
export const FILES_MARK = "opscrew-files";

/**
 * The files task's program (feature 104), for Node: finds each file's version at `FILES_MOMENT`, and
 * with `FILES_JOB=run` copies it on top and deletes what wasn't there. It is `walkFiles` of
 * `@opscrew/agents` in the one place that reaches an app's storage on Azure, and prints the same
 * result (the contract's `ManagedCloudFilesResult`) in one line. Both run the cases of
 * `@opscrew/contracts/testing`: a rule that changes here changes there.
 *
 * Azure's own ways: a version's id is the time it was written; a deleted file only has no current
 * version, and Azure doesn't say since when; a version that the storage's rule deleted comes back
 * with the file's other ones (Undelete Blob) before it is copied. The program never deletes a
 * version, and its role couldn't.
 *
 * Azure keeps with a copy the address it was made from, version included, until the file is written
 * again. That a copy follows the very version it was made from shows that the file was gone when the
 * copy was made, but not since when: so it counts only when the moment is the one just before a run
 * and that same run made the copy, before it ended (`FILES_UNDOES`). A copy of a later run, the
 * undo's own included, says nothing of that moment. For a week Azure still lists a version that
 * someone deleted, so until then no other version was between the two; after it, nothing is gone.
 * https://learn.microsoft.com/en-us/rest/api/storageservices/get-blob-properties
 *
 * Its variables: `FILES_URL` (the storage's address), `FILES_MOMENT`, `FILES_THROUGH` (a file written
 * after it is left alone; absent: now, by the storage's clock), `FILES_COMPLETE` (`yes`: a file
 * without a version then wasn't there, for the first two hours), `FILES_JOB` (`count` or `run`) and
 * `FILES_UNDOES` (when the run ended whose `undo` is the moment; absent for any other moment).
 */
export const FILES_PROGRAM = String.raw`// OpsCrew's files task. OpsCrew starts it; nothing else does.
const env = process.env;
const base = env.FILES_URL.replace(/\/+$/, "");
const moment = Date.parse(env.FILES_MOMENT);
const RUN_MS = 2 * 60 * 60 * 1000;
const KEPT_MS = ${LEAST_FILE_VERSION_DAYS} * 24 * 60 * 60 * 1000;
const undone = Date.parse(env.FILES_UNDOES || "");
const started = Date.now();
const complete = () =>
  env.FILES_COMPLETE === "yes" && Date.now() - started < Number(env.FILES_SURE_MS || RUN_MS);
const write = env.FILES_JOB === "run";
const AT_ONCE = 16;
const NAMED = 10;
const FAILED_IN_A_ROW = 20;
if (Number.isNaN(moment)) throw new Error("no moment");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pause = Number(env.FILES_PAUSE_MS || 1000);

let token = { value: "", until: 0 };
async function signIn() {
  if (Date.now() < token.until) return token.value;
  const query = new URLSearchParams({
    "api-version": "2019-08-01",
    resource: "https://storage.azure.com/",
    client_id: env.AZURE_CLIENT_ID,
  });
  const answer = await fetch(env.IDENTITY_ENDPOINT + "?" + query, {
    headers: { "X-IDENTITY-HEADER": env.IDENTITY_HEADER },
  });
  if (!answer.ok) throw new Error("no sign-in, HTTP " + answer.status);
  const { access_token: value, expires_on: until } = await answer.json();
  token = { value, until: Math.max(Number(until) * 1000 - 300000, Date.now() + 60000) };
  return value;
}

// The storage's clock: at its first answer and at its last.
let first;
let clock;

/**
 * The answer to one call; what is only busy is asked again, for about a minute. "again" is set
 * when an earlier try may have done it.
 */
async function call(method, url, headers) {
  for (let tries = 1; ; tries++) {
    let answer;
    let failure;
    try {
      answer = await fetch(url, {
        method,
        headers: {
          ...headers,
          authorization: "Bearer " + (await signIn()),
          "x-ms-version": "2023-11-03",
          "x-ms-date": new Date().toUTCString(),
        },
      });
      const text = await answer.text();
      const date = Date.parse(answer.headers.get("date"));
      if (!Number.isNaN(date)) clock = date;
      first ??= clock;
      const code = answer.headers.get("x-ms-error-code") || (/<Code>([^<]+)/.exec(text) || [])[1] || "";
      if (answer.status < 500 && answer.status !== 429 && answer.status !== 408) {
        const { ok, status, headers } = answer;
        return { ok, status, code, text, headers, again: tries > 1 };
      }
      failure = "HTTP " + answer.status + " " + code;
    } catch (error) {
      failure = String((error.cause && error.cause.code) || error.message);
    }
    if (tries === 7) throw new Error("no answer: " + failure);
    await wait(pause * 2 ** (tries - 1));
  }
}
const why = (answer) => (answer.code || "HTTP " + answer.status).slice(0, 100);

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const plain = (text) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, decimal, name) =>
    hex || decimal
      ? String.fromCodePoint(parseInt(hex || decimal, hex ? 16 : 10))
      : (ENTITIES[name] ?? all),
  );
const tag = (xml, name) => {
  const found = new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">").exec(xml);
  return found === null ? "" : plain(found[1]);
};
const named = (xml) => {
  const found = /<Name(\s+Encoded="true")?\s*>([\s\S]*?)<\/Name>/i.exec(xml);
  if (found === null) return "";
  return found[1] ? decodeURIComponent(plain(found[2])) : plain(found[2]);
};

/** Each page of a listing. */
async function* pages(what, url) {
  let marker = "";
  do {
    const answer = await call("GET", url + "&marker=" + encodeURIComponent(marker), {});
    if (!answer.ok) throw new Error("the storage didn't list its " + what + ": " + why(answer));
    yield answer.text;
    marker = tag(answer.text, "NextMarker");
  } while (marker !== "");
}

async function* versions() {
  for await (const page of pages("containers", base + "/?comp=list")) {
    for (const [, xml] of page.matchAll(/<Container>([\s\S]*?)<\/Container>/g)) {
      const container = named(xml);
      const url =
        base + "/" + encodeURIComponent(container) +
        "?restype=container&comp=list&include=versions,deleted,copy&maxresults=2000";
      for await (const list of pages("files", url)) {
        for (const [, blob] of list.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
          const id = tag(blob, "VersionId");
          const deleted = tag(blob, "Deleted") === "true";
          // A snapshot, or what was deleted before the storage kept versions.
          if (/<Snapshot>/.test(blob) || (id === "" && deleted)) continue;
          yield {
            container,
            name: named(blob),
            id,
            at: Date.parse(id || tag(blob, "Last-Modified")),
            current: id === "" || tag(blob, "IsCurrentVersion") === "true",
            deleted,
            etag: tag(blob, "Etag"),
            bytes: Number(tag(blob, "Content-Length")),
            md5: tag(blob, "Content-MD5"),
            from: tag(blob, "CopySource"),
          };
        }
      }
    }
  }
}

const fromVersion = (one, id) => {
  try {
    const from = new URL(one.from).searchParams.get("versionid");
    return id === undefined ? from !== null : id !== "" && from === id;
  } catch {
    return false;
  }
};

/** The file with its version at the moment; "gone" when it surely wasn't there. */
function settled(file) {
  const { now, old, next } = file;
  if (now !== undefined && now.at <= moment) return { ...file, old: now };
  const gone =
    old !== undefined &&
    next !== undefined &&
    fromVersion(next, old.id) &&
    next.at <= undone &&
    clock - moment < KEPT_MS;
  return gone ? { ...file, old: undefined, gone } : file;
}

/** Whether "one" was written after "other". */
const later = (one, other) => one.at > other.at || (one.at === other.at && one.id > other.id);

/** Each file with its version at the moment, the one after that and the one it has now. */
async function* files() {
  let file;
  for await (const one of versions()) {
    if (file === undefined || file.name !== one.name || file.container !== one.container) {
      if (file !== undefined) yield settled(file);
      file = { container: one.container, name: one.name, touched: 0 };
    }
    file.touched = Math.max(file.touched, one.at);
    if (one.current) file.now = one;
    if (one.at > moment) {
      if (file.next === undefined || later(file.next, one)) file.next = one;
    } else if (file.old === undefined || later(one, file.old)) file.old = one;
  }
  if (file !== undefined) yield settled(file);
}

const same = (old, now) =>
  old === now ||
  (old.bytes === now.bytes &&
    ((old.md5 !== "" && old.md5 === now.md5) || fromVersion(now, old.id)));

const address = ({ container, name }) => {
  const parts = name.split("/");
  // An address with such a part leads to another file.
  if (parts.includes(".") || parts.includes("..")) throw new Error("its name can't be in an address");
  return base + "/" + encodeURIComponent(container) + "/" + parts.map(encodeURIComponent).join("/");
};

/** Whether Azure refused a write because the file isn't what it was in the listing. */
const changedSince = (answer) =>
  (answer.status === 412 && /^(?:Target)?ConditionNotMet$/.test(answer.code)) ||
  (answer.status === 409 && answer.code === "BlobAlreadyExists");

/** When the first copy was made, and the last. */
let copied = Infinity;
let last = 0;

async function putBack(file) {
  const { old, now } = file;
  const url = address(file);
  if (old.deleted) {
    const answer = await call("PUT", url + "?comp=undelete", {});
    if (!answer.ok) throw new Error(why(answer));
  }
  let answer = await call("PUT", url, {
    "x-ms-copy-source": url + "?versionid=" + encodeURIComponent(old.id),
    ...(now === undefined ? { "if-none-match": "*" } : { "if-match": now.etag }),
  });
  if (changedSince(answer) || (answer.again && answer.code === "PendingCopyOperation")) {
    if (!answer.again) return false;
    // An earlier try may have made the copy, and its answer got lost.
    answer = await call("HEAD", url, {});
    const from = answer.headers.get("x-ms-copy-source") || "";
    if (!fromVersion({ from }, old.id)) return false;
  }
  if (!answer.ok) throw new Error(why(answer));
  const at = Date.parse(answer.headers.get("x-ms-version-id"));
  if (at < copied) copied = at;
  if (at > last) last = at;
  while (answer.headers.get("x-ms-copy-status") === "pending") {
    await wait(pause * 2);
    answer = await call("HEAD", url, {});
    if (!answer.ok) throw new Error(why(answer));
  }
  const status = answer.headers.get("x-ms-copy-status");
  if (status !== null && status !== "success") throw new Error("the copy ended as " + status);
  return true;
}

async function remove(file) {
  const answer = await call("DELETE", address(file), { "if-match": file.now.etag });
  if (changedSince(answer) || answer.status === 404) {
    // An earlier try may have deleted it, and its answer got lost.
    if (!answer.again) return false;
    return answer.status === 404 || (await call("HEAD", address(file), {})).status === 404;
  }
  if (!answer.ok) throw new Error(why(answer));
  return true;
}

const none = () => ({ change: 0, back: 0, remove: 0 });
const result = {
  found: none(),
  same: 0,
  unknown: 0,
  bytes: 0,
  first: [],
  done: none(),
  newer: 0,
  failed: 0,
  firstFailed: [],
};
let inARow = 0;
const shown = ({ container, name }) =>
  (container + "/" + name).replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu, "?").slice(0, 200);

async function act(file, what) {
  try {
    if (await (what === "remove" ? remove(file) : putBack(file))) result.done[what]++;
    else result.newer++;
    inARow = 0;
  } catch (error) {
    inARow++;
    result.failed++;
    if (result.firstFailed.length < NAMED) {
      result.firstFailed.push({ name: shown(file), why: String(error.message).slice(0, 200) });
    }
  }
}

const running = new Set();
// By the storage's clock, as the versions' dates are.
let through = Date.parse(env.FILES_THROUGH || "");
let begun;
try {
  for await (const file of files()) {
    if (Number.isNaN(through)) through = first;
    const { old, now } = file;
    if (old === undefined && now === undefined) continue;
    if (old !== undefined && now !== undefined && same(old, now)) {
      result.same++;
      continue;
    }
    if (file.touched > through) {
      result.newer++;
      continue;
    }
    if (old === undefined && !file.gone && !complete()) {
      result.unknown++;
      continue;
    }
    const what = old === undefined ? "remove" : now === undefined ? "back" : "change";
    result.found[what]++;
    if (old !== undefined) result.bytes += old.bytes;
    if (result.first.length < NAMED) result.first.push({ name: shown(file), what });
    if (!write) continue;
    if (inARow >= FAILED_IN_A_ROW) {
      result.stopped = FAILED_IN_A_ROW + " files in a row failed";
      break;
    }
    begun ??= clock;
    const work = act(file, what).finally(() => running.delete(work));
    running.add(work);
    if (running.size >= AT_ONCE) await Promise.race(running);
  }
} catch (error) {
  result.stopped = String(error.message).slice(0, 200);
}
await Promise.all(running);
result.through = new Date(Number.isNaN(through) ? (first ?? Date.now()) : through).toISOString();
if (result.done.change + result.done.back + result.done.remove > 0) {
  // Exactly before the first copy, which then isn't there yet.
  const undo = copied < Infinity ? copied - 1 : Math.floor(begun / 1000) * 1000 - 1000;
  result.undo = new Date(undo).toISOString();
  // The record by which an undo knows this run's copies. Azure's Date has whole seconds only.
  result.ended = new Date(Math.max(last, clock)).toISOString();
}
console.log("${FILES_MARK} " + JSON.stringify(result));
`;
