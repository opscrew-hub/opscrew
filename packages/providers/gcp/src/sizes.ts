/** The CPUs that Cloud Run needs for so much memory; a worker pool has at least one. */
const CPU_UP_TO_MB = [
  [4096, 1],
  [8192, 2],
  [16_384, 4],
  [24_576, 6],
  [32_768, 8],
] as const;

/** A worker's or job's size on Cloud Run; undefined for one that is too large for it. */
export function gcpContainerSize(memoryMb: number): { cpu: number; memoryMb: number } | undefined {
  const memory = Math.max(memoryMb, 512);
  const [, cpu] = CPU_UP_TO_MB.find(([most]) => memory <= most) ?? [];
  return cpu === undefined ? undefined : { cpu, memoryMb: memory };
}
