/**
 * Which server takes a push in a move of an app with `runner: server` (#774, T12210): GitHub gives
 * the deploy job to a runner with the label, so it is on one runner at most, whatever step stops.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable, generateAgeIdentity } from "@opscrew/core";
import {
  ageArmor,
  dotenvxKeyPair,
  openPgpMessage,
  sealDotenvx,
  sopsDotenv,
  sopsSection,
  sopsValue,
} from "@opscrew/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { cliAnswer, listedRunner, OLD_IPV4 } from "../testing";
import { NEW_IPV4 } from "./__fixtures__/pairs";
import {
  type CloudHost,
  type Kinds,
  LABEL,
  NEW_RUNNER,
  nameOn,
  OLD_RUNNER,
  type RunnerMove,
  runnerMove,
} from "./__fixtures__/runners";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import { runRetarget } from "./run";
import { forgetRunner, moveRunnerLabel } from "./runner";
import { moveOf } from "./session";
import { moveSide } from "./sides";
import { deployStep, prepareStep } from "./steps";

/** What the approval and the warning say of a push in between. */
const FIRST = /may run first on [^;]*new server[^;]*; the move deploys again after it/;

/** The host plans applied on the new server. */
const applies = (h: RunnerMove) => (h.to === "own" ? h.own.applies : h.cloud.applies);
/** From now on the new server's runner has its key, so no plan makes one. */
function keepsItsKey(h: RunnerMove) {
  const host: Pick<CloudHost, "apply"> = h.to === "own" ? h.own : h.cloud;
  const apply = host.apply.bind(host);
  host.apply = async (...args) => {
    const result = await apply(...args);
    return { ...result, applied: result.applied.filter((id) => id !== "runner-sops") };
  };
}
/** The whole deploy step of the new side. */
async function deployed(h: RunnerMove) {
  expect(await deployStep(h.session, {})).toBeUndefined();
}
const abort = (h: RunnerMove) =>
  abortRetarget(h.deps, { services: h.services, confirm: async () => true });
/** Whether the GitHub secrets were written for a side (the values alone may be the same). */
const secretsAsked = (h: RunnerMove) =>
  h.events.some((e) => e.type === "approval" && e.kind === "github-secrets");
const labelAsks = (h: RunnerMove) =>
  h.handler.requests.filter((request) => request.kind === "github-settings");

