/**
 * The temporary login of one restore or drill (feature 114), for a database whose users belong to no
 * single server (MongoDB Atlas): a password set for the throwaway copy there would be the app's too,
 * and an app that signs in with a role of the cloud's has none to use. It opens exactly the servers a
 * job needs, has a password that is written nowhere, and goes when the run ends, whatever happened.
 * One that a killed run left is listed with that run's copy, and goes with it.
 */
import type { ManagedCloudCopyLogin } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { randomPassword } from "../shared/ssh-keys";
import { type CopyFor, type CopyPlace, copyMarks } from "./cloud-copy";

export interface CopyLogin
  extends Pick<ManagedCloudCopyLogin, "username" | "serverName" | "hours"> {
  /** Lets it into `servers` too, where it isn't yet, and gives back how to sign in. */
  open(servers: readonly ("copy" | "app")[]): Promise<{ user: string; password: string }>;
  /** The cloud deleted it with a copy: the next use makes it anew. */
  forget(): void;
  /** A job goes on with it at the cloud after this run, so it stays. */
  keep(): void;
  /** Deletes it if this run made it; what the user is told when that isn't certain. */
  end(): Promise<string | undefined>;
}

/** The login of the copy `copyId`; `undefined` where the copy has users of its own. */
export function copyLoginOf(
  deps: Pick<PhaseDeps, "redactor" | "reporter">,
  { connector, region, service, instance }: CopyPlace,
  use: CopyFor,
  copyId: string,
): CopyLogin | undefined {
  const marks = copyMarks(instance, use, copyId);
  const login = connector.copyLogin?.({ region, service, instance, copyId, marks });
  if (login === undefined) return undefined;
  const { username, serverName, hours } = login;
  const password = randomPassword();
  deps.redactor.addLiteral(password, "the temporary login's password");
  let opened = new Set<"copy" | "app">();
  let made = false;
  return {
    username,
    serverName,
    hours,
    async open(servers) {
      if (servers.some((one) => !opened.has(one))) {
        const opens = [...new Set([...opened, ...servers])];
        // A request that fails may have made it.
        made = true;
        deps.reporter.step(`Giving the temporary database login ${username} its password`);
        await login.open({ password, opens });
        opened = new Set(opens);
      }
      return { user: username, password };
    },
    forget() {
      opened = new Set();
    },
    keep() {
      made = false;
    },
    async end() {
      if (!made) return undefined;
      try {
        await login.close();
        made = false;
        return undefined;
      } catch (error) {
        return `OpsCrew couldn't confirm that the temporary database login ${username} is gone: ${deps.redactor.redact(errorText(error))} Nobody has its password, and it is deleted by itself within ${hours} hours. The next restore or drill deletes it too.`;
      }
    },
  };
}

/** What an approval says of the login; `servers` in words, `name` where it is known before the run. */
export const loginLine = (
  { hours }: Pick<CopyLogin, "hours">,
  servers: string,
  name?: string,
): string =>
  `a temporary database login${name === undefined ? "" : `, ${name},`} which opens ${servers} and nothing else. Its password is new and kept nowhere, OpsCrew deletes the login when this ends, and if it can't, the login ends by itself after ${hours} hours`;
