import { EventEmitter } from "node:events";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { MemoryReporter } from "../testing/deps";
import { beforeStopping, sayingAtTheEnd } from "./run-end";

const redactor = new Redactor();
redactor.addLiteral("not-for-anyone", "a login");
const GONE = { said: "The files in x are deleted already.", next: "Run it again." };

function fakeProcess(platform: NodeJS.Platform = "linux") {
  const ended: unknown[] = [];
  const proc = Object.assign(new EventEmitter(), {
    platform,
    pid: 7,
    kill: (pid: number, signal: string) => ended.push([pid, signal]) > 0,
    exit: (code: number) => {
      ended.push(code);
    },
  });
  return { proc, ended, as: proc as unknown as NonNullable<Parameters<typeof sayingAtTheEnd>[2]> };
}

describe("beforeStopping", () => {
  it("runs its last step once, then ends the process as the signal would", () => {
    for (const [platform, end_] of [
      ["linux", [7, "SIGTERM"]],
      ["win32", 0xc000013a],
    ] as const) {
      const { proc, ended, as } = fakeProcess(platform);
      let ran = 0;
      beforeStopping(() => {
        ran += 1;
      }, as);
      proc.emit("SIGTERM", "SIGTERM");
      proc.emit("SIGTERM", "SIGTERM");
      expect(ran).toBe(1);
      expect(ended[0]).toEqual(end_);
    }
  });

  it("runs nothing once it stopped listening", () => {
    const { proc, ended, as } = fakeProcess();
    beforeStopping(() => ended.push("last"), as)();
    proc.emit("SIGINT", "SIGINT");
    expect(ended).toEqual([]);
  });
});

describe("109 what each end of a run says", () => {
  const deps = () => ({ redactor, reporter: new MemoryReporter() });

  it("leaves an error alone until something is noted, or when it isn't true", async () => {
    const error = new OpsCrewError("ENGINE_FAILED", "No. Nothing was changed.");
    const fails = () => Promise.reject(error);
    await expect(sayingAtTheEnd(deps(), fails)).rejects.toBe(error);
    await expect(
      sayingAtTheEnd(deps(), (end) => {
        end.says({ ...GONE, holds: async () => false });
        return fails();
      }),
    ).rejects.toBe(error);
  });

  it("says it with any error, and no longer that nothing changed", async () => {
    for (const [error, message, hint] of [
      [
        new OpsCrewError("PLAN_NOT_APPROVED", "Not approved. Nothing was changed in AWS.", {
          hint: "Look.",
        }),
        "Not approved. The files in x are deleted already.",
        "Look. Run it again.",
      ],
      [
        new Error("bad login not-for-anyone"),
        expect.stringMatching(/^bad login (?!not-for).+ The files in x are deleted already\.$/),
        "Run it again.",
      ],
    ] as const) {
      await expect(
        sayingAtTheEnd(deps(), (end) => {
          end.says({ said: "Some of them may be." });
          end.says(GONE);
          return Promise.reject(error);
        }),
      ).rejects.toMatchObject({ message, hint });
    }
  });

  it("says it at a Ctrl-C and ends the process, and listens no longer afterwards", async () => {
    for (const [platform, end_] of [
      ["linux", [7, "SIGINT"]],
      ["win32", 0xc000013a],
    ] as const) {
      const { proc, ended, as } = fakeProcess(platform);
      const all = deps();
      await sayingAtTheEnd(
        all,
        async (end) => {
          expect(proc.listenerCount("SIGINT")).toBe(0);
          end.says({ ...GONE, stopped: "The files in x may be deleted already." });
          proc.emit("SIGINT", "SIGINT");
        },
        as,
      );
      expect(all.reporter.text()).toContain(
        "Stopped. The files in x may be deleted already. Run it again.",
      );
      expect(ended[0]).toEqual(end_);
      expect(proc.listenerCount("SIGINT") + proc.listenerCount("SIGTERM")).toBe(0);
    }
  });

  it("leaves the end to another listener, also to one that waits to be the last", async () => {
    const { proc, ended, as } = fakeProcess();
    let cleaned = 0;
    await sayingAtTheEnd(
      deps(),
      async (end) => {
        end.says(GONE);
        proc.prependListener("SIGINT", () => {
          if (proc.listenerCount("SIGINT") === 1) cleaned += 1;
        });
        proc.emit("SIGINT", "SIGINT");
      },
      as,
    );
    expect(cleaned).toBe(1);
    expect(ended).toEqual([]);
  });
});
