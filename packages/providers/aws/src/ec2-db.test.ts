import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { createAwsConnector } from "./connector";
import {
  AWS_MANAGED_PROVIDER,
  applyAwsOverrides,
  buildEc2DbCopyStartScript,
  buildEc2DbDataTaskScript,
  buildEc2DbPasswordScript,
  designAwsTarget,
  EC2_DB_COPY_MIN_FREE_MEMORY_MB,
  EC2_DB_SPECS,
  ebsVolumeByIdPath,
  ec2DbMonthlyUsd,
  ec2DbPriceComparison,
  renderAwsDeployWorkflow,
  renderAwsHcl,
  renderEc2DbMountScript,
  renderEc2DbUserData,
  sanitizeCopySlug,
} from "./index";

const execFileAsync = promisify(execFile);

const SYNTHETIC_PW = ["Synthetic", "Wave1", "DbPass", "9876"].join("-");

const env = { AWS_ACCESS_KEY_ID: "test-id", AWS_SECRET_ACCESS_KEY: "test-synthetic-key" };

function resolveBashBin(): string {
  if (process.platform === "win32") {
    for (const candidate of [
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "bash";
}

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

function renderFiles(
  target: ReturnType<typeof designApp>["target"],
  extra: { readonly release?: typeof RELEASE; readonly secretNames?: readonly string[] } = {},
) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    sshAllowedCidrs: ["0.0.0.0/0"],
    secretNames: extra.secretNames ?? ["API_KEY", "DATABASE_URL"],
    dataTask: DATA_TASK,
    ...(extra.release === undefined ? {} : { release: extra.release }),
  });
  return {
    files,
    file: (name: string) => files.find((f) => f.path === `infra/${name}`)?.content,
  };
}

describe("114 Wave 1 — all-in endpoint-inclusive pricing & placement (T11402, B1, L10)", () => {
  it("compares all 4 options with VPC endpoints, snapshots, NAT traffic, and public IPv4 included", () => {
    const cmp = ec2DbPriceComparison({
      region: "us-east-1",
      compute: "ecs-fargate",
      behindNat: false,
    });
    expect(cmp.placement).toBeUndefined();
    expect(cmp.rdsFallbackReason).toMatch(/SSM Interface Endpoints.*14\.60.*21\.90/s);
    expect(cmp.rdsFallbackReason).toMatch(/never puts a database machine in a public subnet/i);

    const byId = Object.fromEntries(cmp.rows.map((r) => [r.id, r]));
    expect(byId["ec2-ebs-colocated"]?.lowMonthlyUsd).toBe(1.85);
    expect(byId["ec2-ebs-colocated"]?.highMonthlyUsd).toBe(2.6);
    expect(byId["ec2-ebs-colocated"]?.offered).toBe(false);
    expect(byId["ec2-ebs-colocated"]?.notes).toContain("1.60");
    expect(byId["ec2-ebs-colocated"]?.notes).toContain("DLM snapshots");

    expect(byId["ec2-ebs-dedicated-nat"]?.lowMonthlyUsd).toBe(8.62);
    expect(byId["ec2-ebs-dedicated-nat"]?.highMonthlyUsd).toBe(9.37);
    expect(byId["ec2-ebs-dedicated-nat"]?.endpointsMonthlyUsd).toBe(0);
    expect(byId["ec2-ebs-dedicated-nat"]?.publicIpv4MonthlyUsd).toBe(0);
    expect(byId["ec2-ebs-dedicated-nat"]?.offered).toBe(true);
    expect(byId["ec2-ebs-dedicated-nat"]?.notes).toContain("$0.045/GB");

    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.lowMonthlyUsd).toBe(23.22);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.highMonthlyUsd).toBe(31.27);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.endpointsMonthlyUsd).toBe(14.6);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.offered).toBe(false);
    expect(byId["ec2-ebs-ssm-endpoints-trap"]?.viableForCurrentTarget).toBe(false);

    expect(byId["rds-micro"]?.lowMonthlyUsd).toBe(14);

    const balanced = designApp(["postgres"], "balanced");
    expect(balanced.target.components.database?.service).toBe("rds-postgres");
    expect(balanced.notes?.join("\n")).toContain("8.62");
    expect(balanced.notes?.join("\n")).toContain("14.60");
    expect(balanced.notes?.join("\n")).toContain("14.00");
    expect(balanced.notes?.join("\n")).toContain("$0.045/GB");
  });

  it("refuses EC2+EBS on ec2-compose (B1 split), balanced Fargate without NAT, Lightsail, and Lambda", () => {
    const lean = designApp(["postgres"], "lean");
    expect(lean.target.compute).toBe("ec2-compose");
    expect(() => applyAwsOverrides(lean.target, ["database.service=ec2-ebs-postgres"])).toThrow(
      /not supported yet/i,
    );

    const balanced = designApp(["postgres"], "balanced");
    expect(() => applyAwsOverrides(balanced.target, ["database.service=ec2-ebs-postgres"])).toThrow(
      /no viable placement.*NAT Gateway/i,
    );

    for (const compute of ["lightsail-containers", "lambda-web"] as const) {
      expect(() =>
        applyAwsOverrides(balanced.target, [
          `compute.service=${compute}`,
          "database.service=ec2-ebs-postgres",
        ]),
      ).toThrow(/no viable placement|can't reach/i);
    }
  });

  it("accepts dedicated EC2+EBS behind existing NAT Gateway on ecs-fargate and ecs-ec2 and re-prices overrides", () => {
    const prodHa = designApp(["postgres"], "production-ha");
    const dedicated = applyAwsOverrides(prodHa.target, [
      "database.service=ec2-ebs-postgres",
      "database.instanceType=t4g.small",
      "database.storageGb=50",
    ]);
    expect(dedicated.target.components.database?.service).toBe("ec2-ebs-postgres");
    expect(dedicated.target.components.database?.config.placement).toBe("dedicated");
    expect(dedicated.target.components.database?.config.instanceType).toBe("t4g.small");
    expect(dedicated.target.components.database?.config.storageGb).toBe(50);
    expect(dedicated.target.components.database?.monthlyCostUsd).toBe(
      ec2DbMonthlyUsd({
        placement: "dedicated",
        instanceType: "t4g.small",
        storageGb: 50,
        region: "us-east-1",
      }).monthlyUsd,
    );

    const ecsEc2 = applyAwsOverrides(prodHa.target, [
      "compute.service=ecs-ec2",
      "database.service=ec2-ebs-mariadb",
    ]);
    expect(ecsEc2.target.components.database?.service).toBe("ec2-ebs-mariadb");
    expect(ecsEc2.target.components.database?.config.placement).toBe("dedicated");
  });
});

