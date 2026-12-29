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

const ContainerImageEntrySchema = z.strictObject({
  name: z.string().min(1),
  image: z.string().min(1),
});

/**
 * Minimal image-only SSA patch used ONLY during `action === "rollback"` to reclaim
 * `containers[].image` from `opscrew-ci` with `force=true` without ever applying `force=true` to
 * any other manifest field.
 */
export const K8sImageReclaimPatchSchema = z.union([
  z.strictObject({
    apiVersion: z.literal("apps/v1"),
    kind: z.literal("Deployment"),
    metadata: z.strictObject({
      name: z.string().min(1),
      namespace: K8sNamespaceSchema,
    }),
    spec: z.strictObject({
      template: z.strictObject({
        spec: z.strictObject({
          containers: z.array(ContainerImageEntrySchema).min(1),
        }),
      }),
    }),
  }),
  z.strictObject({
    apiVersion: z.literal("batch/v1"),
    kind: z.literal("CronJob"),
    metadata: z.strictObject({
      name: z.string().min(1),
      namespace: K8sNamespaceSchema,
    }),
    spec: z.strictObject({
      jobTemplate: z.strictObject({
        spec: z.strictObject({
          template: z.strictObject({
            spec: z.strictObject({
              containers: z.array(ContainerImageEntrySchema).min(1),
            }),
          }),
        }),
      }),
    }),
  }),
]);
export type K8sImageReclaimPatch = z.infer<typeof K8sImageReclaimPatchSchema>;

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
    imageReclaimPatches: z.array(K8sImageReclaimPatchSchema).optional(),
  })
  .superRefine((plan, ctx) => {
    if (plan.releaseJob !== undefined) {
      if (plan.releaseJob.apiVersion !== "batch/v1" || plan.releaseJob.kind !== "Job") {
        ctx.addIssue({
          code: "custom",
          path: ["releaseJob"],
          message: "releaseJob must be a batch/v1 Job",
        });
      }
      if (plan.releaseJob.metadata.namespace !== plan.namespace) {
        ctx.addIssue({
          code: "custom",
          path: ["releaseJob", "metadata", "namespace"],
          message: `releaseJob must target namespace "${plan.namespace}"`,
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
    if (plan.imageReclaimPatches !== undefined && plan.imageReclaimPatches.length > 0) {
      if (plan.action !== "rollback") {
        ctx.addIssue({
          code: "custom",
          path: ["imageReclaimPatches"],
          message: 'imageReclaimPatches are permitted only when action is "rollback"',
        });
      }
      for (const [index, patch] of plan.imageReclaimPatches.entries()) {
        if (patch.metadata.namespace !== plan.namespace) {
          ctx.addIssue({
            code: "custom",
            path: ["imageReclaimPatches", index, "metadata", "namespace"],
            message: `imageReclaimPatch must target namespace "${plan.namespace}"`,
          });
        }
      }
    }
  });
export type K8sPlan = z.infer<typeof K8sPlanSchema>;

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
