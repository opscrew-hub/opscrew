import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateAgeIdentity } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPaths } from "../apps/list";
import { environmentPaths } from "../environments/paths";
import { writeEncryptedHeaderBackup } from "../provision/data-encryption";
import { runProvision } from "../provision/run";
import { offsiteSetup } from "../provision/storage";
import { ownPlan, ScriptedApprovalHandler, testPlan } from "../testing";
import type { FakeSops } from "./__fixtures__/fake-sops";
import {
  provisionedFiles,
  recoveryWorld,
  type WorldOptions,
  writeLocal,
  writeRepositoryFiles,
} from "./__fixtures__/world";
import {
  type RefreshRecoveryOptions,
  type RefreshRecoveryResult,
  refreshRecoveryCopy,
  rotateRecoveryKey,
} from "./copy";
import { restoredRecipients, sealingRecipients, settleRecoveryKeys } from "./recipients";
import { restoreRecoveryCopy } from "./restore";
import { readRecord, SOPS_CONFIG_PATH, sopsConfigFile, writeRecord } from "./store";

const PLAN = { app: { name: "shop" } } as const;
const THEIRS = generateAgeIdentity().recipient;
const MINE = generateAgeIdentity();
const PRIVATE = { repositoryPrivate: async () => true };

type World = Awaited<ReturnType<typeof recoveryWorld>>;

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => new Error("expected a failure"),
    (caught: Error) => caught,
  );
  return error as Error & { code?: string; hint?: string };
}

/** Whom each encryption so far was sealed to. */
const sealed = (sops: FakeSops) =>
  sops.calls.filter((c) => c.args[0] === "encrypt").map((c) => c.args[c.args.indexOf("--age") + 1]);

/** Commits `opscrew/.sops.yaml` naming `recipients`, as a repository brings it. */
const brings = (world: World, ...recipients: string[]) =>
  writeRepositoryFiles(world.root, [sopsConfigFile(recipients)]);

/** A computer with the app's secrets, whose repository brought `recipients` and no copy. */
async function cloned(recipients: string[], options: WorldOptions = {}) {
  const asked = new ScriptedApprovalHandler(() => false);
  const world = await recoveryWorld({ interactive: true, approvalHandler: asked, ...options });
  await writeLocal(world.deps, provisionedFiles());
  await brings(world, ...recipients);
  return { ...world, asked };
}

function changed(result: RefreshRecoveryResult) {
  if (!result.changed) throw new Error(`expected a change, got ${JSON.stringify(result)}`);
  return result;
}

/** A computer that made the app's first key and copy, which its repository has now. */
async function provisioned(options: WorldOptions = {}, extra: RefreshRecoveryOptions = {}) {
  const asked = new ScriptedApprovalHandler(() => false);
  const world = await recoveryWorld({ interactive: true, approvalHandler: asked, ...options });
  await writeLocal(world.deps, provisionedFiles());
  const file = join(world.keys, "age-key.txt");
  const first = changed(
    await refreshRecoveryCopy(world.deps, PLAN, { ...PRIVATE, keyOut: async () => file, ...extra }),
  );
  await writeRepositoryFiles(world.root, first.repositoryFiles);
  return { ...world, asked, first, keyText: await readFile(file, "utf8").catch(() => "") };
}

/** One of the app's files changes, so its copy is due. */
const change = (world: World) =>
  writeLocal(world.deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });

describe("age keys that came with the repository", () => {
  it("a terminal asks once, naming them and where they are from; a no encrypts nothing", async () => {
    const world = await cloned([THEIRS]);
    const error = await failure(refreshRecoveryCopy(world.deps, PLAN, PRIVATE));
    expect(sealed(world.sops)).toEqual([]);
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain(`delete ${SOPS_CONFIG_PATH}, then run`);
    const [request] = world.asked.requests;
    expect(world.asked.requests).toHaveLength(1);
    expect(request?.title).toContain("that came with this repository");
    expect(request?.details).toContain(`${SOPS_CONFIG_PATH} in this repository names the age key`);
    expect(request?.details).toContain(THEIRS.slice(-8));
  });

  it("a yes is kept, and the question about a public repository names the key", async () => {
    const yes = new ScriptedApprovalHandler(() => true);
    const world = await cloned([THEIRS], { approvalHandler: yes });
    const result = changed(
      await refreshRecoveryCopy(world.deps, PLAN, { repositoryPrivate: async () => false }),
    );
    expect(sealed(world.sops)).toEqual([THEIRS]);
    expect(yes.requests).toHaveLength(2);
    expect(yes.requests[1]?.details).toContain(THEIRS.slice(-8));
    expect(yes.requests[1]?.details).not.toContain("your age key");
    await writeRepositoryFiles(world.root, result.repositoryFiles);
    await change(world);
    changed(await refreshRecoveryCopy(world.deps, PLAN));
    expect(yes.requests).toHaveLength(2);
  });

  it("without a terminal it stops, and --recipient naming all of them goes on", async () => {
    const world = await cloned([MINE.recipient, THEIRS], { interactive: false });
    const error = await failure(refreshRecoveryCopy(world.deps, PLAN, PRIVATE));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain(
      "`opscrew provision --recipient <key>` once (with every one of them",
    );
    const some = { ...PRIVATE, given: [MINE.recipient] };
    expect((await failure(refreshRecoveryCopy(world.deps, PLAN, some))).code).toBe(
      "PHASE_PRECONDITION",
    );
    expect(sealed(world.sops)).toEqual([]);
    const all = { ...PRIVATE, given: [THEIRS, MINE.recipient] };
    changed(await refreshRecoveryCopy(world.deps, PLAN, all));
    expect(sealed(world.sops)).toEqual([`${MINE.recipient},${THEIRS}`]);
    expect(world.asked.requests).toEqual([]);
  });

  it("provision settles it before it changes anything, and a plan alone doesn't ask", async () => {
    const world = await cloned([THEIRS], { interactive: false });
    await writeArtifact("plan", world.deps.paths.files.plan, ownPlan());
    const error = await failure(runProvision(world.deps, {}));
    expect(error.message).toContain(`${SOPS_CONFIG_PATH} in this repository names`);
    const planned = await failure(runProvision(world.deps, { planOnly: true }));
    expect(planned.message).not.toContain("in this repository names");
    // Named with --recipient, it is kept: the rest of the run asks nothing.
    const given = await failure(runProvision(world.deps, { recovery: { given: [THEIRS] } }));
    expect(given.message).not.toContain("in this repository names");
    expect(await sealingRecipients(world.deps)).toEqual([THEIRS]);
  });

  it("nothing else is encrypted to them either: snapshots' copies, the volume's header, a new key's backup", async () => {
    const world = await cloned([MINE.recipient, THEIRS], { interactive: false });
    const stop = "in this repository names";
    const offsite = offsiteSetup(
      world.deps,
      testPlan(),
      {},
      {
        key: undefined,
        cloudflare: undefined,
        command: "opscrew provision",
        already: "",
      },
    );
    expect((await failure(offsite)).message).toContain(stop);
    const header = writeEncryptedHeaderBackup(world.deps, { headerBase64: "aGVhZGVy" });
    expect((await failure(header)).message).toContain(stop);
    const rotated = rotateRecoveryKey(world.deps, { ...PRIVATE, keyOut: join(world.keys, "new") });
    expect((await failure(rotated)).message).toContain(stop);
    expect(sealed(world.sops)).toEqual([]);
  });

  it("someone else's copy stops as before, and the way out for it is said", async () => {
    const theirs = await provisioned();
    const world = await recoveryWorld({ interactive: true, sops: theirs.sops });
    await writeRepositoryFiles(world.root, theirs.first.repositoryFiles);
    await writeLocal(world.deps, provisionedFiles());
    const error = await failure(refreshRecoveryCopy(world.deps, PLAN, PRIVATE));
    expect(error.code).toBe("SECRETS_COPY_CHANGED_ELSEWHERE");
    expect(error.hint).toContain("If someone else set this app up");
  });
});

