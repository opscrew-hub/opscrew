# Research: 079 Start, stop and restart an environment's app

**Date**: 2026-12-11
**Sources**: official documentation (docs.docker.com, freedesktop.org) and Portainer's own source
code on GitHub (`portainer/portainer`, branch `develop`), read 2026-12-11. Portainer's API reference
is generated from the same handler comments quoted below.

## R1. What `docker compose stop`, `start` and `restart` do

- **`stop`:** "Stops running containers without removing them. They can be started again with
  `docker compose start`." Option `-t, --timeout`: "Specify a shutdown timeout in seconds."
  ([docker compose stop](https://docs.docker.com/reference/cli/docker/compose/stop/))
- **`start`:** "Starts existing containers for a service." Options `--wait` ("Wait for services to
  be running|healthy. Implies detached mode.") and `--wait-timeout`. It doesn't create a container
  that is gone. ([docker compose start](https://docs.docker.com/reference/cli/docker/compose/start/))
- **`restart`:** "Restarts all stopped and running services, or the specified services only."
  It does not re-read the Compose file: "If you make changes to your `compose.yml` configuration,
  these changes are not reflected after running this command." The page's example is environment
  variables, which keep their old values. `--no-deps`: "Don't restart dependent services."
  ([docker compose restart](https://docs.docker.com/reference/cli/docker/compose/restart/))

**For OpsCrew:** start and restart bring back the containers the last deploy made, with that
deploy's image, settings and `.env`. A changed value or image needs a deploy (`values set
--redeploy`, `provision`, a push), not a restart. The guide says so.

## R2. Stop timeouts and signals

- `docker stop`: "The main process inside the container will receive `SIGTERM`, and after a grace
  period, `SIGKILL`." The signal is the image's `STOPSIGNAL` unless the container sets one. "If no
  default is configured for the container, the Daemon determines the default, and is 10 seconds for
  Linux containers."
  ([docker container stop](https://docs.docker.com/reference/cli/docker/container/stop/))
- `docker compose stop` without `-t` uses each service's `stop_grace_period`; with `-t` the given
  value applies to every service named. (The Compose file reference page no longer documents
  `stop_grace_period` on the page fetched; OpsCrew's own Compose files already set it, below.)
- **What OpsCrew's Compose files set today:** a catalog service with a slow clean stop has
  `stop_grace_period` from `stopGraceSeconds` (Neo4j), workers have their own `stopGraceSeconds`,
  others take Docker's 10 seconds. A move stops stateful services with `-t 120` (`STOP_SECONDS` in
  `agents/src/retarget/sides/types.ts`), and the scheduled snapshot does the same
  (`snapshot_stop`).

**For OpsCrew:** stateless services stop without `-t` (their own `stop_grace_period`); data
services stop with `-t 120`, as a move and a snapshot already do, so a database finishes its
clean shutdown.

## R3. Dependency order

- "Compose always starts and stops containers in dependency order." Compose "creates services in
  dependency order" and "also removes services in dependency order", for example `web` before `db`
  and `redis`. By default it waits only until a dependency is running, not ready; `condition:
  service_healthy` waits for its health check.
  ([Control startup and shutdown order](https://docs.docker.com/compose/how-tos/startup-order/))

**For OpsCrew:** OpsCrew does not rely on `depends_on` being complete in every rendered file. It
names the order itself: on stop, the app and its stateless services in one `stop`, then the data
services in a second; on start, the data services with `start --wait`, then the rest. Within each
group, Compose's own dependency order applies.

## R4. A stopped container stays stopped

- `unless-stopped`: "Similar to `always`, except that when the container is stopped (manually or
  otherwise), it isn't restarted even after Docker daemon restarts."
  ([Start containers automatically](https://docs.docker.com/engine/containers/start-containers-automatically/))
- OpsCrew renders `restart: unless-stopped` for every service of the app's project (runtime
  `components.ts`, `companions.ts`, the Portainer stack).

**For OpsCrew:** an app stopped with `opscrew stop` stays stopped across a server reboot and a
Docker upgrade. That makes the stopped marker reliable, and it also means `opscrew reboot` of a
stopped app's server does not bring the app back (plan Q4).

## R5. Portainer's stack start and stop endpoints

From `api/http/handler/stacks/stack_start.go` and `stack_stop.go`:

- **Start:** `POST /api/stacks/{id}/start?endpointId=N` ("Starts a stopped Stack"), `endpointId`
  required. A stack that is active answers 409 ("Stack is already active"), one deploying 409
  ("Stack deployment is already in progress"), one in error 409 with its last message. A stack name
  already running in Docker answers 409. Kubernetes stacks are refused with 400. For a Compose
  stack, start calls `DeployComposeStack` (Compose `up`, from the stack's stored file and
  variables); on success the stack becomes active and its deploy history is replaced by one active
  entry.
- **Stop:** `POST /api/stacks/{id}/stop?endpointId=N`, `endpointId` required. A stack already
  inactive answers 400 ("Stack is already inactive"), one deploying 409. For a Compose stack, stop
  calls `UndeployComposeStack`, which calls the Compose manager's `Down`.
- **What `Down` removes:** `api/exec/compose_stack.go` calls the deployer's `Remove` with no volume
  option, and `pkg/libstack/compose/composeplugin.go` passes `api.DownOptions{RemoveOrphans: true,
  Volumes: options.Volumes}`, so `Volumes` is false: **containers and networks are removed, named
  volumes stay.**
- OpsCrew's Portainer client already has both calls (`startStack`, `stopStack` in
  `connectors/portainer/src/client.ts`), and its stack plan already starts a stack Portainer
  reports stopped (`Start … again: Portainer reports it stopped`, `plan.ts`).

**For OpsCrew:**
- Portainer works on a whole stack only, so `--service` is refused there (lead decision 4).
- A stop removes the stack's containers (Compose `down`), not just stops them; a start runs Compose
  `up` from the stored stack file. Restart is stop then start, so on Portainer a restart re-creates
  the containers from the last deployed stack file (same image and values, since the stored file is
  the deployed one), unlike `docker compose restart` on a server.
- A start answers 409 when the stack is active, so OpsCrew reads the stack's status first and says
  "already running" instead of calling it.

## R6. A Portainer deploy does not start a stopped stack

- The webhook (`webhook_invoke.go`) refuses only a stack that is deploying, then calls
  `deployments.RedeployWhenChanged`.
- `RedeployWhenChanged` (`api/stacks/deployments/deploy.go`) returns at once when
  `stack.Status == portainer.StackStatusInactive`, for the webhook and for Portainer's polling
  updater alike.

**For OpsCrew:** on a Portainer target, a push to the deploy branch does **not** start a stopped
app: Portainer skips the redeploy and the deploy job's health check then fails. `opscrew provision`
does start it (its stack plan's `start` step). This contradicts lead decision 6 ("a deploy starts a
stopped app") for Portainer's pushed deploys; plan Q1 proposes how to handle it.

## R7. systemd path units (considered for the uptime check, not used)

- `PathExists=` "may be used to watch the mere existence of a file or directory"; `PathChanged=`
  activates the unit "whenever it changes", on close after a write. Paths must be absolute.
  ([systemd.path](https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html))
- A path unit could send the server's uptime report the moment the marker appears. The page does
  not say how removal is handled, and `PathExists=` re-triggers while the file exists. The plan uses
  the report's existing 5-minute timer and a correction in the Worker instead (plan design 7).

## Open questions this research leaves

1. Portainer's stop: does it append a timed entry to the stack's deploy history? The status line
   would then give the time a Portainer stack was stopped. `stackutils.UpdateStackStatusFromUndeploymentResult`
   was not read. The plan does not depend on it: status says "stopped" without a time when none is
   recorded.
