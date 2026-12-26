/**
 * What takes a dump out of the data task for a move away from Azure (feature 104): the last container
 * of its run, with Node. It encrypts the file that the database's container made and pushes it to the
 * app's container registry, as `ManagedCloudSealedDump` says it travels, under the file's own name. It
 * has a sign-in for the move's repository alone, which lasts about an hour, and no login to the
 * database.
 *
 * Its variables: `DUMP_REGISTRY` (`https://<host>`), `DUMP_REPOSITORY`, `DUMP_TOKEN` and `DUMP_KEY`
 * (secrets), `DATA_FILE` and `DATA_DIR`.
 */
export const STORE_PROGRAM = String.raw`// OpsCrew's data task: sends the file that it made.
const { createCipheriv, createHash, randomBytes } = require("node:crypto");
const { createReadStream } = require("node:fs");
const env = process.env;
const registry = env.DUMP_REGISTRY;
const name = env.DATA_FILE;
const pause = Number(env.DUMP_PAUSE_MS || 5000);
const CHUNK = Number(env.DUMP_CHUNK_BYTES || 4194304);
const at = registry + "/v2/" + env.DUMP_REPOSITORY;
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const DATA = "application/octet-stream";

const stopped = (reason, answer, again) => Object.assign(new Error(reason), { reason, answer, again });
const sha256 = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");

async function ask(method, url, good, type, body, headers = {}) {
  const answer = await fetch(url, {
    method,
    headers: { authorization: "Bearer " + env.DUMP_TOKEN, ...(type ? { "content-type": type } : {}), ...headers },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(120000),
  });
  await answer.body?.cancel();
  const { status } = answer;
  if (status !== good) throw stopped("registry", String(status), status >= 500 || status === 408 || status === 429);
  return answer.headers;
}

/** Where the upload goes on, which only this registry may say. */
function next(headers) {
  const url = new URL(headers.get("location") || "", registry);
  if (url.origin !== new URL(registry).origin) throw stopped("registry", "address");
  return url;
}

async function finish(place, digest, body) {
  place.searchParams.set("digest", digest);
  await ask("PUT", place.href, 201, DATA, body);
}

const begin = async () => next(await ask("POST", at + "/blobs/uploads/", 202));

async function store() {
  const start = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(env.DUMP_KEY, "base64"), start);
  cipher.setAAD(Buffer.from(name));
  const hash = createHash("sha256");
  let place = await begin();
  let kept = [start];
  let held = start.length;
  let size = 0;
  const send = async (least) => {
    let bytes = Buffer.concat(kept);
    while (bytes.length >= least && bytes.length > 0) {
      const chunk = bytes.subarray(0, CHUNK);
      const end = size + chunk.length - 1;
      const headers = await ask("PATCH", place.href, 202, DATA, chunk, { "content-range": size + "-" + end });
      if (Number(/-([0-9]+)$/.exec(headers.get("range") || "")?.[1]) !== end) throw stopped("registry", "cut", true);
      place = next(headers);
      hash.update(chunk);
      size += chunk.length;
      bytes = bytes.subarray(CHUNK);
    }
    // A copy, or it would keep the whole of what it was cut from in memory.
    kept = [Buffer.from(bytes)];
    held = bytes.length;
  };
  for await (const chunk of createReadStream(env.DATA_DIR + "/" + name, { highWaterMark: 1048576 })) {
    kept.push(cipher.update(chunk));
    held += chunk.length;
    if (held >= CHUNK) await send(CHUNK);
  }
  cipher.final();
  kept.push(cipher.getAuthTag());
  await send(0);
  const digest = "sha256:" + hash.digest("hex");
  await finish(place, digest);
  // Without a manifest the registry forgets the blob, and nothing finds it by a name.
  await finish(await begin(), sha256("{}"), "{}");
  const manifest = {
    schemaVersion: 2,
    mediaType: MANIFEST,
    config: { mediaType: "application/vnd.oci.empty.v1+json", digest: sha256("{}"), size: 2 },
    layers: [{ mediaType: DATA, digest, size }],
  };
  await ask("PUT", at + "/manifests/" + name, 201, MANIFEST, JSON.stringify(manifest));
}

(async () => {
  for (let time = 1; ; time++) {
    try {
      return await store();
    } catch (error) {
      const code = String(error.code || error.cause?.code || error.name).replace(/[^A-Za-z0-9_-]/g, "");
      const failed = error.reason ? error : code === "ENOENT" ? stopped("error") : stopped("registry", code, true);
      if (failed.again && time < 5) {
        await new Promise((resolve) => setTimeout(resolve, pause * 2 ** (time - 1)));
        continue;
      }
      const answer = failed.answer ? " answer=" + failed.answer : "";
      console.log("opscrew-data failed job=dump step=store reason=" + failed.reason + " app=in" + answer);
      process.exitCode = 1;
      return;
    }
  }
})();
`;
