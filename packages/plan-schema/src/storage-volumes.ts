/**
 * `storage.volumes` (feature 069): multiple named persistent storage volumes per app, their
 * collision-free Compose volume keys, overlap/nesting checks, and helper readers.
 */
import { posix } from "node:path";
import { z } from "zod";
import { cleanStorageDir, StorageDirSchema } from "./enums";

/** Maximum number of named persistent storage volumes one app may declare. */
export const MAX_STORAGE_VOLUMES = 16;

/** Volume names reserved for OpsCrew's single-folder fields (`storage.sqlite` and `storage.files`). */
export const RESERVED_STORAGE_VOLUME_NAMES: ReadonlySet<string> = new Set(["sqlite", "files"]);

/**
 * Name of a declared persistent volume (`storage.volumes[].name`): 1–31 lower-case letters,
 * digits or hyphens starting with a letter, refusing `sqlite` and `files`.
 */
export const StorageVolumeNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,30}$/, {
    message:
      "must be 1–31 lower-case letters, digits or hyphens, starting with a letter (such as `vmail` or `uploads`)",
  })
  .refine((name) => !RESERVED_STORAGE_VOLUME_NAMES.has(name), {
    message:
      'names "sqlite" and "files" are reserved for storage.sqlite and storage.files; choose another volume name',
  });

/** How a snapshot copies a volume's folder (`storage.volumes[].snapshot`, #617). */
export const STORAGE_VOLUME_SNAPSHOTS = ["live", "stopped", "none"] as const;
export type StorageVolumeSnapshot = (typeof STORAGE_VOLUME_SNAPSHOTS)[number];

/** The app's one kept folder (`storage.files`): its volume is always `files`, whatever `snapshot` says. */
export const StorageFilesSchema = z.strictObject({
  dir: StorageDirSchema,
  snapshot: z
    .enum(STORAGE_VOLUME_SNAPSHOTS)
    .optional()
    .describe(
      'How a snapshot copies the folder. "live": while the app runs, the default everywhere but on your own Docker Swarm, where the app stops for the copy unless this says "live". "stopped": the app, its workers and its cron stop for the copy and start again, as a database\'s files need; the app isn\'t reachable meanwhile. "none": never copied, so a restore leaves it as it is and a restore drill starts with an empty one.',
    ),
});

/**
 * One named persistent storage volume (`storage.volumes[]`, FR-6901).
 */
export const StorageVolumeSchema = z
  .strictObject({
    name: StorageVolumeNameSchema.describe(
      "Unique volume slug (1–31 lower-case letters, digits or hyphens, starting with a letter; not `sqlite` or `files`).",
    ),
    dir: StorageDirSchema.describe(
      "Folder kept across deploys, relative to the app or (with own-dockerfile) an absolute folder in the image.",
    ),
    purpose: z
      .string()
      .trim()
      .min(1, { message: "must not be empty when given" })
      .max(160, { message: "must be at most 160 characters" })
      .regex(/^[^\r\n\0]*$/, { message: "must be a single line" })
      .optional()
      .describe(
        "Short plain-text description of what the volume stores (for plans, status and snapshots).",
      ),
    snapshot: z
      .enum(STORAGE_VOLUME_SNAPSHOTS)
      .optional()
      .describe(
        'How a snapshot copies the folder. "live" (the default): while the app runs. "stopped": the app and every companion that mounts it stop for the copy and start again, as a database\'s files need; the app isn\'t reachable meanwhile. "none": never copied, so a restore leaves it as it is and a restore drill starts with an empty one.',
      ),
  })
  .superRefine((entry, ctx) => {
    if (cleanStorageDir(entry.dir) === ".") {
      ctx.addIssue({
        code: "custom",
        path: ["dir"],
        message:
          "must be a folder inside the app, not the app's folder itself: a deploy replaces the app's files; name the folder the app writes to, for example data",
      });
    }
  });
export type StorageVolume = z.output<typeof StorageVolumeSchema>;

/** Resolves a normalized storage dir for overlap checks, resolving relative paths against `workdir` when given. */
function resolveForOverlap(
  cleanDir: string,
  workdir?: string,
): { readonly abs: boolean; readonly path: string } {
  if (cleanDir.startsWith("/")) return { abs: true, path: cleanDir };
  if (workdir !== undefined) {
    return { abs: true, path: cleanStorageDir(posix.join(workdir, cleanDir)) };
  }
  return { abs: false, path: cleanDir };
}

