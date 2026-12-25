import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike, ManagedCloudFileRules, ManagedCloudFilesResult } from "@opscrew/contracts";
import {
  FILE_CASE_MOMENT,
  FILE_CASE_THROUGH,
  FILE_CASES,
  type FileEvent,
  outcomeOf,
} from "@opscrew/contracts/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { FILES_MARK, FILES_PROGRAM } from "./files-program";
import { AZURE_MANAGED_PROVIDER, createAzureConnector } from "./index";

const render = (
  kinds: string[],
  sets: string[],
  filesImage?: string,
  dataTask = false,
  more: { fileRules?: ManagedCloudFileRules; stateResources?: string[] } = {},
) => {
  const target = AZURE_MANAGED_PROVIDER.applyOverrides?.({
    target: AZURE_MANAGED_PROVIDER.designTarget?.({
      facts: {
        appKind: "fullstack",
        services: kinds.map((kind) => ({ kind, evidence: [kind] })),
      },
      requirements: { region: "us-east", dnsProvider: "none" },
      preset: "lean",
    }).target,
    setFlags: sets,
  }).target;
  const files = AZURE_MANAGED_PROVIDER.renderHcl?.({
    appName: "shop",
    environment: "prod",
    target,
    githubRepo: "acme/shop",
    containerPort: 8080,
    ...more,
    ...(filesImage === undefined ? {} : { filesImage }),
    ...(dataTask
      ? { dataTask: { image: "i", script: "s", transferImage: "i", transferScript: "s" } }
      : {}),
  });
  return new Map(files?.map(({ path, content }) => [path.split("/").at(-1), content]));
};
const IMAGE = "node@sha256:0";
const OWN = "network.dataSubnetCidr=10.42.14.0/27";

/** The storage account whose lifecycle policy is still there. */
const LEFT = "stshop1a2b";

describe("the old versions an app's storage on Azure keeps (feature 104)", () => {
  it("are kept as long as the database's backups, a week at least", () => {
    for (const [sets, kinds, kept] of [
      [["database.backupRetentionDays=30"], ["postgres", "s3"], 30],
      [["database.backupRetentionDays=7"], ["postgres", "s3"], 7],
      [[], ["s3"], 7],
    ] as const) {
      const files = render([...kinds], [...sets], IMAGE);
      const storage = files.get("storage.tf") ?? "";
      expect(storage).toContain("versioning_enabled = true");
      expect(storage).toMatch(new RegExp(`delete_retention_policy \\{\\s+days = ${kept}\\s`));
      expect(storage).toContain(`delete_after_days_since_creation = ${kept}\n`);
      // The storage stays closed to everything outside the app's network.
      expect(storage).toMatch(/public_network_access\s+= "Disabled"/);
      expect(files.get("outputs.tf")).toContain(`output "files_kept_days" {\n  value = ${kept}\n}`);
    }
  });

  it("change nothing for an app without a storage of its own", () => {
    const without = render(["postgres"], []);
    expect(render(["postgres"], [], IMAGE)).toEqual(without);
    expect([...without.values()].join("\n")).not.toMatch(/files_since|files_kept_days/);
  });

  it("are the user's to end where the storage has a rule of theirs, which stays", () => {
    const own = render(["s3"], ["compute=container-apps"], IMAGE, false, {
      fileRules: { yours: true },
      stateResources: ["azurerm_storage_management_policy.app", "terraform_data.files_since"],
    });
    const storage = own.get("storage.tf") ?? "";
    expect(storage).toContain("versioning_enabled = true");
    expect(storage).not.toMatch(/resource "(azurerm_storage_management_policy|terraform_data)"/);
    // One of OpsCrew's from before leaves the state, never Azure: the user's is in it.
    expect(storage.match(/from = .*/g)).toEqual([
      "from = azurerm_storage_management_policy.app",
      "from = terraform_data.files_since",
    ]);
    expect(storage.match(/destroy = false/g)).toHaveLength(2);
    expect(own.get("outputs.tf")).toContain('output "files_rules" {\n  value = "yours"\n}');
    expect(own.get("outputs.tf")).toContain("own_rules = true");
    expect(own.get("outputs.tf")).not.toMatch(/files_kept_days|files_since/);
    const first = render(["s3"], [], IMAGE, false, {
      fileRules: { yours: true },
      stateResources: [],
    });
    expect(first.get("storage.tf")).not.toContain("removed {");
  });

  it("are ended by OpsCrew's rule that is still there, which comes back into the state", () => {
    const storage = (stateResources: string[]) =>
      render(["s3"], [], IMAGE, false, {
        fileRules: { yours: false, left: LEFT },
        stateResources,
      }).get("storage.tf") ?? "";
    const again = storage(["azurerm_storage_account.app"]);
    expect(again).toContain(
      // As text: the id of an account that the same plan replaces isn't known before the apply, and an import needs one that is.
      `import {\n  to = azurerm_storage_management_policy.app\n  id = "/subscriptions/\${data.azurerm_client_config.current.subscription_id}/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.Storage/storageAccounts/stshop1a2b/managementPolicies/default"\n}`,
    );
    expect(again).toContain('resource "azurerm_storage_management_policy" "app"');
    expect(storage(["azurerm_storage_management_policy.app"])).toBe(
      render(["s3"], [], IMAGE).get("storage.tf"),
    );
  });

  it("are known since the storage was made, also when another takes its place", () => {
    expect(render(["s3"], [], IMAGE).get("storage.tf")).toContain(
      "triggers_replace = azurerm_storage_account.app.id",
    );
  });

  it("go back by a task in the app's network, where it has a place", () => {
    const task = render(["s3"], ["compute=container-apps"], IMAGE);
    const hcl = task.get("files-task.tf") ?? "";
    expect(hcl).toContain("azurerm_container_app_environment.app.id");
    expect(hcl).toContain(IMAGE);
    // Its role is on the storage alone, and can't delete an old version.
    expect(hcl.match(/scope\s+= .*/g)).toEqual([
      "scope                = azurerm_storage_account.app.id",
    ]);
    expect(hcl).toContain('"Storage Blob Data Contributor"');
    expect(task.get("files-task.mjs")).toBe(FILES_PROGRAM);
    expect(task.get("outputs.tf")).toContain("azurerm_container_app_job.files_task.id");
    for (const compute of ["app-service", "vm-compose"]) {
      const none = render(["postgres", "s3"], [`compute=${compute}`], IMAGE, true);
      expect(none.has("files-task.tf")).toBe(false);
      expect(none.get("outputs.tf")).not.toContain("files_task");
      const own = render(["postgres", "s3"], [`compute=${compute}`, OWN], IMAGE, true);
      expect(own.get("files-task.tf")).toContain("azurerm_container_app_environment.data_task.id");
    }
  });
});

