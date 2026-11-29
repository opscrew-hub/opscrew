import type { RebuildInput } from "./postgres-rebuild";

// Preserve addresses from the original writable-parent layout in persisted plans.
export const generationRecord = (rehearsal: string, layout: RebuildInput["facts"]["layout"]) =>
  layout === "private" ? `private-${rehearsal}` : rehearsal;
