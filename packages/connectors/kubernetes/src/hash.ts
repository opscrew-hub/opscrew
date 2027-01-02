import { createHmac } from "node:crypto";
import { canonicalJson, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import {
  compareResourceKeys,
  K8S_NAMESPACE_PATTERN,
  type K8sResource,
  type K8sResourceRef,
} from "./types";

/** Current `K8sPlan.schemaVersion`. */
export const K8S_PLAN_SCHEMA_VERSION = 1;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
/** How a drill's scratch volume is named, as no database's volume is. */
export const SCRATCH_NAME = /^[a-z0-9-]+-drill-scratch-[0-9a-f]{8}$/;

/** Validates that the local value key is at least 16 random bytes (matching Portainer's `values.ts`). */
export function checkValueKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length < 16) {
    throw new OpsCrewError("INVALID_INPUT", "The value key must be at least 16 bytes.", {
      hint: "Use the key OpsCrew keeps for this project (32 random bytes, readable only by you).",
    });
  }
}

/**
 * Keyed HMAC-SHA-256 fingerprint of a single secret value: `HMAC-SHA256(key, name + "\0" + value)`
 * as lower-case hex (exact match to `packages/connectors/portainer/src/values.ts`).
 */
export function k8sSecretFingerprint(key: Uint8Array, name: string, value: string): string {
  checkValueKey(key);
  return createHmac("sha256", key).update(`${name}\0${value}`, "utf8").digest("hex");
}

/**
 * Keyed HMAC-SHA-256 fingerprints for all keys in a Kubernetes Secret, sorted by key name.
 * Plaintext values never leave memory and never appear in `K8sPlan`.
 */
export function k8sSecretFingerprints(
  key: Uint8Array,
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  checkValueKey(key);
  const out: Record<string, string> = {};
  for (const name of Object.keys(values).sort()) {
    const value = values[name];
    if (typeof value === "string") {
      out[name] = createHmac("sha256", key).update(`${name}\0${value}`, "utf8").digest("hex");
    }
  }
  return out;
}

/**
 * Computes a deterministic keyed aggregate hash over a set of secret value maps for the in-memory
 * `opscrew.dev/secret-hash` pod template annotation (triggers a `RollingUpdate` on rotation
 * without ever writing secret-derived hashes to Git).
 */
export function k8sSecretAggregateHash(
  key: Uint8Array,
  secrets: ReadonlyArray<{
    readonly name: string;
    readonly values: Readonly<Record<string, string>>;
  }>,
): string {
  checkValueKey(key);
  const sorted = [...secrets]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({
      name: entry.name,
      fingerprints: k8sSecretFingerprints(key, entry.values),
    }));
  return sha256Hex(canonicalJson(sorted));
}

// --- Schemas -------------------------------------------------------------------------------------

const K8sNamespaceSchema = z.string().regex(K8S_NAMESPACE_PATTERN, {
  message: "must be a valid DNS-1123 Kubernetes namespace name",
});

export const K8sResourceRefSchema = z
  .strictObject({
    apiVersion: z.string().min(1),
    kind: z.string().min(1),
    name: z.string().min(1),
  })
  .refine((ref) => ref.kind !== "Namespace", {
    message: "OpsCrew never prunes or deletes a Namespace resource",
  })
  .refine((ref) => ref.kind !== "PersistentVolumeClaim", {
    message: "OpsCrew never prunes a database's volume",
  });

export const K8sManifestSchema: z.ZodType<K8sResource> = z
  .object({
    apiVersion: z.string().min(1),
    kind: z.string().min(1),
    metadata: z
      .object({
        name: z.string().min(1),
        namespace: K8sNamespaceSchema.optional(),
      })
      .passthrough(),
  })
  .passthrough()
  .superRefine((manifest, ctx) => {
    if (manifest.kind === "Namespace") {
      ctx.addIssue({
        code: "custom",
        path: ["kind"],
        message: "Namespace resources are not allowed in K8sPlan manifests",
      });
    }
    if (manifest.kind === "Secret") {
      if ("data" in manifest && manifest.data !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["data"],
          message: "Plaintext Secret.data is forbidden in K8sPlan manifests; use plan.secrets",
        });
      }
      if ("stringData" in manifest && manifest.stringData !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["stringData"],
          message:
            "Plaintext Secret.stringData is forbidden in K8sPlan manifests; use plan.secrets",
        });
      }
    }
  }) as unknown as z.ZodType<K8sResource>;

export const K8sPlanSecretSchema = z
  .strictObject({
    name: z.string().min(1),
    type: z.string().min(1),
    labels: z.record(z.string(), z.string()).optional(),
    keys: z.array(z.string().min(1)),
    valueFingerprints: z.record(
      z.string().min(1),
      z.string().regex(SHA256_HEX_RE, {
        message: "must be a keyed HMAC-SHA-256 hex fingerprint",
      }),
    ),
  })
  .superRefine((secret, ctx) => {
    const sortedKeys = [...secret.keys].sort();
    const fpKeys = Object.keys(secret.valueFingerprints).sort();
    if (
      sortedKeys.length !== secret.keys.length ||
      sortedKeys.some((k, i) => k !== secret.keys[i])
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["keys"],
        message: "must be sorted deterministically",
      });
    }
    if (fpKeys.length !== sortedKeys.length || fpKeys.some((k, i) => k !== sortedKeys[i])) {
      ctx.addIssue({
        code: "custom",
        path: ["valueFingerprints"],
        message: "must contain an HMAC-SHA-256 fingerprint for every key in keys (and no extras)",
      });
    }
  });
