/**
 * What the images of feature 086's three JavaScript runtimes share (T8603): the pinned tini, the
 * end of the runtime stage (the user, OpsCrew's entrypoint, the folders volumes keep) and the npm
 * registry's token as a build secret.
 *
 * The app's files stay root's: the app's user (uid 10001) reads them and writes only to `/tmp` and
 * its volumes, also where the container's root isn't read-only (Swarm).
 */
import { envLine, type KeptFolders, runAs } from "../docker/stacks";
import { type PinArch, TOOLS, toolDownloadUrl } from "../pins";
import { NPM_TOKEN } from "../ruby/dockerfile";
import { JS_ENTRYPOINT_PATH, JS_IMAGE_ENTRYPOINT, JS_RUNTIME_USER, shWord } from "./entrypoint";

/** The stage that holds the pinned tini for the build's architecture (`TARGETARCH`). */
const TINI_STAGE = "opscrew-tini";

/** The heredoc end marker of the entrypoint's `COPY`. */
const HEREDOC = "OPSCREW_EOF";

/** The stages of the pinned tini; the build downloads only its own architecture's. */
export function tiniStages(): string[] {
  return [
    "# tini, PID 1, pinned by SHA-256 for each architecture; the build downloads only its own.",
    ...(["amd64", "arm64"] as const satisfies readonly PinArch[]).flatMap((arch) => [
      `FROM scratch AS ${TINI_STAGE}-${arch}`,
      `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /tini`,
    ]),
    `FROM ${TINI_STAGE}-\${TARGETARCH} AS ${TINI_STAGE}`,
    "",
  ];
}

/**
 * The flags of a `RUN` that installs packages: with `npmToken` (the plan's {@link NPM_TOKEN} is
 * marked `buildSecret: true`), the registry's token as a BuildKit secret mounted in that step only,
 * so it stays out of every layer, argument and log.
 */
export function npmTokenMount(npmToken: boolean): string {
  return npmToken ? `--mount=type=secret,id=${NPM_TOKEN},env=${NPM_TOKEN} ` : "";
}

/** How the image's Linux adds a user with the uid and gid 10001. */
const ADD_USER = {
  alpine: "RUN addgroup -g 10001 app && adduser -D -u 10001 -G app app",
  debian: "RUN useradd --create-home --uid 10001 app",
} as const;

/** What {@link jsImageEnd} writes. */
export interface JsImageEnd {
  linux: keyof typeof ADD_USER;
  /** The entrypoint script (`jsEntrypointSh`). */
  entrypoint: string;
  /** Settings of the image's environment. */
  env: Readonly<Record<string, string>>;
  kept: KeptFolders;
  planFile: string;
  port: number;
}

/** The runtime stage's end, after the app's files were copied. */
export function jsImageEnd(end: JsImageEnd): string[] {
  const { kept } = end;
  const folders = [kept.sqlite, kept.files, ...(kept.volumes ?? []).map((v) => v.folder)]
    .filter((folder): folder is string => folder !== undefined)
    .sort()
    .map(shWord)
    .join(" ");
  return [
    ADD_USER[end.linux],
    ...(folders === ""
      ? []
      : [
          "# The folders volumes keep are the app's user's; its other files stay root's.",
          `RUN mkdir -p ${folders} && chown -R ${JS_RUNTIME_USER} ${folders}`,
        ]),
    `COPY --from=${TINI_STAGE} /tini /usr/local/bin/tini`,
    "# OpsCrew's entrypoint: it starts the app's server; with a command (a worker, cron, the release",
    "# command) it runs that instead.",
    `COPY --chmod=755 <<'${HEREDOC}' ${JS_ENTRYPOINT_PATH}`,
    ...heredocBody(end.entrypoint),
    HEREDOC,
    envLine({ ...end.env }),
    ...runAs(JS_RUNTIME_USER, kept, end.planFile),
    `EXPOSE ${end.port}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT [${JS_IMAGE_ENTRYPOINT.map((word) => JSON.stringify(word)).join(", ")}]`,
  ];
}

/**
 * `content`'s lines for a heredoc, which can't hold its end marker, nor a line a reader of the
 * Dockerfile would take for a `FROM`.
 */
function heredocBody(content: string): string[] {
  const lines = content.trimEnd().split("\n");
  for (const line of lines) {
    if (line === HEREDOC || /^\s*from\s/i.test(line)) {
      throw new Error(
        `A file OpsCrew writes into the image has a line a Dockerfile heredoc can't hold: ${line}`,
      );
    }
  }
  return lines;
}
