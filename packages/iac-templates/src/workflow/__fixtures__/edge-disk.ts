// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/** The start script's edge step on its own, with the files it finds (#789). */
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { testPlan } from "../../__fixtures__/plans";
import { EDGE_PROXIES, EDGE_PROXY_KEY, EDGE_VERSION_KEY, type EdgeProxy } from "../../edge";
import { EDGE_FUNCTION, type EdgeFiles, SCRIPT_ROOTS, switchCommands } from "../switch";
import { write } from "./sh";

export interface EdgeCase {
  name: string;
  proxy: EdgeProxy;
  /** The proxy the server runs before the deploy. */
  from: EdgeProxy;
  files: EdgeFiles;
}

const certbot = { hosts: ["shop.example.com"], email: "ops@example.com" };

export const EDGE_CASES: readonly EdgeCase[] = [
  { name: "caddy", proxy: "caddy", from: "caddy", files: { originTls: true, additions: true } },
  {
    name: "nginx-after-caddy",
    proxy: "nginx",
    from: "caddy",
    files: { originTls: true, additions: true },
  },
  {
    name: "openlitespeed",
    proxy: "openlitespeed",
    from: "openlitespeed",
    files: { originTls: false, additions: false, certbot },
  },
];

function planOn(edge: EdgeProxy): DeployPlan {
  const plan = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, edge } });
}

/** The real edge step of the app `shop`, as a script that runs it alone; Docker is the caller's. */
export function edgeStep(one: EdgeCase): string[] {
  const lines = switchCommands(planOn(one.proxy), [], one.files);
  const from = lines.indexOf("install_edge() {");
  const to = lines.indexOf("}", from);
  if (from < 0 || to < 0) throw new Error("The start script has no edge step.");
  return [
    "set -eu",
    ...SCRIPT_ROOTS,
    'cd "$APPS_DIR/shop"',
    EDGE_FUNCTION,
    "public_network() { :; }",
    "public_network_check() { :; }",
    ...lines.slice(from, to + 1),
    "install_edge",
  ];
}

const text = (version: string, name: string, kib: number) =>
  `# ${version} ${name}\n`.repeat(Math.ceil((kib * 1024) / (4 + version.length + name.length)));
const compose = (version: string, proxy: EdgeProxy, number: number, kib: number) =>
  `${EDGE_VERSION_KEY}: ${number}\n${EDGE_PROXY_KEY}: ${proxy}\n${text(version, "compose", kib)}`;

/**
 * Writes `<dir>/edge` and `<dir>/apps/shop` as the upload left them: the server's earlier files
 * (`old`), and the new ones (`new`), larger.
 */
export function writeEdgeCase(dir: string, one: EdgeCase): void {
  const edge = join(dir, "edge");
  const app = join(dir, "apps/shop");
  const siteFiles = (proxy: EdgeProxy) =>
    proxy === "openlitespeed" ? ["vhconf", "vhost", "map"] : [EDGE_PROXIES[proxy].site];
  write(join(edge, "compose.yaml"), compose("old", one.from, 1, 1));
  for (const ext of siteFiles(one.from)) {
    write(join(edge, `sites/shop.${ext}`), text("old", ext, 1));
  }
  write(join(app, "edge/compose.yaml"), compose("new", one.proxy, 2, 12));
  for (const ext of siteFiles(one.proxy)) {
    write(join(app, `edge/sites/shop.${ext}`), text("new", ext, 12));
    write(join(app, `edge/sites/shop.http.${ext}`), text("new", `http.${ext}`, 12));
  }
  if (one.files.additions) {
    write(join(edge, "sites/shop.additions"), text("old", "additions", 1));
    write(join(app, `additions.${one.proxy}`), text("new", "additions", 12));
  }
  if (one.files.originTls) {
    for (const file of ["origin.pem", "origin.key", "pull.pem"]) {
      write(join(edge, `tls/shop/${file}`), text("old", file, 1));
      if (file !== "pull.pem") write(join(edge, `tls/shop/${file}.new`), text("new", file, 2));
    }
    write(join(app, "edge/tls/pull.pem"), text("new", "pull.pem", 2));
  }
}
