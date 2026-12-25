import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDGE_PROVIDERS, edgeProvider } from "@opscrew/edge-providers";
import { afterEach, describe, expect, it } from "vitest";
import { acmeDns01ProviderHook } from "./dns01";

/** The providers a server can prove a name at, from the registry. */
const IDS = EDGE_PROVIDERS.filter(({ acmeDns01 }) => acmeDns01 !== undefined).map(({ id }) => id);

const VALUE = `${"a".repeat(20)}-_${"Z".repeat(21)}`;
const OTHER = "b".repeat(43);
/** Not a real token: only its characters matter here, `$` among them. */
const FAKE = ["7711", "not-a-real-token-0123"].join("$");

const hookOf = (id: string) => {
  const { acmeDns01, displayName } = edgeProvider(id);
  if (acmeDns01 === undefined) throw new Error(`${id} has no ACME DNS-01`);
  return acmeDns01ProviderHook(id, displayName, acmeDns01);
};

const HAVE_SH = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;

describe("the ACME DNS-01 helper for a zone at another DNS provider (#607)", () => {
  it("exists for Bunny DNS and Gcore DNS", () => {
    expect(IDS).toEqual(expect.arrayContaining(["bunny", "gcore"]));
  });

  it.skipIf(!HAVE_SH).each(IDS)("passes sh -n for %s", (id) => {
    const res = spawnSync("sh", ["-n"], { input: hookOf(id), encoding: "utf8", timeout: 60_000 });
    expect(res.status, res.stderr).toBe(0);
  });
});

