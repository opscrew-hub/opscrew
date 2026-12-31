import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { writeProviderModules } from "../../../../scripts/gen-provider-modules";
import {
  type BuiltDeclaration,
  collectDeclarations,
  GENERATED,
  listProviderDirs,
  registryDependencies,
  renderContractsList,
  renderRegistryList,
} from "../../../../scripts/gen-providers";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = join(ROOT, "scripts", "__fixtures__", "provider-fixture");
const PROVIDERS = join(ROOT, "packages", "providers");
const STALE = "run `pnpm gen:providers`";

// biome-ignore lint/suspicious/noExplicitAny: a declaration.json under test, edited freely.
type Json = Record<string, any>;

const read = (path: string) => readFileSync(path, "utf8");
const slash = (path: string) => path.split(sep).join("/");
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const tmp = mkdtempSync(join(tmpdir(), "opscrew-gen-providers-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let copies = 0;
const newDir = () => {
  copies += 1;
  const dir = join(tmp, `provider-${copies}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/**
 * A copy of the files of the fixture package the generator reads (`package.json` and
 * `declaration.json`) in a new temporary folder, with either edited.
 */
function copyFixture(edit: {
  declaration?: (declaration: Json) => Json;
  packageJson?: (pkg: Json) => Json;
}): string {
  const dir = newDir();
  const declaration = JSON.parse(read(join(FIXTURE, "declaration.json"))) as Json;
  writeFileSync(
    join(dir, "declaration.json"),
    json(edit.declaration?.(declaration) ?? declaration),
  );
  const pkg = JSON.parse(read(join(FIXTURE, "package.json"))) as Json;
  writeFileSync(join(dir, "package.json"), json(edit.packageJson?.(pkg) ?? pkg));
  return dir;
}

/** A fixture copy whose declaration has `id` and `order`, and whose package is named to match. */
function copyAs(id: string, order = 9000): string {
  return copyFixture({
    declaration: (declaration) => ({ ...declaration, id, order }),
    packageJson: (pkg) => ({ ...pkg, name: `@opscrew/provider-${id}` }),
  });
}

/** The fixture's declaration with its one redaction rule's pattern replaced. */
const withPattern = (pattern: unknown) => (declaration: Json) => {
  declaration.credentials.redaction[0].pattern = pattern;
  return declaration;
};

/** The error `collectDeclarations(dirs)` refuses them with. */
function refusal(dirs: string[]): string {
  try {
    collectDeclarations(dirs);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("collectDeclarations accepted the folders");
}

/** True when this machine lets a test create a file symlink (Windows needs developer mode). */
const canLinkFiles = (() => {
  const target = join(tmp, "link-target");
  writeFileSync(target, "");
  try {
    symlinkSync(target, join(tmp, "link-probe"), "file");
    return true;
  } catch {
    return false;
  }
})();

describe("collectDeclarations", () => {
  it("reads the fixture provider's declaration.json, building its patterns", () => {
    const [declaration, ...rest] = collectDeclarations([FIXTURE]);
    expect(rest).toEqual([]);
    expect(declaration).toMatchObject({
      contractVersion: 1,
      id: "fixturecloud",
      order: 9000,
      credentials: { envPrefixes: ["FIXTURECLOUD"] },
    });
    const pattern = declaration?.credentials.redaction[0]?.pattern;
    expect(pattern).toEqual(/(?<![A-Za-z0-9_])fxc_[A-Za-z0-9]{40}(?![A-Za-z0-9_])/g);
    expect(Object.getPrototypeOf(pattern)).toBe(RegExp.prototype);
  });

  it("skips a folder without declaration.json (the registry, the managed clouds)", () => {
    const declarations = collectDeclarations([
      join(PROVIDERS, "registry"),
      join(PROVIDERS, "aws"),
      FIXTURE,
    ]);
    expect(declarations.map(({ id }) => id)).toEqual(["fixturecloud"]);
  });

  it("lists every provider folder but the registry", () => {
    const dirs = listProviderDirs(PROVIDERS);
    expect(dirs).toContain(join(PROVIDERS, "aws"));
    expect(dirs).not.toContain(join(PROVIDERS, "registry"));
    expect(dirs).toEqual([...dirs].sort());
  });

  it("reads how a provider's servers are set up when it says so, and leaves it absent otherwise", () => {
    const [fixture] = collectDeclarations([FIXTURE]);
    expect(fixture).not.toHaveProperty("serverSetup");
    for (const serverSetup of ["first-boot", "host-plan"]) {
      const dir = copyFixture({ declaration: (declaration) => ({ ...declaration, serverSetup }) });
      expect(collectDeclarations([dir])[0]?.serverSetup).toBe(serverSetup);
    }
  });

  it("sorts the providers by order, then id", () => {
    const early = copyAs("earlycloud", 5);
    const forward = collectDeclarations([FIXTURE, early]);
    const backward = collectDeclarations([early, FIXTURE]);
    expect(forward.map(({ id }) => id)).toEqual(["earlycloud", "fixturecloud"]);
    expect(backward).toEqual(forward);
  });

  describe("refuses, naming the folder and the fix", () => {
    it.each([
      ["upper case", "Fixturecloud"],
      ["a dash", "fixture-cloud"],
      ["one letter", "f"],
      ["a leading digit", "9cloud"],
      ["over 31 characters", `f${"x".repeat(31)}`],
    ])("an id with %s", (_what, id) => {
      const dir = copyAs(id);
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(`"${id}"`);
      expect(message).toContain("lower-case letters and digits");
      expect(message).toContain("Fix:");
    });

    it.each([
      "own",
      "portainer",
      "localhost",
      "hosting",
      "aws",
      "azure",
      "gcp",
      "cloudflare",
      "github",
    ])("the reserved id %s", (id) => {
      const dir = copyAs(id);
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(`"${id}" is reserved`);
      expect(message).toContain("Fix:");
    });

    it("two packages with the same id", () => {
      const first = copyAs("twincloud", 9001);
      const second = copyAs("twincloud", 9002);
      const message = refusal([first, second]);
      expect(message).toContain(
        `${slash(first)} and ${slash(second)} both declare the id "twincloud"`,
      );
      expect(message).toContain("Fix:");
    });

    it("two providers with the same order", () => {
      const other = copyAs("othercloud", 9000);
      const message = refusal([FIXTURE, other]);
      // A folder inside the repository is named from its root.
      expect(message).toContain(
        `scripts/__fixtures__/provider-fixture and ${slash(other)} both have order 9000`,
      );
      expect(message).toContain("Fix:");
    });

    it.each([0, -1, 1.5])("the order %s", (order) => {
      const dir = copyFixture({ declaration: (declaration) => ({ ...declaration, order }) });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(`order ${order} must be a positive integer`);
      expect(message).toContain("Fix:");
    });

    it("a package that isn't private", () => {
      const dir = copyFixture({ packageJson: ({ private: _, ...pkg }) => pkg });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('"private": true');
      expect(message).toContain("Fix:");
    });

    it("a package name that doesn't match the id", () => {
      const dir = copyFixture({
        packageJson: (pkg) => ({ ...pkg, name: "@opscrew/provider-othercloud" }),
      });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('"@opscrew/provider-othercloud"');
      expect(message).toContain('name it "@opscrew/provider-fixturecloud"');
    });

    it("a prefix that isn't upper case", () => {
      const dir = copyFixture({
        declaration: (declaration) => {
          declaration.credentials.envPrefixes = ["Fixturecloud"];
          return declaration;
        },
      });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('"Fixturecloud" must be upper case');
      expect(message).toContain("Fix:");
    });

    it.each([
      ["without the g flag", { source: "fxc_[a-z]{40}", flags: "i" }, "flags must contain g"],
      ["with a bad source", { source: "fxc_[a-z", flags: "g" }, "is not a regular expression"],
      ["with bad flags", { source: "fxc_", flags: "gq" }, "no flag but i, m, s or u"],
      // Sticky: the redactor would silently miss a token anywhere but at the start.
      ["with the y flag", { source: "fxc_", flags: "gy" }, "no flag but i, m, s or u"],
      // ES2023's TypeScript refuses the v flag in the generated literal.
      ["with the v flag", { source: "fxc_", flags: "gv" }, "no flag but i, m, s or u"],
      ["with a flag twice", { source: "fxc_", flags: "gii" }, "is not a regular expression"],
      ["as a string", "fxc_[a-z]{40}", "pattern must be an object"],
      [
        "with an extra field",
        { source: "fxc_", flags: "g", lastIndex: 3 },
        "unknown field lastIndex",
      ],
      ["without flags", { source: "fxc_" }, "pattern has no flags"],
    ])("a redaction pattern %s", (_what, pattern, problem) => {
      const dir = copyFixture({ declaration: withPattern(pattern) });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("credentials.redaction[0].pattern");
      expect(message).toContain(problem);
      expect(message).toContain("Fix:");
    });

    it.each([
      [
        "at the top",
        (d: Json) => ({ ...d, run: "node -e 1" }),
        "the declaration has an unknown field run",
      ],
      [
        "in the credentials",
        (d: Json) => ({ ...d, credentials: { ...d.credentials, envVars: [] } }),
        "credentials has an unknown field envVars",
      ],
      [
        "in a redaction rule",
        (d: Json) => {
          d.credentials.redaction[0].title = "x";
          return d;
        },
        "credentials.redaction[0] has an unknown field title",
      ],
      [
        "in the agent policy",
        (d: Json) => ({ ...d, agentPolicy: { ...d.agentPolicy, allow: [] } }),
        "agentPolicy has an unknown field allow",
      ],
    ])("an unknown field %s", (_where, edit, problem) => {
      const dir = copyFixture({ declaration: edit });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(problem);
    });

    it("a server set-up OpsCrew doesn't have", () => {
      const dir = copyFixture({
        declaration: (declaration) => ({ ...declaration, serverSetup: "ssh" }),
      });
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('serverSetup must be "first-boot" or "host-plan"');
      expect(message).toContain("Fix:");
    });

    it("a missing field", () => {
      const dir = copyFixture({ declaration: ({ defaultImage: _, ...d }) => d });
      expect(refusal([dir])).toContain("the declaration has no defaultImage");
    });

    describe("a volume", () => {
      const VOLUME = { minGb: 10, maxGb: 10240, resize: "online" };
      const withVolume = (volume: Json) => copyFixture({ declaration: (d) => ({ ...d, volume }) });

      it.each([
        ["without minGb", { maxGb: 100, resize: "online" }, "volume has no minGb"],
        ["without resize", { minGb: 10, maxGb: 100 }, "volume.resize"],
        ["with an unknown field", { ...VOLUME, sameLocation: true }, "unknown field sameLocation"],
        ["with a fraction", { ...VOLUME, minGb: 10.5 }, "volume.minGb must be a whole number"],
        ["with no GB", { ...VOLUME, minGb: 0 }, "volume.minGb must be at least 1"],
        ["with maxGb below minGb", { ...VOLUME, maxGb: 5 }, "volume.maxGb must be at least minGb"],
        ["with another resize", { ...VOLUME, resize: "live" }, "volume.resize must be"],
      ])("%s", (_what, volume, problem) => {
        const dir = withVolume(volume);
        const message = refusal([dir]);
        expect(message).toContain(slash(dir));
        expect(message).toContain(problem);
        expect(message).toContain("Fix:");
      });

      it("is read and copied when it is whole", async () => {
        const declarations = collectDeclarations([withVolume(VOLUME)]);
        expect(declarations[0]?.volume).toEqual(VOLUME);
        const list = await loadContractsList("volume", renderContractsList(declarations));
        expect(list.CLOUD_PROVIDER_DECLARATIONS).toEqual(declarations);
        expect(renderContractsList(collectDeclarations([FIXTURE]))).not.toContain("volume");
      });
    });

    describe("a pool's credential (100)", () => {
      const TOKEN = {
        envVars: ["OPSCREW_CONTROLLER_FIXTURE_TOKEN"],
        place: "data centre",
        setup: "Make a data centre for them alone. Give its token no other right.",
      };
      const withToken = (controllerToken: Json) =>
        copyFixture({ declaration: (d) => ({ ...d, controllerToken }) });
      const PLACE = "controllerToken.place must be a short lower-case name";
      const SETUP = "controllerToken.setup must be one or two plain sentences";

      it.each([
        ["with an empty place", { ...TOKEN, place: "" }, PLACE],
        ["with a place in capitals", { ...TOKEN, place: "Team" }, PLACE],
        ["with a sentence as the place", { ...TOKEN, place: "a team. Make one" }, PLACE],
        ["with a place of two lines", { ...TOKEN, place: "data\ncentre" }, PLACE],
        ["with a place of many words", { ...TOKEN, place: "team of its very own" }, PLACE],
        [
          "with a place over 24 characters",
          { ...TOKEN, place: "organization account name" },
          PLACE,
        ],
        ["with a control character in setup", { ...TOKEN, setup: "Make\u001b[2J one." }, SETUP],
        ["with a setup of two lines", { ...TOKEN, setup: "Make one.\nUse it." }, SETUP],
        ["with a link in setup", { ...TOKEN, setup: "Make one at https://example.com." }, SETUP],
        ["with a bare link in setup", { ...TOKEN, setup: "Make one at example.com now." }, SETUP],
        ["with three sentences in setup", { ...TOKEN, setup: "One. Two. Three." }, SETUP],
        ["with half a sentence in setup", { ...TOKEN, setup: "Make one" }, SETUP],
        ["with an unknown field", { ...TOKEN, page: "docs" }, "unknown field page"],
      ])("%s", (_what, token, problem) => {
        const message = refusal([withToken(token)]);
        expect(message).toContain(problem);
        expect(message).toContain("Fix:");
      });

      it.each(["team", "sub-account", "data centre", "account", "organization"])(
        "is read with the place %s",
        (place) => {
          const [declaration] = collectDeclarations([withToken({ ...TOKEN, place })]);
          expect(declaration?.controllerToken).toEqual({ ...TOKEN, place });
        },
      );

      it("has its texts in a list of their own, which the declarations' readers don't bundle", async () => {
        const { envVars, ...texts } = TOKEN;
        const declarations = collectDeclarations([withToken(TOKEN)]);
        const list = await loadContractsList("pool-token", renderContractsList(declarations));
        expect(list.CLOUD_PROVIDER_DECLARATIONS).toEqual([
          { ...declarations[0], controllerToken: { envVars } },
        ]);
        expect(list.CLOUD_PROVIDER_POOL_TEXTS).toEqual({ fixturecloud: texts });

        const bare = collectDeclarations([withToken({ envVars })]);
        expect(bare[0]?.controllerToken).toEqual({ envVars });
        const without = await loadContractsList("bare-pool-token", renderContractsList(bare));
        expect(without.CLOUD_PROVIDER_DECLARATIONS).toEqual(bare);
        expect(without.CLOUD_PROVIDER_POOL_TEXTS).toEqual({});
      });
    });

    describe("outgoing mail (103)", () => {
      const MAIL = {
        port25: "on-request",
        page: "https://docs.example.com/smtp",
        requires: "Ask its support to open port 25.",
        reverseDns: "Set it on the server's page.",
        reverseDnsPage: "https://docs.example.com/rdns",
      };
      const withMail = (outgoingMail: Json) =>
        copyFixture({ declaration: (d) => ({ ...d, outgoingMail }) });

      it.each([
        ["without its page", { port25: "open" }, "outgoingMail has no page"],
        ["with another state", { ...MAIL, port25: "closed" }, "outgoingMail.port25 must be"],
        ["with a page that isn't https", { ...MAIL, page: "docs" }, "outgoingMail.page must be"],
        ["with half a sentence", { ...MAIL, reverseDns: "a\nb" }, "outgoingMail.reverseDns must"],
        [
          "on request, without what is asked",
          { port25: "on-request", page: MAIL.page },
          "outgoingMail.requires must say",
        ],
      ])("%s", (_what, mail, problem) => {
        const message = refusal([withMail(mail)]);
        expect(message).toContain(problem);
        expect(message).toContain("Fix:");
      });

      it("is copied into a list of its own, which the declarations' readers don't bundle", async () => {
        const declarations = collectDeclarations([withMail(MAIL)]);
        expect(declarations[0]?.outgoingMail).toEqual(MAIL);
        const list = await loadContractsList("outgoing-mail", renderContractsList(declarations));
        expect(list.CLOUD_PROVIDER_OUTGOING_MAIL).toEqual({ fixturecloud: MAIL });
        expect(list.CLOUD_PROVIDER_DECLARATIONS[0]).not.toHaveProperty("outgoingMail");
        const without = await loadContractsList(
          "no-outgoing-mail",
          renderContractsList(collectDeclarations([FIXTURE])),
        );
        expect(without.CLOUD_PROVIDER_OUTGOING_MAIL).toEqual({});
      });
    });

    describe("object storage (119)", () => {
      const withStorage = (id: string, order: number, objectStorage: unknown) =>
        copyFixture({
          declaration: (d) => ({ ...d, id, order, objectStorage }),
          packageJson: (pkg) => ({ ...pkg, name: `@opscrew/provider-${id}` }),
        });

      it.each([
        ["without whether it holds copies", {}, "objectStorage has no backups"],
        ["with another fact", { backups: true, price: 5 }, "price"],
      ])("%s", (_what, storage, problem) => {
        const message = refusal([withStorage("oak", 1, storage)]);
        expect(message).toContain(problem);
        expect(message).toContain("Fix:");
      });

      it("is copied into two lists of ids, which the declarations' readers don't bundle", async () => {
        const declarations = collectDeclarations([
          withStorage("pine", 3, { backups: true }),
          withStorage("oak", 2, { backups: false }),
          copyAs("elm", 1),
        ]);
        const list = await loadContractsList("object-storage", renderContractsList(declarations));
        expect(list.OBJECT_STORAGE_PROVIDERS).toEqual(["oak", "pine"]);
        expect(list.BACKUP_STORAGE_PROVIDERS).toEqual(["pine"]);
        for (const declaration of list.CLOUD_PROVIDER_DECLARATIONS) {
          expect(declaration).not.toHaveProperty("objectStorage");
        }
      });

      it("leaves both lists empty without one", async () => {
        const list = await loadContractsList(
          "no-object-storage",
          renderContractsList(collectDeclarations([copyAs("elm")])),
        );
        expect(list.OBJECT_STORAGE_PROVIDERS).toEqual([]);
        expect(list.BACKUP_STORAGE_PROVIDERS).toEqual([]);
      });
    });

    it("a declaration.json that isn't JSON", () => {
      const dir = copyFixture({});
      writeFileSync(join(dir, "declaration.json"), "{ id: fixturecloud }");
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("declaration.json is not valid JSON");
      expect(message).toContain("Fix: correct the JSON.");
    });

    it("a package.json that isn't JSON, or is missing", () => {
      const broken = copyFixture({});
      writeFileSync(join(broken, "package.json"), "{");
      const missing = copyFixture({});
      rmSync(join(missing, "package.json"));
      const message = refusal([broken, missing]);
      expect(message).toContain(`${slash(broken)}: package.json can't be read`);
      expect(message).toContain(`${slash(missing)}: package.json can't be read (it is missing)`);
      expect(message).toContain("Fix: give the package a valid package.json.");
    });

    it("a src/declaration.ts without declaration.json, which it never loads", () => {
      const dir = newDir();
      const marker = join(tmp, "ran.txt");
      mkdirSync(join(dir, "src"));
      writeFileSync(
        join(dir, "src", "declaration.ts"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport const declaration = {};\n`,
      );
      writeFileSync(join(dir, "package.json"), read(join(FIXTURE, "package.json")));
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("has src/declaration.ts, but a declaration is declaration.json");
      expect(message).toContain("never runs");
      expect(message).toContain("Fix:");
      expect(existsSync(marker)).toBe(false);
    });

    it("a src/declaration.ts left beside declaration.json", () => {
      const dir = copyFixture({});
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "declaration.ts"), "export const declaration = {};\n");
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("has src/declaration.ts beside declaration.json");
      expect(message).toContain("Fix: delete src/declaration.ts.");
    });

    it("a provider folder that is a link", () => {
      const link = join(tmp, `linked-${copies}`);
      symlinkSync(copyAs("linkcloud", 9003), link, "junction");
      const message = refusal([link]);
      expect(message).toContain(slash(link));
      expect(message).toContain("is a link to another folder");
      expect(message).toContain("Fix:");
    });

    it("a provider folder that is a link, when listing", () => {
      const providers = newDir();
      symlinkSync(copyAs("linkcloud", 9004), join(providers, "linkcloud"), "junction");
      expect(listProviderDirs(providers)).toEqual([join(providers, "linkcloud")]);
    });

    it.skipIf(!canLinkFiles)("a declaration.json that links outside its folder", () => {
      const outside = copyFixture({});
      const dir = newDir();
      writeFileSync(join(dir, "package.json"), read(join(FIXTURE, "package.json")));
      symlinkSync(join(outside, "declaration.json"), join(dir, "declaration.json"), "file");
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(
        "declaration.json is a link that leads outside the package's folder",
      );
      expect(message).toContain("Fix:");
    });

    it.skipIf(!canLinkFiles)("a package.json that links outside its folder", () => {
      const outside = copyFixture({});
      const dir = newDir();
      writeFileSync(join(dir, "declaration.json"), read(join(FIXTURE, "declaration.json")));
      symlinkSync(join(outside, "package.json"), join(dir, "package.json"), "file");
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("package.json is a link that leads outside the package's folder");
      expect(message).toContain("Fix:");
    });

    it.skipIf(!canLinkFiles)("a declaration.json that links to a missing file", () => {
      const dir = newDir();
      writeFileSync(join(dir, "package.json"), read(join(FIXTURE, "package.json")));
      symlinkSync(join(dir, "gone.json"), join(dir, "declaration.json"), "file");
      const message = refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("declaration.json is a link to a file that doesn't exist");
      expect(message).toContain("Fix:");
    });

    it("every problem at once", () => {
      const bad = copyAs("Bad", 9001);
      const reserved = copyAs("own", 9002);
      const message = refusal([bad, reserved]);
      expect(message).toContain(slash(bad));
      expect(message).toContain(slash(reserved));
    });
  });
});

/** `text` written as `<tmp>/<name>/generated/cloud-providers.ts` and imported. */
async function loadContractsList(name: string, text: string) {
  // Its one import is `import type`, so the module loads without the contracts beside it.
  const dir = join(tmp, name, "generated");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "cloud-providers.ts");
  writeFileSync(file, text);
  return (await import(pathToFileURL(file).href)) as {
    CLOUD_PROVIDER_IDS: readonly string[];
    CLOUD_PROVIDER_DECLARATIONS: readonly BuiltDeclaration[];
    CLOUD_PROVIDER_OUTGOING_MAIL: Readonly<Record<string, unknown>>;
    CLOUD_PROVIDER_POOL_TEXTS: Readonly<Record<string, unknown>>;
    OBJECT_STORAGE_PROVIDERS: readonly string[];
    BACKUP_STORAGE_PROVIDERS: readonly string[];
  };
}

describe("the rendered outputs", () => {
  it("name the fixture provider in each one", () => {
    const declarations = collectDeclarations([FIXTURE]);
    const contracts = renderContractsList(declarations);
    expect(contracts).toContain(
      'export const CLOUD_PROVIDER_IDS = [\n  "fixturecloud",\n] as const;',
    );
    expect(contracts).toContain('id: "fixturecloud",');
    expect(contracts).toContain(
      "pattern: /(?<![A-Za-z0-9_])fxc_[A-Za-z0-9]{40}(?![A-Za-z0-9_])/g,",
    );
    expect(contracts).toContain('sample: "fxc_{{alnum:40}}",');

    const registry = renderRegistryList(declarations);
    expect(registry).toContain(
      'import { definition as fixturecloudDefinition } from "@opscrew/provider-fixturecloud";',
    );
    expect(registry).toContain("  fixturecloudDefinition,\n");

    const pkg = JSON.parse(read(join(PROVIDERS, "registry", "package.json")));
    const { dependencies } = registryDependencies(declarations, pkg);
    expect(dependencies?.["@opscrew/provider-fixturecloud"]).toBe("workspace:*");
  });

  it("write the contracts list as a module whose data equals the declarations", async () => {
    const declarations = collectDeclarations([FIXTURE, copyAs("earlycloud", 5)]);
    const list = await loadContractsList("contracts", renderContractsList(declarations));
    expect(list.CLOUD_PROVIDER_IDS).toEqual(["earlycloud", "fixturecloud"]);
    expect(list.CLOUD_PROVIDER_DECLARATIONS).toEqual(declarations);
  });

  it("copy a declared server set-up after the default image, and write none when it is absent", async () => {
    const hostPlan = copyFixture({
      declaration: (declaration) => ({ ...declaration, serverSetup: "host-plan" }),
    });
    const declarations = collectDeclarations([hostPlan]);
    const text = renderContractsList(declarations);
    expect(text).toContain('    defaultImage: "ubuntu-24.04",\n    serverSetup: "host-plan",\n');
    const list = await loadContractsList("server-setup", text);
    expect(list.CLOUD_PROVIDER_DECLARATIONS).toEqual(declarations);
    expect(list.CLOUD_PROVIDER_DECLARATIONS[0]?.serverSetup).toBe("host-plan");
    expect(renderContractsList(collectDeclarations([FIXTURE]))).not.toContain("serverSetup");
  });

  it("write a pattern's literal as a built-in RegExp's, so a subclass can't put code in it", async () => {
    const [declaration] = collectDeclarations([FIXTURE]);
    if (declaration === undefined) throw new Error("no fixture declaration");
    class Injecting extends RegExp {
      override toString() {
        return "/x/g, injected: (globalThis.opscrewInjected = true), y: /y/g";
      }
    }
    const pattern = new Injecting("a", "g");
    Object.defineProperty(pattern, "source", {
      get: () => "a/, z: (globalThis.opscrewInjected = true), w: /b",
    });
    const rule = { ...declaration.credentials.redaction[0], id: "x", sample: "x", pattern };
    const tampered = {
      ...declaration,
      credentials: { ...declaration.credentials, redaction: [rule] },
    };
    const list = await loadContractsList("injected", renderContractsList([tampered]));
    expect((globalThis as { opscrewInjected?: boolean }).opscrewInjected).toBeUndefined();
    const written = list.CLOUD_PROVIDER_DECLARATIONS[0]?.credentials.redaction[0]?.pattern;
    expect(written?.source).toBe(new RegExp(pattern.source, "g").source);
    expect(written?.flags).toBe("g");
  });

  it("keep the registry's other dependencies and drop removed providers", () => {
    const declarations = collectDeclarations([FIXTURE]);
    const pkg = {
      name: "@opscrew/providers",
      dependencies: {
        zod: "^4",
        "@opscrew/provider-gonecloud": "workspace:*",
        "@opscrew/core": "workspace:*",
      },
      devDependencies: { vitest: "^5" },
    };
    const updated = registryDependencies(declarations, pkg);
    expect(Object.keys(updated)).toEqual(["name", "dependencies", "devDependencies"]);
    expect(Object.entries(updated.dependencies ?? {})).toEqual([
      ["@opscrew/core", "workspace:*"],
      ["@opscrew/provider-fixturecloud", "workspace:*"],
      ["zod", "^4"],
    ]);
    expect(pkg.dependencies).toHaveProperty("@opscrew/provider-gonecloud");
  });

  it("leave the registry's package.json as it is for the providers it names", () => {
    const file = join(PROVIDERS, "registry", "package.json");
    const pkg = JSON.parse(read(file)) as { dependencies: Record<string, string> };
    const ids = Object.keys(pkg.dependencies)
      .filter((name) => name.startsWith("@opscrew/provider-"))
      .map((name) => ({ id: name.slice("@opscrew/provider-".length) }));
    expect(json(registryDependencies(ids, pkg))).toBe(read(file));
  });

  it("are the same bytes on every run, with LF line endings", () => {
    const declarations = collectDeclarations([FIXTURE, copyAs("earlycloud", 5)]);
    const again = collectDeclarations([copyAs("earlycloud", 5), FIXTURE]);
    for (const render of [renderContractsList, renderRegistryList]) {
      expect(render(again)).toBe(render(declarations));
      expect(render(declarations)).not.toContain("\r");
    }
    expect(renderContractsList([...declarations].reverse())).toBe(
      renderContractsList(declarations),
    );
  });
});

describe("writeProviderModules", () => {
  /** A provider package folder holding a copy of the fixture's `module/`. */
  const packageWithModule = () => {
    const dir = newDir();
    cpSync(join(FIXTURE, "module"), join(dir, "module"), { recursive: true });
    return dir;
  };
  const generated = (dir: string, file: string) => join(dir, "src", "generated", file);

  it("writes no volume module when the package has no volume/ folder", () => {
    const dir = packageWithModule();
    writeProviderModules(dir);
    expect(existsSync(generated(dir, "module.ts"))).toBe(true);
    expect(existsSync(generated(dir, "volume-module.ts"))).toBe(false);
  });

  it("embeds the package's volume/ folder as src/generated/volume-module.ts", async () => {
    const dir = packageWithModule();
    mkdirSync(join(dir, "volume", "nested"), { recursive: true });
    writeFileSync(join(dir, "volume", "main.tf"), 'resource "x" "volume" {}\r\n');
    writeFileSync(join(dir, "volume", "nested", "outputs.tf"), 'output "volume_id" {}\n');
    writeProviderModules(dir);
    const text = read(generated(dir, "volume-module.ts"));
    expect(text).toContain("from this package's volume/ folder. Do not edit.");
    const embedded = (await import(pathToFileURL(generated(dir, "volume-module.ts")).href)) as {
      VOLUME_MODULE_FILES: Record<string, string>;
    };
    expect(embedded.VOLUME_MODULE_FILES).toEqual({
      "main.tf": 'resource "x" "volume" {}\n',
      "nested/outputs.tf": 'output "volume_id" {}\n',
    });
  });
});

describe("the committed generated files", () => {
  it("equal the rendering of the real providers, without the fixture", () => {
    const declarations = collectDeclarations(listProviderDirs(PROVIDERS));
    const committed = (path: string) => read(join(ROOT, path));
    expect(renderContractsList(declarations), STALE).toBe(committed(GENERATED.contracts));
    expect(renderRegistryList(declarations), STALE).toBe(committed(GENERATED.registry));
    const pkg = JSON.parse(committed(GENERATED.registryPackage));
    expect(json(registryDependencies(declarations, pkg)), STALE).toBe(
      committed(GENERATED.registryPackage),
    );
  });
});
