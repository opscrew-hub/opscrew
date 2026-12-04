/**
 * The live pass of UpCloud (docs/e2e.md "UpCloud", SC-3517, SC-3519, SC-3521):
 * `examples/flask-sqlite` on one `PREMIUM-2xCPU-2GB` in de-fra1 (Frankfurt), on the UpCloud account
 * `UPCLOUD_TOKEN` reaches. UpCloud bills it by the started hour (about €0.024 an hour for the
 * server, plus its backup at €0.056 per GB a month while it exists). The app is named after the
 * run, so nothing of an earlier run is ever taken for this one's. Steps, in order:
 * 1. the token check, UpCloud's plan list holding the five `PREMIUM-` plans OpsCrew offers, and the
 *    interview choosing UpCloud from its token alone;
 * 2. design: one `PREMIUM-2xCPU-2GB` in de-fra1, priced in EUR, with no Simple Backup;
 * 3. provision: one server titled after the app, labelled `opscrew-app`, UpCloud's own firewall off,
 *    no takeover;
 * 4. the first boot as cloud-init saw it: the `user_data` UpCloud accepted is MIME multipart, a
 *    `text/cloud-boothook` part before the `text/cloud-config` one; the server firewall's step
 *    logged before cloud-init's config modules started; OpsCrew's nftables table loaded;
 * 5. the first deploy, verify, status, and the app on its domain;
 * 6. a whole-server snapshot (an on-demand backup), billed per GB; 7. its restore, and verify again;
 * 8. secure on the server's own firewall (cloud firewall: none; server firewall: on), and drift;
 * 9. a reboot through UpCloud, and secure again: the firewall's rules are kept;
 * 10. destroy: no server titled `<app>` or `<app>-…` left, nothing in Cloudflare; the backups
 *     OpsCrew took, which OpsCrew never deletes, listed for the operator to delete;
 * 11. the token in no output, log, audit entry, state file, plan or commit.
 * Facts the pass settles are logged as `observed:` lines (research R6, "To test live").
 * Whatever fails after provision, the cleanup still destroys the app and fails the run on any
 * server of it left at UpCloud, and names every backup of it that remains.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readServerAddresses } from "@opscrew/agents";
import type { ServerSnapshotApi, VpsConnector } from "@opscrew/contracts";
import { cloudTarget, FIRST_BOOT_LOG, IMAGES, SERVER_FIREWALL_TABLE } from "@opscrew/iac-templates";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import { describe, expect } from "vitest";
import { z } from "zod";
import { minutes } from "./cloud";
import { readValue, writeValue } from "./component-checks";
import { serverSnapshotId, takeoverLines, unsaid } from "./contabo-support";
import { AppEnvironments } from "./environment-checks";
import { LiveRun, serverSettings } from "./harness";
import {
  approvedRestore,
  type DeployRun,
  deployLogLeaks,
  listSnapshots,
  snapshotOf,
} from "./snapshots-checks";
import { missingVariables } from "./support";

const ENV = process.env;
const GATE = "OPSCREW_E2E_UPCLOUD";
/** UpCloud's one variable, its API token, as OpsCrew reads it. */
const [TOKEN = "UPCLOUD_TOKEN"] = cloudProvider("upcloud").credentials.envVars;
/** UpCloud's API, which the test reads only to check what OpsCrew did there. */
const UPCLOUD_API = "https://api.upcloud.com/1.3";
const VARIABLES = [
  TOKEN,
  "OPSCREW_E2E_GITHUB_REPO",
  "OPSCREW_E2E_GITHUB_TOKEN",
  "OPSCREW_E2E_CLOUDFLARE_TOKEN",
  "OPSCREW_E2E_DOMAIN",
];
/**
 * The plan the pass runs and its zone. Design sizes 1 vCPU and 2 GB for fewer than 1,000 users a
 * month, which the cheapest Premium plan holds with its 50 GB MaxIOPS disk.
 */
const PLAN = "PREMIUM-2xCPU-2GB";
const ZONE = "de-fra1";
/** An app with its own SQLite file, whose value shows that the restore put the backup back. */
const EXAMPLE = "flask-sqlite";
const SETTINGS = { ...serverSettings(ENV), app: EXAMPLE };
const MISSING = missingVariables(ENV, GATE, VARIABLES);
if (ENV[GATE] === "1" && MISSING.length > 0) {
  console.warn(
    `OpsCrew E2E (UpCloud): skipped, set ${MISSING.join(", ")} (see docs/e2e.md, "UpCloud").`,
  );
}