interface Version {
  /** Its id, the time it was written; `""` from before the storage kept versions. */
  id: string;
  content: string;
  current?: boolean;
  /** Deleted by the storage's rule, and can still be undeleted. */
  deleted?: boolean;
  /** Where a copy came from. */
  from?: string;
  /** Without a checksum: a file written in blocks. */
  unsummed?: boolean;
}
type Storage = Record<string, Record<string, Version[]>>;
interface Asked {
  method: string;
  url: URL;
  headers: Record<string, string | string[] | undefined>;
}

const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
let made = 0;

/** Blob Storage that keeps versions, over HTTP; `refuse` comes before its own answers. */
async function blobs(
  storage: Storage,
  o: {
    page?: number;
    refuse?: (asked: Asked, tries: number) => [number, string] | undefined;
    /** Does what is asked, and the connection breaks before the answer. */
    lose?: (asked: Asked) => boolean;
  } = {},
) {
  const asked: Asked[] = [];
  const etag = (one: Version) => `"e-${one.id}-${one.content.length}"`;
  function answer(call: Asked): [status: number, body: string, headers?: Record<string, string>] {
    const { method, url, headers } = call;
    if (url.pathname === "/identity") {
      return [200, JSON.stringify({ access_token: "signed-in", expires_on: "0" })];
    }
    if (headers.authorization !== "Bearer signed-in") return [401, "<Code>NoAuth</Code>"];
    const [, container = "", ...rest] = url.pathname.split("/");
    const query = url.searchParams;
    if (container === "") {
      const names = Object.keys(storage).map(
        (name) => `<Container><Name>${name}</Name></Container>`,
      );
      return [200, `<E><Containers>${names.join("")}</Containers><NextMarker /></E>`];
    }
    const of = storage[container] as Record<string, Version[]>;
    if (query.get("restype") === "container") {
      const all = Object.entries(of)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([name, versions]) => versions.map((one) => ({ name, one })));
      const from = Number(query.get("marker") || 0);
      const to = from + (o.page ?? 5000);
      const list = all.slice(from, to).map(({ name, one }) => {
        const shown = name.includes("\n")
          ? `<Name Encoded="true">${encodeURIComponent(name)}</Name>`
          : `<Name>${xml(name)}</Name>`;
        const sum = one.unsummed === true ? "" : Buffer.from(one.content).toString("base64");
        return `<Blob>${shown}${one.deleted === true ? "<Deleted>true</Deleted>" : ""}${one.id === "" ? "" : `<VersionId>${one.id}</VersionId>`}${one.current === true && one.id !== "" ? "<IsCurrentVersion>true</IsCurrentVersion>" : ""}<Properties><Last-Modified>Mon, 01 Jun 2026 00:00:00 GMT</Last-Modified><Etag>${etag(one)}</Etag><Content-Length>${one.content.length}</Content-Length><Content-MD5>${sum}</Content-MD5>${one.from === undefined ? "" : `<CopySource>${xml(one.from)}</CopySource>`}</Properties></Blob>`;
      });
      const next = to < all.length ? `<NextMarker>${to}</NextMarker>` : "<NextMarker />";
      return [200, `<E><Blobs>${list.join("")}</Blobs>${next}</E>`];
    }
    const name = rest.map(decodeURIComponent).join("/");
    const versions = of[name] ?? [];
    const now = versions.find((one) => one.current === true);
    if (query.get("comp") === "undelete") {
      for (const one of versions) delete one.deleted;
      return [200, ""];
    }
    if (headers["if-none-match"] === "*" && now !== undefined) {
      return [409, "<Code>BlobAlreadyExists</Code>"];
    }
    if (method === "HEAD") {
      if (now === undefined) return [404, ""];
      const copied = { "x-ms-copy-status": "success", "x-ms-copy-source": now.from ?? "" };
      return [200, "", { "x-ms-version-id": now.id, ...(now.from === undefined ? {} : copied) }];
    }
    if (method === "DELETE" && now === undefined) return [404, "<Code>BlobNotFound</Code>"];
    if (
      headers["if-match"] !== undefined &&
      (now === undefined || headers["if-match"] !== etag(now))
    ) {
      return [412, "<Code>ConditionNotMet</Code>"];
    }
    if (method === "DELETE") {
      delete now?.current;
      return [202, ""];
    }
    const from = String(headers["x-ms-copy-source"]);
    const old = versions.find((one) => one.id === new URL(from).searchParams.get("versionid"));
    if (old === undefined || old.deleted === true) return [404, "<Code>CannotVerify</Code>"];
    delete now?.current;
    const { deleted: _, ...copy } = old;
    const id = `2026-06-10T00:00:00.${String(++made).padStart(3, "0")}0000Z`;
    of[name] = [...versions, { ...copy, id, current: true, from }];
    return [202, "", { "x-ms-copy-status": "success", "x-ms-version-id": id }];
  }
  const server = createServer((request, response) => {
    const call = {
      method: request.method ?? "",
      url: new URL(request.url ?? "/", "http://storage"),
      headers: request.headers,
    };
    asked.push(call);
    const no = o.refuse?.(call, asked.length);
    const [status, body, headers = {}] =
      no === undefined ? answer(call) : ([no[0], `<Code>${no[1]}</Code>`] as const);
    if (o.lose?.(call) === true) return request.socket.destroy();
    response.writeHead(status, { date: "Wed, 10 Jun 2026 00:00:00 GMT", ...headers });
    response.end(request.method === "HEAD" ? undefined : body);
  });
  await new Promise<void>((ready) => {
    server.listen(0, "127.0.0.1", ready);
  });
  onTestFinished(() => {
    server.close();
  });
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Runs the program as the task's container does. */
  const run = (job: "count" | "run", settings: Record<string, string> = {}) =>
    new Promise<ManagedCloudFilesResult>((done, failed) => {
      execFile(
        process.execPath,
        ["--input-type=module", "-e", FILES_PROGRAM],
        {
          timeout: 60_000,
          env: {
            FILES_URL: `${at}/`,
            FILES_JOB: job,
            FILES_MOMENT: "2026-06-03T00:00:00.000Z",
            FILES_THROUGH: "2026-06-09T00:00:00.000Z",
            FILES_COMPLETE: "yes",
            FILES_PAUSE_MS: "1",
            IDENTITY_ENDPOINT: `${at}/identity`,
            IDENTITY_HEADER: "x",
            AZURE_CLIENT_ID: "client",
            ...settings,
          },
        },
        (error, stdout) => {
          if (error !== null) return failed(error);
          expect(stdout.trim().split("\n")).toHaveLength(1);
          expect(stdout.startsWith(`${FILES_MARK} {`)).toBe(true);
          done(JSON.parse(stdout.slice(FILES_MARK.length)));
        },
      );
    });
  return { run, asked, storage };
}

