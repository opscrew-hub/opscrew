/**
 * The guards for a server script that must reach its end once it has stopped the app (#671).
 *
 * When the SSH connection a script runs over is lost, its output is a pipe nobody reads: the first
 * write to it ends whatever writes, Docker Compose before it starts anything and the shell in the
 * middle of its work. Ignoring PIPE alone doesn't help: the write then fails, and `set -e` ends the
 * script. A script that had just stopped the app then leaves it stopped.
 */
export interface FinishesAloneOptions {
  /**
   * `body` prints results on stdout before its last step, or runs commands that may write there:
   * its stdout goes through a loop as its messages do. Without it stdout stays the script's own, so
   * `body` may only write its result there, as the last thing it does.
   */
  resultsMidway?: boolean;
  /** `body` reads the script's stdin; without it, it has none. */
  stdin?: boolean;
}

/** Reads its input to the end and prints it for as long as somebody reads the output. */
const PRINT_WHILE_READ = [
  "  trap '' PIPE",
  // `read` answers no for a last line without a line break, but has read it.
  `  while IFS= read -r _line || [ -n "$_line" ]; do printf '%s\\n' "$_line" 2> /dev/null || break; done`,
  "  cat > /dev/null",
];

/**
 * `body` (POSIX sh lines, with its own `set -eu`) as the end of a script that goes on when the
 * connection is lost: it runs in a subshell with the script's arguments, and its messages go
 * through a loop that reads them to the end, also when it can't print them any more. The script
 * exits with `body`'s exit code, and with 1 when that can't be read.
 */
export function finishesAlone(
  body: readonly string[],
  { resultsMidway = false, stdin = false }: FinishesAloneOptions = {},
): string[] {
  const start = ["roll_back() (", ...body, ")"];
  const from = stdin ? "" : "< /dev/null ";
  if (!resultsMidway) {
    return [
      ...start,
      "exec 3>&1",
      '_rc="$({ {',
      `  roll_back "$@" ${from}2>&1 >&3 3>&- 4>&-`,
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
    `  roll_back "$@" ${from}2>&1 >&5 3>&- 4>&- 5>&-`,
    '  echo "$?" >&4',
    "} | print_while_read >&2 3>&- 4>&- 5>&-",
    '} 5>&1 | print_while_read >&3 3>&- 4>&-; } 4>&1)"',
    'exit "${_rc:-1}"',
  ];
}

/**
 * The lines of a script that may still be cancelled until here, and from here on goes on to its end
 * when the connection is lost: `last` (what comes now) is its last write to the connection, which
 * ends the script when nobody reads it any more. Then its output goes to two loops in the background
 * that read it to the end. Signals and traps stay as they are. The loops use the named pipes
 * `<pipes>.1` and `<pipes>.2`, which go at once; where they can't be made, the output stays as it
 * was. So does output that goes to files: no connection can lose it, and who reads the file right
 * after the script finds every line there. `$lock` is the file descriptor of a lock the loops must
 * not hold.
 */
export function goesOnAlone(last: string, pipes: string, lock?: number): string[] {
  const unlocked = lock === undefined ? "" : ` ${lock}>&-`;
  return [
    last,
    "print_while_read() (",
    "  trap '' HUP INT TERM",
    ...PRINT_WHILE_READ,
    ")",
    `rm -f ${pipes}.1 ${pipes}.2`,
    "if [ -f /dev/stdout ] && [ -f /dev/stderr ]; then :",
    `elif mkfifo -m 600 ${pipes}.1 ${pipes}.2 2> /dev/null; then`,
    `  print_while_read < ${pipes}.1${unlocked} &`,
    `  print_while_read < ${pipes}.2 >&2${unlocked} &`,
    `  exec > ${pipes}.1 2> ${pipes}.2`,
    "fi",
    `rm -f ${pipes}.1 ${pipes}.2`,
  ];
}
