/**
 * The first-boot file of a server the pool creates (feature 100, T10020; ADR 0042, amendment of
 * 2026-12-23, point 10): the file every server of OpsCrew's gets, with what makes it one of the
 * app's (`createdServerSetup` in the ssh-host connector). It has no deploy key, no check key, no
 * registry login and no setting of the app.
 */
import { parse, stringify } from "yaml";
import { IMAGES } from "../pins";
import { renderCloudInit } from "./cloud-init";

/** The most the file may have: Hetzner Cloud takes 32 KiB of it, and what `app` fills in is short. */
export const CREATED_BOOT_MAX_BYTES = 32 * 1024 - 512;

/** What a created server's first-boot file has on top of every server's. */
export interface CreatedServerSetup {
  /** The only line in the deploy user's `authorized_keys`. */
  keyLine: string;
  /** What the server runs, `app` or a worker, as `app` fills it in. */
  service: string;
  packages: readonly string[];
  files: readonly { path: string; mode: string; text: string }[];
  /** Before Docker is installed. */
  first: readonly (readonly string[])[];
  /** ufw's rules, in place of the one that lets every address reach SSH. */
  firewall: readonly (readonly string[])[];
  /** Once the apps' folders are there. */
  last: readonly (readonly string[])[];
}

interface CloudConfig {
  users: { name: string; ssh_authorized_keys: string[] }[];
  packages: string[];
  write_files: { path: string; permissions: string; content: string }[];
  runcmd: string[][];
}

/** The place of the one command that `is` finds; the template every server gets has it. */
function at(commands: readonly string[][], is: (command: string) => boolean, what: string): number {
  const found = commands.flatMap((command, i) => (is(command.join(" ")) ? [i] : []));
  if (found.length !== 1) throw new Error(`The first-boot file has no single command ${what}.`);
  return found[0] as number;
}

/** A script without the comments that have a line of their own, but its first two lines. */
function short(text: string): string {
  if (!text.startsWith("#!")) return text;
  const [first = "", second = "", ...rest] = text.split("\n");
  return [first, second, ...rest.filter((line) => !/^\s*#/.test(line))].join("\n");
}

/**
 * The cloud-config of a created server. Without comments, since a provider limits its size.
 * @throws Error when it is larger than {@link CREATED_BOOT_MAX_BYTES}.
 */
export function renderCreatedServerBoot(setup: CreatedServerSetup): string {
  const config = parse(renderCloudInit({ sshPublicKey: setup.keyLine, web: false })) as CloudConfig;
  const [deploy] = config.users;
  if (deploy === undefined) throw new Error("The first-boot file makes no deploy user.");
  deploy.ssh_authorized_keys = [setup.keyLine];
  config.packages.push(...setup.packages);
  config.write_files.push(
    ...setup.files.map(({ path, mode, text }) => ({
      path,
      permissions: mode,
      content: short(text),
    })),
  );
  const copy = (commands: readonly (readonly string[])[]) => commands.map((words) => [...words]);
  const { runcmd } = config;
  runcmd.splice(
    at(runcmd, (command) => command === "ufw allow 22/tcp", "that opens SSH"),
    1,
    ...copy(setup.firewall),
  );
  runcmd.splice(
    at(runcmd, (command) => /^install -d .* \/srv\/apps /.test(command), "for the apps' folders") +
      1,
    0,
    ...copy(setup.last),
  );
  // Before the mark that the server is ready: the first start of a web copy happens under the app's
  // lock on `app`, which a pull from a registry would keep. One that fails is made up for there.
  runcmd.splice(
    at(runcmd, (command) => command.includes("/var/lib/opscrew-ready"), "that marks it as ready"),
    0,
    [
      "sh",
      "-c",
      `test ${setup.service} != app || timeout 120 docker pull -q ${IMAGES.kamalProxy.ref} || true`,
    ],
  );
  runcmd.unshift(...copy(setup.first));
  const text = `#cloud-config\n${stringify(config, { indent: 1, indentSeq: false, lineWidth: 0 })}`;
  if (Buffer.byteLength(text, "utf8") > CREATED_BOOT_MAX_BYTES) {
    throw new Error("The first-boot file of a created server is larger than a provider takes.");
  }
  return text;
}
