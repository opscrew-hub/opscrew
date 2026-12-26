/**
 * A copy of an app's infrastructure folder, to plan on with another state than the folder's own
 * (feature 109): an engine plans what a folder's files and state say, and changes neither the
 * folder nor the cloud until the plan is approved.
 */
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

const STATE = "terraform.tfstate";
/** Other states, their locks and saved plans: a plan needs none of them, and they hold secrets. */
const NEVER = /\.tfstate(?:\.|$)|\.backup$|\.tfplan$/;
/** Files that hold secrets: copied only where the module names one. */
const SECRET =
  /^\.env(?:\.|$)|\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx)$|^id_(?:rsa|dsa|ecdsa|ed25519)$/i;
const MODULE = /\.tf(?:\.json)?$/;

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs as another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/** Removes the copies in `stateDir` of runs that were killed, each with a state in it. */
export async function removeLeftCopies(stateDir: string): Promise<void> {
  for (const name of await readdir(stateDir).catch((): string[] => [])) {
    const pid = /^destroy-(\d+)-/.exec(name)?.[1];
    if (pid !== undefined && !isRunning(Number(pid))) {
      await rm(path.join(stateDir, name), { recursive: true, force: true });
    }
  }
}

/**
 * Copies what a plan of `infraDir` needs into a new folder in `stateDir`: its state, every file of
 * the module (a template or a script it reads included) and each folder that the module names.
 */
export async function planningCopy(infraDir: string, stateDir: string): Promise<string> {
  const copy = await mkdtemp(path.join(stateDir, `destroy-${process.pid}-`));
  try {
    const all = await Promise.all(
      (await readdir(infraDir)).map(async (name) => ({
        name,
        is: await stat(path.join(infraDir, name)).catch(() => undefined),
      })),
    );
    /** What the module says, which grows with each folder that it names. */
    let says = "";
    const read = async (dir: string) => {
      for (const name of await readdir(dir)) {
        const file = path.join(dir, name);
        if ((await stat(file).catch(() => undefined))?.isDirectory()) {
          if (dir !== infraDir && name !== ".terraform") await read(file);
        } else if (MODULE.test(name)) says += `${await readFile(file, "utf8")}\n`;
      }
    };
    await read(infraDir);
    const folders = new Set<string>();
    for (let found = true; found; ) {
      found = false;
      for (const { name, is } of all) {
        if (is?.isDirectory() !== true || name === ".terraform" || folders.has(name)) continue;
        if (
          !['"', "/"].some((at) => says.includes(`${at}${name}/`) || says.includes(`${at}${name}"`))
        )
          continue;
        folders.add(name);
        await read(path.join(infraDir, name));
        found = true;
      }
    }
    const take = async (from: string, to: string): Promise<void> => {
      await mkdir(to, { recursive: true });
      for (const name of await readdir(from)) {
        const file = path.join(from, name);
        const is = await stat(file).catch(() => undefined);
        if (is?.isDirectory()) {
          if (name !== ".terraform" && (from !== infraDir || folders.has(name))) {
            await take(file, path.join(to, name));
          }
        } else if (
          is?.isFile() &&
          !NEVER.test(name) &&
          (!SECRET.test(name) || says.includes(name))
        ) {
          await copyFile(file, path.join(to, name));
        }
      }
    };
    await take(infraDir, copy);
    // Never open to more than the state itself is, not even while it is written.
    const state = path.join(infraDir, STATE);
    const mode = (await stat(state)).mode & 0o777;
    await writeFile(path.join(copy, STATE), await readFile(state), { mode });
    await chmod(path.join(copy, STATE), mode);
    return copy;
  } catch (error) {
    await rm(copy, { recursive: true, force: true });
    throw error;
  }
}
