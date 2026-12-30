/**
 * Where an app runs, in the words of a message. The guards that stop a command during a move ask
 * here, and almost everything imports those guards: so nothing here may load `retarget` or the
 * `shared` index.
 */
import type { VpsProviderId } from "@opscrew/contracts";
import { type DeployTarget, isCloudProvider, isServerlessProvider } from "@opscrew/plan-schema";
import { managedCloudName, serverlessName } from "../shared/vps-target";
import { providerProfile } from "./profiles";

/** The provider's name and what it calls a server, e.g. `DigitalOcean` and `Droplet`. */
export function providerWords(provider: VpsProviderId): { name: string; noun: string } {
  const profile = providerProfile(provider);
  return { name: profile.displayName, noun: profile.serverNoun };
}

/**
 * Where a side runs the app, in words: the provider's name (`Hetzner Cloud`) for a cloud server,
 * `your own server`, or `your Portainer`.
 */
export function placeWords(target: Pick<DeployTarget, "provider">): string {
  const { provider } = target;
  if (isCloudProvider(provider)) return providerWords(provider).name;
  if (isServerlessProvider(provider)) return serverlessName(provider);
  const cloud = managedCloudName(provider);
  if (cloud !== undefined) return cloud;
  return provider === "own" ? "your own server" : "your Portainer";
}
