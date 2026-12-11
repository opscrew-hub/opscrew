/**
 * The `data-volume` host step (feature 076, plan design 4): a storage server's data on its own
 * volume, or on a folder of a server the user owns.
 *
 * - **A created server:** the volume is found only by the device path its provider module outputs.
 *   It must be a whole, unused disk of the planned size that is not the root disk. It is formatted
 *   as ext4 labelled `opscrew-data` only when `blkid -p` finds nothing on it, never with `-F`;
 *   anything else on it but OpsCrew's own ext4 stops the step. The empty mount point is made
 *   immutable, the volume is mounted there by UUID with `nofail`, and a marker naming the app and
 *   server is written on it. A larger disk than its file system is grown with `resize2fs`.
 * - **A server the user owns:** the user's `dir` is only checked (it exists, every folder up to `/`
 *   is root's and nobody else can write to it, it is a mount point when `mount` is true, and it has
 *   1 GiB free) and marked. Nothing is formatted or mounted.
 */
import { z } from "zod";
import { AppNameSchema, ServerNameSchema } from "./types";

/** Where a created storage server's volume is mounted. */
export const DATA_VOLUME_MOUNT = "/srv/storage";

/** The ext4 label of a volume OpsCrew formatted; the only file system it mounts. */
export const DATA_VOLUME_LABEL = "opscrew-data";

/** The marker file at the top of the volume (or the user's folder). */
export const DATA_VOLUME_MARKER_FILE = ".opscrew-volume";

/** The mount options of the volume's `/etc/fstab` line. */
export const DATA_VOLUME_FSTAB_OPTIONS = "defaults,nofail,x-systemd.device-timeout=30s";

/** One GiB: the planned size is `sizeGb` GiB, and the disk may be off by at most this much. */
export const GIB = 1024 ** 3;

/**
 * How much smaller than its disk the file system may be before the step grows it: `mke2fs` and
 * `resize2fs` leave a short tail unused, and a grow is always at least 1 GB.
 */
export const DATA_VOLUME_GROW_SLACK = 64 * 1024 ** 2;

/** The marker's text: `opscrew-volume 1 <app> <server>`. */
export function dataVolumeMarker(app: string, server: string): string {
  return `opscrew-volume 1 ${app} ${server}`;
}

/** A device path a provider module outputs: a stable `/dev/disk/by-id/` path, never `/dev/sdX`. */
const DevicePathSchema = z
  .string()
  .regex(/^\/dev\/disk\/by-id\/[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/, {
    message: "must be a /dev/disk/by-id/ path such as /dev/disk/by-id/scsi-0HC_Volume_123",
  });

/** An absolute folder on a server the user owns: not `/`, no `.` or `..` segment. */
const DirSchema = z
  .string()
  .regex(/^(\/[A-Za-z0-9._-]{1,255}){1,32}$/, {
    message: "must be an absolute folder such as /mnt/files",
  })
  .refine((dir) => dir.split("/").every((part) => part !== "." && part !== ".."), {
    message: "must not have a . or .. segment",
  });

/**
 * What the step is for: a created server's volume (`devicePath`, `sizeGb`) or a folder of a
 * server the user owns (`dir`, `mount`).
 */
export const DataVolumeInputSchema = z.union([
  z.strictObject({
    app: AppNameSchema,
    server: ServerNameSchema,
    devicePath: DevicePathSchema,
    sizeGb: z.int().min(1).max(1_048_576),
  }),
  z.strictObject({
    app: AppNameSchema,
    server: ServerNameSchema,
    dir: DirSchema,
    mount: z.boolean().optional(),
  }),
]);
export type DataVolumeInput = z.input<typeof DataVolumeInputSchema>;

const markerMatches = (params: { app: string; server: string; marker: string }) =>
  params.marker === dataVolumeMarker(params.app, params.server);

/** The step's parameters, as the plan (and so its hash) holds them. */
export const DataVolumeParamsSchema = z.union([
  z
    .strictObject({
      app: AppNameSchema,
      server: ServerNameSchema,
      devicePath: DevicePathSchema,
      sizeBytes: z
        .int()
        .min(GIB)
        .max(1_048_576 * GIB),
      mountPoint: z.literal(DATA_VOLUME_MOUNT),
      marker: z.string(),
    })
    .refine(markerMatches, { message: "must name the app and server", path: ["marker"] }),
  z
    .strictObject({
      app: AppNameSchema,
      server: ServerNameSchema,
      dir: DirSchema,
      mount: z.boolean(),
      marker: z.string(),
    })
    .refine(markerMatches, { message: "must name the app and server", path: ["marker"] }),
]);
export type DataVolumeParams = z.infer<typeof DataVolumeParamsSchema>;

/** The step's parameters for a checked input. */
export function dataVolumeParams(input: z.infer<typeof DataVolumeInputSchema>): DataVolumeParams {
  const marker = dataVolumeMarker(input.app, input.server);
  if ("dir" in input) {
    return {
      app: input.app,
      server: input.server,
      dir: input.dir,
      mount: input.mount ?? false,
      marker,
    };
  }
  return {
    app: input.app,
    server: input.server,
    devicePath: input.devicePath,
    sizeBytes: input.sizeGb * GIB,
    mountPoint: DATA_VOLUME_MOUNT,
    marker,
  };
}

/**
 * What a read-only inspection of the storage folder found: whether it is a mount point, the
 * marker's first line, the folder's size and use (`df`), and, when mounted, the size of its disk
 * and of an ext4 file system on it. A value it could not read is null.
 */
export const DataVolumeFactsSchema = z.strictObject({
  mounted: z.boolean(),
  marker: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  usedBytes: z.number().int().nonnegative().nullable(),
  diskBytes: z.number().int().nonnegative().nullable(),
  filesystemBytes: z.number().int().nonnegative().nullable(),
});
export type DataVolumeFacts = z.infer<typeof DataVolumeFactsSchema>;