describe("a key added to the repository's file later", () => {
  const OTHER = generateAgeIdentity().recipient;

  it("a key added or swapped in .sops.yaml is asked about, by a computer that wrote the copy", async () => {
    for (const swapped of [false, true]) {
      const world = await provisioned();
      const [own = ""] = world.first.recipients ?? [];
      await brings(world, ...(swapped ? [OTHER] : [own, OTHER]));
      const before = sealed(world.sops).length;
      const error = await failure(refreshRecoveryCopy(world.deps, PLAN));
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.hint).toContain(`put ${SOPS_CONFIG_PATH} back as it was`);
      const [request] = world.asked.requests;
      expect(world.asked.requests).toHaveLength(1);
      expect(request?.details).toContain(`${SOPS_CONFIG_PATH} now names the age key`);
      expect(request?.details).toContain("which this computer doesn't know");
      expect(request?.details).toContain(OTHER.slice(-8));
      expect(request?.details).not.toContain(own.slice(-8));
      // Neither is anything else sealed to it.
      expect((await failure(sealingRecipients(world.deps))).code).toBe("APPROVAL_REFUSED");
      expect(sealed(world.sops)).toHaveLength(before);
    }
  });

  it("without a terminal it stops, and --recipient with the new key alone goes on", async () => {
    const world = await provisioned({ interactive: false });
    const [own = ""] = world.first.recipients ?? [];
    await brings(world, own, OTHER);
    const error = await failure(refreshRecoveryCopy(world.deps, PLAN));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("now names the age key");
    const wrote = changed(await refreshRecoveryCopy(world.deps, PLAN, { given: [OTHER] }));
    expect(sealed(world.sops).at(-1)).toBe(`${own},${OTHER}`);
    await writeRepositoryFiles(world.root, wrote.repositoryFiles);
    await change(world);
    changed(await refreshRecoveryCopy(world.deps, PLAN));
  });

  it("a copy and a .sops.yaml that both have it: the restore the stop names, then one question", async () => {
    let answer = false;
    const asked = new ScriptedApprovalHandler(() => answer);
    const world = await provisioned({ approvalHandler: asked });
    const [own = ""] = world.first.recipients ?? [];
    const copy = join(world.root, "opscrew/secrets.sops.json");
    const listed = JSON.parse(await readFile(copy, "utf8"));
    listed.sops.age.push({ recipient: OTHER, enc: "x" });
    await writeFile(copy, JSON.stringify(listed));
    await brings(world, own, OTHER);
    await change(world);
    const stopped = await failure(refreshRecoveryCopy(world.deps, PLAN));
    expect(stopped.code).toBe("SECRETS_COPY_CHANGED_ELSEWHERE");

    await restoreRecoveryCopy(world.deps, { identity: world.keyText, onConflict: "keep-local" });
    const before = sealed(world.sops).length;
    expect((await failure(refreshRecoveryCopy(world.deps, PLAN))).code).toBe("APPROVAL_REFUSED");
    expect(sealed(world.sops)).toHaveLength(before);
    expect(asked.requests).toHaveLength(1);
    expect(asked.requests[0]?.details).toContain(OTHER.slice(-8));
    expect(asked.requests[0]?.details).not.toContain(own.slice(-8));

    answer = true;
    const wrote = changed(await refreshRecoveryCopy(world.deps, PLAN));
    expect(sealed(world.sops).at(-1)).toBe(`${own},${OTHER}`);
    await writeRepositoryFiles(world.root, wrote.repositoryFiles);
    await writeLocal(world.deps, { "state/uptime.json": "{}\n" });
    changed(await refreshRecoveryCopy(world.deps, PLAN));
    expect(asked.requests).toHaveLength(2);
  });

  it("a computer whose copy 0.2.17 restored knows that copy's keys, not one added since", async () => {
    const world = await provisioned();
    const [own = ""] = world.first.recipients ?? [];
    const { recipients: _, namesKeys: __, ...restored } = await readRecord(world.deps.paths);
    await writeRecord(world.deps.paths, restored);
    await brings(world, own, OTHER);
    expect((await failure(sealingRecipients(world.deps))).code).toBe("APPROVAL_REFUSED");
    expect(world.asked.requests[0]?.details).not.toContain(own.slice(-8));
  });

  it("a copy 0.2.17 restored that is gone since says nothing for a key added after it", async () => {
    const world = await provisioned();
    const [own = ""] = world.first.recipients ?? [];
    const { recipients: _, namesKeys: __, ...restored } = await readRecord(world.deps.paths);
    await writeRecord(world.deps.paths, restored);
    await rm(join(world.root, "opscrew/secrets.sops.json"));
    await brings(world, own, OTHER);
    expect((await failure(sealingRecipients(world.deps))).code).toBe("APPROVAL_REFUSED");
  });

  it("another environment that 0.2.17 restored doesn't answer for this one", async () => {
    const world = await provisioned();
    const [own = ""] = world.first.recipients ?? [];
    const { recipients: _, namesKeys: __, ...restored } = await readRecord(world.deps.paths);
    const staging = join(world.root, ".opscrew/environments/staging");
    await mkdir(staging, { recursive: true });
    await writeFile(join(staging, "recovery.json"), JSON.stringify(restored));
    await brings(world, own, OTHER);
    expect((await failure(sealingRecipients(world.deps))).code).toBe("APPROVAL_REFUSED");
    expect(world.asked.requests[0]?.details).not.toContain(own.slice(-8));
  });

  it("provision settles it before it changes anything, with this computer's own copy there too", async () => {
    const world = await provisioned({ interactive: false });
    const [own = ""] = world.first.recipients ?? [];
    await brings(world, own, OTHER);
    await writeArtifact("plan", world.deps.paths.files.plan, ownPlan());
    const says = `${SOPS_CONFIG_PATH} now names the age key`;
    expect((await failure(runProvision(world.deps, {}))).message).toContain(says);
    const planned = await failure(runProvision(world.deps, { planOnly: true }));
    expect(planned.message).not.toContain(says);
    const given = await failure(runProvision(world.deps, { recovery: { given: [OTHER] } }));
    expect(given.message).not.toContain(says);
    // Another computer's copy says so first.
    await writeFile(join(world.root, "opscrew/secrets.sops.json"), "{}\n");
    await brings(world, own, OTHER, THEIRS);
    const copy = await failure(settleRecoveryKeys(world.deps));
    expect(copy.code).toBe("SECRETS_COPY_CHANGED_ELSEWHERE");
  });

  it("a restore on a computer that knows the app's keys learns only the user's own new one", async () => {
    const world = await provisioned();
    const [own = ""] = world.first.recipients ?? [];
    const copy = join(world.root, "opscrew/secrets.sops.json");
    const listed = JSON.parse(await readFile(copy, "utf8"));
    listed.sops.age.push({ recipient: OTHER, enc: "x" });
    expect(await restoredRecipients(world.deps.paths, JSON.stringify(listed), "")).toEqual([own]);
    listed.sops.age = [{ recipient: MINE.recipient, enc: "x" }];
    expect(
      await restoredRecipients(world.deps.paths, JSON.stringify(listed), MINE.identity),
    ).toEqual([MINE.recipient]);
  });
});