describe.skipIf(!findExecutable("git"))("the server's runner in a move (#774)", () => {
  for (const kinds of [
    ["hetzner", "own"],
    ["own", "hetzner"],
  ] as Kinds[]) {
    describe(`from ${kinds[0]} to ${kinds[1]}`, () => {
      let h: RunnerMove;
      beforeEach(async () => {
        h = await runnerMove(kinds);
      });

      it("the label comes off the old server's, then the new one is installed and takes the deploys", async () => {
        await deployed(h);
        expect(moveOf(h.session).step).toBe("deployed");
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
        expect(h.github.runs).toHaveLength(1);
        // The old server's runner stays there, idle, for an abort.
        expect(h.api.runners.map(({ name }) => name)).toEqual([OLD_RUNNER, NEW_RUNNER]);
        // One approval, which says who is meant and what a push does.
        expect(labelAsks(h)).toHaveLength(1);
        const [asked] = labelAsks(h);
        for (const part of [OLD_RUNNER, NEW_RUNNER, LABEL, "waits at GitHub", "24 hours"]) {
          expect(asked?.details).toContain(part);
        }
        expect(asked?.details).toMatch(FIRST);
        for (const address of [OLD_IPV4, NEW_IPV4]) expect(asked?.details).not.toContain(address);
      });

      it("the app's marker is there before the runner, and the secrets change after it", async () => {
        const order: string[] = [];
        const note = h.api.note.bind(h.api);
        h.api.note = () => {
          note();
          const marked = h.events.some((e) => e.type === "remote" && e.op === "mark waiting");
          order.push(`${h.api.who()} ${marked} ${secretsAsked(h)}`);
        };
        await deployed(h);
        expect(order).toEqual(["nobody true false", "new true false"]);
      });

      it("a second run asks and changes nothing", async () => {
        await deployStep(h.session, {});
        const before = [labelAsks(h).length, applies(h).length, h.api.servers.length];
        await deployStep(h.session, {});
        expect([labelAsks(h).length, applies(h).length, h.api.servers.length]).toEqual(before);
      });

      it("a refused change of the label leaves the deploys on the old server", async () => {
        h.handler.answer = (request) => request.kind !== "github-settings";
        await expect(deployStep(h.session, {})).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.servers).toEqual(["old"]);
        expect(applies(h)).toEqual([]);
        expect(secretsAsked(h)).toBe(false);
      });

      it("a refused host plan leaves a push waiting, and says so; another run or an abort ends it", async () => {
        h.handler.answer = (request) => request.kind !== "host-apply";
        await expect(deployStep(h.session, {})).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.who()).toBe("nobody");
        expect(h.reporter.text()).toContain("a push waits at GitHub for up to 24 hours");
        expect(h.reporter.text()).toMatch(FIRST);
        h.handler.answer = () => true;
        await deployStep(h.session, {});
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
        expect(labelAsks(h)).toHaveLength(1);
      });

      it("a label GitHub won't take off leaves the deploys on the old server, and no push is said to wait", async () => {
        h.api.removeRunnerLabel = async () => {
          throw new Error("GitHub is down");
        };
        await expect(deployStep(h.session, {})).rejects.toThrow("GitHub is down");
        expect(h.api.who()).toBe("old");
        expect(h.reporter.text()).not.toContain("No runner takes the deploys");
      });

      it("an abort while no runner has it gives it back to the old server's", async () => {
        h.handler.answer = (request) => request.kind !== "host-apply";
        await expect(deployStep(h.session, {})).rejects.toThrow();
        h.handler.answer = () => true;
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        expect(h.api.servers).toEqual(["old", "nobody", "old"]);
      });

      it("an abort after the new runner took the deploys: off it, back to the old, then it goes", async () => {
        await deployed(h);
        h.events.length = 0;
        // The secrets name the old side again before any runner changes: a push queued from then on
        // may wait, and deploys there with the right values.
        const note = h.api.note.bind(h.api);
        const secretsFirst: boolean[] = [];
        h.api.note = () => {
          note();
          secretsFirst.push(secretsAsked(h));
        };
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        expect(secretsFirst.slice(0, 2)).toEqual([true, true]);
        expect(h.api.servers).toEqual(["old", "nobody", "new", "nobody", "old"]);
        // Its registration goes by its name: it has no label any more.
        expect(h.api.runners.map(({ name }) => name)).toEqual([OLD_RUNNER]);
      });

      it("an abort before the deploy step changes nothing at GitHub", async () => {
        expect(await abort(h)).toMatchObject({ step: "aborted" });
        expect(h.api.servers).toEqual(["old"]);
        expect(labelAsks(h)).toEqual([]);
      });

      it("an abort whose label change is refused changes no secret, and the next one ends it", async () => {
        await deployed(h);
        h.events.length = 0;
        h.handler.answer = (request) => request.kind !== "github-settings";
        await expect(abort(h)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.who()).toBe("new");
        expect(secretsAsked(h)).toBe(false);
        h.handler.answer = () => true;
        expect(await abort(h)).toMatchObject({ step: "aborted" });
        expect(h.api.who()).toBe("old");
      });

      it("an abort after a failed first deploy, stopped between the two label calls, goes on", async () => {
        h.github.conclusion = "failure";
        await expect(deployStep(h.session, {})).rejects.toThrow();
        expect(h.api.who()).toBe("new");
        const give = h.api.addRunnerLabel.bind(h.api);
        h.api.addRunnerLabel = async () => {
          throw new Error("GitHub is down");
        };
        await expect(abort(h)).rejects.toThrow("GitHub is down");
        expect(h.api.who()).toBe("nobody");
        h.api.addRunnerLabel = give;
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        expect(h.api.servers).toEqual(["old", "nobody", "new", "nobody", "old"]);
      });

      it("a script with another plan's hash stops with the label where it was", async () => {
        Object.assign(h.deps, { interactive: false });
        h.handler.answer = cliAnswer(() => h.cli);
        h.cli.approve = "0".repeat(64);
        h.session.approve = h.cli.approve;
        const stop = await deployStep(h.session, {});
        expect(stop?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(stop?.next.join(" ")).not.toContain("waits at GitHub");
        expect(h.api.servers).toEqual(["old"]);
        expect(labelAsks(h)).toEqual([]);
      });

      it("every run says that a push waits while no runner has the label, a script's stop too", async () => {
        h.handler.answer = (request) => request.kind !== "host-apply";
        for (const time of [1, 2]) {
          await expect(deployStep(h.session, {})).rejects.toMatchObject({
            code: "APPROVAL_REFUSED",
          });
          expect(h.reporter.text().split("No runner takes the deploys of shop now")).toHaveLength(
            time + 1,
          );
        }
        Object.assign(h.deps, { interactive: false });
        const stop = await deployStep(h.session, {});
        expect(stop?.pendingPlanHash).toBeDefined();
        expect(stop?.next.join(" ")).toContain("a push waits at GitHub for up to 24 hours");
      });

      it("stops when another runner has the label again after the move, and names it", async () => {
        const list = h.api.listRunners.bind(h.api);
        h.api.listRunners = async (...args: Parameters<typeof list>) =>
          (await list(...args)).map((runner) =>
            runner.name === OLD_RUNNER && h.api.who() === "new"
              ? { ...runner, labels: ["self-hosted", LABEL] }
              : runner,
          );
        await expect(deployStep(h.session, {})).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining(OLD_RUNNER),
          hint: expect.stringContaining("Settings → Actions → Runners"),
        });
        expect(secretsAsked(h)).toBe(false);
      });

      it("a move that OpsCrew 0.2.18 took past its deploy step gets its label before the window", async () => {
        if (kinds[1] === "own") {
          // It installed the runner with the server's first host plan, and left the old one's label.
          await deployed(h);
          h.api.runners = [listedRunner(1, OLD_RUNNER, LABEL), listedRunner(2, NEW_RUNNER, LABEL)];
        } else {
          // A server OpsCrew created got none.
          h = await runnerMove(kinds, { step: "deployed" });
        }
        h.handler.requests.length = 0;
        h.handler.answer = ({ kind }) => kind === "github-settings" || kind === "host-apply";
        await runRetarget(h.deps, { services: h.services }).catch(() => undefined);
        expect(h.api.who()).toBe("new");
        expect(h.handler.requests[0]?.kind).toBe("github-settings");
        expect(labelAsks(h)[0]?.details).not.toContain("the move deploys again after it");
        expect(h.reporter.text()).toContain("`gh workflow run opscrew-deploy.yml");
        // Another run finds it there.
        await runRetarget(h.deps, { services: h.services }).catch(() => undefined);
        expect(labelAsks(h)).toHaveLength(1);
      });

      it("a script stops at the host plan's hash with the label where it was", async () => {
        Object.assign(h.deps, { interactive: false });
        h.handler.answer = cliAnswer(() => h.cli);
        const stop = await deployStep(h.session, {});
        expect(stop?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(h.api.servers).toEqual(["old"]);
        h.cli.approve = stop?.pendingPlanHash ?? "";
        h.session.approve = h.cli.approve;
        await deployStep(h.session, {});
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
      });
    });
  }

  it("the own server's first host plan has no runner, so it can take no push yet", async () => {
    const h = await runnerMove(["hetzner", "own"], { step: "renamed" });
    expect(await prepareStep(h.session, {})).toBeUndefined();
    expect(moveOf(h.session).step).toBe("created");
    expect(h.api.servers).toEqual(["old"]);
    expect(h.own.applies.flatMap(({ plan }) => plan.steps.map(({ id }) => id))).not.toContain(
      "github-runner",
    );
  });

  it("the own server's first host plan asks for no key of the encrypted file, and has none", async () => {
    const path = ".env.production";
    const { privateKey, publicKey } = dotenvxKeyPair();
    const h = await runnerMove(["hetzner", "own"], {
      step: "renamed",
      environment: { runner: "server", encryptedEnvFile: path },
    });
    await writeFile(
      join(h.root, path),
      `DOTENV_PUBLIC_KEY="${publicKey}"\nA="${sealDotenvx(privateKey, "a")}"\n`,
    );
    await h.git(h.root, "add", path);
    await h.git(h.root, "commit", "-q", "-m", "the app's values");
    await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
    let asked = 0;
    h.services.askEncryptedKey = async () => {
      asked++;
      return privateKey;
    };
    expect(await prepareStep(h.session, {})).toBeUndefined();
    expect(asked).toBe(0);
    expect(await moveRunnerLabel(h.session, moveSide(h.session, "new"))).toBeUndefined();
    expect(asked).toBe(1);
    const given = h.own.applies.map(({ options }) => options.secrets?.runnerKey !== undefined);
    expect(given.slice(0, -1)).not.toContain(true);
    expect(given.at(-1)).toBe(true);
  });

  it("finds the old runner whose name was made from a private address", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    const other = nameOn("10.0.0.2");
    h.api.runners = [listedRunner(1, other, LABEL)];
    await deployed(h);
    expect(labelAsks(h)[0]?.details).toContain(`${other} on`);
    expect(labelAsks(h)[0]?.details).toContain("the only other runner of this app and environment");
    await abort(h);
    expect(h.api.runners).toMatchObject([{ name: other }]);
    expect(h.api.who()).toBe("old");
  });

  it("stops and names them when several runners could be the old server's, also one without the label", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    const [one, two] = [nameOn("10.0.0.2"), nameOn("10.0.0.3")];
    h.api.runners = [
      listedRunner(1, one, LABEL),
      { ...listedRunner(2, two, LABEL), labels: ["self-hosted"] },
    ];
    await expect(deployStep(h.session, {})).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`${one} and ${two}`),
    });
    expect(labelAsks(h)).toEqual([]);
    expect(h.api.servers).toEqual(["old"]);
    expect(applies(h)).toEqual([]);
  });

  it("without the old runner at GitHub, an abort says what brings it back", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    h.api.runners = [];
    await deployed(h);
    expect(labelAsks(h)).toEqual([]);
    await abort(h);
    expect(h.api.who()).toBe("nobody");
    expect(h.reporter.text()).toContain("`opscrew provision` installs the runner again");
  });

  it("warns on an abort when a push may have waited for the new runner with its secrets", async () => {
    const h = await runnerMove(["hetzner", "own"]);
    await deployed(h);
    h.api.runners = h.api.runners.map((runner) =>
      runner.name === NEW_RUNNER ? { ...runner, status: "offline" } : runner,
    );
    const run = (id: number, status: string) => ({
      id,
      status,
      conclusion: null,
      htmlUrl: `https://github.com/acme/shop/actions/runs/${id}`,
      headSha: "a".repeat(40),
      createdAt: "2026-11-06T12:30:00Z",
    });
    Object.assign(h.github, {
      listWorkflowRuns: async () => [run(7, "queued"), run(6, "completed")],
    });
    await abort(h);
    const said = h.reporter.text();
    expect(said).toContain("was queued with the secrets of");
    expect(said).toContain("actions/runs/7");
    expect(said).not.toContain("actions/runs/6");
    expect(said).toContain("`gh workflow run opscrew-deploy.yml --repo acme/shop --ref main`");
  });

  it("the finish deletes the old runner's registration, or names it when GitHub refuses", async () => {
    for (const refuses of [undefined, new Error("GitHub said no")]) {
      const h = await runnerMove(["hetzner", "own"], { step: "switched", dns: "none" });
      h.hosts.host(NEW_IPV4).caddy = true;
      h.api.refuses = refuses;
      h.api.runners = [
        { ...listedRunner(1, OLD_RUNNER, LABEL), labels: ["self-hosted"] },
        listedRunner(2, NEW_RUNNER, LABEL),
      ];
      const result = await finishRetarget(h.deps, {
        services: h.services,
        confirm: async () => true,
      });
      expect(result).toMatchObject({ step: "finished" });
      expect(h.api.runners.some(({ name }) => name === OLD_RUNNER)).toBe(refuses !== undefined);
      expect(h.reporter.text().includes(`The self-hosted runner ${OLD_RUNNER}`)).toBe(
        refuses !== undefined,
      );
      expect(h.api.who()).toBe("new");
    }
  });

  for (const kinds of [
    ["hetzner", "own"],
    ["own", "hetzner"],
  ] as Kinds[]) {
    it(`stops until the encrypted file is open to the new runner's key, to ${kinds[1]}`, async () => {
      const path = "secrets/production.env";
      const h = await runnerMove(kinds, {
        environment: { runner: "server", encryptedEnvFile: path },
      });
      const key = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
      h.newKey.age = key;
      const push = async (text: string) => {
        await mkdir(dirname(join(h.root, path)), { recursive: true });
        await writeFile(join(h.root, path), text);
        await h.git(h.root, "add", path);
        await h.git(h.root, "commit", "-q", "-m", "the app's values");
        await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
      };
      const file = sopsDotenv({ A: "" });
      await push(file);
      // Also a run after one that was cut off once the runner was there.
      for (let time = 0; time < 2; time++) {
        const stop = await deployStep(h.session, {});
        expect(stop).toMatchObject({ step: "created", done: false });
        expect(stop?.next.join(" ")).toContain(key);
        expect(stop?.next.join(" ")).toContain(`sops updatekeys ${path}`);
        expect(h.github.runs).toEqual([]);
      }
      const side = moveSide(h.session, "new");
      await push(file.replace(/age1[a-z0-9]{58}/, key));
      expect(await moveRunnerLabel(h.session, side)).toBeUndefined();
      // A file with a shared key waits for none: the runner gets that key.
      const { privateKey, publicKey } = dotenvxKeyPair();
      await push(`DOTENV_PUBLIC_KEY="${publicKey}"\nA="${sealDotenvx(privateKey, "a")}"\n`);
      h.deps.env = { ...h.deps.env, DOTENV_PRIVATE_KEY: privateKey };
      expect(await moveRunnerLabel(h.session, side)).toBeUndefined();
      expect(applies(h).at(-1)?.options.secrets?.runnerKey).toBeDefined();
    });

    it(`stops once for a file that doesn't name its keys, to ${kinds[1]}`, async () => {
      for (const [path, text, step] of [
        ["production.env.age", ageArmor("the app's values"), "one more `-r`"],
        ["production.env.secret", openPgpMessage(), "git secret tell"],
      ] as const) {
        const h = await runnerMove(kinds, {
          environment: { runner: "server", encryptedEnvFile: path },
        });
        await writeFile(join(h.root, path), text);
        await h.git(h.root, "add", path);
        await h.git(h.root, "commit", "-q", "-m", "the app's values");
        await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
        const stop = await deployStep(h.session, {});
        expect(stop).toMatchObject({ step: "created", done: false });
        expect(stop?.next.join(" ")).toContain(step);
        expect(stop?.next.join(" ")).toContain("until the move is finished");
        expect(h.github.runs).toEqual([]);
        expect(h.api.who()).toBe("new");
        // The runner has its key now, so nothing is made and the move goes on.
        const plan = applies(h).at(-1)?.plan;
        expect(plan?.steps.find(({ id }) => id === "runner-sops")?.state).toBe("change");
        keepsItsKey(h);
        expect(await moveRunnerLabel(h.session, moveSide(h.session, "new"))).toBeUndefined();
        // Once the old server is gone, its key has to go too.
        expect((await forgetRunner(h.session, "old", OLD_RUNNER)).join(" ")).toContain(
          `If ${path} is open to the key of the runner on`,
        );
      }
    });

    it(`still stops once when the run that made the key failed after it, to ${kinds[1]}`, async () => {
      const path = "production.env.age";
      const fails = {
        "GitHub doesn't list the runner yet": (h: RunnerMove) => {
          const applied = h.api.applied.bind(h.api);
          h.api.applied = (plan) => {
            const facts = applied(plan);
            const made = h.api.runners;
            h.api.runners = made.filter(({ name }) => name !== NEW_RUNNER);
            later.push(() => {
              h.api.runners = made;
              h.api.applied = applied;
            });
            return facts;
          };
        },
        "the branch can't be read": (h: RunnerMove) => {
          const { runner } = h.deps;
          const run = runner.run.bind(runner);
          runner.run = async (command, args, options) =>
            args.includes("fetch")
              ? { exitCode: 1, stdout: "", stderr: "" }
              : run(command, args, options);
          later.push(() => {
            runner.run = run;
          });
        },
        "the connection ends right after the key": (h: RunnerMove) => {
          const host: Pick<CloudHost, "apply"> = h.to === "own" ? h.own : h.cloud;
          const apply = host.apply.bind(host);
          host.apply = async (...args) => {
            await apply(...args);
            throw new Error("the connection was lost");
          };
          later.push(() => {
            host.apply = apply;
          });
        },
      };
      const later: (() => void)[] = [];
      for (const [name, fail] of Object.entries(fails)) {
        const h = await runnerMove(kinds, {
          environment: { runner: "server", encryptedEnvFile: path },
        });
        h.newKey.age = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
        await writeFile(join(h.root, path), ageArmor("the app's values"));
        await h.git(h.root, "add", path);
        await h.git(h.root, "commit", "-q", "-m", "the app's values");
        await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
        fail(h);
        await expect(deployStep(h.session, {}), name).rejects.toThrow();
        const made = applies(h)
          .at(-1)
          ?.plan.steps.find(({ id }) => id === "runner-sops");
        expect(made?.state, name).toBe("change");
        for (const undo of later.splice(0)) undo();
        keepsItsKey(h);
        h.reporter.lines.length = 0;
        const stop = await deployStep(h.session, {});
        expect(stop, name).toMatchObject({ step: "created", done: false });
        expect(stop?.next.join(" "), name).toContain("one more `-r`");
        // This run made no key, so it reads the one that is there.
        expect(h.reporter.text(), name).toContain(h.newKey.age);
        expect(h.github.runs, name).toEqual([]);
        // Said once: the next run goes on.
        expect(await moveRunnerLabel(h.session, moveSide(h.session, "new")), name).toBeUndefined();
      }
    });

    it(`stops for a file the app reads that SOPS didn't encrypt to the new key, to ${kinds[1]}`, async () => {
      const path = "config/service.enc.json";
      const h = await runnerMove(kinds, {
        environment: {
          runner: "server",
          encryptedFiles: [{ file: path, mountPath: "/app/service.json" }],
        },
      });
      h.newKey.age = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
      await mkdir(dirname(join(h.root, path)), { recursive: true });
      await writeFile(
        join(h.root, path),
        JSON.stringify({ token: sopsValue("token"), sops: sopsSection() }, null, 2),
      );
      await h.git(h.root, "add", path);
      await h.git(h.root, "commit", "-q", "-m", "the app's file");
      await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
      const stop = await deployStep(h.session, {});
      expect(stop?.next.join(" ")).toContain(h.newKey.age);
      expect(stop?.next.join(" ")).toContain(`sops updatekeys ${path}`);
      expect(h.github.runs).toEqual([]);
    });
  }

  it("with `runner: github` no runner is read, asked for or installed", async () => {
    const h = await runnerMove(["hetzner", "own"], { environment: { runner: "github" } });
    h.github.runsOn = undefined;
    await deployed(h);
    await abort(h);
    expect(h.api.calls).toEqual([]);
    expect(labelAsks(h)).toEqual([]);
  });
});
