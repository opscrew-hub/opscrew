/**
 * Which tests a benchmark makes (feature 106, FR-10602 to FR-10604, FR-10619): every server gets
 * the CPU, the memory and the disk; the rest follows from what the app's plan runs there, what
 * OpsCrew finds there of its other apps, or the job the user names. Pure: the plan follows from what
 * is set up on the server, never from what is free there at the moment, so an approved hash still
 * holds in a later run on another computer. What is free is only told beside the plan
 * ({@link TestChoice.now}); the runner looks again before each test and leaves out what doesn't fit.
 */
import {
  type BenchmarkContainerFact,
  type BenchmarkFacts,
  type BenchmarkPlan,
  BenchmarkPlanSchema,
  type BenchmarkTest,
  imagesOf,
  packagesFor,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError, orText } from "@opscrew/core";
import {
  IMAGES,
  SERVICE_SPECS,
  serviceImageRef,
  serviceSpec,
  TOOLS,
  toolDownloadUrl,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  type PlanService,
  replicasOn,
  type SelfHostedServiceKind,
  SelfHostedServiceKindSchema,
  servicesOn,
  webProcessOf,
  webServers,
} from "@opscrew/plan-schema";
import { refusedBeforeChange } from "../previews/host";
import { appsOnServer } from "./look";
import { type BenchmarkedService, serviceTestOf } from "./services";

/** What a server is for, besides the services it runs. */
const PLAIN_JOBS = ["web", "game", "radio", "bot", "worker", "sqlite"] as const;

/** What `--for` takes: a job, or a kind of service. */
export const BENCHMARK_JOBS = [...PLAIN_JOBS, ...SelfHostedServiceKindSchema.options] as const;
export type BenchmarkJob = (typeof BENCHMARK_JOBS)[number];

/** The jobs `text` names, separated by commas. @throws OpsCrewError `INVALID_INPUT`. */
export function parseJobs(text: string): BenchmarkJob[] {
  const names = text
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  const jobs = names.map((name) => {
    const job = BENCHMARK_JOBS.find((known) => known === name);
    if (job === undefined) {
      throw new OpsCrewError("INVALID_INPUT", `OpsCrew has no benchmark for "${name}".`, {
        hint: `--for takes ${orText([...BENCHMARK_JOBS])}, or several of them with commas between.`,
      });
    }
    return job;
  });
  if (jobs.length > 0) return [...new Set(jobs)];
  throw new OpsCrewError("INVALID_INPUT", "--for needs a job.", {
    hint: `It takes ${orText([...BENCHMARK_JOBS])}.`,
  });
}

/** Why a test isn't made: a word that stays the same for the hosted dashboard. */
export const LEFT_OUT_CODES = [
  /** The server's memory is too small for it, or too little of it is free. */
  "memory",
  /** The same for its disk. */
  "disk",
  /** Below 1 GB of memory only the CPU, the disk and the network are tested (FR-10603). */
  "small-server",
  "no-docker",
  /** The app or the game doesn't run. */
  "not-running",
  /** OpsCrew knows no address or query port it could call. */
  "no-address",
  /** Its tool or its image could not be brought. */
  "not-brought",
  /** The run ended before its turn. */
  "not-reached",
  /** Its own load or its throwaway server failed, or gave no figures. */
  "failed",
] as const;
export type LeftOutCode = (typeof LEFT_OUT_CODES)[number];

/** A test that isn't made, and why, for the plan and the report. */
export interface LeftOut {
  /** The test's id, as in the plan. */
  id: string;
  title: string;
  code: LeftOutCode;
  /** The reason as a whole sentence. */
  why: string;
}

export interface TestChoice {
  plan: BenchmarkPlan;
  /** What this server can't be tested for. */
  leftOut: LeftOut[];
  /** The plan's tests that what is free just now would not hold: the run looks again. */
  now: LeftOut[];
}

/** What the plan's file says beside the plan, as it is at the moment. */
export interface BenchmarkFactsNow {
  /** An earlier run was cut off on the server and left something. */
  leftovers: boolean;
  /** How long a finished report waits there. */
  reportWaitsSeconds: number;
}

