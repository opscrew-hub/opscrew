/**
 * The app's stack on a Docker Swarm in a rotation's tests: the services its stack file makes from
 * the stack's environment, and the logins its data services accept. Swarm replaces one copy of each
 * changed service whenever the state is read. A copy whose login fails doesn't pass its health
 * check, so Swarm goes back to the settings before. A data service whose own health check logs in
 * keeps starting while its data has another login than its container.
 */
import { isDeepStrictEqual } from "node:util";
import {
  portainerSecretVariables,
  type RotationStep,
  serviceRotation,
  serviceSpec,
  swarmDataServices,
  swarmOneShots,
} from "@opscrew/iac-templates";
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import { parse } from "yaml";

type Env = Record<string, string>;

/** The kinds whose health check logs in to data that keeps its logins. */
const CHECKS_LOGIN: readonly PlanService["kind"][] = ["redpanda", "opensearch", "elasticsearch"];

/** One task of a service. */
export interface FakeCopy {
  id: string;
  node: string;
  env: Env;
  /** Swarm's state; one that `ends` still runs until the next look. */
  state: "starting" | "running" | "shutdown" | "complete";
  ends?: true;
  /** What its health check logs in with: the value it started with, or a command gave it since. */
  login?: string | undefined;
}

/** Whether Docker runs the container of a copy, which Swarm says is starting until it is healthy. */
const runs = ({ state }: FakeCopy) => state === "starting" || state === "running";

interface FakeStackService {
  template: Record<string, string | null>;
  env: Env;
  /** The settings before the last update (`Service.PreviousSpec`). */
  before?: Env;
  replicas: number;
  update?: "updating" | "completed" | "rollback_completed";
  copies: FakeCopy[];
}

interface StackFile {
  services: Record<
    string,
    { environment?: Record<string, string | null>; deploy: { replicas: number } }
  >;
}

export class FakeSwarmStack {
  readonly services = new Map<string, FakeStackService>();
  /** The values each data service logs a client in with now. */
  readonly accepts = new Map<string, Set<string>>();
  /** Copies that lost a login they still had: the rotation dropped a value too early. */
  readonly dropped: string[] = [];
  /** Old copies on this node never end, as on one the Swarm can't reach. */
  unreachable: string | undefined;
  /** A service whose new copies don't start, whatever their settings. */
  broken: string | undefined;
  /** Swarm hasn't begun yet to replace the copies of the services it updates. */
  waiting = false;
  readonly name: string;
  readonly #plan: DeployPlan;
  readonly #nodes: readonly [data: string, other: string];
  /** Each data service's stack variables. */
  readonly #variables: ReturnType<typeof portainerSecretVariables>;
  readonly #dataServices: readonly string[];
  readonly #oneShots: readonly string[];
  /** Every value a data service had, by service. */
  readonly #known = new Map<string, Set<string>>();
  #ids = 0;

  /** The stack of `plan` from its rendered file, its data on the first of `nodes`. */
  constructor(plan: DeployPlan, file: string, nodes: readonly [data: string, other: string]) {
    this.name = `opscrew-${plan.app.name}`;
    this.#plan = plan;
    this.#nodes = nodes;
    this.#variables = portainerSecretVariables(plan);
    this.#dataServices = swarmDataServices(plan);
    this.#oneShots = swarmOneShots(plan);
    this.#read(file);
  }