describe("114 Wave 1 — HCL invariants, least-privilege IAM, and ADR 0037 release role (B2, B8, B9, L4, L11)", () => {
  it("Watchpoint #1 + B2 + B9 + L4: private DB server, HTTP+HTTPS egress, scoped SSM inline policy (no AmazonSSMManagedInstanceCore), resizable EBS", () => {
    const prodHa = designApp(["postgres"], "production-ha");
    const target = applyAwsOverrides(prodHa.target, ["database.service=ec2-ebs-postgres"]).target;
    const { file } = renderFiles(target, { release: RELEASE });
    const dbTf = file("database.tf") ?? "";
    const iamTf = file("iam-oidc.tf") ?? "";
    const outputsTf = file("outputs.tf") ?? "";

    expect(dbTf).toContain("associate_public_ip_address = false");
    expect(dbTf).toContain("subnet_id                   = local.private_subnet_ids[0]");
    expect(dbTf).not.toContain("aws_eip");
    expect(dbTf).not.toContain("public_subnet_ids");

    const sgMatch = /resource "aws_security_group" "db" \{[\s\S]*?\n\}/.exec(dbTf);
    expect(sgMatch?.[0]).toBeDefined();
    const ingressMatch = /ingress \{[\s\S]*?\n {2}\}/.exec(sgMatch?.[0] ?? "");
    expect(ingressMatch?.[0]).toContain("from_port       = 5432");
    expect(ingressMatch?.[0]).toContain("security_groups = [aws_security_group.app.id]");
    expect(ingressMatch?.[0]).not.toContain("0.0.0.0/0");
    expect(ingressMatch?.[0]).not.toContain("::/0");

    expect(sgMatch?.[0]).toContain("from_port   = 80");
    expect(sgMatch?.[0]).toContain("from_port   = 443");

    expect(dbTf).not.toContain("AmazonSSMManagedInstanceCore");
    expect(dbTf).toContain('"ssm:UpdateInstanceInformation"');
    expect(dbTf).toContain('"ec2messages:GetMessages"');
    expect(dbTf).toContain('"ssmmessages:OpenDataChannel"');
    expect(dbTf).toContain(
      'Resource = "arn:${local.partition}:ssm:${var.aws_region}:${local.account_id}:parameter/opscrew-db/${var.app_name}/${var.environment}/password"',
    );

    expect(dbTf).toContain('OpsCrewDbEngine = "ec2-ebs-postgres"');

    const volBlock = /resource "aws_ebs_volume" "db" \{[\s\S]*?\n\}/.exec(dbTf)?.[0] ?? "";
    expect(volBlock).toContain('type              = "gp3"');
    expect(volBlock).toContain("encrypted         = true");
    expect(volBlock).not.toContain("ignore_changes");

    expect(dbTf).toContain("ignore_changes = [ami, user_data]");
    expect(dbTf).toContain("stop_instance_before_detaching = true");
    expect(dbTf).toContain('resource "aws_dlm_lifecycle_policy" "db"');
    // A policy takes each disk that has one of its tags, so it names one that no other app's has.
    expect(/target_tags = \{([^}]*\}[^}]*\}[^}]*)\}/.exec(dbTf)?.[1]?.trim()).toBe(
      'OpsCrewBackup = "${var.app_name}/${var.environment}"',
    );
    expect(dbTf.split('OpsCrewBackup   = "${var.app_name}/${var.environment}"')).toHaveLength(2);

    expect(dbTf).toContain('VOLUME_ID="${aws_ebs_volume.db.id}"');
    expect(dbTf).toContain("nvme-Amazon_Elastic_Block_Store_$${VOL_ID_CLEAN}");

    expect(dbTf).toContain('resource "aws_iam_role" "ecs_release_execution"');
    expect(dbTf).toContain('resource "aws_iam_role_policy" "ecs_release_secrets"');
    expect(iamTf).toContain("-ecs-release-exec");

    expect(outputsTf).toContain("value = aws_instance.db.private_ip");
    expect(outputsTf).toContain('value = "app_runtime"');
    expect(outputsTf).toContain('value = "ec2-ebs:${aws_instance.db.id}:${aws_ebs_volume.db.id}"');
    expect(outputsTf).toContain('mode              = "ec2-ebs"');
    expect(file("data-task.tf")).toBeUndefined();
    expect(AWS_MANAGED_PROVIDER.appServices?.({ target })).toEqual({
      database: { engine: "postgres", kind: "ec2-ebs", placement: "dedicated" },
    });

    const wf = renderAwsDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/deploy.yml",
      target,
      branch: "main",
      containerPort: 3000,
      secretNames: ["API_KEY", "DATABASE_URL"],
      release: RELEASE,
    });
    expect(wf.content).toContain("-ecs-release-exec");
    expect(wf.content).toContain('RELEASE_DB_SECRET_NAMES: "DATABASE_URL"');
    expect(wf.content).toContain('RELEASE_DB_SECRET_ID: "opscrew/shop/prod/release-db"');
  });

  it("Watchpoint #2 & #3 + B5: zero secrets in user_data, truncates .bootstrap instead of unlinking, MySQL/MariaDB socket init", () => {
    for (const service of ["ec2-ebs-postgres", "ec2-ebs-mysql", "ec2-ebs-mariadb"] as const) {
      const userData = renderEc2DbUserData({
        service,
        volumeIdExpr: '"vol-0123456789abcdef0"',
        requireTls: true,
      });
      expect(userData).toContain(EC2_DB_SPECS[service].image);
      expect(userData).not.toContain(SYNTHETIC_PW);
      expect(userData).not.toMatch(/UUID=/i);
      expect(userData).not.toMatch(/LABEL=/i);
      expect(userData).toContain(': > "/var/lib/opscrew-db/.bootstrap"');
      expect(userData).not.toContain("rm -f");
      if (service === "ec2-ebs-mysql") {
        expect(userData).toContain("INSTALL PLUGIN auth_socket SONAME 'auth_socket.so';");
      }
      if (service === "ec2-ebs-mariadb") {
        expect(userData).toContain("ALTER USER 'root'@'localhost' IDENTIFIED VIA unix_socket;");
      }
    }
  });

  it("L11: existing RDS PostgreSQL and RDS MySQL plans render 100% byte-identical files to main", () => {
    const MAIN_RDS_DIGESTS: Record<"postgres" | "mysql", Record<string, string>> = {
      postgres: {
        "infra/providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
        "infra/variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
        "infra/vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
        "infra/iam-oidc.tf": "63417fb08aa97af63cef08da1a5d3e48f0ff5669f523c9a19c5c4f0eaf1c42e4",
        "infra/compute.tf": "e28175e0f29a77712e118eca9c9823b990f3e01215b58c624789339307968d85",
        "infra/secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
        "infra/observability.tf":
          "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
        "infra/outputs.tf": "6b50f05373c45c1c3dc5af3d9dc423c2cbba10e984b011f63139cc822944719f",
        "infra/database.tf": "bf916b167328e7086622f0392d5b296f76e3857498668b595e500e0669087c7f",
        "infra/data-task.tf": "9e32a603bf34a67225d098a679af3e9d13e4da94293961e937cf71673692dea0",
        "infra/data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
      },
      mysql: {
        "infra/providers.tf": "537952f586955c788b04dfbfb23eed01b252f88e2eb4496bcfd02df7b11bd86d",
        "infra/variables.tf": "d0f5a7b1207971a9d71082e923cc74ff67577045a564247a1c898dc812ce5ded",
        "infra/vpc.tf": "5c4393b4a467e7aad950478f740f6481773470a7aac43b4b18a12dd51a60dd03",
        "infra/iam-oidc.tf": "63417fb08aa97af63cef08da1a5d3e48f0ff5669f523c9a19c5c4f0eaf1c42e4",
        "infra/compute.tf": "e28175e0f29a77712e118eca9c9823b990f3e01215b58c624789339307968d85",
        "infra/secrets.tf": "c9bc9dc767f040dc35c77806f85b087909adecfcca1d4a097f709ca971e678c9",
        "infra/observability.tf":
          "7094e68562457c05644eea99a6ef8d602b4abf79177d2583e25d59d35a9be298",
        "infra/outputs.tf": "6b50f05373c45c1c3dc5af3d9dc423c2cbba10e984b011f63139cc822944719f",
        "infra/database.tf": "0b408b0b1c73413b2ff58620d637a8da5da80114193ff10547cf2d8ae18de17c",
        "infra/data-task.tf": "c2e87303b4d3593ffd38bea55ad3ddd3ce8d1c27ebe08a9883a2af8d9c8819cd",
        "infra/data-task.sh": "409b39f7449bed2840cdb1c625f4c3d439f62232a293c244c17b4d9fc1c68d97",
      },
    };

    for (const engine of ["postgres", "mysql"] as const) {
      const designed = designApp([engine], "balanced");
      const { files } = renderFiles(designed.target, {
        release: RELEASE,
        secretNames: ["API_KEY", "DATABASE_URL"],
      });
      const actual = Object.fromEntries(
        files.map((f) => [f.path, createHash("sha256").update(f.content).digest("hex")]),
      );
      expect(actual).toEqual(MAIN_RDS_DIGESTS[engine]);
    }
  });
});

