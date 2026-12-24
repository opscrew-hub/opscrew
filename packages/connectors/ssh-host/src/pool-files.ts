/**
 * The two files the scaling controller and `opscrew-pool@<app>` tell each other with (feature 100), and
 * how a script reads each: whole and from this start of `app` (`boot`, from `BOOT_ID_SH`), or not at all.
 */

/** In `.controllers`: what the scaling controller wants, and what the pool's program says of each slot. */
export const POOL_WANTED_FILE = "pool.wanted";
export const POOL_SLOTS_FILE = "pool.slots";

/** Prints a whole `pool.slots` of this start as `<name> <state> <server's id>` lines; fails for any other. */
export const SLOTS_AWK = `
  NR == 1 { if ($0 !~ /^slots 1 [0-9]+ [0-9a-f-]+ ([0-9]+|-)$/ || $4 != boot) bad = 1; next }
  end { bad = 1 }
  $0 == "end" { end = 1; next }
  $0 !~ /^[a-z][a-z0-9-]* (none|waiting|asked|unsure|making|ready|spare|down|leaving|deleting) [^ ]+ (used|new) ([0-9]+|-) ([0-9]+|-) ([0-9]+|-) [0-9]+$/ || seen[$1]++ { bad = 1 }
  { out = out $1 " " $2 " " $3 "\\n" }
  END { if (bad || !end) exit 1; printf "%s", out }
`;

/**
 * Prints what the program's last list had of the pool, whatever start of `app` it is from: `<name>/<server's
 * id>` lines, with `-` as the id where there is no server, but an address, a disk or a create that may
 * still become one.
 */
export const LISTED_AWK = `NR != 1 && NF == 8 && $2 != "none" && $2 != "waiting" { print $1 "/" ($2 == "asked" || $2 == "unsure" ? "-" : $3) }`;

/** Prints the lines of a whole `pool.wanted` of this start, and fails for any other. */
export const WANTED_AWK = `
  NR == 1 { if ($0 != "wanted 1 " boot) bad = 1; next }
  end { bad = 1 }
  $0 == "end" { end = 1; next }
  $0 !~ /^[a-z][a-z0-9-]* (used|gone|new( [^ ]+ [0-9]+ [0-9]+)?|failed [^ ]+)$/ || seen[$1]++ { bad = 1 }
  { out = out $0 "\\n" }
  END { if (bad || !end) exit 1; printf "%s", out }
`;

/**
 * In `.controllers`, root's: there while an install tries one server (`./pool-rehearsal`), which holds a
 * lock on it the whole time. When nobody holds it that try was cut off, and the pool's program takes
 * the server away by itself.
 */
export const POOL_REHEARSAL_FILE = "pool.rehearsal";
