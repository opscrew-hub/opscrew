import { describe, expect, it } from "vitest";
import * as iacTemplates from "../index";
import { HEREDOC, heredoc, runLines } from "./dockerfile";

describe("heredoc", () => {
  it("writes a file with a COPY heredoc, executable for a script", () => {
    expect(heredoc("/etc/app.ini", "a = 1\nb = 2\n\n")).toEqual([
      `COPY <<'${HEREDOC}' /etc/app.ini`,
      "a = 1\nb = 2",
      HEREDOC,
    ]);
    expect(heredoc("/usr/local/bin/start.sh", "#!/bin/sh\nexec app\n")).toEqual([
      `COPY --chmod=755 <<'${HEREDOC}' /usr/local/bin/start.sh`,
      "#!/bin/sh\nexec app",
      HEREDOC,
    ]);
  });

  it("refuses content with its end marker or a line a Dockerfile reading takes for a FROM", () => {
    expect(() => heredoc("/etc/a", `x\n${HEREDOC}\ny`)).toThrow(
      `OpsCrew's file /etc/a has a line a Dockerfile heredoc can't hold: ${HEREDOC}`,
    );
    expect(() => heredoc("/etc/b", "x\n  FROM scratch")).toThrow(/heredoc can't hold: {3}FROM/);
  });
});

describe("runLines", () => {
  it("joins steps into one RUN, each after the first on its own && line", () => {
    expect(runLines(["apk add x", "make", "make install"])).toEqual([
      "RUN apk add x \\",
      "    && make \\",
      "    && make install",
    ]);
    expect(runLines(["true"])).toEqual(["RUN true"]);
  });
});

describe("the package's root", () => {
  it("keeps the Dockerfile helpers internal", () => {
    for (const name of ["heredoc", "runLines", "HEREDOC"]) {
      expect(iacTemplates).not.toHaveProperty(name);
    }
  });
});