describe.skipIf(!HAVE_SH || process.platform === "win32")(
  "that helper in sh, with fakes for curl, sleep and stat (#607)",
  { timeout: 60_000 },
  () => {
    const dirs: string[] = [];
    afterEach(async () => {
      for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
    });

    /** `answers`: what the API says to each call in turn, as `<status> <body>`. */
    async function setup(id: string, answers: string[], o: { env?: string; seen?: boolean } = {}) {
      const root = await mkdtemp(join(tmpdir(), "opscrew-acme-"));
      dirs.push(root);
      const bin = join(root, "bin");
      await mkdir(bin);
      const script = join(root, "hook");
      await writeFile(script, hookOf(id));
      const envFile = join(root, "acme.env");
      await writeFile(
        envFile,
        o.env ?? `OPSCREW_ACME_DNS01_TOKEN=${FAKE}\nOPSCREW_ACME_DNS01_ZONE=42/example.com\n`,
      );
      for (const [i, answer] of answers.entries()) {
        const [status = "", ...body] = answer.split(" ");
        await writeFile(join(root, `answer${i + 1}`), `${body.join(" ")}\n${status}`);
      }
      const seen = o.seen === false ? "" : `echo '"${VALUE}"'`;
      const fakes: Record<string, string> = {
        stat: 'case "$2" in\n  %u) echo 0 ;;\n  *) case "$3" in *.env) echo 600 ;; *) echo 755 ;; esac ;;\nesac',
        sleep: `echo "$1" >> "${root}/sleeps"`,
        curl: [
          'case "$*" in',
          `  *cloudflare-dns.com*) echo "$*" >> "${root}/resolver"; ${seen}`,
          "    exit 0 ;;",
          "esac",
          `n=$(($(cat "${root}/n" 2>/dev/null || echo 0) + 1))`,
          `echo "$n" > "${root}/n"`,
          `cat >> "${root}/config"`,
          "d=",
          "while [ $# -gt 0 ]; do",
          '  case "$1" in -X) m=$2 ;; --data) d=$2 ;; https://*) u=$1 ;; esac',
          "  shift",
          "done",
          `echo "$m $u $d" >> "${root}/calls"`,
          `cat "${root}/answer$n"`,
        ].join("\n"),
      };
      for (const [name, text] of Object.entries(fakes)) {
        await writeFile(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
      }
      const run = (env: Record<string, string> = {}) =>
        spawnSync("sh", [script], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            OPSCREW_DNSSRV_ACME_ENV: envFile,
            CERTBOT_DOMAIN: "app.example.com",
            CERTBOT_VALIDATION: VALUE,
            ...env,
          },
        });
      const lines = async (name: string) =>
        (await readFile(join(root, name), "utf8").catch(() => ""))
          .split("\n")
          .filter((line) => line !== "");
      return { run, lines };
    }

    it("adds a TXT record in Bunny DNS, says its id, and deletes it by that id", async () => {
      const added = await setup("bunny", ['201 {"Id":981,"Type":3,"Ttl":60,"Value":"x"}']);
      const set = added.run();
      expect(set.status, set.stderr).toBe(0);
      expect(set.stdout.trim()).toBe("981");
      expect(await added.lines("calls")).toEqual([
        `PUT https://api.bunny.net/dnszone/42/records {"Type":3,"Ttl":60,"Name":"_acme-challenge.app","Value":"${VALUE}"}`,
      ]);
      expect(await added.lines("config")).toEqual([`header = "AccessKey: ${FAKE}"`]);
      expect(`${set.stdout}${set.stderr}`).not.toContain(FAKE);

      const cleared = await setup("bunny", ["204 "]);
      expect(cleared.run({ CERTBOT_AUTH_OUTPUT: "981" }).status).toBe(0);
      expect(await cleared.lines("calls")).toEqual([
        "DELETE https://api.bunny.net/dnszone/42/records/981 ",
      ]);
      expect(await cleared.lines("resolver")).toEqual([]);
    });

    it("names the challenge at the zone's apex without the zone", async () => {
      const { run, lines } = await setup("bunny", ['201 {"Id":1}']);
      expect(run({ CERTBOT_DOMAIN: "*.example.com" }).status).toBe(0);
      expect((await lines("calls"))[0]).toContain('"Name":"_acme-challenge","');
    });

    it("keeps the other value in Gcore DNS's record set, both ways", async () => {
      const at =
        "https://api.gcore.com/dns/v2/zones/example.com/_acme-challenge.app.example.com/TXT";
      const quoted = `{"ttl":120,"resource_records":[{"content":["\\"${OTHER}\\""],"id":7}]}`;
      const set = await setup("gcore", [`200 ${quoted}`, "200 {}"]);
      const added = set.run();
      expect(added.status, added.stderr).toBe(0);
      expect(await set.lines("calls")).toEqual([
        `GET ${at} `,
        `PUT ${at} {"ttl":120,"resource_records":[{"content":["${OTHER}"]},{"content":["${VALUE}"]}]}`,
      ]);
      expect((await set.lines("config"))[0]).toBe(`header = "Authorization: APIKey ${FAKE}"`);

      const first = await setup("gcore", ['404 {"error":"not found"}', "200 {}"]);
      expect(first.run().status).toBe(0);
      expect((await first.lines("calls"))[1]).toBe(
        `POST ${at} {"ttl":120,"resource_records":[{"content":["${VALUE}"]}]}`,
      );

      const both = `{"resource_records":[{"content":["${OTHER}"]},{"content":["${VALUE}"]}]}`;
      const clear = await setup("gcore", [`200 ${both}`, "200 {}"]);
      expect(clear.run({ CERTBOT_AUTH_OUTPUT: "" }).status).toBe(0);
      expect((await clear.lines("calls"))[1]).toBe(
        `PUT ${at} {"ttl":120,"resource_records":[{"content":["${OTHER}"]}]}`,
      );

      const alone = `{"resource_records":[{"content":["${VALUE}"]}]}`;
      const last = await setup("gcore", [`200 ${alone}`, "200 {}"]);
      expect(last.run({ CERTBOT_AUTH_OUTPUT: "" }).status).toBe(0);
      expect((await last.lines("calls"))[1]).toBe(`DELETE ${at} `);
    });

    it.each(IDS)("says when %s refuses the token, without the token", async (id) => {
      const { run } = await setup(id, ['403 {"Message":"no"}']);
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("HTTP 403");
      expect(result.stderr).toContain(edgeProvider(id).acmeDns01?.envVar);
      expect(result.stderr).not.toContain(FAKE);
    });

    it("names the provider's limit to addresses only where it has one", async () => {
      const bunny = await setup("bunny", ["401 {}"]);
      const { stderr } = bunny.run();
      expect(stderr).toContain("Allowed IPs");
      expect(stderr).toContain("this server's address");
      const gcore = await setup("gcore", ["401 {}"]);
      expect(gcore.run().stderr).not.toContain("this server's address");
    });

    it("waits until the record can be read, and goes on after a while when it can't", async () => {
      const { run, lines } = await setup("bunny", ['201 {"Id":1}'], { seen: false });
      expect(run().status).toBe(0);
      expect(await lines("resolver")).toHaveLength(14);
      expect((await lines("sleeps")).reduce((sum, s) => sum + Number(s), 0)).toBeLessThan(300);
    });

    it("calls nothing for a name outside the zone or a file it can't use", async () => {
      const outside = await setup("bunny", ["201 {}"]);
      expect(outside.run({ CERTBOT_DOMAIN: "app.example.net" }).stderr).toContain(
        "not in the zone",
      );
      expect(await outside.lines("calls")).toEqual([]);
      for (const env of [
        "OPSCREW_ACME_DNS01_ZONE=42/example.com\n",
        `OPSCREW_ACME_DNS01_TOKEN=${FAKE}\n`,
        'OPSCREW_ACME_DNS01_TOKEN=a"b\nOPSCREW_ACME_DNS01_ZONE=42/example.com\n',
        `OPSCREW_ACME_DNS01_TOKEN=${FAKE}\nOPSCREW_ACME_DNS01_ZONE=x/example.com\n`,
      ]) {
        const bad = await setup("bunny", ["201 {}"], { env });
        expect(bad.run().status).toBe(1);
        expect(await bad.lines("calls")).toEqual([]);
      }
    });
  },
);
