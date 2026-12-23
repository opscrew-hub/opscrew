import { existsSync, rmSync, statSync } from "node:fs";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ADMIN,
  COMMIT,
  INSTALL_SECRETS,
  mailcowServer,
  value,
} from "./__fixtures__/mailcow-server";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import { hostPlanHash } from "./hash";
import {
  type DesiredMailcow,
  type MailcowFacts,
  mailcowStepScripts,
  parseMailcowFacts,
  planMailcow,
} from "./mailcow";
import {
  checkMailcowRestore,
  type DesiredMailcowSnapshots,
  inspectMailcowRestore,
  MAILCOW_SETS,
  mailcowBackupScript,
  mailcowDataStepScripts,
  mailcowSnapshotsStep,
  planMailcowRestore,
  withMailcowSnapshots,
} from "./mailcow-data";
import { stepScripts } from "./steps";
import type { HostStep } from "./types";

const NAMED = { app: "post", hostname: "mail.example.com", domain: "example.com" };
const DESIRED: DesiredMailcow = {
  ...NAMED,
  timezone: "Europe/Berlin",
  url: "https://github.com/mailcow/mailcow-dockerized",
  tag: "2026-12a",
  commit: COMMIT,
  created: true,
};
const NEW: MailcowFacts = {
  problems: [],
  folder: "absent",
  installed: false,
  running: false,
  secured: false,
  published: "unasked",
  ports: "none",
  domainReady: false,
  containers: [],
};
const DONE: MailcowFacts = {
  ...NEW,
  folder: "ours",
  hostname: NAMED.hostname,
  commit: COMMIT,
  installed: true,
  running: true,
  secured: true,
  published: "refused",
  ports: "open",
  domainReady: true,
};
const ID = "20261223T100000Z";
const SAFETY = "20261224T100000Z";
const ABOUT = sha256Hex('{"id":"x"}');
const OFFSITE = "OFFSITE_KEY=abcdefghijklmnop\nOFFSITE_RECIPIENT=age1example\n";
const SNAPSHOTS: DesiredMailcowSnapshots = {
  app: "post",
  hostname: NAMED.hostname,
  script: "# snapshot.sh\necho taken\n",
  schedule: true,
};