export type K8sPlanSecret = z.infer<typeof K8sPlanSecretSchema>;

export const K8sPlanActionSchema = z.enum(["apply", "destroy", "rotate", "rollback"]);
export type K8sPlanAction = z.infer<typeof K8sPlanActionSchema>;

/**
 * Canonical Kubernetes mutation plan bound to `k8s-apply` approval via {@link k8sPlanHash}.
 * Unknown keys are refused so the SHA-256 hash covers every field.
 */
export const K8sPlanSchema = z
  .strictObject({
    schemaVersion: z.literal(K8S_PLAN_SCHEMA_VERSION),
    action: K8sPlanActionSchema,
    app: z.string().min(1),
    environment: z.string().min(1),
    clusterServer: z.string().url(),
    clusterCaSha256: z.string().regex(SHA256_HEX_RE, {
      message: "must be a 64-character lower-case hex SHA-256 fingerprint",
    }),
    namespace: K8sNamespaceSchema,
    releaseJob: K8sManifestSchema.optional(),
    manifests: z.array(K8sManifestSchema),
    secrets: z.array(K8sPlanSecretSchema),
    prune: z.array(K8sResourceRefSchema),
    /** The volumes of `manifests` the namespace didn't have: only these may be made, empty. */
    newVolumes: z.array(z.string().min(1)).min(1).optional(),
    /** The databases' volumes a `destroy` with `--delete-data` deletes: exactly these, by `uid`. */
    deleteVolumes: z
      .array(z.strictObject({ name: z.string().min(1), uid: z.string().min(1) }))
      .min(1)
      .optional(),
    /** The scratch volumes of restore drills that no drill of the plan uses any more, by `uid`. */
    deleteScratch: z
      .array(z.strictObject({ name: z.string().regex(SCRATCH_NAME), uid: z.string().min(1) }))
      .min(1)
      .optional(),
    /**
     * With `rotate`: the Job that gives the databases their new passwords before any Secret of
     * theirs is written, and the Secret only it reads, which goes after it.
     */
    passwords: z.strictObject({ job: K8sManifestSchema, secret: K8sPlanSecretSchema }).optional(),
  })
  .superRefine((plan, ctx) => {
    if (plan.passwords !== undefined && plan.action !== "rotate") {
      ctx.addIssue({
        code: "custom",
        path: ["passwords"],
        message: "only a rotation changes a database's passwords",
      });
    }
    if (plan.deleteVolumes !== undefined && plan.action !== "destroy") {
      ctx.addIssue({
        code: "custom",
        path: ["deleteVolumes"],
        message: "only a destroy deletes a database's volume",
      });
    }
    if (plan.deleteScratch !== undefined && !["apply", "destroy"].includes(plan.action)) {
      ctx.addIssue({
        code: "custom",
        path: ["deleteScratch"],
        message: "only an apply or a destroy deletes a drill's scratch volume",
      });
    }
    for (const [name, job] of Object.entries({
      releaseJob: plan.releaseJob,
      passwords: plan.passwords?.job,
    })) {
      if (job === undefined) continue;
      if (job.apiVersion !== "batch/v1" || job.kind !== "Job") {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: `${name} must be a batch/v1 Job`,
        });
      }
      if (job.metadata.namespace !== plan.namespace) {
        ctx.addIssue({
          code: "custom",
          path: [name, "metadata", "namespace"],
          message: `${name} must target namespace "${plan.namespace}"`,
        });
      }
    }
    for (const [index, manifest] of plan.manifests.entries()) {
      if (manifest.metadata.namespace !== plan.namespace) {
        ctx.addIssue({
          code: "custom",
          path: ["manifests", index, "metadata", "namespace"],
          message: `manifest must target namespace "${plan.namespace}"`,
        });
      }
    }
  });
export type K8sPlan = z.infer<typeof K8sPlanSchema>;

/** Whether `plan` deletes something, so that its approval takes a typed name too. */
export const deletesAnything = ({
  action,
  prune,
  deleteScratch,
}: Pick<K8sPlan, "action" | "prune" | "deleteScratch">): boolean =>
  action === "destroy" || prune.length > 0 || deleteScratch !== undefined;

/** Validates a `K8sPlan` or throws `OpsCrewError("INVALID_INPUT", ...)`. */
export function parseK8sPlan(plan: unknown): K8sPlan {
  const parsed = K8sPlanSchema.safeParse(plan);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid K8sPlan (${zodIssues(parsed.error)}).`, {
      hint: "Generate a fresh Kubernetes plan and approve it by its SHA-256 hash.",
    });
  }
  return parsed.data;
}

/**
 * Computes the canonical SHA-256 hash (64 lower-case hex characters) of a validated {@link K8sPlan}.
 * This is the exact digest bound by `k8s-apply` approvals (Constitution Principle I, ADR 0046).
 */
export function k8sPlanHash(plan: K8sPlan): string {
  const valid = parseK8sPlan(plan);
  return sha256Hex(canonicalJson(valid));
}

/** Deterministically sorts manifests by `(apiVersion, kind, metadata.name)`. */
export function sortManifests(manifests: readonly K8sResource[]): K8sResource[] {
  return [...manifests].sort((a, b) =>
    compareResourceKeys(
      { apiVersion: a.apiVersion, kind: a.kind, name: a.metadata.name },
      { apiVersion: b.apiVersion, kind: b.kind, name: b.metadata.name },
    ),
  );
}

/** Deterministically sorts resource references by `(apiVersion, kind, name)`. */
export function sortResourceRefs(refs: readonly K8sResourceRef[]): K8sResourceRef[] {
  return [...refs].sort(compareResourceKeys);
}