const DAY = (day: number) => `2026-06-0${day}T00:00:00.0000000Z`;
/** What each file is now, by its name. */
const now = (files: Record<string, Version[]> | undefined) =>
  Object.fromEntries(
    Object.entries(files ?? {}).flatMap(([name, all]) => {
      const one = all.find(({ current }) => current === true);
      return one === undefined ? [] : [[name, one.content]];
    }),
  );
const scene = (): Storage => ({
  media: {
    "a b/ž+&(1)#?.txt": [
      { id: DAY(1), content: "old" },
      { id: DAY(5), content: "newer", current: true },
    ],
    "deleted.txt": [{ id: DAY(2), content: "was here" }],
    "expired.txt": [
      { id: DAY(1), content: "by the rule", deleted: true },
      { id: DAY(6), content: "x", current: true },
    ],
    "from-before.txt": [{ id: "", content: "never versioned", current: true }],
    "line\nbreak.txt": [{ id: DAY(5), content: "not there then", current: true }],
    "same.txt": [
      { id: DAY(1), content: "equal" },
      { id: DAY(5), content: "equal", current: true },
    ],
  },
  other: { "new.txt": [{ id: DAY(4), content: "n", current: true }] },
});
const THEN = {
  "a b/ž+&(1)#?.txt": "old",
  "deleted.txt": "was here",
  "expired.txt": "by the rule",
  "from-before.txt": "never versioned",
  "same.txt": "equal",
};

