/**
 * The whole of an app with servers on demand, for the shell tests of what `app` does with them: the real
 * steps of a host plan, the real program with Hetzner's own adapter over a small fake of its API, and the
 * copies' real script over each created server's real command. Only time, systemd, Docker and the
 * network are fakes.
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { newPoolSlots, POOL_SCRIPT, POOL_SHA256 } from "@opscrew/controllers";
import { BOOT } from "@opscrew/controllers/testing";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { AUTOSCALE_INSPECT_SNIPPET, parseAutoscaleFacts } from "../autoscale";
import { CREATED_COPY_SCRIPT, CREATED_RUN_DIR } from "../created-copy";
import type { AutoscaleFacts } from "../facts";
import {
  POOL_CONTROLLER_PROGRAM,
  POOL_CONTROLLER_SCRIPT,
  poolDropInPath,
  poolRecipePath,
  poolRecipeText,
  renderPoolScript,
} from "../pool-controller";
import { stepScripts } from "../steps";
import {
  type DesiredAutoscale,
  DesiredAutoscaleSchema,
  type DesiredPool,
  DesiredPoolSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostStep,
} from "../types";
import { CreatedFleet } from "./created-fleet";
import { NODE_IMAGE, posix, WEB, workersOf } from "./fleet";
import type { ShellResult } from "./shell-harness";

const CTRL = "/srv/apps/shop/.controllers";
const SECRETS = "/etc/opscrew/controllers/shop";
const FIRST_BOOT = "#cloud-config\n";
/** The pool's own id. */
export const POOL_ID = "0a1b2c3d4e5f";
/** A server's first boot at the provider, and from then on until its copy command answers. */
const RUNS_AFTER_SEC = 25;
const ANSWERS_AFTER_SEC = 50;

/** What the fake provider has, in `state/cloud.json`. */
interface Cloud {
  ids: number;
  servers: { id: number; name: string; labels: Record<string, string>; created: number }[];
  ips: { id: number; name: string; labels: Record<string, string>; assignee: number | null }[];
  /** Its answer to every request of that method, instead of doing it. */
  refuses: Record<string, { status: number; code: string; message: string }>;
  /** Every create of a server gets no answer, and the server is there so many seconds later. */
  late?: number;
  coming: { at: number; made: Cloud["servers"][number] }[];
  /** Seconds from a create to a server that runs. */
  runsAfter: number;
  answersAfter: number;
  /** What an hour of a server costs there now, when it isn't the approved price. */
  price?: string;
  /** Each created server's folder here, by its name in the pool. */
  roots: Record<string, string>;
}

