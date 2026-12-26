import { createHash } from "node:crypto";
import type { FetchLike, ManagedCloudDumpUpload } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { MOST_DUMP_BYTES } from "./dump-upload";
import { AZURE_MANAGED_PROVIDER, createAzureConnector } from "./index";

it("tells a move its limit for a dump and the versions that it makes (#664)", () => {
  expect(AZURE_MANAGED_PROVIDER.mostDumpBytes).toBe(MOST_DUMP_BYTES);
  expect(AZURE_MANAGED_PROVIDER.newDatabaseVersions).toEqual({ postgres: "17", mysql: "8.4" });
});

const HOST = "crshopprod0a1b2c3d.azurecr.io";
const VAULT = "https://kd-shop-prod-0a1b2c3d.vault.azure.net";
const TASK = { registry: HOST, vault: `${VAULT}/` };
const PLACE = { region: "eastus2", task: TASK, file: "move-trial.dump" };
const DIGEST = `sha256:${"a".repeat(64)}`;

/** The app's registry and the data task's Key Vault. `answers` comes before them. */
function azure(answers: (call: string) => Response | undefined = () => undefined) {
  const calls: { call: string; token: string; body: string }[] = [];
  const literals: string[] = [];
  const versions: { id: string; attributes: { enabled: boolean } }[] = [];
  const values = new Map<string, string>();
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const call = `${init?.method} ${url.host === HOST ? "" : url.host}${url.pathname}`;
    const body = String(init?.body ?? "");
    const token = String(new Headers(init?.headers).get("authorization"));
    calls.push({ call: `${call}${url.searchParams.get("digest") ?? ""}`, token, body });
    const other = answers(call);
    if (other !== undefined) return other;
    const form = new URLSearchParams(body);
    switch (call) {
      case "POST /oauth2/exchange":
        return json({ refresh_token: `refresh for ${form.get("access_token")}` });
      case "POST /oauth2/token":
        return json({ access_token: `may ${form.get("scope")}` });
      case "POST /v2/opscrew_move_dump/blobs/uploads/":
        return new Response(null, { status: 202, headers: { location: "/v2/up/1?_state=a%2Bb" } });
      case "GET /v2/opscrew_move_dump/manifests/move-trial.dump":
        return json({ schemaVersion: 2, layers: [{ digest: DIGEST, size: 1028 }] });
      case "PUT /v2/up/1":
      case "PUT /v2/opscrew_move_dump/manifests/move-trial.dump":
        return new Response(null, { status: 201 });
      case "DELETE /acr/v1/opscrew_move_dump":
        return json({}, 202);
    }
    const [method, where = ""] = call.split(" ");
    if (where === `${new URL(VAULT).host}/secrets/dump-key` && method === "PUT") {
      const id = `${VAULT}/secrets/dump-key/v${versions.length + 1}`;
      versions.push({ id, attributes: { enabled: true } });
      values.set(id, JSON.parse(body).value);
      return json({ id });
    }
    if (where.endsWith("/secrets/dump-key/versions")) return json({ value: versions });
    const version = versions.find(({ id }) => id === `https://${where}`);
    if (version !== undefined && method === "GET") return json({ value: values.get(version.id) });
    if (version !== undefined) Object.assign(version, JSON.parse(body));
    return version === undefined ? json({}, 404) : json({});
  };
  const connector = createAzureConnector({
    fetch,
    env: {
      AZURE_SUBSCRIPTION_ID: "00000000-0000-4000-8000-000000000001",
      AZURE_ACCESS_TOKEN: "arm",
      AZURE_KEY_VAULT_ACCESS_TOKEN: "vault",
    },
    redactor: {
      addLiteral: (value) => literals.push(value),
      redact: (text) => literals.reduce((all, one) => all.replaceAll(one, "[hidden]"), text),
      redactDeep: (value) => value,
    },
    sleep: async () => {},
  });
  const start = async (bytes = 1000) =>
    (await connector.startDumpUpload?.({ ...PLACE, bytes })) as ManagedCloudDumpUpload;
  return { connector, start, calls, literals, versions, did: () => calls.map(({ call }) => call) };
}