/** Whose test of the internet speed it is, and what the user agrees to before it (FR-10619). */
export const INTERNET_TERMS = {
  provider: "M-Lab (Measurement Lab)",
  privacyPolicy: "https://www.measurementlab.net/privacy/",
  /** About what 10 seconds down and 10 seconds up move at 1 Gbit/s, with the most it may overrun. */
  trafficMb: 3300,
  consent:
    "The internet speed test is run by M-Lab (Measurement Lab), an open research project. M-Lab publishes every result together with the server's public IP address, and that can't be undone. The test moves up to about 3.3 GB of traffic at 1 Gbit/s, down and up together, and more on a faster connection; your provider may count or bill it. M-Lab's privacy policy: https://www.measurementlab.net/privacy/",
} as const;

export interface ChooseOptions {
  facts: BenchmarkFacts;
  /** The server's name in the app's plan. */
  server: string;
  /** The app's plan; none for a server without an app. */
  plan?: DeployPlan;
  /** What the user said the server is for (`--for`), beside what runs there. */
  jobs?: readonly BenchmarkJob[];
  /** The user agreed to M-Lab's test of the internet speed. */
  internet?: boolean;
  /** The environment the command is for. */
  environment: string;
}

const MB = 1024 ** 2;
/** The run stops below this much available memory (FR-10606). */
export const MIN_AVAILABLE_MB = 200;
/** Beside that, what the server's own programs may take meanwhile. */
const SPARE_MB = 64;
/** The run stops below this much free disk (FR-10606). */
export const MIN_FREE_DISK_MB = 2048;
/** The tools, and what the apps write meanwhile. */
const SPARE_DISK_MB = 512;
/** An image a test brings, unpacked. */
const IMAGE_DISK_MB = 1024;
/** A server sold with 1 GB of memory has a little less for its programs. */
const SMALL_SERVER_MB = 900;

const RUNS = 3;

/** About how long `runs` runs of a measurement take: each start and end adds about a second. */
const seconds = (runSeconds: number, runs = RUNS, extra = 0): number =>
  runs * (runSeconds + 1) + 3 + extra;

/** What decides the tests, from the app's plan, the other apps on the server and `--for`. */
interface Jobs {
  plain: Set<(typeof PLAIN_JOBS)[number]>;
  services: { id: string; service: BenchmarkedService }[];
  /** The web addresses to call: each app's own health address, in its own container. */
  webs: { id: string; project: string; service: string; url: string }[];
  /** An app whose health address OpsCrew can't call, or doesn't know. */
  unaddressed: { id: string; title: string }[];
  game?: { app: string; container: boolean; port: number } | undefined;
}

/** The name before the tag and the digest of an image: `postgres`, `ghcr.io/x/y`. */
function repositoryOf(image: string): string {
  return image.replace(/@.*$/, "").replace(/:[^:/]*$/, "");
}
const PINNED = /@sha256:[0-9a-f]{64}$/;

/** The kinds of service by their image's name, with PostgreSQL's two other images. */
const KIND_BY_IMAGE: ReadonlyMap<string, BenchmarkedService> = new Map(
  SERVICE_SPECS.flatMap((spec): [string, BenchmarkedService][] => {
    const service = (options?: Record<string, unknown>): BenchmarkedService => ({
      kind: spec.kind,
      name: spec.kind,
      memoryMb: spec.memory.defaultMb,
      ...(options === undefined ? {} : { options }),
    });
    return [
      [repositoryOf(IMAGES[spec.image].ref), service()],
      ...(spec.kind === "postgres"
        ? ([
            [repositoryOf(IMAGES.pgvector.ref), service({ extensions: ["vector"] })],
            [repositoryOf(IMAGES.postgis.ref), service({ extensions: ["postgis"] })],
          ] as [string, BenchmarkedService][])
        : []),
    ];
  }),
);

