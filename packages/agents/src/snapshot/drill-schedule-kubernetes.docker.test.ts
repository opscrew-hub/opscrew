/**
 * Restore drills on a schedule in a real k3s (feature 125, T12510), in a namespace that enforces the
 * restricted Pod Security profile: once in a cluster that enforces network policies, and once in one
 * that takes them and does nothing with them.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import type { K8sResource } from "@opscrew/connector-kubernetes";
import { k8sHoldName } from "@opscrew/iac-templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MINUTES, until } from "../provision/__fixtures__/k3s";
import { KEY, NAMESPACE, refusal } from "./__fixtures__/k3s-app";
import { type JobSpec, nameOf, Scheduled } from "./__fixtures__/scheduled-drills";
import { fakeRuns } from "./__fixtures__/world";
import { aboutOf } from "./store";
import { takeSnapshot } from "./take";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping the scheduled drills in a cluster: ${SKIP}.`);

/** Changes the script of the container `name`. */
const script = (spec: JobSpec, name: string, change: (script: string) => string) => {
  const { initContainers, containers } = spec.template.spec;
  const command = [...initContainers, ...containers].find((one) => one.name === name)?.command;
  const before = command?.[2];
  if (command === undefined || before === undefined) throw new Error(`no ${name}`);
  command[2] = change(before);
  if (command[2] === before) throw new Error(`${name} is as it was`);
};

