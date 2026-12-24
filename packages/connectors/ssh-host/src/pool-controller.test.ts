// Feature 100 (T10019): what runs the program for servers on demand on `app`, with a fake Docker.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { newPoolSlots, POOL_SCRIPT, POOL_SHA256 } from "@opscrew/controllers";
import { BOOT } from "@opscrew/controllers/testing";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import { OnDemandApp, POOL_ID } from "./__fixtures__/on-demand-app";
import { AUTOSCALE_INSPECT_SNIPPET, parseAutoscaleFacts, planAutoscale } from "./autoscale";
import { autoscalePoolTokenFile } from "./autoscale-pool";
import { createdBootId } from "./created-boot";
import {
  CREATED_COPIES_SCRIPT,
  createdSlotsText,
  renderCreatedCopiesScript,
} from "./created-copies";
import { hostPlanHash } from "./hash";
import {
  POOL_CONTROLLER_PROGRAM,
  POOL_CONTROLLER_SCRIPT,
  POOL_SERVICE_TEXT,
  POOL_SERVICE_UNIT,
  POOL_TIMER_TEXT,
  POOL_TIMER_UNIT,
  poolControllerStep,
  poolControllerStepScripts,
  poolDropInPath,
  poolDropInText,
  poolRecipePath,
  poolRecipeText,
  renderPoolScript,
} from "./pool-controller";
import { type DesiredPool, DesiredPoolSchema } from "./types";

const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;

const POOL: DesiredPool = DesiredPoolSchema.parse({
  poolId: "0a1b2c3d4e5f",
  provider: "hetzner",
  location: "nbg1",
  startedHours: true,
  apiPrices: true,
  slots: ["web-2", "web-3"].map((name) => ({
    name,
    serverType: "cpx22",
    hourlyPrice: { amount: 0.0136, currency: "EUR" },
  })),
  created: {
    interface: "wg-opscrew4",
    firstBoot: "#cloud-config\nkey: @@OPSCREW_SLOT_KEY@@\n",
    servers: ["web-2", "web-3"].map((name, i) => ({
      name,
      address: `10.200.4.${i + 5}`,
      service: "app",
    })),
  },
});
/** The public keys `app` made, by server. */
const KEYS: Record<string, string> = {
  "web-2": `${"A".repeat(42)}E=`,
  "web-3": `${"B".repeat(42)}E=`,
};
const RECIPE = poolRecipeText("shop", "prod", POOL);

function posix(p: string): string {
  const flat = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(flat) ? `/${flat[0]?.toLowerCase()}${flat.slice(2)}` : flat;
}

const T0 = 1_760_000_000;
const NEW_POOL_SLOTS = newPoolSlots(BOOT);
const SLOT = (state: string) => `web-2 ${state} 101 new 1 2 - 0`;
/** `pool.slots` and `pool.wanted` with these lines. */
const slotsFile = (...lines: string[]) =>
  [`slots 1 ${lines.length} ${BOOT} ${T0}`, ...lines, "end", ""].join("\n");
const wantedFile = (...lines: string[]) => [`wanted 1 ${BOOT}`, ...lines, "end", ""].join("\n");

/** What the program says in one round: its record's lines, then the rest, and how it ends. */
function says(slots: string[] | undefined, lines: string[] = [], end = "result ok"): string {
  const file =
    slots === undefined
      ? []
      : slotsFile(...slots)
          .trimEnd()
          .split("\n");
  return `${[...file.map((line) => `file ${line}`), ...lines, end].join("\n")}\n`;
}
const TROUBLE = "trouble delete:web-2 refused-state The server of web-2 couldn't be deleted.";

class App {
  readonly token = fakeSecret("hcloud-token");
  recipeSha256 = sha256Hex(RECIPE);
  credentials = true;

  private constructor(readonly root: string) {}