/** A test's id: the words joined, cut to what an id may be. */
const idOf = (...words: string[]): string =>
  words
    .join("-")
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .slice(0, 63);

/** The plan's service as the server runs it: the running image, when it is the same one pinned. */
function plannedService(
  service: PlanService,
  containers: readonly BenchmarkContainerFact[],
  app: string,
): BenchmarkedService {
  const running = containers.find(
    (container) => container.project === app && container.service === service.name,
  )?.image;
  const same =
    running !== undefined &&
    PINNED.test(running) &&
    repositoryOf(running) === repositoryOf(serviceImageRef(service));
  return {
    kind: service.kind,
    name: service.name,
    memoryMb: service.memoryMb,
    version: service.version,
    options: service.options,
    ...(same ? { image: running } : {}),
  };
}

const HEALTH_PATH = /^\/[A-Za-z0-9._~,=:@%/?+-]*$/;

function jobsOf(options: ChooseOptions): Jobs {
  const { facts, plan, server, jobs = [] } = options;
  const found: Jobs = {
    plain: new Set(),
    services: [],
    webs: [],
    unaddressed: [],
  };
  const app = plan?.app.name;
  if (plan !== undefined && app !== undefined) {
    for (const service of [...servicesOn(plan, server), ...replicasOn(plan, server)]) {
      found.services.push({
        id: idOf("service", service.name),
        service: plannedService(service, facts.containers, app),
      });
    }
    const web = webProcessOf(plan);
    if (web !== undefined && webServers(plan).includes(server)) {
      found.plain.add("web");
      if (HEALTH_PATH.test(web.healthPath)) {
        const url = `http://127.0.0.1:${web.port}${web.healthPath}`;
        found.webs.push({ id: "web", project: app, service: "app", url });
      } else found.unaddressed.push({ id: "web", title: `The web address of ${app}` });
    }
    if (server === APP_SERVER) {
      if (plan.storage?.sqlite !== undefined) found.plain.add("sqlite");
      if (plan.gameServer !== undefined) {
        found.plain.add("game");
        const query = plan.gameServer.agent?.query;
        if (query !== undefined) {
          const container = plan.gameServer.runtime !== "linuxgsm";
          found.game = { app, container, port: query.port };
        }
      } else if (web === undefined) found.plain.add("bot");
    }
  }
  // OpsCrew's other apps on the server, as their containers show them.
  const webs = new Set<string>();
  for (const container of facts.containers) {
    const { project, service, image } = container;
    if (project === undefined || project === app || service === undefined) continue;
    if (!facts.apps.includes(project)) continue;
    const web = idOf("web", project);
    // One of an app's copies says it for all of them.
    if (service === "app" && container.webless !== true && !webs.has(web)) {
      webs.add(web);
      if (container.healthUrl === undefined) {
        found.unaddressed.push({ id: web, title: `The web address of ${project}` });
      } else {
        found.plain.add("web");
        found.webs.push({ id: web, project, service, url: container.healthUrl });
      }
    }
    const known = KIND_BY_IMAGE.get(repositoryOf(image));
    if (known === undefined) continue;
    found.services.push({
      id: idOf("service", project, service),
      service: {
        ...known,
        ...(container.memoryBytes === 0
          ? {}
          : { memoryMb: Math.floor(container.memoryBytes / MB) }),
        ...(PINNED.test(image) ? { image } : {}),
      },
    });
  }
  if (facts.games.length > 0) found.plain.add("game");
  for (const job of jobs) {
    const plain = PLAIN_JOBS.find((known) => known === job);
    if (plain !== undefined) found.plain.add(plain);
    else {
      const kind = job as SelfHostedServiceKind;
      if (found.services.some((entry) => entry.service.kind === kind)) continue;
      const { memory } = serviceSpec(kind);
      found.services.push({
        id: idOf("service", kind),
        service: { kind, name: kind, memoryMb: memory.defaultMb },
      });
    }
  }
  return found;
}

