/**
 * A provider and a server `app` for the pool program's tests: the provider's list with a clock of its
 * own, the two files, and the wrapper's rounds. It fails a test when the program does what it never may:
 * delete a server whose copy may serve, or make a second one for a name.
 */
import type {
  CreatedAddition,
  CreatedServer,
  CreateServerRequest,
  Money,
  PoolResource,
  ServerPoolApi,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  newPoolSlots,
  type PoolRecipe,
  type PoolRoundResult,
  parsePoolSlots,
  poolWantedText,
  runPoolRound,
  type WantedName,
} from "./pool";

/** 2026-12-23T12:00:00Z. */
export const NOON = 1_798_027_200;

/** What names `app`'s start in a new {@link World}. */
export const BOOT = "b0075a11-0000-4000-8000-000000000001";

export const RECIPE: PoolRecipe = {
  schemaVersion: 1,
  controller: "pool",
  app: "shop",
  environment: "prod",
  poolId: "0a1b2c3d4e5f",
  provider: "hetzner",
  location: "nbg1",
  startedHours: true,
  apiPrices: true,
  slots: ["web-2", "web-3", "w-2"].map((name) => ({
    name,
    serverType: "cpx22",
    hourlyPrice: { amount: 0.0136, currency: "EUR" },
  })),
};

/** The program was killed: nothing it would have said after that arrives. */
export class Killed extends Error {}

type Call = "list" | "create" | "delete" | "hourlyPrice";

export class World {
  recipe: PoolRecipe;
  /** The provider's clock, in seconds. */
  now = NOON;
  /** What names `app`'s start: `-` where nothing does. */
  bootId = BOOT;
  resources: PoolResource[] = [];
  /** Names whose copy runs: their servers must stay. */
  serving = new Set<string>();
  /** Whether the provider says what time it is. */
  tellsTime = true;
  /** Seconds from a create to a server that is ready; undefined never. */
  boots: number | undefined = 90;
  price: Money | undefined | Error = { amount: 0.0136, currency: "EUR" };
  bootData: string | undefined = "#cloud-config\n";
  wanted: string | undefined;
  slots: string | undefined = newPoolSlots(BOOT);
  calls: string[] = [];
  /** What the next calls do instead of answering. */
  failing: Partial<Record<Call, () => Promise<never> | undefined>> = {};
  /** Kills the program at its n-th call from now, before or after the call took effect. */
  kill: { at: number; when: "before" | "after" } | undefined;
  /** What happens on `app` between two rounds of one run. */
  between: (() => void) | undefined;
  /** What the last run said, over all its rounds. */
  last: PoolRoundResult | undefined;
  private ids = 100;
  private runs = 0;
  private restarts = 0;
  /** What the program did and never may. It catches what a call throws, so the run throws this. */
  private broke: string | undefined;
  /** Killed in this run: the program catches a call's error, so what it says after it is dropped. */
  private dead = false;

  constructor(recipe: Partial<PoolRecipe> = {}) {
    this.recipe = { ...RECIPE, ...recipe };
  }

  server(name: string, more: Partial<CreatedServer> = {}): CreatedServer {
    this.ids += 1;
    const server: CreatedServer = {
      kind: "server",
      id: String(this.ids),
      name,
      serverType: "cpx22",
      location: "nbg1",
      createdAt: iso(this.now),
      ready: false,
      ...more,
    };
    this.resources.push(server);
    return server;
  }

  addition(name: string, kind: CreatedAddition["kind"] = "address"): void {
    this.ids += 1;
    this.resources.push({ kind, id: String(this.ids), name });
  }

  servers(name?: string): CreatedServer[] {
    return this.resources.filter(
      (r): r is CreatedServer => r.kind === "server" && (name === undefined || r.name === name),
    );
  }

  /** What `pool.slots` says of a name. */
  state(name: string): string | undefined {
    return parsePoolSlots(this.slots)?.slots.find((slot) => slot.name === name)?.state;
  }

  want(...names: (string | WantedName)[]): this {
    this.wanted = poolWantedText(
      this.bootId,
      names.map((name) => (typeof name === "string" ? { name, word: "used" } : name)),
    );
    return this;
  }

  /** What an image of `app` made now has. */
  image(): { wanted: string | undefined; slots: string | undefined } {
    return { wanted: this.wanted, slots: this.slots };
  }

