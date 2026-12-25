// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/**
 * The benchmark of each service OpsCrew can run for an app (feature 106, FR-10602): one table, keyed
 * by the kind. Each entry says how its throwaway server is loaded, when it is ready, how its tools'
 * output is read, and what each figure is called. The server itself comes from the catalog, so it
 * has the app's own image, settings and memory limit; its login is random and gone with it.
 *
 * Every load is the service's own tool where there is one: `pgbench`, `valkey-benchmark`,
 * `redis-benchmark`, `clickhouse-benchmark`, Kafka's performance scripts, RabbitMQ's PerfTest and
 * `nats bench`. MySQL and MariaDB get `sysbench`, MongoDB its own shell, and the services with an
 * HTTP API `oha`.
 */
import type { BenchmarkServiceStep, BenchmarkServiceTest } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import {
  IMAGES,
  type ServiceContext,
  serviceImageRef,
  serviceSecrets,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  PlanServiceSchema,
  REDIS_PROTOCOL_KINDS,
  type SelfHostedServiceKind,
} from "@opscrew/plan-schema";
import { z } from "zod";

/** One number read from a tool's output. */
export interface Reading {
  /** The figure's key in {@link FigureWords}. */
  figure: string;
  value: number;
}

/** The units a figure can have in the report: the hosted dashboard knows each of them. */
export const BENCHMARK_UNITS = ["per second", "MB/s", "Mbit/s", "ms", "µs", "%"] as const;

/** What a figure is called in the report. */
export interface FigureWords {
  label: string;
  unit: (typeof BENCHMARK_UNITS)[number];
  better: "higher" | "lower";
}

/** How one kind of service is measured. */
export interface ServiceBenchmark {
  /** The command that succeeds once the server is ready, where the catalog's check isn't enough. */
  ready?: (service: PlanService) => string[];
  /** The longest its start may take. */
  readySeconds: number;
  /** The entry's settings that would only slow the test's start down or need a second server. */
  settings?: (service: PlanService) => Record<string, unknown>;
  steps: (service: PlanService) => BenchmarkServiceStep[];
  /** About how long it takes, its start and removal included. */
  seconds: number;
  /** At most what it writes to the disk. */
  writesMb: number;
  /** Reads a measuring step's output, by the step's id. */
  read: Readonly<Record<string, (output: string) => Reading[]>>;
  /** Its figures, in the report's order. */
  figures: Readonly<Record<string, FigureWords>>;
}

const RUN_SECONDS = 10;
const RUNS = 3;
/** A load's container: the tool and its connections. */
const TOOLS_MB = 256;
const JVM_TOOLS_MB = 512;

/** A step that is measured, three runs by default. */
function measure(
  id: string,
  where: BenchmarkServiceStep["in"],
  script: string,
  options: Partial<Pick<BenchmarkServiceStep, "limitSeconds" | "repeat" | "memoryMb">> = {},
): BenchmarkServiceStep {
  return {
    id,
    in: where,
    script,
    limitSeconds: RUN_SECONDS + 30,
    repeat: RUNS,
    measures: true,
    memoryMb: TOOLS_MB,
    ...options,
  };
}

/** A step that only makes the data or the topic a later one uses. */
function prepare(
  id: string,
  where: BenchmarkServiceStep["in"],
  script: string,
  options: Partial<Pick<BenchmarkServiceStep, "limitSeconds" | "memoryMb">> = {},
): BenchmarkServiceStep {
  return { ...measure(id, where, script, options), repeat: 1, measures: false };
}

/** The number `pattern` captures in `output`. @throws OpsCrewError `INVALID_INPUT` without one. */
export function numberIn(output: string, pattern: RegExp, what: string): number {
  const value = Number((pattern.exec(output)?.[1] ?? "").replaceAll(",", ""));
  if (!Number.isFinite(value) || pattern.exec(output) === null) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The benchmark's tool printed no ${what} that OpsCrew can read.`,
      { hint: "Run the benchmark again; if it stays, report it as a bug with the test's name." },
    );
  }
  return value;
}

const Positive = z.number().nonnegative();

