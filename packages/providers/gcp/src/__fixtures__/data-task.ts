/** What core gives the renderer for the data task, with what HCL would read as its own. */
export const DATA_TASK = {
  image: `docker.io/library/postgres@sha256:${"a".repeat(64)}`,
  script: 'set -u\necho "${DATA_JOB}" %{ for } "$1"\n',
  transferImage: `docker.io/rclone/rclone@sha256:${"b".repeat(64)}`,
  transferScript: 'error=$(rclone "$1" 2>&1)\necho "${error}"\n',
};
