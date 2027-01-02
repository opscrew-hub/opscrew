/**
 * The bare repository on the app's server that a release's commits are in (feature 123), and the list of
 * releases beside it: for the run of `opscrew release` and for the program of signed releases, which has
 * no import that leads back to it.
 */
import { RELEASE_HOME } from "./local-image";

/** The ref the released commit is pushed to. */
export const RELEASE_REF = "refs/opscrew/release";

/**
 * The ref of the commit whose deployment files the app runs with. A rollback and a start with changed
 * values take their files from it, so neither needs the commit on the user's computer.
 */
export const RUNNING_REF = "refs/opscrew/running";

/** The ref of the last commit that a signed release brought, which often comes without its history. */
export const SIGNED_REF = "refs/opscrew/signed";

/**
 * In the app's folder, a line for each start that succeeded: its time, what it was (`RunKind`, or
 * `before` for the version from before the first release), the image's id, its commit or `-`, when the
 * release began, and `signed` when a signed tag started it. A `before` line ends with the commit.
 */
export const HISTORY = `${RELEASE_HOME}/history`;

/**
 * What whoever writes to the repository `$GIT_DIR` does first, while it holds the lock of the app's
 * releases, so that no other Git is at work there. No line has a `'`: the program quotes them with it.
 */
export const REPOSITORY_LINES: readonly string[] = [
  "# What a Git that was killed left.",
  'find "$GIT_DIR" -name "*.lock" -type f -exec rm -f {} +',
  "# A clone with part of its history can release too.",
  "git config receive.shallowUpdate true",
  "# What Git cleans up by itself after a push is done before the lock is free again.",
  "git config gc.autoDetach false",
  "# The computer that pushes takes it that the server has all the history of each ref it sees.",
  `git config --replace-all receive.hideRefs ${SIGNED_REF} signed`,
  `git config --replace-all receive.hideRefs ${RUNNING_REF} running`,
  "# The history of a commit that came without it may be here by now. Cut off, it would be removed again.",
  'if [ -s "$GIT_DIR/shallow" ]; then',
  '  for cut in $(cat "$GIT_DIR/shallow"); do',
  '    grep -vxF "$cut" "$GIT_DIR/shallow" > "$GIT_DIR/shallow.new" || true',
  '    if git --shallow-file "$GIT_DIR/shallow.new" -c core.commitGraph=false rev-list --objects --quiet "$cut" > /dev/null 2>&1; then',
  '      mv -f "$GIT_DIR/shallow.new" "$GIT_DIR/shallow"',
  "    fi",
  "  done",
  '  rm -f "$GIT_DIR/shallow.new"',
  '  [ -s "$GIT_DIR/shallow" ] || rm -f "$GIT_DIR/shallow"',
  "fi",
];