/** The first line of JSON in `output`, checked by `schema`. */
export function jsonIn<T>(output: string, schema: z.ZodType<T>, what: string): T {
  const start = output.search(/[[{]/);
  let value: unknown;
  try {
    value = JSON.parse(start < 0 ? "" : output.slice(start));
  } catch {
    value = undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The benchmark's tool printed no ${what} that OpsCrew can read.`,
      { hint: "Run the benchmark again; if it stays, report it as a bug with the test's name." },
    );
  }
  return parsed.data;
}

const rate = (label: string, unit: FigureWords["unit"] = "per second"): FigureWords => ({
  label,
  unit,
  better: "higher",
});
const delay = (label: string): FigureWords => ({ label, unit: "ms", better: "lower" });

// --- SQL -------------------------------------------------------------------------------------

/** pgbench's rate and mean delay, as `<prefix>.rate` and `<prefix>.mean`. */
const pgbench = (prefix: string) => (output: string) => [
  { figure: `${prefix}.rate`, value: numberIn(output, /^tps = ([\d.]+)/m, "rate") },
  { figure: `${prefix}.mean`, value: numberIn(output, /^latency average = ([\d.]+) ms/m, "delay") },
];

const POSTGRES: ServiceBenchmark = {
  // Its first start also runs a server for the setup, which answers on the socket only.
  ready: () => ["pg_isready", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
  readySeconds: 120,
  // The extensions choose the image; separate logins and the pooler are the app's own business.
  settings: (service) =>
    service.kind === "postgres" && service.options.extensions !== undefined
      ? { extensions: service.options.extensions }
      : {},
  steps: () => [
    prepare("fill", "service", "pgbench -i -q -s 10 -U app app 2>&1", { limitSeconds: 180 }),
    measure("read", "service", `pgbench -S -M prepared -c 8 -j 2 -T ${RUN_SECONDS} -U app app`),
    measure("write", "service", `pgbench -M prepared -c 8 -j 2 -T ${RUN_SECONDS} -U app app`),
  ],
  seconds: 95,
  writesMb: 2500,
  read: { read: pgbench("read"), write: pgbench("write") },
  figures: {
    "read.rate": rate("Reads"),
    "read.mean": delay("Mean delay of a read"),
    "write.rate": rate("Transactions that read and write"),
    "write.mean": delay("Mean delay of a transaction that reads and writes"),
  },
};

/** `sysbench`'s OLTP load on a MySQL or MariaDB with four tables of 25,000 rows. */
function oltp(script: string, action: string): string {
  // Its Lua files load each other from the current folder.
  return `cd "$T/usr/share/sysbench" && exec sysbench ./${script}.lua --db-driver=mysql --mysql-host=127.0.0.1 --mysql-user=app --mysql-password="$S_PASSWORD" --mysql-db=app --tables=4 --table-size=25000 --threads=8 --percentile=99 --time=${RUN_SECONDS} ${action}`;
}
const sysbenchOltp = (prefix: string) => (output: string) => [
  {
    figure: `${prefix}.rate`,
    value: numberIn(output, /transactions:\s+\d+\s+\(([\d.]+) per sec/, "rate"),
  },
  { figure: `${prefix}.mean`, value: numberIn(output, /^\s+avg:\s+([\d.]+)/m, "delay") },
  { figure: `${prefix}.p99`, value: numberIn(output, /99th percentile:\s+([\d.]+)/, "delay") },
];
const MYSQL: ServiceBenchmark = {
  readySeconds: 150,
  steps: () => [
    prepare("fill", "tools", oltp("oltp_common", "prepare"), { limitSeconds: 180 }),
    measure("read", "tools", oltp("oltp_read_only", "run")),
    measure("write", "tools", oltp("oltp_read_write", "run")),
  ],
  seconds: 110,
  writesMb: 2500,
  read: { read: sysbenchOltp("read"), write: sysbenchOltp("write") },
  figures: {
    "read.rate": rate("Transactions of 14 reads"),
    "read.mean": delay("Mean delay of a transaction of 14 reads"),
    "read.p99": delay("Slowest 1 in 100 transactions of 14 reads"),
    "write.rate": rate("Transactions of 14 reads and 4 writes"),
    "write.mean": delay("Mean delay of a transaction of 14 reads and 4 writes"),
    "write.p99": delay("Slowest 1 in 100 transactions of 14 reads and 4 writes"),
  },
};

const MONGO_SCRIPT = `const rows = db.getSiblingDB("app").bench;
const pick = (n) => Math.floor(Math.random() * n);
if (rows.estimatedDocumentCount() < 20000) {
  for (let i = 0; i < 20000; i += 1000)
    rows.insertMany(Array.from({ length: 1000 }, (_, j) => ({ _id: i + j, n: pick(1000), body: "x".repeat(300) })));
  rows.createIndex({ n: 1 });
}
const run = (work) => {
  const times = [], end = performance.now() + 5000;
  while (performance.now() < end) { const began = performance.now(); work(); times.push(performance.now() - began); }
  times.sort((a, b) => a - b);
  return { rate: times.length / 5, p50: times[times.length >> 1], p99: times[Math.floor(times.length * 0.99)] };
};
const read = run(() => rows.findOne({ _id: pick(20000) }));
const range = run(() => rows.find({ n: pick(1000) }).toArray());
const write = run(() => rows.insertOne({ n: pick(1000), body: "y".repeat(300) }, { writeConcern: { w: 1, j: true } }));
print(JSON.stringify({ read, range, write }));`;
const Timed = z.object({ rate: Positive, p50: Positive, p99: Positive });
const timed = (prefix: string, value: z.infer<typeof Timed>): Reading[] => [
  { figure: `${prefix}.rate`, value: value.rate },
  { figure: `${prefix}.p50`, value: value.p50 },
  { figure: `${prefix}.p99`, value: value.p99 },
];
const MONGODB: ServiceBenchmark = {
  // Its first start also runs a server for the setup; the real one is the container's own process.
  ready: () => [
    "bash",
    "-c",
    '[ "$(cat /proc/1/comm)" = mongod ] && mongosh --quiet --eval "db.adminCommand(\'ping\').ok"',
  ],
  readySeconds: 120,
  settings: () => ({}),
  steps: (service) => [
    measure(
      "run",
      { image: serviceImageRef(service) },
      `cat > /tmp/load.js <<'JS'
${MONGO_SCRIPT}
JS
exec mongosh --quiet -u app -p "$S_PASSWORD" --authenticationDatabase admin mongodb://127.0.0.1:27017/app /tmp/load.js`,
      { limitSeconds: 90, memoryMb: JVM_TOOLS_MB },
    ),
  ],
  seconds: 80,
  writesMb: 500,
  read: {
    run: (output) => {
      const value = jsonIn(
        output,
        z.object({ read: Timed, range: Timed, write: Timed }),
        "MongoDB figures",
      );
      return [
        ...timed("read", value.read),
        ...timed("range", value.range),
        ...timed("write", value.write),
      ];
    },
  },
  figures: {
    "read.rate": rate("Reads by one client"),
    "read.p50": delay("Middle delay of a read"),
    "read.p99": delay("Slowest 1 in 100 reads"),
    "range.rate": rate("Queries for about 20 documents, by one client"),
    "range.p50": delay("Middle delay of a query for about 20 documents"),
    "range.p99": delay("Slowest 1 in 100 queries for about 20 documents"),
    "write.rate": rate("Writes kept in the journal, by one client"),
    "write.p50": delay("Middle delay of a write"),
    "write.p99": delay("Slowest 1 in 100 writes"),
  },
};

// --- Caches ------------------------------------------------------------------------------------

/** The rows of `valkey-benchmark --csv`: `"SET","78125.00","0.35",…` below their header. */
function redisCsv(output: string): Reading[] {
  const rows = output
    .split("\n")
    .map((line) =>
      line
        .trim()
        .split(",")
        .map((cell) => cell.replaceAll('"', "")),
    )
    .filter((cells) => cells.length >= 7);
  const header = rows.find((cells) => cells[0] === "test") ?? [];
  const cell = (test: string, column: string): number => {
    const value = Number(rows.find((cells) => cells[0] === test)?.[header.indexOf(column)]);
    if (Number.isFinite(value)) return value;
    throw new OpsCrewError("INVALID_INPUT", `The cache's benchmark printed no ${test} figures.`, {
      hint: "Run the benchmark again; if it stays, report it as a bug with the test's name.",
    });
  };
  return (["GET", "SET"] as const).flatMap((test) => {
    const prefix = test === "GET" ? "read" : "write";
    return [
      { figure: `${prefix}.rate`, value: cell(test, "rps") },
      { figure: `${prefix}.p50`, value: cell(test, "p50_latency_ms") },
      { figure: `${prefix}.p99`, value: cell(test, "p99_latency_ms") },
    ];
  });
}

/** Values of 256 bytes in 50,000 keys, about 20 MB, which any plan's cache holds. */
const redisLoad = (tool: string): string =>
  `exec ${tool} -h 127.0.0.1 -a "$S_PASSWORD" -t set,get -n 200000 -r 50000 -d 256 -c 50 --csv`;

function redisLike(where: BenchmarkServiceStep["in"], tool: string): ServiceBenchmark {
  return {
    readySeconds: 60,
    // The devices' own logins (`grants`) stay out of it.
    settings: ({ options }) =>
      Object.fromEntries(Object.entries(options).filter(([name]) => name !== "grants")),
    steps: () => [measure("run", where, redisLoad(tool), { limitSeconds: 90 })],
    seconds: 30,
    writesMb: 200,
    read: { run: redisCsv },
    figures: {
      "read.rate": rate("Reads by 50 clients"),
      "read.p50": delay("Middle delay of a read"),
      "read.p99": delay("Slowest 1 in 100 reads"),
      "write.rate": rate("Writes by 50 clients"),
      "write.p50": delay("Middle delay of a write"),
      "write.p99": delay("Slowest 1 in 100 writes"),
    },
  };
}

// --- HTTP: search engines, Neo4j and Garage ------------------------------------------------------

const OhaSchema = z.object({
  summary: z.object({
    successRate: z.number().nullable(),
    requestsPerSec: Positive,
    sizePerSec: z.number().nullable().optional(),
  }),
  latencyPercentiles: z.object({
    p50: z.number().nullable(),
    p95: z.number().nullable(),
    p99: z.number().nullable(),
  }),
  statusCodeDistribution: z.record(z.string(), z.number()),
  errorDistribution: z.record(z.string(), z.number()).optional(),
});

/** What `oha` measured: its rate and delays in milliseconds, and the share of good answers. */
export function readOha(output: string): {
  rate: number;
  p50: number;
  p95: number;
  p99: number;
  /** The share of the calls that were answered with 2xx or 3xx, in percent. */
  good: number;
} {
  const { summary, latencyPercentiles, statusCodeDistribution, errorDistribution } = jsonIn(
    output,
    OhaSchema,
    "HTTP figures",
  );
  const sum = (entries: Iterable<number>) => [...entries].reduce((all, n) => all + n, 0);
  const answered = sum(Object.values(statusCodeDistribution));
  const good = sum(
    Object.entries(statusCodeDistribution).flatMap(([code, n]) => (/^[23]/.test(code) ? [n] : [])),
  );
  // The calls still open when the time is up aren't failures.
  const failed = sum(
    Object.entries(errorDistribution ?? {}).flatMap(([error, n]) =>
      /deadline/i.test(error) ? [] : [n],
    ),
  );
  const ms = (seconds: number | null) => (seconds ?? 0) * 1000;
  return {
    rate: summary.requestsPerSec,
    p50: ms(latencyPercentiles.p50),
    p95: ms(latencyPercentiles.p95),
    p99: ms(latencyPercentiles.p99),
    good: answered + failed === 0 ? 0 : (good / (answered + failed)) * 100,
  };
}

/** `oha`'s figures as `<prefix>.rate`, `.p50` and `.p99`; failed answers make it no result. */
const oha = (prefix: string) => (output: string) => {
  const value = readOha(output);
  if (value.good < 99) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The service answered ${100 - Math.floor(value.good)} in 100 calls of its benchmark with an error, so the figures say nothing.`,
      { hint: "Run the benchmark again; if it stays, report it as a bug with the test's name." },
    );
  }
  return [
    { figure: `${prefix}.rate`, value: value.rate },
    { figure: `${prefix}.p50`, value: value.p50 },
    { figure: `${prefix}.p99`, value: value.p99 },
  ];
};

/** `oha` for ten seconds. In the pattern of a random address a dot is only a dot. */
const ohaRun = (args: string, clients = 8): string =>
  `exec oha --no-tui --output-format json -z ${RUN_SECONDS}s -c ${clients} -t 10s ${args}`;

/** A made-up word: three of these syllables, a thousand words in all. */
const SYLLABLES = ["ba", "ke", "lo", "mi", "nu", "ra", "se", "ti", "vo", "zu"];
const WORD_PATTERN = `(${SYLLABLES.join("|")}){3}`;

/** Adds 10,000 made-up documents of 40 words to a new index and waits until they can be found. */
const SEARCH_SCRIPT = `import base64, json, os, random, sys, time, urllib.error, urllib.request
kind = sys.argv[1]
random.seed(1)
S = "${SYLLABLES.join(" ")}".split()
word = lambda: random.choice(S) + random.choice(S) + random.choice(S)
docs = [{"id": str(i), "title": word() + " " + word(), "body": " ".join(word() for _ in range(40)), "price": i % 1000} for i in range(10000)]
base, headers = "", {}
def call(method, path, body=None, type="application/json", ok=()):
    data = None if body is None else body if isinstance(body, bytes) else json.dumps(body).encode()
    request = urllib.request.Request(base + path, data, dict(headers, **{"Content-Type": type}), method=method)
    try:
        with urllib.request.urlopen(request, timeout=60) as answer:
            text = answer.read()
    except urllib.error.HTTPError as error:
        if error.code in ok: return None
        raise SystemExit("%s %s: %s %s" % (method, path, error.code, error.read()[:500]))
    try: return json.loads(text)
    except ValueError: return text.decode()
batches = [docs[i:i + 1000] for i in range(0, len(docs), 1000)]
lines = lambda rows: ("\\n".join(json.dumps(row) for row in rows) + "\\n").encode()
if kind in ("opensearch", "elasticsearch"):
    base = "http://127.0.0.1:9200"
    user = "admin" if kind == "opensearch" else "elastic"
    headers["Authorization"] = "Basic " + base64.b64encode((user + ":" + os.environ["S_PASSWORD"]).encode()).decode()
    call("DELETE", "/bench", ok=(404,))
    call("PUT", "/bench", {"settings": {"number_of_shards": 1, "number_of_replicas": 0}})
    began = time.monotonic()
    for batch in batches:
        answer = call("POST", "/bench/_bulk", lines([x for d in batch for x in ({"index": {"_id": d["id"]}}, d)]), "application/x-ndjson")
        if answer["errors"]: raise SystemExit(json.dumps(answer)[:500])
    call("POST", "/bench/_refresh")
elif kind == "meilisearch":
    base = "http://127.0.0.1:7700"
    headers["Authorization"] = "Bearer " + os.environ["S_MASTER_KEY"]
    def wait(task):
        while True:
            state = call("GET", "/tasks/%d" % task["taskUid"])
            if state["status"] == "succeeded": return
            if state["status"] in ("failed", "canceled"):
                if (state.get("error") or {}).get("code") == "index_not_found": return
                raise SystemExit(json.dumps(state)[:500])
            time.sleep(0.05)
    wait(call("DELETE", "/indexes/bench"))
    wait(call("POST", "/indexes", {"uid": "bench", "primaryKey": "id"}))
    began = time.monotonic()
    for task in [call("POST", "/indexes/bench/documents", batch) for batch in batches]: wait(task)
elif kind == "typesense":
    base = "http://127.0.0.1:8108"
    headers["X-TYPESENSE-API-KEY"] = os.environ["S_API_KEY"]
    call("DELETE", "/collections/bench", ok=(404,))
    call("POST", "/collections", {"name": "bench", "fields": [{"name": "title", "type": "string"}, {"name": "body", "type": "string"}, {"name": "price", "type": "int32"}]})
    began = time.monotonic()
    for batch in batches:
        answer = call("POST", "/collections/bench/documents/import", lines(batch), "text/plain")
        if '"success":false' in answer: raise SystemExit(answer[:500])
seconds = time.monotonic() - began
print(json.dumps({"rate": round(len(docs) / seconds, 1), "seconds": round(seconds, 3)}))`;

const python = (script: string, args: string): string =>
  `S=$(cat <<'PY'\n${script}\nPY\n)\nexec python3 -c "$S" ${args}`;

const added = (output: string): Reading[] => [
  {
    figure: "add.rate",
    value: jsonIn(output, z.object({ rate: Positive }), "rate of documents").rate,
  },
];

function search(
  kind: SelfHostedServiceKind,
  query: string,
  timing: Pick<ServiceBenchmark, "readySeconds" | "seconds">,
): ServiceBenchmark {
  return {
    ...timing,
    steps: () => [
      measure("add", "tools", python(SEARCH_SCRIPT, kind), { limitSeconds: 120 }),
      measure("search", "tools", ohaRun(query)),
    ],
    writesMb: 500,
    read: { add: added, search: oha("search") },
    figures: {
      "add.rate": rate("Documents of 40 words added"),
      "search.rate": rate("Searches by 8 clients"),
      "search.p50": delay("Middle delay of a search"),
      "search.p99": delay("Slowest 1 in 100 searches"),
    },
  };
}

const elastic = (kind: "opensearch" | "elasticsearch", user: string): ServiceBenchmark =>
  search(
    kind,
    `-a "${user}:$S_PASSWORD" --rand-regex-url 'http://127.0.0.1:9200/bench/_search\\?q=body:${WORD_PATTERN}'`,
    { readySeconds: 180, seconds: 100 },
  );

const NEO4J_SCRIPT = `import base64, json, os, time, urllib.request
login = "Basic " + base64.b64encode(("neo4j:" + os.environ["S_PASSWORD"]).encode()).decode()
def run(statement):
    request = urllib.request.Request("http://127.0.0.1:7474/db/neo4j/query/v2", json.dumps({"statement": statement}).encode(), {"Content-Type": "application/json", "Accept": "application/json", "Authorization": login})
    with urllib.request.urlopen(request, timeout=90) as answer:
        return json.loads(answer.read())
run("MATCH (n) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 1000 ROWS")
run("CREATE CONSTRAINT person IF NOT EXISTS FOR (p:Person) REQUIRE p.id IS UNIQUE")
run("CALL db.awaitIndexes()")
began = time.monotonic()
for i in range(0, 20000, 1000):
    run("UNWIND range(%d, %d) AS i CREATE (:Person {id: i, name: 'person ' + i, age: i %% 90})" % (i, i + 999))
seconds = time.monotonic() - began
for i in range(0, 20000, 1000):
    run("UNWIND range(%d, %d) AS i MATCH (a:Person {id: i}) UNWIND range(1, 5) AS j MATCH (b:Person {id: (i * 7 + j * 1013) %% 20000}) CREATE (a)-[:KNOWS]->(b)" % (i, i + 999))
print(json.dumps({"rate": round(20000 / seconds, 1)}))`;
const NEO4J_QUERY = JSON.stringify({
  statement:
    "MATCH (p:Person {id: toInteger(rand() * 20000)})-[:KNOWS*2]->(f) RETURN count(DISTINCT f)",
});

const NEO4J: ServiceBenchmark = {
  readySeconds: 150,
  steps: () => [
    measure("add", "tools", python(NEO4J_SCRIPT, ""), { limitSeconds: 150 }),
    measure(
      "query",
      "tools",
      ohaRun(
        `-m POST -T application/json -H 'Accept: application/json' -a "neo4j:$S_PASSWORD" -d '${NEO4J_QUERY}' http://127.0.0.1:7474/db/neo4j/query/v2`,
      ),
    ),
  ],
  seconds: 90,
  writesMb: 500,
  read: { add: added, query: oha("query") },
  figures: {
    "add.rate": rate("Nodes added"),
    "query.rate": rate("Queries two steps deep, by 8 clients"),
    "query.p50": delay("Middle delay of a query"),
    "query.p99": delay("Slowest 1 in 100 queries"),
  },
};