/**
 * True when two storage paths denote the same directory or one is nested inside the other.
 * Without `workdir`, relative paths are compared only to relative paths and absolute paths only
 * to absolute paths. With `workdir`, relative paths are resolved against `workdir` first.
 */
export function storageDirsOverlap(a: string, b: string, workdir?: string): boolean {
  const cleanWorkdir = workdir === undefined ? undefined : cleanStorageDir(workdir);
  const ra = resolveForOverlap(cleanStorageDir(a), cleanWorkdir);
  const rb = resolveForOverlap(cleanStorageDir(b), cleanWorkdir);
  if (ra.abs !== rb.abs) return false;
  return (
    ra.path === rb.path || ra.path.startsWith(`${rb.path}/`) || rb.path.startsWith(`${ra.path}/`)
  );
}

/**
 * Named persistent storage volumes declared on `storage.volumes` (1–16 entries, unique `name`,
 * unique normalized `dir`, and no nested/overlapping paths).
 */
export const StorageVolumesSchema = z
  .array(StorageVolumeSchema)
  .min(1, { message: "must list at least one volume, or leave volumes out" })
  .max(MAX_STORAGE_VOLUMES, {
    message: `supports at most ${MAX_STORAGE_VOLUMES} volumes per app`,
  })
  .superRefine((volumes, ctx) => {
    const seenNames = new Set<string>();
    const seenDirs: { name: string; clean: string }[] = [];
    for (let i = 0; i < volumes.length; i += 1) {
      const entry = volumes[i] as StorageVolume;
      if (seenNames.has(entry.name)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "name"],
          message: `duplicate volume name "${entry.name}"; give each volume a name of its own`,
        });
      } else {
        seenNames.add(entry.name);
      }

      const clean = cleanStorageDir(entry.dir);
      if (clean === ".") continue;
      for (const prev of seenDirs) {
        if (clean === prev.clean) {
          ctx.addIssue({
            code: "custom",
            path: [i, "dir"],
            message: `duplicate storage folder "${clean}" (already used by volume "${prev.name}"); each volume must mount its own folder`,
          });
          break;
        }
        if (storageDirsOverlap(clean, prev.clean)) {
          ctx.addIssue({
            code: "custom",
            path: [i, "dir"],
            message: `overlaps with volume "${prev.name}" (${prev.clean}): persistent volumes cannot be nested inside each other; give each volume a separate folder`,
          });
          break;
        }
      }
      seenDirs.push({ name: entry.name, clean });
    }
  })
  .describe("Named persistent storage volumes kept across deploys (1–16 entries).");

/** Returns the plan's declared persistent storage volumes, or an empty array when none are declared. */
export function storageVolumesOf(plan: {
  readonly storage?: { readonly volumes?: readonly StorageVolume[] | undefined } | undefined;
}): readonly StorageVolume[] {
  return plan.storage?.volumes ?? [];
}

/** How a snapshot copies `volume`'s folder: its `snapshot`, or `live`. */
export function storageVolumeSnapshotOf(volume: {
  readonly snapshot?: StorageVolumeSnapshot | undefined;
}): StorageVolumeSnapshot {
  return volume.snapshot ?? "live";
}

/** The plan's volumes that a snapshot copies in the way `how`, in the plan's order. */
export function storageVolumesCopied(
  plan: Parameters<typeof storageVolumesOf>[0],
  how: StorageVolumeSnapshot,
): readonly StorageVolume[] {
  return storageVolumesOf(plan).filter((volume) => storageVolumeSnapshotOf(volume) === how);
}

/** One of the app's own folders, as a snapshot copies it. */
export interface SnapshotFolder {
  /** What the plan and the messages call it: `sqlite`, `files`, or the volume's name. */
  readonly name: string;
  /** Its part of a snapshot, as `--only` and `--skip` name it: `files`, `vol_<name>`. */
  readonly part: string;
  /** The plan's field that says how it is copied; absent where the target's default decides. */
  readonly field?: "storage.files.snapshot" | "storage.volumes[].snapshot";
}

/** What {@link snapshotFolders} reads of a plan. */
interface FoldersPlan {
  readonly target: { readonly provider: string; readonly swarm?: boolean | undefined };
  readonly storage?:
    | {
        readonly sqlite?: unknown;
        readonly files?: z.output<typeof StorageFilesSchema> | undefined;
        readonly volumes?: readonly StorageVolume[] | undefined;
      }
    | undefined;
}