/** The versions that `events` left of the file `media/a`. */
function versionsOf(events: readonly FileEvent[]): Version[] {
  const all: Version[] = [];
  const puts: Version[] = [];
  events.forEach((event, index) => {
    for (const one of all) delete one.current;
    if ("deleted" in event) return;
    const old = "copyOf" in event ? puts[event.copyOf] : undefined;
    const one: Version = {
      id: event.at.replace("Z", `${String(index).padStart(4, "0")}Z`),
      content: "put" in event ? event.put : (old?.content ?? ""),
      current: true,
      ...(old === undefined
        ? {}
        : { from: `https://x/media/a?versionid=${encodeURIComponent(old.id)}` }),
    };
    all.push(one);
    puts.push(one);
  });
  return all;
}

describe("the rules the files task's program shares with `walkFiles` (feature 104)", () => {
  it.each(FILE_CASES)("a file $name", async (one) => {
    const { is, has } = one.azure ?? one;
    const { run, storage } = await blobs({ media: { a: versionsOf(one.events) } });
    const result = await run("run", {
      FILES_MOMENT: one.moment ?? FILE_CASE_MOMENT,
      FILES_THROUGH: FILE_CASE_THROUGH,
      FILES_COMPLETE: one.complete === false ? "no" : "yes",
      ...(one.undoes === undefined ? {} : { FILES_UNDOES: one.undoes }),
      ...(one.late === true ? { FILES_SURE_MS: "0" } : {}),
    });
    expect(outcomeOf(result)).toBe(is);
    expect(now(storage.media)).toEqual(has === undefined ? {} : { a: has });
  });
});

