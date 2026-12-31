/**
 * The standby's server commands (057, plan.md design 3.): fixed texts from checked names, each run
 * as `deploy` in the app's folder; SQL goes on standard input to `psql` over the container's
 * socket. No text holds a password: the copy reads `OPSCREW_REPLICATOR_PASSWORD` inside the
 * container.
 */
import { POSTGRES_SESSION } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  clearStandby,
  copyStandby,
  dropSlot,
  fence,
  NOT_IN_RECOVERY_CHECK,
  promote,
  proveWrite,
  restartPolicy,
  type StandbyCopy,
  standbyFolder,
} from "./commands";

const COPY: StandbyCopy = {
  app: "shop",
  db: "db",
  server: "standby",
  slot: "opscrew_standby",
  primary: "10.200.4.2",
};

const PSQL = "psql -X -q -At -z -v ON_ERROR_STOP=1 -U app -d app";

describe("copyStandby", () => {
  it("drops the inactive slot on the primary, then copies the standby and starts it", () => {
    const { onPrimary, onStandby } = copyStandby(COPY);
    expect(onPrimary).toEqual(dropSlot(COPY));
    expect(onStandby).toEqual({
      command:
        "cd '/srv/apps/shop' && docker compose run --rm --no-deps --entrypoint sh 'db' -c " +
        `'test -z "$(ls -A "$PGDATA")" || { echo "The data folder of db is not empty: clear it first." >&2; exit 3; }; ` +
        'PGPASSWORD="$OPSCREW_REPLICATOR_PASSWORD" pg_basebackup -h 10.200.4.2 -U replicator -D "$PGDATA" -X stream -C -S opscrew_standby -R --checkpoint=fast -d "application_name=standby"' +
        "' && docker compose up -d --force-recreate 'db'",
    });
  });

  it("names the password only by its variable, read inside the container", () => {
    const { onStandby } = copyStandby(COPY);
    expect(onStandby.command).toContain('PGPASSWORD="$OPSCREW_REPLICATOR_PASSWORD"');
    expect(onStandby.input).toBeUndefined();
  });

  it("accepts the app's own server as the standby (after a promotion)", () => {
    const { onStandby } = copyStandby({ ...COPY, server: "app", slot: "opscrew_app" });
    expect(onStandby.command).toContain(
      '-S opscrew_app -R --checkpoint=fast -d "application_name=app"',
    );
  });

  it.each([
    ["app", { app: "Shop" }],
    ["app", { app: "shop;rm" }],
    ["database", { db: "db'" }],
    ["database", { db: "1db" }],
    ["server", { server: "standby x" }],
    ["server", { server: '"$(id)"' }],
    ["slot", { slot: "standby" }],
    ["slot", { slot: "opscrew_Stand" }],
    ["slot", { slot: "opscrew_a'b" }],
    ["address", { primary: "192.168.1.2" }],
    ["address", { primary: "10.200.4.2; id" }],
    ["address", { primary: "10.200.4" }],
    ["address", { primary: "" }],
  ])("refuses a bad %s (%j)", (_what, bad) => {
    expect(() => copyStandby({ ...COPY, ...bad })).toThrow(/replica/);
  });
});

describe("clearStandby", () => {
  it("stops the database and deletes its data folder's contents in a one-off container", () => {
    expect(clearStandby({ app: "shop", db: "db" })).toEqual({
      command:
        "cd '/srv/apps/shop' && docker compose stop 'db' && docker compose run --rm --no-deps --entrypoint sh 'db' -c 'find \"$PGDATA\" -mindepth 1 -delete'",
    });
  });

  it("refuses a bad name", () => {
    expect(() => clearStandby({ app: "shop", db: "db x" })).toThrow(/database/);
    expect(() => clearStandby({ app: "", db: "db" })).toThrow(/app/);
  });
});

describe("standbyFolder", () => {
  it("prints copy, empty or other for the data folder, from a one-off container, changing nothing", () => {
    expect(standbyFolder({ app: "shop", db: "db" })).toEqual({
      command:
        "cd '/srv/apps/shop' && docker compose run --rm --no-deps -T --entrypoint sh 'db' -c " +
        `'if [ -f "$PGDATA/standby.signal" ]; then echo copy; elif [ -z "$(ls -A "$PGDATA")" ]; then echo empty; else echo other; fi'`,
    });
  });

  it("refuses a bad name", () => {
    expect(() => standbyFolder({ app: "shop", db: "db x" })).toThrow(/database/);
  });
});