/** The check `opscrew secure` runs on a server with no cloud firewall, as SECURITY_REPORT.md titles it. */
const FIREWALL_CHECK = "The server's own firewall lets in only what the plan allows";

/** The line the server firewall's step logs once its rules are loaded (`date -Is` after it). */
const FIREWALL_ON = /opscrew: server firewall on (\S+)/;
/** The marker the boothook writes (root's, 0600) once the server firewall's step succeeded. */
const FIREWALL_DONE = "/etc/opscrew/server-firewall.done";

/** Where cloud-init keeps the user data the datasource gave it, and its stages' times. */
const USER_DATA = "/var/lib/cloud/instance/user-data.txt";
const CLOUD_INIT_STATUS = "/var/lib/cloud/data/status.json";

/**
 * `command` run as the server's root, from `deploy` (who has no sudo but is in the docker group),
 * as `opscrew secure` reads the firewall: the host's own binaries, in the host's network, read-only.
 */
function asRoot(command: string): string {
  return `docker run --rm --network host --cap-drop ALL --cap-add NET_ADMIN --cap-add SYS_CHROOT --volume /:/host:ro ${IMAGES.caddy.ref} chroot /host ${command}`;
}

// --- UpCloud's answers the test reads (developers.upcloud.com/1.3/).

const labelsSchema = z.looseObject({
  label: z.array(z.looseObject({ key: z.string(), value: z.string() })),
});
/** `GET /server`: every server of the account, by title. */
const serverListSchema = z.looseObject({
  servers: z.looseObject({
    server: z.array(z.looseObject({ uuid: z.string(), title: z.string(), zone: z.string() })),
  }),
});
/** `GET /server/{uuid}`: its plan, zone, labels and whether UpCloud's own firewall is on. */
const serverSchema = z.looseObject({
  server: z.looseObject({
    plan: z.string(),
    zone: z.string(),
    firewall: z.string(),
    labels: labelsSchema.optional(),
  }),
});
/** `GET /storage/backup`: every backup of the account. */
const backupListSchema = z.looseObject({
  storages: z.looseObject({
    storage: z.array(
      z.looseObject({ uuid: z.string(), title: z.string(), size: z.number(), created: z.string() }),
    ),
  }),
});
/** `GET /plan`: each plan's name. */
const planListSchema = z.looseObject({
  plans: z.looseObject({ plan: z.array(z.looseObject({ name: z.string() })) }),
});
/** cloud-init's `status.json`: when each stage started, in seconds since the epoch. */
const cloudInitStatusSchema = z.looseObject({
  v1: z.looseObject({
    "modules-config": z.looseObject({ start: z.number().nullable() }),
  }),
});

/**
 * The `Content-Type` of each part of a MIME multipart user data, in order; none when it isn't
 * multipart.
 */
function mimeParts(userData: string): string[] {
  const types = [...userData.matchAll(/^Content-Type:\s*([^;\s]+)/gim)].map((m) =>
    (m[1] ?? "").toLowerCase(),
  );
  return types[0] === "multipart/mixed" ? types.slice(1) : [];
}

/**
 * The results SECURITY_REPORT.md gives the server's own firewall, one per server (`Pass`,
 * `**Fail**`, ...): its rows in the server checks' table.
 */
function firewallResults(report: string): string[] {
  return report
    .split(/\r?\n/)
    .filter((line) => line.includes(`| ${FIREWALL_CHECK} |`))
    .map((line) => line.split("|")[1]?.trim() ?? "");
}

