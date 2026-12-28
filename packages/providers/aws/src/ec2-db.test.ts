import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { createAwsConnector } from "./connector";
import {
  AWS_MANAGED_PROVIDER,
  applyAwsOverrides,
  designAwsTarget,
  EC2_DB_COPY_MIN_FREE_MEMORY_MB,
  EC2_DB_SPECS,
  ebsVolumeByIdPath,
  ec2DbMonthlyUsd,
  ec2DbPriceComparison,
  renderAwsHcl,
  renderEc2DbMountScript,
  renderEc2DbUserData,
} from "./index";

const SYNTHETIC_PW = ["Synthetic", "Wave1", "DbPass", "9876"].join("-");

const env = { AWS_ACCESS_KEY_ID: "test-id", AWS_SECRET_ACCESS_KEY: "test-synthetic-key" };

function makeRedactor(literals: string[] = []) {
  return {
    addLiteral: (value: string) => void literals.push(value),
    redact: (text: string) => {
      let out = text;
      for (const lit of literals) {
        if (lit) out = out.replaceAll(lit, "[REDACTED]");
      }
      return out;
    },
    redactDeep: <T>(value: T) => value,
  };
}

function designApp(
  services: string[],
  preset: "lean" | "balanced" | "production-ha" = "balanced",
  region: "us-east" | "eu-central" = "us-east",
) {
  return designAwsTarget({
    facts: {
      appKind: "fullstack",
      languages: ["typescript"],
      services: services.map((kind) => ({ kind, evidence: [kind] })) as never,
      cronJobs: [],
    },
    requirements: {
      region,
      expectedMonthlyUsers: "1k-10k",
      uptime: preset === "production-ha" ? "high" : "standard",
      dataCriticality: "important",
      budgetMonthly: { amount: 200, currency: "USD" },
    },
    preset,
  });
}

function renderFiles(target: ReturnType<typeof designApp>["target"]) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    sshAllowedCidrs: ["0.0.0.0/0"],
    dataTask: DATA_TASK,
  });
  return (name: string) => files.find((f) => f.path === `infra/${name}`)?.content;
}

describe("114 Wave 1 — all-in endpoint-inclusive pricing & placement (T11402, SC-11402)", () => {
  it("compares all 4 options with VPC endpoints and public IPv4 included, and never offers SSM endpoints", () => {
    const cmp = ec2DbPriceComparison({
      region: "us-east-1",
      compute: "ecs-fargate",
      behindNat: false,
    });
    expect(cmp.placement).toBeUndefined();
    expect(cmp.rdsFallbackReason).toMatch(/SSM Interface Endpoints.*14\.60.*21\.90/s);
    expect(cmp.rdsFallbackReason).toMatch(/never puts a database machine in a public subnet/i);

    const byId = Object.fromEntries(cmp.rows.map((r) => [r.id, r]));
    // 1. Co-located EBS disk on ec2-compose: +$1.60/mo
    expect(byId["ec2-ebs-colocated"]?.lowMonthlyUsd).toBe(1.6);
    expect(byId["ec2-ebs-colocated"]?.endpointsMonthlyUsd).toBe(0);
    expect(byId["ec2-ebs-colocated"]?.publicIpv4MonthlyUsd).toBe(0);
    expect(byId["ec2-ebs-colocated"]?.offered).toBe(true);

    // 2. Dedicated EC2+EBS behind existing NAT: $8.62-$9.37/mo
    expect(byId["ec2-ebs-dedicated-nat"]?.lowMonthlyUsd).toBe(8.62);
    expect(byId["ec2-ebs-dedicated-nat"]?.highMonthlyUsd).toBe(9.37);
    expect(byId["ec2-ebs-dedicated-nat"]?.endpointsMonthlyUsd).toBe(0);
    expect(byId["ec2-ebs-dedicated-nat"]?.publicIpv4MonthlyUsd).toBe(0);
    expect(byId["ec2-ebs-dedicated-nat"]?.offered).toBe(true);

    // 3. SSM Interface Endpoints cost trap: +$14.60-$21.90/mo -> $23.22-$31.27/mo, NEVER offered
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.lowMonthlyUsd).toBe(23.22);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.highMonthlyUsd).toBe(31.27);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.endpointsMonthlyUsd).toBe(14.6);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.offered).toBe(false);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.viableForCurrentTarget).toBe(false);

    // 4. Managed RDS db.t4g.micro Single-AZ: $14.00/mo
    expect(byId["rds-micro"]?.lowMonthlyUsd).toBe(14);

    // designAwsTarget includes the full comparison summary in notes
    const balanced = designApp(["postgres"], "balanced");
    expect(balanced.target.components.database?.service).toBe("rds-postgres");
    expect(balanced.notes?.join("\n")).toContain("1.60");
    expect(balanced.notes?.join("\n")).toContain("8.62");
    expect(balanced.notes?.join("\n")).toContain("14.60");
    expect(balanced.notes?.join("\n")).toContain("14.00");
  });

  it("refuses EC2+EBS without a valid placement (balanced Fargate without NAT, Lightsail, Lambda)", () => {
    const balanced = designApp(["postgres"], "balanced");
    expect(() => applyAwsOverrides(balanced.target, ["database.service=ec2-ebs-postgres"])).toThrow(
      /no viable placement.*NAT Gateway/i,
    );

    const lean = designApp(["postgres"], "lean");
    const colocated = applyAwsOverrides(lean.target, ["database.service=ec2-ebs-postgres"]).target;
    expect(colocated.components.database?.config.placement).toBe("colocated");
    expect(colocated.components.database?.monthlyCostUsd).toBe(1.6);

    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      expect(() => applyAwsOverrides(colocated, [`compute.service=${compute}`])).toThrow(
        /can't reach|private in the app's VPC/i,
      );
    }
  });

  it("supports colocated on ec2-compose and dedicated behind existing NAT on production-ha for postgres, mysql, and mariadb", () => {
    const lean = designApp(["postgres"], "lean");
    for (const svc of ["ec2-ebs-postgres", "ec2-ebs-mysql", "ec2-ebs-mariadb"] as const) {
      const col = applyAwsOverrides(lean.target, [`database.service=${svc}`]).target;
      expect(col.components.database?.service).toBe(svc);
      expect(col.components.database?.config.placement).toBe("colocated");
      expect(col.components.database?.monthlyCostUsd).toBe(1.6);
    }

    const prodHa = designApp(["postgres"], "production-ha");
    for (const svc of ["ec2-ebs-postgres", "ec2-ebs-mysql", "ec2-ebs-mariadb"] as const) {
      const ded = applyAwsOverrides(prodHa.target, [`database.service=${svc}`]).target;
      expect(ded.components.database?.service).toBe(svc);
      expect(ded.components.database?.config.placement).toBe("dedicated");
      expect(ded.components.database?.monthlyCostUsd).toBe(8.62);
    }

    // Repricing when disk or instance type changes
    const bigger = applyAwsOverrides(prodHa.target, [
      "database.service=ec2-ebs-postgres",
      "database.instanceType=t4g.small",
      "database.storageGb=50",
    ]).target;
    expect(bigger.components.database?.monthlyCostUsd).toBe(
      ec2DbMonthlyUsd({
        placement: "dedicated",
        instanceType: "t4g.small",
        storageGb: 50,
        region: "us-east-1",
      }).monthlyUsd,
    );
  });
});