const GARAGE_BUCKET = "opscrew-benchmark";
/**
 * Prints the signed addresses of the first `n` files under a prefix, valid for an hour. `oha` can
 * sign its own calls, but leaves out a header Garage asks for.
 */
const GARAGE_URLS = `import datetime, hashlib, hmac, os, sys
from urllib.parse import quote
prefix, files = sys.argv[1], int(sys.argv[2])
host = "127.0.0.1:3900"
sign = lambda key, text: hmac.new(key, text.encode(), hashlib.sha256).digest()
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
scope = now[:8] + "/garage/s3/aws4_request"
key = sign(sign(sign(sign(("AWS4" + os.environ["S_SECRET_KEY"]).encode(), now[:8]), "garage"), "s3"), "aws4_request")
query = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=" + quote(os.environ["S_KEY_ID"] + "/" + scope, safe="") + "&X-Amz-Date=" + now + "&X-Amz-Expires=3600&X-Amz-SignedHeaders=host"
for n in range(files):
    path = "/${GARAGE_BUCKET}/%s%d" % (prefix, n)
    canonical = "\\n".join(["GET", path, query, "host:" + host, "", "host", "UNSIGNED-PAYLOAD"])
    text = "\\n".join(["AWS4-HMAC-SHA256", now, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    print("http://" + host + path + "?" + query + "&X-Amz-Signature=" + hmac.new(key, text.encode(), hashlib.sha256).hexdigest())`;
