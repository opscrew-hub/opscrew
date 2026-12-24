/**
 * Where an encrypted app's data is on its server: in the encrypted volume, still unencrypted on the
 * server's disk because the move into the volume was refused, failed or never offered, or, after an
 * interrupted move, whole in one place and half or older in the other.
 */
import {
  aboutSize,
  type CryptMoveInventory,
  type CryptMoveItem,
  type CryptMovePlan,
  cryptMountPoint,
  type StaleCopy,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { formatUtc } from "@opscrew/secops";

/** A folder or volume that holds data, with its size when it was read. */
export interface DataCopy {
  path: string;
  bytes?: number;
  /** When its newest file was written, in seconds since 1970. */
  newest?: number;
  /** An interrupted move left it: half of a copy, or the older of two. */
  why?: StaleCopy["why"];
}

const APPS = "/srv/apps";
const DATA = "/srv/data";

/** Where `opscrew provision`'s messages set a copy aside. Its time makes the name a new one. */
const ASIDE = "before-move-$(date +%s)";

/** What an inventory says of the data itself; a caller may know no more than this. */
type Copies = Pick<CryptMoveInventory, "items" | "snapshotsBytes" | "filled"> &
  Partial<Pick<CryptMoveInventory, "stale" | "newest">>;

/** The data folders and volumes of `inventory` that hold the app's data. */
function filledItems(inventory: Copies): CryptMoveItem[] {
  return inventory.items.filter(({ sourcePath }) => inventory.filled.includes(sourcePath));
}

/** The snapshots' folder of `inventory`, when it holds any. */
function filledSnapshots(inventory: Copies): DataCopy[] {
  const isItem = (path: string) => inventory.items.some(({ sourcePath }) => sourcePath === path);
  return inventory.filled
    .filter((path) => !isItem(path))
    .map((path) => ({ path, bytes: inventory.snapshotsBytes }));
}

const itemCopy = ({ sourcePath, bytes }: CryptMoveItem): DataCopy => ({ path: sourcePath, bytes });

/** Everything of `inventory` that holds the app's data. An empty folder is none. */
export function dataCopies(inventory: Copies): DataCopy[] {
  return [...filledItems(inventory).map(itemCopy), ...filledSnapshots(inventory)];
}

/** What an interrupted move left beside the app's data. */
export function staleCopies(inventory: Copies): DataCopy[] {
  return (inventory.stale ?? []).map(({ path, why }) => {
    const item = inventory.items.find(({ sourcePath }) => sourcePath === path);
    return { path, ...(item === undefined ? {} : { bytes: item.bytes }), why };
  });
}

/** `<path> (about <size>, last written <time>), …`. */
export function copiesText(copies: readonly DataCopy[]): string {
  return copies
    .map(({ path, bytes, newest, why }) => {
      const facts = [
        ...(bytes === undefined ? [] : [aboutSize(bytes)]),
        ...(newest === undefined
          ? []
          : [`last written ${formatUtc(new Date(newest * 1000).toISOString())}`]),
        ...(why === undefined ? [] : [why === "old" ? "an older copy" : "an incomplete copy"]),
      ];
      return facts.length === 0 ? path : `${path} (${facts.join(", ")})`;
    })
    .join(", ");
}

const inImage = (mount: string, entrypoint: string, rest: string) =>
  `  docker run --rm -v ${mount} --entrypoint ${entrypoint} ${IMAGES.caddy.ref} ${rest}`;

/** Sets what the volume holds of `folders` aside in the volume. */
function setEncryptedAside(app: string, folders: readonly string[]): string {
  const moves = folders.map((name) => `mv /e/${name} $d/`).join(" && ");
  return inImage(`${cryptMountPoint(app)}:/e`, "sh", `-c 'd=/e/${ASIDE}; mkdir $d && ${moves}'`);
}

/** Sets the app's data on the server's disk aside, beside its folder. */
function setPlainAside(app: string, items: readonly CryptMoveItem[], snapshots: boolean): string[] {
  const folders = items.filter(({ kind }) => kind === "data");
  const target = `d=/d/${app}.${ASIDE}`;
  return [
    ...(folders.length === 0
      ? []
      : [
          inImage(
            `${DATA}:/d`,
            "sh",
            `-c '${target}; mkdir $d && ${folders.map(({ name }) => `mv /d/${app}/${name} $d/`).join(" && ")}'`,
          ),
        ]),
    ...items
      .flatMap(({ kind, dockerVolume }) => (kind === "volume" ? (dockerVolume ?? []) : []))
      .map((volume) =>
        inImage(
          `${volume}:/v -v ${DATA}:/d`,
          "sh",
          `-c '${target}-${volume}; mkdir $d && cp -a /v/. $d/ && find /v -mindepth 1 -delete'`,
        ),
      ),
    ...(snapshots
      ? [inImage(`${APPS}/${app}:/a`, "sh", `-c 'mv /a/.snapshots /a/.snapshots.${ASIDE}'`)]
      : []),
  ];
}

const stopApp = (app: string) => `  docker compose --project-directory ${APPS}/${app} stop`;

/** What {@link requireOneCopy} compares. */
export interface OneCopyInput {
  app: string;
  command: string;
  /** What is on the server's disk, and what is in the encrypted volume. */
  plain: Copies;
  inside: Copies;
  /** Encryption is being turned off: the data moves out of the volume, which then goes. */
  turningOff?: boolean;
}

/**
 * Stops when the unencrypted folders and the encrypted volume both hold the app's data (`plain`,
 * `inside`) and no interrupted move says which one counts: a move would copy over one of them. The
 * app may have started empty in one place (a deploy after a refused move) and written there since,
 * so only the user can say. The message names both, with the time each was last written, and gives
 * the commands for either, which delete nothing on the way back to the older data. Snapshots are
 * compared apart: those left on the disk can still be moved beside an app whose data is in the
 * volume. It stops too when the only copy left is half of one.
 * @throws OpsCrewError `PHASE_PRECONDITION`
 */
export function requireOneCopy(input: OneCopyInput): void {
  const { app, command, plain, inside } = input;
  requireWholeCopy(input);
  const data = [filledItems(plain), filledItems(inside)] as const;
  const snapshots = [filledSnapshots(plain), filledSnapshots(inside)] as const;
  const bothData = data.every((items) => items.length > 0);
  const bothSnapshots = snapshots.every((copies) => copies.length > 0);
  if (!bothData && !bothSnapshots) return;
  const named = (side: 0 | 1) => {
    const { newest } = side === 0 ? plain : inside;
    return copiesText(
      [
        ...(bothData ? data[side].map(itemCopy) : []),
        ...(bothSnapshots ? snapshots[side] : []),
      ].map((copy) => {
        const at = newest?.[copy.path];
        return at === undefined ? copy : { ...copy, newest: at };
      }),
    );
  };
  const aside = [...(bothData ? ["data", "volumes"] : []), ...(bothSnapshots ? ["snapshots"] : [])];
  const plainItems = bothData ? data[0] : [];
  const volumes = plainItems.flatMap(({ dockerVolume }) => dockerVolume ?? []);
  const again = `Then run \`${command}\` again`;
  const hint =
    input.turningOff === true
      ? [
          "If the app was deployed with encryption off before its data was moved out, it started empty on the server's disk, and the encrypted copy is the data it had before.",
          `To get the encrypted copy back into the app, run these on the server as \`deploy\` or root. They stop the app and set the copy on the server's disk aside in ${DATA}; nothing is deleted:`,
          stopApp(app),
          ...setPlainAside(app, plainItems, bothSnapshots),
          `${again}: it moves the data out and starts the app.`,
          `To keep the copy on the server's disk instead, set the encrypted one aside in the volume. Turning encryption off then deletes the encrypted volume with everything in it, so copy out whatever you still need first:`,
          setEncryptedAside(app, aside),
          `${again}.`,
        ]
      : [
          "If the app was deployed with encryption on before its data was moved, it started empty in the encrypted volume, and the unencrypted copy is the data it had before.",
          `To get the unencrypted copy back into the app, run these on the server as \`deploy\` or root. They stop the app and set the encrypted copy aside in ${cryptMountPoint(app)}; nothing is deleted:`,
          stopApp(app),
          setEncryptedAside(app, aside),
          `${again}: it makes the volume's folders again, moves the data in and starts the app.`,
          "To keep the encrypted copy instead, delete the unencrypted one for good, once you're sure that you don't need it:",
          ...plainItems
            .filter(({ kind }) => kind === "data")
            .map(({ name }) => inImage(`${DATA}/${app}:/d`, "rm", `-rf /d/${name}`)),
          ...volumes.flatMap((volume) => [
            // Docker keeps a volume that a stopped container still names.
            `  docker ps -aq --filter status=exited --filter status=created --filter volume=${volume} | xargs -r docker rm`,
            `  docker volume rm ${volume}`,
          ]),
          ...(bothSnapshots ? [inImage(`${APPS}/${app}:/a`, "rm", "-rf /a/.snapshots")] : []),
          `${again}.`,
        ];
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The data of ${app} is in two places on the server, so OpsCrew changed neither. Unencrypted, on the server's disk: ${named(0)}. In the encrypted volume: ${named(1)}.`,
    { hint: hint.join("\n") },
  );
}

