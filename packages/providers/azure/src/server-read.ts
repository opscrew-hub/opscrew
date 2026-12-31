/**
 * What `opscrew logs` and `status` read on the app's own virtual machine at Azure (feature 110): its
 * containers and their newest lines, through Azure's Run Command, as the deploys reach the server.
 * One script, always the same, which only reads; what is asked for goes beside it as its arguments.
 * Azure gives back the last 4,096 bytes of what a script writes, and runs one script at a time:
 * https://learn.microsoft.com/azure/virtual-machines/linux/run-command
 */
import { gunzipSync } from "node:zlib";
import { z } from "zod";

/** What the script may write: Azure's 4,096 bytes, without those that Azure puts around it. */
const MOST_BYTES = 3_600;
/** The most lines it looks at. */
const MOST_LINES = 1_000;

/** Its arguments: the Compose services with commas between, how many lines, and since when. */
export const SERVER_READ_SCRIPT = `timeout --kill-after=5 45 python3 -I - "$@" 2>/dev/null <<'OPSCREW_READ'
import base64, gzip, json, re, subprocess, sys

names, most, since = sys.argv[1:4]
if not re.fullmatch(r"[a-z0-9-]+(,[a-z0-9-]+)*", names) or not re.fullmatch(r"[0-9]{1,4}", most) or not re.fullmatch(r"[0-9]{1,12}", since):
    sys.exit(1)
names, most = names.split(","), int(most)
STAMP = re.compile(r"(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z) ?(.*)", re.S)

# Docker's own timestamps inside a line: one for each further part, and for each later start glued on.
INNER = re.compile(r"\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{9}Z(?= )")


def docker(*command):
    done = subprocess.run(["docker", *command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True, timeout=10, check=True)
    return done.stdout.splitlines()


# Of each container only what a status says: never its settings.
form = '{"id":{{json .Id}},"part":{{json (index .Config.Labels "com.docker.compose.service")}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"restarts":{{json .RestartCount}}}'
ids = docker("ps", "--all", "--quiet", "--no-trunc", "--filter", "label=com.docker.compose.project=opscrew", "--filter", "label=com.docker.compose.oneoff=False")
found = [json.loads(line) for line in docker("inspect", "--format", form, *ids)] if ids else []
found = [one for one in found if one["part"] in names]
def whole(kept, asked):
    """Without the lines whose start --tail may have cut off: Docker counts a long line's parts."""
    kept = sorted(kept, key=lambda line: line[0])
    entries = sum(line[2] for line in kept)
    reach = min(asked, entries) if sum(line[2] * 32 + line[3] for line in kept) > 2097152 else asked
    longest, out = 0, []
    for line in kept:
        cut = entries + longest >= reach
        entries -= line[2]
        longest = max(longest, line[2])
        if not cut:
            out.append(line)
    if kept and not out:
        out = [(kept[-1][0], "[OpsCrew left this line out: it is very long, and only a part of it could be read]", 1, 0)]
    return out


lines = []
for one in found if most else []:
    asked_for = most + 2
    command = ["docker", "logs", "--timestamps", "--tail", str(asked_for), *(["--since", since] if int(since) else []), one["id"]]
    kept = []
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace") as asked:
        for line in asked.stdout:
            read = STAMP.match(line)
            if read:
                text = read[2].rstrip("\\r\\n")
                parts = 1 + sum(stamp >= read[1] for stamp in INNER.findall(text))
                kept.append((read[1], text[:1000] + (" [cut by OpsCrew]" if len(text) > 1000 else ""), parts, len(text)))
    lines += [[line[0], one["part"], line[1]] for line in whole(kept, asked_for)[-most:]]
lines = sorted(lines, key=lambda line: line[0])[-most:] if most else []
parts = [{key: one[key] for key in ("part", "running", "restarting", "restarts")} for one in found]
count = len(lines)
while True:
    said = {"parts": parts, "lines": lines[len(lines) - count:], "more": count < len(lines)}
    packed = base64.b64encode(gzip.compress(json.dumps(said).encode())).decode()
    if len(packed) <= ${MOST_BYTES} or count == 0:
        break
    # The newest that fit: fewer each time.
    count = min(count - 1, count * ${MOST_BYTES} // len(packed) + 1)
print("opscrew-read " + packed + " end")
OPSCREW_READ
`;

const ServerSaidSchema = z.object({
  parts: z.array(
    z.object({
      part: z.string(),
      running: z.boolean(),
      restarting: z.boolean(),
      restarts: z.number(),
    }),
  ),
  /** The time, the Compose service and the text of each, oldest first. */
  lines: z.array(z.tuple([z.string(), z.string(), z.string()])),
  /** Whether older lines didn't fit. */
  more: z.boolean(),
});
export type ServerSaid = z.infer<typeof ServerSaidSchema>;

export interface ServerQuestion {
  /** Compose services from the plan: `app`, a worker's name or `cron`. */
  readonly names: readonly string[];
  /** How many lines; 0: how the containers do, alone. */
  readonly lines: number;
  readonly since?: Date;
}

/** The body of the Run Command that asks the server. */
export function serverReadRequest({ names, lines, since }: ServerQuestion) {
  for (const name of names) {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error("A part of the app has an unknown name.");
  }
  const most = Math.max(0, Math.min(Math.trunc(lines), MOST_LINES));
  const from = since === undefined ? 0 : Math.max(1, Math.trunc(since.getTime() / 1000));
  return {
    commandId: "RunShellScript",
    script: SERVER_READ_SCRIPT.split("\n"),
    parameters: [names.join(","), String(most), String(from)].map((value, index) => ({
      name: `arg${index + 1}`,
      value,
    })),
  };
}

const AnswerSchema = z.object({ value: z.array(z.object({ message: z.string().optional() })) });

/** What the server said, or `undefined` when the script didn't finish. */
export function serverSaid(answer: unknown): ServerSaid | undefined {
  const { data } = AnswerSchema.safeParse(answer);
  const packed = data?.value
    .map(({ message = "" }) => /opscrew-read ([A-Za-z0-9+/=]+) end/.exec(message)?.[1])
    .find((one) => one !== undefined);
  if (packed === undefined) return undefined;
  try {
    const text = gunzipSync(Buffer.from(packed, "base64"), { maxOutputLength: 4_000_000 });
    return ServerSaidSchema.safeParse(JSON.parse(text.toString("utf8"))).data;
  } catch {
    return undefined;
  }
}