const garageRead = (prefix: string, files: number, clients: number): string =>
  `S=$(cat <<'PY'\n${GARAGE_URLS}\nPY\n)
python3 -c "$S" ${prefix} ${files} > "$W/urls" || exit 1
${ohaRun('--urls-from-file "$W/urls"', clients)}`;
/**
 * Stores files that are all different, as Garage keeps a block it has already only once: for ten
 * seconds, and never more than the given number, so a fast server doesn't write without end.
 */
const GARAGE_SCRIPT = `import datetime, hashlib, hmac, http.client, json, os, sys, threading, time
prefix, size, keys, clients, most = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
host, bucket = "127.0.0.1:3900", "${GARAGE_BUCKET}"
data, times, failed = os.urandom(size), [], []
sign = lambda key, text: hmac.new(key, text.encode(), hashlib.sha256).digest()
def headers(path):
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    day, names = now[:8], "host;x-amz-content-sha256;x-amz-date"
    canonical = "\\n".join(["PUT", path, "", "host:" + host, "x-amz-content-sha256:UNSIGNED-PAYLOAD", "x-amz-date:" + now, "", names, "UNSIGNED-PAYLOAD"])
    scope = day + "/garage/s3/aws4_request"
    text = "\\n".join(["AWS4-HMAC-SHA256", now, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = sign(sign(sign(sign(("AWS4" + os.environ["S_SECRET_KEY"]).encode(), day), "garage"), "s3"), "aws4_request")
    signature = hmac.new(key, text.encode(), hashlib.sha256).hexdigest()
    return {"Host": host, "x-amz-date": now, "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "Authorization": "AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s" % (os.environ["S_KEY_ID"], scope, names, signature)}
end = time.monotonic() + ${RUN_SECONDS}
def client(first):
    call, body = http.client.HTTPConnection("127.0.0.1", 3900, timeout=30), bytearray(data)
    for n in range(first, most, clients):
        if time.monotonic() > end: break
        for at in range(0, size, 1048576): body[at:at + 16] = os.urandom(16)
        path = "/%s/%s%d" % (bucket, prefix, n % keys)
        began = time.monotonic()
        call.request("PUT", path, bytes(body), headers(path))
        answer = call.getresponse()
        text = answer.read()
        if answer.status != 200: failed.append("%d %s" % (answer.status, text[:300])); break
        times.append(time.monotonic() - began)
began = time.monotonic()
threads = [threading.Thread(target=client, args=(i,)) for i in range(clients)]
for t in threads: t.start()
for t in threads: t.join()
seconds = time.monotonic() - began
if failed or not times: raise SystemExit("; ".join(failed[:3]) or "nothing was stored")
times.sort()
print(json.dumps({"rate": round(len(times) / seconds, 2), "p50": round(times[len(times) // 2] * 1000, 3), "p99": round(times[int(len(times) * 0.99)] * 1000, 3)}))`;
const SMALL = 16_384;
const LARGE = 8 * 1024 * 1024;

