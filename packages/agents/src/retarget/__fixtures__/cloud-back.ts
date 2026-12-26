/**
 * A move from a cloud back to a server for the journey tests (feature 104): an app that OpsCrew moved
 * to the fake cloud of `cloud.ts` and finished there, with the fakes turned round. From then on the
 * new server is the side the ordinary move's fakes play, and the cloud keeps the app's usual files.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FakeContainer, FakeRun } from "@opscrew/connector-docker/testing";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import type { IacEngine, ManagedCloudFileStore, ManagedCloudFileVersion } from "@opscrew/contracts";
import { IMAGES } from "@opscrew/iac-templates";
import { OpsCrewError, tfstateFile } from "@opscrew/core";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { expect } from "vitest";
import { APP, cliAnswer, DOMAIN, deployedResources, ScriptedDestroyEngine } from "../../testing";
import { movingDeps } from "../managed-side";
import { run } from "./assert";
import { type CloudHarnessOptions, cloudHarness, finish, planOf, toSwitch } from "./cloud";

export interface BackHarnessOptions extends Pick<CloudHarnessOptions, "cloud" | "kind" | "postgres"> {
  dns?: "cloudflare" | "other";
  release?: boolean;
  interactive?: boolean;
  /** The app's files in its bucket at the cloud: their content by name. */
  files?: Record<string, string>;
  /** The app has the worker `mailer` and a scheduled job. */
  beside?: boolean;
}

/** Where the infrastructure of the cloud's side is, whose files stay in place during the move. */
const atRealPlace = (dir: unknown) =>
  typeof dir === "string" && /[\\/]infra[\\/]/.test(dir) && !dir.includes("-moving");

