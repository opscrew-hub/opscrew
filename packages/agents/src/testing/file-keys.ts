/** A Google Cloud that keeps the keys of an app's bucket, and the store with the app's values. */
import type { ManagedCloudConnector } from "@opscrew/contracts";

/** What a run does with the keys, each a place where it can be cut off or another can come by. */
export type FileKeyStep = "make" | "store" | "stored" | "remove";

const UNTIL = "2026-12-01T01:10:00.000Z";

export function fakeFileKeys(
  start: { keys?: readonly string[]; stored?: Readonly<Record<string, string>> } = {},
) {
  let made = start.keys?.length ?? 0;
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
  const fake = {
    /** The ids that the cloud has, the oldest first. */
    keys: (start.keys ?? []).map((id, n) => ({ id, createdAt: at(n), active: true })),
    /** The app's values in the store, by variable. */
    store: new Map(Object.entries(start.stored ?? {})),
    /** Each secret the cloud gave: none may be anywhere but in the store. */
    secrets: [] as string[],
    /** What happened, in order. */
    done: [] as string[],
    /** Kills the run right after this step: it reaches nothing any more, until {@link restart}. */
    stopAfter: undefined as FileKeyStep | undefined,
    killed: false,
    /** How many of the next writes of the key's id fail. */
    failing: 0,
    /** How many of the next lists don't have a key that this fake made yet. */
    unlisted: 0,
    /** What the cloud answers to deleting these keys, by id. */
    undeletable: {} as Record<string, string>,
    /** What another command does right after this step, once. */
    meanwhile: {} as Partial<Record<FileKeyStep, () => Promise<unknown> | undefined>>,
    /** A run has the keys for itself. */
    locked: false,
    /** The app and all it had is gone, as after a destroy. */
    destroyed: false,
    /** Another command, later: what a killed run held is free again. */
    restart: () => {
      fake.killed = false;
      fake.locked = false;
    },
    /** What a whole rotation of another computer leaves. */
    rotated: (id: string, removes: readonly string[] = []) => {
      fake.keys = fake.keys.filter((one) => !removes.includes(one.id));
      fake.keys.push({ id, createdAt: at(30 + made++), active: true });
      fake.store.set("AWS_ACCESS_KEY_ID", id);
      fake.store.set("AWS_SECRET_ACCESS_KEY", `of-${id}`);
    },
    cloud: {} as Partial<ManagedCloudConnector>,
  };
  const reach = () => {
    if (fake.killed) throw new Error("the connection broke");
  };
  const step = async (name: FileKeyStep, what: string) => {
    fake.done.push(what);
    if (fake.stopAfter === name) {
      fake.stopAfter = undefined;
      fake.killed = true;
      reach();
    }
    const other = fake.meanwhile[name];
    delete fake.meanwhile[name];
    await other?.();
  };
  fake.cloud = {
    storedSecrets: async ({ names }) => {
      reach();
      return names.filter((name) => fake.store.has(name));
    },
    readSecret: async ({ name }) => {
      reach();
      return fake.store.get(name.replace(/^opscrew_.*?_prod_/, ""));
    },
    writeSecrets: async ({ secrets }) => {
      const written: string[] = [];
      for (const { name, value } of secrets) {
        const cut = value.startsWith("GOOG1") && fake.failing > 0;
        if (cut) fake.failing -= 1;
        if (fake.killed || fake.destroyed || cut) {
          throw Object.assign(new Error("Secret Manager didn't answer"), { written });
        }
        fake.store.set(name.replace(/^opscrew_.*?_prod_/, ""), value);
        written.push(name);
        if (fake.secrets.includes(value)) await step("store", "wrote the secret");
      }
      if (secrets.some(({ value }) => value.startsWith("GOOG1"))) {
        await step("stored", "wrote the id");
      }
      return { written };
    },
    fileKeys: ({ idVariable }) => ({
      stored: async () => {
        reach();
        return fake.store.get(idVariable);
      },
      list: async () => {
        reach();
        const late = fake.unlisted > 0 && fake.keys.some(({ id }) => id.startsWith("GOOG1KEY"));
        if (late) fake.unlisted -= 1;
        return fake.keys.filter(({ id }) => !late || !id.startsWith("GOOG1KEY"));
      },
      busyUntil: async () => (fake.locked ? UNTIL : undefined),
      lock: async () => {
        reach();
        if (fake.destroyed) throw new Error("Secret Manager has no such secret");
        if (fake.locked) return { busyUntil: UNTIL };
        fake.locked = true;
        return {
          release: async () => {
            reach();
            fake.locked = false;
          },
        };
      },
      make: async () => {
        reach();
        const id = `GOOG1KEY${made}`;
        const secret = ["made", "up", String(made), "s".repeat(24)].join("-");
        fake.keys.push({ id, createdAt: at(made), active: true });
        made += 1;
        fake.secrets.push(secret);
        await step("make", `made ${id}`);
        return { id, secret };
      },
      remove: async (id) => {
        reach();
        const refused = fake.undeletable[id];
        if (refused !== undefined) throw new Error(refused);
        fake.keys = fake.keys.filter((one) => one.id !== id);
        await step("remove", `deleted ${id}`);
      },
    }),
  };
  return fake;
}
