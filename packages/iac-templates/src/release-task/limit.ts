/**
 * How long the release command may take on a server and on a hosting account (#622): stopping a real
 * migration halfway is worse than a long wait for one that hangs.
 */
export const RELEASE_LIMIT_MINUTES = 60;

/**
 * How long it may take in the user's Portainer. Portainer deploys nothing else meanwhile, the
 * previous version neither, so the deploy's own wait there is only a little longer.
 */
export const PORTAINER_RELEASE_MINUTES = 20;

/** What every target says of a release command that reached its limit there. */
export function releaseUnfinished(command: string, minutes: number): string {
  return `${command} didn't finish within ${minutes} minutes, so it was stopped. Check that it exits when its work is done.`;
}
