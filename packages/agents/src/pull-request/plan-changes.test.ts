import { describe, expect, it } from "vitest";
import { comparePlans, leavesOf } from "./plan-changes";

const short = (was: object, is: object, whole?: string[]) =>
  comparePlans(was, is, whole).map(({ path, was: old, is: now }) => [path, old, now]);

describe("comparePlans", () => {
  it("finds nothing between equal plans, whatever the order of their fields and items", () => {
    expect(
      comparePlans(
        { a: 1, b: [{ name: "x", n: 1 }, { name: "y" }] },
        { b: [{ name: "y" }, { n: 1, name: "x" }], a: 1 },
      ),
    ).toEqual([]);
  });

  it("names a changed, a new and a gone field by its path", () => {
    expect(
      short(
        { app: { port: 3000, single: true }, dns: { www: false } },
        { app: { port: 8080 }, dns: { www: true, proxied: true } },
      ),
    ).toEqual([
      ["app.port", 3000, 8080],
      ["app.single", true, undefined],
      ["dns.www", false, true],
      ["dns.proxied", undefined, true],
    ]);
  });

  it("compares a list of objects by what names each, never by position", () => {
    const changes = comparePlans(
      { services: [{ name: "db", memoryMb: 512 }, { name: "cache" }] },
      { services: [{ name: "queue" }, { name: "db", memoryMb: 1024 }] },
    );
    expect(changes.map(({ field, path, was, is }) => [field, path, was, is])).toEqual([
      ["services[]", "services[queue]", undefined, { name: "queue" }],
      ["services[].memoryMb", "services[db].memoryMb", 512, 1024],
      ["services[]", "services[cache]", { name: "cache" }, undefined],
    ]);
    expect(changes[1]?.items).toEqual([
      {
        field: "services[]",
        path: "services[db]",
        key: "db",
        was: { name: "db", memoryMb: 512 },
        is: { name: "db", memoryMb: 1024 },
      },
    ]);
  });

  it("tells items apart by several fields when one isn't enough", () => {
    const tcp = { port: 27015, protocol: "tcp" };
    const udp = { port: 27015, protocol: "udp" };
    expect(short({ ports: [tcp] }, { ports: [tcp, udp] })).toEqual([
      ["ports[27015/udp]", undefined, udp],
    ]);
    const tuned = (server: string, value: number) => ({ setting: "swap", server, value });
    expect(
      short({ t: [tuned("a", 1), tuned("b", 1)] }, { t: [tuned("a", 1), tuned("b", 2)] }),
    ).toEqual([["t[swap/b].value", 1, 2]]);
  });

  it("compares items nothing names by their whole content, as often as each is there", () => {
    const item = (n: number) => ({ n });
    expect(short({ l: [item(1), item(1)] }, { l: [item(1), item(2)] })).toEqual([
      ["l[]", undefined, item(2)],
      ["l[]", item(1), undefined],
    ]);
  });

  it("says what a list of plain values gained and lost, and that its order changed", () => {
    const list = (was: unknown, is: unknown) =>
      comparePlans({ l: was }, { l: is }).map((change) => change.list);
    expect(list(["a", "b"], ["b", "c"])).toEqual([{ added: ["c"], removed: ["a"] }]);
    expect(list(["a", "b"], ["b", "a"])).toEqual([{ added: [], removed: [] }]);
    expect(list(undefined, ["a"])).toEqual([{ added: ["a"], removed: [] }]);
    expect(list(["a"], undefined)).toEqual([{ added: [], removed: ["a"] }]);
    expect(list(undefined, [])).toEqual([]);
  });

  it("takes an object that is there on one side only, and a field to take whole, as one change", () => {
    const step = (name: string) => ({ move: { step: name, from: "a" } });
    expect(short({}, { storage: { dir: "/data", keep: 3 } })).toEqual([
      ["storage", undefined, { dir: "/data", keep: 3 }],
    ]);
    expect(short(step("copy"), step("switch"), ["move"])).toEqual([
      ["move", step("copy").move, step("switch").move],
    ]);
  });
});

describe("leavesOf", () => {
  it("names every plain value of an object by its field and path", () => {
    const value = { on: true, tags: ["a"], none: [], ports: [{ port: 80, name: "web" }] };
    expect(leavesOf(value, { field: "s[]", path: "s[x]" })).toEqual([
      { field: "s[].on", path: "s[x].on", value: true },
      { field: "s[].tags", path: "s[x].tags", value: ["a"] },
      { field: "s[].ports[].port", path: "s[x].ports[web].port", value: 80 },
      { field: "s[].ports[].name", path: "s[x].ports[web].name", value: "web" },
    ]);
  });
});
