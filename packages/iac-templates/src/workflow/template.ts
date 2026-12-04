// Not in `./shared`: the catalog imports that module, and the markers module imports the catalog
// (through the pin carry and Dependabot), so the import would be a cycle.
import { TEMPLATE_REVISIONS, type TemplateId } from "../markers";
import type { RenderedFile } from "../types";

/** {@link RenderedFile.template} for the template `id`, at its revision in `TEMPLATE_REVISIONS`. */
export function templateOf(id: TemplateId): NonNullable<RenderedFile["template"]> {
  return { id, revision: TEMPLATE_REVISIONS[id] };
}