describe("114 Wave 1 — B10 & L1 offline execution of disk mount script against stand-in blkid/wipefs/mkfs.ext4", () => {
  async function runMountScriptScenario(input: {
    readonly volumeId: string;
    readonly extraVolumeId?: string;
    readonly blkidRc: number;
    readonly blkidOut: string;
    readonly wipefsRc: number;
    readonly wipefsOut: string;
  }) {
    const tmp = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "ec2-mount-"));
    try {
      const binDir = path.join(tmp, "bin");
      const byIdDir = path.join(tmp, "by-id");
      const mountPath = path.join(tmp, "mnt-db");
      const fstabFile = path.join(tmp, "fstab");
      const logFile = path.join(tmp, "calls.log");
      await mkdir(binDir, { recursive: true });
      await mkdir(byIdDir, { recursive: true });
      await writeFile(fstabFile, "", "utf8");
      await writeFile(logFile, "", "utf8");

      const cleanVol = input.volumeId.replace(/-/g, "");
      await writeFile(
        path.join(byIdDir, `nvme-Amazon_Elastic_Block_Store_${cleanVol}`),
        "",
        "utf8",
      );
      if (input.extraVolumeId !== undefined) {
        const cleanExtra = input.extraVolumeId.replace(/-/g, "");
        await writeFile(
          path.join(byIdDir, `nvme-Amazon_Elastic_Block_Store_${cleanExtra}`),
          "",
          "utf8",
        );
      }

      const toPosix = (p: string) => p.replace(/\\/g, "/");
      const writeBin = async (name: string, body: string) => {
        const p = path.join(binDir, name);
        await writeFile(p, `#!/usr/bin/env bash\n${body}\n`, "utf8");
        await chmod(p, 0o755);
      };

      await writeBin(
        "blkid",
        `echo "blkid $*" >> "${toPosix(logFile)}"\n${input.blkidOut ? `printf '%s\\n' ${JSON.stringify(input.blkidOut)}\n` : ""}exit ${input.blkidRc}`,
      );
      await writeBin(
        "wipefs",
        `echo "wipefs $*" >> "${toPosix(logFile)}"\n${input.wipefsOut ? `printf '%s\\n' ${JSON.stringify(input.wipefsOut)}\n` : ""}exit ${input.wipefsRc}`,
      );
      await writeBin("mkfs.ext4", `echo "mkfs.ext4 $*" >> "${toPosix(logFile)}"\nexit 0`);
      await writeBin("mountpoint", `echo "mountpoint $*" >> "${toPosix(logFile)}"\nexit 1`);
      await writeBin("mount", `echo "mount $*" >> "${toPosix(logFile)}"\nexit 0`);
      await writeBin("resize2fs", `echo "resize2fs $*" >> "${toPosix(logFile)}"\nexit 0`);

      const bashBinDir =
        process.platform === "win32"
          ? toPosix(binDir).replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
          : binDir;
      const script = `set -euo pipefail\nexport PATH="${bashBinDir}:$PATH"\n${renderEc2DbMountScript(
        {
          volumeIdExpr: `"${input.volumeId}"`,
          mountPath: toPosix(mountPath),
        },
      )}\n`;
      const scriptPath = path.join(tmp, "mount.sh");
      await writeFile(scriptPath, script, "utf8");

      let exitCode = 0;
      let stderr = "";
      try {
        await execFileAsync(resolveBashBin(), [toPosix(scriptPath)], {
          env: {
            ...process.env,
            EC2_DB_BY_ID_DIR: toPosix(byIdDir),
            EC2_DB_FSTAB_FILE: toPosix(fstabFile),
            EC2_DB_WAIT_MAX_SECS: "2",
          },
        });
      } catch (err) {
        const e = err as { code?: number; stderr?: string };
        exitCode = typeof e.code === "number" ? e.code : 1;
        stderr = e.stderr ?? "";
      }

      const calls = (await readFile(logFile, "utf8")).split(/\r?\n/).filter((l) => l.trim() !== "");
      const fstab = await readFile(fstabFile, "utf8");
      return {
        exitCode,
        stderr,
        calls,
        fstab,
        expectedDev: `${toPosix(byIdDir)}/nvme-Amazon_Elastic_Block_Store_${cleanVol}`,
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  it("formats a genuinely empty disk (blkid -p rc=2 AND wipefs rc=0 empty), writes by-ID fstab (never UUID), and mounts only the live volume ID", async () => {
    const res = await runMountScriptScenario({
      volumeId: "vol-0123456789abcdef0",
      extraVolumeId: "vol-09999999999999999",
      blkidRc: 2,
      blkidOut: "",
      wipefsRc: 0,
      wipefsOut: "",
    });
    expect(res.exitCode).toBe(0);
    expect(res.calls.some((c) => c.startsWith(`mkfs.ext4 -F ${res.expectedDev}`))).toBe(true);
    expect(res.calls.some((c) => c.includes("vol09999999999999999"))).toBe(false);
    expect(res.fstab).toContain(res.expectedDev);
    expect(res.fstab).not.toMatch(/UUID=|LABEL=|\/dev\/xvdf/i);
    expect(res.calls.some((c) => c.startsWith("mount "))).toBe(true);
    expect(res.calls.some((c) => c.startsWith(`resize2fs ${res.expectedDev}`))).toBe(true);
  });

  it("never formats an existing ext4 volume (blkid -p rc=0 ext4) and mounts it by ID", async () => {
    const res = await runMountScriptScenario({
      volumeId: "vol-0123456789abcdef0",
      blkidRc: 0,
      blkidOut: "ext4",
      wipefsRc: 0,
      wipefsOut: "ext4",
    });
    expect(res.exitCode).toBe(0);
    expect(res.calls.some((c) => c.startsWith("mkfs.ext4"))).toBe(false);
    expect(res.fstab).toContain(res.expectedDev);
    expect(res.calls.some((c) => c.startsWith("mount "))).toBe(true);
  });

  it("L1: refuses to format on blkid read error (rc=4), wipefs error (rc=1), non-ext4 filesystem, or residual disk signature", async () => {
    const blkidErr = await runMountScriptScenario({
      volumeId: "vol-0123456789abcdef0",
      blkidRc: 4,
      blkidOut: "",
      wipefsRc: 0,
      wipefsOut: "",
    });
    expect(blkidErr.exitCode).not.toBe(0);
    expect(blkidErr.calls.some((c) => c.startsWith("mkfs.ext4"))).toBe(false);
    expect(blkidErr.stderr).toContain("Refusing to format");

    const wipefsErr = await runMountScriptScenario({
      volumeId: "vol-0123456789abcdef0",
      blkidRc: 2,
      blkidOut: "",
      wipefsRc: 1,
      wipefsOut: "",
    });
    expect(wipefsErr.exitCode).not.toBe(0);
    expect(wipefsErr.calls.some((c) => c.startsWith("mkfs.ext4"))).toBe(false);

    const xfs = await runMountScriptScenario({
      volumeId: "vol-0123456789abcdef0",
      blkidRc: 0,
      blkidOut: "xfs",
      wipefsRc: 0,
      wipefsOut: "xfs",
    });
    expect(xfs.exitCode).not.toBe(0);
    expect(xfs.calls.some((c) => c.startsWith("mkfs.ext4"))).toBe(false);

    const gpt = await runMountScriptScenario({
      volumeId: "vol-0123456789abcdef0",
      blkidRc: 2,
      blkidOut: "",
      wipefsRc: 0,
      wipefsOut: "gpt",
    });
    expect(gpt.exitCode).not.toBe(0);
    expect(gpt.calls.some((c) => c.startsWith("mkfs.ext4"))).toBe(false);
  });

  it("ebsVolumeByIdPath strips hyphens and never produces UUID or /dev/xvdf", () => {
    expect(ebsVolumeByIdPath("vol-0a1b2c3d4e5f67890")).toBe(
      "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0a1b2c3d4e5f67890",
    );
  });
});

describe("114 Wave 1 — scripts & connector invariants (B2, B3, B4, B5, B6, B7, B8, L2, L5, L6, L7, L9)", () => {
  it("B2 + B3 + B4 + B5 + L6 + R1: password script uses Python 3 SigV4 (no aws CLI), -e NEW_PW (no value in argv), parses under bash -n, stdin sh -s for MySQL/MariaDB, truncates .bootstrap, waits for .initialized", async () => {
    const pgScript = buildEc2DbPasswordScript({
      region: "us-east-1",
      paramName: "/opscrew-db/shop/prod/password",
      user: "app_runtime",
      isPostgres: true,
      isMariaDb: false,
    });
    expect(pgScript).not.toContain("aws ssm get-parameter");
    expect(pgScript).toContain("python3 -");
    expect(pgScript).toContain("export NEW_PW");
    // The password goes into the container by its variable's name, never as a value in argv.
    expect(pgScript).toMatch(/docker exec -i -e NEW_PW [^\n]*'opscrew-db' psql/);
    expect(pgScript).not.toMatch(/-e ["']?NEW_PW=/);
    expect(pgScript).not.toContain('NEW_PW="$NEW_PW"');
    expect(pgScript).toContain(".initialized");
    expect(pgScript).toContain(": > '/var/lib/opscrew-db/.bootstrap'");
    expect(pgScript).not.toContain("rm -f");

    const mariaScript = buildEc2DbPasswordScript({
      region: "us-east-1",
      paramName: "/opscrew-db/shop/prod/password",
      user: "opscrew",
      isPostgres: false,
      isMariaDb: true,
    });
    expect(mariaScript).toContain(
      "docker exec -i -e NEW_PW -e DB_USER 'opscrew-db' sh -s <<'EOSH'",
    );
    expect(mariaScript).toContain("mariadb --protocol=socket -u root");
    expect(mariaScript).not.toContain("'''%s'''");

    // R1: Default script (with embedded Python IMDSv2+SigV4 SSM fetch, no passwordFetchCmd override)
    // must parse cleanly under `bash -n` and use `urllib.parse.urlparse`.
    expect(pgScript).toContain(
      "import datetime, hashlib, hmac, json, os, sys, urllib.parse, urllib.request",
    );
    expect(pgScript).toContain("urllib.parse.urlparse(ssm_url).netloc");
    expect(pgScript).not.toContain("urllib.request.urlparse");
    expect(pgScript).toContain('\nPY\n)"');
    const mysqlScript = buildEc2DbPasswordScript({
      region: "us-east-1",
      paramName: "/opscrew-db/shop/prod/password",
      user: "opscrew",
      isPostgres: false,
      isMariaDb: false,
    });
    const bashBin = resolveBashBin();
    const tmp = await mkdtemp(
      path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "ec2-pw-syntax-"),
    );
    try {
      for (const [label, script] of [
        ["postgres", pgScript],
        ["mysql", mysqlScript],
        ["mariadb", mariaScript],
      ] as const) {
        const scriptFile = path.join(tmp, `${label}.sh`);
        await writeFile(scriptFile, `${script}\n`, "utf8");
        const posixPath =
          process.platform === "win32"
            ? scriptFile
                .replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
                .replace(/\\/g, "/")
            : scriptFile;
        await execFileAsync(bashBin, ["-n", posixPath]);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("B7: a data job on a copy names that copy exactly and never takes the live database", () => {
    const base = { isMariaDb: false, dbName: "app", run: "drill-1", program: "true" } as const;
    for (const engine of ["postgres", "mysql", "mongodb"] as const) {
      expect(() =>
        buildEc2DbDataTaskScript({ ...base, engine, job: "check", targetIsCopy: true }),
      ).toThrow(/exact copy identifier/i);
      const check = buildEc2DbDataTaskScript({
        ...{ ...base, engine, job: "check", copyId: "drill-abc123", targetIsCopy: true },
      });
      expect(check).toContain("label=opscrew-copy=drill-abc123");
      expect(check).toContain('[ -n "$COPY_CTR" ] || fail unreachable');
    }
  });

  it("runs PostgreSQL's jobs with the program it is given, on the live socket and the copy's", () => {
    const program = `echo ${"x".repeat(200_000)}`;
    const base = { engine: "postgres", isMariaDb: false, dbName: "app", run: "restore-1" } as const;
    const copy = buildEc2DbDataTaskScript({
      ...{ ...base, job: "copy", copyId: "restore-xyz", program },
      ...{ way: "in-place", diskBytes: "21474836480" },
    });
    for (const part of [
      "-e DATA_JOB='copy' -e DATA_RUN='restore-1' -e DATA_HOST='/var/run/postgresql'",
      "-e DATA_OWNER_USER='app_owner' -e DATA_APP_USER='app_runtime'",
      "-e DATA_DISK_BYTES='21474836480' -e DATA_WAY='in-place'",
      "SOURCE=/var/lib/postgresql/data/.opscrew-copy/restore-xyz",
      "flock -n 9 || fail other-job",
    ]) {
      expect(copy).toContain(part);
    }
    const packed = /echo ([A-Za-z0-9+/=]+) \| base64 -d \| gunzip/.exec(copy)?.[1] ?? "";
    expect(gunzipSync(Buffer.from(packed, "base64")).toString("utf8")).toBe(program);
    // Reading waits for nobody.
    for (const job of ["look", "check"]) {
      expect(buildEc2DbDataTaskScript({ ...base, job, program })).not.toContain("flock");
    }
    expect(() => buildEc2DbDataTaskScript({ ...base, job: "look" })).toThrow(/update both/);
    // The copy has its socket where the live container sees it, and still no network.
    const started = buildEc2DbCopyStartScript({
      service: "ec2-ebs-postgres",
      containerName: "opscrew-copy-x",
      mountDir: "/mnt/x",
      marks: { "opscrew-copy": "x" },
      socketDir: "/var/lib/opscrew-db/data/.opscrew-copy/x",
    });
    expect(started).toContain("--network none");
    expect(started).toContain("-v '/var/lib/opscrew-db/data/.opscrew-copy/x:/var/run/postgresql'");
  });

  it("every data job is a program bash can read", async () => {
    const bashBin = resolveBashBin();
    for (const [engine, isMariaDb] of [
      ["postgres", false],
      ["mysql", false],
      ["mysql", true],
      ["mongodb", false],
    ] as const) {
      for (const job of ["look", "check", "copy", "finish", "undo"]) {
        const script = buildEc2DbDataTaskScript({
          ...{ engine, isMariaDb, job, dbName: "app", run: "restore-1", program: "true" },
          ...(job === "copy" ? { copyId: "restore-xyz" } : {}),
        });
        const read = spawnSync(bashBin, ["-n"], { input: script, encoding: "utf8" });
        expect(read.stderr, `${engine} ${job}`).toBe("");
        expect(read.status).toBe(0);
      }
    }
  });

  it("L7: sanitizeCopySlug prevents collisions for long copy IDs with the same prefix", () => {
    const a = sanitizeCopySlug(
      "ec2-ebs-i-0123456789abcdef0-vol-0123456789abcdef0-restore-snap-00000001",
    );
    const b = sanitizeCopySlug(
      "ec2-ebs-i-0123456789abcdef0-vol-0123456789abcdef0-restore-snap-00000002",
    );
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(48);
    expect(b.length).toBeLessThanOrEqual(48);
  });

  function makeEc2SsmFake(handlers: {
    readonly freeMemMb?: number | "unreadable";
    readonly snapshotXml?: string;
    readonly finalSnapshotStatus?: "completed" | "error";
    readonly describeVolumeFails?: boolean;
    readonly ssmListFails?: boolean;
    readonly ssmSendInvalidOnce?: boolean;
    readonly copyVolumeXml?: string;
    readonly copyContainersOut?: string;
    readonly engineTag?: string;
    /** What the machine says when it is asked whether a data job runs there. */
    readonly busyOut?: string;
    /** What Data Lifecycle Manager has: its policy, none, or a refusal. */
    readonly dlm?: { readonly state?: string; readonly schedule?: object } | "none" | "refused";
    readonly backupTag?: string;
  }) {
    const calls: Array<{ service: string; action: string; body: string }> = [];
    let ssmInvocations = 0;
    let sendAttempts = 0;
    const redactorLiterals: string[] = [];

    const fetchMock: FetchLike = async (url, init) => {
      const target = String(
        (init?.headers as Record<string, string> | undefined)?.["x-amz-target"] ?? "",
      );
      const body = typeof init?.body === "string" ? init.body : "";
      const u = String(url);

      if (target.startsWith("AmazonSSM.")) {
        const action = target.replace("AmazonSSM.", "");
        calls.push({ service: "ssm", action, body });
        if (action === "PutParameter" || action === "DeleteParameter") {
          return new Response("{}", { status: 200 });
        }
        if (action === "SendCommand") {
          sendAttempts += 1;
          if (handlers.ssmSendInvalidOnce && sendAttempts === 1) {
            return new Response(
              JSON.stringify({ __type: "InvalidInstanceId", message: "not online" }),
              { status: 400 },
            );
          }
          if (handlers.ssmListFails && body.includes("list restore/drill copy containers")) {
            return new Response(
              JSON.stringify({ __type: "InternalServerError", message: "ssm down" }),
              { status: 500 },
            );
          }
          ssmInvocations += 1;
          return new Response(JSON.stringify({ Command: { CommandId: `cmd-${ssmInvocations}` } }), {
            status: 200,
          });
        }
        if (action === "GetCommandInvocation") {
          const lastSend = [...calls].reverse().find((c) => c.action === "SendCommand");
          const sentBody = lastSend?.body ?? "";
          let stdout = "ok";
          let exitCode = 0;
          if (sentBody.includes("free -m")) {
            if (handlers.freeMemMb === "unreadable") {
              stdout = "";
              exitCode = 1;
            } else {
              stdout = String(handlers.freeMemMb ?? 512);
            }
          } else if (sentBody.includes("docker ps -a")) {
            stdout = handlers.copyContainersOut ?? "";
          } else if (sentBody.includes("echo busy")) {
            stdout = handlers.busyOut ?? "";
          } else if (sentBody.includes("opscrew-data")) {
            stdout =
              "opscrew-data count database=app tables=3 rows=42\nopscrew-data done databases=1 tables=3 rows=42\n";
          }
          return new Response(
            JSON.stringify({
              Status: exitCode === 0 ? "Success" : "Failed",
              ResponseCode: exitCode,
              StandardOutputContent: stdout,
              StandardErrorContent: exitCode === 0 ? "" : "command error",
            }),
            { status: 200 },
          );
        }
      }

      if (u.startsWith("https://dlm.us-east-1.amazonaws.com/policies")) {
        calls.push({ service: "dlm", action: `${init?.method} ${u.split(".com")[1]}`, body });
        const { dlm = {} } = handlers;
        if (dlm === "refused") {
          const Message = "User is not authorized to perform: dlm:GetLifecyclePolicies";
          return new Response(JSON.stringify({ Message }), { status: 403 });
        }
        const PolicyId = "policy-0123456789abcdef0";
        if (!u.includes(PolicyId)) {
          const asked = new URL(u).searchParams.get("targetTags");
          const Policies =
            dlm === "none" || asked !== "OpsCrewBackup=shop/prod" ? [] : [{ PolicyId }];
          return new Response(JSON.stringify({ Policies }), { status: 200 });
        }
        const { state = "ENABLED", schedule = {} } = dlm === "none" ? {} : dlm;
        const day = { Interval: 24, IntervalUnit: "HOURS", Times: ["03:00"] };
        const Schedules = [{ CreateRule: day, RetainRule: { Count: 30 }, ...schedule }];
        const TargetTags = [{ Key: "OpsCrewBackup", Value: "shop/prod" }];
        const Policy = { PolicyId, State: state, PolicyDetails: { TargetTags, Schedules } };
        return new Response(JSON.stringify({ Policy }), { status: 200 });
      }

      const params = new URLSearchParams(body);
      const action = params.get("Action") ?? u;
      calls.push({ service: "ec2", action, body });

      if (action === "DescribeVolumes") {
        if (handlers.describeVolumeFails) {
          return new Response(
            `<Response><Errors><Error><Code>InvalidVolume.NotFound</Code><Message>volume unreadable</Message></Error></Errors></Response>`,
            { status: 400 },
          );
        }
        if (
          params.get("Filter.1.Name") === "tag-key" ||
          params.get("Filter.1.Name") === "tag:opscrew-copy"
        ) {
          return new Response(
            handlers.copyVolumeXml ??
              `<DescribeVolumesResponse><volumeSet/></DescribeVolumesResponse>`,
            { status: 200 },
          );
        }
        const volId = params.get("VolumeId.1") ?? "vol-0live1234";
        const engineXml =
          handlers.engineTag === ""
            ? ""
            : `<item><key>OpsCrewDbEngine</key><value>${handlers.engineTag ?? "ec2-ebs-postgres"}</value></item>`;
        return new Response(
          `<DescribeVolumesResponse><volumeSet><item><volumeId>${volId}</volumeId><size>20</size><availabilityZone>us-east-1a</availabilityZone><status>${volId.includes("copy") ? "available" : "in-use"}</status><tagSet><item><key>OpsCrewApp</key><value>shop</value></item><item><key>OpsCrewEnv</key><value>prod</value></item>${handlers.backupTag === "" ? "" : "<item><key>OpsCrewBackup</key><value>shop/prod</value></item>"}${engineXml}</tagSet></item></volumeSet></DescribeVolumesResponse>`,
          { status: 200 },
        );
      }
      if (action === "DescribeInstances") {
        return new Response(
          `<DescribeInstancesResponse><reservationSet><item><instancesSet><item><instanceId>i-0db1234</instanceId><instanceType>t4g.micro</instanceType><instanceState><name>running</name></instanceState><tagSet><item><key>OpsCrewDbHost</key><value>true</value></item></tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
          { status: 200 },
        );
      }
      if (action === "DescribeSnapshots") {
        if (params.get("SnapshotId.1")) {
          const snapId = params.get("SnapshotId.1");
          const status = handlers.finalSnapshotStatus ?? "completed";
          return new Response(
            `<DescribeSnapshotsResponse><snapshotSet><item><snapshotId>${snapId}</snapshotId><status>${status}</status></item></snapshotSet></DescribeSnapshotsResponse>`,
            { status: 200 },
          );
        }
        return new Response(
          handlers.snapshotXml ??
            `<DescribeSnapshotsResponse><snapshotSet><item><snapshotId>snap-0dlm111</snapshotId><status>completed</status><startTime>2026-12-27T03:00:00Z</startTime><volumeSize>20</volumeSize><tagSet><item><key>OpsCrewSnapshot</key><value>dlm</value></item><item><key>OpsCrewApp</key><value>shop</value></item><item><key>OpsCrewEnv</key><value>prod</value></item><item><key>OpsCrewDbEngine</key><value>ec2-ebs-postgres</value></item></tagSet></item></snapshotSet></DescribeSnapshotsResponse>`,
          { status: 200 },
        );
      }
      if (action === "CreateSnapshot") {
        return new Response(
          `<CreateSnapshotResponse><snapshotId>snap-0final999</snapshotId><status>pending</status><startTime>2026-12-27T12:00:00Z</startTime></CreateSnapshotResponse>`,
          { status: 200 },
        );
      }
      if (action === "CreateVolume") {
        return new Response(
          `<CreateVolumeResponse><volumeId>vol-0copy9999</volumeId><status>creating</status></CreateVolumeResponse>`,
          { status: 200 },
        );
      }
      if (
        action === "AttachVolume" ||
        action === "DetachVolume" ||
        action === "DeleteVolume" ||
        action === "DeleteSnapshot" ||
        action === "StopInstances"
      ) {
        return new Response(`<${action}Response/>`, { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const connector = createAwsConnector({
      env,
      fetch: fetchMock,
      redactor: makeRedactor(redactorLiterals),
      sleep: async () => undefined,
      maxPollAttempts: 3,
    });
    return { connector, calls, redactorLiterals };
  }

  it("B3 + L6: setDatabasePassword retries SSM registration, reads OpsCrewDbEngine from volume (MariaDB vs Postgres), and fails if tag missing", async () => {
    const ok = makeEc2SsmFake({ ssmSendInvalidOnce: true, engineTag: "ec2-ebs-mariadb" });
    await ok.connector.setDatabasePassword?.({
      region: "us-east-1",
      instance: "ec2-ebs:i-0db1234:vol-0live1234",
      user: "opscrew",
      password: SYNTHETIC_PW,
    });
    const sendCalls = ok.calls.filter((c) => c.action === "SendCommand");
    expect(sendCalls.length).toBe(2);
    expect(sendCalls[1]?.body).toContain("mariadb --protocol=socket -u root");
    expect(sendCalls[1]?.body).not.toContain(SYNTHETIC_PW);

    const missingTag = makeEc2SsmFake({ engineTag: "" });
    await expect(
      missingTag.connector.setDatabasePassword?.({
        region: "us-east-1",
        instance: "ec2-ebs:i-0db1234:vol-0live1234",
        user: "opscrew",
        password: SYNTHETIC_PW,
      }),
    ).rejects.toThrow(/OpsCrewDbEngine/i);
  });

  it("reads how many daily snapshots AWS keeps from its own schedule, and says so when it can't", async () => {
    const facts = async (o: Parameters<typeof makeEc2SsmFake>[0]) => {
      const { connector, calls } = makeEc2SsmFake(o);
      const found = await connector.readDatabase?.({
        ...{ region: "us-east-1", service: "ec2-ebs-mysql" },
        instance: "ec2-ebs:i-0db1234:vol-0live1234",
      });
      expect(calls.filter((c) => c.service === "dlm" && !c.action.startsWith("GET "))).toEqual([]);
      const { keepsDays, backupsStopped, backupsUnread, dlmPolicyId } = found ?? {};
      return { keepsDays, backupsStopped, backupsUnread, dlmPolicyId };
    };
    const dlmPolicyId = "policy-0123456789abcdef0";
    expect(await facts({})).toEqual({ keepsDays: 30, dlmPolicyId });
    // Turned off or broken, it takes none and deletes none.
    for (const state of ["DISABLED", "ERROR"]) {
      expect(await facts({ dlm: { state } })).toEqual({
        ...{ keepsDays: 30, backupsStopped: true, dlmPolicyId },
      });
    }
    expect(await facts({ dlm: "none" })).toEqual({ keepsDays: 0, backupsStopped: true });
    // No number where there is none to read.
    const refused = await facts({ dlm: "refused" });
    expect(refused.keepsDays).toBeUndefined();
    expect(refused.backupsUnread).toContain("dlm:GetLifecyclePolicies");
    const twice = { CreateRule: { Interval: 12, IntervalUnit: "HOURS" } };
    for (const o of [{ dlm: { schedule: twice } }, { dlm: { schedule: { RetainRule: {} } } }]) {
      expect(await facts(o)).toEqual({
        ...{ dlmPolicyId, backupsUnread: expect.stringContaining("changed in AWS") },
      });
    }
    expect((await facts({ backupTag: "" })).backupsUnread).toContain("opscrew provision");
  });

  it("asks the machine whether a data job still runs there, and starts nothing then", async () => {
    const look = (busyOut?: string) =>
      makeEc2SsmFake(busyOut === undefined ? {} : { busyOut }).connector.runDataTask?.({
        ...{ region: "us-east-1", appName: "shop", environment: "prod", run: "look" },
        task: {
          ...{ mode: "ec2-ebs", instance_id: "i-0db1234", volume_id: "vol-0live1234" },
          ...{ engine: "mysql", service: "ec2-ebs-mysql" },
        },
        variables: { DATA_JOB: "look" },
        password: "",
        lookOnly: true,
      });
    expect(await look()).toEqual({ lines: [] });
    await expect(look("busy\n")).rejects.toThrow(/still runs at AWS, so nothing was started/);
    await expect(look("what?")).rejects.toThrow(/couldn't ask/);
  });

  it("L2: refuses makeDatabaseCopy when free memory is unreadable OR below 384 MiB before creating any volume", async () => {
    for (const freeMemMb of ["unreadable", 128] as const) {
      const { connector, calls } = makeEc2SsmFake({ freeMemMb });
      await expect(
        connector.makeDatabaseCopy?.({
          region: "us-east-1",
          service: "ec2-ebs-postgres",
          instance: "ec2-ebs:i-0db1234:vol-0live1234",
          snapshotId: "snap-0dlm111",
          takenAt: "2026-12-27T03:00:00Z",
          copyId: "copy-low-mem",
          marks: { "opscrew-copy": "copy-low-mem", "opscrew-copy-for": "drill" },
          task: { mode: "ec2-ebs", instance_id: "i-0db1234", volume_id: "vol-0live1234" },
        }),
      ).rejects.toThrow(
        freeMemMb === "unreadable"
          ? /Could not read free memory/i
          : new RegExp(`${EC2_DB_COPY_MIN_FREE_MEMORY_MB} MiB`),
      );
      expect(calls.some((c) => c.action === "CreateVolume")).toBe(false);
    }
  });

  it("L5: listSnapshots strictly filters by volume-id + OpsCrewApp + OpsCrewEnv and stops if instance ID is missing", async () => {
    const { connector, calls } = makeEc2SsmFake({
      snapshotXml: `<DescribeSnapshotsResponse><snapshotSet>
        <item><snapshotId>snap-0mine</snapshotId><status>completed</status><startTime>2026-12-27T03:00:00Z</startTime><volumeSize>20</volumeSize><tagSet><item><key>OpsCrewApp</key><value>shop</value></item><item><key>OpsCrewEnv</key><value>prod</value></item><item><key>OpsCrewSnapshot</key><value>dlm</value></item></tagSet></item>
        <item><snapshotId>snap-0otherapp</snapshotId><status>completed</status><startTime>2026-12-27T04:00:00Z</startTime><volumeSize>20</volumeSize><tagSet><item><key>OpsCrewApp</key><value>other</value></item><item><key>OpsCrewEnv</key><value>prod</value></item></tagSet></item>
      </snapshotSet></DescribeSnapshotsResponse>`,
    });
    const list = await connector.listSnapshots({
      region: "us-east-1",
      identifierPrefix: "ec2-ebs:i-0db1234:vol-0live1234",
      service: "ec2-ebs-postgres",
    });
    expect(list.map((s) => s.id)).toEqual(["snap-0mine"]);
    const descCall = calls.find((c) => c.action === "DescribeSnapshots");
    expect(descCall?.body).toContain("tag%3AOpsCrewApp");
    expect(descCall?.body).toContain("tag%3AOpsCrewEnv");

    await expect(
      connector.listSnapshots({
        region: "us-east-1",
        identifierPrefix: "",
        service: "ec2-ebs-postgres",
      }),
    ).rejects.toThrow(/refusing to list snapshots/i);
  });

  // Data Lifecycle Manager deletes only what it took itself.
  it.each(["postgres", "mysql", "mariadb", "mongodb"])(
    "gives a snapshot taken by hand of %s no end",
    async (engine) => {
      const item = (id: string, kind: string) =>
        `<item><snapshotId>${id}</snapshotId><status>completed</status><startTime>2026-12-27T03:00:00Z</startTime><tagSet><item><key>OpsCrewApp</key><value>shop</value></item><item><key>OpsCrewEnv</key><value>prod</value></item><item><key>OpsCrewSnapshot</key><value>${kind}</value></item></tagSet></item>`;
      const { connector } = makeEc2SsmFake({
        snapshotXml: `<DescribeSnapshotsResponse><snapshotSet>${item("snap-0hand", "manual")}${item("snap-0daily", "dlm")}</snapshotSet></DescribeSnapshotsResponse>`,
      });
      const [hand, daily] = await connector.listSnapshots({
        region: "us-east-1",
        identifierPrefix: "ec2-ebs:i-0db1234:vol-0live1234",
        service: `ec2-ebs-${engine}`,
      });
      expect(hand).toMatchObject({ id: "snap-0hand" });
      expect(hand).not.toHaveProperty("expiresAt");
      expect(hand).not.toHaveProperty("automatic");
      expect(daily).toMatchObject({ id: "snap-0daily", automatic: true });
    },
  );

  it("L7: listDatabaseCopies throws on SSM failure instead of pretending zero copy containers exist", async () => {
    const { connector } = makeEc2SsmFake({ ssmListFails: true });
    await expect(
      connector.listDatabaseCopies?.({
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: "ec2-ebs:i-0db1234:vol-0live1234",
        marks: { "opscrew-copy-for": "drill" },
      }),
    ).rejects.toThrow(/ssm down|500/i);
  });

  it("B6: prepareDatabaseDestroy fails closed if volume cannot be read or final snapshot fails, and waits for completed snapshot otherwise", async () => {
    const volErr = makeEc2SsmFake({ describeVolumeFails: true });
    await expect(
      volErr.connector.prepareDatabaseDestroy?.({
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: "ec2-ebs:i-0db1234:vol-0live1234",
        deleteData: false,
      }),
    ).rejects.toThrow();

    const snapErr = makeEc2SsmFake({ finalSnapshotStatus: "error" });
    await expect(
      snapErr.connector.prepareDatabaseDestroy?.({
        region: "us-east-1",
        service: "ec2-ebs-postgres",
        instance: "ec2-ebs:i-0db1234:vol-0live1234",
        deleteData: false,
      }),
    ).rejects.toThrow(/failed in AWS/i);

    const ok = makeEc2SsmFake({ finalSnapshotStatus: "completed" });
    const res = await ok.connector.prepareDatabaseDestroy?.({
      region: "us-east-1",
      service: "ec2-ebs-postgres",
      instance: "ec2-ebs:i-0db1234:vol-0live1234",
      deleteData: false,
    });
    expect(res?.finalSnapshotId).toBe("snap-0final999");
    expect(res?.stoppedInstanceId).toBe("i-0db1234");
    expect(
      ok.calls.some((c) => c.action === "DescribeSnapshots" && c.body.includes("snap-0final999")),
    ).toBe(true);
  });
});