export async function backHarness(options: BackHarnessOptions = {}) {
  const { files, interactive = true, release = false, beside = false, ...rest } = options;
  const { cloud = "aws" } = rest;
  /** The bucket's versions, the newest of a file last; each write makes one. */
  const versions: (ManagedCloudFileVersion & { content: string })[] = [];
  const put = (name: string, content: string) => {
    for (const one of versions) if (one.name === name) Object.assign(one, { current: false });
    versions.push({
      name,
      id: `v${versions.length + 1}`,
      at: "2026-10-01T00:00:00.000Z",
      current: true,
      bytes: content.length,
      checksum: content,
      content,
    });
  };
  for (const [name, content] of Object.entries(files ?? {})) put(name, content);
  const h = await cloudHarness({
    ...rest,
    from: "digitalocean",
    ...(beside ? { workers: { found: "mailer" }, jobs: ["cron"] } : {}),
    fileStore: () =>
      ({
        async *versions() {
          yield* versions;
        },
        open: ({ name, id }) => ({ url: `https://files.example/${name}?v=${id}`, headers: {} }),
      }) as Pick<ManagedCloudFileStore, "versions" | "open"> as ManagedCloudFileStore,
  });
  h.byHand.proved = true;
  if (rest.dns === "other") {
    await run(h, { to: cloud });
    await h.merge();
    h.byHand.moved = true;
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  } else expect(await toSwitch(h, { to: cloud })).toMatchObject({ step: "switched", done: true });
  expect(await finish(h)).toMatchObject({ step: "finished", done: true });
  // Its last pull request is merged, and the user is on that branch.
  await h.git(h.root, "checkout", "-B", "main");
  await h.git(h.root, "push", "-f", h.bare, "HEAD:refs/heads/main");

  const plan = await planOf(h);
  if (files !== undefined || release) {
    const { target } = plan;
    const storage = {
      service: "s3-cloudfront-oac",
      why: "fixture",
      monthlyCostUsd: 0.5,
      config: {},
      alternatives: [],
    };
    await writeArtifact("plan", h.paths.files.plan, {
      ...plan,
      app: { ...plan.app, ...(release ? { releaseCommand: "node migrate.js" } : {}) },
      target: {
        ...target,
        ...(files === undefined || !("components" in target)
          ? {}
          : { components: { ...target.components, storage } }),
      } as typeof target,
    });
  }
  const architecture = await readArtifact("architecture", h.paths.files.architecture);
  const requirements = await readArtifact("requirements", h.paths.files.requirements);
  if (files !== undefined) {
    const s3 = { kind: "s3" as const, evidence: ["dependency:@aws-sdk/client-s3"] };
    await writeArtifact("architecture", h.paths.files.architecture, {
      ...architecture,
      facts: {
        ...architecture.facts,
        services: [...architecture.facts.services, s3],
        objectStorage: {
          client: "@aws-sdk/client-s3",
          presignedUploads: false,
          variables: ["S3_BUCKET"],
        },
      },
    });
  }
  if (beside) h.hosts.processes = ["mailer", "cron"];
  await writeArtifact("requirements", h.paths.files.requirements, {
    ...requirements,
    ...(files === undefined
      ? {}
      : {
          keepExternalServices: { ...requirements.keepExternalServices, s3: false },
          objectStorage: "garage" as const,
        }),
  });
  h.hosts.release = release;
  if (files !== undefined) h.hosts.services = [...h.hosts.services, "garage"];

  // The server's fakes, as before anything of the app's is there.
  const server = h.newServer;
  const { state } = h.engine;
  state.servers = {};
  state.outputs = {};
  delete state.dns;
  h.hosts.hosts.clear();
  const host = () => h.hosts.host(server.ipv4);
  const empty = () => 
    options.kind === "mysql"
      ? !docker.folders.get(`/srv/data/${APP}/mysql`)?.files.size
      : host().db === "empty";
  // With no data to share, two web processes may run; the server's workers never beside the cloud's app.
  const twice = () => host().beside === true && (h.runs.web > 0 || h.besideWorks());
  h.both.work = () =>
    twice() ||
    ((host().app || host().beside === true) &&
    ((h.app.deployed && h.runs.web > 0) || h.besideWorks()) &&
    !empty());
  const imported: string[] = [];
  h.engine.importResource = async (...args: unknown[]) => void imported.push(String(args[1]));

  /** The new bucket on the server: the files' content by name. */
  const bucket = new Map<string, string>();
  const docker = h.hosts.docker(server.ipv4);
  for (const image of [IMAGES.nodeAlpine.ref, IMAGES.mysql.ref]) docker.images.add(image);
  const start = docker.onStart;
  docker.onStart = (container: FakeContainer): FakeRun | undefined => {
    if (container.image !== IMAGES.nodeAlpine.ref) {
      const [, , script = ""] = container.cmd;
      const empties = container.image === IMAGES.mysql.ref && script.includes('app"');
      if (empties) docker.folders.get(`/srv/data/${APP}/mysql`)?.files.clear();
      return empties && !script.includes("sed") ? { exitCode: 0 } : start?.(container);
    }
    const memory = container.mounts.find((one) => one.memory === true);
    const given = docker.volumes.get(memory?.source ?? "")?.files;
    const fetch = given?.get("fetch.json")?.data;
    if (fetch !== undefined) {
      const { file, url } = JSON.parse(fetch.toString()) as { file: string; url: string };
      const data = Buffer.from(h.bucket.get(url.slice("https://bucket.example/".length)) ?? "");
      const volume = container.mounts.find(({ target }) => target === "/dump")?.source ?? "";
      docker.volumes
        .get(volume)
        ?.files.set(file.slice("/dump/".length), { type: "file", mode: 0o600, uid: 0, gid: 0, data });
      return { exitCode: 0, stdout: `${JSON.stringify({ bytes: data.length })}\n` };
    }
    const job = JSON.parse(given?.get("files.json")?.data?.toString() ?? "{}") as {
      copy?: { name: string; url: string }[];
      check?: { files: [string, number][] };
    };
    for (const { name, url } of job.copy ?? []) {
      const found = versions.find(({ id }) => url.endsWith(`?v=${id}`));
      if (found !== undefined) bucket.set(name, found.content);
    }
    const wanted = new Map(job.check?.files);
    const missing = [...wanted].filter(([name]) => !bucket.has(name)).length;
    const differs = [...wanted].filter(([name, bytes]) => {
      const held = bucket.get(name);
      return held !== undefined && held.length !== bytes;
    }).length;
    if (job.check !== undefined) {
      for (const name of [...bucket.keys()]) if (!wanted.has(name)) bucket.delete(name);
    }
    return { exitCode: 0, stdout: `${JSON.stringify({ missing, differs })}\n` };
  };

  // The engines: the cloud's at the usual place, the server's in the move's folder.
  const undo = new ScriptedDestroyEngine({
    resources: deployedResources({ provider: h.to }),
    serverId: server.id,
  });
  /** The provider finds the server again once a destroy is planned, after it had said "not found". */
  const rereads = { finds: false };
  // Like a real engine's, the same plan made again has the same hash.
  const plans = undo.plan.bind(undo);
  undo.plan = async (dir, file, how?: Parameters<IacEngine["plan"]>[2]) => {
    // A destroy plan refreshes too: a server that somebody deleted isn't in it.
    const { resources } = undo.script;
    const deleted = h.engine.gone.has(server.id) && !rereads.finds;
    if (how?.destroy === true && deleted) {
      undo.script.resources = resources?.filter(({ type }) => type !== "hcloud_server");
    }
    const made = await plans(dir, file, how).finally(() => {
      undo.script.resources = resources;
    });
    const text = JSON.stringify([how?.destroy === true, made.changes]);
    await writeFile(file, text);
    const lost = made.changes.filter(({ type }) => type === "hcloud_server");
    return {
      ...made,
      planHash: createHash("sha256").update(text).digest("hex"),
      // Only a look at the provider tells that somebody deleted the server there.
      ...(how?.refreshOnly === true && h.engine.gone.has(server.id)
        ? { changes: [], drift: lost.map((one) => ({ ...one, action: "delete" as const, attributes: [] })) }
        : {}),
    };
  };
  const inState = () => undo.script.resources?.map(({ address }) => address) ?? [];
  Object.assign(undo, {
    stateResources: async () => (undo.applied.some(({ kind }) => kind === "destroy") ? [] : inState()),
  });
  const ending = { on: false };
  /** The new server answers nothing from now on: it was deleted, or its disk died. */
  const dead = { on: false };
  /** What the ports at its address say now; the usual when unset. */
  const ports: { ssh?: "refused"; web?: "refused" } = {};
  /** Other apps' records on the server, as the look at it finds them. */
  const others: { facts?: HostFacts } = {};
  const die = () => {
    dead.on = true;
    Object.assign(host(), { app: false, beside: false, caddy: false });
    h.oldBeside.run = false;
    const why = `ssh: connect to host ${server.ipv4} port 22: Connection timed out`;
    h.hosts.fail = (ip) => (ip === server.ipv4 ? new Error(why) : undefined);
    h.hosts.breakDocker(server.ipv4, why);
  };
  const revive = () => {
    dead.on = false;
    h.hosts.fail = undefined;
    h.hosts.mendDocker(server.ipv4);
  };
  const reached = h.hosts.run.bind(h.hosts);
  h.hosts.run = async (ip, command, input) =>
    dead.on && ip === server.ipv4
      ? // What ssh itself ends with.
        { exitCode: 255, stdout: "", stderr: "Connection timed out" }
      : reached(ip, command, input);
  const sides = new Proxy(h.engine as unknown as IacEngine, {
    get: (own, name) => {
      const mine = ending.on ? (undo as unknown as IacEngine) : own;
      const usual = Reflect.get(mine, name, mine) as unknown;
      const theirs = (h.engineThere as unknown as Record<PropertyKey, unknown>)[name];
      if (typeof usual !== "function" || typeof theirs !== "function") return usual;
      return (...args: unknown[]) => {
        const there = atRealPlace(args[0]);
        const call = async () => {
          if (there) return theirs(...args);
          const result = await (usual as (...a: unknown[]) => unknown).apply(mine, args);
          if (name === "apply") {
            // What the commands look for on this computer.
            const { paths } = movingDeps(h.deps);
            const { allowDestroy } = args[2] as { allowDestroy?: boolean };
            await mkdir(paths.files.tfstateDir, { recursive: true });
            const held = { version: 4, resources: allowDestroy === true ? [] : [{}] };
            if (allowDestroy === true && ending.on) die();
            await writeFile(tfstateFile(paths), `${JSON.stringify(held)}\n`);
          }
          return result;
        };
        const changing = ["apply", "stateRemove", "importResource"].includes(String(name));
        return changing ? h.effect(`${String(name)} ${there ? "there" : "here"}`, call) : call();
      };
    },
  });

  // The workflow deploys to the server again, once its pull request is merged.
  delete (h.github as Partial<typeof h.github>).waitForWorkflowRun;
  h.github.checkFromOutside = (ip) => h.hosts.host(ip).app;
  /** Where the domain leads, when it isn't to the cloud. */
  const leadsTo = () =>
    rest.dns === "other"
      ? server.ipv4
      : h.zone.records.find(({ name, type }) => name === DOMAIN && type === "A")?.content;
  const { resolve } = h.services;
  const look = h.services.otherApps;
  Object.assign(h.services, {
    otherApps: {
      ...look,
      inspect: async (...args: Parameters<NonNullable<NonNullable<typeof look>["inspect"]>>) => {
        if (others.facts !== undefined) return others.facts;
        if (dead.on) throw new OpsCrewError("COMMAND_FAILED", "The server didn't answer.");
        return look?.inspect?.(...args);
      },
    },
    // A machine that is on refuses at least; one that is gone says nothing.
    lostProbe: {
      port: async (name: string) =>
        name === "github.com" ? "open" : (ports.ssh ?? (dead.on ? "silent" : "refused")),
      web: async () => ({ kind: ports.web ?? (dead.on ? "silent" : "refused") }),
    },
    engine: async () => sides,
    cloudflare: h.services.sharedCloudflare,
    resolve: async (name: string) =>
      name === DOMAIN && rest.dns === "other" && !h.atCloud() && !h.byHand.hidden
        ? [server.ipv4]
        : ((await resolve?.(name)) ?? []),
  });
  const outside = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    const { hostname } = new URL(String(input));
    if (hostname !== DOMAIN || h.atCloud()) return outside(input, init);
    const at = h.hosts.hosts.get(leadsTo() ?? "");
    const ok = at?.app === true && at.caddy;
    // What Cloudflare says of a server that gives no answer.
    const down = dead.on ? 522 : 502;
    return new Response(ok ? "ok" : "bad gateway", { status: ok ? 200 : down });
  };
  if (!interactive) {
    h.deps.interactive = false;
    const usual = cliAnswer(() => h.cli);
    h.handler.answer = (request) => {
      const { approve, confirm } = h.cli;
      if (["repo-write", "github-settings"].includes(request.kind)) return true;
      if (request.kind !== "cloudflare-apply" && request.kind !== "host-apply") {
        return usual(request);
      }
      if (approve === undefined || approve !== request.planHash) return false;
      if (request.confirmPhrase === undefined) return true;
      return confirm === request.confirmPhrase
        ? { approved: true, confirmation: confirm }
        : false;
    };
  }
  // What the way there did isn't the way back's.
  for (const list of [h.kill.seen, h.clashes, h.jobs, h.app.saw, h.handler.requests, h.events]) {
    list.length = 0;
  }
  h.reporter.lines.length = 0;
  return {
    ...h,
    plan: await planOf(h),
    server,
    host,
    imported,
    newBucket: bucket,
    put,
    versions,
    undo,
    undoing: ending,
    die,
    revive,
    ports,
    others,
    rereads,
    merge: async () => {
      // The clone stands on the branch that the command pushed.
      const head = (await readFile(join(h.root, ".git", "HEAD"), "utf8")).trim();
      const branch = head.replace("ref: ", "");
      expect(branch).toContain("opscrew/");
      await h.git(h.bare, "update-ref", "refs/heads/main", branch);
      await h.git(h.root, "fetch", h.bare, "main");
      await h.git(h.root, "checkout", "-B", "main", "FETCH_HEAD");
    },
  };
}

export type BackHarness = Awaited<ReturnType<typeof backHarness>>;
