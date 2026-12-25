/** What each line that OpsCrew reads of the files task starts with. */
export const FILES_MARK = "opscrew-files";

/**
 * The files task's program (feature 104), for Node: finds each file's version at `FILES_MOMENT`, and
 * with `FILES_JOB=run` copies it on top and deletes what wasn't there. It is `walkFiles` of
 * `@opscrew/agents` in the one place that reaches an app's storage on Azure, and prints the same
 * result (the contract's `ManagedCloudFilesResult`) in one line.
 *
 * Azure's own ways: a version's id is the time it was written; a deleted file only has no current
 * version, and Azure doesn't say since when; a version that the storage's rule deleted comes back
 * with the file's other ones (Undelete Blob) before it is copied. The program never deletes a
 * version, and its role couldn't.
 *
 * Its variables: `FILES_URL` (the storage's address), `FILES_MOMENT`, `FILES_THROUGH` (a file written
 * after it is left alone), `FILES_COMPLETE` (`yes`: a file without a version then wasn't there),
 * `FILES_JOB` (`count` or `run`) and `FILES_RUN`.
 */
export const FILES_PROGRAM = String.raw`// OpsCrew's files task. OpsCrew starts it; nothing else does.
const env = process.env;
const base = env.FILES_URL.replace(/\/+$/, "");
const moment = Date.parse(env.FILES_MOMENT);
const through = Date.parse(env.FILES_THROUGH);
const complete = env.FILES_COMPLETE === "yes";
const write = env.FILES_JOB === "run";
const AT_ONCE = 16;
const NAMED = 10;
const FAILED_IN_A_ROW = 20;
if (Number.isNaN(moment) || Number.isNaN(through)) throw new Error("no moment");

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

/** The answer to one call; what is only busy is asked again, for about a minute. */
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
      const code = answer.headers.get("x-ms-error-code") || (/<Code>([^<]+)/.exec(text) || [])[1] || "";
      if (answer.status < 500 && answer.status !== 429 && answer.status !== 408) {
        return { ok: answer.ok, status: answer.status, code, text, headers: answer.headers };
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

/** Each file with its version at the moment and the one it has now. */
async function* files() {
  let file;
  for await (const one of versions()) {
    if (file === undefined || file.name !== one.name || file.container !== one.container) {
      if (file !== undefined) yield file;
      file = { container: one.container, name: one.name, old: undefined, now: undefined };
    }
    if (one.current) file.now = one;
    if (one.at <= moment && (file.old === undefined || one.at >= file.old.at)) file.old = one;
  }
  if (file !== undefined) yield file;
}

const fromVersion = (one, id) => {
  try {
    return id !== "" && new URL(one.from).searchParams.get("versionid") === id;
  } catch {
    return false;
  }
};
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
  (answer.status === 412 && answer.code === "ConditionNotMet") ||
  (answer.status === 409 && answer.code === "BlobAlreadyExists");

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
  if (changedSince(answer)) return false;
  if (!answer.ok) throw new Error(why(answer));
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
  if (changedSince(answer) || answer.status === 404) return false;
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
try {
  for await (const file of files()) {
    const { old, now } = file;
    if (old === undefined && now === undefined) continue;
    if (old !== undefined && now !== undefined && same(old, now)) {
      result.same++;
      continue;
    }
    if (now !== undefined && now.at > through) {
      result.newer++;
      continue;
    }
    if (old === undefined && !complete) {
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
    const work = act(file, what).finally(() => running.delete(work));
    running.add(work);
    if (running.size >= AT_ONCE) await Promise.race(running);
  }
} catch (error) {
  result.stopped = String(error.message).slice(0, 200);
}
await Promise.all(running);
console.log("${FILES_MARK} " + JSON.stringify(result));
`;