/**
 * How a snapshot copies the app's SQLite folder, and its kept folder without `storage.files.snapshot`:
 * while the app runs, except on the user's own Docker Swarm, which stops the app (FR-11310).
 */
export function appFolderSnapshotOf(plan: Pick<FoldersPlan, "target">): StorageVolumeSnapshot {
  return plan.target.provider === "own" && plan.target.swarm === true ? "stopped" : "live";
}

/** How a snapshot copies the app's kept folder: `storage.files.snapshot`, or the target's default. */
export function storageFilesSnapshotOf(plan: FoldersPlan): StorageVolumeSnapshot {
  return plan.storage?.files?.snapshot ?? appFolderSnapshotOf(plan);
}

/**
 * The app's folders that a snapshot copies in the way `how`: SQLite's, the kept folder
 * (`storage.files`) and those of `storage.volumes`, in this order.
 */
export function snapshotFolders(plan: FoldersPlan, how: StorageVolumeSnapshot): SnapshotFolder[] {
  const { sqlite, files } = plan.storage ?? {};
  return [
    ...(sqlite !== undefined && appFolderSnapshotOf(plan) === how
      ? [{ name: "sqlite", part: "sqlite" }]
      : []),
    ...(files !== undefined && storageFilesSnapshotOf(plan) === how
      ? [
          {
            name: "files",
            part: "files",
            ...(files.snapshot === undefined ? {} : { field: "storage.files.snapshot" as const }),
          },
        ]
      : []),
    ...storageVolumesCopied(plan, how).map(({ name }) => ({
      name,
      part: storageVolumeKey(name),
      field: "storage.volumes[].snapshot" as const,
    })),
  ];
}

/**
 * True when the plan declares any local persistent storage on the server's disk
 * (`storage.sqlite`, `storage.files`, or at least one `storage.volumes` entry).
 */
export function hasLocalStorage(plan: {
  readonly storage?:
    | {
        readonly sqlite?: unknown;
        readonly files?: unknown;
        readonly volumes?: readonly StorageVolume[] | undefined;
      }
    | undefined;
}): boolean {
  return (
    plan.storage?.sqlite !== undefined ||
    plan.storage?.files !== undefined ||
    storageVolumesOf(plan).length > 0
  );
}

/**
 * Collision-free Docker Compose / Portainer volume key for a named `storage.volumes` entry
 * (for example `vmail` -> `vol_vmail`, `app-data` -> `vol_app_data`). Always prefixed with `vol_`
 * so it can never collide with backing service volumes (`db_data`, `redis_data`), `sqlite`,
 * `files`, or proxy volumes.
 */
export function storageVolumeKey(name: string): string {
  return `vol_${name.replaceAll("-", "_")}`;
}

/**
 * Checks cross-field overlaps between `storage.volumes` and `storage.sqlite` / `storage.files` in
 * `DeclaredAppSchema` (where `workdir` is not yet known).
 */
export function checkDeclaredStorageOverlap(
  storage:
    | {
        readonly sqlite?: { readonly dir: string } | undefined;
        readonly files?: { readonly dir: string } | undefined;
        readonly volumes?: readonly StorageVolume[] | undefined;
      }
    | undefined,
  ctx: z.RefinementCtx,
): void {
  const volumes = storage?.volumes;
  if (volumes === undefined || volumes.length === 0) return;
  const sqlite = storage?.sqlite === undefined ? undefined : cleanStorageDir(storage.sqlite.dir);
  const files = storage?.files === undefined ? undefined : cleanStorageDir(storage.files.dir);
  for (let i = 0; i < volumes.length; i += 1) {
    const entry = volumes[i] as StorageVolume;
    const dir = cleanStorageDir(entry.dir);
    if (dir === ".") continue;
    if (sqlite !== undefined && storageDirsOverlap(dir, sqlite)) {
      ctx.addIssue({
        code: "custom",
        path: ["storage", "volumes", i, "dir"],
        message: `must be apart from SQLite's folder (storage.sqlite.dir ${sqlite}): each is its own volume; keep the database in a folder of its own`,
      });
    } else if (files !== undefined && storageDirsOverlap(dir, files)) {
      ctx.addIssue({
        code: "custom",
        path: ["storage", "volumes", i, "dir"],
        message: `must be apart from the kept folder (storage.files.dir ${files}): each is its own volume; give each volume a separate folder`,
      });
    }
  }
}
