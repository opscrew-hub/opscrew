import { GIT_PLATFORMS } from "@opscrew/git-platforms";

export {
  isPublishRequest,
  type PublishedProject,
  type PublishOptions,
  publishProject,
} from "./run";

/** The variables that hold a Git platform's token, for the list of tokens OpsCrew can store. */
export const GIT_PLATFORM_TOKEN_NAMES: readonly string[] = GIT_PLATFORMS.flatMap(
  (platform) => platform.credentials.envVars,
);