  static async create(): Promise<App> {
    const app = new App(await tempDir("opscrew-pool-"));
    app.write("pool.sh", renderPoolScript());
    app.write("pool.mjs", "// the program\n");
    app.put("pool.json", RECIPE);
    app.put("pool.slots", NEW_POOL_SLOTS);
    app.put("pool.wanted", wantedFile("web-2 new"));
    app.write("boot_id", `${BOOT}\n`);
    app.write("credentials/controller-token", `{"TOKEN":"${app.token}"}\n`);
    app.write("credentials/first-boot-web-2", "#cloud-config\n# a private key\n");
    app.shim(
      "date",
      'case "$*" in *+*%s) echo "2026-10-12T10:00:00Z $(cat "$R/now")" ;; *) exec /usr/bin/date "$@" ;; esac',
    );
    app.shim("flock", '[ ! -f "$R/locked" ]');
    // Each \`docker run\` keeps what it got, and says the next of \`says-<n>\`.
    app.shim(
      "docker",
      `echo "$*" >> "$R/docker"
if [ "$1" = run ]; then
  n=$(($(cat "$R/rounds" 2>/dev/null || echo 0) + 1))
  echo "$n" > "$R/rounds"
  cat > "$R/in-$n"
  if [ -f "$R/says-$n" ]; then cat "$R/says-$n"; else exit 125; fi
fi`,
    );
    return app;
  }