describe("the user's own age keys are never asked about", () => {
  it("the first provision makes the key, or gets it with --recipient, and later runs go on", async () => {
    for (const extra of [{}, { recipient: async () => MINE.recipient }]) {
      const world = await provisioned({}, extra);
      await change(world);
      changed(await refreshRecoveryCopy(world.deps, PLAN));
      expect(world.asked.requests).toEqual([]);
    }
  });

  it("another computer, or a run in Actions, that restored the copy", async () => {
    const first = await provisioned();
    for (const interactive of [true, false]) {
      const asked = new ScriptedApprovalHandler(() => false);
      const second = await recoveryWorld({ interactive, approvalHandler: asked, sops: first.sops });
      await writeRepositoryFiles(second.root, first.first.repositoryFiles);
      await restoreRecoveryCopy(second.deps, { identity: first.keyText, onConflict: "use-copy" });
      await change(second);
      changed(await refreshRecoveryCopy(second.deps, PLAN));
      // Another environment of the app, and an app that still follows the first app's keys.
      for (const paths of [
        environmentPaths(second.deps.paths, "staging"),
        appPaths(second.deps.paths, "blog"),
      ]) {
        expect(await sealingRecipients({ ...second.deps, paths })).toEqual(first.first.recipients);
      }
      expect(asked.requests).toEqual([]);
    }
  });

  it("a rotated recovery key, here and on another computer that restored after it", async () => {
    const first = await provisioned();
    await writeArtifact("plan", first.deps.paths.files.plan, testPlan());
    const file = join(first.keys, "rotated.txt");
    const rotated = await rotateRecoveryKey(first.deps, { ...PRIVATE, keyOut: file });
    await writeRepositoryFiles(first.root, rotated.files);
    await change(first);
    const next = changed(await refreshRecoveryCopy(first.deps, PLAN));
    await writeRepositoryFiles(first.root, next.repositoryFiles);

    const second = await recoveryWorld({ sops: first.sops });
    for (const path of [SOPS_CONFIG_PATH, "opscrew/secrets.sops.json"]) {
      await mkdir(join(second.root, "opscrew"), { recursive: true });
      await writeFile(join(second.root, path), await readFile(join(first.root, path), "utf8"));
    }
    await restoreRecoveryCopy(second.deps, { identity: await readFile(file, "utf8") });
    await writeLocal(second.deps, { "state/uptime.json": "{}\n" });
    changed(await refreshRecoveryCopy(second.deps, PLAN));
    expect(first.asked.requests).toEqual([]);
  });

  it("another environment here after prod's key was rotated", async () => {
    const world = await provisioned();
    await writeArtifact("plan", world.deps.paths.files.plan, testPlan());
    const staging = { ...world.deps, paths: environmentPaths(world.deps.paths, "staging") };
    await writeLocal(staging, provisionedFiles());
    const one = changed(await refreshRecoveryCopy(staging, PLAN, PRIVATE));
    await writeRepositoryFiles(world.root, one.repositoryFiles);
    const keyOut = join(world.keys, "rotated.txt");
    const rotated = await rotateRecoveryKey(world.deps, { ...PRIVATE, keyOut });
    await writeRepositoryFiles(world.root, rotated.files);
    changed(await refreshRecoveryCopy(staging, PLAN));
    expect(world.asked.requests).toEqual([]);
  });

  it("a second computer or a run in Actions that restored a copy with a backup key", async () => {
    const first = await provisioned({}, { backup: async () => THEIRS });
    expect(first.first.recipients).toHaveLength(2);
    for (const interactive of [true, false]) {
      const asked = new ScriptedApprovalHandler(() => false);
      const env = interactive ? {} : { OPSCREW_RECOVERY_KEY: first.keyText };
      const second = await recoveryWorld({
        interactive,
        approvalHandler: asked,
        sops: first.sops,
        env,
      });
      await writeRepositoryFiles(second.root, first.first.repositoryFiles);
      await restoreRecoveryCopy(second.deps, { identity: first.keyText, onConflict: "use-copy" });
      await change(second);
      changed(await refreshRecoveryCopy(second.deps, PLAN));
      expect(asked.requests).toEqual([]);
    }
  });

  it("a project from 0.2.17, also after a restore there of a copy with a newer key", async () => {
    const world = await provisioned();
    const { recipients, namesKeys: _, ...restored } = await readRecord(world.deps.paths);
    expect(recipients).toHaveLength(1);
    // A restore there kept no keys, or those of before the rotation it restored.
    for (const record of [restored, { ...restored, recipients: [MINE.recipient] }]) {
      await writeRecord(world.deps.paths, record);
      expect(await sealingRecipients(world.deps)).toEqual(recipients);
    }
    expect(world.asked.requests).toEqual([]);
  });

  it("a run that has the key in OPSCREW_RECOVERY_KEY, but not for a key beside it", async () => {
    const env = { OPSCREW_RECOVERY_KEY: MINE.identity };
    const own = await cloned([MINE.recipient], { interactive: false, env });
    changed(await refreshRecoveryCopy(own.deps, PLAN, PRIVATE));
    const beside = await cloned([MINE.recipient, THEIRS], { interactive: false, env });
    expect((await failure(refreshRecoveryCopy(beside.deps, PLAN, PRIVATE))).code).toBe(
      "PHASE_PRECONDITION",
    );
  });
});