/** Half a copy is never the app's data: only its other side is, and that one is gone. */
function requireWholeCopy({ app, command, plain, inside }: OneCopyInput): void {
  const half = [plain, inside].flatMap((inventory) => {
    const only = (path: string) =>
      inventory.items.some((item) => item.sourcePath === path && item.finish !== true);
    return staleCopies(inventory).filter(({ path, why }) => why === "partial" && only(path));
  });
  if (half.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `An interrupted move left only this of the data of ${app} on the server: ${copiesText(half)}. The whole copy it was made from is gone, so OpsCrew changed nothing.`,
    {
      hint: [
        "Put the folder it was copied from back when you moved it away yourself. Otherwise delete the incomplete copy on the server, and put the data back from a snapshot once the app runs (`opscrew snapshot restore`):",
        ...half.map(({ path }) => inImage(`${path}:/d`, "find", "/d -mindepth 1 -delete")),
        `Then run \`${command}\` again.`,
      ].join("\n"),
    },
  );
}

/**
 * How to go back when `plan` only finishes an interrupted move and the app doesn't start on the
 * copy it had made: the older copy is still there. Undefined for a plan that finishes none.
 */
export function wayBack(plan: CryptMovePlan, command: string): string | undefined {
  const finished = plan.items.filter((item) => item.finish === true);
  if (finished.length === 0) return undefined;
  const { app } = plan;
  const other = finished.map(({ dockerVolume, ...item }) => ({
    ...item,
    // The other direction's name of the same volume.
    ...(dockerVolume === undefined ? {} : { dockerVolume: `${app}_${item.name}` }),
  }));
  return [
    `Run \`${command}\` again once the app starts. To go back to the older copy instead, run these on the server as \`deploy\` or root. They stop the app and set the copy it uses now aside; nothing is deleted:`,
    stopApp(app),
    ...(plan.direction === "in"
      ? [setEncryptedAside(app, ["data", "volumes"])]
      : setPlainAside(app, other, false)),
    `Then run \`${command}\` again: it copies the older data and starts the app on it.`,
  ].join("\n");
}