describe("dropSlot", () => {
  it("drops the slot on the primary only when it exists and is inactive", () => {
    expect(dropSlot({ app: "shop", db: "db", slot: "opscrew_standby" })).toEqual({
      command: `cd '/srv/apps/shop' && docker compose exec -T -e 'PGOPTIONS=${POSTGRES_SESSION} -c statement_timeout=10000' 'db' ${PSQL}`,
      input:
        "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = 'opscrew_standby' AND NOT active;\n",
    });
  });

  it("refuses a slot that is not one of OpsCrew's", () => {
    expect(() => dropSlot({ app: "shop", db: "db", slot: "other" })).toThrow(/slot/);
    expect(() => dropSlot({ app: "shop", db: "db", slot: "opscrew_x'; DROP" })).toThrow(/slot/);
  });
});

describe("fence", () => {
  it("turns the restart off on the database and its pooler, then stops both", () => {
    expect(fence({ app: "shop", db: "db", pooler: true })).toEqual({
      command:
        "cd '/srv/apps/shop' && ids=\"$(docker compose ps -aq 'db' 'db-pooler')\" && if [ -n \"$ids\" ]; then docker update --restart=no $ids && docker stop $ids; fi",
    });
  });

  it("fences the database alone when it has no pooler", () => {
    expect(fence({ app: "shop", db: "db", pooler: false }).command).toContain(
      "docker compose ps -aq 'db')",
    );
  });

  it("refuses a bad name", () => {
    expect(() => fence({ app: "shop", db: "DB", pooler: false })).toThrow(/database/);
    expect(restartPolicy({ app: "shop", db: "db" }).command).toMatch(
      /^cd \S*\/srv\/apps\/shop\S* && docker inspect -f '\{\{\.HostConfig\.RestartPolicy\.Name\}\}' "\$\(docker compose ps -aq \S*db\S*\)"$/,
    );
    expect(() => restartPolicy({ app: "shop", db: "DB" })).toThrow(/database/);
  });
});

describe("promote", () => {
  it("promotes the standby and fails unless it left recovery", () => {
    expect(promote({ app: "shop", db: "db" })).toEqual({
      command: `cd '/srv/apps/shop' && docker compose exec -T -e 'PGOPTIONS=${POSTGRES_SESSION} -c statement_timeout=90000' 'db' ${PSQL}`,
      input: `SELECT pg_promote(wait => true, wait_seconds => 60);\n${NOT_IN_RECOVERY_CHECK}\n`,
    });
    expect(NOT_IN_RECOVERY_CHECK).toBe(
      "DO $$BEGIN IF pg_is_in_recovery() THEN RAISE EXCEPTION 'the database is still a standby'; END IF; END$$;",
    );
  });

  it("refuses a bad name", () => {
    expect(() => promote({ app: "shop", db: "db;" })).toThrow(/database/);
  });
});

describe("proveWrite", () => {
  it("takes a transaction id (a standby refuses it), then checks recovery is over", () => {
    expect(proveWrite({ app: "shop", db: "db" })).toEqual({
      command: `cd '/srv/apps/shop' && docker compose exec -T -e 'PGOPTIONS=${POSTGRES_SESSION} -c statement_timeout=10000' 'db' ${PSQL}`,
      input: `SELECT txid_current();\n${NOT_IN_RECOVERY_CHECK}\n`,
    });
  });

  it("refuses a bad name", () => {
    expect(() => proveWrite({ app: "-shop", db: "db" })).toThrow(/app/);
  });
});

describe("no command holds a password", () => {
  it("has no secret-looking value in any text", () => {
    const texts = [
      copyStandby(COPY).onPrimary,
      copyStandby(COPY).onStandby,
      clearStandby(COPY),
      dropSlot(COPY),
      fence({ ...COPY, pooler: true }),
      promote(COPY),
      proveWrite(COPY),
    ].flatMap((c) => [c.command, c.input ?? ""]);
    for (const text of texts) {
      expect(text).not.toMatch(/password=(?!"\$OPSCREW_REPLICATOR_PASSWORD")/i);
      expect(text).not.toMatch(/PASSWORD WITH|ENCRYPTED/i);
    }
  });
});