const GARAGE: ServiceBenchmark = {
  readySeconds: 60,
  steps: () => [
    measure("put-small", "tools", python(GARAGE_SCRIPT, `s ${SMALL} 100 8 4000`)),
    measure("get-small", "tools", garageRead("s", 100, 8)),
    measure("put-large", "tools", python(GARAGE_SCRIPT, `l ${LARGE} 10 2 40`), {
      limitSeconds: RUN_SECONDS + 60,
    }),
    measure("get-large", "tools", garageRead("l", 10, 2)),
  ],
  seconds: 135,
  writesMb: 1200,
  read: {
    "put-small": (output) => timed("put", jsonIn(output, Timed, "storage figures")),
    "get-small": oha("get"),
    "put-large": (output) => [
      { figure: "put.large", value: jsonIn(output, Timed, "storage figures").rate * 8 },
    ],
    "get-large": (output) => [
      { figure: "get.large", value: (oha("get")(output)[0]?.value ?? 0) * 8 },
    ],
  },
  figures: {
    "put.rate": rate("Files of 16 KB stored, by 8 clients"),
    "put.p50": delay("Middle delay of storing a file of 16 KB"),
    "put.p99": delay("Slowest 1 in 100 files of 16 KB stored"),
    "get.rate": rate("Files of 16 KB read, by 8 clients"),
    "get.p50": delay("Middle delay of reading a file of 16 KB"),
    "get.p99": delay("Slowest 1 in 100 files of 16 KB read"),
    "put.large": rate("Files of 8 MB stored", "MB/s"),
    "get.large": rate("Files of 8 MB read", "MB/s"),
  },
};