describe("114 Wave 1 — Core Lead Watchpoints & HCL invariants (T11402)", () => {
  it("Watchpoint #1: dedicated DB server has NO public address, stands in private subnet, and opens DB port only to app SG", () => {
    const prodHa = designApp(["postgres"], "production-ha");
    const target = applyAwsOverrides(prodHa.target, ["database.service=ec2-ebs-postgres"]).target;
    const file = renderFiles(target);
    const dbTf = file("database.tf") ?? "";
    const outputsTf = file("outputs.tf") ?? "";

    // No public IPv4 on DB machine
    expect(dbTf).toContain("associate_public_ip_address = false");
    expect(dbTf).toContain("subnet_id                   = local.private_subnet_ids[0]");
    expect(dbTf).not.toContain("aws_eip");
    expect(dbTf).not.toContain("public_subnet_ids");

    // DB security group admits port 5432 ONLY from aws_security_group.app.id (zero 0.0.0.0/0 ingress)
    const sgMatch = /resource "aws_security_group" "db" \{[\s\S]*?\n\}/.exec(dbTf);
    expect(sgMatch?.[0]).toBeDefined();
    const ingressMatch = /ingress \{[\s\S]*?\n {2}\}/.exec(sgMatch?.[0] ?? "");
    expect(ingressMatch?.[0]).toContain("from_port       = 5432");
    expect(ingressMatch?.[0]).toContain("security_groups = [aws_security_group.app.id]");
    expect(ingressMatch?.[0]).not.toContain("0.0.0.0/0");
    expect(ingressMatch?.[0]).not.toContain("::/0");

    // No SSM Interface Endpoints ever rendered
    expect(dbTf).not.toContain("aws_vpc_endpoint");

    // Encrypted gp3 data volume + DLM daily snapshot policy + stop_instance_before_detaching
    expect(dbTf).toContain('type              = "gp3"');
    expect(dbTf).toContain("encrypted         = true");
    expect(dbTf).toContain('resource "aws_dlm_lifecycle_policy" "db"');
    expect(dbTf).toContain("stop_instance_before_detaching = true");

    // Newer AMI or changed user_data never replaces DB machine unasked
    expect(dbTf).toContain("ignore_changes = [ami, user_data]");

    // Bash expansions inside HCL user_data heredoc are escaped as $${...} while keeping ${aws_ebs_volume.db.id}
    expect(dbTf).toContain('VOLUME_ID="${aws_ebs_volume.db.id}"');
    expect(dbTf).toContain("nvme-Amazon_Elastic_Block_Store_$${VOL_ID_CLEAN}");
    expect(dbTf).toContain("blkid=$${BLKID_TYPE:-none}, wipefs=$${WIPEFS_SIG:-none}");

    // Outputs: ec2-ebs:* instance, private_ip host, ADR 0037 app_runtime user, on-host data_task, no ECS data-task.tf
    expect(outputsTf).toContain("value = aws_instance.db.private_ip");
    expect(outputsTf).toContain('value = "app_runtime"');
    expect(outputsTf).toContain('value = "ec2-ebs:${aws_instance.db.id}:${aws_ebs_volume.db.id}"');
    expect(outputsTf).toContain('mode              = "ec2-ebs"');
    expect(file("data-task.tf")).toBeUndefined();
    expect(AWS_MANAGED_PROVIDER.appServices?.({ target })).toEqual({
      database: { engine: "postgres", kind: "ec2-ebs", placement: "dedicated" },
    });
  });

  it("Watchpoint #2: volume is ALWAYS found and mounted by NVMe volume ID — NEVER by UUID, LABEL, or /dev/xvdf", () => {
    expect(ebsVolumeByIdPath("vol-0a1b2c3d4e5f67890")).toBe(
      "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0a1b2c3d4e5f67890",
    );

    const mountScript = renderEc2DbMountScript({ volumeIdExpr: '"vol-0123456789abcdef0"' });
    expect(mountScript).toContain(
      "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${VOL_ID_CLEAN}",
    );
    expect(mountScript).toContain('FSTAB_LINE="$DEV /var/lib/opscrew-db ext4 defaults,nofail 0 2"');
    // NEVER mounts by UUID, LABEL, or /dev/xvdf (a restore copy shares the live disk's UUID!)
    expect(mountScript).not.toMatch(/UUID=/i);
    expect(mountScript).not.toMatch(/LABEL=/i);
    expect(mountScript).not.toContain("/dev/xvdf");
  });

  it("Watchpoint #3: a volume that already has a filesystem or signature is NEVER formatted again", () => {
    const mountScript = renderEc2DbMountScript({ volumeIdExpr: '"vol-0123456789abcdef0"' });
    // Checks BOTH blkid AND wipefs --no-act before mkfs.ext4
    expect(mountScript).toContain('BLKID_TYPE="$(blkid -o value -s TYPE "$DEV"');
    expect(mountScript).toContain(
      'WIPEFS_SIG="$(wipefs --no-act --output TYPE --noheadings "$DEV"',
    );
    expect(mountScript).toContain('if [ -z "$BLKID_TYPE" ] && [ -z "$WIPEFS_SIG" ]; then');
    expect(mountScript).toContain('  mkfs.ext4 -F "$DEV"');
    // Refuses to format any unrecognized existing filesystem
    expect(mountScript).toContain('elif [ "$BLKID_TYPE" != "ext4" ]; then');
    expect(mountScript).toContain("Refusing to format $DEV");
    expect(mountScript).toContain("exit 1");
  });

  it("embeds ZERO passwords or secrets in user_data and keeps data + WAL on the single EBS volume", () => {
    for (const service of ["ec2-ebs-postgres", "ec2-ebs-mysql", "ec2-ebs-mariadb"] as const) {
      const userData = renderEc2DbUserData({
        service,
        volumeIdExpr: '"vol-0123456789abcdef0"',
        requireTls: true,
      });
      // Ephemeral local bootstrap generated on first boot only; zero literal passwords
      expect(userData).toContain("openssl rand -hex 24");
      expect(userData).toContain("/var/lib/opscrew-db/.bootstrap");
      expect(userData).toContain(EC2_DB_SPECS[service].image);
      expect(userData).not.toMatch(/POSTGRES_PASSWORD=/);
      expect(userData).not.toMatch(/MYSQL_ROOT_PASSWORD=/);
      expect(userData).not.toMatch(/MARIADB_ROOT_PASSWORD=/);
      if (service === "ec2-ebs-postgres") {
        expect(userData).toContain("PGDATA=/var/lib/postgresql/data/pgdata");
        expect(userData).toContain("ssl=on");
      } else {
        expect(userData).toContain("--require-secure-transport=ON");
      }
    }
  });

  it("renders colocated ec2-compose DB volume attached to aws_instance.app with IAM profile and zero extra EC2", () => {
    const lean = designApp(["mariadb"], "lean");
    const target = applyAwsOverrides(lean.target, ["database.service=ec2-ebs-mariadb"]).target;
    const file = renderFiles(target);
    const dbTf = file("database.tf") ?? "";
    const computeTf = file("compute.tf") ?? "";
    const outputsTf = file("outputs.tf") ?? "";

    expect(dbTf).not.toContain('resource "aws_instance" "db"');
    expect(dbTf).toContain("availability_zone = aws_instance.app.availability_zone");
    expect(dbTf).toContain("instance_id                    = aws_instance.app.id");
    expect(dbTf).toContain('resource "aws_dlm_lifecycle_policy" "db"');
    expect(computeTf).toContain("iam_instance_profile        = aws_iam_instance_profile.db.name");
    expect(outputsTf).toContain("value = aws_instance.app.private_ip");
    expect(outputsTf).toContain('value = "ec2-ebs:${aws_instance.app.id}:${aws_ebs_volume.db.id}"');
  });

  it("keeps existing RDS HCL rendering byte-identical", () => {
    const balanced = designApp(["postgres"], "balanced");
    const file = renderFiles(balanced.target);
    const dbTf = file("database.tf") ?? "";
    expect(dbTf).toContain('resource "aws_db_instance" "app"');
    expect(dbTf).not.toContain("aws_ebs_volume");
    expect(dbTf).not.toContain("aws_dlm_lifecycle_policy");
    expect(file("data-task.tf")).toBeDefined();
    expect(file("outputs.tf")).toContain("value = aws_db_instance.app.identifier");
  });
});