/** Hetzner's API as far as the program uses it, with the clock of the tests. */
const FAKE_HCLOUD = `import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
globalThis.setTimeout = (run) => { queueMicrotask(run); return { unref() {} }; };
const S = @@STATE@@;
const now = () => Number(readFileSync(S + "/now", "utf8"));
const iso = (at) => new Date(at * 1000).toISOString();
const log = (line) => appendFileSync(S + "/../calls.log", line + "\\n");
const server = (cloud, s) => ({
  id: s.id, name: s.name, labels: s.labels, created: iso(s.created),
  status: now() - s.created >= cloud.runsAfter ? "running" : "initializing",
  server_type: { name: "cpx22" }, location: { name: "nbg1" }, public_net: { ipv4: { ip: "192.0.2.7" } },
});
const address = (ip) => ({ id: ip.id, name: ip.name, labels: ip.labels, location: { name: "nbg1" }, assignee_id: ip.assignee });
const list = (key, items) => [200, { [key]: items, meta: { pagination: { next_page: null, total_entries: items.length } } }];
const price = (net) => [{ location: "nbg1", price_hourly: { net } }];
/** A new server has nothing of the one that had its name before. */
const fresh = (root) => {
  for (const path of ["/state/up", "/state/runs-with", "@@RUN@@", "/srv/apps/shop"]) rmSync(root + path, { recursive: true, force: true });
  mkdirSync(root + "@@RUN@@", { recursive: true });
  mkdirSync(root + "/srv/apps/shop", { recursive: true });
  writeFileSync(root + "/state/images", "");
};
const arrive = (cloud, made) => {
  const copy = made.labels["opscrew-copy"];
  cloud.servers.push(made);
  fresh(cloud.roots[copy]);
  writeFileSync(S + "/up-from-" + copy, String(now() + cloud.answersAfter));
  log("cloud: made " + copy);
};
function reply(cloud, method, path, body) {
  for (const { at, made } of cloud.coming) if (now() >= at) arrive(cloud, made);
  cloud.coming = cloud.coming.filter(({ at }) => now() < at);
  const no = cloud.refuses[method];
  if (no !== undefined) return [no.status, { error: { code: no.code, message: no.message } }];
  const [kind, id] = path.split("/");
  if (kind === "pricing") {
    return [200, { pricing: { currency: "EUR", server_types: [{ name: "cpx22", prices: price(cloud.price ?? "0.0128") }], primary_ips: [{ type: "ipv4", prices: price("0.0008") }] } }];
  }
  if (method === "GET") return kind === "servers" ? list("servers", cloud.servers.map((s) => server(cloud, s))) : list("primary_ips", cloud.ips.map(address));
  if (method === "POST") {
    const there = kind === "primary_ips" ? cloud.ips : cloud.servers;
    if (there.some((one) => one.name === body.name)) return [409, { error: { code: "uniqueness_error", message: "name is already used" } }];
    cloud.ids += 1;
    if (kind === "primary_ips") {
      cloud.ips.push({ id: cloud.ids, name: body.name, labels: body.labels, assignee: null });
      return [201, { primary_ip: address(cloud.ips.at(-1)) }];
    }
    const made = { id: cloud.ids, name: body.name, labels: body.labels, created: now() };
    if (cloud.late !== undefined) {
      cloud.coming.push({ at: now() + cloud.late, made });
      return [504, { error: { code: "timeout", message: "no answer in time" } }];
    }
    for (const ip of cloud.ips) if (ip.id === body.public_net.ipv4) ip.assignee = made.id;
    arrive(cloud, made);
    return [201, { server: server(cloud, made) }];
  }
  if (kind === "servers") {
    const gone = cloud.servers.find((s) => s.id === Number(id));
    if (gone === undefined) return [404, { error: { code: "not_found", message: "not found" } }];
    cloud.servers = cloud.servers.filter((s) => s !== gone);
    cloud.ips = cloud.ips.filter((ip) => ip.assignee !== gone.id);
    rmSync(S + "/up-from-" + gone.labels["opscrew-copy"], { force: true });
    log("cloud: deleted " + gone.labels["opscrew-copy"]);
    return [200, {}];
  }
  cloud.ips = cloud.ips.filter((ip) => ip.id !== Number(id));
  return [204];
}
globalThis.fetch = async (input, init = {}) => {
  const cloud = JSON.parse(readFileSync(S + "/cloud.json", "utf8"));
  const [status, body] = reply(cloud, init.method ?? "GET", new URL(String(input)).pathname.replace("/v1/", ""), init.body ? JSON.parse(init.body) : {});
  writeFileSync(S + "/cloud.json", JSON.stringify(cloud));
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", date: new Date(now() * 1000).toUTCString() } });
};
`;

export class OnDemandApp {
  readonly fleet: CreatedFleet;
  readonly desired: DesiredAutoscale & { pool: DesiredPool };
  private readonly token = fakeSecret("hcloud-token");

