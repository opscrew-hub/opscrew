/**
 * The Linux kernels on which MongoDB 8.0.37 and newer exit at once (SERVER-121912), first and last,
 * for every place that starts MongoDB: a server the user owns, and a database machine at a cloud.
 */
export const MONGODB_REFUSED_KERNELS = { first: [6, 19, 0], last: [7, 0, 13] } as const;

/** Them in words, for what a user reads. */
export const MONGODB_REFUSED_KERNELS_TEXT = `Linux ${MONGODB_REFUSED_KERNELS.first.join(".")} to ${MONGODB_REFUSED_KERNELS.last.join(".")}`;

/** A version as one number that sorts as the version does. */
export const kernelNumber = ([major, minor, patch]: readonly [number, number, number]) =>
  major * 1_000_000 + minor * 1_000 + patch;

/**
 * Whether MongoDB refuses to start on the kernel `version`, as `uname -r` has it or, for Ubuntu's
 * 7.0 kernels, the upstream version. One that can't be read counts as fine there, so here too.
 */
export function mongodbRefusesKernel(version: string): boolean {
  const parts = /^\s*(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (parts === null) return false;
  const kernel = kernelNumber([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
  const { first, last } = MONGODB_REFUSED_KERNELS;
  return kernel >= kernelNumber(first) && kernel <= kernelNumber(last);
}
