/**
 * A request body and an answer larger than the edge's memory limit, through Nginx and OpenLiteSpeed
 * as a Swarm runs them, from a visitor who isn't signed in: the edge stays up and another connection
 * goes on. The rendered services, as plain containers with the same limit and folders in memory. Runs
 * only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type RenderedSwarmEdge, renderSwarmNginxEdge, renderSwarmOpenLiteSpeedEdge } from "./edge";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping large bodies through a Swarm's edge: ${reason}`);

const MB = 1024 * 1024;
const HOST = "shop.example.com";

/** Counts a body it reads, streams `/ticks` for as long as asked, and answers `/big` with a large one. */
const APP = `
const { createServer } = require("node:http");
const chunk = Buffer.alloc(65536, "a");
createServer((req, res) => {
  if (req.url === "/ticks") {
    const timer = setInterval(() => res.write("tick\\n"), 200);
    res.on("close", () => clearInterval(timer));
    return;
  }
  if (req.url === "/big") {
    let left = Number(process.env.SIZE);
    const more = () => { while (left > 0) { left -= chunk.length; if (!res.write(chunk)) return res.once("drain", more); } res.end(); };
    return more();
  }
  let got = 0;
  req.on("data", (data) => { got += data.length; });
  req.on("end", () => res.end(String(got)));
}).listen(3000);
`;

/** One visitor: a stream kept open, a large upload beside it, then an answer it is slow to read. */
const VISITOR = `
const { request } = require("node:http");
const [host, port, size] = [process.env.EDGE, Number(process.env.PORT), Number(process.env.SIZE)];
const open = (path, options = {}) => request({ host, port, path, agent: false, ...options, headers: { Host: "${HOST}", ...options.headers } });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const said = { up: false, uploaded: "", ticks: [], cut: false };
const ready = () => new Promise((done) => {
  const req = open("/"); req.on("response", (res) => { res.resume(); done(res.statusCode === 200); }); req.on("error", () => done(false)); req.end();
});
(async () => {
  for (let i = 0; i < 60 && !said.up; i++) { said.up = await ready(); if (!said.up) await wait(1000); }
  let ticks = 0;
  let ended = false;
  const stream = open("/ticks");
  stream.on("response", (res) => { res.on("data", () => { ticks++; }); res.on("close", () => { if (!ended) said.cut = true; }); });
  stream.on("error", () => { said.cut = true; });
  stream.end();
  await wait(2000);
  said.ticks.push(ticks);
  said.uploaded = await new Promise((done) => {
    const req = open("/upload", { method: "POST", headers: { "Content-Length": size } });
    req.on("response", (res) => { let text = res.statusCode + " "; res.on("data", (data) => { text += data; }); res.on("end", () => done(text)); });
    req.on("error", (error) => done(error.code));
    const chunk = Buffer.alloc(65536, "a");
    let left = size;
    const more = () => { while (left > 0) { left -= chunk.length; if (!req.write(chunk)) return req.once("drain", more); } req.end(); };
    more();
  });
  await wait(1000);
  said.ticks.push(ticks);
  const big = open("/big");
  big.on("response", (res) => res.pause());
  big.on("error", () => {});
  big.end();
  await wait(10000);
  big.destroy();
  said.ticks.push(ticks);
  ended = true;
  console.log(JSON.stringify(said));
  process.exit(0);
})();
`;

describe.skipIf(Boolean(reason)).each([
  ["nginx", renderSwarmNginxEdge, 8080],
  ["openlitespeed", renderSwarmOpenLiteSpeedEdge, 80],
] as const)("a body larger than the memory limit of %s on a Swarm", (edge, render, port) => {
  const id = `opscrew-test-bodies-${edge}-${process.pid}-${Date.now()}`;
  const names: string[] = [];
  let work = "";
  const docker = (args: string[]) => {
    const run = spawnSync("docker", args, { encoding: "utf8", timeout: 400_000 });
    expect(run.status, `docker ${args.slice(0, 4).join(" ")}\n${run.stdout}${run.stderr}`).toBe(0);
    return run.stdout.trim();
  };
  afterEach(() => {
    for (const name of names) spawnSync("docker", ["rm", "-f", "-v", name]);
    spawnSync("docker", ["network", "rm", id]);
    if (work) rmSync(work, { recursive: true, force: true });
  }, 120_000);

  it("the edge stays up, and another connection goes on", () => {
    const base = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, maxBodyMb: 2048 },
      target: { ...base.target, swarm: true, edge },
    });
    const rendered: RenderedSwarmEdge = render(plan, testContext(), {
      web: { mode: "proxy", port: 8080 },
      appPort: 3000,
      versionVolume: `${id}-version`,
    });
    const size = Math.max(300, 2 * rendered.memoryMb) * MB;
    work = mkdtempSync(join(tmpdir(), "opscrew-edge-bodies-"));
    mkdirSync(join(work, "etc"));
    for (const [name, text] of rendered.configs) writeFileSync(join(work, "etc", name), text);
    docker(["network", "create", id]);
    const start = (name: string, args: string[]) => {
      names.push(`${id}-${name}`);
      docker(["run", "-d", "--name", `${id}-${name}`, "--network", id, ...args]);
    };
    /** `service` as the Swarm runs it: its limit, its folders in memory, its own start script. */
    const run = (name: string, service: Record<string, unknown>, memoryMb: number) => {
      const configs = service.configs as { source: string; target: string }[];
      const volumes = (service.volumes ?? []) as (string | { type: string; target: string })[];
      const [entrypoint = "", ...rest] = (service.entrypoint as string[]).map((word) =>
        word.replaceAll("$$", "$"),
      );
      start(name, [
        ...["--network-alias", name, "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`],
        ...(service.init === true ? ["--init"] : []),
        ...(service.read_only === true ? ["--read-only"] : []),
        ...["--cap-drop", "ALL"],
        ...((service.cap_add ?? []) as string[]).flatMap((one) => ["--cap-add", one]),
        ...volumes.flatMap((one) => (typeof one === "string" ? [] : ["--tmpfs", one.target])),
        ...configs.flatMap(({ source, target }) => [
          "-v",
          `${join(work, "etc", source)}:${target}:ro`,
        ]),
        ...["--entrypoint", entrypoint, service.image as string, ...rest],
      ]);
    };
    start("app", [
      ...["--network-alias", "app", "-e", `SIZE=${size}`],
      ...[IMAGES.nodeAlpine.ref, "node", "-e", APP],
    ]);
    const { relay } = rendered;
    if (relay !== undefined) run(relay.name, relay.service, relay.memoryMb);
    run(edge, rendered.service, rendered.memoryMb);

    const text = docker([
      ...["run", "--rm", "--network", id, "-e", `EDGE=${edge}`, "-e", `PORT=${port}`],
      ...["-e", `SIZE=${size}`, IMAGES.nodeAlpine.ref, "node", "-e", VISITOR],
    ]);
    const state = docker([
      ...["inspect", "--format"],
      "{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}}",
      `${id}-${edge}`,
    ]);
    console.info(
      `[edge bodies] ${edge}, ${rendered.memoryMb} MB, ${size / MB} MB: ${text} ${state}`,
    );
    expect(state).toBe("true false 0");
    const said = JSON.parse(text) as { uploaded: string; ticks: number[]; cut: boolean };
    expect(said).toMatchObject({ up: true, uploaded: `200 ${size}`, cut: false });
    const [before = 0, after = 0, last = 0] = said.ticks;
    expect(before).toBeGreaterThan(0);
    expect(after).toBeGreaterThan(before);
    expect(last).toBeGreaterThan(after);
  }, 600_000);
});
