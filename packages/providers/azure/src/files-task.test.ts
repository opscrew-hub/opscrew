import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchLike, ManagedCloudFilesResult } from "@opscrew/contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import { FILES_MARK, FILES_PROGRAM } from "./files-program";
import { AZURE_MANAGED_PROVIDER, createAzureConnector } from "./index";

const render = (kinds: string[], sets: string[], filesImage?: string, dataTask = false) => {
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
    ...(filesImage === undefined ? {} : { filesImage }),
    ...(dataTask
      ? { dataTask: { image: "i", script: "s", transferImage: "i", transferScript: "s" } }
      : {}),
  });
  return new Map(files?.map(({ path, content }) => [path.split("/").at(-1), content]));
};
const IMAGE = "node@sha256:0";
const OWN = "network.dataSubnetCidr=10.42.14.0/27";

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
  o: { page?: number; refuse?: (asked: Asked, tries: number) => [number, string] | undefined } = {},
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
    const id = `2026-06-10T00:00:00.${String(++made).padStart(7, "0")}Z`;
    of[name] = [...versions, { ...copy, id, current: true, from }];
    return [202, "", { "x-ms-copy-status": "success" }];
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
    response.writeHead(status, headers);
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

describe("the files task's program on Azure (feature 104)", () => {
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
};

/** Azure with the files task, whose run answers `states` one after another. */
function cloud(input: { states: string[]; logs?: (string | undefined)[]; earlier?: string }) {
  const bodies: Record<string, unknown>[] = [];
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
  const run = (write: boolean, files: unknown = PLACE) =>
    connector.putFilesBack?.({
      region: "eastus2",
      files,
      moment: "2026-06-03T00:00:00.000Z",
      through: "2026-06-09T00:00:00.000Z",
      complete: true,
      write,
    });
  return { run, bodies };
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
            { name: "FILES_THROUGH", value: "2026-06-09T00:00:00.000Z" },
            { name: "FILES_COMPLETE", value: "yes" },
          ],
        },
      ],
    });
    expect(bodies[1]?.query).toContain('ContainerGroupName_s startswith "run-1"');
    const written = cloud({ states: ["Succeeded"], logs: [line] });
    await written.run(true);
    expect(JSON.stringify(written.bodies[0])).toContain('{"name":"FILES_JOB","value":"run"}');
  });

  it("starts nothing beside a run that still goes on", async () => {
    const { run, bodies } = cloud({ states: ["Succeeded"], earlier: "Running" });
    await expect(run(true)).rejects.toThrow(/still goes on at Azure/);
    expect(bodies).toEqual([]);
  });

  it("says what is known of a run that says nothing", async () => {
    await expect(cloud({ states: ["Failed"], logs: [""] }).run(true)).rejects.toThrow(
      /ended at Azure \(Failed\)/,
    );
    await expect(
      cloud({ states: ["Succeeded"], logs: [`${FILES_MARK} {"found":1}`] }).run(true),
    ).rejects.toThrow(/couldn't read what it did/);
    await expect(cloud({ states: ["Running"] }).run(true)).rejects.toThrow(/stopped waiting/);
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
