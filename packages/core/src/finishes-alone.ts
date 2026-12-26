/**
 * The one guard for a server script that must reach its end once it has stopped the app (#671).
 *
 * When the SSH connection a script runs over is lost, its output is a pipe nobody reads: the first
 * write to it ends whatever writes, Docker Compose before it starts anything and the shell in the
 * middle of its work. A script that had just stopped the app then leaves it stopped.
 */
export interface FinishesAloneOptions {
  /**
   * `body` prints results on stdout before its last step, or runs commands that may write there:
   * its stdout goes through a loop as its messages do. Without it stdout stays the script's own, so
   * `body` may only write its result there, as the last thing it does.
   */
  resultsMidway?: boolean;
}

/** Reads its input to the end and prints it for as long as somebody reads the output. */
const PRINT_WHILE_READ = [
  "  trap '' PIPE",
  `  while IFS= read -r _line; do printf '%s\\n' "$_line" 2> /dev/null || break; done`,
  "  cat > /dev/null",
];

/**
 * `body` (POSIX sh lines, with its own `set -eu`) as the end of a script that goes on when the
 * connection is lost: it runs in a subshell with the script's arguments and no stdin, and its
 * messages go through a loop that reads them to the end, also when it can't print them any more. The
 * script exits with `body`'s exit code, and with 1 when that can't be read.
 */
export function finishesAlone(
  body: readonly string[],
  { resultsMidway = false }: FinishesAloneOptions = {},
): string[] {
  const start = ["roll_back() (", ...body, ")"];
  if (!resultsMidway) {
    return [
      ...start,
      "exec 3>&1",
      '_rc="$({ {',
      '  roll_back "$@" < /dev/null 2>&1 >&3 3>&- 4>&-',
      '  echo "$?" >&4',
      "} | (",
      ...PRINT_WHILE_READ,
      ') >&2 3>&- 4>&-; } 4>&1)"',
      'exit "${_rc:-1}"',
    ];
  }
  return [
    ...start,
    "print_while_read() (",
    ...PRINT_WHILE_READ,
    ")",
    // `body` has its own `set -e`; the shell's own would end the script before the exit code is read.
    // Not `|| true` instead: bash (macOS's sh) then ignores `set -e` in `body` too.
    "set +e",
    "exec 3>&1",
    '_rc="$({ { {',
    '  roll_back "$@" < /dev/null 2>&1 >&5 3>&- 4>&- 5>&-',
    '  echo "$?" >&4',
    "} | print_while_read >&2 3>&- 4>&- 5>&-",
    '} 5>&1 | print_while_read >&3 3>&- 4>&-; } 4>&1)"',
    'exit "${_rc:-1}"',
  ];
}