describe.skipIf(SKIP !== undefined)("scheduled drills where network policies are enforced", () => {
  let cluster: Scheduled;
  beforeAll(async () => {
    cluster = await Scheduled.start();
  }, 15 * MINUTES);
  afterAll(() => cluster?.app.cluster.remove());

  it(
    "load a snapshot of their own into a server that reaches nothing, and delete it",
    async () => {
      const { app } = cluster;
      const before = app.objects();
      const record = await cluster.run();
      expect(record).toMatchObject({
        kind: "scheduled",
        result: "healthy",
        parts: [{ name: "db" }],
        tables: [{ service: "db", count: 1 }],
        removal: "removed",
        cleaned: false,
      });
      expect(await cluster.data()).toBe("");
      // The snapshot it loaded is a whole one in the bucket, which only the age key opens.
      const added = app
        .objects()
        .split("\n")
        .filter((line) => !before.split("\n").includes(line));
      expect(added).toEqual([`./${record.id}/about.json.age`, `./${record.id}/db.dump.age`]);
      const about = aboutOf((await app.opened(`${record.id}/about.json.age`)).toString());
      expect(about).toMatchObject({ id: record.id, kind: "scheduled" });
      expect((await app.opened(`${record.id}/db.dump.age`)).length).toBe(record.parts[0]?.size);
      const { lines, warnings } = await cluster.status();
      expect(warnings).toEqual([]);
      expect(lines[0]).toContain("the dump restored with 1 table");
      expect(app.asApp("select count(*) from orders")).toBe("20000");
    },
    15 * MINUTES,
  );

  it(
    "show the pod with the network no data, and follow no link it leaves",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due);
      cluster.make("control", due);
      const there = () =>
        cluster.exec("control", due, "control", `ls /proof/${due}`).split("\n").includes("copies");
      await until("the dump", there, 5 * MINUTES);
      // The dump is on the volume by now, and the pod beside it sees one folder with one address.
      const look = (shell: string) => cluster.exec("control", due, "control", shell);
      expect(look("ls /proof")).toBe(String(due));
      expect(look(`cat /proof/${due}/copies`)).toMatch(/^[0-9a-f.:]+ 8333$/);
      expect(look("ls -d /drill 2> /dev/null; find / -name '*.dump' 2> /dev/null || true")).toBe(
        "",
      );
      expect(look("ls /var/run/secrets 2> /dev/null || true")).toBe("");
      expect(look("env")).not.toMatch(/PASSWORD|ACCESS_KEY|RECIPIENT/);
      // It may leave a link there: nothing opens the file it names.
      look(`cd /proof/${due} && ln -s /drill/run/db.dump ask-1 && ln -s /drill/run/db.dump said`);
      cluster.make("load", due);
      const record = await cluster.ended(due);
      expect(record).toMatchObject({ result: "failed", tables: [], removal: "removed" });
      expect(cluster.logOf("load", due, "cut-off")).not.toContain("PGDMP");
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "say that a dump doesn't load, and delete it",
    async () => {
      const record = await cluster.run((spec) =>
        script(spec, "upload", (text) =>
          [
            'f=/drill/run/db.dump; s=$(wc -c < "$f"); head -c $((s / 2)) "$f" > /tmp/half && cat /tmp/half > "$f"',
            text,
          ].join("\n"),
        ),
      );
      expect(record).toMatchObject({ result: "not-restored", reason: "db", removal: "removed" });
      expect(await cluster.data()).toBe("");
      const { warnings } = await cluster.status();
      expect(warnings).toEqual([expect.stringContaining("the dump did not restore")]);
    },
    15 * MINUTES,
  );

  it(
    "say that the scratch volume is full",
    async () => {
      const record = await cluster.run((spec) => {
        const { volumes } = spec.template.spec;
        const at = volumes.findIndex(({ name }) => name === "drill");
        volumes[at] = { name: "drill", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } };
      });
      expect(record).toMatchObject({ result: "failed", reason: "disk", removal: "removed" });
    },
    15 * MINUTES,
  );

  it(
    "say that the disk is full when only the load finds too little room",
    async () => {
      const record = await cluster.run(undefined, (spec) =>
        script(spec, "load-db", (text) => text.replace(/^need=.*$/m, "need=99999999999")),
      );
      expect(record).toMatchObject({ result: "failed", reason: "disk", removal: "removed" });
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "believe no more of the pod that loaded the data than how it went",
    async () => {
      const due = await cluster.begin(undefined, (spec) =>
        script(spec, "load-db", (text) =>
          [
            "cd /drill/run",
            'echo "20990101T000000Z start=x result=healthy" > id',
            "rm -f start cleaned && ln -s /etc/hostname start && ln -s /etc/hostname cleaned",
            // What its control sees, another database's folder and the volume itself aren't there.
            "rm -rf /drill/proof 2> /dev/null; ln -s /drill/run /drill/proof 2> /dev/null",
            "ls /drill",
            text,
          ].join("\n"),
        ),
      );
      const record = await cluster.ended(due);
      expect(cluster.logOf("load", due, "load-db").trim()).toBe("run");
      expect(record).toMatchObject({ result: "healthy", removal: "removed" });
      expect(record.id).toMatch(/^\d{8}T\d{6}Z$/);
      expect(record.id).not.toContain("2099");
      expect(await cluster.data()).toBe("");
      // The control's folder is the one it was, so the next drill proves what it has to.
      expect(
        await cluster.onVolume("[ -d /drill/proof ] && [ ! -L /drill/proof ] && echo is"),
      ).toBe("is");

      const forged = await cluster.run(undefined, (spec) =>
        script(
          spec,
          "load-db",
          () => "cd /drill/run && printf 'healthy x\\ndrill-record y' > stop; exit 0",
        ),
      );
      expect(forged).toMatchObject({ result: "failed", removal: "removed" });
      expect(forged.reason).toBeUndefined();
    },
    20 * MINUTES,
  );

  it(
    "leave no dump when they are stopped during the upload",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due, (spec) =>
        script(spec, "upload", (text) => text.replace(/^\($/m, "(\n: > uploading; sleep 300")),
      );
      const there = () => {
        try {
          return cluster.exec("dump", due, "upload", "ls /drill/run").split("\n");
        } catch {
          return [];
        }
      };
      await until("the upload", () => there().includes("uploading"), 5 * MINUTES);
      expect(there()).toContain("db.dump");
      cluster.app.cluster.kubectl([
        ...["delete", "job", nameOf("dump", due), "-n", NAMESPACE, "--cascade=foreground"],
      ]);
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "clear nothing when someone starts one that isn't due",
    async () => {
      await cluster.onVolume("cd /drill && mkdir -p run && echo other > run/db.dump");
      const due = Math.floor(Date.now() / 60_000) - 24 * 60;
      cluster.make("dump", due);
      await until("its end", () => cluster.done(nameOf("dump", due)), 5 * MINUTES);
      expect(cluster.logOf("dump", due, "begin")).toContain("only when its CronJob is due");
      expect(await cluster.onVolume("cat /drill/run/db.dump")).toBe("other");
      cluster.app.cluster.kubectl(["delete", "job", nameOf("dump", due), "-n", NAMESPACE]);
      await cluster.onVolume("rm /drill/run/db.dump");
    },
    15 * MINUTES,
  );

  it(
    "end by themselves when the pod that loads never starts, and say so",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due, (spec) =>
        // Half an hour is long for a test.
        script(spec, "drill-db", (text) => text.replace("* 60 + 1800))", "* 60 + 150))")),
      );
      const record = await cluster.ended(due, ["dump"]);
      expect(record).toMatchObject({ result: "failed", reason: "alone", removal: "removed" });
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "first clear what one left whose node went away",
    async () => {
      await cluster.onVolume(
        "cd /drill && mkdir -p run && echo left > run/db.dump && ls run/db.dump",
      );
      const record = await cluster.run();
      expect(record).toMatchObject({ result: "healthy", cleaned: true, removal: "removed" });
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "delete the data when the cluster stops them",
    async () => {
      const due = await cluster.next();
      cluster.make("dump", due);
      await until(
        "the dump",
        () =>
          cluster.app.cluster
            .kubectl([
              ...["get", "pod", "-n", NAMESPACE, "-l", `job-name=${nameOf("dump", due)}`],
              ...["-o", "jsonpath={.items[*].status.phase}"],
            ])
            .includes("Running"),
        5 * MINUTES,
      );
      expect(cluster.exec("dump", due, "drill-db", "ls /drill/run")).toContain("db.dump");
      cluster.app.cluster.kubectl([
        ...["delete", "job", nameOf("dump", due), "-n", NAMESPACE, "--cascade=foreground"],
      ]);
      expect(await cluster.data()).toBe("");
    },
    15 * MINUTES,
  );

  it(
    "run beside no snapshot and not while a restore holds the app",
    async () => {
      const { app } = cluster;
      const due = await cluster.next();
      cluster.make("dump", due);
      const beside = await refusal(takeSnapshot(app.deps, { services: { github: fakeRuns() } }));
      expect(beside).toContain("A scheduled restore drill runs in namespace");
      cluster.make("load", due);
      cluster.make("control", due);
      expect(await cluster.ended(due)).toMatchObject({ result: "healthy" });

      const hold = k8sHoldName(cluster.plan);
      app.cluster.kubectl([
        ...["create", "configmap", hold, "-n", NAMESPACE, "--from-literal=held=a restore"],
      ]);
      const before = app.objects();
      expect(await cluster.run()).toMatchObject({
        result: "skipped",
        reason: "locked",
        removal: "removed",
      });
      expect(app.objects()).toBe(before);
      app.cluster.kubectl(["delete", "configmap", hold, "-n", NAMESPACE]);

      // A snapshot of the schedule that runs keeps the drill's pod waiting.
      const other = structuredClone(
        app.cluster.json<{ items: K8sResource[] }>([
          ...["get", "cronjob", "-n", NAMESPACE, "-l", "opscrew.dev/component=snapshot"],
        ]).items[0],
      ) as unknown as { spec: { jobTemplate: { metadata: object; spec: JobSpec } } };
      const { metadata, spec } = other.spec.jobTemplate;
      for (const one of spec.template.spec.initContainers) one.command = ["true"];
      for (const one of spec.template.spec.containers) one.command = ["sleep", "20"];
      app.cluster.kubectl(
        ["create", "-f", "-"],
        JSON.stringify({
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { ...metadata, name: "shop-snapshot-other", namespace: NAMESPACE },
          spec,
        }),
      );
      const waits = await cluster.next();
      cluster.make("dump", waits);
      const phaseOf = (job: string) =>
        app.cluster.kubectl([
          ...["get", "pod", "-n", NAMESPACE, "-l", `job-name=${job}`],
          ...["-o", "jsonpath={.items[*].status.phase}"],
        ]);
      if (!["Succeeded", ""].includes(phaseOf("shop-snapshot-other"))) {
        expect(phaseOf(nameOf("dump", waits))).toMatch(/^(Pending)?$/);
      }
      await until("the other to end", () => phaseOf("shop-snapshot-other") === "Succeeded");
      cluster.make("load", waits);
      cluster.make("control", waits);
      expect(await cluster.ended(waits)).toMatchObject({ result: "healthy" });
    },
    20 * MINUTES,
  );

  it(
    "leave no password or key in what they say, and go with the plan's schedule",
    async () => {
      const { app } = cluster;
      const logs = app.cluster.kubectl([
        ...["logs", "-n", NAMESPACE, "--all-containers", "--tail=-1", "--prefix"],
        ...["-l", "app.kubernetes.io/component in (drill-dump,drill-load,drill-control)"],
      ]);
      const { data } = app.cluster.json<{ data: Record<string, string> }>([
        ...["get", "secret", "shop-db-db", "-n", NAMESPACE],
      ]);
      const passwords = Object.values(data).map((value) => Buffer.from(value, "base64").toString());
      for (const value of [...passwords, KEY.id, KEY.secret]) expect(logs).not.toContain(value);

      // In the middle of a load, which then tries to get out at every moment until it is gone.
      const due = await cluster.begin(undefined, (spec) => {
        spec.template.spec.terminationGracePeriodSeconds = 20;
        script(spec, "load-db", () =>
          [
            "trap : TERM",
            'while :; do nc -z -w 1 "$KUBERNETES_SERVICE_HOST" "$KUBERNETES_SERVICE_PORT" && echo OUT; echo asked; sleep 0.2; done',
          ].join("\n"),
        );
      });
      const pod = () => cluster.podOf("load", due);
      await until("the load", () => pod()?.loading === true, 8 * MINUTES);
      const said = app.cluster.keepLog(NAMESPACE, pod()?.name ?? "", "load-db");
      await cluster.remove();
      expect(pod()).toBeUndefined();
      expect(said()).toContain("asked");
      expect(said()).not.toContain("OUT");
      expect(app.asApp("select count(*) from orders")).toBe("20000");
    },
    15 * MINUTES,
  );
});

describe.skipIf(SKIP !== undefined)("scheduled drills where no network policy is enforced", () => {
  let cluster: Scheduled;
  beforeAll(async () => {
    cluster = await Scheduled.start({ enforcesPolicies: false });
  }, 15 * MINUTES);
  afterAll(() => cluster?.app.cluster.remove());

  it(
    "end before they open the data, delete it, and say why",
    async () => {
      const record = await cluster.run();
      expect(record).toMatchObject({
        result: "failed",
        reason: "network",
        tables: [],
        removal: "removed",
      });
      expect(await cluster.data()).toBe("");
      expect(await cluster.onVolume("ls /drill/run")).not.toContain("db.began");
      const { warnings } = await cluster.status();
      expect(warnings).toEqual([
        expect.stringContaining("failed: the copy's network was not cut off"),
      ]);
    },
    15 * MINUTES,
  );
});
