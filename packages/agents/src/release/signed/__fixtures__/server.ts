/** A server for the tests of signed releases (feature 123). */
import {
  HostApplyError,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { expect } from "vitest";
import type { SignedReleasesServices } from "../setup";

const ok = (stdout = "", exitCode = 0): CommandResult => ({ exitCode, stdout, stderr: "" });
/** The public half of the read key that the server makes the `name`th time. */
export const readKey = (name: string) => `ssh-ed25519 ${Buffer.from(`read ${name}`).toString("base64")}`;

interface Params {
  deployment: string;
  fresh: boolean;
  program: string;
  service: string;
  timer: string;
  allowedSigners: string;
  knownHosts: string;
  settings: string;
  buildValues: string;
}

/** The app's server, as a look and a host plan of signed releases see it: what is installed there, and who can get on it. */
export class FakeSignedServer {
  installed: Params | undefined;
  number: number | undefined;
  readKey: string | undefined;
  runners: string[] = [];
  /** More keys of the login deploy, by fingerprint. */
  otherKeys: string[] = [];
  deployKey = "";
  /** The fingerprint that is noted there as the old pipeline's key. */
  pipelineKey: string | undefined;
  clockAhead = 0;
  looks = 0;
  looked = "Nothing new to release.";
  readonly applied: HostPlan[] = [];
  /** Stops the next apply: before it changed anything, or with everything in place. */
  stop: "first" | "last" | undefined;
  /** Runs at the start of each apply. */
  onApply: () => Promise<void> = async () => {};
  /** The server doesn't answer. */
  off = false;
  keysMade = 0;

  constructor(private readonly now: () => Date) {}

  readonly remote = {
    run: async (command: string): Promise<CommandResult> => {
      if (this.off) throw new Error("Connection timed out");
      if (command.includes("/looked")) {
        this.looks++;
        const at = (seconds: number) =>
          new Date(Date.UTC(2027, 0, 2, 3, 4, seconds)).toISOString().replace(".000", "");
        return ok(`${at(this.looks)}\n${at(this.looks < 3 ? 0 : 3)} ${this.looked}\n`);
      }
      if (command.includes("pipeline=")) {
        return ok(`${this.pipelineKey === undefined ? "" : `pipeline=${this.pipelineKey}\n`}read=yes\n`);
      }
      return ok(command.includes("signed-releases.look") ? this.#look() : "root\n");
    },
  } as unknown as RemoteExec;

  #look(): string {
    const { installed } = this;
    const file = (name: string, text: string) => [
      `sum.${name}=${sha256Hex(text)}`,
      `text.${name}=${Buffer.from(text).toString("base64")}`,
    ];
    const ways = [
      ...this.runners.map((runner) => `runner=${runner}`),
      ...[this.deployKey, ...this.otherKeys].map((print) => `key=deploy open ${print}`),
    ];
    return [
      ...(installed === undefined
        ? []
        : [
            "installed=yes",
            `sum.program=${sha256Hex(installed.program)}`,
            `sum.service=${sha256Hex(installed.service)}`,
            `sum.timer=${sha256Hex(installed.timer)}`,
            ...file("allowedSigners", installed.allowedSigners),
            ...file("knownHosts", installed.knownHosts),
            ...file("settings", installed.settings),
            `sum.buildValues=${sha256Hex(installed.buildValues)}`,
            `deployment=${installed.deployment}`,
            `number=${this.number ?? "broken"}`,
            `read-key=${this.readKey}`,
            "timer=on",
          ]),
      "git=2.43",
      "ssh=9.6",
      `clock=${Math.round(this.now().getTime() / 1000) + this.clockAhead}`,
      "synchronized=yes",
      ...ways.map((way) => `way.${way}`),
      `ways=${sha256Hex(ways.join("\n"))}`,
      "",
    ].join("\n");
  }

  readonly host: NonNullable<SignedReleasesServices["host"]> = {
    inspect: async () => {
      throw new Error("The signed releases need no inspection.");
    },
    apply: async (_remote, plan, options) => {
      expect(options.approvedHash).toBe(hostPlanHash(plan));
      await this.onApply();
      const stop = this.stop;
      this.stop = undefined;
      if (stop === "first") throw new HostApplyError("COMMAND_FAILED", "The line was cut.", []);
      this.applied.push(plan);
      const [step] = plan.steps;
      if (step?.params.remove === true) {
        this.installed = undefined;
        this.number = undefined;
        this.readKey = undefined;
      } else {
        this.installed = step?.params as unknown as Params;
        if (this.installed.fresh) this.number = 0;
        this.readKey ??= readKey(`${++this.keysMade}`);
      }
      if (stop === "last") throw new HostApplyError("COMMAND_FAILED", "The line was cut.", []);
      return { applied: ["signed-releases"], skipped: [] };
    },
  };
}
