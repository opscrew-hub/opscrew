/**
 * Feature 066: `opscrew/declared.yaml` (a further app's `opscrew/apps/<key>/declared.yaml`), what
 * a user or a tool declares about the app, as input to the setup. Precedence is declared, then
 * detected, then default, field by field (FR-6604): the interview and design read the facts with
 * the fragment laid over them ({@link withDeclaredFacts}), and design applies it to the plan after
 * its keep rules ({@link applyDeclared}).
 */
import type { ProjectFiles } from "@opscrew/core";
import { type DeclaredApp, readOptionalArtifact } from "@opscrew/plan-schema";

export {
  applyDeclared,
  type DeclaredParts,
  declaredFile,
  declaredServiceName,
  withDeclaredComponents,
  withoutDeclaredChanges,
} from "./apply";
export { withDeclaredFacts } from "./facts";
export { type DeclaredTargetKind, declaredForTarget } from "./target";

/**
 * The app's fragment (`files.declared`), or `undefined` when it has none.
 * @throws ArtifactError when the file is invalid: it names the file, each field and the fix.
 */
export function readDeclared(
  files: Pick<ProjectFiles, "declared">,
): Promise<DeclaredApp | undefined> {
  return readOptionalArtifact("declared", files.declared);
}
