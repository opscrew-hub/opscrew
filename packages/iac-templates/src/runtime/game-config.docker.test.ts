/**
 * Feature 089 (T8912): typed config-edit in both runtimes, in containers.
 *
 * - **Docker:** the rendered typed-mode `game-agent.mjs` runs in `IMAGES.nodeAlpine` as uid 1000
 *   with a read-only root. A temp data folder holding Arma Reforger's `armar-server.json` is
 *   bind-mounted at `/game-data`, the recovery folder at `/game-config-recovery`.
 * - **Native:** a Debian bookworm container gets `nodejs` and `sudo` from apt, a `deploy` user and
 *   the game user `gamesrv-test`. The rendered native script is installed root-owned with its bounds
 *   in `/etc/opscrew/game-agent/test`, and the data helper at
 *   `/usr/local/libexec/opscrew-linuxgsm-data-test` and the sudoers file exactly as the
 *   `game-agent` step writes them (`nativeAgentFiles`). Its credentials and action log are in
 *   `/srv/apps/test`, as the unit's are. The agent's typed route runs as `deploy` and reaches
 *   `armar-server.json` in `/srv/gamesrv/test/serverfiles` only through sudo and the helper, as the
 *   game user.
 *
 * In each, the runner (`__fixtures__/game-config-runner.mjs`) calls the agent's handler for a
 * read, a patch, a stale patch, a rollback, and a patch onto a file another uid owns. After each
 * step the test checks the file's bytes (so every byte outside the patched spans), its owner and
 * mode, that no temp file is left, and that no fixture secret is in any reply or audit line. Then it
 * reads, patches and rolls back one file of each format #565 added (T8917).
 *
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes its
 * containers and temp folders, pass or fail, and the images it pulled.
 */