// --- Analytics ---------------------------------------------------------------------------------

const CLICKHOUSE_ROWS = 2_000_000;
const clickhouse = (tool: string, args: string): string =>
  `${tool} --host 127.0.0.1 --user app --password "$S_PASSWORD" --database app ${args}`;
const CLICKHOUSE: ServiceBenchmark = {
  // Its first start also runs a server for the setup; the real one is the container's own process.
  ready: () => [
    "sh",
    "-c",
    `tr '\\0' ' ' < /proc/1/cmdline | grep -q clickhouse-server && exec clickhouse-client --host 127.0.0.1 --user "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" --database "$CLICKHOUSE_DB" -q 'SELECT 1'`,
  ],
  readySeconds: 120,
  steps: (service) => {
    const image = { image: serviceImageRef(service) };
    return [
      measure(
        "add",
        image,
        `set -e
${clickhouse("clickhouse-client", "-q 'DROP TABLE IF EXISTS bench SYNC'")}
${clickhouse("clickhouse-client", "-q 'CREATE TABLE bench (id UInt64, day Date, category UInt16, amount Float64, note String) ENGINE = MergeTree ORDER BY (category, day)'")}
${clickhouse("clickhouse-client", `--time -q "INSERT INTO bench SELECT number, toDate('2026-01-01') + number % 365, rand() % 200, rand(1) / 1000, concat('note ', toString(rand(2) % 100000)) FROM numbers(${CLICKHOUSE_ROWS})" 2>&1`)}`,
        { limitSeconds: 120, memoryMb: JVM_TOOLS_MB },
      ),
      measure(
        "query",
        image,
        `echo 'SELECT category, count(), avg(amount), uniq(note) FROM bench WHERE day >= toDate(20260601) GROUP BY category ORDER BY category' | ${clickhouse("clickhouse-benchmark", `--concurrency 2 --timelimit ${RUN_SECONDS} --delay 0 2>&1`)}`,
        { memoryMb: JVM_TOOLS_MB },
      ),
    ];
  },
  seconds: 60,
  writesMb: 500,
  read: {
    add: (output) => [
      {
        figure: "add.rate",
        value: CLICKHOUSE_ROWS / Math.max(0.001, numberIn(output.trim(), /([\d.]+)$/, "time")),
      },
    ],
    query: (output) => {
      const seconds = (percent: string) =>
        numberIn(
          output.slice(output.lastIndexOf("Queries executed")),
          new RegExp(`^${percent}%\\s+([\\d.]+) sec`, "m"),
          "delay",
        );
      return [
        {
          figure: "query.rate",
          value: numberIn(
            output.slice(output.lastIndexOf("Queries executed")),
            /QPS: ([\d.]+)/,
            "rate",
          ),
        },
        { figure: "query.p50", value: seconds("50") * 1000 },
        { figure: "query.p99", value: seconds("99") * 1000 },
      ];
    },
  },
  figures: {
    "add.rate": rate("Rows added"),
    "query.rate": rate("Queries over two million rows"),
    "query.p50": delay("Middle delay of a query over two million rows"),
    "query.p99": delay("Slowest 1 in 100 queries over two million rows"),
  },
};

// --- Brokers -----------------------------------------------------------------------------------

/** Messages of 1 KB in and out, and how long one takes. */
const BROKER_FIGURES: ServiceBenchmark["figures"] = {
  "in.rate": rate("Messages of 1 KB taken in"),
  "out.rate": rate("Messages of 1 KB handed out"),
  "delay.p50": delay("Middle delay from sender to receiver"),
  "delay.p99": delay("Slowest 1 in 100 messages, from sender to receiver"),
};

/** One sender and one receiver on a queue that is kept on disk, as `PerfTest` runs them. */
const perfTest = (args: string): string =>
  `cd /perf_test && exec java -Xmx256m -jar perf-test.jar --uri "amqp://app:$S_PASSWORD@127.0.0.1:5672" -x 1 -y 1 -u bench -s 1024 -c 100 -q 200 -f persistent -z ${RUN_SECONDS} -i 5 ${args}`;
