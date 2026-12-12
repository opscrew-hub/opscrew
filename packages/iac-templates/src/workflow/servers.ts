import {
  APP_SERVER,
  type DeployPlan,
  hasRemoteAppCopies,
  poolerName,
  postgresPooler,
} from "@opscrew/plan-schema";
import { serviceSpec } from "../catalog";
import { POOLER_PORT } from "../catalog/pooler";
import { APP_KAMAL_PROXY_SERVICE } from "../edge";
import { publishedOnNetwork } from "../runtime";
import { storageFolder } from "../runtime/components";
import { standbysOn } from "../runtime/move";
import { publishablePrivateAddress } from "../runtime/network";
import { shellQuote } from "../runtime/services";
import { opscrew } from "./shared";

/**
 * The GitHub Actions secrets of the extra server `name` (`plan.servers[].name`), before
 * `deploySecretName`'s prefix: its public address and its known-hosts line(s), as
 * `OPSCREW_SERVER_<NAME>_HOST` and `OPSCREW_SERVER_<NAME>_KNOWN_HOSTS` (`-` as `_`).
 * `opscrew provision` sets them; the deploy reaches the server with the app's deploy key.
 */
export function serverDeploySecrets(name: string): { host: string; knownHosts: string } {
  const server = `OPSCREW_SERVER_${name.toUpperCase().replaceAll("-", "_")}`;
  return { host: `${server}_HOST`, knownHosts: `${server}_KNOWN_HOSTS` };
}

/**
 * The GitHub Actions secrets of a copy server `name`'s app environment files (`app.env`, and
 * `worker.db.env` beside a PostgreSQL pooler when workers run there), before `deploySecretName`'s
 * prefix: `OPSCREW_SERVER_<NAME>_APP_ENV` and `OPSCREW_SERVER_<NAME>_WORKER_DB_ENV` (033).
 */
export function copyServerEnvSecrets(name: string): { appEnv: string; workerDbEnv: string } {
  const server = `OPSCREW_SERVER_${name.toUpperCase().replaceAll("-", "_")}`;
  return { appEnv: `${server}_APP_ENV`, workerDbEnv: `${server}_WORKER_DB_ENV` };
}

/** True when `network.publicSsh` is `false`: SSH answers only on the private network. */
export function publicSshClosed(plan: DeployPlan): boolean {
  return plan.network?.publicSsh === false;
}

/**
 * The published-port repair (research R5a) for `server`, as POSIX sh lines in the app's folder
 * there, after its services started: each port of a service published on the server's private
 * address ({@link publishedOnNetwork}) is checked with `docker compose port`; a service that came
 * up without it (Docker starts it so when the private network was not up yet) is recreated, which
 * publishes it again, and checked once more. Still missing, the script prints why and exits 1.
 * Nothing when no port is published there.
 */
export function portRepair(plan: DeployPlan, server: string): string[] {
  // Without options it lists no dashboards, which live in other Compose projects.
  // Copy-server `app-proxy` is ensured and repaired when the copy switch runs (`ensureCopyAppProxy`).
  const ports = publishedOnNetwork(plan, server).filter(
    (p) => p.service !== APP_KAMAL_PROXY_SERVICE,
  );
  if (ports.length === 0) return [];
  const where = server === APP_SERVER ? "the app's server" : `the server ${server}`;
  return [
    'published() { [ "$(docker compose port "$1" "$2" 2> /dev/null)" = "$3" ]; }',
    ...ports.flatMap(({ service, port, address }) => {
      const binding = `${address}:${port}`;
      const recreated = `::warning::The ${service} service on ${where} was running without its port ${binding} on the private network (Docker starts it so when the network was not up yet), so OpsCrew recreated it.`;
      const failed = `::error::The ${service} service on ${where} is still not published on ${binding} after OpsCrew recreated it, so the deploy stopped before the app changed. Check that the private network is up on that server (opscrew status), then deploy again.`;
      return [
        `if ! published ${service} ${port} ${binding}; then`,
        `  echo ${shellQuote(recreated)}`,
        `  docker compose up -d --force-recreate --no-deps --wait ${service}`,
        `  if ! published ${service} ${port} ${binding}; then`,
        `    echo ${shellQuote(failed)}`,
        "    exit 1",
        "  fi",
        "fi",
      ];
    }),
  ];
}

