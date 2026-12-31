import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { POSTGRES_SESSION } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { parseAst } from "vitest/node";

/**
 * Every command in the sources of all packages that runs a PostgreSQL client. Each is put together
 * the way the code does it (its template, its array, the constants and the file's own functions in
 * them), and what comes out is judged alone: on an app's database as the image's superuser it starts
 * with `POSTGRES_SESSION`, directly or through `SESSION_OPTIONS`. A command with conditions in it is
 * judged once for each side: every one with its first, then with its second, and so on through nested
 * ones, a condition with fewer keeping its last. Whatever isn't understood counts as a
 * session without it, so a new form fails here until it is fixed or listed with its reason.
 */
const PACKAGES = fileURLToPath(new URL("../../../", import.meta.url));

/** Folders without code that ships, or with a copy of code that does. */
const SKIPPED = new Set(["node_modules", "dist", "test", "testing", "generated", "__fixtures__"]);

/** Files whose sessions are none of an app's superuser's, each with its reason. */
const FILES: Readonly<Record<string, string>> = {
  "iac-templates/src/data-task/common.ts": "reads the clients' messages, and starts none",
  "iac-templates/src/hosting/agent/script.ts":
    "a hosting account's database, with the account's own login",
  "agents/src/hosting/provision-report.ts": "names the clients a hosting account needs",
};

/** Why a load as the superuser needs none in an app without separate logins. */
const ONE_LOGIN =
  "the app's one login is the superuser, the database is made from template0, and a device's login can create nothing in the app's database once its grant has run, unless the user gave it that by hand (docs/guide/database-access.md)";

/** Commands without the settings: a part of each one's text in a file, and why it needs none. */
const COMMANDS: readonly (readonly [file: string, part: string, why: string])[] = [
  [
    "agents/src/benchmark/services.ts",
    "pgbench ",
    "a container made for the measurement, with no app's data in it",
  ],
  [
    "agents/src/vpn/grants.ts",
    'psql "',
    "shown to the user, for a device's own login on its own computer",
  ],
  [
    "agents/src/vpn/login-file.ts",
    'psql -w -d "postgresql://',
    "shown to the user, for a device's own login on its own computer",
  ],
  [
    "agents/src/move/window.ts",
    "pg_restore -U app -d app --no-owner",
    "the plan's text of the move's restore, in the next line",
  ],
  ["agents/src/retarget/server-ops.ts", "pg_restore -U app -d app --no-owner", ONE_LOGIN],
  ["agents/src/retarget/sides/postgres.ts", "pg_restore -h", ONE_LOGIN],
  [
    "iac-templates/src/workflow/snapshots.ts",
    "pg_restore -h <host> -U app -d app --no-owner",
    ONE_LOGIN,
  ],
  [
    "iac-templates/src/workflow/snapshots.ts",
    "psql -X -q -At -h <host> -U app -d app -c",
    "a drill's copy of an app with the one login, thrown away and without a network: its load ran everything in the dump as the superuser already",
  ],
  [
    "iac-templates/src/swarm/snapshots.ts",
    "createuser -h 127.0.0.1",
    "the drill's own throwaway database, in a container without a way out, which keeps nothing",
  ],
  [
    "iac-templates/src/swarm/snapshots.ts",
    "createdb -h 127.0.0.1",
    "the drill's own throwaway database, in a container without a way out, which keeps nothing",
  ],
  [
    "iac-templates/src/swarm/snapshots.ts",
    "pg_restore -h 127.0.0.1 -U app -d app --no-owner",
    "the drill's own throwaway database, in a container without a way out, which keeps nothing",
  ],
  [
    "iac-templates/src/runbook/shared.ts",
    'psql -U "$POSTGRES_USER" "$POSTGRES_DB"',
    "a command for the user's own hands, shown only while the app has the one login",
  ],
];

const CLIENT =
  /(?<![\w$.-])(?:psql|pg_restore|pg_dump|pg_dumpall|pg_basebackup|vacuumdb|reindexdb|clusterdb|createdb|dropdb|createuser|dropuser|pgbench)(?![\w-])/g;
