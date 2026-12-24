/** Servers as the benchmark's look reads them (feature 106): one of 4 GB, and changes to it. */
import type { BenchmarkFacts } from "@opscrew/connector-ssh-host";

export const GB = 1024 ** 3;
export const MB = 1024 ** 2;
export const SERVER_ID = "00112233445566778899aabbccddeeff";

/** A cloud server with 4 GB of memory, two cores, Docker and nothing running. */
export function factsOf(change: Partial<BenchmarkFacts> = {}): BenchmarkFacts {
  return {
    serverId: SERVER_ID,
    cpu: { model: "AMD EPYC-Rome Processor", cores: 2 },
    arch: "amd64",
    virtualization: "kvm",
    memory: {
      totalBytes: 3820 * MB,
      availableBytes: 3000 * MB,
      swapBytes: 0,
      swapUsedBytes: 0,
      zram: false,
    },
    disk: { totalBytes: 40 * GB, freeBytes: 30 * GB },
    load: 0.4,
    pressure: { cpu: 2.5, memory: 0.1, io: 0.75 },
    stealPercent: 0.3,
    network: { udpReceiveErrors: 17, listenOverflows: 0, conntrack: { used: 120, max: 65536 } },
    systemd: true,
    docker: true,
    aptGet: true,
    containers: [],
    apps: [],
    games: [],
    leftovers: [],
    ...change,
  };
}

/** The memory of a server sold with `gb` GB, with `free` of it free. */
export function memoryOf(gb: number, free = 0.75): BenchmarkFacts["memory"] {
  const totalBytes = Math.round(gb * 955) * MB;
  return {
    totalBytes,
    availableBytes: Math.round(totalBytes * free),
    swapBytes: 0,
    swapUsedBytes: 0,
    zram: false,
  };
}

/** What runs for the app `project`: its own container and a PostgreSQL, unless `services` differ. */
export function containersOf(
  project: string,
  services: Record<string, string> = { app: "ghcr.io/acme/app", db: "postgres" },
): BenchmarkFacts["containers"] {
  return Object.entries(services).map(([service, image]) => ({
    project,
    service,
    image: `${image}@sha256:${"a".repeat(64)}`,
    memoryBytes: 512 * MB,
    health: "healthy" as const,
    ...(service === "app" ? { healthUrl: "http://127.0.0.1:3000/healthz" } : {}),
  }));
}
