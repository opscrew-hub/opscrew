// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript templates.
/**
 * The `moved` blocks of every root a move renders, together with the ones the server modules bring
 * (finding 23): no two may claim one address, and a shared key ends where its module declares it.
 * `shared-moves.it.test.ts` plans the same roots with the real engines.
 */
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { DIRECTIONS } from "../__fixtures__/layouts";
import { testCloudflare, testContext } from "../__fixtures__/plans";
import type { RenderedFile } from "../types";
import { otherSide, SHARING, sharedMoveRoots } from "./__fixtures__/shared-moves";
import { ADDRESS_PAIRS, movePlan, sideTarget } from "./__fixtures__/sides";
import { MOVE_LAYOUTS, moveLayout, renderInfra, sharedResources } from "./index";
import { ambiguousMoves, followMoves, movedBlocks, moveStatements } from "./moved";

const ROOT = "opscrew/infra/prod/";
const MODULES = "opscrew/infra/modules/";

/** The `moved` statements an engine reads from `files`: the root's and those of its modules. */
const statementsOf = (files: readonly RenderedFile[]) => {
  const under = (folder: string) =>
    files.filter((f) => f.path.startsWith(folder) && f.path.endsWith(".tf")).map((f) => f.content);
  return moveStatements(under(ROOT), (source) => {
    const module = under(`${MODULES}${source.replace("../modules/", "")}/`);
    if (module.length === 0) throw new Error(`the root calls ${source}, which is not rendered`);
    return module;
  });
};

describe("moved blocks", () => {
  const block = (from: string, to: string) => `moved {\n  from = ${from}\n  to   = ${to}\n}\n`;

  it("reads a root's and its modules' with absolute addresses", async () => {
    const root = `${block("a.b", "module.server.a.b")}\nmodule "server" {\n  source = "../modules/x"\n}\n`;
    const statements = await moveStatements([root], (source) => {
      expect(source).toBe("../modules/x");
      return [`# not this one: moved { }\n${block("a.b", "a.b[0]")}`];
    });
    expect(statements).toEqual([
      { from: "a.b", to: "module.server.a.b" },
      { from: "module.server.a.b", to: "module.server.a.b[0]" },
    ]);
    expect(ambiguousMoves(statements)).toEqual([]);
    expect(followMoves(statements, "a.b")).toBe("module.server.a.b[0]");
    expect(followMoves(statements, "a.bc")).toBe("a.bc");
  });

  it("names an address with two sources or two targets", () => {
    expect(movedBlocks(block("a.b", "a.c") + block("a.d", "a.c"))).toHaveLength(2);
    expect(ambiguousMoves(movedBlocks(block("a.b", "a.c") + block("a.d", "a.c")))).toEqual(["a.c"]);
    expect(ambiguousMoves(movedBlocks(block("a.b", "a.c") + block("a.b", "a.d")))).toEqual(["a.b"]);
    // The same block twice says nothing new.
    expect(ambiguousMoves(movedBlocks(block("a.b", "a.c").repeat(2)))).toEqual([]);
  });

  it("leaves comments out, and takes nothing in a string for one", () => {
    const source = [
      "/* moved {",
      "  from = x.y",
      "  to   = x.z",
      "} */",
      'locals { url = "http://x/*", key = "${var.k["#"]}//" }',
      "script = <<-EOT",
      "  rm -rf /tmp/* # not a comment",
      "  moved {",
      "  EOT",
      "moved { # the old name { of it }",
      "  // from = a.x",
      "  from = a.b /* } */ # {",
      "  to   = a.c",
      "}",
      "# moved {",
      '// "',
      block("a.d", "a.e"),
    ].join("\n");
    expect(movedBlocks(source)).toEqual([
      { from: "a.b", to: "a.c" },
      { from: "a.d", to: "a.e" },
    ]);
  });

  it("reads an index with spaces, and a key with anything in it", () => {
    expect(movedBlocks(block("a.b[ 0 ]", 'module.x["one #{2}"].a.b'))).toEqual([
      { from: "a.b[0]", to: 'module.x["one #{2}"].a.b' },
    ]);
  });

  it.each([
    ["without a target", "moved {\n  from = a.b\n}\n"],
    ["with an expression", block("a.b", "a.b[count.index]")],
    ["with a block in it", "moved {\n  from = a.b\n  to = a.c\n  x {}\n}\n"],
    ["that never ends", "moved {\n  from = a.b\n  to   = a.c\n"],
  ])("stops at a block %s", (_what, source) => {
    expect(() => movedBlocks(source)).toThrow(/can't read a moved block/);
  });

  it("follows a module's rename", () => {
    const [rename] = movedBlocks(block("module.server", "module.server_previous"));
    expect(followMoves([rename as never], "module.server.a.b[0]")).toBe(
      "module.server_previous.a.b[0]",
    );
    expect(followMoves([rename as never], "module.server_db.a.b")).toBe("module.server_db.a.b");
  });
});

describe("the roots in which a shared key changes place", () => {
  it("covers providers whose module has a moved block of its own, and ones without", () => {
    const own = SHARING.filter((id) =>
      Object.values(cloudProvider(id).terraform.module.files).some(
        (file) => movedBlocks(file).length > 0,
      ),
    );
    expect(own.length).toBeGreaterThan(0);
    expect(own.length).toBeLessThan(SHARING.length);
  });

  it.each(
    SHARING.flatMap((id) =>
      sharedMoveRoots(id, otherSide(id)).map((root) => [id, root.label, root] as const),
    ),
  )("%s: %s", async (_id, _label, { files, keys }) => {
    const statements = await statementsOf(files);
    expect(ambiguousMoves(statements)).toEqual([]);
    for (const { provider, from, to } of keys) {
      for (const address of sharedResources(provider)) {
        expect(followMoves(statements, from(address))).toBe(to(address));
      }
    }
  });
});

it("no layout of any move claims an address twice", async () => {
  const pairs = [...DIRECTIONS, ...ADDRESS_PAIRS];
  for (const [from, to] of pairs) {
    for (const name of MOVE_LAYOUTS) {
      const files = renderInfra(
        movePlan(to),
        testContext({
          cloudflare: testCloudflare(),
          layout: moveLayout(name, sideTarget(from), sideTarget(to)),
        }),
      );
      expect(ambiguousMoves(await statementsOf(files)), `${from} to ${to}, ${name}`).toEqual([]);
    }
  }
});

it("no provider's module claims an address twice", () => {
  for (const { id } of CLOUD_PROVIDERS) {
    const { files } = cloudProvider(id as CloudProvider).terraform.module;
    expect(ambiguousMoves(Object.values(files).flatMap(movedBlocks)), id).toEqual([]);
  }
});
