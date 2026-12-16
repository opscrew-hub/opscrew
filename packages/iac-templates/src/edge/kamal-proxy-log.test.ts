import { randomBytes } from "node:crypto";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderCompose, renderServerCompose } from "../runtime";
import { APP_KAMAL_PROXY_SERVICE, kamalProxyBase, renderEdgeCompose } from "./index";

type Services = Record<string, Record<string, unknown>>;

const services = (content: string) => (parse(content) as { services: Services }).services;

/** A plan whose web process also runs on the extra server `web-2` (a copy behind its own proxy). */
function copyPlan() {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    servers: [{ name: "web-2", target: { provider: "own", mode: "vps-compose", arch: "amd64" } }],
    scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
    network: {
      range: "10.200.4.0/24",
      members: ["app", "web-2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: randomBytes(32).toString("base64"),
      })),
    },
  });
}

/** Every kamal-proxy service OpsCrew renders: the edge's, the app's and a copy's. */
function kamalProxies(): [string, Record<string, unknown>][] {
  const plan = copyPlan();
  return [
    ["edge", services(renderEdgeCompose(plan).content)["kamal-proxy"] ?? {}],
    ["app", services(renderCompose(plan).content)[APP_KAMAL_PROXY_SERVICE] ?? {}],
    ["copy", services(renderServerCompose(plan, "web-2").content)[APP_KAMAL_PROXY_SERVICE] ?? {}],
  ];
}

/** The sed program of the entrypoint's script, as Compose hands it to the container. */
function sedProgram(): { pattern: string; replacement: string; flags: string } {
  const script = (kamalProxyBase().entrypoint[2] ?? "").replaceAll("$$", "$");
  const program = script.match(/sed -E '([^']*)'/)?.[1] ?? "";
  const [, pattern = "", replacement = "", flags = ""] =
    program.match(/^s\/([^/]*)\/([^/]*)\/(g?)$/) ?? [];
  return { pattern, replacement, flags };
}

/** What sed does with each line: the ERE is the same in JavaScript (no line holds a newline). */
function filtered(line: string): string {
  const { pattern, replacement, flags } = sedProgram();
  return line.replace(new RegExp(pattern, flags), replacement);
}

/**
 * A kamal-proxy request line, as the JSON log handler of v0.10.2 to v0.10.4 writes it: `query`
 * (JSON-encoded) is its last field.
 */
function requestLine(query: string, fields: Record<string, string> = {}): string {
  return JSON.stringify({
    time: "2026-12-12T10:00:00.000Z",
    level: "INFO",
    msg: "Request",
    path: "/",
    request_id: "a1b2",
    status: 200,
    user_agent: "curl/8",
    ...fields,
    query,
  });
}

describe("every kamal-proxy service", () => {
  it("runs the pinned image through the same log filter, with no command", () => {
    const base = kamalProxyBase();
    for (const [where, service] of kamalProxies()) {
      expect(service.image, where).toBe(IMAGES.kamalProxy.ref);
      expect(service.restart, where).toBe("unless-stopped");
      expect(service.entrypoint, where).toEqual(base.entrypoint);
      expect(service, where).not.toHaveProperty("command");
      expect(Object.keys(service).slice(0, 3), where).toEqual(["image", "restart", "entrypoint"]);
    }
  });

  it("starts kamal-proxy last, in place of the shell, writing into sed through a FIFO", () => {
    const [shell, flag, script = ""] = kamalProxyBase().entrypoint;
    expect([shell, flag]).toEqual(["/bin/sh", "-c"]);
    const lines = script.split("\n");
    expect(lines.at(-1)).toBe('exec kamal-proxy run > "$$fifo"');
    expect(script).toContain('mkfifo -m 600 "$$fifo" || exit 1');
    expect(script).toContain("LC_ALL=C stdbuf -oL sed -E ");
    expect(script).not.toMatch(/sed -u|awk/);
  });

  it("gets a fresh entrypoint array each time, so the YAML has no anchors", () => {
    expect(kamalProxyBase().entrypoint).not.toBe(kamalProxyBase().entrypoint);
    const plan = copyPlan();
    for (const { content } of [
      renderEdgeCompose(plan),
      renderCompose(plan),
      renderServerCompose(plan, "web-2"),
    ]) {
      expect(content).toContain("    entrypoint:\n      - /bin/sh\n");
      expect(content).not.toMatch(/entrypoint: [&*]/);
    }
  });
});

describe("the kamal-proxy log filter", () => {
  it.each([
    ["a plain query", "token=abc123&next=/"],
    ["quotes", 'a="b"&c="d"'],
    ["backslashes", "path=C:\\Users\\x\\"],
    ["a forged closing quote", 'x=\\",\\"status\\":200'],
    ["a long query", `t=${"z".repeat(100_000)}`],
    ["a long run of backslashes", "\\".repeat(100_000)],
    ["a long run of quotes", '"'.repeat(100_000)],
  ])("replaces the query of a request line: %s", (_name, query) => {
    const line = requestLine(query);
    const out = filtered(line);
    expect(out).toBe(requestLine("<opscrew:query>"));
    expect(JSON.parse(out)).toMatchObject({ status: 200, path: "/", user_agent: "curl/8" });
  });

  it("replaces a query whose ampersands Go's JSON writes as \\u0026", () => {
    const line = requestLine("a=1&b=2").replaceAll("&", "\\u0026");
    expect(line).toContain('"query":"a=1\\u0026b=2"');
    expect(filtered(line)).toBe(requestLine("<opscrew:query>"));
  });

  it("masks a line cut short inside the query to its end, also right after a backslash", () => {
    const whole = requestLine("t=abc\\def");
    const start = whole.indexOf('"query":"') + '"query":"'.length;
    for (const end of [start + 3, whole.indexOf("\\\\") + 1, whole.length - 2]) {
      expect(filtered(whole.slice(0, end))).toBe(requestLine("<opscrew:query>"));
    }
  });

  it("masks everything after the query, should a later kamal-proxy add a field there", () => {
    const line = `${requestLine("t=abc").slice(0, -1)},"later":"x"}`;
    expect(filtered(line)).toBe(requestLine("<opscrew:query>"));
  });

  it("keeps an empty query as it is", () => {
    const line = requestLine("");
    expect(filtered(line)).toBe(line);
  });

  it("matches no query field forged inside the path or the user agent", () => {
    const forged = '"query":"forged"';
    const line = requestLine("", { path: `/x${forged}`, user_agent: `ua ${forged}` });
    expect(line).toContain('\\"query\\":\\"forged\\"');
    expect(filtered(line)).toBe(line);
  });

  it("leaves lines without a query alone", () => {
    const line = JSON.stringify({ level: "INFO", msg: "Server started", http: 80 });
    expect(filtered(line)).toBe(line);
  });
});
