// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * The deploy's edge step where a copy is cut short (#789): every app on the server is served from
 * the edge's files, so each is the earlier one or the new one, whole.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EDGE_CASES, type EdgeCase, edgeStep, writeEdgeCase } from "./__fixtures__/edge-disk";
import { scalingPlan } from "./__fixtures__/scaling";
import { fakeBin, runSh, shWorks } from "./__fixtures__/sh";
import { switchCommands } from "./switch";

/** `cp` that stops halfway through a file for the targets in `$CUT`, and has no room after `full`. */
const CP = `#!/bin/sh
if [ -e "$WORK/full" ]; then exit 1; fi
for to do :; done
case "$to" in
  $CUT)
    from="$1"
    if [ -f "$from" ]; then head -c 40 "$from" > "$to"; fi
    echo "cp: error writing '$to': No space left on device" >&2
    exit 1 ;;
esac
PATH="\${PATH#*:}" exec cp "$@"`;
/** Docker, which doesn't start the edge where `$REFUSE` is set; the disk is full from then on. */
const DOCKER = `#!/bin/sh
case "$*" in *" up -d "*) if [ -n "$REFUSE" ]; then touch "$WORK/full"; exit 1; fi ;; esac
exit 0`;

describe.skipIf(!shWorks())("the edge step on a full disk", () => {
  let work = "";
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-edge-disk-")).replaceAll("\\", "/");
    fakeBin(work, { cp: CP, docker: DOCKER, flock: "#!/bin/sh\nexit 0" });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const run = (one: EdgeCase, env: { CUT?: string; REFUSE?: string }) =>
    runSh(edgeStep(one), [], {
      WORK: work,
      CUT: "none",
      REFUSE: "",
      OPSCREW_APPS_DIR: `${work}/apps`,
      OPSCREW_EDGE_DIR: `${work}/edge`,
      ...env,
    });
  const edge = () =>
    Object.fromEntries(
      readdirSync(join(work, "edge"), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && ![".lock", ".env"].includes(entry.name))
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [
            path.slice(work.length + "/edge/".length).replaceAll("\\", "/"),
            readFileSync(path, "utf8"),
          ];
        }),
    );

  it.each(EDGE_CASES)("changes nothing when its files don't fit: $name", (one) => {
    writeEdgeCase(work, one);
    const before = edge();
    const result = run(one, { CUT: "*/.room-shop/*" });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain("The server's disk is full, so its shared edge");
    expect(edge()).toEqual(before);
  });

  it.each(EDGE_CASES)("leaves no file cut short when one copy is: $name", (one) => {
    for (const cut of ["*/compose.yaml*", "*/sites/shop.*"]) {
      writeEdgeCase(work, one);
      const before = edge();
      const result = run(one, { CUT: cut });
      expect(result.status, result.output).not.toBe(0);
      const after = edge();
      for (const [file, text] of Object.entries(before)) {
        if (!file.match(cut === "*/compose.yaml*" ? /^compose/ : /^sites/)) continue;
        expect(after[file], file).toBe(text);
      }
      expect(Object.keys(after).filter((file) => /^(compose|sites).*\.new/.test(file))).toEqual([]);
    }
  });

  it.each(EDGE_CASES)("puts the earlier files back without room for a copy: $name", (one) => {
    writeEdgeCase(work, one);
    const before = edge();
    const result = run(one, { REFUSE: "1" });
    expect(result.status, result.output).toBe(1);
    const after = edge();
    for (const [file, text] of Object.entries(before)) {
      // The edge's own file goes back only after a switch of the proxy.
      if (file.endsWith(".new") || (file === "compose.yaml" && one.proxy === one.from)) continue;
      expect(after[file], file).toBe(text);
    }
  });

  it.each(EDGE_CASES)("puts every new file in place when there is room: $name", (one) => {
    writeEdgeCase(work, one);
    const result = run(one, {});
    expect(result.status, result.output).toBe(0);
    for (const [file, text] of Object.entries(edge())) expect(text, file).toContain("# new ");
  });

  it("leaves out the copies without traffic before the site file is the live one", () => {
    const script = switchCommands(scalingPlan(), []).join("\n");
    expect(script).toMatch(
      /^ +put edge\/sites\/\S+ "\$EDGE_DIR"\/sites\/\S+ filter_active_upstreams$/m,
    );
    expect(script).not.toMatch(/^ *filter_active_upstreams "\$EDGE_DIR"/m);
  });
});