describe("the files task's program on Azure (feature 104)", () => {
  it("can be undone by the moment its result names, files it brought back included", async () => {
    const { run, storage } = await blobs(scene());
    const before = { media: now(storage.media), other: now(storage.other) };
    const { undo, ended, through } = await run("run", { FILES_THROUGH: "" });
    expect(through).toBe("2026-06-10T00:00:00.000Z");
    const undoing = (one: { undo?: string; ended?: string }) =>
      run("run", {
        FILES_MOMENT: String(one.undo),
        FILES_UNDOES: String(one.ended),
        FILES_THROUGH: "2026-06-11T00:00:00.000Z",
        // Also when old versions may be gone: Azure's record of the copy says it.
        FILES_COMPLETE: "no",
      });
    const files = () => ({ media: now(storage.media), other: now(storage.other) });
    const undone = await undoing({ undo, ended });
    expect(undone).toMatchObject({ found: { change: 2, back: 2, remove: 1 }, unknown: 0 });
    expect(files()).toEqual(before);
    // The same command again removes nothing that the first one brought back.
    const twice = await undoing({ undo, ended });
    expect(twice.found).toEqual({ change: 0, back: 0, remove: 0 });
    expect(files()).toEqual(before);
    await undoing(undone);
    expect(files()).toEqual({ media: THEN, other: {} });
    // What only counts, or finds nothing to do, has nothing to undo.
    expect((await run("count")).undo).toBeUndefined();
  });

  it("removes no file whose replaced version may be gone, when it undoes a run", async () => {
    const from = `https://x/media/a?versionid=${encodeURIComponent(DAY(1))}`;
    const files = (at: string) => ({
      a: [
        { id: DAY(1), content: "old" },
        { id: DAY(2), content: "replaced", deleted: true },
        { id: at, content: "old", from, current: true },
      ],
    });
    const undo = (day: number) => ({
      FILES_MOMENT: `2026-06-0${day - 1}T23:59:59.999Z`,
      FILES_UNDOES: `2026-06-0${day}T01:00:00.000Z`,
    });
    // Deleted by hand, and Azure still has it for a week.
    const some = await blobs({ media: files(DAY(4)) });
    expect(await some.run("run", undo(4))).toMatchObject({ done: { change: 1, remove: 0 } });
    expect(now(some.storage.media)).toEqual({ a: "replaced" });
    // Longer ago, Azure may not say any more that there was another version.
    const later = files(DAY(3));
    later.a.splice(1, 1);
    const none = await blobs({ media: later });
    expect(await none.run("run", undo(3))).toMatchObject({ same: 1, done: { remove: 0 } });
    expect(now(none.storage.media)).toEqual({ a: "old" });
  });

  it("knows its own write after the answer to it was lost", async () => {
    const lost = new Set<string>();
    const { run, storage } = await blobs(scene(), {
      lose: ({ method, url }) => {
        const key = `${method} ${url.pathname}`;
        if (method === "GET" || method === "HEAD" || url.search !== "" || lost.has(key)) {
          return false;
        }
        return lost.add(key).size > 0;
      },
    });
    const result = await run("run");
    expect(lost.size).toBe(5);
    expect(result).toMatchObject({ done: { change: 2, back: 1, remove: 2 }, newer: 0, failed: 0 });
    expect(now(storage.media)).toEqual(THEN);
  });

  it("doesn't take another's write for its own after a lost answer", async () => {
    let tries = 0;
    const { run } = await blobs(
      { media: { a: [{ id: DAY(1), content: "old" }] } },
      {
        // The first try never reached Azure, and something else wrote the file meanwhile.
        refuse: ({ method }) =>
          method === "PUT"
            ? tries++ === 0
              ? [503, "ServerBusy"]
              : [409, "BlobAlreadyExists"]
            : undefined,
      },
    );
    expect(await run("run")).toMatchObject({ newer: 1, failed: 0, done: { back: 0 } });
  });

  it("knows both of Azure's words for a file that changed, and that a lease isn't one", async () => {
    const refused = (code: string) =>
      blobs(scene(), {
        refuse: ({ headers }) =>
          headers["x-ms-copy-source"] === undefined ? undefined : [412, code],
      });
    const changed = await (await refused("TargetConditionNotMet")).run("run");
    expect(changed).toMatchObject({ newer: 3, failed: 0 });
    const leased = await (await refused("LeaseIdMissing")).run("run");
    expect(leased).toMatchObject({ newer: 0, failed: 3 });
  });

  it("counts first, then does the same, and a second run finds nothing left", async () => {
    const { run, asked, storage } = await blobs(scene(), { page: 3 });
    const counted = await run("count");
    expect(counted).toMatchObject({
      found: { change: 2, back: 1, remove: 2 },
      done: { change: 0, back: 0, remove: 0 },
      same: 2,
      unknown: 0,
      newer: 0,
      failed: 0,
    });
    expect(counted.first).toContainEqual({ name: "media/line?break.txt", what: "remove" });
    expect(asked.every(({ method }) => method === "GET")).toBe(true);

    const done = await run("run");
    expect(done.found).toEqual(counted.found);
    expect(done.done).toEqual(counted.found);
    expect(done.bytes).toBe(counted.bytes);
    expect(now(storage.media)).toEqual(THEN);
    expect(now(storage.other)).toEqual({});
    // No version is ever deleted, so what was there before can go back too.
    expect(storage.media?.["a b/ž+&(1)#?.txt"]?.map(({ content }) => content)).toEqual([
      "old",
      "newer",
      "old",
    ]);
    expect(asked.some(({ method, url }) => method === "DELETE" && url.search !== "")).toBe(false);

    const again = await run("run", { FILES_THROUGH: "2026-06-11T00:00:00.000Z" });
    expect(again).toMatchObject({ found: { change: 0, back: 0, remove: 0 }, same: 5 });
  });

  it("knows a copy of its own by where it came from, for a file without a checksum", async () => {
    const files = {
      "big.bin": [
        { id: DAY(1), content: "big", unsummed: true },
        { id: DAY(5), content: "gib", unsummed: true, current: true },
      ],
    };
    const { run } = await blobs({ media: files });
    expect((await run("run")).done.change).toBe(1);
    expect((await run("run")).same).toBe(1);
  });

  it("leaves what was written since the plan, and what the bucket can't know", async () => {
    const { run, storage } = await blobs({
      media: {
        "just.txt": [
          { id: DAY(1), content: "old" },
          { id: "2026-06-09T12:00:00.0000000Z", content: "just now", current: true },
        ],
        "no-version.txt": [{ id: DAY(5), content: "new or not", current: true }],
      },
    });
    expect(await run("run", { FILES_COMPLETE: "no" })).toMatchObject({
      newer: 1,
      unknown: 1,
      done: { change: 0, back: 0, remove: 0 },
    });
    expect(now(storage.media)).toEqual({ "just.txt": "just now", "no-version.txt": "new or not" });
  });

  it("leaves a file that something writes during the run", async () => {
    const { run } = await blobs(scene(), {
      refuse: ({ headers }) =>
        headers["x-ms-copy-source"] === undefined ? undefined : [412, "ConditionNotMet"],
    });
    expect(await run("run")).toMatchObject({ newer: 3, failed: 0, done: { remove: 2 } });
  });

  it("goes on past a file that fails, and tries again when Azure is busy", async () => {
    const { run, storage } = await blobs(scene(), {
      refuse: ({ method, url }, tries) =>
        method === "PUT" && url.pathname.includes("deleted")
          ? [403, "AuthorizationPermissionMismatch"]
          : tries % 3 === 0
            ? [503, "ServerBusy"]
            : undefined,
    });
    expect(await run("run")).toMatchObject({
      done: { change: 2, back: 0, remove: 2 },
      failed: 1,
      firstFailed: [{ name: "media/deleted.txt", why: "AuthorizationPermissionMismatch" }],
    });
    const { "deleted.txt": _, ...others } = THEN;
    expect(now(storage.media)).toEqual(others);
  });

  it("stops when every file fails, and says that it stopped", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`f${index}`, [{ id: DAY(1), content: "x" }]]),
    );
    const { run } = await blobs(
      { media: many },
      { refuse: ({ method }) => (method === "PUT" ? [403, "Denied"] : undefined) },
    );
    const result = await run("run");
    expect(result.stopped).toBe("20 files in a row failed");
    expect(result.failed).toBeLessThan(60);
    expect(result.firstFailed).toHaveLength(10);

    const unlisted = await blobs(scene(), {
      refuse: ({ url }) => (url.pathname === "/" ? [403, "Denied"] : undefined),
    });
    expect((await unlisted.run("count")).stopped).toContain("didn't list its containers");
  });
});