describe("a dump that goes through the app's container registry (feature 104)", () => {
  it("gives the old server a sign-in for the move's repository alone, and a key of its own", async () => {
    const { start, calls, literals } = azure();
    const { parts, sealed } = await start();
    expect(parts).toEqual([]);
    expect(calls).toEqual([]);
    expect(sealed).toMatchObject({
      registry: `https://${HOST}`,
      repository: "opscrew_move_dump",
      name: PLACE.file,
    });
    expect(Buffer.from(sealed?.key ?? "", "base64")).toHaveLength(32);
    expect((await start()).sealed?.key).not.toBe(sealed?.key);
    const token = await sealed?.token();
    expect(token).toBe("may repository:opscrew_move_dump:pull,push");
    // The user's own sign-in goes to the registry, never to the old server.
    expect(new URLSearchParams(calls[0]?.body).get("access_token")).toBe("arm");
    expect(literals).toEqual(expect.arrayContaining([sealed?.key, token, "refresh for arm"]));
  });

  it("names what was sent with a manifest, once the key is in the Key Vault", async () => {
    const { start, calls, did, versions } = azure();
    const upload = await start();
    await upload.finish([DIGEST]);
    const empty = `sha256:${createHash("sha256").update("{}").digest("hex")}`;
    expect(did()).toEqual([
      `PUT ${new URL(VAULT).host}/secrets/dump-key`,
      "POST /oauth2/exchange",
      "POST /oauth2/token",
      "POST /v2/opscrew_move_dump/blobs/uploads/",
      `PUT /v2/up/1${empty}`,
      "PUT /v2/opscrew_move_dump/manifests/move-trial.dump",
    ]);
    expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ value: upload.sealed?.key });
    expect(versions).toHaveLength(1);
    expect(JSON.parse(calls.at(-1)?.body ?? "")).toMatchObject({
      config: { digest: empty, size: 2 },
      layers: [{ digest: DIGEST, size: 1028 }],
    });
  });

  it("gives the new server one file with a sign-in that only reads, and the key to open it", async () => {
    const { connector, start, literals } = azure();
    const upload = await start();
    await upload.finish([DIGEST]);
    const { url, headers, sealed } = (await connector.openDump?.(PLACE)) ?? {};
    expect(url).toBe(`https://${HOST}/v2/opscrew_move_dump/blobs/${DIGEST}`);
    expect(headers).toEqual({ authorization: "Bearer may repository:opscrew_move_dump:pull" });
    expect(sealed).toEqual({ name: PLACE.file, key: upload.sealed?.key });
    expect(literals).toContain(sealed?.key);
  });

  it("says that a copy is gone, also when its key alone is", async () => {
    const none = azure();
    await expect(none.connector.openDump?.(PLACE)).rejects.toMatchObject({
      message: "The database's copy is no longer at Azure.",
      hint: expect.stringContaining("makes a new copy"),
    });
    const { connector, start } = azure((call) =>
      call.startsWith("GET /v2/") ? new Response("{}", { status: 404 }) : undefined,
    );
    await (await start()).finish([DIGEST]);
    await expect(connector.openDump?.(PLACE)).rejects.toThrow("no longer at Azure");
    const other = azure((call) => (call.startsWith("GET /v2/") ? new Response("{}") : undefined));
    await (await other.start()).finish([DIGEST]);
    await expect(other.connector.openDump?.(PLACE)).rejects.toThrow("didn't say where");
  });

  it("refuses one that the data task has no disk for, before anything is sent", async () => {
    const { start, calls } = azure();
    await expect(start(7 * 1024 ** 3 + 1)).rejects.toMatchObject({
      message: expect.stringContaining("at most 7 GB to Azure"),
    });
    expect(calls).toEqual([]);
  });

  it("refuses an infrastructure whose task reads no registry", async () => {
    const { connector } = azure();
    const task = { vault: VAULT, registry: "registry.example" };
    await expect(connector.startDumpUpload?.({ ...PLACE, task, bytes: 1 })).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew provision"),
    });
  });

  it("leaves nothing of an upload that ends early, also a blob that no manifest names", async () => {
    const { start, did, versions } = azure((call) =>
      call.includes("/manifests/") ? new Response("no", { status: 500 }) : undefined,
    );
    const upload = await start();
    await expect(upload.finish([DIGEST])).rejects.toThrow("didn't take the database's copy");
    await upload.cancel();
    expect(did()).toContain(`DELETE /v2/opscrew_move_dump/blobs/${DIGEST}`);
    expect(did().at(-1)).toBe("DELETE /acr/v1/opscrew_move_dump");
    expect(versions.map(({ attributes }) => attributes.enabled)).toEqual([false]);
  });

  it("deletes the repository and turns the key off, and finds nothing to do after that", async () => {
    let gone = false;
    const cloud = azure((call) => {
      if (!call.startsWith("DELETE /acr/")) return undefined;
      const answer = new Response("{}", { status: gone ? 404 : 202 });
      gone = true;
      return answer;
    });
    await (await cloud.start()).finish([DIGEST]);
    await cloud.connector.deleteDump?.(PLACE);
    expect(cloud.versions.map(({ attributes }) => attributes.enabled)).toEqual([false]);
    expect(cloud.calls.at(-1)?.token).toBe(
      "Bearer may repository:opscrew_move_dump:delete,metadata_read",
    );
    await cloud.connector.deleteDump?.(PLACE);
  });

  it("names what is left, with the commands that remove it", async () => {
    const cloud = azure((call) =>
      call.startsWith("DELETE /acr/") || call.includes("/versions")
        ? new Response("denied for arm", { status: 403 })
        : undefined,
    );
    await expect(cloud.connector.deleteDump?.(PLACE)).rejects.toMatchObject({
      message: expect.stringContaining("didn't delete the database's copy (HTTP 403)"),
      hint: "Remove what is left yourself with `az keyvault secret set-attributes --vault-name kd-shop-prod-0a1b2c3d --name dump-key --enabled false` and `az acr repository delete --name crshopprod0a1b2c3d --repository opscrew_move_dump --yes`.",
    });
  });
});