/**
 * Each port the PostgreSQL standbys on `server` (057) are published on there, in the plan's order,
 * as the server's Compose file publishes them: the standby on the server's private address and its
 * primary's port, then its pooler's ({@link POOLER_PORT}) when it has one, except on the app's
 * server without the app's copies elsewhere, where nothing reaches that pooler over the network.
 * {@link publishedOnNetwork}, and so {@link portRepair}, leaves every standby out: only the deploy's
 * own rule for it (`standbyStart`) starts one. The network filter admits these beside those.
 */
export function standbysPublished(
  plan: DeployPlan,
  server: string,
  options: { includeUnfilteredMesh?: boolean } = {},
): { service: string; port: number; address: string }[] {
  const pooled = server !== APP_SERVER || hasRemoteAppCopies(plan);
  return standbysOn(plan, server).flatMap((service) => {
    const address = publishablePrivateAddress(plan, server, options);
    if (address === undefined) return [];
    return [
      { service: service.name, port: serviceSpec(service.kind).port, address },
      ...(postgresPooler(service) && pooled
        ? [{ service: poolerName(service), port: POOLER_PORT, address }]
        : []),
    ];
  });
}

/**
 * The check on the storage server `server` (076) before the deploy changes anything there, as
 * POSIX sh run on that server: its storage folder ({@link storageFolder}) is a mount point where it
 * must be one, and holds the marker the `data-volume` step wrote for this app and server
 * (`.opscrew-volume`, `opscrew-volume 1 <app> <server>`). Otherwise it prints why on stderr and
 * exits 1, so nothing lands on the root disk while the volume is missing; a marker the deploy user
 * can't read is said as such, with how to fix it. Nothing for any other server.
 */
export function storageVolumeCheck(plan: DeployPlan, server: string): string[] {
  const storage = storageFolder(plan, server);
  if (storage === undefined) return [];
  const file = `${storage.root}/.opscrew-volume`;
  const marker = `opscrew-volume 1 ${plan.app.name} ${server}`;
  const read = `"$(head -c 256 ${file} 2> /dev/null | head -n 1)"`;
  const unenterable = `::error::The storage volume's folder ${storage.root} on ${server} can't be entered by the deploy user; make ${storage.root} traversable by the deploy user (for example \`sudo chmod o+x ${storage.root}\` on ${server}), then deploy again. The deploy changed nothing on that server.`;
  const unreadable = `::error::The storage volume's marker ${file} on ${server} can't be read by the deploy user; make ${file} readable by the deploy user (for example \`sudo chmod o+r ${file}\` on ${server}), then deploy again. The deploy changed nothing on that server.`;
  const stopped = `::error::The storage volume isn't mounted on ${server}; run \`npx ${opscrew(plan, "status")}\`. The deploy changed nothing on that server.`;
  return [
    `if [ -d ${storage.root} ] && ! [ -x ${storage.root} ]; then`,
    `  echo ${shellQuote(unenterable)} >&2`,
    "  exit 1",
    "fi",
    `if [ -e ${file} ] && ! head -c 1 ${file} > /dev/null 2>&1; then`,
    `  echo ${shellQuote(unreadable)} >&2`,
    "  exit 1",
    "fi",
    `if ${storage.mount ? `! mountpoint -q ${storage.root} || ` : ""}[ ${read} != ${shellQuote(marker)} ]; then`,
    `  echo ${shellQuote(stopped)} >&2`,
    "  exit 1",
    "fi",
  ];
}