const RABBITMQ: ServiceBenchmark = {
  // Its own check makes the cookie file when the server didn't yet, and then the server can't read it.
  ready: () => [
    "sh",
    "-c",
    "[ -s /var/lib/rabbitmq/.erlang.cookie ] && exec rabbitmq-diagnostics -q check_port_connectivity",
  ],
  readySeconds: 120,
  steps: () => [
    measure("run", { image: IMAGES.rabbitmqPerfTest.ref }, perfTest(""), {
      memoryMb: JVM_TOOLS_MB,
    }),
    // At full speed the delay only shows how long the queue is.
    measure("delay", { image: IMAGES.rabbitmqPerfTest.ref }, perfTest("-r 500"), {
      memoryMb: JVM_TOOLS_MB,
    }),
  ],
  seconds: 90,
  writesMb: 2500,
  read: {
    run: (output) => [
      { figure: "in.rate", value: numberIn(output, /sending rate avg: ([\d.,]+) msg\/s/, "rate") },
      {
        figure: "out.rate",
        value: numberIn(output, /receiving rate avg: ([\d.,]+) msg\/s/, "rate"),
      },
    ],
    delay: (output) => {
      // min/median/75th/95th/99th/max of the whole run, in microseconds.
      const [, median = "", , , slowest = ""] =
        /consumer latency min\/median\/75th\/95th\/99th\/max ([\d/]+) µs/
          .exec(output)?.[1]
          ?.split("/") ?? [];
      return [
        { figure: "delay.p50", value: numberIn(median, /^(\d+)$/, "delay") / 1000 },
        { figure: "delay.p99", value: numberIn(slowest, /^(\d+)$/, "delay") / 1000 },
      ];
    },
  },
  figures: {
    ...BROKER_FIGURES,
    "delay.p50": delay("Middle delay from sender to receiver, at 500 messages a second"),
  },
};

const nats = (args: string): string =>
  `nats --server "nats://$S_TOKEN@127.0.0.1:4222" bench ${args} --no-progress`;
const natsRate = (output: string): number => numberIn(output, /stats: ([\d,]+) msgs\/sec/, "rate");
/** The reader's place in the stream outlives it, so each run starts with a new one. */
const NATS_AFRESH = `nats --server "nats://$S_TOKEN@127.0.0.1:4222" consumer rm bench nats-bench --force > /dev/null 2>&1 || true`;
const NATS: ServiceBenchmark = {
  readySeconds: 60,
  steps: () => [
    measure(
      "in",
      { image: IMAGES.natsBox.ref },
      `export HOME=/tmp; cd /tmp; exec ${nats("js pub async bench.a --stream bench --create --purge --storage file --msgs 100000 --size 1KB")}`,
    ),
    measure(
      "out",
      { image: IMAGES.natsBox.ref },
      `export HOME=/tmp; cd /tmp
${NATS_AFRESH}
exec ${nats("js consume --stream bench --msgs 100000")}`,
    ),
    measure(
      "delay",
      { image: IMAGES.natsBox.ref },
      `export HOME=/tmp; cd /tmp
${nats("service serve bench.s")} > /dev/null 2>&1 &
sleep 1
${nats("service request bench.s --msgs 20000 --size 1KB")}; code=$?
kill $! 2>/dev/null
exit $code`,
    ),
  ],
  seconds: 40,
  writesMb: 600,
  read: {
    in: (output) => [{ figure: "in.rate", value: natsRate(output) }],
    out: (output) => [{ figure: "out.rate", value: natsRate(output) }],
    delay: (output) => [
      { figure: "delay.p50", value: numberIn(output, /P50: ([\d.,]+)us/, "delay") / 1000 },
      { figure: "delay.p99", value: numberIn(output, /P99: ([\d.,]+)us/, "delay") / 1000 },
    ],
  },
  figures: {
    ...BROKER_FIGURES,
    "in.rate": rate("Messages of 1 KB kept in a stream"),
    "out.rate": rate("Messages of 1 KB read from a stream"),
    "delay.p50": delay("Middle delay of a request and its answer"),
  },
};

const KAFKA_IMAGE = { image: IMAGES.kafka.ref };
/** Kafka's own tools, which Redpanda answers too, in a container beside the broker. */
function kafkaTools(service: PlanService): string {
  return `export KAFKA_HEAP_OPTS=-Xmx256m; B="--bootstrap-server ${service.name}:9092"; cd /opt/kafka/bin
`;
}
const KAFKA_LIKE: ServiceBenchmark = {
  readySeconds: 120,
  settings: () => ({ login: false }),
  steps: (service) => [
    prepare(
      "topic",
      KAFKA_IMAGE,
      `${kafkaTools(service)}exec ./kafka-topics.sh $B --create --if-not-exists --topic bench --partitions 1 --replication-factor 1`,
      { memoryMb: JVM_TOOLS_MB, limitSeconds: 60 },
    ),
    measure(
      "in",
      KAFKA_IMAGE,
      `${kafkaTools(service)}exec ./kafka-producer-perf-test.sh $B --topic bench --num-records 200000 --record-size 1024 --throughput -1 --command-property acks=all`,
      { memoryMb: JVM_TOOLS_MB, limitSeconds: 90 },
    ),
    measure(
      "out",
      KAFKA_IMAGE,
      `${kafkaTools(service)}exec ./kafka-consumer-perf-test.sh $B --topic bench --num-records 500000 --timeout 30000`,
      { memoryMb: JVM_TOOLS_MB, limitSeconds: 90 },
    ),
    measure(
      "delay",
      KAFKA_IMAGE,
      `${kafkaTools(service)}exec ./kafka-e2e-latency.sh $B --topic delay --num-records 2000 --producer-acks all --record-size 1024`,
      { memoryMb: JVM_TOOLS_MB, limitSeconds: 90 },
    ),
  ],
  seconds: 80,
  writesMb: 1000,
  read: {
    in: (output) => [
      {
        figure: "in.rate",
        value: numberIn(output, /records sent, ([\d.]+) records\/sec[^\n]*99\.9th/, "rate"),
      },
    ],
    out: (output) => {
      // A line of figures below its header: the sixth is the records a second.
      const cells = output.trim().split("\n").at(-1)?.split(",") ?? [];
      return [{ figure: "out.rate", value: numberIn(cells[5] ?? "", /^\s*([\d.]+)/, "rate") }];
    },
    delay: (output) => [
      { figure: "delay.p50", value: numberIn(output, /50th = (\d+)/, "delay") },
      { figure: "delay.p99", value: numberIn(output, /99th = (\d+)/, "delay") },
    ],
  },
  figures: BROKER_FIGURES,
};