  /** Slots by name, as `<service>` each: `web-8: "app"`, `job-8: "mailer"`. */
  constructor(slots: Record<string, string>) {
    this.fleet = new CreatedFleet(slots);
    const { app, servers } = this.fleet;
    const all = Object.values(servers).map(({ slot }) => slot);
    this.desired = desiredOf(all);
    const { pool } = this.desired;
    const recipe = poolRecipeText("shop", "prod", pool);

    const start = Math.floor(Date.now() / 1000);
    app.write("/state/now", `${start}\n`);
    app.write("/proc/sys/kernel/random/boot_id", `${BOOT}\n`);
    app.write(POOL_CONTROLLER_SCRIPT, app.rooted(renderPoolScript()));
    app.write(POOL_CONTROLLER_PROGRAM, POOL_SCRIPT);
    app.write(poolRecipePath("shop"), recipe);
    app.write(poolDropInPath("shop"), "[Service]\n");
    app.write(`${CTRL}/pool.lock`, "");
    app.write(`${CTRL}/pool.slots`, newPoolSlots(BOOT));
    for (const name of ["pool.wanted", "active-copies"]) {
      rmSync(app.native(`${CTRL}/${name}`), { force: true });
    }
    app.write(
      `${SECRETS}/controller-token`,
      `{"OPSCREW_CONTROLLER_HCLOUD_TOKEN":"${this.token}"}\n`,
    );
    for (const { name } of all) app.write(`${SECRETS}/first-boot-${name}`, FIRST_BOOT);
    this.cloud = {
      ids: 100,
      servers: [],
      ips: [],
      refuses: {},
      coming: [],
      runsAfter: RUNS_AFTER_SEC,
      answersAfter: ANSWERS_AFTER_SEC,
      roots: Object.fromEntries(
        Object.entries(servers).map(([name, { h }]) => [name, h.dir.replaceAll("\\", "/")]),
      ),
    };
    app.write(
      "/state/hcloud.mjs",
      FAKE_HCLOUD.replace(
        "@@STATE@@",
        JSON.stringify(app.native("/state").replaceAll("\\", "/")),
      ).replaceAll("@@RUN@@", CREATED_RUN_DIR),
    );
    // A server that isn't there, or that still starts, answers nobody.
    this.stub(
      "ssh",
      `for a do case "$a" in deploy@*) to=\${a#deploy@} ;; UserKnownHostsFile=*) hosts=\${a#*=} ;; esac; cmd="$a"; done
case "$to" in
${Object.values(servers)
  .map(({ slot, h }) => `  ${slot.address}) name=${slot.name} service=${slot.service} root='${h.root}' ;;`)
  .join("\n")}
  *) exit 9 ;;
esac
from=$(cat "$S/up-from-$name" 2>/dev/null) || exit 255
if [ "$(cat "$S/now")" -lt "$from" ] || [ -f "$S/silent-$name" ]; then exit 255; fi
set -- $cmd
echo "$name $1\${4:+ $4}" >> '${app.root}/calls.log'
echo "key of $name" > "$hosts"
PATH="$root/bin:/usr/bin:/bin" SSH_ORIGINAL_COMMAND="$cmd" exec sh "$root${CREATED_COPY_SCRIPT}" shop "$service"`,
    );
    this.stub(
      "date",
      `case "$*" in *'Z %s') echo "2026-12-24T10:00:00Z $(cat "$S/now")" ;; *'%H:%M UTC') echo "11:59 UTC" ;; *) cat "$S/now" ;; esac`,
    );
    this.stub(
      "sleep",
      `${CUT}cut
echo $(($(cat "$S/now") + $1)) > "$S/now.new"; mv "$S/now.new" "$S/now"; cut`,
    );
    this.stub("chown", ":");
    this.stub("id", ":");
    this.stub("runuser", `${CUT}cut; shift 3; code=0; "$@" || code=$?; cut; exit "$code"`);
    this.stub(
      "curl",
      `${CUT}cut; for a do last=$a; done
echo "curl $last" >> '${app.root}/calls.log'
[ ! -f "$S/unhealthy" ]; code=$?; cut; exit "$code"`,
    );
    // Only the rehearsal's own process holds its mark, for as long as it runs.
    this.stub(
      "flock",
      `case "$*" in
  "-n 6")
    if [ "\${IN_POOL:-}" = 1 ]; then ! kill -0 "$(cat "$S/held" 2>/dev/null || echo 999999999)" 2>/dev/null; exit; fi
    [ ! -f "$S/locked-6" ] || exit 1
    echo "$PPID" > "$S/held" ;;
  "-w 240 9")
    n=$(($(cat "$S/locks" 2>/dev/null || echo 0) + 1)); echo "$n" > "$S/locks"
    if [ -f "$S/on-lock-$n.sh" ]; then sh "$S/on-lock-$n.sh"; fi
    [ ! -f "$S/locked-9" ] ;;
  *) for a do fd=$a; done; [ ! -f "$S/locked-$fd" ] ;;
esac`,
    );
    this.stub(
      "docker",
      `case "$1" in
  tag) echo "$2 $3" > "$S/tag" ;;
  save) [ -f "$S/tag" ] && echo "image $2" ;;
  rmi) rm -f "$S/tag" ;;
  run) exec '${posix(process.execPath)}' --import '${pathToFileURL(app.native("/state/hcloud.mjs")).href}' '${app.native(POOL_CONTROLLER_PROGRAM).replaceAll("\\", "/")}' ;;
esac`,
    );
    this.stub(
      "systemctl",
      `${CUT}case "$*" in
  "start opscrew-pool@shop.service")
    cut
    if [ ! -f "$S/no-program" ]; then
      IN_POOL=1 INVOCATION_ID=run OPSCREW_APP=shop OPSCREW_NODE_IMAGE='${NODE_IMAGE}' \\
        OPSCREW_RECIPE_SHA256=${sha256Hex(recipe)} OPSCREW_POOL_PROGRAM_SHA256=${POOL_SHA256} \\
        CREDENTIALS_DIRECTORY='${app.root}${SECRETS}' sh '${app.root}${POOL_CONTROLLER_SCRIPT}' || true
    fi
    cut ;;
  "is-active --quiet opscrew-autoscale@shop.timer") [ -f "$S/scaling" ] ;;
  "is-enabled --quiet opscrew-autoscale@shop.timer") [ -f "$S/scaling-enabled" ] ;;
  is-*) exit 1 ;;
  "stop opscrew-autoscale@shop.timer") rm -f "$S/scaling"; echo "scaling: stops" >> '${app.root}/calls.log' ;;
  "start opscrew-autoscale@shop.timer") : > "$S/scaling"; echo "scaling: goes on" >> '${app.root}/calls.log' ;;
esac`,
    );
  }

  dispose(): void {
    this.fleet.dispose();
  }
  private stub(name: string, body: string): void {
    this.fleet.app.stub(name, body, { log: false });
  }

  get cloud(): Cloud {
    return JSON.parse(this.fleet.app.read("/state/cloud.json") ?? "") as Cloud;
  }
  set cloud(cloud: Cloud) {
    this.fleet.app.write("/state/cloud.json", JSON.stringify(cloud));
  }
  /** What the provider has of the pool: servers and addresses, by name. */
  get left(): string[] {
    return [...this.cloud.servers, ...this.cloud.ips].map((item) => item.name);
  }
  /**
   * A server with its address that this `app` never made, in the pool's project. With the pool's id it is
   * from before `app` was made anew. Without, it is another project's of the user, with an app of the same
   * name and environment, so the same names and labels.
   */
  add(name: string, id: number, { poolId, called = `shop-${name}` }: { poolId?: string | undefined; called?: string } = {}): void {
    const labels = {
      "managed-by": "opscrew",
      "opscrew-pool": "shop",
      "opscrew-environment": "prod",
      "opscrew-copy": name,
      ...(poolId === undefined ? {} : { "opscrew-pool-id": poolId }),
    };
    const { servers, ips, ...cloud } = this.cloud;
    this.cloud = {
      ...cloud,
      servers: [...servers, { id, name: called, labels, created: this.now - 600 }],
      ips: [...ips, { id: id + 1, name: called, labels, assignee: id }],
    };
  }
  /** The provider refuses every request of a method from now on, or none any more. */
  refuse(method: "GET" | "POST" | "DELETE", code?: string, message = ""): void {
    const { refuses, ...cloud } = this.cloud;
    const { [method]: _, ...others } = refuses;
    this.cloud = {
      ...cloud,
      refuses: code === undefined ? others : { ...others, [method]: { status: 403, code, message } },
    };
  }

  /** A mark of the tests' own in `state`. */
  mark(name: string, yes = true, text = ""): void {
    const { app } = this.fleet;
    if (yes) app.write(`/state/${name}`, text);
    else rmSync(app.native(`/state/${name}`), { force: true });
  }
  get now(): number {
    return Number(this.fleet.app.read("/state/now"));
  }
  pass(seconds: number): void {
    this.fleet.app.write("/state/now", `${this.now + seconds}\n`);
  }
  file(name: string): string | undefined {
    return this.fleet.file(name);
  }
  put(name: string, text: string): void {
    this.fleet.app.write(`${CTRL}/${name}`, text);
  }
  /** The state of a server in `pool.slots`. */
  state(name: string): string | undefined {
    const line = this.file("pool.slots")?.split("\n").find((l) => l.startsWith(`${name} `));
    return line?.split(" ")[1];
  }
  get rehearsed(): string | undefined {
    return this.fleet.app.read(`${SECRETS}/rehearsed`);
  }

  /** One script of a step, as `applyHostPlan` sends it. */
  run(step: HostStep, which: "check" | "apply" | "verify" = "apply"): ShellResult {
    return this.fleet.app.run(scriptsOf(step)[which]);
  }
  /** The run is killed at its `at`-th step: right before or after one that takes time. */
  cut(step: HostStep, at: number): boolean {
    this.mark("steps", false);
    this.mark("cut", true, `${at}`);
    const { status } = this.run(step);
    const was = !this.fleet.app.exists("/state/cut");
    this.mark("cut", false);
    return was && status !== 0;
  }
  /**
   * The step while the connection to `app` is lost after the first line it says: nobody reads what comes
   * then, and its shell gets a hang-up at each step that takes time. What was read, and how it ended.
   */
  lost(step: HostStep): { said: string; status: string | undefined } {
    const { app } = this.fleet;
    app.write("/lost.sh", app.rooted(scriptsOf(step).apply));
    this.mark("hang-up");
    const { stdout } = spawnSync(
      "sh",
      ["-c", '{ sh "$1/lost.sh" < /dev/null; echo "$?" > "$1/state/ended"; } 2>&1 | head -n 1', "_", app.root],
      { cwd: app.native("/work"), encoding: "utf8" },
    );
    this.mark("hang-up", false);
    return { said: stdout, status: app.read("/state/ended")?.trim() };
  }
  /** What `app` does by itself: the timer of the program, every minute. */
  minutes(count: number): void {
    for (let i = 0; i < count; i += 1) {
      this.pass(60);
      const { root } = this.fleet.app;
      const res = spawnSync(
        "sh",
        ["-c", 'PATH="$1/bin:/usr/bin:/bin"; export PATH; systemctl start opscrew-pool@shop.service', "_", root],
        { encoding: "utf8" },
      );
      if (res.stderr !== "") throw new Error(res.stderr);
    }
  }
  /** What an inspection reads now. */
  get facts(): AutoscaleFacts | undefined {
    const { app } = this.fleet;
    return parseAutoscaleFacts(app.run(`PATH=${SYSTEM_PATH}\n${AUTOSCALE_INSPECT_SNIPPET}`).stdout.replaceAll(app.root, ""));
  }
  /** The calls of `run`, without the looks that change nothing. */
  calls(run: () => unknown): string[] {
    return this.fleet.calls(run).filter((call) => !call.endsWith(" about"));
  }
}