/** Two apps with the same database need one test of it (FR-10602). */
function once(services: Jobs["services"]): Jobs["services"] {
  const seen = new Set<string>();
  const ids = new Set<string>();
  return services.flatMap(({ id, service }) => {
    const { name: _name, ...what } = service;
    const key = JSON.stringify(what);
    if (seen.has(key)) return [];
    seen.add(key);
    let own = id;
    for (let n = 2; ids.has(own); n++) own = `${id.slice(0, 60)}-${n}`;
    ids.add(own);
    return [{ id: own, service }];
  });
}

/** What a test is called in the plan and the report. */
export function testTitle(test: BenchmarkTest): string {
  switch (test.kind) {
    case "cpu":
      if (test.id === "cpu-end") return "CPU, one core again at the end";
      return test.threads === 1 ? "CPU, one core" : "CPU, all cores";
    case "memory":
      return "Memory";
    case "disk":
      return "Disk";
    case "tls":
      return "HTTPS handshakes";
    case "web":
      return `The web address of ${test.container.project}`;
    case "wake":
      return "How steady the CPU is";
    case "game":
      return `The game's own status query (${test.app})`;
    case "sqlite":
      return "SQLite";
    case "service":
      return `${serviceSpec(SelfHostedServiceKindSchema.parse(test.service)).title} (${test.id.replace(/^service-/, "")})`;
    case "internet":
      return "Internet speed";
  }
}

/**
 * The plan of a benchmark on the server `facts` describe, and what is left out of it.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a server no benchmark can run on.
 */
