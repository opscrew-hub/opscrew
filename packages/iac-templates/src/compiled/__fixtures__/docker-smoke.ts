/**
 * Shared helpers for feature 088's `OPSCREW_DOCKER_TESTS=1` smoke tests: starting a hardened
 * container (`--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, private `/tmp`,
 * non-root), verifying HTTP 200, verifying zero shell/compiler in the final image, verifying
 * multi-arch (`amd64`/`arm64`) manifests on pinned base images, and verifying PID 1 `SIGTERM`
 * graceful drain of an in-flight request.
 */
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { docker } from "../../__fixtures__/docker";

export interface RunningHardenedContainer {
  id: string;
  baseUrl: string;
}

/** Starts `tag` with OpsCrew's hardened runtime flags and waits until `GET /health` returns 200. */
export async function startHardenedContainer(
  tag: string,
  options: { port: number; tmpfs: string; memory?: string; env?: Record<string, string> },
): Promise<RunningHardenedContainer> {
  const envArgs = Object.entries(options.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const id = docker([
    "run",
    "-d",
    "--read-only",
    `--tmpfs=${options.tmpfs}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--memory=${options.memory ?? "512m"}`,
    "-p",
    `127.0.0.1:0:${options.port}`,
    ...envArgs,
    tag,
  ]);

  const mapping = docker(["port", id, `${options.port}/tcp`]);
  const hostPort = mapping.split("\n")[0]?.split(":").at(-1)?.trim();
  if (!hostPort) throw new Error(`Could not determine host port for ${id}: ${mapping}`);
  const baseUrl = `http://127.0.0.1:${hostPort}`;

  const deadline = Date.now() + 30_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.status === 200) return { id, baseUrl };
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await delay(250);
  }
  const logs = spawnSync("docker", ["logs", id], { encoding: "utf8" });
  throw new Error(
    `Container ${id} failed to become healthy at ${baseUrl}/health: ${String(lastError)}\n${logs.stdout}${logs.stderr}`,
  );
}

/** Asserts that `docker exec` cannot invoke a shell or compiler inside the distroless/chiseled image. */
export function assertNoShellOrToolchain(
  containerId: string,
  binaries: readonly string[] = ["/bin/sh", "sh", "bash", "gcc", "cc"],
): void {
  for (const bin of binaries) {
    const res = spawnSync("docker", ["exec", containerId, bin, "--version"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (res.status === 0) {
      throw new Error(`Expected ${bin} to be absent from final runtime image, but it executed.`);
    }
  }
}

/**
 * Starts an in-flight `GET /slow` request, sends `SIGTERM` directly to PID 1, and returns the
 * response status/body alongside the container's exit code.
 */
export async function verifySigtermDrain(
  container: RunningHardenedContainer,
): Promise<{ status: number; body: string; exitCode: number }> {
  const slowPromise = fetch(`${container.baseUrl}/slow`).then(async (res) => ({
    status: res.status,
    body: await res.text(),
  }));
  await delay(300);
  docker(["kill", "-s", "TERM", container.id], { timeoutMs: 15_000 });
  const slow = await slowPromise;
  const exitRaw = docker(["wait", container.id], { timeoutMs: 20_000 });
  return { ...slow, exitCode: Number.parseInt(exitRaw.trim(), 10) };
}

/** Verifies that `imageRef` publishes both `linux/amd64` and `linux/arm64` in its manifest index. */
export function assertMultiArchPin(imageRef: string): void {
  const raw = docker(["buildx", "imagetools", "inspect", imageRef], { timeoutMs: 60_000 });
  if (!raw.includes("linux/amd64") || !raw.includes("linux/arm64")) {
    throw new Error(`Expected ${imageRef} to include linux/amd64 and linux/arm64:\n${raw}`);
  }
}