/** What follows a client's name in a sentence. */
const SENTENCE =
  /^(?:`|\)|\.|,| \(exit| \(copies| \(mode| 15 or| and| or| did not| failed| in a| in its| from| into| stopped| to \/?| with | -Fc into)/;
/** What ends one command and starts another. */
const BETWEEN = /\n|;|&&|\|\||\||\$\(|(?<!\$)\{ /g;
const FIXED = /PGOPTIONS=["']?<POSTGRES_SESSION>|<SESSION_OPTIONS>|<EC2_DB_SESSION>/;
const EXPORTED = /export PGOPTIONS=["']?<POSTGRES_SESSION>/;
/** The logins of an app's database that aren't the superuser, and Gitea's own. */
const LOGIN =
  /-U (?:<POSTGRES_OWNER>|<POSTGRES_RUNTIME>|<login>|opscrew_content_reader|gitea)(?!\w)/;
/**
 * The maintenance database. On PostgreSQL 14 any login may create there, but what runs there without the
 * settings makes or drops a database, or compares two texts: neither uses another login's names.
 */
const MAINTENANCE = /(?:-d|--dbname) postgres\b/;

interface Node {
  readonly type: string;
  readonly [key: string]: unknown;
}
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";
const children = (node: Node): Node[] =>
  Object.values(node).flatMap((value) => (Array.isArray(value) ? value : [value]).filter(isNode));
/** Marks a client's name written in the expression itself, not in a constant it names. */
const HERE = "\u0001";
/** The nodes that build a text or an argument list out of others. */
const BUILDS = new Set([
  "Literal",
  "TemplateLiteral",
  "ArrayExpression",
  "BinaryExpression",
  "ConditionalExpression",
  "CallExpression",
  "MemberExpression",
  "SpreadElement",
  "LogicalExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
]);

/** The commands of `source` that need the fixed settings and lack them. */
function open(source: string, parsed = true): string[] {
  if (!parsed) return judged(source.replace(CLIENT, `${HERE}$&`));
  const program = parseAst(source, { lang: "ts" }) as unknown as Node;
  const named = new Map<string, Node[]>();
  const name = (id: unknown, value: unknown) => {
    if (!isNode(id) || id.type !== "Identifier" || !isNode(value)) return;
    named.set(id.name as string, [...(named.get(id.name as string) ?? []), value]);
  };
  const collect = (node: Node): void => {
    if (node.type === "VariableDeclarator") name(node.id, node.init);
    if (node.type === "FunctionDeclaration") name(node.id, node);
    children(node).forEach(collect);
  };
  collect(program);

  /** Which side of every condition {@link text} takes, and the most sides one had. */
  let side = 0;
  let most = 1;
  /** The sides of a condition, those of the conditions in it for them. */
  const sides = (node: Node): Node[] =>
    node.type === "ConditionalExpression"
      ? [node.consequent, node.alternate].flatMap((one) => sides(one as Node))
      : [node];
  /** What `node` builds, with the names it can't look up in angle brackets. */
  const text = (node: unknown, here: boolean, seen: readonly string[] = []): string => {
    if (!isNode(node)) return "";
    const part = (value: unknown) => text(value, here, seen);
    const list = (values: unknown, between: string) =>
      (values as unknown[]).map(part).join(between);
    const literal = (value: string) => (here ? value.replace(CLIENT, `${HERE}$&`) : value);
    switch (node.type) {
      case "Literal":
        return typeof node.value === "string" ? literal(node.value) : "";
      case "TemplateLiteral": {
        const quasis = node.quasis as { value: { cooked: string | null; raw: string } }[];
        const values = node.expressions as Node[];
        // The names are marked in the whole, so a value beside a client's name is no part of it.
        return quasis
          .map(
            (q, i) =>
              literal(q.value.cooked ?? q.value.raw) + (i < values.length ? part(values[i]) : ""),
          )
          .join("");
      }
      case "ArrayExpression":
        return list(node.elements, " ");
      case "SpreadElement":
        return part(node.argument);
      case "BinaryExpression":
        return part(node.left) + part(node.right);
      case "LogicalExpression":
        return `${part(node.left)} ${part(node.right)}`;
      case "ConditionalExpression": {
        const all = sides(node);
        most = Math.max(most, all.length);
        return part(all[side] ?? all.at(-1));
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
        return part(node.expression);
      case "ObjectExpression":
        return (node.properties as Node[]).map((p) => part(p.value)).join("\n");
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration":
        return isNode(node.body) && node.body.type !== "BlockStatement"
          ? part(node.body)
          : returns(node.body as Node)
              .map(part)
              .join("\n");
      case "MemberExpression":
        return part(node.object);
      case "Identifier": {
        const id = node.name as string;
        const values = seen.includes(id) ? undefined : named.get(id);
        return values === undefined
          ? `<${id}>`
          : values.map((value) => text(value, false, [...seen, id])).join(" ");
      }
      case "CallExpression": {
        const { callee, arguments: given } = node as unknown as { callee: Node; arguments: Node[] };
        const method = callee.type === "MemberExpression" ? (callee.property as Node).name : "";
        if (method === "join") {
          const [between] = given;
          const array = callee.object as Node;
          const by = between?.type === "Literal" ? String(between.value) : ",";
          return array.type === "ArrayExpression" ? list(array.elements, by) : part(array);
        }
        const called = part(callee);
        return `${/^<\w+>$/.test(called) ? "" : `${called} `}${list(given, " ")}`;
      }
      default:
        return "";
    }
  };
  const returns = (node: Node): Node[] =>
    node.type === "ReturnStatement" && isNode(node.argument)
      ? [node.argument]
      : /Function/.test(node.type)
        ? []
        : children(node).flatMap(returns);

  const found: string[] = [];
  /** Judges each whole expression that builds something, and what it builds inside another one. */
  const visit = (node: Node, inside: boolean): void => {
    const builds = BUILDS.has(node.type);
    if (builds && !inside) {
      const lacking = new Set<string>();
      most = 1;
      for (side = 0; side < most; side++) {
        for (const command of judged(text(node, true))) lacking.add(command);
      }
      found.push(...lacking);
    }
    // A function given to a call builds texts of its own.
    for (const child of children(node)) visit(child, builds && BUILDS.has(child.type));
  };
  visit(program, false);
  return found;
}

/** The marked commands in `built` that need the settings and lack them. */
function judged(built: string): string[] {
  // The scheduled check has the settings written out (a test below compares them).
  const whole = built.replaceAll(POSTGRES_SESSION, "<POSTGRES_SESSION>");
  const marks = [...whole.matchAll(new RegExp(`${HERE}(\\S+)`, "g"))].map((m) => m.index);
  return marks.flatMap((at) => {
    const plain = (part: string) => part.replaceAll(HERE, "");
    const before = whole.slice(0, at);
    const start = Math.max(0, ...[...before.matchAll(BETWEEN)].map((m) => m.index + m[0].length));
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const command = plain(whole.slice(at)).split("\n")[0] ?? "";
    const [client = ""] = command.match(/^\w+/) ?? [];
    const rest = command.slice(client.length);
    // What this command names, not one after it on the same line.
    const [own = ""] = rest.split(BETWEEN);
    if (/^\s*#/.test(line) || SENTENCE.test(rest)) return [];
    // These two read with a search path of their own, and write nothing into the database.
    if (client === "pg_dump" || client === "pg_basebackup") return [];
    // Without a database it only reads the file.
    if (client === "pg_restore" && !/ (?:-d|--dbname)\b/.test(own)) return [];
    if (LOGIN.test(own) || MAINTENANCE.test(own)) return [];
    if (FIXED.test(whole.slice(start, at)) || EXPORTED.test(before)) return [];
    return [command.trim()];
  });
}

function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : sources(path);
    return /\.(?:ts|mjs|js|sh|ya?ml|tftpl|tpl)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)
      ? [path]
      : [];
  });
}

const all = sources(PACKAGES).flatMap((path) => {
  const file = relative(PACKAGES, path).replaceAll("\\", "/");
  const source = readFileSync(path, "utf8");
  if (source.search(CLIENT) < 0) return [];
  return open(source, /\.(?:ts|mjs|js)$/.test(file)).map((command) => ({ file, command }));
});

describe("the superuser's sessions on an app's database", () => {
  const listed = ({ file, command }: { file: string; command: string }) =>
    COMMANDS.filter(([where, part]) => where === file && command.startsWith(part));

  it("all start with OpsCrew's own settings, in every package", () => {
    const left = all.filter((one) => !(one.file in FILES) && listed(one).length === 0);
    expect(left.map(({ file, command }) => `${file}: ${command}`)).toEqual([]);
  });

  it("are listed as an exception only while there is one", () => {
    for (const [file, part] of COMMANDS) {
      expect(
        all.some((one) => one.file === file && one.command.startsWith(part)),
        `${file}: ${part}`,
      ).toBe(true);
    }
    for (const file of Object.keys(FILES)) {
      expect(readFileSync(join(PACKAGES, file), "utf8").search(CLIENT), file).toBeGreaterThan(-1);
    }
  });

  it("are found without the settings, however the command is put together", () => {
    const fixed =
      "`docker exec -e ${shellQuote(`PGOPTIONS=${POSTGRES_SESSION}`)} db psql -U app app`";
    for (const [source, count] of [
      ["run(`docker compose exec -T db psql -U app -d app -c 'SELECT 1'`);", 1],
      ['run(["psql", "-h", host, "-U", "app", "-d", "app", "-c", sql]);', 1],
      ['run([\n  "psql",\n  "-U",\n  "app",\n]);', 1],
      ["const FLAGS = '-X -q'; run(`psql ${FLAGS} -U app -d app`);", 1],
      ['run("psql " + url);', 1],
      ["run(`psql ${url}`);", 1],
      ['run("psql app app");', 1],
      ['run("psql postgresql://app@db/app");', 1],
      ['run(`ask() { psql "$@"; }`);', 1],
      ['run("pg_restore -U app -d app /tmp/dump");', 1],
      ['run("/usr/lib/postgresql/17/bin/pg_restore -U app -d app /tmp/dump");', 1],
      ['run("psql app app && psql -U gitea -d gitea");', 1],
      ['run("psql app app; psql -d postgres");', 1],
      ['run("vacuumdb -U app app"); run("reindexdb -U app app"); run("pgbench -U app app");', 3],
      // Fixed settings beside the command, not in it.
      [`run(${fixed});\nrun("psql -U app -d app");`, 1],
      [`run([${fixed}, "psql -U app -d app"].join("\\n"));`, 1],
      ["const a = `export PGOPTIONS='${POSTGRES_SESSION}'`; run('psql -U app -d app');", 1],
      ["run(`echo ${POSTGRES_SESSION} && psql -U app -d app`);", 1],
      // In one side of a condition only.
      ["run(`${on ? `PGOPTIONS='${POSTGRES_SESSION}' ` : ''}psql -U app -d app`);", 1],
      ["run(`${on ? '' : `${SESSION_OPTIONS} `}psql -U app -d app`);", 1],
      [
        "const lead = on ? `export PGOPTIONS='${POSTGRES_SESSION}' && ` : ''; run(`${lead}psql -U app -d app`);",
        1,
      ],
      [
        "run(`${on ? `PGOPTIONS='${POSTGRES_SESSION}' ` : `${SESSION_OPTIONS} `}psql -U app app`);",
        0,
      ],
      // In the middle one of three.
      [
        "run(`${a ? `${SESSION_OPTIONS} ` : b ? '' : `${SESSION_OPTIONS} `}psql -U app -d app`);",
        1,
      ],
      // And in it.
      [`run(${fixed});`, 0],
      ["run(`${SESSION_OPTIONS} psql -U app -d app`);", 0],
      ["run([`export PGOPTIONS='${POSTGRES_SESSION}'`, 'psql -U app -d app'].join('\\n'));", 0],
      ["const lead = `PGOPTIONS='${POSTGRES_SESSION}' `; run(`${lead}psql -U app -d app`);", 0],
      ["run(`psql -U gitea -d gitea`); run('psql -U app -d postgres');", 0],
      ["run(`pg_restore --list ${file}`); run('pg_dump -U app app'); fail('psql failed');", 0],
    ] as const) {
      expect(open(source), source).toHaveLength(count);
    }
  });

  it("are the same in the scheduled check, which holds its own copy", () => {
    const check = readFileSync(join(PACKAGES, "iac-templates/check/check.mjs"), "utf8");
    expect(check).toContain(`PGOPTIONS='${POSTGRES_SESSION} `);
  });

  it("are the same in the AWS package, which holds its own copy", () => {
    const ec2 = readFileSync(join(PACKAGES, "providers/aws/src/ec2-db.ts"), "utf8");
    expect(ec2).toContain(`EC2_DB_SESSION = "-e PGOPTIONS='${POSTGRES_SESSION}'"`);
  });
});
