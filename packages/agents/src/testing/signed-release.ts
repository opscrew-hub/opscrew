/**
 * An app whose server picks up signed releases (feature 123), with a key that Git on this computer signs
 * with, and a Git host: a bare repository beside the project. Git and ssh-keygen are real.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { type TestFolder, testFolder } from "../publish/__fixtures__/repo";
import { releasedPlan, releaseWorld } from "./release";

const real = new NodeCommandRunner();
const DEPLOYMENT = "abcdefghijklmnopqrstuvwx";
/** The time of the test's clock. */
const NOW = "2026-10-11T12:00:00Z";
/** A time `seconds` later, as the server writes it. */
export const signedAt = (seconds: number): string =>
  new Date(Date.parse(NOW) + seconds * 1000).toISOString().replace(".000", "");

/** Makes keys, each by its name, in a folder that the caller removes. */
export async function signingKeys(names: readonly string[]) {
  const folder: TestFolder = await testFolder();
  const keys = [];
  for (const name of names) {
    const file = join(folder.outside, name);
    await real.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file]);
    const publicKey = (await readFile(`${file}.pub`, "utf8")).trim().split(" ").slice(0, 2);
    const shown = await real.run("ssh-keygen", ["-lf", `${file}.pub`]);
    keys.push({
      name,
      file,
      publicKey: publicKey.join(" "),
      fingerprint: shown.stdout.split(" ")[1] ?? "",
    });
  }
  return { folder, keys };
}
type Key = Awaited<ReturnType<typeof signingKeys>>["keys"][number];

/** {@link releasedPlan} with signed releases, as the setup left it. */
export function signedPlan(keys: readonly Pick<Key, "name" | "publicKey">[]): DeployPlan {
  const plan = releasedPlan();
  return DeployPlanSchema.parse({
    ...plan,
    environment: {
      ...plan.environment,
      signedReleases: { keys: keys.map(({ name, publicKey }) => ({ name, publicKey })) },
    },
    deployment: {
      ...plan.deployment,
      signedReleases: {
        id: DEPLOYMENT,
        repository: "ssh://git@github.com/acme/shop.git",
        knownHosts: [
          `github.com ssh-ed25519 ${Buffer.from("the Git host's key").toString("base64")}`,
        ],
      },
    },
  });
}

/** The project, its server and its Git host. Git signs with the first of `keys`. */
export async function signedWorld(keys: readonly [Key, ...Key[]], plan = signedPlan(keys)) {
  const w = await releaseWorld({ plan, env: { GIT_COMMITTER_DATE: NOW } });
  const { folder, fakes } = w;
  const host = join(folder.outside, "host.git");
  await folder.git(["init", "-q", "--bare", host]);
  // Only the pushes go there.
  await folder.git(["remote", "set-url", "--push", "origin", host]);
  await folder.git(["config", "gpg.format", "ssh"]);
  const signWith = (key: Key) => folder.git(["config", "user.signingkey", key.file]);
  await signWith(keys[0]);
  fakes.signed = { now: NOW, looked: `${NOW} Nothing new to release.`, releases: [], refusals: [] };

  /** Git in the host's repository, which a Git with `safe.bareRepository=explicit` only takes by name. */
  const atHost = (args: readonly string[]) => folder.git([`--git-dir=${host}`, ...args]);
  /** The release tags at the Git host, the newest number first. */
  const tags = async () => {
    const all = await atHost([
      "for-each-ref",
      "--format=%(refname:lstrip=2) %(objectname) %(*objectname)",
      "refs/tags",
    ]);
    return all
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [name = "", id = "", commit = ""] = line.split(" ");
        return { name, id, commit, number: Number(name.split("/").at(-1)) };
      })
      .sort((a, b) => b.number - a.number);
  };
  /** The server takes the newest tag once it is there, and its release ends like this. */
  const takes = (
    outcome: "released" | "failed",
    { text = "-", what = "release" }: { text?: string; what?: "release" | "rollback" } = {},
  ) => {
    let looks = 0;
    fakes.outcome = outcome === "released" ? "0" : "1";
    fakes.onLook = async () => {
      const [tag] = await tags();
      const { signed } = fakes;
      if (tag === undefined || signed === undefined) return;
      const { number, commit } = tag;
      const line = (how: string, why: string) =>
        `${signedAt(++looks)} ${number} ${how} ${what === "release" ? "deploy" : what} ${commit} ${keys[0].name} ${why}`;
      const last = signed.releases.at(-1) ?? "";
      if (!last.includes(` ${number} `)) {
        signed.releases.push(line("started", "-"));
        fakes.lastRun(commit, "running");
        // Not the tag's id: a second signature gives the same release another one.
        fakes.facts.runId = `${number}`.padStart(40, "f");
        fakes.facts.runWhat = what;
      } else if (last.includes(" started ") && fakes.facts.runBusy !== "yes") {
        signed.releases.push(line(outcome, text));
      }
    };
  };
  const deps = { ...w.deps, terminal: real };
  return { ...w, deps, host, atHost, tags, takes, signWith, said: () => w.deps.reporter.text() };
}
