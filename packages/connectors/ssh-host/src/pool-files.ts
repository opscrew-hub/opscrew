/**
 * The two files the scaling controller and `opscrew-pool@<app>` tell each other with (feature 100), and
 * how a script reads each: whole, or not at all.
 */

/** In `.controllers`: what the scaling controller wants, and what the pool's program says of each slot. */
export const POOL_WANTED_FILE = "pool.wanted";
export const POOL_SLOTS_FILE = "pool.slots";

/** Prints a whole `pool.slots` as `<name> <state> <server's id>` lines, and fails for any other. */
export const SLOTS_AWK = `
  NR == 1 { if ($0 !~ /^slots 1 [0-9]+$/) bad = 1; next }
  end { bad = 1 }
  $0 == "end" { end = 1; next }
  $0 !~ /^[a-z][a-z0-9-]* (none|waiting|asked|unsure|making|ready|spare|down|leaving|deleting) [^ ]+ (used|new) ([0-9]+|-) ([0-9]+|-) ([0-9]+|-) [0-9]+$/ || seen[$1]++ { bad = 1 }
  { out = out $1 " " $2 " " $3 "\\n" }
  END { if (bad || !end) exit 1; printf "%s", out }
`;

/** Prints the lines of a whole `pool.wanted`, and fails for any other. */
export const WANTED_AWK = `
  NR == 1 { if ($0 != "wanted 1") bad = 1; next }
  end { bad = 1 }
  $0 == "end" { end = 1; next }
  $0 !~ /^[a-z][a-z0-9-]* (used|gone|new( [^ ]+ [0-9]+ [0-9]+)?|failed [^ ]+)$/ || seen[$1]++ { bad = 1 }
  { out = out $0 "\\n" }
  END { if (bad || !end) exit 1; printf "%s", out }
`;
