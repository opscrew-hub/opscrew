/**
 * The `storage` host step (feature 076, plan designs 5 and 7): a storage server's SFTP login for
 * its app (kind `sftp-links`) and its storage edge (both kinds).
 *
 * - **Only on the marked volume:** nothing is made unless the storage folder carries the marker
 *   the `data-volume` step wrote for this app and server.
 * - **One app per storage server:** the step records its app in {@link STORAGE_OWNER_FILE} before
 *   it makes anything, and refuses a server whose record names another app, or whose SFTP user or
 *   edge folder is there without a record naming this app.
 * - **`sftp-links`:** the group {@link STORAGE_GROUP} with the planned gid; the user
 *   {@link STORAGE_SFTP_USER} (in that group, no password, no shell, home `/`), chrooted to
 *   `<root>/<app>` and starting in its `files` folder; its one key in a root-owned file outside
 *   the chroot, limited to the private network's range; its settings in a drop-in of their own,
 *   checked with `sshd -t` and applied under the automatic undo.
 * - **`s3`:** the group, and Garage's folder `<root>/<app>/garage`; no SFTP user.
 * - **The edge:** the files `renderStorageEdge` renders, in {@link STORAGE_EDGE_DIR}, its keys
 *   folder for the deploy user (sftp-links) or the external network (s3), then Docker Compose,
 *   then a check that Caddy answers.
 */
import { z } from "zod";
import { OPSCREW_DIR } from "./constants";
import { canonicalIpv4Cidr } from "./ip-parse";
import {
  AddonFileNameSchema,
  AppNameSchema,
  ComposeTextSchema,
  HostnameSchema,
  ServerNameSchema,
} from "./types";

/** The group whose files Caddy reads: the SFTP user's primary group. */
export const STORAGE_GROUP = "opscrew-storage";

/** The app's SFTP login on its storage server (one app per storage server). */
export const STORAGE_SFTP_USER = "opscrew-sftp";

/** The storage edge's Compose project folder (on the root disk). */
export const STORAGE_EDGE_DIR = "/srv/storage-edge";

/**
 * The storage edge's Compose project, and the external Docker network of kind `s3` on which Caddy
 * reaches Garage: the names `renderStorageEdge` gives them (iac-templates' `STORAGE_EDGE_PROJECT`
 * and `STORAGE_EDGE_NETWORK`).
 */
export const STORAGE_EDGE_PROJECT = "opscrew-storage";
export const STORAGE_EDGE_NETWORK = "opscrew-storage";

/** The SFTP login's sshd drop-in, read after OpsCrew's `10-opscrew.conf`. */
export const STORAGE_DROP_IN = "/etc/ssh/sshd_config.d/20-opscrew-storage.conf";

/**
 * The SFTP user's key file: root's, outside the chroot. sshd opens it as the SFTP user, so it is
 * under `/etc/ssh`, not `/etc/opscrew` (root-only: the Docker test shows the login refused there).
 */
export const STORAGE_KEYS_FILE = "/etc/ssh/opscrew-storage/authorized_keys";

/** The record naming the app whose storage server this is (root-only). */
export const STORAGE_OWNER_FILE = `${OPSCREW_DIR}/storage.owner`;

/**
 * The SFTP requests the SFTP user may not make (`sftp-server -P`), as `sftp-server -Q requests`
 * names them in the pinned test image: `symlink`, and `hardlink` (the `hardlink@openssh.com`
 * extension). The Docker test reads the list again and checks both are refused.
 */
export const SFTP_DENIED_REQUESTS = "symlink,hardlink";

/** The SFTP user's forced command: in-process SFTP, starting in `/files`, new files 0640. */
export const SFTP_FORCE_COMMAND = `internal-sftp -d /files -u 0027 -P ${SFTP_DENIED_REQUESTS}`;

/** The drop-in's text: the SFTP user chrooted to `<root>/<app>`, key-only, nothing but SFTP. */
export function storageSftpDropIn(root: string, app: string): string {
  return [
    `# Managed by OpsCrew: the storage server's SFTP login for ${app}. \`opscrew provision\` rewrites it.`,
    `Match User ${STORAGE_SFTP_USER}`,
    `    ChrootDirectory ${root}/${app}`,
    `    ForceCommand ${SFTP_FORCE_COMMAND}`,
    `    AuthorizedKeysFile ${STORAGE_KEYS_FILE}`,
    "    AuthenticationMethods publickey",
    "    PasswordAuthentication no",
    "    AllowTcpForwarding no",
    "    X11Forwarding no",
    "    PermitTTY no",
    // The key's `restrict` doesn't cover tunnel devices: an own server's `PermitTunnel yes` would.
    "    PermitTunnel no",
    "",
  ].join("\n");
}

/** The SFTP user's key line: no forwarding, no terminal, and only from the private network. */
export function storageKeyLine(networkRange: string, publicKey: string): string {
  return `restrict,from="${networkRange}" ${publicKey}`;
}

/** The storage folder: absolute, not `/`, without a `.` or `..` segment. */
export const StorageRootSchema = z
  .string()
  .regex(/^(\/[A-Za-z0-9._-]{1,255}){1,32}$/, {
    message: "must be an absolute folder such as /srv/storage",
  })
  .refine((dir) => dir.split("/").every((part) => part !== "." && part !== ".."), {
    message: "must not have a . or .. segment",
  });

