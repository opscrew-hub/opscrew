/**
 * The `postgres:17-alpine` images earlier releases of OpsCrew pinned. `provision` keeps the digest a
 * repository has for the same tag, so databases set up then still run them, and adding `vector` to
 * such a database accepts them as OpsCrew's own. When that image in `pins.ts` moves to another
 * digest, add the one before it here (docs/releasing.md, "Refresh the pins"). Nothing looks for newer
 * ones of these.
 */
export const EARLIER_POSTGRES_PINS: readonly string[] = [
  "postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb",
];