/**
 * Every kind of service OpsCrew can run for an app. The type asks for an entry for each, so a new
 * kind without one doesn't compile, and a test names it.
 */
export const SERVICE_BENCHMARKS: Readonly<Record<SelfHostedServiceKind, ServiceBenchmark>> = {
  postgres: POSTGRES,
  mysql: MYSQL,
  mariadb: MYSQL,
  mongodb: MONGODB,
  valkey: redisLike("service", "valkey-benchmark"),
  redis: redisLike("service", "redis-benchmark"),
  // Its image has no benchmark tool; it speaks the same protocol.
  dragonfly: redisLike({ image: IMAGES.valkey.ref }, "valkey-benchmark"),
  opensearch: elastic("opensearch", "admin"),
  elasticsearch: elastic("elasticsearch", "elastic"),
  meilisearch: search(
    "meilisearch",
    `-H "Authorization: Bearer $S_MASTER_KEY" --rand-regex-url 'http://127.0.0.1:7700/indexes/bench/search\\?q=${WORD_PATTERN}'`,
    { readySeconds: 60, seconds: 60 },
  ),
  typesense: search(
    "typesense",
    `-H "X-TYPESENSE-API-KEY: $S_API_KEY" --rand-regex-url 'http://127.0.0.1:8108/collections/bench/documents/search\\?query_by=body&q=${WORD_PATTERN}'`,
    { readySeconds: 90, seconds: 60 },
  ),
  clickhouse: CLICKHOUSE,
  neo4j: NEO4J,
  rabbitmq: RABBITMQ,
  nats: NATS,
  kafka: KAFKA_LIKE,
  // It took more than twice as long as Kafka on the same server.
  redpanda: { ...KAFKA_LIKE, seconds: 150 },
  garage: GARAGE,
};

/**
 * Loopback needs none of a real server's rights but those of an image that sets its folders up, and
 * that ends the server of its own setup (ClickHouse's), which runs as another user than its start.
 */
const CAPABILITIES: BenchmarkServiceTest["server"]["capabilities"] = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "KILL",
  "SETGID",
  "SETUID",
];

/** A plan with nothing but one service: the catalog's functions read the app's name from it. */
function planFor(service: PlanService): DeployPlan {
  const garage = service.kind === "garage";
  const plan = DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    app: { name: "benchmark", healthCheck: { kind: "process" }, env: [] },
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
    deploy: { strategy: "recreate", drainSeconds: 30 },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-24T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
  });
  return {
    ...plan,
    services: [service],
    ...(garage
      ? {
          storage: {
            objectStorage: {
              provider: "garage",
              bucket: GARAGE_BUCKET,
              region: "garage",
              cors: false,
            },
          },
        }
      : {}),
  } as DeployPlan;
}

/** A service to measure: its kind, name and size as the app's plan or the server has them. */
export interface BenchmarkedService {
  kind: SelfHostedServiceKind;
  name: string;
  memoryMb: number;
  version?: string;
  options?: Record<string, unknown>;
  /** The image that runs on the server, when it is one of the kind's own and pinned. */
  image?: string;
}

/** The test of `target` (feature 106): `id` is its name in the plan and the report. */
export function serviceTestOf(id: string, target: BenchmarkedService): BenchmarkServiceTest {
  const spec = serviceSpec(target.kind);
  const entry = SERVICE_BENCHMARKS[target.kind];
  // The kinds that speak Redis's protocol are a cache or a queue; one the plan doesn't have is a cache.
  const mode = REDIS_PROTOCOL_KINDS.some((kind) => kind === target.kind) ? { mode: "cache" } : {};
  const parse = (options: Record<string, unknown>) =>
    PlanServiceSchema.parse({
      kind: target.kind,
      name: target.name,
      version: target.version ?? spec.defaultVersion,
      memoryMb: target.memoryMb,
      reason: "Its benchmark.",
      licence: spec.licence.id,
      options: { ...mode, ...options },
    });
  const whole = parse(target.options ?? {});
  const service = entry.settings === undefined ? whole : parse(entry.settings(whole));
  const ctx: ServiceContext = {
    plan: planFor(service),
    service,
    secretRef: (name) => `@@${name}@@`,
  };
  const check = spec.healthcheck(ctx).test;
  const ready =
    entry.ready?.(service) ??
    (check[0] === "CMD-SHELL" ? ["sh", "-c", check[1] ?? "true"] : check.slice(1));
  const image = serviceImageRef(service);
  const steps = entry.steps(service).map((step) =>
    // The load runs in the same image as the server where the entry says so.
    typeof step.in === "object" && step.in.image === image && target.image !== undefined
      ? { ...step, in: { image: target.image } }
      : step,
  );
  const { dataDir } = spec;
  const entrypoint = spec.entrypoint?.(ctx);
  const command = spec.command?.(ctx);
  const beside = Math.max(0, ...steps.map((step) => (step.in === "service" ? 0 : step.memoryMb)));
  return {
    kind: "service",
    id,
    service: target.kind,
    seconds: entry.seconds,
    memoryMb: service.memoryMb + beside,
    writesMb: entry.writesMb,
    server: {
      image: target.image ?? image,
      hostname: service.name,
      ...(entrypoint === undefined ? {} : { entrypoint }),
      ...(command === undefined ? {} : { command }),
      environment: spec.environment(ctx),
      files: (spec.configFiles?.(ctx) ?? []).map(({ target: path, content }) => ({
        target: path,
        content,
      })),
      dataDirs: typeof dataDir === "string" ? [dataDir] : Object.values(dataDir),
      ownUser: spec.namedVolume ?? false,
      capabilities: CAPABILITIES,
      memoryMb: service.memoryMb,
      ...(spec.ulimits === undefined ? {} : { openFiles: spec.ulimits.nofile }),
    },
    secrets: serviceSecrets(service),
    ready,
    readySeconds: entry.readySeconds,
    steps,
  };
}