/** The private network's range in its canonical form, such as `10.200.4.0/24`. */
const NetworkRangeSchema = z
  .string()
  .refine((text) => text.includes("/") && canonicalIpv4Cidr(text) === text, {
    message: "must be the private network's range such as 10.200.4.0/24",
  });

/** The app's SFTP public key, as OpsCrew makes it: Ed25519, without a comment. */
const SftpPublicKeySchema = z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,3}$/, {
  message: "must be the app's SFTP public key (ssh-ed25519 …) without a comment",
});

/** A key line {@link storageKeyLine} makes. */
export const StorageKeyLineSchema = z
  .string()
  .regex(/^restrict,from="([0-9./]+)" ssh-ed25519 [A-Za-z0-9+/]+={0,3}$/, {
    message: 'must be restrict,from="<range>" ssh-ed25519 …',
  })
  .refine(
    (line) => NetworkRangeSchema.safeParse(/^restrict,from="([0-9./]+)"/.exec(line)?.[1]).success,
    { message: "must name the private network's range" },
  );

/**
 * The folder in {@link STORAGE_EDGE_DIR} the step makes for the deploy user before the edge
 * starts: the verifier reads `links.keys` there, and the deploy login writes it.
 */
export const STORAGE_KEYS_FOLDER = "keys";

/**
 * The storage edge's files as `renderStorageEdge` renders them: names at the top of
 * {@link STORAGE_EDGE_DIR}, each once and never the keys folder's, `compose.yaml` among them.
 */
const EdgeFilesSchema = z
  .array(
    z.strictObject({
      path: AddonFileNameSchema,
      content: ComposeTextSchema,
    }),
  )
  .superRefine((files, ctx) => {
    const paths = files.map((file) => file.path);
    if (new Set(paths).size !== paths.length) {
      ctx.addIssue({ code: "custom", message: "must name each file once" });
    }
    if (paths.includes(STORAGE_KEYS_FOLDER)) {
      ctx.addIssue({ code: "custom", message: `must not name the ${STORAGE_KEYS_FOLDER} folder` });
    }
    if (!paths.includes("compose.yaml")) {
      ctx.addIssue({ code: "custom", message: "must include compose.yaml" });
    }
  });

const InputBase = {
  app: AppNameSchema,
  server: ServerNameSchema,
  /** The storage folder: `/srv/storage` on a created server, the user's `dir` on their own. */
  root: StorageRootSchema,
  hostname: HostnameSchema,
  files: EdgeFilesSchema,
};

/**
 * What the step is for: the storage server's kind, app and server, its storage folder, its
 * hostname and the edge's files; for `sftp-links` also the private network's range and the app's
 * SFTP public key.
 */
export const StorageInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("sftp-links"),
    ...InputBase,
    networkRange: NetworkRangeSchema,
    publicKey: SftpPublicKeySchema,
    /** Optional second key accepted alongside `publicKey` during `storage-sftp` key rotation. */
    previousPublicKey: SftpPublicKeySchema.optional(),
  }),
  z.strictObject({ kind: z.literal("s3"), ...InputBase }),
]);
export type StorageInput = z.input<typeof StorageInputSchema>;

const ParamsBase = {
  app: AppNameSchema,
  server: ServerNameSchema,
  root: StorageRootSchema,
  hostname: HostnameSchema,
  gid: z.int().min(1).max(65534),
};

/**
 * The step's parameters, as the plan (and so its hash) holds them, besides the edge's files
 * (`file:<path>`): for `sftp-links` the drop-in's text and the key line too.
 */
export const StorageParamsSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("sftp-links"),
      ...ParamsBase,
      dropIn: z.string(),
      keyLine: StorageKeyLineSchema,
      previousKeyLine: StorageKeyLineSchema.optional(),
    })
    .refine((p) => p.dropIn === storageSftpDropIn(p.root, p.app), {
      message: "must be the SFTP drop-in for the storage folder and app",
      path: ["dropIn"],
    }),
  z.object({ kind: z.literal("s3"), ...ParamsBase }),
]);
export type StorageParams = z.infer<typeof StorageParamsSchema>;

/**
 * What a read-only inspection of a storage server found:
 * - `owner`: the app {@link STORAGE_OWNER_FILE} names, null without one;
 * - `user`, `edge`: whether the SFTP user and {@link STORAGE_EDGE_DIR} are there;
 * - `group`: {@link STORAGE_GROUP}'s gid when it `exists`, else a free system gid; null when there
 *   is neither;
 * - `deploy`: the deploy user's uid and gid (the verifier runs as it), null without one;
 * - `allowUsers`, `allowGroups`: sshd's settings that could keep the SFTP user out.
 */
export const StorageFactsSchema = z.strictObject({
  owner: z.string().nullable(),
  user: z.boolean(),
  edge: z.boolean(),
  group: z.strictObject({ gid: z.int().min(1).max(65534), exists: z.boolean() }).nullable(),
  deploy: z.strictObject({ uid: z.int().nonnegative(), gid: z.int().nonnegative() }).nullable(),
  allowUsers: z.array(z.string()),
  allowGroups: z.array(z.string()),
});
export type StorageFacts = z.infer<typeof StorageFactsSchema>;