  /** `docker stack deploy` with `values` as the stack's environment, of `file` when it changed. */
  deploy(values: Env, file?: string): void {
    if (file !== undefined) this.#read(file);
    for (const { service, variable } of this.#variables) this.#know(service, values[variable]);
    for (const [name, service] of this.services) {
      const env = Object.fromEntries(
        Object.entries(service.template).flatMap(([key, text]): [string, string][] => {
          // A variable passed on alone stays unset without a value.
          if (text === null) return values[key] === undefined ? [] : [[key, values[key]]];
          const used = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
          return [[key, String(text).replace(used, (_, variable) => values[variable] ?? "")]];
        }),
      );
      if (service.copies.length === 0) {
        service.env = env;
        for (let i = 0; i < service.replicas; i += 1) service.copies.push(this.#start(name, env));
        continue;
      }
      if (!isDeepStrictEqual(env, service.env)) {
        service.before = service.env;
        service.env = env;
      }
      // A deploy updates every service, which forgets how the update before went.
      delete service.update;
      if (service.copies.some((copy) => !copy.ends && copy.env !== service.env)) {
        service.update = "updating";
      }
    }
  }

  /** Swarm goes one copy further with each service it updates. */
  tick(): void {
    if (this.waiting) return;
    for (const [name, service] of this.services) {
      for (const copy of service.copies) {
        if (copy.ends && copy.node !== this.unreachable) copy.state = "shutdown";
        if (copy.state === "starting" && this.#healthy(name, copy)) copy.state = "running";
      }
      if (service.update !== "updating") continue;
      const old = service.copies.find((copy) => !copy.ends && copy.env !== service.env);
      if (old === undefined) {
        service.update = "completed";
        continue;
      }
      if (name === this.broken || this.#lockedOut(name, service.env)) {
        for (const copy of service.copies) if (copy.env === service.env) copy.ends = true;
        service.env = service.before ?? {};
        while (service.copies.filter((copy) => !copy.ends).length < service.replicas) {
          service.copies.push(this.#start(name, service.env));
        }
        service.update = "rollback_completed";
        continue;
      }
      old.ends = true;
      if (this.#data(name)) old.state = "shutdown";
      service.copies.push(this.#start(name, service.env, old.node));
    }
  }

  /** The copies of `name` end by themselves, and Swarm starts others with the same settings. */
  restart(name: string): void {
    const service = this.services.get(name);
    if (service === undefined) throw new Error(`The stack has no ${name}.`);
    const ended = service.copies.filter(runs);
    for (const copy of ended) copy.state = "shutdown";
    for (const { node } of ended) service.copies.push(this.#start(name, service.env, node));
  }

  /** `docker service rollback`: every copy of `name` gets the settings before its last update. */
  rollBack(name: string): void {
    const service = this.services.get(name);
    if (service?.before === undefined) throw new Error(`${name} has no settings to go back to.`);
    [service.before, service.env] = [service.env, service.before];
    service.update = "updating";
    for (let i = 0; i <= service.replicas; i += 1) this.tick();
  }

  /** What `command` with `env` does in the running container `id`; its exit code. */
  exec(id: string, command: readonly string[], env: Readonly<Env>): number {
    const [name, copy] = this.#copy(id);
    if (!runs(copy) || copy.ends) throw new Error(`No such container: ${id}`);
    const service = this.#plan.services.find((one) => one.name === name) as PlanService;
    const accepted = this.accepts.get(name) as Set<string>;
    const { OPSCREW_OLD: from = "", OPSCREW_NEW: to = "" } = env;
    this.#know(name, to);
    const ctx = { plan: this.#plan, service, secretRef: () => "" };
    const has = (steps: readonly RotationStep[]) =>
      steps.some((step) => isDeepStrictEqual("run" in step ? step.run : step, command));
    for (const rotation of serviceRotation(service).secrets) {
      if (has(rotation.begin(ctx))) {
        if (!accepted.has(from) && !accepted.has(to)) return 1;
        this.#accept(name, rotation.mode === "swap" ? [to] : [...accepted, to]);
        if (copy.login !== undefined) copy.login = to;
      } else if (has(rotation.finish(ctx))) {
        this.#accept(
          name,
          [...accepted].filter((value) => value !== from),
        );
      }
    }
    return 0;
  }

  /** The service the container `id` belongs to. */
  serviceOf(id: string): string {
    return this.#copy(id)[0];
  }

  /** The containers Docker lists, every node's (as Portainer's agent answers). */
  containers() {
    return [...this.services].flatMap(([name, { copies }]) =>
      copies.map((copy) => ({
        id: copy.id,
        running: runs(copy),
        publishedPorts: [],
        swarm: { stack: this.name, service: `${this.name}_${name}`, node: copy.node },
      })),
    );
  }

  /** Docker's `GET /services` and `GET /tasks`, as the state is read from them. */
  answer(what: "services" | "tasks"): unknown[] {
    const spec = (env: Env) => ({
      ContainerSpec: {
        Image: "ghcr.io/acme/shop",
        Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      },
    });
    if (what === "services") {
      this.tick();
      return [...this.services].map(([name, { env, replicas, update }]) => ({
        ID: `service-${name}`,
        Spec: {
          Name: `${this.name}_${name}`,
          TaskTemplate: spec(env),
          Mode: { Replicated: { Replicas: replicas } },
        },
        ...(update === undefined ? {} : { UpdateStatus: { State: update } }),
      }));
    }
    return [...this.services].flatMap(([name, { copies }]) =>
      copies.map(({ id, env, state }) => ({
        ID: id,
        ServiceID: `service-${name}`,
        Spec: spec(env),
        Status: {
          State: state,
          ...(state === "complete" ? { ContainerStatus: { ExitCode: 0 } } : {}),
        },
      })),
    );
  }

  /** The environments of the copies that run now, of `name` or of every service. */
  running(name?: string): Env[] {
    return [...this.services]
      .filter(([each]) => name === undefined || each === name)
      .flatMap(([, { copies }]) => copies)
      .filter(({ state }) => state === "running")
      .map(({ env }) => env);
  }

  /** The services of the stack file `file`, beside those the stack has. */
  #read(file: string): void {
    for (const [name, service] of Object.entries((parse(file) as StackFile).services)) {
      const template = service.environment ?? {};
      const { replicas } = service.deploy;
      const known = this.services.get(name);
      if (known === undefined) this.services.set(name, { template, env: {}, replicas, copies: [] });
      else known.template = template;
    }
  }

  #data(name: string): boolean {
    return this.#dataServices.includes(name);
  }

  #start(name: string, env: Env, node?: string): FakeCopy {
    this.#ids += 1;
    const data = this.#data(name);
    const [here, other] = this.#nodes;
    const secrets = this.#variables.filter(({ service }) => service === name);
    const kind = this.#plan.services.find((one) => one.name === name)?.kind;
    // The data of some keeps their logins; the others take the value they start with, and only it.
    const kept = kind !== undefined && serviceSpec(kind).loginInData === true;
    const logins = this.#logins(env, name);
    if (secrets.length > 0 && !(kept && this.accepts.has(name))) this.#accept(name, logins);
    const copy: FakeCopy = {
      id: `task${this.#ids}`,
      node: node ?? (data || this.#ids % 2 === 0 ? here : other),
      env,
      state: this.#oneShots.includes(name) ? "complete" : "running",
      login: kind !== undefined && CHECKS_LOGIN.includes(kind) ? logins[0] : undefined,
    };
    return this.#healthy(name, copy) ? copy : { ...copy, state: "starting" };
  }

  /** Whether the health check of `copy`, one of `name`'s, passes. */
  #healthy(name: string, { login }: FakeCopy): boolean {
    return login === undefined || this.accepts.get(name)?.has(login) === true;
  }

  #know(service: string, value: string | undefined): void {
    if (value === undefined || value === "") return;
    this.#known.set(service, (this.#known.get(service) ?? new Set()).add(value));
  }

  /** The values of `service` that `env` logs in with. */
  #logins(env: Env, service: string): string[] {
    return [...(this.#known.get(service) ?? [])].filter((value) =>
      Object.values(env).some((text) => text.includes(value)),
    );
  }

  /** Whether a copy of `name` with `env` can't log in to a data service. */
  #lockedOut(name: string, env: Env): boolean {
    if (this.#data(name) || this.#oneShots.includes(name)) return false;
    return [...this.accepts].some(([service, accepted]) =>
      this.#logins(env, service).some((value) => !accepted.has(value)),
    );
  }

  /** `service` accepts `values` alone from now on. */
  #accept(service: string, values: readonly string[]): void {
    const gone = [...(this.accepts.get(service) ?? [])].filter((value) => !values.includes(value));
    this.accepts.set(service, new Set(values));
    const spec = this.#plan.services.find((one) => one.name === service) as PlanService;
    if (serviceRotation(spec).secrets.some(({ mode }) => mode !== "dual")) return;
    for (const [name, { copies }] of this.services) {
      if (this.#data(name)) continue;
      for (const { id, env, state } of copies) {
        if (state !== "running") continue;
        if (this.#logins(env, service).some((value) => gone.includes(value))) {
          this.dropped.push(`${name} (${id}) still logs in to ${service} with a value it dropped`);
        }
      }
    }
  }

  #copy(id: string): [string, FakeCopy] {
    for (const [name, { copies }] of this.services) {
      const copy = copies.find((one) => one.id === id);
      if (copy !== undefined) return [name, copy];
    }
    throw new Error(`No such container: ${id}`);
  }
}
