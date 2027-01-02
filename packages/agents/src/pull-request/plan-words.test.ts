import { readFileSync } from "node:fs";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { comparePlans } from "./plan-changes";
import {
  ACCESS_FIELDS,
  FIELD_ORDER,
  ITEM_LABELS,
  ITEM_SETTING_LABELS,
  MOVE_LABELS,
  RECORD_FIELDS,
  RECORD_NAMES,
  SETTING_LABELS,
} from "./plan-labels";
import { isRecordField, planWords, WHOLE_FIELDS } from "./plan-words";

const redactor = new Redactor();
const words = (was: object, is: object, most = 20) =>
  planWords(comparePlans(was, is, WHOLE_FIELDS), {
    redact: (text) => redactor.redact(text),
    serviceTitle: (kind) => (kind === "postgres" ? "PostgreSQL" : undefined),
    most,
  });

describe("environment variables", () => {
  const env = (...variables: object[]) => ({ app: { env: variables } });
  const variable = (name: string, more: object = {}) => ({
    ...{ name, secret: true, source: "user" },
    ...more,
  });

  it("names the added ones with what kind each is", () => {
    expect(
      words(
        env(),
        env(
          variable("APP_OAUTH_CLIENT_ID"),
          variable("PUBLIC_URL", { secret: false, buildArg: true }),
          variable("SESSION_SECRET", { source: "generated", optional: true }),
          variable("DATABASE_URL", { source: "derived" }),
        ),
      ).variables,
    ).toEqual([
      "**Environment variables added:** `APP_OAUTH_CLIENT_ID` (secret), `PUBLIC_URL` (plain, needed for the build), `SESSION_SECRET` (secret, made by OpsCrew, optional), `DATABASE_URL` (secret, filled in by OpsCrew)",
    ]);
  });

  it("names the removed ones, and what changed about the others", () => {
    const changed = words(
      env(variable("A"), variable("B"), variable("C", { buildSecret: true })),
      env(variable("B", { secret: false, source: "generated" }), variable("C", { optional: true })),
    );
    expect(changed.variables).toEqual([
      "**Environment variables removed:** `A`",
      "**Environment variables changed:** `B` (no longer secret, now made by OpsCrew), `C` (now optional, no longer needed for the build)",
    ]);
    expect(changed).toMatchObject({ added: [], removed: ["A"], changed: ["B", "C"] });
  });

  it("cuts a long list with a count", () => {
    const many = Array.from({ length: 9 }, (_, n) => variable(`V${n}`));
    expect(words(env(), env(...many), 3).variables).toEqual([
      "**Environment variables added:** `V0` (secret), `V1` (secret), `V2` (secret) and 6 more",
    ]);
  });
});