const JOB =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.App/jobs/opscrew-shop-prod-files";
const PLACE = { url: "https://x", job: JOB, workspace: "00000000-0000-4000-8000-00000000000a" };
const RESULT: ManagedCloudFilesResult = {
  found: { change: 1, back: 2, remove: 3 },
  same: 4,
  unknown: 0,
  bytes: 5,
  first: [{ name: "media/a", what: "change" }],
  done: { change: 0, back: 0, remove: 0 },
  newer: 0,
  failed: 0,
  firstFailed: [],
  through: "2026-06-09T00:00:00.000Z",
};

/** Azure with the files task, whose run answers `states` one after another. */
function cloud(input: {
  states: string[];
  logs?: (string | undefined)[];
  earlier?: string;
  /** What Log Analytics has of earlier runs. Absent: no container has written to it yet. */
  records?: string[];
}) {
  const bodies: Record<string, unknown>[] = [];
  const lookups: string[] = [];
  let [polled, asked, started] = [0, 0, false];
  const fetch: FetchLike = async (at, init) => {
    const { pathname: path, hostname } = new URL(String(at));
    const ok = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status });
    const body = init?.body === undefined ? {} : JSON.parse(String(init.body));
    if (path === JOB) {
      return ok({
        properties: {
          template: {
            containers: [
              {
                name: "files",
                image: IMAGE,
                command: ["node"],
                args: ["-e", "program"],
                env: [{ name: "FILES_URL", value: "https://x" }],
                resources: { cpu: 0.5, memory: "1Gi", ephemeralStorage: "2Gi" },
              },
            ],
          },
        },
      });
    }
    if (path === `${JOB}/start`) {
      started = true;
      bodies.push(body);
      return ok({ name: "run-1" });
    }
    if (path === `${JOB}/executions`) {
      const status = input.states[Math.min(polled, input.states.length - 1)];
      if (started) polled++;
      return ok({
        value: [
          ...(input.earlier === undefined
            ? []
            : [{ name: "run-0", properties: { status: input.earlier } }]),
          ...(started ? [{ name: "run-1", properties: { status } }] : []),
        ],
      });
    }
    if (hostname === "api.loganalytics.io" && String(body.query).includes("undo")) {
      lookups.push(String(body.query));
      return input.records === undefined
        ? ok({ error: {} }, 400)
        : ok({ tables: [{ rows: input.records.map((one) => [one]) }] });
    }
    if (hostname === "api.loganalytics.io") {
      bodies.push(body);
      const line = input.logs?.[Math.min(asked++, input.logs.length - 1)];
      return line === undefined
        ? ok({ error: {} }, 400)
        : ok({ tables: [{ rows: line === "" ? [] : [[line]] }] });
    }
    return ok({}, 404);
  };
  const connector = createAzureConnector({
    fetch,
    env: {
      AZURE_SUBSCRIPTION_ID: "00000000-0000-4000-8000-000000000001",
      AZURE_ACCESS_TOKEN: "arm",
      AZURE_LOG_ANALYTICS_ACCESS_TOKEN: "logs",
    },
    redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
    sleep: async () => {},
  });
  const run = (write: boolean, files: unknown = PLACE, undoes?: string) =>
    connector.putFilesBack?.({
      region: "eastus2",
      files,
      moment: "2026-06-03T00:00:00.000Z",
      ...(write ? { through: "2026-06-09T00:00:00.000Z" } : {}),
      ...(undoes === undefined ? {} : { undoes }),
      complete: true,
      write,
    });
  return { run, bodies, lookups };
}