  write(path: string, text: string): void {
    const file = join(this.root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
  read(path: string): string {
    const file = join(this.root, path);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  put(name: string, text: string): void {
    this.write(`apps/shop/.controllers/${name}`, text);
  }
  get(name: string): string {
    return this.read(`apps/shop/.controllers/${name}`);
  }
  shim(name: string, body: string): void {
    this.write(`bin/${name}`, `#!/bin/sh\nR='${posix(this.root)}'\n${body}\n`);
    chmodSync(join(this.root, "bin", name), 0o755);
  }
  get actions(): Record<string, unknown>[] {
    return this.get("actions.log")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  /** The action, and whether it is an alert, of each line of the log. */
  get said(): [unknown, boolean][] {
    return this.actions.map((a) => [a.action, a.alertOwner === true]);
  }
  /** The word in the run's mark. */
  get mark(): string | undefined {
    return this.get("pool.run").split(" ")[1];
  }

  /** One run, \`at\` seconds after the first, in which the program says \`rounds\`. */
  run(at: number, rounds: string[], expectStatus = 0): number {
    for (const name of readdirSync(this.root)) {
      if (/^(says|in)-\d+$|^rounds$/.test(name)) rmSync(join(this.root, name));
    }
    for (const [i, text] of rounds.entries()) this.write(`says-${i + 1}`, text);
    this.write("now", `${T0 + at}\n`);
    const program = this.read("pool.mjs");
    const res = spawnSync("sh", [posix(join(this.root, "pool.sh"))], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${posix(join(this.root, "bin"))}:${process.env.PATH ?? ""}`,
        INVOCATION_ID: `run-${at}`,
        OPSCREW_APP: "shop",
        OPSCREW_APPS_DIR: posix(join(this.root, "apps")),
        OPSCREW_POOL_PROGRAM: posix(join(this.root, "pool.mjs")),
        OPSCREW_RECIPE_SHA256: this.recipeSha256,
        OPSCREW_POOL_PROGRAM_SHA256: this.program ?? sha256Hex(program),
        OPSCREW_NODE_IMAGE: NODE_IMAGE,
        OPSCREW_BOOT_ID_FILE: posix(join(this.root, "boot_id")),
        ...(this.credentials
          ? { CREDENTIALS_DIRECTORY: posix(join(this.root, "credentials")) }
          : {}),
      },
    });
    expect({ status: res.status, stderr: res.stderr, stdout: res.stdout }).toEqual({
      status: expectStatus,
      stderr: "",
      stdout: "",
    });
    // Nothing half-written stays behind.
    const left = readdirSync(join(this.root, "apps/shop/.controllers"));
    expect(left.filter((name) => /^\.(slots|said|trouble|run|alerted)/.test(name))).toEqual([]);
    return Number(this.read("rounds") || "0");
  }
  /** The program's hash in root's drop-in, when it isn't the file's own. */
  program: string | undefined;

  /** A line of what the program got in a round, without its name; base64 is read back. */
  got(round: number, name: string): string | undefined {
    const line = this.read(`in-${round}`)
      .split("\n")
      .find((l) => l.startsWith(`${name} `));
    const value = line?.slice(name.length + 1);
    if (value === undefined || value === "-") return value;
    if (["run", "credential", "boot"].includes(name)) return value;
    return Buffer.from(value, "base64").toString("utf8");
  }
}

describe.runIf(SH_AVAILABLE)("the script of the program for servers on demand", () => {
  it("is plain sh", () => {
    expect(shSyntax(renderPoolScript())).toEqual({ ok: true, stderr: "" });
    expect(renderPoolScript().split("\n")[1]).toBe("# opscrew-pool version 1");
  });

  it("gives the program the files, the credential and the first-boot data on stdin only", async () => {
    const app = await App.create();
    expect(app.run(0, [says([SLOT("asked")])])).toBe(1);
    expect(app.got(1, "recipe")).toBe(RECIPE);
    expect(app.got(1, "boot")).toBe(BOOT);
    expect(app.got(1, "wanted")).toBe(wantedFile("web-2 new"));
    expect(app.got(1, "slots")).toBe(NEW_POOL_SLOTS);
    expect(app.got(1, "first-boot web-2")).toBe("#cloud-config\n# a private key\n");
    expect(app.got(1, "credential")).toBe(`{"TOKEN":"${app.token}"}`);
    expect(app.got(1, "run")).toMatch(/^run-0-\d+\.\d+$/);
    expect(app.read("in-1")).toMatch(/\nend\n$/);
    const docker = app.read("docker");
    expect(docker).toContain("--read-only --cap-drop ALL --security-opt no-new-privileges");
    expect(docker).not.toContain("--env");
    // Nowhere but in what the program got.
    for (const text of [
      docker,
      app.get("pool.slots"),
      app.get("actions.log"),
      app.get("pool.run"),
    ]) {
      expect(text).not.toContain(app.token);
      expect(text).not.toContain("private key");
    }
    expect(app.get("pool.slots")).toBe(slotsFile(SLOT("asked")));
    expect(app.mark).toBe("ok");
  });

  it("says that a file isn't there, which isn't an empty one", async () => {
    const app = await App.create();
    for (const name of ["pool.wanted", "pool.slots"]) {
      rmSync(join(app.root, "apps/shop/.controllers", name));
    }
    app.run(0, [says([])]);
    expect([app.got(1, "wanted"), app.got(1, "slots")]).toEqual(["-", "-"]);
  });

  it.each(["", "not one\n", "$(id)\n"])(
    "says that nothing names the server's start, instead of what it can't use: %j",
    async (text) => {
      const app = await App.create();
      app.write("boot_id", text);
      app.run(0, [says([])]);
      expect(app.got(1, "boot")).toBe("-");
      rmSync(join(app.root, "boot_id"));
      app.run(60, [says([])]);
      expect([app.got(1, "boot"), app.mark]).toEqual(["-", "ok"]);
    },
  );

  it.each([".stopped", ".maintenance", ".controllers/paused"])(
    "keeps no server for a first copy that can't start now: %s",
    async (marker) => {
      const app = await App.create();
      const wanted = wantedFile("web-2 new", "web-3 used", "w-2 new 12 1760000000 3", "w-3 gone");
      app.put("pool.wanted", wanted);
      app.write(`apps/shop/${marker}`, "{}");
      app.run(0, [says([])]);
      expect(app.got(1, "wanted")).toBe(wantedFile("web-3 used", "w-3 gone"));
      // It asks the controller for nothing: the file is as it was when the app goes on.
      expect(app.get("pool.wanted")).toBe(wanted);
      app.put("pool.wanted", wantedFile("web-2 new", "web-3 used").slice(0, -7));
      app.run(60, [says([])]);
      expect(app.got(1, "wanted")).not.toMatch(/end\n$/);
      rmSync(join(app.root, "apps/shop", marker));
      app.put("pool.wanted", wanted);
      app.run(120, [says([])]);
      expect(app.got(1, "wanted")).toBe(wanted);
    },
  );

  it("keeps the servers of a promotion, which marks the app as stopped while it runs", async () => {
    const app = await App.create();
    const wanted = wantedFile("web-2 new", "web-3 used");
    app.put("pool.wanted", wanted);
    app.write("apps/shop/.snapshots/.held", "promotion db:2026-12-24T05:00:00.000Z\n");
    app.write("apps/shop/.stopped", "{}");
    app.run(0, [says([])]);
    expect(app.got(1, "wanted")).toBe(wanted);
    // A closed app starts no copy, whoever else holds it.
    app.write("apps/shop/.maintenance", "{}");
    app.run(60, [says([])]);
    expect(app.got(1, "wanted")).toBe(wantedFile("web-3 used"));
  });

  it("writes what comes next before the round that does it, and reads the files again", async () => {
    const app = await App.create();
    expect(app.run(0, [says([SLOT("asked")], ["again"]), says([SLOT("making")])])).toBe(2);
    expect(app.got(1, "slots")).toBe(NEW_POOL_SLOTS);
    expect(app.got(2, "slots")).toBe(slotsFile(SLOT("asked")));
    expect(app.get("pool.slots")).toContain("making");
    expect(app.got(1, "run")).toBe(app.got(2, "run"));
  });

  it("stops after four rounds; the timer starts the next", async () => {
    const app = await App.create();
    const more = says([SLOT("asked")], ["again"]);
    expect(app.run(0, [more, more, more, more, more])).toBe(4);
    expect(app.mark).toBe("ok");
  });

  it("logs what was made and deleted", async () => {
    const app = await App.create();
    app.run(0, [says([SLOT("making")], ['note server-made Made a "cpx22" in nbg1 for web-2.'])]);
    expect(app.actions).toEqual([
      {
        time: "2026-10-12T10:00:00Z",
        controller: "pool",
        recipeHash: app.recipeSha256,
        action: "server-made",
        reason: 'Made a "cpx22" in nbg1 for web-2.',
        holder: "run-0",
      },
    ]);
  });

  it.each([
    ["nothing", undefined],
    ["no last line", `${says([SLOT("ready")]).replace("result ok\n", "")}`],
    ["a record without its end", says([SLOT("ready")]).replace("file end\n", "")],
  ])("keeps its record when the program says %s, and goes no further", async (_case, text) => {
    const app = await App.create();
    const rounds = text === undefined ? [] : [text.replace("result", "again\nresult"), text];
    expect(app.run(0, rounds)).toBe(1);
    expect(app.get("pool.slots")).toBe(NEW_POOL_SLOTS);
    expect(app.mark).toBe("refused");
    expect(app.said).toEqual([]);
    app.run(600, rounds);
    expect(app.said).toEqual([["refused-state", true]]);
  });

  it("does nothing while another run is at it", async () => {
    const app = await App.create();
    app.write("locked", "");
    expect(app.run(0, [says([])])).toBe(0);
    expect(app.read("docker")).toBe("");
    expect(app.mark).toBe("busy");
  });

  it("ends a program that a killed run left behind", async () => {
    const app = await App.create();
    app.run(0, [says([])]);
    expect(app.read("docker").split("\n")[0]).toBe("rm -f opscrew-pool-shop");
  });

  it("runs nothing with a recipe or a program that isn't the approved one", async () => {
    const app = await App.create();
    app.put("pool.json", RECIPE.replace("0.0136", "9"));
    expect(app.run(0, [says([])], 1)).toBe(0);
    expect(app.said).toEqual([["recipe-changed", true]]);
    expect(app.mark).toBe("refused");
    // Once when it starts, then once an hour.
    app.run(60, [says([])], 1);
    expect(app.said).toHaveLength(1);
    app.run(3700, [says([])], 1);
    expect(app.said).toHaveLength(2);
    app.put("pool.json", RECIPE);
    app.run(3760, [says([])]);
    expect(app.said.at(-1)).toEqual(["resumed", false]);
    app.program = "2".repeat(64);
    expect(app.run(3820, [says([])], 1)).toBe(0);
    expect(app.said.at(-1)).toEqual(["recipe-changed", true]);
  });

  it("says so when the credential isn't there", async () => {
    const app = await App.create();
    app.credentials = false;
    expect(app.run(0, [says([])])).toBe(0);
    app.run(601, [says([])]);
    expect(app.said).toEqual([["refused-state", true]]);
    expect(String(app.actions[0]?.reason)).toContain("rotate controller-token");
  });
});

describe.runIf(SH_AVAILABLE)("what stays wrong or unfinished", () => {
  it("alerts after ten minutes, then once an hour, and says when it is over", async () => {
    const app = await App.create();
    const bad = [says([SLOT("deleting")], [TROUBLE], "result refused")];
    app.run(0, bad);
    app.run(599, bad);
    expect(app.said).toEqual([]);
    expect(app.mark).toBe("refused");
    app.run(600, bad);
    app.run(660, bad);
    expect(app.said).toEqual([["refused-state", true]]);
    expect(app.actions[0]?.reason).toBe("The server of web-2 couldn't be deleted.");
    app.run(4260, bad);
    expect(app.said).toHaveLength(2);
    app.run(4320, [says([])]);
    expect(app.said).toEqual([
      ["refused-state", true],
      ["refused-state", true],
      ["resumed", false],
    ]);
    // A new one starts its own ten minutes.
    app.run(4380, bad);
    app.run(4920, bad);
    expect(app.said).toHaveLength(3);
  });

  it("counts from when it started, however its words change", async () => {
    const app = await App.create();
    app.run(0, [says([], ["trouble create:web-2 refused-state No stock."], "result refused")]);
    app.run(300, [says([], ["still create:web-2"])]);
    expect(app.get("pool.trouble")).toBe(`${T0} create:web-2 refused-state No stock.\n`);
    app.run(600, [says([], ["trouble create:web-2 refused-budget Dearer now."], "result refused")]);
    expect(app.actions.map((a) => [a.action, a.reason])).toEqual([
      ["refused-budget", "Dearer now."],
    ]);
  });

  it("isn't over because the provider can't be asked", async () => {
    const app = await App.create();
    app.run(0, [says([], [TROUBLE], "result refused")]);
    const outage = says(
      undefined,
      ["trouble list refused-state It can't be listed."],
      "result refused",
    );
    app.run(300, [outage]);
    app.run(600, [outage]);
    expect(app.actions.map((a) => a.reason)).toEqual(["The server of web-2 couldn't be deleted."]);
    expect(app.get("pool.slots")).toBe(slotsFile());
    app.run(900, [outage]);
    expect(app.actions).toHaveLength(2);
    // Neither is an alert closed by a run that saw nothing.
    app.run(960, []);
    expect(app.said.every(([, alert]) => alert)).toBe(true);
  });

  it("isn't over while anything else is wrong or unfinished, however new that is", async () => {
    const app = await App.create();
    const failed = [says([], ["trouble create:web-2 refused-state No."], "result refused")];
    app.run(0, failed);
    app.run(600, failed);
    expect(app.said).toEqual([["refused-state", true]]);
    // Its server is there after all, or the record was lost: the money is still being spent.
    app.run(660, [says([], ["trouble making:web-2 refused-state It isn't ready yet."])]);
    app.run(720, [says([], ["trouble record refused-state The record was lost."])]);
    expect(app.said).toEqual([["refused-state", true]]);
    app.run(780, [says([])]);
    expect(app.said.at(-1)).toEqual(["resumed", false]);
  });

  it("alerts again after another line, as the newest line says whether one is open", async () => {
    const app = await App.create();
    const bad = (note: string[] = []) => [says([], [...note, TROUBLE], "result refused")];
    app.run(0, bad());
    app.run(600, bad());
    app.run(660, bad(["note server-made Made one."]));
    expect(app.said).toEqual([
      ["refused-state", true],
      ["server-made", false],
      ["refused-state", true],
    ]);
  });

  it("isn't taken for old by a clock of app that goes back", async () => {
    const app = await App.create();
    const bad = [says([], [TROUBLE], "result refused")];
    app.run(3600, bad);
    app.run(0, bad);
    app.run(300, bad);
    expect(app.said).toEqual([]);
    app.run(600, bad);
    expect(app.said).toHaveLength(1);
  });
});

describe.runIf(SH_AVAILABLE)("the program itself, as the server runs it", () => {
  it("changes nothing and says why when the provider has an outage", async () => {
    const app = await App.create();
    app.write("pool.mjs", POOL_SCRIPT);
    app.write(
      "credentials/controller-token",
      `{"OPSCREW_CONTROLLER_HCLOUD_TOKEN":"${app.token}"}\n`,
    );
    app.write(
      "outage.mjs",
      `globalThis.setTimeout = (run) => { queueMicrotask(run); return { unref() {} }; };
globalThis.fetch = async (url) => { process.stderr.write(String(url)); return new Response("{}", { status: 503 }); };\n`,
    );
    const stub = pathToFileURL(join(app.root, "outage.mjs")).href;
    app.shim(
      "docker",
      `if [ "$1" = run ]; then exec '${posix(process.execPath)}' --import '${stub}' '${app.root.replaceAll("\\", "/")}/pool.mjs' 2> "$R/calls"; fi`,
    );
    app.run(0, []);
    expect(app.program ?? sha256Hex(app.read("pool.mjs"))).toBe(POOL_SHA256);
    expect(app.read("calls")).toContain("https://");
    expect(app.get("pool.slots")).toBe(NEW_POOL_SLOTS);
    expect(app.get("pool.trouble")).toMatch(
      /^\d+ list refused-state The pool's servers at Hetzner Cloud /,
    );
    expect(app.mark).toBe("refused");
  }, 60_000);
});

describe("the step that installs it", () => {
  const options = { app: "shop", environment: "prod", nodeImage: NODE_IMAGE, desired: POOL };
  const step = poolControllerStep(undefined, options);
  const dropIn = poolDropInText({
    app: "shop",
    recipeSha256: sha256Hex(RECIPE),
    programSha256: POOL_SHA256,
    nodeImage: NODE_IMAGE,
    servers: ["web-2", "web-3"],
  });
  const files: [string, string, string][] = [
    [POOL_CONTROLLER_SCRIPT, "755", renderPoolScript()],
    [POOL_CONTROLLER_PROGRAM, "644", POOL_SCRIPT],
    [POOL_SERVICE_UNIT, "644", POOL_SERVICE_TEXT],
    [POOL_TIMER_UNIT, "644", POOL_TIMER_TEXT],
    [poolDropInPath("shop"), "644", dropIn],
    [poolRecipePath("shop"), "644", RECIPE],
    [CREATED_COPIES_SCRIPT, "755", renderCreatedCopiesScript()],
    ["/etc/opscrew/controllers/shop/first-boot.template", "600", POOL.created.firstBoot],
  ];
  const table: [string, string, string] = [
    "/srv/apps/shop/.controllers/created.slots",
    "644",
    createdSlotsText(
      POOL.created.servers.map((server) => ({
        ...server,
        boot: createdBootId({
          templateSha256: sha256Hex(POOL.created.firstBoot),
          address: server.address,
          service: server.service,
          publicKey: KEYS[server.name] ?? "",
        }),
      })),
    ),
  ];
  const facts = (more = "pool-timer shop", keys = KEYS) =>
    parseAutoscaleFacts(
      [
        ...[...files, table].map(
          ([path, mode, text]) => `pool ${path} ${mode} root ${sha256Hex(text)}`,
        ),
        ...Object.entries(keys).map(([name, key]) => `pool-key shop ${name} ${key}`),
        more,
      ].join("\n"),
    );

  it("binds the bounds, the program and the image to the approved hash", () => {
    const plan = (desired: DesiredPool) => ({
      schemaVersion: 1 as const,
      purpose: "setup" as const,
      app: "shop",
      findings: [],
      steps: [poolControllerStep(undefined, { ...options, desired })],
    });
    const [first, ...rest] = POOL.slots;
    if (first === undefined) throw new Error("no slot");
    const dearer = { ...first, hourlyPrice: { ...first.hourlyPrice, amount: 0.0137 } };
    expect(hostPlanHash(plan(POOL))).not.toBe(
      hostPlanHash(plan({ ...POOL, slots: [dearer, ...rest] })),
    );
    expect(hostPlanHash(plan(POOL))).not.toBe(
      hostPlanHash(plan({ ...POOL, poolId: "ffffffffffff" })),
    );
    expect(step.params).toMatchObject({
      recipe: RECIPE,
      recipeSha256: sha256Hex(RECIPE),
      programSha256: POOL_SHA256,
      nodeImage: NODE_IMAGE,
    });
    expect(step.title).toContain("at most 2");
    expect(step.reason).toContain("0.0136 EUR an hour");
    expect(RECIPE).toContain('\n  "poolId": "0a1b2c3d4e5f",\n');
    expect(step.reason).toMatch(/own id is 0a1b2c3d4e5f: every server.*deletes nothing without it/);
  });

  it.runIf(SH_AVAILABLE)("never gives the pool on app another id", () => {
    const app = new OnDemandApp({ "web-9": "app" });
    onTestFinished(() => app.dispose());
    const before = app.file("pool.json");
    const other = { ...app.desired.pool, poolId: "ffffffffffff" };
    const result = app.run(poolControllerStep(undefined, { ...options, desired: other }));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      new RegExp(
        `has the id ${POOL_ID}, and this plan has ffffffffffff.*the program there stays as it is`,
      ),
    );
    expect(app.file("pool.json")).toBe(before);
  });

  it("is in place only when every file is the approved one and the timer runs", () => {
    expect(poolControllerStep(facts(), options).state).toBe("in-place");
    expect(poolControllerStep(facts(""), options).state).toBe("change");
    for (const [path] of [...files, table]) {
      const read = facts();
      const file = read.pool?.files[path];
      if (file === undefined) throw new Error(path);
      file.sha256 = "9".repeat(64);
      expect([path, poolControllerStep(read, options).state]).toEqual([path, "change"]);
    }
    const mine = facts();
    const file = mine.pool?.files[poolRecipePath("shop")];
    if (file !== undefined) file.owner = "deploy";
    expect(poolControllerStep(mine, options).state).toBe("change");
  });

  it("takes back a removal that began, when the pool is in the plan again", () => {
    const going = facts("pool-timer shop\npool-going shop");
    expect(poolControllerStep(going, options).state).toBe("change");
    expect(poolControllerStep(facts("pool-timer shop\npool-going blog"), options).state).toBe(
      "in-place",
    );
  });

  it("makes a key for each server on app, once, and new ones for those that are given up", () => {
    const { "web-3": _gone, ...one } = KEYS;
    expect(poolControllerStep(facts(undefined, one), options).state).toBe("change");
    const other = { ...KEYS, "web-3": `${"C".repeat(42)}E=` };
    expect(poolControllerStep(facts(undefined, other), options).state).toBe("change");
    const retired = (key: string) => ({
      ...options,
      desired: { ...POOL, created: { ...POOL.created, retiredKeys: [key] } },
    });
    const again = poolControllerStep(facts(), retired(KEYS["web-2"] ?? ""));
    expect([again.state, again.params.retiredKeys]).toEqual(["change", KEYS["web-2"]]);
    // It ran before: the keys that are given up are gone.
    expect(poolControllerStep(facts(), retired(`${"D".repeat(42)}E=`)).state).toBe("in-place");
    expect(facts().pool?.keys).toEqual({ shop: KEYS });
    // What the user approves names what the provider gets to see.
    expect(step.reason).toContain("Each gets a key of its own for the app's private network");
    expect(() =>
      poolControllerStep(undefined, {
        ...options,
        desired: { ...POOL, created: { ...POOL.created, servers: POOL.created.servers.slice(1) } },
      }),
    ).toThrow(/aren't the same ones/);
  });

  it("gives the credential to the service through systemd only", () => {
    expect(dropIn).toContain(`LoadCredential=controller-token:${autoscalePoolTokenFile("shop")}\n`);
    // A first-boot file has its server's key, so the deploy user can't read it either.
    expect(dropIn).toContain(
      "LoadCredential=first-boot-web-2:/etc/opscrew/controllers/shop/first-boot-web-2\n",
    );
    expect(POOL_SERVICE_TEXT).toContain("User=deploy\n");
    expect(POOL_SERVICE_TEXT).toContain(`ExecStart=${POOL_CONTROLLER_SCRIPT}\n`);
    expect(POOL_TIMER_TEXT).toContain("OnUnitActiveSec=60s\n");
  });

  it("has scripts that are plain sh, and refuses a step it didn't make", () => {
    const { check, apply, verify, payload } = poolControllerStepScripts(step);
    if (SH_AVAILABLE) {
      for (const script of [check, apply, verify, AUTOSCALE_INSPECT_SNIPPET]) {
        expect(shSyntax(script)).toEqual({ ok: true, stderr: "" });
      }
    }
    const sent = (payload ?? "").split("\n").slice(0, -1);
    expect(sent.map((line) => Buffer.from(line, "base64").toString("utf8"))).toEqual(
      files.map(([, , text]) => text),
    );
    for (const params of [
      { ...step.params, recipe: RECIPE.replace("0.0136", "1") },
      { ...step.params, recipe: RECIPE.replace('"shop"', '"blog"') },
      { ...step.params, programSha256: "9".repeat(64) },
      { ...step.params, scriptSha256: "9".repeat(64) },
      { ...step.params, nodeImage: "node:24" },
      { ...step.params, copiesSha256: "9".repeat(64) },
      { ...step.params, firstBoot: `${POOL.created.firstBoot}#` },
      { ...step.params, servers: "[]" },
      {
        ...step.params,
        servers: String(step.params.servers).replace('"web-2"', '"web-2; reboot"'),
      },
      { ...step.params, retiredKeys: "$(reboot)" },
      { ...step.params, more: "x" },
    ]) {
      expect(() => poolControllerStepScripts({ ...step, params })).toThrow();
    }
  });

  it("only lets a pool that never was start with every slot free", () => {
    const { apply } = poolControllerStepScripts(step);
    expect(apply).toMatch(/if \[ -e "\$DROPIN_FILE" \]; then first=no; fi/);
    expect(apply).toMatch(/if \[ "\$first" = yes \] && \[ ! -e "\$SLOTS_FILE" \]; then/);
    // It is from this start of the server, as the program will write it.
    expect(apply).toContain("OPSCREW_BOOT_ID_FILE:-/proc/sys/kernel/random/boot_id");
    expect(apply).toContain(
      `printf '${newPoolSlots("%s").replaceAll("\n", "\\n")}' "$BOOT" > "$tmp"`,
    );
    // The program's lock is held from before the first file until systemd knows the new units.
    const at = (text: string) => apply.indexOf(text);
    expect(at("flock -w 240 8")).toBeGreaterThan(0);
    expect(at("flock -w 240 8")).toBeLessThan(at('mv -f "$tmp" "$path"'));
    expect(at("systemctl daemon-reload")).toBeLessThan(at("exec 8<&-"));
    // systemd refuses a unit whose credentials aren't there.
    expect(at("(umask 077 && make_slots)")).toBeGreaterThan(at('mv -f "$tmp" "$path"'));
    expect(at("(umask 077 && make_slots)")).toBeLessThan(at("systemctl daemon-reload"));
  });

  it("isn't in the plan of a controller whose servers stay", () => {
    const { steps } = planAutoscale({
      app: "shop",
      desired: {
        environment: "prod",
        server: "app",
        billing: "kept",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        cooldownSeconds: 300,
        triggers: [
          { metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25, sustainedSeconds: 0 },
        ],
        monthlyBudgetCap: { amount: 50, currency: "EUR" },
        allowScaleInRemoval: true,
        pricing: {
          billing: "kept",
          monthlyTotal: 20,
          currency: "EUR",
          asOf: "2026-10-12",
          provider: "hetzner",
          serverType: "cx22",
        },
        copies: [{ name: "web-2", address: "10.99.0.12", sshPort: 22 }],
        drainSeconds: 0,
        healthCheckPath: "/",
        healthCheckIntervalSeconds: 5,
        copyKeySha256: "e".repeat(64),
        timerIntervalSec: 60,
        nodeImage: NODE_IMAGE,
      },
    });
    expect(steps.map((item) => item.id)).toEqual(["autoscale"]);
  });
});