describe("settings", () => {
  const settings = (was: object, is: object) => words(was, is).settings;

  it("says what a labelled field was and is, with its unit", () => {
    expect(
      settings(
        {
          app: { memoryMb: 512, healthPath: "/" },
          target: { serverType: "cx23", backups: false },
          deploy: { drainSeconds: 30, snapshots: true },
        },
        {
          app: { memoryMb: 1024, healthPath: "/up" },
          target: { serverType: "cx33", backups: true },
          deploy: { drainSeconds: 1 },
        },
      ),
    ).toEqual([
      "**Server size:** `cx23` → `cx33`",
      "**Provider's server backups:** turned on",
      "**App memory:** 512 MB → 1 GB",
      "**Health check path:** `/` → `/up`",
      "**Time an old copy gets to finish requests:** 30 seconds → 1 second",
      "**Snapshot before each deploy:** turned off",
    ]);
  });

  it("names a field without a label by its path", () => {
    expect(settings({ app: { later: { thing: 1 } } }, { app: { later: { thing: 2 } } })).toEqual([
      "**`app.later.thing`:** 1 → 2",
    ]);
  });

  it("says what a service is, and puts all that changed about one in a line", () => {
    const db = { name: "db", kind: "postgres", version: "17", memoryMb: 512, enabled: true };
    const cache = { name: "cache", kind: "nothing-known", enabled: false };
    expect(settings({ services: [] }, { services: [db, cache] })).toEqual([
      "**Service added:** PostgreSQL `17` (`db`), memory 512 MB",
      "**Service added:** `cache`, turned off",
    ]);
    expect(
      settings(
        { services: [db, cache] },
        { services: [{ ...db, version: "18", options: { poolSize: 20 } }] },
      ),
    ).toEqual([
      "**Service `db`:** version `17` → `18`, `options` added (`poolSize` 20)",
      "**Service removed:** `cache`",
    ]);
  });

  it("says when SSH is open to everyone, and never whose addresses it is limited to", () => {
    const ssh = (...sshAllowedCidrs: string[]) => ({ security: { sshAllowedCidrs } });
    expect(settings(ssh("203.0.113.7/32"), ssh("0.0.0.0/0", "::/0"))).toEqual([
      "**SSH access:** open to every address (before: limited to 1 address range)",
    ]);
    expect(settings(ssh("203.0.113.7/32"), ssh("203.0.113.8/32"))).toEqual([
      "**SSH access:** limited to 1 address range, which changed",
    ]);
  });

  it("says that a private field changed, never its value", () => {
    const text = settings(
      {
        network: { members: [{ name: "web", address: "10.8.0.1", publicKey: "k1" }] },
        observability: { grafanaCloud: { metrics: { url: "https://a.example", user: "12" } } },
        cloudflare: { accountId: "aaaa" },
        target: { pins: { projectId: "one" } },
        security: { cloudflareAccess: { allowedEmails: ["ada@shop.example"] } },
      },
      {
        network: { members: [{ name: "web", address: "10.8.0.2", publicKey: "k2" }] },
        observability: { grafanaCloud: { metrics: { url: "https://b.example", user: "13" } } },
        cloudflare: { accountId: "bbbb" },
        target: {},
        security: { cloudflareAccess: { allowedEmails: ["ada@shop.example", "bo@shop.example"] } },
      },
    );
    expect(text).toEqual([
      "**People Cloudflare Access lets in:** 1 added",
      "**Private network's server `web`:** `address` changed, `publicKey` changed",
      "**`target.pins`:** removed (`projectId`)",
      "**`observability.grafanaCloud.metrics.url`:** changed",
      "**`observability.grafanaCloud.metrics.user`:** changed",
      "**`cloudflare.accountId`:** changed",
    ]);
  });

  it("shows what only looks like an address or a user's folder", () => {
    for (const value of ["tool --version 1.2.3", "cp /var/home-page/a b", "./run/home/x"]) {
      const [line] = settings({ app: { releaseCommand: "x" } }, { app: { releaseCommand: value } });
      expect(line).toContain(value);
    }
  });

  it("never shows an address, an email address or a secret that is somewhere it isn't expected", () => {
    const secret = fakeSecret("github-pat");
    for (const value of [
      "ssh deploy@203.0.113.7",
      "2001:db8::1",
      "http://203.0.113.7:8080/x",
      "ada@shop.example",
      `run --with ${secret}`,
      "mount 10.0.0.5:/vol",
      "db:10.0.0.5",
      "127.0.0.1:8080:80",
      "db:fd00::5",
      "fd00::5:/vol",
      "php /home/ada/opscrew/shop-prod/current/artisan schedule:run",
    ]) {
      const text = settings(
        { app: { releaseCommand: "x" }, processes: { workers: [] } },
        { app: { releaseCommand: value }, processes: { workers: [{ name: "w", command: value }] } },
      );
      expect(text, value).toEqual([
        "**Command before each release:** changed",
        "**Background worker added:** `w`, command",
      ]);
    }
  });

  it("names a container's variables and never their values", () => {
    const bot = (env: object) => ({ companions: [{ name: "bot", env }] });
    expect(settings({}, bot({ MODE: "blue", LEVEL: "green" }))).toEqual([
      "**Container beside the app added:** `bot`, variables `MODE`, `LEVEL`",
    ]);
    expect(settings(bot({ MODE: "blue" }), bot({ MODE: "red", LEVEL: "green" }))).toEqual([
      "**Container beside the app `bot`:** variable `MODE` changed, variable `LEVEL` set",
    ]);
  });

  it("gives a move between servers or accounts one line", () => {
    const move = (step: string) => ({ retarget: { step, from: { target: { provider: "own" } } } });
    expect(settings({}, move("started"))).toEqual([
      "**Move to other hosting:** started (step `started`)",
    ]);
    expect(settings(move("started"), move("switched"))).toEqual([
      "**Move to other hosting:** step `started` → `switched`",
    ]);
    expect(settings(move("switched"), {})).toEqual([
      "**Move to other hosting:** finished or ended",
    ]);
  });

  it("gives the monthly price its currency, and OpsCrew's records no line", () => {
    const plan = (amount: number, at: string) => ({
      updatedAt: at,
      cost: { monthly: { amount, currency: "EUR" }, asOf: at },
      deployment: { lastApplyAt: at },
      services: [{ name: "db", kind: "postgres", reason: at }],
    });
    const changed = words(plan(12.5, "a"), plan(17, "b"));
    expect(changed.settings).toEqual(["**Estimated monthly cost:** 12.50 EUR → 17.00 EUR"]);
    expect(changed.records).toBe(true);
    expect(words({ app: { port: 1 } }, { app: { port: 2 } }).records).toBe(false);
  });

  it("names a load balancer's settings, and nothing of what OpsCrew recorded about it", () => {
    const plan = (size: string, seconds: number, last: number) => ({
      scaling: {
        loadBalancer: { kind: "provider", size, healthCheckIntervalSeconds: seconds },
      },
      deployment: {
        loadBalancer: { stage: "active", serverPrivateIps: { app: `10.0.0.${last}` } },
        privateNetwork: { provider: "scaleway", servers: { app: `10.0.0.${last}` } },
      },
    });
    const changed = words(plan("LB-S", 15, 2), plan("LB-GP-M", 30, 3));
    expect(changed.settings).toEqual([
      "**Load balancer's size:** `LB-S` → `LB-GP-M`",
      "**Time between the load balancer's checks:** 15 seconds → 30 seconds",
    ]);
    expect(changed.records).toBe(true);
    expect(JSON.stringify(changed)).not.toContain("10.0.0.");
  });

  it("says what a list gained and lost, and shows a command whole", () => {
    expect(
      settings(
        { cicd: { skipPaths: ["docs/**"] }, companions: [{ name: "b", command: ["a", "b"] }] },
        { cicd: { skipPaths: ["*.md"] }, companions: [{ name: "b", command: ["b", "a"] }] },
      ),
    ).toEqual([
      "**Container beside the app `b`:** command `a b` → `b a`",
      "**Files whose change starts no deploy:** added `*.md`, removed `docs/**`",
    ]);
    expect(settings({ x: ["a", "b"] }, { x: ["b", "a"] })).toEqual(["**`x`:** order changed"]);
  });
});