describe.skipIf(MISSING.length > 0)(
  MISSING.length > 0
    ? `live UpCloud (skipped: set ${MISSING.join(", ")}; see docs/e2e.md, "UpCloud")`
    : `live UpCloud: examples/${EXAMPLE} on one ${PLAN} in ${ZONE}`,
  () => {
    const run: LiveRun = new LiveRun({
      label: "UpCloud",
      name: "upcloud",
      settings: SETTINGS,
      afterCli: () => envs.rememberServers(),
    });
    const envs = new AppEnvironments(run, "");
    const { log } = run;
    const credentials: Record<string, string> = {
      [TOKEN]: ENV[TOKEN]?.trim() ?? "",
    };
    run.scrubber.add(ENV[TOKEN], TOKEN);
    const app = `e2e-upc-${run.runId}`;
    const before = `value-${run.runId}-before`;
    const after = `value-${run.runId}-after`;
    const deployRuns: DeployRun[] = [];
    const site = () => `https://${run.appHost}`;
    const ageKey = () => join(run.work, "age-key.txt");
    /** The app's server's UUID, OpsCrew's id of it at UpCloud. */
    let serverId = "";
    let ipv4: string | undefined;
    /** The whole-server snapshot of step 6, which step 7 restores. */
    let snapshot = "";
    let connector: VpsConnector | undefined;

    /** OpsCrew's own UpCloud connector, with the token, built on first use. */
    function upcloudConnector(): VpsConnector {
      connector ??= cloudProvider("upcloud").connector({ env: credentials });
      return connector;
    }

    /** UpCloud's server API through OpsCrew's connector. A server's id there is its UUID. */
    function upcloud(): ServerSnapshotApi {
      const api = upcloudConnector().servers;
      if (api === undefined) throw new Error("OpsCrew's UpCloud connector has no server API.");
      return api;
    }

    /**
     * `GET path` of UpCloud's API with the token, its answer parsed with `schema`: what OpsCrew's
     * server API doesn't read. The test reaches the provider package only through the registry.
     */
    async function upcloudGet<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> {
      const answer = await fetch(`${UPCLOUD_API}${path}`, {
        headers: { Authorization: `Bearer ${credentials[TOKEN]}`, "User-Agent": "opscrew-e2e" },
      });
      if (!answer.ok) {
        throw new Error(
          `UpCloud answered HTTP ${answer.status} to GET ${path}: ${await answer.text()}`,
        );
      }
      return schema.parse(await answer.json());
    }

    /**
     * Every server of the account titled `<app>` or `<app>-…`, whatever its labels, as
     * `<title> (<uuid> in <zone>)`.
     */
    async function serversLeft(): Promise<string[]> {
      const { servers } = await upcloudGet("/server", serverListSchema);
      return servers.server
        .filter(({ title }) => title === app || title.startsWith(`${app}-`))
        .map(({ title, uuid, zone }) => `${title} (${uuid} in ${zone})`);
    }

    /** Every backup of the account titled `opscrew-<app>-…`: the ones OpsCrew took for the run. */
    async function backupsLeft(): Promise<string[]> {
      const { storages } = await upcloudGet("/storage/backup", backupListSchema);
      return storages.storage
        .filter(({ title }) => title.startsWith(`opscrew-${app}-`))
        .map(({ title, uuid, size }) => `${title} (${uuid}, ${size} GB)`);
    }

    /** Runs `opscrew secure` and gives SECURITY_REPORT.md. */
    async function secureReport(): Promise<string> {
      const secure = await run.opscrew("secure");
      expect(secure.output, "secure's report").toContain("SECURITY_REPORT.md");
      return readFile(run.paths().files.securityReport, "utf8");
    }

    run.step(
      `1. examples/${EXAMPLE} named ${app}: the token check, UpCloud's plan list, init, analyze and the interview, which chooses UpCloud from its token alone`,
      minutes(15),
      async () => {
        const check = await upcloudConnector().verifyCredentials();
        log(`observed: the token check ${check.ok ? "passed" : "failed"}: ${check.message}`);
        expect(check.ok, `UpCloud's token check: ${check.message}`).toBe(true);
        // Only two Premium names are in UpCloud's sources (decision 24): the list settles the rest.
        const { plans } = await upcloudGet("/plan", planListSchema);
        const names = plans.plan.map(({ name }) => name);
        expect(
          (await upcloudConnector().catalog().listOffers(ZONE))
            .map(({ id }) => id)
            .filter((id) => !names.includes(id)),
          "OpsCrew's Premium plans UpCloud doesn't list",
        ).toEqual([]);
        log(
          `observed: UpCloud lists ${names.filter((name) => name.startsWith("PREMIUM-")).length} PREMIUM- plans, the five OpsCrew offers among them`,
        );

        await run.prepareRepo({
          commit: `e2e: examples/${EXAMPLE} on UpCloud`,
          env: { ...credentials, CLOUDFLARE_API_TOKEN: SETTINGS.cloudflareToken },
          // Only UpCloud's token, so the interview has no other provider to choose: every other
          // built-in provider's variables are left out.
          drop: CLOUD_PROVIDERS.filter(({ id }) => id !== "upcloud").flatMap(
            ({ credentials: other }) => other.envVars,
          ),
        });
        await envs.snapshotGithub();
        await run.initFix();
        await run.opscrewOk("analyze", "--no-ai");
        const file = run.paths().files.architecture;
        const architecture = await readArtifact("architecture", file);
        await writeArtifact("architecture", file, {
          ...architecture,
          facts: { ...architecture.facts, name: app },
        });
        const answers = join(run.work, "answers.json");
        // No provider: with only UpCloud's token set, the interview chooses it.
        await writeFile(
          answers,
          JSON.stringify({
            expectedMonthlyUsers: "<1k",
            budgetMonthly: 25,
            region: "eu-central",
            uptime: "best-effort",
            dataCriticality: "important",
            dnsProvider: "cloudflare",
            domain: run.appHost,
            keepExternalServices: { s3: false },
          }),
        );
        await run.opscrewOk("interview", "--answers", answers);
        const requirements = await readArtifact("requirements", run.paths().files.requirements);
        expect(requirements.provider, "the provider the interview chose").toBe("upcloud");
      },
    );

    run.step(
      `2. design: one ${PLAN} in ${ZONE}, priced in EUR, with no Simple Backup`,
      minutes(10),
      async () => {
        await run.opscrewOk("design");
        const plan = await envs.designed("prod");
        expect(plan.app.name, "the app's name").toBe(app);
        const target = cloudTarget(plan.target);
        expect(
          {
            provider: target.provider,
            plan: target.serverType,
            location: target.location,
            backups: target.backups,
          },
          "the server design planned",
        ).toEqual({ provider: "upcloud", plan: PLAN, location: ZONE, backups: false });
        expect(plan.cost.monthly.currency, "the price's currency").toBe("EUR");
        await run.snapshotCloudflare(() => [run.appHost, `www.${run.appHost}`]);
        // The pass tests UpCloud, not off-server copies, whose R2 bucket needs a key only the user
        // can make in Cloudflare's dashboard; the recovery copy still needs its age key.
        await run.opscrewOk("snapshot", "offsite", "off");
        const copies = join(run.work, "copies");
        await mkdir(copies, { recursive: true });
        await run.opscrewOk("secrets", "folder", copies);
        run.provisionFlags = ["--key-out", ageKey()];
        log(
          `observed: ${PLAN} in ${target.location} at ${plan.cost.monthly.amount} ${plan.cost.monthly.currency} a month (${plan.cost.source} prices)`,
        );
      },
    );

    run.step(
      `3. provision: one server titled ${app}, labelled opscrew-app, UpCloud's own firewall off, and no takeover`,
      minutes(60),
      async () => {
        await run.adaptAndMerge();
        expect(await serversLeft(), "the app's servers at UpCloud before provision").toEqual([]);
        envs.provisioned.add("prod");
        const started = Date.now();
        const output = await run.provisionUntilDone("provision");
        log(`observed: provision took ${Math.round((Date.now() - started) / 1000)} seconds`);
        await envs.remember("prod");
        await run.rememberSecretFile(ageKey(), "age-identity");
        expect(takeoverLines(output), "provision's takeover notes").toEqual([]);
        // Fails, naming each, on two servers with one title.
        const servers = await upcloud().findAppServers(app);
        expect(
          servers.map((server) => [server.name, server.nameOnly ?? false]),
          "the app's servers at UpCloud (title, listed without labels)",
        ).toEqual([[app, false]]);
        serverId = servers[0]?.id ?? "";
        expect(await serversLeft(), "every server titled after the app").toHaveLength(1);
        const { server } = await upcloudGet(`/server/${serverId}`, serverSchema);
        expect(
          {
            plan: server.plan,
            zone: server.zone,
            firewall: server.firewall,
            label: server.labels?.label.find(({ key }) => key === "opscrew-app")?.value,
          },
          "the server as UpCloud shows it",
        ).toEqual({ plan: PLAN, zone: ZONE, firewall: "off", label: app });
        ipv4 = (await readServerAddresses(run.paths())).deployment?.ipv4;
        expect(ipv4, "the server's address OpsCrew recorded").toBeDefined();
        log(`observed: server ${app} (${serverId}, ${servers[0]?.status})`);
      },
    );

    run.step(
      "4. the first boot: UpCloud accepted a MIME multipart user_data (a cloud-boothook before the cloud-config), the server firewall's step ran before cloud-init's config modules, and OpsCrew's nftables table is loaded",
      minutes(10),
      async () => {
        const shell = await envs.shell();
        const status = await shell.run("cloud-init status --long");
        log(`observed: cloud-init status:\n${status.stdout.trim()}`);
        expect(status.stdout, "cloud-init's status").toMatch(/status: done/);
        expect(
          (await shell.run("test -e /var/lib/opscrew-ready")).exitCode,
          "the cloud-config's ready marker, /var/lib/opscrew-ready",
        ).toBe(0);
        expect(
          (await shell.run(asRoot(`test -f ${FIREWALL_DONE}`))).exitCode,
          `the server firewall's marker, ${FIREWALL_DONE}`,
        ).toBe(0);

        const userData = await shell.ok(asRoot(`cat ${USER_DATA}`));
        const parts = mimeParts(userData);
        expect(parts, "the user data's parts, as cloud-init got it from UpCloud").toEqual([
          "text/cloud-boothook",
          "text/cloud-config",
        ]);

        // The boothook may log to the first boot's log or to cloud-init's output: both are read.
        const logs = await shell.ok(
          asRoot(`sh -c 'cat ${FIRST_BOOT_LOG} /var/log/cloud-init-output.log 2>/dev/null; true'`),
        );
        const firewallOn = FIREWALL_ON.exec(logs)?.[1];
        expect(firewallOn, "the server firewall's line in the first boot's log").toBeDefined();
        const stages = cloudInitStatusSchema.parse(
          JSON.parse(await shell.ok(asRoot(`cat ${CLOUD_INIT_STATUS}`))),
        );
        const configStart = stages.v1["modules-config"].start;
        expect(configStart, "when cloud-init's config modules started").not.toBeNull();
        const firewallAt = Date.parse(firewallOn ?? "") / 1000;
        expect(
          firewallAt <= (configStart ?? 0),
          `the server firewall was on (${firewallOn}) before the cloud-config's modules started (${new Date((configStart ?? 0) * 1000).toISOString()})`,
        ).toBe(true);
        log(
          `observed: the server firewall on ${Math.round((configStart ?? 0) - firewallAt)} seconds before cloud-init's config modules`,
        );

        const table = await shell.ok(asRoot(`nft list table ${SERVER_FIREWALL_TABLE}`));
        expect(table, "OpsCrew's table's input chain").toMatch(/policy drop;/);
        expect(table, "OpsCrew's table lets SSH in").toContain("tcp dport 22 accept");
      },
    );

    run.step(
      "5. deploy, verify and status: the first deploy, and the app answers on its domain through Cloudflare",
      minutes(45),
      async () => {
        deployRuns.push({ what: "the first deploy", id: await run.deployAny("the first deploy") });
        await run.waitForHealth();
        await run.opscrewOk("verify");
        await run.opscrewOk("status");
        await writeValue(site(), before);
      },
    );

    run.step(
      "6. snapshot --server: an on-demand backup of the server's disk, billed per GB per month",
      minutes(30),
      async () => {
        const taken = await run.opscrewWithin(minutes(25), "snapshot", "--server");
        if (taken.exitCode !== 0) {
          throw new Error(
            `opscrew snapshot --server exited with ${taken.exitCode}:\n${run.tail(taken.output)}`,
          );
        }
        expect(unsaid(taken.output, ["per GB per month"]), "its price").toEqual([]);
        const id = serverSnapshotId(taken.output);
        if (id === undefined) throw new Error(`No snapshot id:\n${run.tail(taken.output)}`);
        snapshot = id;
        const listed = snapshotOf(await listSnapshots(run), id);
        expect(listed.kind, "its kind").toBe("server");
        expect(listed.server?.name, "its server").toBe(app);
        expect(
          (await backupsLeft()).some((backup) => backup.includes(id)),
          `UpCloud lists the backup ${id} titled opscrew-${app}-…`,
        ).toBe(true);
        log(`observed: the backup ${id}`);
      },
    );

    run.step(
      "7. restore --server <id> after the server's name typed: the same server and address, the backup's data back, and verify again",
      minutes(45),
      async () => {
        await writeValue(site(), after);
        const restored = await approvedRestore(run, ["--server", snapshot]);
        expect(restored.confirm, "the name the restore asks to type").toBe(app);
        expect(
          restored.applied.output.includes("and the app answers"),
          `the result says the app answers:\n${run.tail(restored.applied.output)}`,
        ).toBe(true);
        expect(
          (await upcloud().findAppServers(app)).map((server) => server.id),
          "the app's servers after the restore",
        ).toEqual([serverId]);
        expect(
          (await readServerAddresses(run.paths())).deployment?.ipv4,
          "the server's address after the restore",
        ).toBe(ipv4);
        await run.waitForHealth();
        await readValue(site(), before);
        await run.opscrewOk("verify");
      },
    );

    run.step(
      "8. secure and drift: the server's own firewall as the plan says (cloud firewall: none; server firewall: on), the deploy key set, and no drift",
      minutes(20),
      async () => {
        const report = await secureReport();
        expect(firewallResults(report), "secure's check of the server's own firewall").toEqual([
          "Pass",
        ]);
        const { unattachedText, keylessText } = cloudProvider("upcloud").texts.secops;
        expect(
          [unattachedText, keylessText].filter((text) => report.includes(text)),
          "SECURITY_REPORT.md's findings on the server",
        ).toEqual([]);
        const drift = await run.opscrew("drift");
        expect(drift.exitCode, `opscrew drift:\n${run.tail(drift.output)}`).toBe(0);
      },
    );

    run.step(
      "9. a reboot through UpCloud: the app answers again, and secure finds the firewall's rules kept",
      minutes(30),
      async () => {
        const servers = upcloud();
        if (servers.restart === undefined) {
          throw new Error("OpsCrew's UpCloud connector can't restart a server.");
        }
        await servers.restart(serverId);
        log(`observed: the server ${app} rebooted`);
        await run.waitForHealth();
        await readValue(site(), before);
        expect(
          firewallResults(await secureReport()),
          "secure's check of the server's own firewall after the reboot",
        ).toEqual(["Pass"]);
        const logs = await (await envs.shell()).ok(
          asRoot(`sh -c 'cat ${FIRST_BOOT_LOG} /var/log/cloud-init-output.log 2>/dev/null; true'`),
        );
        log(
          `observed: the server firewall's line ${logs.match(new RegExp(FIREWALL_ON, "g"))?.length ?? 0} times in the logs after the reboot (the boothook's runs)`,
        );
      },
    );

    run.step(
      "10. destroy: no server titled after the app left at UpCloud, nothing in Cloudflare, and the backups that remain listed",
      minutes(45),
      async () => {
        await envs.destroy("prod");
        expect(await serversLeft(), "the servers titled after the app at UpCloud").toEqual([]);
        await run.expectCloudflareClean();
        const backups = await backupsLeft();
        log(`observed: no server titled ${app} or ${app}-… left at UpCloud`);
        log(
          backups.length > 0
            ? `observed: UpCloud keeps the run's backups after the destroy; delete each in UpCloud's control panel (Storage → Backups): ${backups.join(", ")}`
            : "observed: UpCloud kept none of the run's backups after the destroy",
        );
      },
    );

    run.step(
      "11. the token, nor any other secret, in no output, deploy job's log, audit entry, state file, plan or commit",
      minutes(10),
      async () =>
        // UpCloud's provider reads the token from the environment: it is in no state file, and the
        // server has no password (`create_password = false`).
        run.expectNothingLeaked([
          ...(await envs.leaks({ cloudflare: true })),
          ...(await deployLogLeaks(run, deployRuns)),
        ]),
      { always: true },
    );

    envs.registerCleanup({
      last: async (attempt) => {
        if (run.appName === undefined) return;
        await attempt(`check that no server of ${app} is left at UpCloud`, async () => {
          const left = await serversLeft();
          if (left.length > 0) {
            throw new Error(
              `UpCloud still has ${left.join(", ")}: stop and delete each in UpCloud's control panel (Servers), with its disk.`,
            );
          }
        });
        await attempt(`list the backups of ${app} left at UpCloud`, async () => {
          const backups = await backupsLeft();
          if (backups.length > 0) {
            log(
              `UpCloud keeps these backups of the run, billed per GB until deleted: delete each in UpCloud's control panel (Storage → Backups): ${backups.join(", ")}`,
            );
          }
        });
      },
    });
  },
);