describe("the snapshots' step", () => {
  const factsOf = (desired: DesiredMailcowSnapshots): MailcowFacts => ({
    ...DONE,
    snapshots: {
      backup: sha256Hex(mailcowBackupScript("post", NAMED.hostname)),
      script: sha256Hex(desired.script),
      offsite: desired.offsiteEnv === undefined ? "none" : sha256Hex(desired.offsiteEnv),
      scheduled: desired.schedule,
    },
  });

  it("changes nothing once the files, the key and the schedule are there", () => {
    for (const desired of [SNAPSHOTS, { ...SNAPSHOTS, schedule: false, offsiteEnv: OFFSITE }]) {
      expect(mailcowSnapshotsStep(desired, factsOf(desired)).state).toBe("in-place");
    }
  });

  it.each<[string, Partial<DesiredMailcowSnapshots>]>([
    ["another script", { script: "# newer\n" }],
    ["no schedule any more", { schedule: false }],
    ["a new off-server copy", { offsiteEnv: OFFSITE }],
  ])("changes for %s", (_name, change) => {
    expect(mailcowSnapshotsStep({ ...SNAPSHOTS, ...change }, factsOf(SNAPSHOTS)).state).toBe(
      "change",
    );
  });

  it("removes the off-server copy's key when the copy is off", () => {
    const step = mailcowSnapshotsStep(SNAPSHOTS, factsOf({ ...SNAPSHOTS, offsiteEnv: OFFSITE }));
    expect(step).toMatchObject({ state: "change", params: { offsite: "off" } });
  });

  it("names the key only by what happens to it", () => {
    const step = mailcowSnapshotsStep({ ...SNAPSHOTS, offsiteEnv: OFFSITE }, DONE);
    expect(step.params.offsite).toBe("new");
    expect(JSON.stringify(step)).not.toContain("abcdefghijklmnop");
    expect(JSON.stringify(step)).not.toContain(sha256Hex(OFFSITE));
  });

  it("goes after the mail server's own steps, and waits with them", () => {
    const plan = (facts: MailcowFacts) =>
      withMailcowSnapshots(planMailcow(DESIRED, facts, "opscrew provision"), SNAPSHOTS, facts);
    expect(plan(NEW).steps.map((step) => step.id)).toEqual([
      "mailcow-install",
      "mailcow-admin",
      "mailcow-open",
      "mailcow-snapshots",
    ]);
    const blocked = plan({ ...NEW, problems: [{ what: "memory", detail: "3900" }] });
    expect(blocked.steps.every((step) => step.state === "blocked")).toBe(true);
  });

  it("sends the key on standard input only", async () => {
    const ran: { command: string; input?: string }[] = [];
    const remote: RemoteExec = {
      host: "server",
      async run(command, options): Promise<CommandResult> {
        ran.push({ command, ...(options?.input ? { input: String(options.input) } : {}) });
        const name = /# opscrew-host: (\S+)/.exec(command)?.[1] ?? "";
        const stdout =
          name === "privilege" ? "root\n" : name.endsWith(".check") ? "state=change\n" : "";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    const plan = withMailcowSnapshots(
      planMailcow(DESIRED, DONE, "opscrew provision"),
      { ...SNAPSHOTS, offsiteEnv: OFFSITE },
      DONE,
    );
    const options = {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    };
    await expect(applyHostPlan(remote, plan, options)).rejects.toThrow(/off-server copy/);
    const done = await applyHostPlan(remote, plan, {
      ...options,
      secrets: { mailcowOffsiteEnv: OFFSITE },
    });
    expect(done.applied).toEqual(["mailcow-snapshots"]);
    const encoded = Buffer.from(OFFSITE).toString("base64");
    expect(ran.some(({ input }) => input?.startsWith(`${encoded}\n`))).toBe(true);
    const commands = ran.map(({ command }) => command).join("\n");
    expect(commands).not.toContain("abcdefghijklmnop");
    expect(commands).not.toContain(encoded);
  });
});

describe("planMailcowRestore", () => {
  it("restores, then checks the admin password and opens the ports", () => {
    const plan = planMailcowRestore({ ...NAMED, id: ID, about: ABOUT, safety: SAFETY });
    expect(plan.steps.map((step) => [step.id, step.state])).toEqual([
      ["mailcow-restore", "change"],
      ["mailcow-admin", "change"],
      ["mailcow-open", "change"],
    ]);
    // Every step has its scripts.
    for (const step of plan.steps) expect(stepScripts(plan, step).apply).not.toBe("");
  });

  it("refuses an id that isn't one", () => {
    expect(() => planMailcowRestore({ ...NAMED, id: "../x", about: ABOUT })).toThrow();
  });
});

describe("a restore that stopped halfway", () => {
  it("blocks the mail server's plan and says how to go on", () => {
    const facts = parseMailcowFacts(
      [
        "folder=ours",
        `hostname=${NAMED.hostname}`,
        "installed=true",
        `restoring=${ID} ${SAFETY}`,
        "override=aside",
        "snapshots=aa bb none 1",
        "ports=none",
      ].join("\n"),
    );
    expect(facts.restoring).toEqual({ id: ID, safety: SAFETY });
    expect(facts.overrideAside).toBe(true);
    expect(facts.snapshots).toEqual({
      backup: "aa",
      script: "bb",
      offsite: "none",
      scheduled: true,
    });
    const plan = planMailcow(DESIRED, facts, "opscrew provision");
    expect(plan.steps.every((step) => step.state === "blocked")).toBe(true);
    expect(plan.findings[0]?.hint).toContain(`opscrew restore ${ID}`);
    expect(plan.findings[0]?.hint).toContain(`opscrew restore ${SAFETY}`);
    expect(parseMailcowFacts(`restoring=${ID} none`).restoring).toEqual({ id: ID });
  });
});

describe.skipIf(!BASH_AVAILABLE)("mailcow's data on the server", () => {
  let h: ShellHarness;
  const MAILCOW = "/opt/mailcow-dockerized";
  const STORE = "/srv/apps/post/.snapshots";
  const put = (name: string, text = "x") => h.write(`/state/${name}`, `${text}\n`);
  const remove = (path: string) => rmSync(h.native(path), { recursive: true, force: true });
  const short = (script: string) => script.replace("WAIT_TRIES='120'", "WAIT_TRIES='2'");
  const mails = () => h.read("/state/volumes/vmail/_data/mail")?.trim();
  const published = () => (h.read("/state/bindings") ?? "").trim().split("\n").filter(Boolean);
  const isClosed = () => published().every((line) => line.includes(" 127.0.0.1 "));
  const conf = () => h.read(`${MAILCOW}/mailcow.conf`) ?? "";

  beforeEach(() => {
    h = new ShellHarness();
    mailcowServer(h);
    h.write("/run/opscrew-mailcow.lock", "");
    for (const volume of ["vmail", "vmail-index", "crypt", "redis", "rspamd", "postfix", "mysql"]) {
      h.write(`/state/volumes/${volume}/_data/kept`, `${volume}\n`);
    }
  });
  afterEach(() => h.dispose());

  const ok = (result: { status: number | null; stderr: string }) =>
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  const setUp = (password = ADMIN) => {
    for (const step of planMailcow(DESIRED, NEW, "opscrew provision").steps) {
      const input =
        step.id === "mailcow-install"
          ? INSTALL_SECRETS
          : step.id === "mailcow-admin"
            ? `${password}\n`
            : undefined;
      ok(h.run(short(mailcowStepScripts(step).apply), input));
    }
  };
  /** The record of the snapshot `id`, as `snapshot.sh` writes it of the files there. */
  const writeRecord = (id = ID, folder = id) => {
    const parts = ["mailcow-settings.tar", ...MAILCOW_SETS.map((set) => `mailcow-${set}.tar.zst`)];
    const services = parts.map((file) => {
      const path = h.native(`${STORE}/${folder}/${file}`);
      const size = existsSync(path) ? statSync(path).size : 0;
      return { name: file.split(".")[0], kind: "mailcow", file, size };
    });
    h.write(`${STORE}/${folder}/about.json`, `${JSON.stringify({ id, services })}\n`);
  };
  /** The hash of the record there, which the approval names. */
  const about = (id = ID) => sha256Hex((h.read(`${STORE}/${id}/about.json`) ?? "").trimEnd());
  const take = (id = ID) => {
    h.write(`${STORE}/${id}.taking/started`, "");
    const result = h.run(`set -- ${id}.taking\n${mailcowBackupScript("post", NAMED.hostname)}`);
    writeRecord(id, `${id}.taking`);
    if (result.status === 0) h.run(`mv '${STORE}/${id}.taking' '${STORE}/${id}'`);
    return result;
  };
  /** The settings in the snapshot {@link ID}, changed by the shell lines `change` in their folder. */
  const editSettings = (change: string) => {
    ok(
      h.run(
        [
          `cd '${STORE}/${ID}' && mkdir x && tar -C x -xf mailcow-settings.tar && cd x && {`,
          change,
          "} && cd .. && tar -C x -cf mailcow-settings.tar $(cat x/.names 2>/dev/null || echo mailcow.conf commit arch files.tar) && rm -rf x",
        ].join("\n"),
      ),
    );
    writeRecord();
  };
  /** The user's files in the snapshot {@link ID}, made by `make` in an empty folder. */
  const editFiles = (make: string, names: string, options = "") =>
    editSettings(
      `mkdir -p y/data/hooks && (cd y && ${make}) && tar -C y -P ${options} -cf files.tar ${names} && rm -rf y`,
    );
  const restorePlan = (approved = about()) =>
    planMailcowRestore({ ...NAMED, id: ID, about: approved, safety: SAFETY }).steps;
  const restore = (approved = about()) =>
    h.run(short(mailcowDataStepScripts(restorePlan(approved)[0] as HostStep).apply));
  /** mailcow's own tool, as an update of mailcow may change it. */
  const editTool = (from: string, to: string) => {
    const file = `${MAILCOW}/helper-scripts/backup_and_restore.sh`;
    const tool = h.read(file) ?? "";
    expect(tool).toContain(from);
    h.write(
      file,
      tool.replace(from, () => to),
    );
  };
  const access = (step: 1 | 2, input?: string) =>
    h.run(short(mailcowStepScripts(restorePlan()[step] as HostStep).apply), input);
  const wasMarked = (name: string) => h.exists(`/etc/opscrew/mailcow/${name}`);

  /** A mail server with one snapshot, whose data, settings and password changed since. */
  const withSnapshot = () => {
    setUp();
    h.write("/state/volumes/vmail/_data/mail", "of the snapshot\n");
    h.write(`${MAILCOW}/data/conf/postfix/extra.cf`, "message_size_limit = 1\n");
    h.write(`${MAILCOW}/mailcow.conf`, `${conf()}SKIP_CLAMD=y\nMAILDIR_SUB=Maildir\n`);
    ok(take());
    h.write("/state/volumes/vmail/_data/mail", "of later\n");
    h.write("/state/volumes/vmail/_data/newer", "of later\n");
    h.write("/state/volumes/vmail-index/_data/index", "of later\n");
    h.write(`${MAILCOW}/data/conf/postfix/extra.cf`, "message_size_limit = 2\n");
    h.write(
      `${MAILCOW}/mailcow.conf`,
      conf().replace("SKIP_CLAMD=y", "SKIP_CLAMD=n").replace(value("s"), value("S")),
    );
    put("password", value("L"));
  };

  it("copies everything in one run, with the settings and the user's own files", () => {
    withSnapshot();
    const folder = `${STORE}/${ID}`;
    for (const set of MAILCOW_SETS) expect(h.exists(`${folder}/mailcow-${set}.tar.zst`)).toBe(true);
    expect(h.read(`${folder}/mailcow-settings.meta`)).toBe(
      `,"release":"2026-12a","commit":"${COMMIT}","hostname":"mail.example.com","maildir":"Maildir"`,
    );
    const inside = h.run(`cd '${folder}' && tar -xf mailcow-settings.tar -O files.tar | tar -tf -`);
    expect(inside.stdout.trim()).toBe("data/conf/postfix/extra.cf");
    expect(h.exists("/srv/apps/post/.mailcow-backup")).toBe(false);
    // No secret in a command, and no mailbox in the log.
    const seen = `${h.calls().join("\n")}\n${h.read("/var/log/opscrew/mailcow.log")}`;
    expect(seen).not.toContain("someone@example.com");
    for (const secret of ["d", "r", "s", "k", "N"].map(value)) expect(seen).not.toContain(secret);
  }, 120_000);

  it.each<[string, () => void, string]>([
    ["a failed copy", () => put("fail-set", "redis"), "own backup failed"],
    ["Redis did not save", () => put("fail-redis"), "Redis did not save its data"],
    ["too little disk", () => put("free", "1000"), "a full disk stops the mail"],
    ["mailcow stopped", () => remove("/state/bindings"), "does not run"],
    [
      "a restore that stopped",
      () => h.write("/etc/opscrew/mailcow/restoring", "x none\n"),
      "halfway",
    ],
  ])(
    "makes no snapshot after %s",
    (_name, arrange, said) => {
      setUp();
      arrange();
      const result = take();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(said);
      expect(h.exists(`${STORE}/${ID}.taking/mailcow-vmail.tar.zst`)).toBe(false);
      expect(h.exists("/srv/apps/post/.mailcow-backup")).toBe(false);
    },
    120_000,
  );

  it("needs room for the database twice: mailcow's backup copies it before it packs it", () => {
    setUp();
    // Six volumes of 1 GiB, the database's once more, and 1 GiB to spare.
    put("used", `${1024 ** 2}`);
    put("free", `${8 * 1024 ** 2}`);
    expect(take().stderr).toContain("can take 9 GiB here and 8 GiB is free");
    put("free", `${8 * 1024 ** 2 + 1}`);
    ok(take());
  }, 60_000);

  it("waits for a copy Redis makes by itself", () => {
    setUp();
    put("busy-redis");
    ok(take());
    expect(h.calls().filter((call) => call.endsWith("redis-cli save"))).toHaveLength(2);
  }, 60_000);

  it("replaces everything, keeps the snapshot's password and opens the ports last", () => {
    withSnapshot();
    ok(restore());
    expect(isClosed()).toBe(true);
    expect(wasMarked("secured")).toBe(false);
    expect(wasMarked("restoring")).toBe(false);
    expect(mails()).toBe("of the snapshot");
    expect(h.exists("/state/volumes/vmail/_data/newer")).toBe(false);
    expect(h.exists("/state/volumes/vmail-index/_data/index")).toBe(false);
    expect(h.read(`${MAILCOW}/data/conf/postfix/extra.cf`)).toContain("= 1");
    expect(conf()).toContain("SKIP_CLAMD=y");
    // The server's own Redis password and API key stay.
    expect(conf()).toContain(`REDISPASS=${value("S")}`);
    expect(conf()).toContain(`API_KEY=${value("k")}`);
    expect(h.read("/state/password")?.trim()).toBe(ADMIN);
    const edits = () => h.calls().filter((call) => call.includes("edit/admin")).length;
    const before = edits();
    ok(access(1, `${value("Q")}\n`));
    expect(edits()).toBe(before);
    ok(access(2));
    expect(isClosed()).toBe(false);
    expect(h.exists("/state/exposed")).toBe(false);
    expect(h.exists("/srv/apps/post/.mailcow-restore")).toBe(false);
  }, 180_000);

  it.each<[string, () => void, string]>([
    ["no processor it knows", () => editSettings("echo ../../x > arch"), "which processor"],
    [
      "one more file with the settings",
      () => editSettings("touch extra && echo 'mailcow.conf commit arch files.tar extra' > .names"),
      "could not read the settings",
    ],
    [
      "a file outside mailcow's folder",
      () => editFiles("echo x > ../out", "data/hooks/../../../out"),
      "none of those a user adds",
    ],
    [
      "a file named by its whole path",
      () => editFiles("echo x > a", "a", "--transform 's|^a$|/etc/cron.d/a|'"),
      "none of those a user adds",
    ],
    [
      "one of mailcow's own files",
      () => editFiles("echo x > update.sh", "update.sh"),
      "none of those a user adds",
    ],
    [
      "a link",
      // As tar itself writes one: not every test machine can make a link.
      () =>
        editFiles(
          "echo x > data/hooks/a && ln data/hooks/a data/hooks/b",
          "data/hooks/a data/hooks/b",
        ),
      "none of those a user adds",
    ],
    [
      "a NUL byte in its settings, which hides the rest from grep",
      () => editSettings("printf 'DBPASS=x;id\\n\\000\\n' >> mailcow.conf"),
      "NUL byte",
    ],
    [
      "a command in the database's password",
      () => editSettings("echo 'DBPASS=x;id' >> mailcow.conf"),
      "The setting DBPASS",
    ],
  ])(
    "changes nothing when the snapshot holds %s",
    (_name, arrange, said) => {
      withSnapshot();
      arrange();
      const result = restore();
      expect(result.status).toBe(3);
      expect(result.stderr).toContain(said);
      expect(result.stderr).toContain("nothing was changed");
      expect(mails()).toBe("of later");
      expect(isClosed()).toBe(false);
      expect(wasMarked("restoring")).toBe(false);
    },
    120_000,
  );

  it("takes settings with quotes and gives mailcow's own restore the database's alone", () => {
    withSnapshot();
    const body = `WATCHDOG_NOTIFY_WEBHOOK_BODY='{"content": "**\${SUBJECT}**; $(x)"}'`;
    editSettings(
      `cat >> mailcow.conf <<'END'\nWATCHDOG_SUBJECT="Watchdog ALERT"\n${body}\nOTHER=$(id)\nEND`,
    );
    ok(restore());
    expect(conf()).toContain('WATCHDOG_SUBJECT="Watchdog ALERT"');
    expect(conf()).toContain(body);
    expect(conf()).not.toContain("OTHER");
  }, 120_000);

  /** The settings the last restore left out. */
  const leftOut = () => h.read("/etc/opscrew/mailcow/left-out")?.trim();
  /** Adds `line` to the settings in the snapshot. */
  const addSetting = (line: string) => editSettings(`cat >> mailcow.conf <<'END'\n${line}\nEND`);

  it.each([
    ["a space", "WATCHDOG_SUBJECT=Watchdog ALERT"],
    ["an ampersand", "WATCHDOG_NOTIFY_WEBHOOK=https://hooks.example.com/x?a=1&b=2"],
    ["a command", "TZ=$(touch /srv/ran)"],
    ["an expansion that runs one", 'WATCHDOG_SUBJECT="${TZ@P}"'],
    ["a quote that doesn't end", "WATCHDOG_SUBJECT='Watchdog"],
  ])(
    "leaves out a setting with %s, keeps the server's own and names it",
    (_name, line) => {
      withSnapshot();
      addSetting(line);
      ok(restore());
      expect(mails()).toBe("of the snapshot");
      expect(conf()).not.toContain(line);
      expect(conf()).toContain("TZ=Europe/Berlin");
      expect(conf()).toContain("SKIP_CLAMD=y");
      const [name = "", ...rest] = line.split("=");
      expect(leftOut()).toBe(name);
      // Its name only: the value may be a secret.
      expect(`${h.calls().join("\n")}\n${h.read("/var/log/opscrew/mailcow.log")}`).not.toContain(
        rest.join("="),
      );
    },
    120_000,
  );

  it.each([
    ["a comment after it", "SKIP_CLAMD=y # low on memory & slow"],
    ["double quotes", 'WATCHDOG_SUBJECT="Watchdog ALERT"'],
    ["single quotes", "WATCHDOG_NOTIFY_WEBHOOK='https://hooks.example.com/x?a=1&b=2'"],
  ])(
    "restores a setting with %s as it is",
    (_name, line) => {
      withSnapshot();
      addSetting(line);
      ok(restore());
      expect(conf().split("\n")).toContain(line);
      expect(leftOut()).toBeUndefined();
    },
    120_000,
  );

  it("keeps every setting of the server when the snapshot has none it can take", () => {
    withSnapshot();
    editSettings(
      "grep -E '^(MAILCOW_HOSTNAME|MAILDIR_SUB|DB)' mailcow.conf > kept && echo 'TZ=a b' >> kept && mv kept mailcow.conf",
    );
    ok(restore());
    expect(leftOut()).toBe("TZ");
    expect(conf()).toContain("TZ=Europe/Berlin");
    expect(conf()).toContain("SKIP_CLAMD=n");
    expect(conf()).toContain(`API_KEY=${value("k")}`);
  }, 120_000);

  it("names no setting the server has as the snapshot does", () => {
    withSnapshot();
    addSetting("WATCHDOG_SUBJECT=Watchdog ALERT");
    h.write(`${MAILCOW}/mailcow.conf`, `${conf()}WATCHDOG_SUBJECT=Watchdog ALERT\n`);
    ok(restore());
    expect(conf()).toContain("WATCHDOG_SUBJECT=Watchdog ALERT");
    expect(leftOut()).toBeUndefined();
  }, 120_000);

  it.each([`DBPASS='${value("d")}'`, `DBPASS="${value("d")}"  # the database's`])(
    "takes the database's password written as %s",
    (line) => {
      withSnapshot();
      editSettings(
        `cat > new <<'END'\n${line}\nEND\ngrep -v '^DBPASS=' mailcow.conf >> new && mv new mailcow.conf`,
      );
      ok(restore());
      expect(conf()).toContain(`DBPASS=${value("d")}\n`);
    },
    120_000,
  );

  it("says in a snapshot's record which settings a restore would leave out", () => {
    setUp();
    const own = conf();
    h.write(
      `${MAILCOW}/mailcow.conf`,
      `${own}WATCHDOG_SUBJECT=Watchdog ALERT\nSKIP_CLAMD=y # low on memory\nDBNAME=a;b\nOTHER=a b\n`,
    );
    ok(take());
    const meta = () => h.read(`${STORE}/${ID}/mailcow-settings.meta`);
    expect(meta()).toContain(',"leftOut":"DBNAME WATCHDOG_SUBJECT"');
    expect(meta()).not.toContain("ALERT");
    remove(`${STORE}/${ID}`);
    h.write(`${MAILCOW}/mailcow.conf`, own);
    ok(take());
    expect(meta()).not.toContain("leftOut");
  }, 120_000);

  /** Whether links can be made here: Git Bash copies instead where Windows allows none. */
  const links = () => {
    const at = h.posix("/state/a-link");
    return h.run(`ln -s nowhere '${at}' && [ -L '${at}' ]`).status === 0;
  };
  const downs = () => h.calls().filter((call) => call.startsWith("docker compose down")).length;

  it("unpacks nothing through a folder that leads out of mailcow's, before it stops anything", () => {
    if (!links()) return;
    withSnapshot();
    ok(
      h.run(
        `mkdir -p '${h.posix("/state/outside")}' && rm -r '${MAILCOW}/data/conf/postfix' && ln -s '${h.posix("/state/outside")}' '${MAILCOW}/data/conf/postfix'`,
      ),
    );
    const before = downs();
    const result = restore();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("data/conf/postfix");
    expect(result.stderr).toContain("nothing was changed");
    expect(downs()).toBe(before);
    expect(h.exists("/state/outside/extra.cf")).toBe(false);
    expect(mails()).toBe("of later");
    expect(isClosed()).toBe(false);
  }, 120_000);

  it("starts mailcow again unchanged when such a folder appears while it stops", () => {
    if (!links()) return;
    withSnapshot();
    const before = conf();
    put("link-on-down");
    const result = restore();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("data/conf/postfix");
    expect(result.stderr).toContain("nothing was changed, and mailcow runs again");
    expect(h.exists("/state/outside/extra.cf")).toBe(false);
    expect(mails()).toBe("of later");
    expect(h.exists("/state/volumes/vmail/_data/newer")).toBe(true);
    expect(conf()).toBe(before);
    expect(published().length).toBeGreaterThan(0);
    expect(isClosed()).toBe(false);
    expect(wasMarked("secured")).toBe(true);
    expect(wasMarked("restoring")).toBe(false);
    expect(h.exists("/state/exposed")).toBe(false);
  }, 120_000);

  it("unpacks nothing through a link that stays in mailcow's folder either", () => {
    if (!links()) return;
    withSnapshot();
    ok(
      h.run(
        `mv '${MAILCOW}/data/conf/postfix' '${MAILCOW}/data/own' && ln -s ../own '${MAILCOW}/data/conf/postfix'`,
      ),
    );
    const before = downs();
    const result = restore();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("data/conf/postfix");
    expect(result.stderr).toContain("nothing was changed");
    expect(downs()).toBe(before);
    expect(h.read(`${MAILCOW}/data/own/extra.cf`)).toContain("= 2");
    expect(mails()).toBe("of later");
  }, 120_000);

  it("makes no snapshot when a folder becomes a link after its files were listed", () => {
    if (!links()) return;
    setUp();
    h.write(`${MAILCOW}/data/conf/postfix/extra.cf`, "message_size_limit = 1\n");
    h.write("/state/outside/extra.cf", "a file of the host\n");
    const folder = h.posix(`${MAILCOW}/data/conf/postfix`);
    h.stub(
      "tar",
      `case "$*" in *--hard-dereference*) mv '${folder}' "$S/was" && ln -s "$S/outside" '${folder}' ;; esac
exec /usr/bin/tar "$@"`,
      { log: false },
    );
    const result = take();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("data/conf/postfix");
    expect(h.exists(`${STORE}/${ID}/mailcow-settings.tar`)).toBe(false);
    expect(h.exists(`${STORE}/${ID}.taking/mailcow-settings.tar`)).toBe(false);
    expect(h.exists("/srv/apps/post/.mailcow-backup")).toBe(false);
  }, 60_000);

  it("checks all of it without a change, before the copy of what is there", async () => {
    withSnapshot();
    const remote: RemoteExec = {
      host: "server",
      run: async (command, options) => {
        const script = /^sh -c '([\s\S]*)'$/.exec(command)?.[1]?.replaceAll("'\\''", "'") ?? "";
        const result = h.run(script, String(options?.input ?? ""));
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const check = () =>
      checkMailcowRestore(remote, { ...NAMED, id: ID, about: about(), privilege: "root" });
    const before = [conf(), downs()];
    await check();
    put("unpacked", `${60 * 1024 ** 3}`);
    await expect(check()).rejects.toMatchObject({
      message: expect.stringMatching(/needs 65 GiB .*nothing was changed/),
    });
    remove("/state/unpacked");
    addSetting("DBPASS=x;id");
    await expect(check()).rejects.toMatchObject({
      message: expect.stringContaining("The setting DBPASS"),
    });
    expect([conf(), downs()]).toEqual(before);
    expect(mails()).toBe("of later");
    expect(isClosed()).toBe(false);
    expect(h.exists("/srv/apps/post/.mailcow-restore")).toBe(false);
  }, 120_000);

  it("leaves links among the user's files out of a snapshot", () => {
    setUp();
    h.write(`${MAILCOW}/data/conf/postfix/extra.cf`, "message_size_limit = 1\n");
    const linked = h.run(
      `ln -s extra.cf '${MAILCOW}/data/hooks-link' && [ -L '${MAILCOW}/data/hooks-link' ]`,
    );
    // Git Bash copies the file instead where Windows allows no link.
    if (linked.status !== 0) return;
    h.run(
      `mkdir -p '${MAILCOW}/data/hooks/postfix' && ln -s ../../conf/postfix/extra.cf '${MAILCOW}/data/hooks/postfix/own.sh'`,
    );
    ok(take());
    const inside = h.run(
      `cd '${STORE}/${ID}' && tar -xf mailcow-settings.tar -O files.tar | tar -tf -`,
    );
    expect(inside.stdout.trim()).toBe("data/conf/postfix/extra.cf");
  }, 60_000);

  it("counts the room of what it replaces as free", () => {
    withSnapshot();
    put("free", "1000");
    put("unpacked", `${5 * 1024 ** 3}`);
    expect(restore().stderr).toContain("nothing was changed");
    expect(mails()).toBe("of later");
    put("used", `${2 * 1024 ** 2}`);
    ok(restore());
    expect(mails()).toBe("of the snapshot");
  }, 120_000);

  it("replaces the published password when the snapshot brings it back", () => {
    withSnapshot();
    // As a snapshot of a mailcow whose admin was made again.
    h.run(
      `cd '${STORE}/${ID}' && mkdir x && echo moohoo > x/password && tar -C x -cf mailcow-mariadb.tar.zst . && rm -rf x`,
    );
    writeRecord();
    ok(restore());
    expect(h.read("/state/password")?.trim()).toBe("moohoo");
    expect(isClosed()).toBe(true);
    expect(access(2).stderr).toContain("not replaced yet");
    expect(isClosed()).toBe(true);
    ok(access(1, `${ADMIN}\n`));
    ok(access(2));
    expect(h.exists("/state/exposed")).toBe(false);
  }, 180_000);

  it.each<[string, () => void, string]>([
    ["is damaged", () => put("damaged"), "damaged"],
    ["doesn't fit the disk", () => put("unpacked", `${60 * 1024 ** 3}`), "needs 65 GiB"],
    ["is of a newer mailcow", () => put("older"), "./update.sh"],
    [
      "is of another server",
      () =>
        h.write(`${MAILCOW}/mailcow.conf`, conf().replace("MAILDIR_SUB=Maildir", "MAILDIR_SUB=")),
      "another folder",
    ],
    [
      "is not the approved one",
      () => h.write(`${STORE}/${ID}/about.json`, '{"id":"y"}\n'),
      "not the one you approved",
    ],
    [
      "has a file of another size than its record says",
      () => h.run(`echo x >> '${STORE}/${ID}/mailcow-vmail.tar.zst'`),
      "mailcow-vmail.tar.zst on this server is not as large",
    ],
    [
      "went meanwhile, as an old scheduled one does",
      () => remove(`${STORE}/${ID}`),
      "a newer one took its place",
    ],
    ["lacks a file", () => remove(`${STORE}/${ID}/mailcow-crypt.tar.zst`), "has no mailcow-crypt"],
    [
      "would go through a tool that words a question another way",
      () => editTool("Select a dataset to restore", "Which dataset"),
      "asks something else",
    ],
    [
      "would go through a tool with one more question",
      () => editTool("exit 0", 'read -p "Which database is it? " which\nexit 0'),
      "asks something else",
    ],
  ])(
    "changes nothing when the snapshot %s",
    (_name, arrange, said) => {
      withSnapshot();
      const approved = about();
      arrange();
      const result = restore(approved);
      expect(result.status).toBe(3);
      expect(result.stderr).toContain(said);
      expect(result.stderr).toContain("nothing was changed");
      expect(mails()).toBe("of later");
      expect(isClosed()).toBe(false);
      expect(wasMarked("secured")).toBe(true);
      expect(wasMarked("restoring")).toBe(false);
    },
    120_000,
  );

  it.each<[string, () => void, () => void]>([
    ["the containers can't be made", () => put("fail-create"), () => remove("/state/fail-create")],
    ["a copy can't be read", () => put("fail-set", "crypt"), () => remove("/state/fail-set")],
    ["the database fails", () => put("fail-set", "mariadb"), () => remove("/state/fail-set")],
    ["the mail fails", () => put("fail-set", "vmail"), () => remove("/state/fail-set")],
    [
      "it asks something new",
      () => put("extra-question", 'read -p "Which database is it? " which'),
      () => remove("/state/extra-question"),
    ],
    ["it leaves a question out", () => put("skip-question"), () => remove("/state/skip-question")],
    ["mailcow doesn't start", () => put("fail-up"), () => remove("/state/fail-up")],
    [
      "mailcow doesn't answer",
      () => h.write("/state/answer-version", "<html>\nopscrew 200 "),
      () => remove("/state/answer-version"),
    ],
  ])(
    "leaves every port on the server itself when %s, and goes on at the next run",
    (_name, arrange, repair) => {
      withSnapshot();
      remove("/state/exposed");
      arrange();
      const result = restore();
      expect(result.status).toBe(3);
      expect(result.stderr).toContain("The restore is not finished");
      expect(isClosed()).toBe(true);
      expect(conf()).toContain("HTTP_BIND=127.0.0.1");
      expect(h.read("/etc/opscrew/mailcow/restoring")?.trim()).toBe(`${ID} ${SAFETY}`);
      // Nothing opens the ports or copies half a restore meanwhile.
      expect(access(2).stderr).toContain("stopped halfway");
      const install = planMailcow(DESIRED, NEW, "x").steps[0] as HostStep;
      expect(h.run(mailcowStepScripts(install).apply, INSTALL_SECRETS).stderr).toContain("halfway");
      expect(take(SAFETY).stderr).toContain("halfway");
      expect(isClosed()).toBe(true);
      repair();
      ok(restore());
      expect(mails()).toBe("of the snapshot");
      ok(access(1));
      ok(access(2));
      expect(h.exists("/state/exposed")).toBe(false);
    },
    240_000,
  );

  it("sets a file of the snapshot aside that would open a port", () => {
    setUp();
    h.write("/state/volumes/vmail/_data/mail", "of the snapshot\n");
    h.write(`${MAILCOW}/docker-compose.override.yml`, "ports: 0.0.0.0:8025\n");
    ok(take());
    remove(`${MAILCOW}/docker-compose.override.yml`);
    ok(restore());
    expect(isClosed()).toBe(true);
    expect(h.exists("/state/leaked")).toBe(false);
    expect(h.exists(`${MAILCOW}/docker-compose.override.yml`)).toBe(false);
    expect(h.exists(`${MAILCOW}/docker-compose.override.yml.restored`)).toBe(true);
  }, 120_000);

  it("leaves the spam filter's data of another processor out, as mailcow does", () => {
    withSnapshot();
    h.write("/state/volumes/rspamd/_data/kept", "of later\n");
    h.stub("uname", "echo aarch64");
    ok(restore());
    expect(h.read("/state/volumes/rspamd/_data/kept")?.trim()).toBe("of later");
    expect(mails()).toBe("of the snapshot");
  }, 120_000);

  it("says whether the server's mailcow is new enough, and changes nothing", async () => {
    setUp();
    const remote: RemoteExec = {
      host: "server",
      run: async (command, options) => {
        const script = /^sh -c '([\s\S]*)'$/.exec(command)?.[1]?.replaceAll("'\\''", "'") ?? "";
        const result = h.run(script, String(options?.input ?? ""));
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const ask = () =>
      inspectMailcowRestore(remote, {
        app: "post",
        hostname: NAMED.hostname,
        commit: COMMIT,
        privilege: "root",
      });
    expect((await ask()).release).toBe("ok");
    put("older");
    expect((await ask()).release).toBe("older");
  }, 60_000);

  it("installs the snapshots' files and the schedule, and takes them away again", () => {
    setUp();
    h.stub(
      "crontab",
      'case "$*" in *-l*) [ -e "$S/tab" ] || { echo "no crontab for deploy" >&2; exit 1; }; cat "$S/tab" ;; *) cat > "$S/tab" ;; esac',
    );
    put("tab", "5 * * * * sh /home/deploy/own.sh");
    const run = (desired: DesiredMailcowSnapshots, input = "") => {
      const scripts = mailcowDataStepScripts(mailcowSnapshotsStep(desired, DONE));
      const result = h.run(scripts.apply, `${input}${scripts.payload}`);
      ok(result);
      ok(h.run(scripts.verify));
      return h.run(scripts.check).stdout;
    };
    const on = { ...SNAPSHOTS, offsiteEnv: OFFSITE };
    run(on, `${Buffer.from(OFFSITE).toString("base64")}\n`);
    expect(h.read("/srv/apps/post/offsite.env")).toBe(OFFSITE);
    expect(h.read("/srv/apps/post/snapshot.sh")).toBe(SNAPSHOTS.script);
    expect(h.read("/etc/opscrew/mailcow/backup.sh")).toBe(
      mailcowBackupScript("post", NAMED.hostname),
    );
    expect(h.read("/state/tab")).toContain("own.sh");
    expect(h.read("/state/tab")?.trim().split("\n")).toHaveLength(2);
    expect(run({ ...SNAPSHOTS, schedule: false })).toContain("state=in-place");
    expect(h.exists("/srv/apps/post/offsite.env")).toBe(false);
    expect(h.read("/state/tab")?.trim()).toBe("5 * * * * sh /home/deploy/own.sh");
  }, 120_000);
});