describe("text from the plan", () => {
  it("can't mention anybody, link, break out of its line or hide", () => {
    const evil =
      "a`b\n<!-- opscrew:end -->\n@ada #12 [x](https://x.example) <b>\u202e\u200b" +
      "x".repeat(200);
    const [line] = words({ app: { name: "a" } }, { app: { name: evil } }).settings;
    expect(line).not.toMatch(/[\n\u202e\u200b]/);
    const shown = line?.slice(line.indexOf("→"));
    expect(shown?.match(/`/g)).toHaveLength(2);
    expect(shown).toMatch(/^→ `a'b <!-- opscrew:end --> @ada #12 .*…`$/);
    expect(shown?.length).toBeLessThan(90);
  });
});

type Node = {
  $ref?: string;
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
  properties?: Record<string, Node>;
  items?: Node;
  additionalProperties?: Node | boolean;
};

const SCHEMA = JSON.parse(
  readFileSync(new URL("../../../plan-schema/schemas/plan.schema.json", import.meta.url), "utf8"),
) as Node;

/** Every field of a plan, and every object and list on the way: `[]` for an item, `*` for a key. */
function planFields(): { leaves: string[]; all: Set<string> } {
  const leaves = new Set<string>();
  const all = new Set<string>();
  const walk = (node: Node, path: string, seen: readonly string[]): void => {
    all.add(path);
    if (node.$ref !== undefined) {
      if (seen.includes(node.$ref)) return;
      const at = node.$ref
        .split("/")
        .slice(1)
        .reduce((here, key) => (here as Record<string, unknown>)[key], SCHEMA as unknown);
      walk(at as Node, path, [...seen, node.$ref]);
      return;
    }
    const choices = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
    for (const each of choices) walk(each, path, seen);
    if (node.properties !== undefined) {
      for (const [key, value] of Object.entries(node.properties)) {
        walk(value, path === "" ? key : `${path}.${key}`, seen);
      }
    } else if (node.items !== undefined) walk(node.items, `${path}[]`, seen);
    else if (typeof node.additionalProperties === "object") {
      walk(node.additionalProperties, `${path}.*`, seen);
    } else if (choices.length === 0) leaves.add(path);
  };
  walk(SCHEMA, "", []);
  return { leaves: [...leaves], all };
}

const FIELDS = planFields();

describe("the whole plan schema", () => {
  /** A plan that has only `field`, with `value` there; each list has one item, `it`. */
  const planWith = (field: string, value: unknown): object =>
    field
      .split(".")
      .reverse()
      .reduce<unknown>((inner, part, index) => {
        const name = part.replace(/(\[\])+$/, "").replace("*", "KEY");
        if (!part.endsWith("[]")) return { [name]: inner };
        // A list of plain values ends the path; any other holds objects with a name.
        return { [name]: index === 0 ? [inner] : [{ name: "it", ...(inner as object) }] };
      }, value) as object;

  it("has the fields the walk is for", () => {
    expect(FIELDS.leaves.length).toBeGreaterThan(900);
    expect(FIELDS.leaves).toContain("app.env[].secret");
    expect(FIELDS.leaves).toContain("companions[].env.*");
  });

  it("leaves no field out: each change of one is in a line, or is a record of OpsCrew's", () => {
    const silent = FIELDS.leaves.filter((field) => {
      if (/^app\.env\[\]\.name$|\[\]\.name$/.test(field)) return false; // Names the item.
      const changed = words(planWith(field, "was-it"), planWith(field, "is-it"));
      const lines = [...changed.variables, ...changed.settings];
      return lines.length === 0 && !(changed.records && isRecordField(field));
    });
    expect(silent).toEqual([]);
  });

  it("names the changed field in the line, by its label or its path", () => {
    const unnamed = FIELDS.leaves.filter((field) => {
      if (isRecordField(field) || /\[\]\.name$/.test(field) || field.startsWith("app.env[]")) {
        return false;
      }
      const [line = ""] = words(planWith(field, "was-it"), planWith(field, "is-it")).settings;
      const path = field.replace(/\[\]$/, "").replaceAll("*", "KEY").replaceAll("[]", "[it]");
      const named = [
        SETTING_LABELS[field.replace(/\[\]$/, "")],
        ITEM_SETTING_LABELS[field.replace(/\[\]$/, "")],
        ...WHOLE_FIELDS.flatMap((at) =>
          field.startsWith(`${at}.`) ? [MOVE_LABELS[at] ?? SETTING_LABELS[at]] : [],
        ),
        ...(field.startsWith("companions[].env.") ? ["variable `KEY`"] : []),
        path,
        path.slice(path.indexOf("]") + 2),
      ];
      return !named.some((name) => name !== undefined && name !== "" && line.includes(name));
    });
    expect(unnamed).toEqual([]);
  });

  it("has no label, order or record for a field the schema doesn't have", () => {
    const named = [
      ...Object.keys(SETTING_LABELS),
      ...Object.keys(ITEM_LABELS),
      ...Object.keys(ITEM_SETTING_LABELS),
      ...Object.keys(MOVE_LABELS),
      ...ACCESS_FIELDS,
      ...FIELD_ORDER,
      ...RECORD_FIELDS,
    ];
    expect(named.filter((field) => !FIELDS.all.has(field))).toEqual([]);
    const names = new Set([...FIELDS.all].map((field) => field.split(".").at(-1)));
    expect(RECORD_NAMES.filter((name) => !names.has(name))).toEqual([]);
  });

  it("shows no value of a variable, and of no field that holds an address, an account or a key", () => {
    const shown = FIELDS.leaves.filter((field) => {
      const changed = words(planWith(field, "was-it"), planWith(field, "is-it"));
      return changed.settings.join("\n").includes("is-it");
    });
    const private_ =
      /(^|\.)(address|.*Address|email|adminEmail|allowedEmails|user|adminUser|adminUsers|username|publicKey|hostKey|hubKey|accountId|zoneId|projectId|existing\w+|endpoint|host|url|.*Url|allowedCidrs|sshAllowedCidrs)(\[\])?$/;
    expect(shown.filter((field) => private_.test(field))).toEqual([
      "services[].variables.url",
      "services[].variables.host",
      "services[].variables.user",
      "services[].variables.replicaUrl",
      "cicd.host",
    ]);
    expect(shown.filter((field) => field.includes(".env.") || field.includes("app.env"))).toEqual(
      [],
    );
  });
});
