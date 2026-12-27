/**
 * `sh -c <this> <file>`: runs the script `<file>` with its output in a pipe whose reader has gone, as
 * after a lost SSH connection. Its stdin and its exit code are the script's.
 */
export const LOST_OUTPUT = [
  'rm -f "$0.said"; mkfifo "$0.said" || exit 99',
  '(exec < "$0.said") 2> /dev/null &',
  'exec > "$0.said" 2>&1',
  "wait",
  'exec sh "$0"',
].join("\n");