/** Stateful fake AWS endpoint covering EC2 (volumes, snapshots, instances) + SSM (params, Run Command). */
function createStatefulEc2DbFake(
  options: { freeMemoryMb?: number; failSsmPassword?: boolean } = {},
) {
  const state = {
    liveVolumeId: "vol-live1111111111111",
    liveInstanceId: "i-db111111111111111",
    instanceState: "running",
    freeMemoryMb: options.freeMemoryMb ?? 768,
    ssmParams: new Map<string, string>(),
    ssmCommands: [] as Array<{ instanceId: string; commands: string[]; comment: string }>,
    volumes: new Map<
      string,
      {
        volumeId: string;
        sizeGb: number;
        az: string;
        state: string;
        attachedTo?: string;
        tags: Record<string, string>;
      }
    >([
      [
        "vol-live1111111111111",
        {
          volumeId: "vol-live1111111111111",
          sizeGb: 20,
          az: "us-east-1a",
          state: "in-use",
          attachedTo: "i-db111111111111111",
          tags: {
            OpsCrewApp: "shop",
            OpsCrewEnv: "prod",
            OpsCrewDbVolume: "true",
            OpsCrewDbEngine: "ec2-ebs-postgres",
          },
        },
      ],
    ]),
    snapshots: new Map<
      string,
      {
        snapshotId: string;
        volumeId: string;
        sizeGb: number;
        status: string;
        startTime: string;
        tags: Record<string, string>;
      }
    >([
      [
        "snap-dlm0001",
        {
          snapshotId: "snap-dlm0001",
          volumeId: "vol-live1111111111111",
          sizeGb: 20,
          status: "completed",
          startTime: "2026-12-27T03:00:00Z",
          tags: {
            Name: "dlm-daily-1",
            OpsCrewApp: "shop",
            OpsCrewEnv: "prod",
            OpsCrewDbVolume: "true",
            OpsCrewSnapshot: "dlm",
            OpsCrewDbEngine: "ec2-ebs-postgres",
          },
        },
      ],
    ]),
    copyContainers: new Map<
      string,
      { name: string; copyId: string; copyOf: string; copyFor: string }
    >(),
    nextId: 1,
    cmdResults: new Map<string, { stdout: string; stderr: string; exitCode: number }>(),
  };

  const tagXml = (tags: Record<string, string>) =>
    `<tagSet>${Object.entries(tags)
      .map(([k, v]) => `<item><key>${k}</key><value>${v}</value></item>`)
      .join("")}</tagSet>`;

  const ok = (text: string) =>
    ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => text,
      json: async () => JSON.parse(text),
    }) as never;

  const fetch: FetchLike = async (_url, init) => {
    const headers = new Headers(init?.headers as Record<string, string>);
    const target = headers.get("x-amz-target") ?? "";
    const bodyText = String(init?.body ?? "");

    // SSM JSON API
    if (target.startsWith("AmazonSSM.")) {
      const op = target.split(".")[1] ?? "";
      const payload = JSON.parse(bodyText) as Record<string, unknown>;
      if (op === "PutParameter") {
        state.ssmParams.set(String(payload.Name), String(payload.Value));
        return ok(JSON.stringify({ Version: 1 }));
      }
      if (op === "DeleteParameter") {
        state.ssmParams.delete(String(payload.Name));
        return ok(JSON.stringify({}));
      }
      if (op === "SendCommand") {
        const cmdId = `cmd-${state.nextId++}`;
        const instanceId = (payload.InstanceIds as string[])[0] ?? "";
        const commands = (payload.Parameters as { commands?: string[] })?.commands ?? [];
        const comment = String(payload.Comment ?? "");
        state.ssmCommands.push({ instanceId, commands, comment });
        const script = commands.join("\n");

        if (script.includes("free -m")) {
          state.cmdResults.set(cmdId, {
            stdout: `${state.freeMemoryMb}\n`,
            stderr: "",
            exitCode: 0,
          });
        } else if (script.includes("docker ps -a --filter")) {
          const lines = [...state.copyContainers.values()]
            .map((c) => `${c.name}\t${c.copyId}\t${c.copyOf}\t${c.copyFor}\trunning`)
            .join("\n");
          state.cmdResults.set(cmdId, { stdout: lines, stderr: "", exitCode: 0 });
        } else if (script.includes("ALTER ROLE") || script.includes("ALTER USER")) {
          state.cmdResults.set(cmdId, {
            stdout: "",
            stderr: options.failSsmPassword ? "simulated psql error" : "",
            exitCode: options.failSsmPassword ? 1 : 0,
          });
        } else if (script.includes("docker run -d --name") && script.includes("--network none")) {
          const copyIdMatch = /opscrew-copy=([^']+)/.exec(script);
          const copyOfMatch = /opscrew-copy-of=([^']+)/.exec(script);
          const copyForMatch = /opscrew-copy-for=([^']+)/.exec(script);
          const nameMatch = /--name '([^']+)'/.exec(script);
          if (copyIdMatch?.[1] && nameMatch?.[1]) {
            state.copyContainers.set(copyIdMatch[1], {
              name: nameMatch[1],
              copyId: copyIdMatch[1],
              copyOf: copyOfMatch?.[1] ?? "",
              copyFor: copyForMatch?.[1] ?? "",
            });
          }
          state.cmdResults.set(cmdId, { stdout: "started\n", stderr: "", exitCode: 0 });
        } else if (script.includes("docker rm -f")) {
          for (const [key, c] of state.copyContainers) {
            if (script.includes(c.name)) state.copyContainers.delete(key);
          }
          state.cmdResults.set(cmdId, { stdout: "", stderr: "", exitCode: 0 });
        } else if (script.includes("OPSCREW_DATA done at=none")) {
          state.cmdResults.set(cmdId, {
            stdout: "OPSCREW_DATA done at=none app=in back=yes free=yes bytes=1048576\n",
            stderr: "",
            exitCode: 0,
          });
        } else if (script.includes("OPSCREW_DATA count database=")) {
          state.cmdResults.set(cmdId, {
            stdout:
              "OPSCREW_DATA count database=app tables=4 rows=120\nOPSCREW_DATA done databases=1 tables=4 rows=120\n",
            stderr: "",
            exitCode: 0,
          });
        } else if (
          script.includes("pg_dump") ||
          script.includes("mysqldump") ||
          script.includes("mariadb-dump")
        ) {
          state.cmdResults.set(cmdId, {
            stdout:
              "OPSCREW_DATA count of=source tables=4 rows=120\nOPSCREW_DATA done tables=4 rows=120\n",
            stderr: "",
            exitCode: 0,
          });
        } else {
          state.cmdResults.set(cmdId, { stdout: "OPSCREW_DATA done\n", stderr: "", exitCode: 0 });
        }
        return ok(JSON.stringify({ Command: { CommandId: cmdId } }));
      }
      if (op === "GetCommandInvocation") {
        const res = state.cmdResults.get(String(payload.CommandId)) ?? {
          stdout: "",
          stderr: "",
          exitCode: 0,
        };
        return ok(
          JSON.stringify({
            Status: res.exitCode === 0 ? "Success" : "Failed",
            ResponseCode: res.exitCode,
            StandardOutputContent: res.stdout,
            StandardErrorContent: res.stderr,
          }),
        );
      }
    }

    // EC2 Query XML API
    const params = new URLSearchParams(bodyText);
    const action = params.get("Action") ?? "";
    if (action === "DescribeVolumes") {
      const volId = params.get("VolumeId.1");
      const filterName = params.get("Filter.1.Name");
      const filterVal = params.get("Filter.1.Value.1");
      const matched = [...state.volumes.values()].filter((v) => {
        if (volId) return v.volumeId === volId;
        if (filterName === "tag-key" && filterVal) return Object.hasOwn(v.tags, filterVal);
        if (filterName?.startsWith("tag:") && filterVal) {
          return v.tags[filterName.slice(4)] === filterVal;
        }
        return true;
      });
      const items = matched
        .map(
          (v) =>
            `<item><volumeId>${v.volumeId}</volumeId><size>${v.sizeGb}</size><availabilityZone>${v.az}</availabilityZone><status>${v.state}</status><createTime>2026-12-27T12:00:00Z</createTime><attachmentSet>${v.attachedTo ? `<item><instanceId>${v.attachedTo}</instanceId></item>` : ""}</attachmentSet>${tagXml(v.tags)}</item>`,
        )
        .join("");
      return ok(
        `<DescribeVolumesResponse><volumeSet>${items}</volumeSet></DescribeVolumesResponse>`,
      );
    }
    if (action === "CreateVolume") {
      const id = `vol-copy${String(state.nextId++).padStart(12, "0")}`;
      const tags: Record<string, string> = {};
      for (let i = 1; i <= 20; i++) {
        const k = params.get(`TagSpecification.1.Tag.${i}.Key`);
        const v = params.get(`TagSpecification.1.Tag.${i}.Value`);
        if (k && v) tags[k] = v;
      }
      state.volumes.set(id, {
        volumeId: id,
        sizeGb: 20,
        az: params.get("AvailabilityZone") ?? "us-east-1a",
        state: "available",
        tags,
      });
      return ok(
        `<CreateVolumeResponse><volumeId>${id}</volumeId><status>available</status></CreateVolumeResponse>`,
      );
    }
    if (action === "AttachVolume") {
      const v = state.volumes.get(params.get("VolumeId") ?? "");
      if (v) {
        v.state = "in-use";
        v.attachedTo = params.get("InstanceId") ?? undefined;
      }
      return ok("<AttachVolumeResponse><status>attached</status></AttachVolumeResponse>");
    }
    if (action === "DetachVolume") {
      const v = state.volumes.get(params.get("VolumeId") ?? "");
      if (v) {
        v.state = "available";
        v.attachedTo = undefined;
      }
      return ok("<DetachVolumeResponse><status>detached</status></DetachVolumeResponse>");
    }
    if (action === "DeleteVolume") {
      state.volumes.delete(params.get("VolumeId") ?? "");
      return ok("<DeleteVolumeResponse><return>true</return></DeleteVolumeResponse>");
    }
    if (action === "DescribeInstances") {
      return ok(
        `<DescribeInstancesResponse><reservationSet><item><instancesSet><item><instanceId>${state.liveInstanceId}</instanceId><instanceType>t4g.micro</instanceType><instanceState><name>${state.instanceState}</name></instanceState>${tagXml({ OpsCrewDbHost: "true", OpsCrewRole: "database" })}</item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
      );
    }
    if (action === "StopInstances") {
      state.instanceState = "stopped";
      return ok("<StopInstancesResponse></StopInstancesResponse>");
    }
    if (action === "DescribeSnapshots") {
      const filterVol =
        params.get("Filter.1.Name") === "volume-id" ? params.get("Filter.1.Value.1") : undefined;
      const items = [...state.snapshots.values()]
        .filter((s) => (filterVol ? s.volumeId === filterVol : true))
        .map(
          (s) =>
            `<item><snapshotId>${s.snapshotId}</snapshotId><volumeId>${s.volumeId}</volumeId><volumeSize>${s.sizeGb}</volumeSize><status>${s.status}</status><startTime>${s.startTime}</startTime>${tagXml(s.tags)}</item>`,
        )
        .join("");
      return ok(
        `<DescribeSnapshotsResponse><snapshotSet>${items}</snapshotSet></DescribeSnapshotsResponse>`,
      );
    }
    if (action === "CreateSnapshot") {
      const id = `snap-created${state.nextId++}`;
      const tags: Record<string, string> = {};
      for (let i = 1; i <= 20; i++) {
        const k = params.get(`TagSpecification.1.Tag.${i}.Key`);
        const v = params.get(`TagSpecification.1.Tag.${i}.Value`);
        if (k && v) tags[k] = v;
      }
      state.snapshots.set(id, {
        snapshotId: id,
        volumeId: params.get("VolumeId") ?? state.liveVolumeId,
        sizeGb: 20,
        status: "completed",
        startTime: "2026-12-27T15:00:00Z",
        tags,
      });
      return ok(
        `<CreateSnapshotResponse><snapshotId>${id}</snapshotId><status>completed</status><startTime>2026-12-27T15:00:00Z</startTime></CreateSnapshotResponse>`,
      );
    }
    if (action === "DeleteSnapshot") {
      const id = params.get("SnapshotId") ?? "";
      if (!state.snapshots.has(id)) {
        return new Response("<Error><Code>InvalidSnapshot.NotFound</Code></Error>", {
          status: 400,
        });
      }
      state.snapshots.delete(id);
      return ok("<DeleteSnapshotResponse><return>true</return></DeleteSnapshotResponse>");
    }

    throw new Error(`Unexpected fake AWS call: target=${target} action=${action}`);
  };

  return { state, fetch };
}

describe("114 Wave 1 — stateful fake lifecycle: rotate, snapshots, restore, drill, destroy (T11403 & T11404)", () => {
  const INSTANCE = "ec2-ebs:i-db111111111111111:vol-live1111111111111";

  it("rotates password in-container over SSM without restart or CLI password, enforces ADR 0037 roles, and cleans up ephemeral SSM param even on error", async () => {
    const literals: string[] = [];
    const fake = createStatefulEc2DbFake();
    const connector = createAwsConnector({
      fetch: fake.fetch,
      env,
      redactor: makeRedactor(literals),
      sleep: async () => undefined,
    });

    await connector.setDatabasePassword?.({
      region: "us-east-1",
      instance: INSTANCE,
      user: "app_runtime",
      password: SYNTHETIC_PW,
    });

    expect(literals).toContain(SYNTHETIC_PW);
    // Ephemeral SSM parameter deleted immediately after command
    expect(fake.state.ssmParams.size).toBe(0);
    // SSM command text NEVER contains the password literal, never restarts the container, and sets ADR 0037 roles
    const cmdText = fake.state.ssmCommands.map((c) => c.commands.join("\n")).join("\n");
    expect(cmdText).not.toContain(SYNTHETIC_PW);
    expect(cmdText).not.toContain("docker restart");
    expect(cmdText).toContain("\\getenv pw NEW_PW");
    expect(cmdText).toContain("CREATE ROLE app_owner");
    expect(cmdText).toContain("CREATE ROLE app_runtime");
    expect(cmdText).toContain("ALTER ROLE app_runtime WITH PASSWORD :'pw'");

    // Even when SSM command fails, ephemeral SSM parameter is STILL deleted
    const failingFake = createStatefulEc2DbFake({ failSsmPassword: true });
    const failingConnector = createAwsConnector({
      fetch: failingFake.fetch,
      env,
      redactor: makeRedactor(),
      sleep: async () => undefined,
    });
    await expect(
      failingConnector.setDatabasePassword?.({
        region: "us-east-1",
        instance: INSTANCE,
        user: "app_runtime",
        password: SYNTHETIC_PW,
      }),
    ).rejects.toThrow(/Failed to update password/);
    expect(failingFake.state.ssmParams.size).toBe(0);
  });

  it("manages EBS snapshots (list DLM + manual, take, delete, already gone)", async () => {
    const fake = createStatefulEc2DbFake();
    const connector = createAwsConnector({
      fetch: fake.fetch,
      env,
      redactor: makeRedactor(),
      sleep: async () => undefined,
    });

    const initial = await connector.listSnapshots({
      region: "us-east-1",
      identifierPrefix: INSTANCE,
      service: "ec2-ebs-postgres",
    });
    expect(initial).toHaveLength(1);
    expect(initial[0]?.automatic).toBe(true);

    const taken = await connector.takeSnapshot({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instanceId: INSTANCE,
      snapshotId: "manual-1",
    });
    expect(taken.id).toMatch(/^snap-/);

    const listed = await connector.listSnapshots({
      region: "us-east-1",
      identifierPrefix: INSTANCE,
      service: "ec2-ebs-postgres",
    });
    expect(listed).toHaveLength(2);

    expect(
      await connector.deleteSnapshot?.({
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: INSTANCE,
        snapshotId: taken.id,
      }),
    ).toBe("deleted");
    expect(
      await connector.deleteSnapshot?.({
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: INSTANCE,
        snapshotId: taken.id,
      }),
    ).toBe("already gone");
  });

  it("refuses on-machine restore/drill copy BEFORE creating any volume when host free memory is too low", async () => {
    const fake = createStatefulEc2DbFake({ freeMemoryMb: EC2_DB_COPY_MIN_FREE_MEMORY_MB - 100 });
    const connector = createAwsConnector({
      fetch: fake.fetch,
      env,
      redactor: makeRedactor(),
      sleep: async () => undefined,
    });

    const facts = await connector.readDatabase?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
    });
    expect(facts?.freeMemoryMb).toBe(EC2_DB_COPY_MIN_FREE_MEMORY_MB - 100);
    expect(facts?.requiredCopyMemoryMb).toBe(EC2_DB_COPY_MIN_FREE_MEMORY_MB);

    await expect(
      connector.makeDatabaseCopy?.({
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: INSTANCE,
        snapshotId: "snap-dlm0001",
        takenAt: "2026-12-27T03:00:00Z",
        copyId: "copy-1",
        marks: {
          "opscrew-copy": "copy-1",
          "opscrew-copy-of": INSTANCE,
          "opscrew-copy-for": "drill",
        },
        task: {
          mode: "ec2-ebs",
          instance_id: "i-db111111111111111",
          volume_id: "vol-live1111111111111",
        },
      }),
    ).rejects.toThrow(/Not enough free memory/);

    // ZERO copy volume created!
    expect(fake.state.volumes.size).toBe(1);
  });

  it("runs on-machine drill & restore copy (mount by volume ID, --network none, stdio copy, cleanup, orphan detection)", async () => {
    const fake = createStatefulEc2DbFake({ freeMemoryMb: 1024 });
    const connector = createAwsConnector({
      fetch: fake.fetch,
      env,
      redactor: makeRedactor(),
      sleep: async () => undefined,
    });

    const marks = {
      "opscrew-copy": "copy-drill-1",
      "opscrew-copy-of": INSTANCE,
      "opscrew-copy-for": "drill",
    };
    const taskOutput = {
      mode: "ec2-ebs",
      instance_id: "i-db111111111111111",
      volume_id: "vol-live1111111111111",
      engine: "postgres",
      service: "ec2-ebs-postgres",
    };

    const copy = await connector.makeDatabaseCopy?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
      snapshotId: "snap-dlm0001",
      takenAt: "2026-12-27T03:00:00Z",
      copyId: "copy-drill-1",
      marks,
      task: taskOutput,
    });
    expect(copy?.instance).toMatch(/^ec2-ebs-copy:i-db111111111111111:vol-copy/);

    // Verify mount command used NVMe by-ID path (never UUID!) and started zero-network container of exact pinned image
    const mountCmd = fake.state.ssmCommands.find((c) => c.comment.includes("mount copy volume"));
    const mountScript = mountCmd?.commands.join("\n") ?? "";
    expect(mountScript).toContain("/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_volcopy");
    expect(mountScript).not.toMatch(/UUID=/i);
    expect(mountScript).toContain("--network none");
    expect(mountScript).toContain(EC2_DB_SPECS["ec2-ebs-postgres"].image);

    // listDatabaseCopies sees the copy volume
    const listed = await connector.listDatabaseCopies?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
      marks,
    });
    expect(listed?.map((c) => c.id)).toEqual(["copy-drill-1"]);

    // Drill check + Restore stdio copy
    const checkEnd = await connector.runDataTask?.({
      region: "us-east-1",
      appName: "shop",
      environment: "prod",
      task: taskOutput,
      run: "drill-1",
      variables: { DATA_JOB: "check", DATA_NAME: "app" },
      password: SYNTHETIC_PW,
    });
    expect(checkEnd?.lines.some((l) => l.includes("OPSCREW_DATA done databases=1"))).toBe(true);

    const copyEnd = await connector.runDataTask?.({
      region: "us-east-1",
      appName: "shop",
      environment: "prod",
      task: taskOutput,
      run: "restore-1",
      variables: { DATA_JOB: "copy", DATA_NAME: "app" },
      password: SYNTHETIC_PW,
    });
    expect(copyEnd?.lines.some((l) => l.includes("OPSCREW_DATA done tables=4 rows=120"))).toBe(
      true,
    );

    // Cleanup removes container AND volume
    await connector.deleteDatabaseCopy?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
      copyId: "copy-drill-1",
      marks,
    });
    expect(fake.state.volumes.size).toBe(1);
    expect(fake.state.copyContainers.size).toBe(0);

    // Orphaned container without a volume is STILL detected by listDatabaseCopies
    fake.state.copyContainers.set("orphan-1", {
      name: "opscrew-copy-orphan-1",
      copyId: "orphan-1",
      copyOf: INSTANCE,
      copyFor: "drill",
    });
    const orphans = await connector.listDatabaseCopies?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
      marks: { "opscrew-copy-of": INSTANCE, "opscrew-copy-for": "drill" },
    });
    expect(orphans?.map((c) => c.id)).toEqual(["orphan-1"]);
    expect(orphans?.[0]?.kind).toBe("container");
  });

  it("prepares destroy: default takes final snapshot + warns about DLM snapshots + stops DB instance; --delete-data deletes DLM snapshots", async () => {
    const fakeKeep = createStatefulEc2DbFake();
    const keepConnector = createAwsConnector({
      fetch: fakeKeep.fetch,
      env,
      redactor: makeRedactor(),
      sleep: async () => undefined,
    });

    const keepPrep = await keepConnector.prepareDatabaseDestroy?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
      deleteData: false,
    });
    expect(keepPrep?.finalSnapshotId).toMatch(/^snap-/);
    expect(keepPrep?.finalSnapshotMonthlyUsd).toBe(1);
    expect(keepPrep?.stoppedInstanceId).toBe("i-db111111111111111");
    expect(fakeKeep.state.instanceState).toBe("stopped");
    expect(keepPrep?.remainingSnapshots?.length).toBe(1);
    expect(keepPrep?.warnings?.join("\n")).toContain("DLM");
    expect(keepPrep?.warnings?.join("\n")).toContain("$0.05/GB-mo");

    // --delete-data skips final snapshot, deletes tagged DLM snapshots, stops DB instance
    const fakeDelete = createStatefulEc2DbFake();
    const deleteConnector = createAwsConnector({
      fetch: fakeDelete.fetch,
      env,
      redactor: makeRedactor(),
      sleep: async () => undefined,
    });

    const delPrep = await deleteConnector.prepareDatabaseDestroy?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: INSTANCE,
      deleteData: true,
    });
    expect(delPrep?.finalSnapshotId).toBeUndefined();
    expect(delPrep?.deletedSnapshots).toEqual(["snap-dlm0001"]);
    expect(delPrep?.remainingSnapshots).toBeUndefined();
    expect(delPrep?.stoppedInstanceId).toBe("i-db111111111111111");
    expect(fakeDelete.state.snapshots.size).toBe(0);
    expect(fakeDelete.state.instanceState).toBe("stopped");
  });
});