export function chooseTests(options: ChooseOptions): TestChoice {
  const { facts } = options;
  const { arch } = facts;
  if (arch === undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      "This server's CPU is neither x86-64 nor 64-bit Arm, and the benchmark's tools exist only for those.",
      "`opscrew benchmark --check` still shows what OpsCrew can read there.",
    );
  }
  if (!facts.systemd) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      "This server has no systemd, which a benchmark needs so that it ends and cleans up by itself when the connection drops.",
      "`opscrew benchmark --check` still shows what OpsCrew can read there.",
    );
  }
  if (!facts.docker && !facts.aptGet) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      "This server has neither Docker nor Debian's or Ubuntu's packages, so OpsCrew has no way to bring the benchmark's tools without installing something.",
      "`opscrew benchmark --check` still shows what OpsCrew can read there.",
    );
  }
  // In steps of 64 MB: another kernel takes a little more or less of the same memory.
  const memoryMb = Math.round(facts.memory.totalBytes / MB / 64) * 64;
  const room = memoryMb - MIN_AVAILABLE_MB - SPARE_MB;
  const free = Math.floor(facts.memory.availableBytes / MB) - MIN_AVAILABLE_MB - SPARE_MB;
  if (free < 64) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `Only ${Math.floor(facts.memory.availableBytes / MB)} MB of the server's memory is free, and a benchmark must leave ${MIN_AVAILABLE_MB} MB alone, so it would stop at once.`,
      "Stop something on the server or give it more memory, then try again.",
    );
  }
  const systemDisk = Math.floor(facts.disk.freeBytes / MB) - MIN_FREE_DISK_MB - SPARE_DISK_MB;
  const data = facts.disk.data;
  const workDisk =
    data === undefined ? systemDisk : Math.floor(data.freeBytes / MB) - MIN_FREE_DISK_MB;
  if (systemDisk < 0 || workDisk < 0) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `Less than ${((MIN_FREE_DISK_MB + SPARE_DISK_MB) / 1024).toFixed(1)} GB of the server's disk is free, and a benchmark must leave 2 GB alone, so it would stop at once.`,
      "Free some space on the server, then try again.",
    );
  }

  const leftOut: LeftOut[] = [];
  const now: LeftOut[] = [];
  const tests: BenchmarkTest[] = [];
  const { cores } = facts.cpu;
  const small = memoryMb < SMALL_SERVER_MB;
  const add = (test: BenchmarkTest): void => {
    const out = { id: test.id, title: testTitle(test) };
    if (test.memoryMb > room) {
      leftOut.push({
        ...out,
        code: "memory",
        why: `It needs ${test.memoryMb} MB of memory beside what the server itself needs, and the server has ${memoryMb} MB in all.`,
      });
      return;
    }
    tests.push(test);
    const here = new Set(facts.containers.map((container) => container.image));
    const bring = imagesOf(test).filter((image) => !here.has(image)).length * IMAGE_DISK_MB;
    if (test.memoryMb > free) {
      now.push({
        ...out,
        code: "memory",
        why: `It needs ${test.memoryMb} MB of free memory, and only ${free} MB can be used just now without getting in the way of what runs there.`,
      });
    } else if (test.writesMb > workDisk || bring > systemDisk) {
      now.push({
        ...out,
        code: "disk",
        why: `It needs ${Math.ceil((test.writesMb + bring) / 1024)} GB of free disk beside the 2 GB that must stay free.`,
      });
    }
  };
  const smallServer = (test: BenchmarkTest): void => {
    leftOut.push({
      id: test.id,
      title: testTitle(test),
      code: "small-server",
      why: "On a server with less than 1 GB of memory OpsCrew tests only the CPU, the disk and the network.",
    });
  };
  const noDocker = (test: BenchmarkTest): void => {
    leftOut.push({
      id: test.id,
      title: testTitle(test),
      code: "no-docker",
      why: "It runs in a throwaway container, and this server has no Docker.",
    });
  };

  const cpu = (id: string, threads: number): BenchmarkTest => ({
    kind: "cpu",
    id,
    threads,
    runSeconds: 5,
    repeat: RUNS,
    seconds: seconds(5),
    memoryMb: 64,
    writesMb: 0,
  });
  add(cpu("cpu-one", 1));
  if (cores > 1) add(cpu("cpu-all", cores));

  const threads = cores > 1 ? [1, cores] : [1];
  const blockMb = memoryMb >= 1792 ? 128 : 64;
  const memory: BenchmarkTest = {
    kind: "memory",
    id: "memory",
    threads,
    blockMb,
    runSeconds: 1,
    repeat: RUNS,
    seconds: seconds(1, RUNS * 4 * threads.length),
    memoryMb: blockMb + 64,
    writesMb: 0,
  };
  if (small) smallServer(memory);
  else add(memory);

  // One file larger than a small cache in front of the disk, and smaller on a small disk.
  const diskGb = (data?.totalBytes ?? facts.disk.totalBytes) / 1024 ** 3;
  const fileMb = diskGb >= 18 ? 1024 : diskGb >= 9 ? 512 : 256;
  const ioMb = Math.min(fileMb, 512);
  add({
    kind: "disk",
    id: "disk",
    fileMb,
    ioMb,
    syncMb: 32,
    runSeconds: 5,
    repeat: RUNS,
    seconds: seconds(5, RUNS * 3, 10),
    memoryMb: 64,
    writesMb: fileMb + RUNS * (ioMb + 32),
  });

  const jobs = jobsOf(options);
  if (jobs.plain.has("web")) {
    const tls: BenchmarkTest = {
      kind: "tls",
      id: "tls",
      runSeconds: 1,
      repeat: RUNS,
      seconds: seconds(3),
      memoryMb: 64,
      writesMb: 0,
    };
    if (small) smallServer(tls);
    else add(tls);
    if (jobs.webs.length + jobs.unaddressed.length === 0) {
      jobs.unaddressed.push({ id: "web", title: "The app's web address" });
    }
    for (const { id, project, service, url } of jobs.webs) {
      // A fixed rate that any app answers without trouble: it shows the delay, not the limit.
      const web: BenchmarkTest = {
        kind: "web",
        id,
        container: { project, service },
        url,
        ratePerSecond: cores > 1 ? 50 : 20,
        runSeconds: 10,
        repeat: RUNS,
        seconds: seconds(10),
        memoryMb: 64,
        writesMb: 0,
      };
      if (facts.docker) add(web);
      else noDocker(web);
    }
  }
  for (const web of jobs.unaddressed) {
    leftOut.push({
      ...web,
      code: "no-address",
      why: "OpsCrew knows no health address of an app there that it could call.",
    });
  }
  if (["game", "radio", "bot"].some((job) => jobs.plain.has(job as "game"))) {
    const wake: BenchmarkTest = {
      kind: "wake",
      id: "wake",
      runSeconds: 5,
      repeat: RUNS,
      seconds: seconds(5),
      memoryMb: 64,
      writesMb: 0,
    };
    if (small) smallServer(wake);
    else add(wake);
  }
  if (jobs.game !== undefined) {
    const { app, container, port } = jobs.game;
    const busy = cores > 1;
    const game: BenchmarkTest = {
      kind: "game",
      id: "game",
      app,
      ...(container ? { container: { project: app, service: "app" } } : {}),
      protocol: "a2s",
      port,
      busy,
      runSeconds: 5,
      repeat: RUNS,
      seconds: seconds(5, RUNS * (busy ? 2 : 1)),
      memoryMb: 96,
      writesMb: 0,
    };
    if (container && !facts.docker) noDocker(game);
    else add(game);
  } else if (jobs.plain.has("game")) {
    leftOut.push({
      id: "game",
      title: "The game's own status query",
      code: "no-address",
      why: "OpsCrew knows no query port of a game there.",
    });
  }
  if (jobs.plain.has("sqlite")) {
    const sqlite: BenchmarkTest = {
      kind: "sqlite",
      id: "sqlite",
      runSeconds: 5,
      repeat: RUNS,
      seconds: seconds(10, RUNS, 3),
      memoryMb: 128,
      writesMb: 300,
    };
    if (small) smallServer(sqlite);
    else add(sqlite);
  }
  for (const { id, service } of once(jobs.services)) {
    const test = serviceTestOf(id, service);
    if (!facts.docker) noDocker(test);
    else if (small) smallServer(test);
    else add(test);
  }

  add(cpu("cpu-end", 1));
  if (options.internet === true) {
    const { url, sha256, version } = TOOLS.mlabNdt7;
    const internet: BenchmarkTest = {
      kind: "internet",
      id: "internet",
      image: IMAGES.nodeAlpine.ref,
      client: { url, sha256, version },
      ...INTERNET_TERMS,
      seconds: 45,
      memoryMb: 256,
      writesMb: 0,
    };
    if (facts.docker) add(internet);
    else noDocker(internet);
  }
  const toolsSeconds = 60;
  const totalSeconds = toolsSeconds + tests.reduce((sum, test) => sum + test.seconds, 15);
  const plan = BenchmarkPlanSchema.parse({
    kind: "benchmark",
    version: 1,
    app: options.plan?.app.name ?? null,
    environment: options.environment,
    server: {
      id: facts.serverId ?? null,
      name: options.server,
      model: facts.cpu.model,
      cores,
      memoryMb,
      arch,
      virtualization: facts.virtualization,
    },
    mode: facts.docker ? "docker" : "host",
    tools: {
      image: IMAGES.debianBookwormSlim.ref,
      packages: packagesFor(tests),
      // `oha` calls the app's web address and the services that speak HTTP.
      downloads: tests.some((test) => test.kind === "web" || test.kind === "service")
        ? [
            {
              name: "oha",
              version: TOOLS.oha.version,
              url: toolDownloadUrl("oha", arch),
              sha256: TOOLS.oha.sha256[arch],
            },
          ]
        : [],
      seconds: toolsSeconds,
    },
    ...(data === undefined ? {} : { dataPath: data.path }),
    apps: facts.apps,
    slower: appsOnServer(facts),
    units: facts.games,
    limits: {
      minAvailableMb: MIN_AVAILABLE_MB,
      minFreeDiskMb: MIN_FREE_DISK_MB,
      maxMemoryPressure: 40,
    },
    tests,
    totalSeconds,
    maxSeconds: Math.min(14_400, totalSeconds * 2 + 600),
  });
  return { plan, leftOut, now };
}