import { readFileSync } from "node:fs";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import { GAME_CONFIG_FORMATS } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bytesOf,
  cleanUp,
  dockerRuntime,
  type GameFiles,
  namesIn,
  nativeRuntime,
  ownerOf,
  type Runner,
  type Runtime,
  sh,
  skipReason,
} from "./__fixtures__/game-config-containers";
import { FORMAT_FILES, FORMAT_SECRETS } from "./__fixtures__/game-config-formats";

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping typed game config edits in containers (089): ${reason}`);
}

/** Arma Reforger's config in the shape of LinuxGSM's default, its fake secrets expanded. */
const ARMA_TEXT = expandFakeSecrets(
  readFileSync(
    new URL(
      "../../../server-agent/src/game-config/__fixtures__/json/armar-server.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const SECRETS = ["rcon", "game", "admin"].map((seed) => fakeSecret("generic-password", seed));
const ARMA = "armar-server.json";
const PATCH = { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true };
const CHANGED = Object.keys(PATCH);

/** The files of `formats/` beside the fixture, sorted as `ls` lists them. */
const FORMAT_NAMES = FORMAT_FILES.map(({ grant }) => grant.path.replace("formats/", "")).sort();

/** `text` with `from` replaced once, checking it is there exactly once. */
function once(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, to);
}
const ARMA_PATCHED = once(
  once(ARMA_TEXT, '"maxPlayers": 64,', '"maxPlayers": 48,'),
  '"disableThirdPerson": false,',
  '"disableThirdPerson": true,',
);

/** plan.md D5's grant, on the fixture at the data root. */
const GRANT = {
  path: ARMA,
  format: "json",
  fields: [
    { pointer: "/game/name", type: "string", maxLength: 64 },
    { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
    { pointer: "/game/visible", type: "boolean" },
    { pointer: "/game/gameProperties/disableThirdPerson", type: "boolean" },
    { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
  ],
};
/** The fixture's grant and one of each format #565 added: the 8 typed files a plan may grant. */
const GRANTS = [GRANT, ...FORMAT_FILES.map(({ grant }) => grant)];
/** The format whose file the native game keeps in its user's home folder (`root: home`, T8918). */
const HOME_FORMAT = "sii";
const READ_FIELDS = [
  {
    pointer: "/game/name",
    type: "string",
    access: "read-write",
    state: "set",
    value: "OpsCrew fixture server",
  },
  { pointer: "/game/maxPlayers", type: "integer", access: "read-write", state: "set", value: 64 },
  { pointer: "/game/visible", type: "boolean", access: "read-write", state: "set", value: true },
  {
    pointer: "/game/gameProperties/disableThirdPerson",
    type: "boolean",
    access: "read-write",
    state: "set",
    value: false,
  },
  { pointer: "/bindPort", type: "integer", access: "read", state: "set", value: 2001 },
];

/** The game's files; the native game keeps one of them in its user's home folder. */
const gameFiles = (native: boolean): GameFiles => ({
  grants: GRANTS.map((grant) =>
    native && grant.format === HOME_FORMAT ? { ...grant, root: "home" } : grant,
  ),
  files: {
    [ARMA]: ARMA_TEXT,
    ...Object.fromEntries(FORMAT_FILES.map(({ grant, text }) => [grant.path, text])),
  },
  homeFolders: ["formats"],
});

/**
 * The scenario both runtimes run, in order: each step relies on the one before. `extra` is one
 * more check of the runtime, after them.
 */
function scenario(
  name: string,
  setup: () => Runtime,
  extra?: [title: string, check: (rt: Runtime) => void],
) {
  describe.skipIf(reason !== undefined)(name, () => {
    let rt: Runtime;
    let runner: Runner;
    /** Every reply, as the runner printed it. */
    const replies: string[] = [];
    let first = "";
    let patched = "";
    let id = 0;
    const ask = async (op: string, more: Record<string, unknown> = {}) => {
      const reply = await runner.ask({
        requestId: `${op}-${++id}`,
        action: "config-edit",
        op,
        file: ARMA,
        ...more,
      });
      replies.push(JSON.stringify(reply));
      return reply;
    };
    /** The file's bytes, owner and mode, and no temp file beside it. */
    const expectFile = (text: string, owner = rt.owner) => {
      expect(bytesOf(rt.container, `${rt.folder}/${ARMA}`)).toBe(text);
      expect(ownerOf(rt.container, `${rt.folder}/${ARMA}`)).toBe(`${owner}:644`);
      expect(namesIn(rt.container, rt.folder)).toEqual([ARMA, "formats"]);
    };

    beforeAll(async () => {
      rt = setup();
      runner = rt.runner();
      const hello = await runner.next();
      replies.push(JSON.stringify(hello));
      expect(hello).toMatchObject({
        type: "hello",
        config: {
          protocol: 1,
          formats: {
            ...Object.fromEntries(GAME_CONFIG_FORMATS.map((format) => [format, 1])),
            ini: 2,
          },
          readPointers: 50,
          newFiles: [
            "ini",
            "properties",
            "keyvalue",
            "cvars",
            "yaml",
            "armacfg",
            "toml",
            "unturned",
            "miniyaml",
          ],
        },
      });
    }, 600_000);

    afterAll(async () => {
      await runner?.close();
    });

    it("reads the granted fields with a revision, and nothing else of the file", async () => {
      const reply = await ask("read", { requestId: "read-1" });
      expect(reply).toMatchObject({
        ok: true,
        requestId: "read-1",
        op: "read",
        file: ARMA,
        format: "json",
        adapter: "json@1",
        revision: expect.stringMatching(/^r1\.[0-9a-f]{64}$/),
        requireStopped: false,
        running: true,
        fields: READ_FIELDS,
      });
      first = reply.revision as string;
      expectFile(ARMA_TEXT);
    });

    it("patches two fields, changing only their bytes, and keeps one recovery copy", async () => {
      const reply = await ask("patch", { revision: first, set: PATCH });
      expect(reply).toMatchObject({
        ok: true,
        op: "patch",
        revision: expect.stringMatching(/^r1\.[0-9a-f]{64}$/),
        changed: CHANGED,
        restartRequired: true,
      });
      patched = reply.revision as string;
      expect(patched).not.toBe(first);
      expectFile(ARMA_PATCHED);
      const kept = namesIn(rt.container, rt.recovery);
      expect(kept.map((entry) => entry.replace(/^[0-9a-f]{64}/, ""))).toEqual([".copy", ".record"]);
      for (const entry of kept) {
        expect(ownerOf(rt.container, `${rt.recovery}/${entry}`)).toBe(`${rt.owner}:600`);
      }
      expect(ownerOf(rt.container, rt.recovery)).toBe(`${rt.owner}:700`);
    });

    it("refuses a stale patch, writing nothing", async () => {
      const reply = await ask("patch", { revision: first, set: { "/game/maxPlayers": 10 } });
      expect(reply).toMatchObject({ ok: false, op: "patch", code: "stale-revision" });
      expectFile(ARMA_PATCHED);
      expect(namesIn(rt.container, rt.recovery)).toHaveLength(2);
    });

    it("rolls the patch back once, removing the recovery copy", async () => {
      const reply = await ask("rollback", { revision: patched });
      expect(reply).toMatchObject({
        ok: true,
        op: "rollback",
        revision: first,
        changed: CHANGED,
        restartRequired: true,
      });
      expectFile(ARMA_TEXT);
      expect(namesIn(rt.container, rt.recovery)).toEqual([]);
      const again = await ask("rollback", { revision: first });
      expect(again).toMatchObject({ ok: false, op: "rollback", code: "no-recovery" });
      expectFile(ARMA_TEXT);
    });

    it("refuses a patch onto a file another uid owns, leaving it as it was", async () => {
      sh(rt.container, "0", `chown ${rt.other} ${`${rt.folder}/${ARMA}`}`);
      const read = await ask("read");
      expect(read).toMatchObject({ ok: true, revision: first, fields: READ_FIELDS });
      const reply = await ask("patch", { revision: first, set: PATCH });
      expect(reply).toMatchObject({ ok: false, op: "patch", code: "owner-mismatch" });
      expectFile(ARMA_TEXT, rt.other);
      expect(namesIn(rt.container, rt.recovery)).toEqual([]);
    });

    it.each(FORMAT_FILES)(
      "reads, patches and rolls back a $grant.format file, changing only the granted values",
      async ({ grant, text, set, patched, runsOtherFiles }) => {
        const inHome = grant.format === HOME_FORMAT && rt.home !== undefined;
        const root = inHome ? { root: "home" } : {};
        const file = grant.path;
        const folder = inHome ? rt.home : rt.folder;
        const own = `${folder}/${file}`;
        const expectBytes = (bytes: string) => {
          expect(bytesOf(rt.container, own)).toBe(bytes);
          expect(ownerOf(rt.container, own)).toBe(`${rt.owner}:644`);
          expect(namesIn(rt.container, `${folder}/formats`)).toEqual(FORMAT_NAMES);
        };
        const read = await ask("read", { file, ...root });
        expect(read).toMatchObject({
          ok: true,
          file,
          ...root,
          format: grant.format,
          adapter: `${grant.format}@1`,
          fields: grant.fields.map(({ pointer }) => ({ pointer, state: "set" })),
        });
        expect(read.runsOtherFiles).toBe(runsOtherFiles ? true : undefined);
        const patch = await ask("patch", { file, ...root, revision: read.revision, set });
        expect(patch).toMatchObject({ ok: true, changed: Object.keys(set) });
        expectBytes(patched);
        const rollback = await ask("rollback", { file, ...root, revision: patch.revision });
        expect(rollback).toMatchObject({ ok: true, revision: read.revision });
        expectBytes(text);
        expect(namesIn(rt.container, rt.recovery)).toEqual([]);
      },
    );

    it("puts no fixture secret and no value in any reply, audit line or log line", () => {
      const audit = sh(rt.container, "0", `cat ${rt.audit}`);
      const entries = audit
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const typed = entries.filter((entry) => entry.action === "config-edit");
      expect(typed.length).toBeGreaterThanOrEqual(7);
      for (const entry of typed) {
        expect(entry).not.toHaveProperty("set");
        expect(entry).not.toHaveProperty("value");
        const { ts: _ts, ...rest } = entry;
        // No patched value: 48 or 10 as a JSON value.
        expect(JSON.stringify(rest)).not.toMatch(/:(?:48|10)[,}\]]/);
      }
      // The check means something only when the fixture holds every secret it looks for.
      for (const secret of SECRETS) expect(ARMA_TEXT).toContain(secret);
      for (const secret of FORMAT_SECRETS) {
        expect(FORMAT_FILES.some(({ text }) => text.includes(secret))).toBe(true);
      }
      for (const secret of [...SECRETS, ...FORMAT_SECRETS, ...rt.secrets]) {
        for (const text of [...replies, audit, runner.stdout, runner.stderr]) {
          expect(text).not.toContain(secret);
        }
      }
    });

    if (extra) it(extra[0], () => extra[1](rt));
  });
}

afterAll(cleanUp, 120_000);

scenario("typed config-edit in the Docker agent's container (089, T8912)", () =>
  dockerRuntime("edit", gameFiles(false)),
);

scenario(
  "typed config-edit through the native agent and its data helper (089, T8912)",
  () => nativeRuntime("edit", gameFiles(true)),
  [
    "checks whether the game runs with an unprivileged systemctl, as deploy",
    (rt) => {
      const calls = sh(rt.container, "0", "cat /tmp/systemctl.calls").split("\n");
      const deploy = sh(rt.container, "0", "id -u deploy");
      expect(calls.length).toBeGreaterThanOrEqual(7);
      for (const call of calls) {
        expect(call).toMatch(
          new RegExp(
            `^${deploy} (?:is-active|show --property=TasksCurrent --value) opscrew-gamesrv-test\\.service$`,
          ),
        );
      }
    },
  ],
);
