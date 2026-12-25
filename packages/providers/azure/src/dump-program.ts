/**
 * What brings a move's dump to the data task (feature 104): the first container of its run, with Node.
 * It signs in to the app's container registry with the task's own identity, downloads the one blob
 * that the old server sent, decrypts it and checks its tag and its SHA-256. Only then does the file get
 * the name under which the load looks for it, so a cut or changed one is never loaded.
 *
 * Its variables: `DUMP_REGISTRY` (`https://<host>`), `DUMP_REPOSITORY`, `DUMP_IDENTITY` (the
 * identity's id at Azure), `DUMP_KEY` (secret), `DATA_FILE`, `DATA_SHA256` (absent: not checked) and
 * `DATA_DIR`.
 */
export const DUMP_PROGRAM = String.raw`// OpsCrew's data task: brings the file that it loads.
const { createDecipheriv, createHash } = require("node:crypto");
const { createWriteStream, renameSync, rmSync } = require("node:fs");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const env = process.env;
const registry = env.DUMP_REGISTRY;
const service = new URL(registry).host;
const name = env.DATA_FILE;
const file = env.DATA_DIR + "/" + name;
const pause = Number(env.DUMP_PAUSE_MS || 5000);
const HEAD = 12;
const TAIL = 16;

const stopped = (reason, answer, again) => Object.assign(new Error(reason), { reason, answer, again });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const minute = () => AbortSignal.timeout(60000);

async function json(answer) {
  if (answer.ok) return answer.json();
  await answer.body?.cancel();
  if (answer.status === 404) throw stopped("no-file");
  // A role that was just given takes ten minutes.
  throw stopped("registry", String(answer.status), true);
}

const form = (path, fields) =>
  fetch(registry + path, { method: "POST", body: new URLSearchParams(fields), signal: minute() }).then(json);

async function signIn() {
  const query = new URLSearchParams({
    "api-version": "2019-08-01",
    resource: "https://containerregistry.azure.net",
    mi_res_id: env.DUMP_IDENTITY,
  });
  const own = await fetch(env.IDENTITY_ENDPOINT + "?" + query, {
    headers: { "X-IDENTITY-HEADER": env.IDENTITY_HEADER },
    signal: minute(),
  });
  if (!own.ok) throw stopped("registry", "sign-in-" + own.status, true);
  const { access_token } = await own.json();
  const { refresh_token } = await form("/oauth2/exchange", { grant_type: "access_token", service, access_token });
  const scope = "repository:" + env.DUMP_REPOSITORY + ":pull";
  return (await form("/oauth2/token", { grant_type: "refresh_token", service, scope, refresh_token })).access_token;
}

async function bring() {
  const authorization = "Bearer " + (await signIn());
  const at = registry + "/v2/" + env.DUMP_REPOSITORY;
  const accept = "application/vnd.oci.image.manifest.v1+json";
  const manifest = await fetch(at + "/manifests/" + name, { headers: { authorization, accept }, signal: minute() }).then(json);
  const { digest, size } = manifest.layers[0];
  let answer = await fetch(at + "/blobs/" + digest, { headers: { authorization }, redirect: "manual" });
  if (answer.status >= 300 && answer.status < 400) {
    // Azure's storage takes its own signed address and refuses the registry's sign-in beside it.
    const next = new URL(answer.headers.get("location"), registry);
    if (next.protocol !== new URL(registry).protocol) throw stopped("registry", "redirect");
    answer = await fetch(next);
  }
  if (!answer.ok) await json(answer);
  const end = size - TAIL;
  const [head, tail] = [[], []];
  const plain = createHash("sha256");
  let offset = 0;
  let decipher;
  const out = createWriteStream(file + ".part", { mode: 0o600 });
  const closed = new Promise((resolve) => out.once("close", resolve));
  await pipeline(
    Readable.fromWeb(answer.body),
    async function* (chunks) {
      for await (const chunk of chunks) {
        const from = offset;
        offset += chunk.length;
        const part = (start, stop) => chunk.subarray(Math.max(start - from, 0), Math.max(stop - from, 0));
        // Copies, or each would keep its whole chunk in memory.
        if (from < HEAD) head.push(Buffer.from(part(0, HEAD)));
        if (offset > end) tail.push(Buffer.from(part(end, size)));
        if (offset < HEAD) continue;
        if (decipher === undefined) {
          decipher = createDecipheriv("aes-256-gcm", Buffer.from(env.DUMP_KEY, "base64"), Buffer.concat(head));
          decipher.setAAD(Buffer.from(name));
        }
        const text = decipher.update(part(HEAD, end));
        plain.update(text);
        yield text;
      }
      if (offset < size) throw stopped("registry", "cut", true);
      if (offset > size || end < HEAD) throw stopped("other-file");
      try {
        decipher.setAuthTag(Buffer.concat(tail));
        decipher.final();
      } catch {
        throw stopped("other-file");
      }
    },
    out,
  ).catch(async (error) => {
    // Its file may still be about to open: nothing is left behind once it is closed.
    await closed;
    throw error;
  });
  if (env.DATA_SHA256 && plain.digest("hex") !== env.DATA_SHA256) throw stopped("other-file");
  renameSync(file + ".part", file);
}

(async () => {
  for (let time = 1; ; time++) {
    try {
      return await bring();
    } catch (error) {
      const code = String(error.code || error.cause?.code || error.name).replace(/[^A-Za-z0-9_-]/g, "");
      const failed = error.reason ? error : code === "ENOSPC" ? stopped("no-space") : stopped("registry", code, true);
      rmSync(file + ".part", { force: true });
      if (failed.again && time < 14) {
        await wait(Math.min(pause * 2 ** (time - 1), pause * 12));
        continue;
      }
      const answer = failed.answer ? " answer=" + failed.answer : "";
      console.log("opscrew-data failed job=load step=fetch reason=" + failed.reason + " app=unknown" + answer);
      process.exitCode = 1;
      return;
    }
  }
})();
`;