describe("a run of the files task on Azure (feature 104)", () => {
  const line = `${FILES_MARK} ${JSON.stringify(RESULT)}`;

  it("starts it with what to do, waits, and reads its one line", async () => {
    const { run, bodies } = cloud({
      states: ["Running", "Running", "Succeeded"],
      logs: [undefined, "", line],
      earlier: "Succeeded",
    });
    expect(await run(false)).toEqual(RESULT);
    expect(bodies[0]).toEqual({
      containers: [
        {
          name: "files",
          image: IMAGE,
          command: ["node"],
          args: ["-e", "program"],
          resources: { cpu: 0.5, memory: "1Gi" },
          env: [
            { name: "FILES_URL", value: "https://x" },
            { name: "FILES_JOB", value: "count" },
            { name: "FILES_MOMENT", value: "2026-06-03T00:00:00.000Z" },
            { name: "FILES_COMPLETE", value: "yes" },
          ],
        },
      ],
    });
    expect(bodies[1]?.query).toContain('ContainerGroupName_s startswith "run-1"');
    const written = cloud({ states: ["Succeeded"], logs: [line] });
    await written.run(true);
    expect(JSON.stringify(written.bodies[0])).toContain('{"name":"FILES_JOB","value":"run"}');
    expect(JSON.stringify(written.bodies[0])).toContain(
      '{"name":"FILES_THROUGH","value":"2026-06-09T00:00:00.000Z"}',
    );
  });

  it("finds when the run ended that the moment undoes, in that run's own line", async () => {
    const ended = "2026-06-03T05:00:00.000Z";
    const record = (more: object) => `${FILES_MARK} ${JSON.stringify({ ...RESULT, ...more })}`;
    const its = { undo: "2026-06-03T00:00:00.000Z", ended };
    // One that stopped half-way has a record too.
    for (const more of [its, { ...its, stopped: "20 files in a row failed", failed: 20 }]) {
      const { run, bodies, lookups } = cloud({
        states: ["Succeeded"],
        logs: [line],
        records: [`${FILES_MARK} {"undo":"2026-06-03T00:00:00.000Z"}`, record(more)],
      });
      expect(await run(false)).toEqual({ ...RESULT, undoes: ended });
      expect(JSON.stringify(bodies[0])).toContain(`{"name":"FILES_UNDOES","value":"${ended}"}`);
      // Only what the files task itself printed.
      expect(lookups).toEqual([
        expect.stringContaining('ContainerGroupName_s startswith "opscrew-shop-prod-files-"'),
      ]);
    }
    const { undo: _, ...without } = its;
    const other = { ...its, undo: "2026-06-02T00:00:00.000Z" };
    const vague = { ...its, ended: "later" };
    for (const records of [undefined, [], [record(without)], [record(other)], [record(vague)]]) {
      const { run, bodies } = cloud({
        states: ["Succeeded"],
        logs: [line],
        ...(records === undefined ? {} : { records }),
      });
      expect(await run(false)).toEqual(RESULT);
      expect(JSON.stringify(bodies[0])).not.toContain("FILES_UNDOES");
    }
    // The run does what the plan said, whatever the log says by then.
    const written = cloud({ states: ["Succeeded"], logs: [line], records: [] });
    expect(await written.run(true, PLACE, ended)).toEqual({ ...RESULT, undoes: ended });
    expect(JSON.stringify(written.bodies[0])).toContain("FILES_UNDOES");
    expect(written.lookups).toEqual([]);
  });

  it("starts nothing beside a run that still goes on", async () => {
    const { run, bodies } = cloud({ states: ["Succeeded"], earlier: "Running" });
    await expect(run(true)).rejects.toThrow(/still goes on at Azure/);
    expect(bodies).toEqual([]);
  });

  it("says what is known of a run that says nothing", async () => {
    await expect(cloud({ states: ["Failed"], logs: [""] }).run(true)).rejects.toMatchObject({
      message: expect.stringContaining("ended at Azure (Failed)"),
      hint: expect.stringContaining("the moment that undoes it"),
    });
    const counted = cloud({ states: ["Failed"], logs: [""] }).run(false);
    await expect(counted).rejects.toMatchObject({ hint: expect.not.stringContaining("undoes") });
    await expect(
      cloud({ states: ["Succeeded"], logs: [`${FILES_MARK} {"found":1}`] }).run(true),
    ).rejects.toThrow(/couldn't read what it did/);
    await expect(cloud({ states: ["Running"] }).run(true)).rejects.toMatchObject({
      message: expect.stringContaining("stopped waiting"),
      hint: expect.stringContaining("the moment that undoes it"),
    });
  });

  it("says how to get the task where the app has none", async () => {
    const { run, bodies } = cloud({ states: [] });
    await expect(run(false, { ...PLACE, job: undefined })).rejects.toMatchObject({
      message: expect.stringContaining("has no files task"),
      hint: expect.stringContaining("network.dataSubnetCidr"),
    });
    expect(bodies).toEqual([]);
  });
});

describe("the lifecycle rules of the app's storage on Azure (feature 104)", () => {
  const look = (answer: { status?: number; rules?: string[] }) => {
    const asked: string[] = [];
    const connector = createAzureConnector({
      fetch: async (at) => {
        asked.push(String(at));
        const rules = (answer.rules ?? []).map((name) => ({ name, enabled: true }));
        return new Response(JSON.stringify({ properties: { policy: { rules } } }), {
          status: answer.status ?? 200,
        });
      },
      env: { AZURE_SUBSCRIPTION_ID: "sub", AZURE_ACCESS_TOKEN: "arm" },
      redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
      sleep: async () => {},
    });
    const own = connector.fileRules?.({
      region: "eastus2",
      appName: "shop",
      environment: "prod",
      target: {},
      outputs: { storage_url: "https://stshop1a2b.blob.core.windows.net/" },
    });
    return { own, asked };
  };

  it("are the user's unless OpsCrew's is the only one", async () => {
    const { own, asked } = look({ rules: ["old-versions"] });
    expect(await own).toEqual({ yours: false, left: LEFT });
    expect(asked.at(-1)).toContain(
      "/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.Storage/storageAccounts/stshop1a2b/managementPolicies/default?",
    );
    expect(await look({ status: 404 }).own).toEqual({ yours: false });
    // An empty policy is in the way of a new one too.
    expect(await look({ rules: [] }).own).toEqual({ yours: false, left: LEFT });
    expect(await look({ rules: ["archive"] }).own).toEqual({ yours: true });
    expect(await look({ rules: ["old-versions", "archive"] }).own).toEqual({ yours: true });
    await expect(look({ status: 403 }).own).rejects.toThrow(/lifecycle rules/);
  });
});