  /** `app` starts again: with what it had, or with an image of it that was put back. */
  restart(image = this.image()): void {
    this.restarts += 1;
    this.bootId = `${BOOT.slice(0, -1)}${1 + this.restarts}`;
    this.wanted = image.wanted;
    this.slots = image.slots;
  }

  private never(what: string): never {
    this.broke ??= `The program ${what}.`;
    throw new Error(this.broke);
  }

  private async call<T>(name: Call, detail: string, effect: () => T): Promise<T> {
    if (this.dead) throw new Killed();
    this.calls.push(detail === "" ? name : `${name} ${detail}`);
    if (this.kill !== undefined) {
      this.kill.at -= 1;
      if (this.kill.at === 0) {
        const { when } = this.kill;
        this.kill = undefined;
        this.dead = true;
        if (when === "after") effect();
        throw new Killed();
      }
    }
    await this.failing[name]?.();
    return effect();
  }

  private boot(): void {
    for (const server of this.servers()) {
      const age = this.now - Date.parse(server.createdAt) / 1000;
      if (this.boots !== undefined && age >= this.boots) server.ready = true;
    }
  }

  api: ServerPoolApi = {
    list: () =>
      this.call("list", "", () => {
        this.boot();
        return {
          resources: this.resources.map((r) => ({ ...r })),
          ...(this.tellsTime ? { readAt: iso(this.now) } : {}),
        };
      }),
    create: (request: CreateServerRequest) =>
      this.call("create", request.name, () => {
        if (request.userData !== this.bootData) throw new Error("not this name's first-boot data");
        if (this.servers(request.name).length > 0) this.never(`made two servers ${request.name}`);
        return { ...this.server(request.name, { serverType: request.serverType }) };
      }),
    delete: (name: string) =>
      this.call("delete", name, () => {
        if (this.serving.has(name)) this.never(`deleted ${name}, whose copy serves`);
        this.resources = this.resources.filter((r) => r.name !== name);
        return [] as PoolResource[];
      }),
    hourlyPrice: (serverType: string) =>
      this.call("hourlyPrice", serverType, () => {
        if (this.price instanceof Error) throw this.price;
        return this.price;
      }),
    probe: () => Promise.reject(new Error("the program never probes")),
  };

  /** One run of the wrapper: rounds until the program asks for no other. */
  async run(): Promise<PoolRoundResult | undefined> {
    const result = await this.rounds();
    if (this.broke !== undefined) throw new Error(this.broke);
    return result;
  }

  private async rounds(): Promise<PoolRoundResult | undefined> {
    this.runs += 1;
    this.last = undefined;
    const run = `run-${this.runs}`;
    const said: Pick<PoolRoundResult, "troubles" | "still" | "notes"> = {
      troubles: [],
      still: [],
      notes: [],
    };
    for (let round = 1; round <= 4; round += 1) {
      let result: PoolRoundResult | undefined;
      try {
        result = await runPoolRound({
          recipe: this.recipe,
          api: this.api,
          boot: this.bootId,
          wanted: this.wanted,
          slots: this.slots,
          run,
          firstBoot: async () => this.bootData,
        });
      } catch (error) {
        if (!(error instanceof Killed)) throw error;
      }
      if (this.dead || result === undefined) {
        this.dead = false;
        return undefined;
      }
      if (result.slots !== undefined) this.slots = result.slots;
      said.troubles.push(...result.troubles);
      said.still.push(...result.still);
      said.notes.push(...result.notes);
      this.last = { ...result, ...said, refused: result.refused };
      if (!result.again) return this.last;
      this.between?.();
    }
    throw new Error("the program asked for more than four rounds");
  }

  /** Runs every minute for so many minutes. */
  async minutes(count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      this.now += 60;
      await this.run();
    }
  }

  /** The keys of what the last run found wrong or unfinished. */
  get troubles(): string[] {
    const { troubles = [], still = [] } = this.last ?? {};
    return [...new Set([...troubles.map((t) => t.key), ...still])].sort();
  }

  /** The calls since the last look, without the lists. */
  took(): string[] {
    const calls = this.calls.filter((call) => call !== "list" && !call.startsWith("hourlyPrice"));
    this.calls = [];
    return calls;
  }
}

export const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** A provider's refusal, as its package gives it. */
export const refusal = (text: string) => () =>
  Promise.reject(new OpsCrewError("PROVIDER_ERROR", text));
