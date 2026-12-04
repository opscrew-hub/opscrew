import { ENVIRONMENT_NAME_MESSAGE, ENVIRONMENT_NAME_PATTERN } from "@opscrew/core";
import { z } from "zod";

/** An app's name (`plan.app.name`): DNS-label safe, as resource names derive from it. */
export const AppNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, {
  message: "must be 1-41 lower-case letters, digits or hyphens and start with a letter or digit",
});

/** An environment's name: lower-case letters, digits and hyphens, starting with a letter. */
export const EnvironmentNameSchema = z.string().regex(ENVIRONMENT_NAME_PATTERN, {
  message: ENVIRONMENT_NAME_MESSAGE,
});