const scriptsOf = (step: HostStep) =>
  stepScripts(
    { schemaVersion: HOST_PLAN_SCHEMA_VERSION, purpose: "setup", app: "shop", findings: [], steps: [step] },
    step,
  );

const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Kills the step that runs, at the count in `state/cut`, or hangs up on it each time. */
const CUT = `cut() {
  if [ -f "$S/hang-up" ] && [ -f "$S/held" ]; then kill -HUP "$(cat "$S/held")" 2>/dev/null || true; fi
  [ -f "$S/cut" ] && [ -f "$S/held" ] || return 0
  n=$(($(cat "$S/steps" 2>/dev/null || echo 0) + 1)); echo "$n" > "$S/steps"
  if [ "$n" = "$(cat "$S/cut")" ]; then rm -f "$S/cut"; kill -9 "$(cat "$S/held")"; exit 1; fi
}
`;

/** A pool of these servers at Hetzner, for the web copies and one worker of a plan. */
export function desiredOf(
  servers: readonly { name: string; address: string; service: string }[],
): DesiredAutoscale & { pool: DesiredPool } {
  const pool = DesiredPoolSchema.parse({
    poolId: POOL_ID,
    provider: "hetzner",
    location: "nbg1",
    startedHours: true,
    apiPrices: true,
    slots: servers.map(({ name }) => ({
      name,
      serverType: "cpx22",
      hourlyPrice: { amount: 0.0136, currency: "EUR" },
    })),
    created: {
      interface: "wg-opscrew4",
      firstBoot: FIRST_BOOT,
      servers: servers.map(({ name, address, service }) => ({ name, address, service })),
    },
  });
  const web = servers.filter(({ service }) => service === "app");
  const jobs = servers.filter(({ service }) => service !== "app");
  const workers =
    jobs.length === 0
      ? {}
      : { workers: workersOf([{ worker: jobs[0]?.service ?? "", copies: jobs.map((j) => j.name) }]) };
  const { environment, copyKeySha256, nodeImage } = WEB;
  const desired =
    web.length === 0
      ? { environment, copyKeySha256, nodeImage }
      : {
          ...WEB,
          poolMode: "on-demand",
          billing: "per-copy",
          statelessCopies: web.map(({ name }) => name),
          maxCopies: web.length + 1,
          monthlyBudgetCap: { amount: 90, currency: "EUR" },
          pricing: {
            billing: "per-copy",
            provider: "hetzner",
            serverType: "cpx22",
            unitMonthlyCost: 10,
            fixedMonthlyCost: 30,
            currency: "EUR",
            asOf: "2026-12-23",
          },
          copies: web.map(({ name, address }) => ({ name, address, sshPort: 22 })),
        };
  return { ...DesiredAutoscaleSchema.parse({ ...desired, ...workers, pool }), pool };
}
