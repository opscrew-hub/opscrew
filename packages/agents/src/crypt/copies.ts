/**
 * Where an encrypted app's data is on its server: in the encrypted volume, or still unencrypted on
 * the server's disk because the move into the volume was refused, failed or never offered.
 */
import {
  aboutSize,
  type CryptMoveInventory,
  type CryptMoveItem,
  cryptMountPoint,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";

/** A folder or volume that holds data, with its size when it was read. */
export interface DataCopy {
  path: string;
  bytes: number;
}

const APPS = "/srv/apps";
const DATA = "/srv/data";

/** Where `opscrew provision`'s message sets the encrypted copy aside, in the volume. */
const ASIDE = "before-move";

/** The data folders and volumes of `inventory` that hold data. */
function filledItems(inventory: CryptMoveInventory): CryptMoveItem[] {
  return inventory.items.filter(({ sourcePath }) => inventory.filled.includes(sourcePath));
}

/** The snapshots' folder of `inventory`, when it holds any. */
function filledSnapshots(inventory: CryptMoveInventory): DataCopy[] {
  const isItem = (path: string) => inventory.items.some(({ sourcePath }) => sourcePath === path);
  return inventory.filled
    .filter((path) => !isItem(path))
    .map((path) => ({ path, bytes: inventory.snapshotsBytes }));
}

/** Everything of `inventory` that holds data. An empty folder is none. */
export function dataCopies(inventory: CryptMoveInventory): DataCopy[] {
  return [
    ...filledItems(inventory).map(({ sourcePath, bytes }) => ({ path: sourcePath, bytes })),
    ...filledSnapshots(inventory),
  ];
}

/** `<path> (about <size>), …`. */
export function copiesText(copies: readonly DataCopy[]): string {
  return copies.map(({ path, bytes }) => `${path} (${aboutSize(bytes)})`).join(", ");
}

/**
 * Stops when the unencrypted folders and the encrypted volume both hold the app's data (`plain`,
 * `inside`): a move would copy over one of them. The app may have started empty in the volume (a
 * deploy after a refused move) and written there since, so only the user can say which one counts.
 * The message names both and gives the commands for either, which delete nothing on the way back to
 * the older data. Snapshots are compared apart: those left on the disk can still be moved beside
 * an app whose data is in the volume.
 * @throws OpsCrewError `PHASE_PRECONDITION`
 */
export function requireOneCopy(input: {
  app: string;
  command: string;
  plain: CryptMoveInventory;
  inside: CryptMoveInventory;
}): void {
  const { app, plain, inside } = input;
  const data = [filledItems(plain), filledItems(inside)] as const;
  const snapshots = [filledSnapshots(plain), filledSnapshots(inside)] as const;
  const bothData = data.every((items) => items.length > 0);
  const bothSnapshots = snapshots.every((copies) => copies.length > 0);
  if (!bothData && !bothSnapshots) return;
  const named = (side: 0 | 1) =>
    copiesText([
      ...(bothData ? data[side].map(({ sourcePath, bytes }) => ({ path: sourcePath, bytes })) : []),
      ...(bothSnapshots ? snapshots[side] : []),
    ]);
  const inImage = (mount: string, entrypoint: string, rest: string) =>
    `  docker run --rm -v ${mount} --entrypoint ${entrypoint} ${IMAGES.caddy.ref} ${rest}`;
  const aside = [...(bothData ? ["data", "volumes"] : []), ...(bothSnapshots ? ["snapshots"] : [])];
  const folders = bothData ? data[0].filter(({ kind }) => kind === "data") : [];
  const volumes = bothData ? data[0].flatMap(({ dockerVolume }) => dockerVolume ?? []) : [];
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The data of ${app} is in two places on the server, so OpsCrew changed neither. Unencrypted, on the server's disk: ${named(0)}. In the encrypted volume: ${named(1)}.`,
    {
      hint: [
        "If the app was deployed with encryption on before its data was moved, it started empty in the encrypted volume, and the unencrypted copy is the data it had before.",
        `To get the unencrypted copy back into the app, run these on the server as \`deploy\` or root. They stop the app and set the encrypted copy aside in ${cryptMountPoint(app)}/${ASIDE}; nothing is deleted:`,
        `  docker compose --project-directory ${APPS}/${app} stop`,
        inImage(
          `${cryptMountPoint(app)}:/e`,
          "sh",
          `-c 'mkdir /e/${ASIDE} && ${aside.map((name) => `mv /e/${name} /e/${ASIDE}/`).join(" && ")}'`,
        ),
        `Then run \`${input.command}\` again: it makes the volume's folders again, moves the data in and starts the app.`,
        "To keep the encrypted copy instead, delete the unencrypted one for good, once you're sure that you don't need it:",
        ...folders.map(({ name }) => inImage(`${DATA}/${app}:/d`, "rm", `-rf /d/${name}`)),
        ...volumes.map((volume) => `  docker volume rm ${volume}`),
        ...(bothSnapshots ? [inImage(`${APPS}/${app}:/a`, "rm", "-rf /a/.snapshots")] : []),
        `Then run \`${input.command}\` again.`,
      ].join("\n"),
    },
  );
}
