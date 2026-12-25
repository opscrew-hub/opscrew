/** A Google Cloud that keeps the keys of an app's bucket, and the store with the app's values. */
import type { ManagedCloudConnector } from "@opscrew/contracts";

/** What a run does with the keys, each a place where it can stop. */
export type FileKeyStep = "make" | "store" | "stored" | "remove";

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
    /** Stops the run right after this step, once. */
    stopAfter: undefined as FileKeyStep | undefined,
    cloud: {} as Partial<ManagedCloudConnector>,
  };
  const step = (name: FileKeyStep, what: string) => {
    fake.done.push(what);
    if (fake.stopAfter !== name) return;
    fake.stopAfter = undefined;
    throw new Error("the connection broke");
  };
  fake.cloud = {
    storedSecrets: async ({ names }) => names.filter((name) => fake.store.has(name)),
    writeSecrets: async ({ secrets }) => {
      const written: string[] = [];
      for (const { name, value } of secrets) {
        fake.store.set(name.replace(/^opscrew_.*?_prod_/, ""), value);
        written.push(name);
        if (fake.secrets.includes(value)) step("store", "wrote the secret");
      }
      if (secrets.some(({ value }) => value.startsWith("GOOG1"))) step("stored", "wrote the id");
      return { written };
    },
    fileKeys: ({ idVariable }) => ({
      stored: async () => fake.store.get(idVariable),
      list: async () => [...fake.keys],
      make: async () => {
        const id = `GOOG1KEY${made}`;
        const secret = ["made", "up", String(made), "s".repeat(24)].join("-");
        fake.keys.push({ id, createdAt: at(made), active: true });
        made += 1;
        fake.secrets.push(secret);
        step("make", `made ${id}`);
        return { id, secret };
      },
      remove: async (id) => {
        fake.keys = fake.keys.filter((one) => one.id !== id);
        step("remove", `deleted ${id}`);
      },
    }),
  };
  return fake;
}
