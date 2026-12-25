# Contract: the settings list of a game's file (`game-settings`, version 1)

What `opscrew game settings [file] --json` prints and the MCP tool `opscrew_game_settings` returns as
structured content (spec FR-8979 to FR-8986). The hosted dashboard reads the same shape. The code's
types are `GameSettingsReport` in `@opscrew/agents` (`src/game-settings/report.ts`).

`version` is `1`. A field that changes its meaning or goes raises it; a new optional field, a new
format or a new error code doesn't. A reader ignores fields it doesn't know.

**No value from the file is in any of these shapes**, whatever the setting's name.

## The files that could hold settings (no file named)

```json
{
  "version": 1,
  "files": [
    { "root": "data", "path": "server.properties", "size": 1210 },
    { "root": "home", "path": ".config/Epic/Game/Saved/Config/LinuxServer/Game.ini", "size": 0 }
  ],
  "more": false,
  "hidden": 0
}
```

- `root`: where `path` starts, as in a typed entry: `data`, or `home` for a bare-metal game's home folder.
- `size`: in bytes.
- `more`: `true` when there are more than 500 files or the search ran out of time. It never looks deeper
  than eight folders, and doesn't say when it left something out for that.
- `hidden`: files left out because their name isn't safe to show.
- Files nearest to the top come first; at the same depth, those in `data` before those in `home`.

## The settings of one file

```json
{
  "version": 1,
  "file": { "root": "data", "path": "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini" },
  "format": "ini",
  "settings": [
    { "pointer": "/ServerSettings/DifficultyOffset", "access": "read-write", "type": "number",
      "min": -9007199254740991, "max": 9007199254740991 },
    { "pointer": "/ServerSettings/ServerPVE", "access": "read-write", "type": "boolean",
      "text": ["True", "False"] },
    { "pointer": "/ServerSettings/RCONPort", "access": "read", "type": "integer",
      "min": -9007199254740991, "max": 9007199254740991 },
    { "pointer": "/SessionSettings/MOTD", "access": "read-write", "type": "string", "maxLength": 256 }
  ],
  "hidden": 2,
  "withoutValue": 0,
  "unplaced": 1
}
```

- Each of `settings` is a complete typed field: it can go into `writableConfigs[].fields` as it is,
  without `empty` when it has one.
- `empty`: `true` on a name without a value, left out on every other setting. Only
  `opscrew game settings <file> --show-empty` gives such entries, after the settings with a value. The
  mark is no part of the field, and a plan refuses it there. A reader may ignore it.
- `access` is the most a grant may give. `read` means a plan refuses `read-write` for it.
- `text`: how the file spells true and false. Left out when it is `true` and `false`.
- `format`: a file that could be OpenRA's or another YAML shows as `yaml`; ask again with `--format`.
- `hidden`: settings left out because their name is shaped like a secret, or their value is, holds or
  looks like one.
- `withoutValue`: how many names stand in the file without a value, as many of Unturned's do, whether
  they are listed or not. They are in `settings` only with `--show-empty`, because a stray word, a
  password too, looks the same, and such a word can be part of a text that isn't a setting. The flag
  lists them only when the format is certain: something in the file is in a block, or `--format` was
  given. Otherwise it changes nothing. A name shaped like a secret or a token is never listed, only
  counted in `hidden`. `--allow` takes a name the person knows, with or without the flag, and it counts
  as text. The MCP tool has no such flag and gives only the number. A name followed only by `=`
  signs counts here too, and so does `name=` in a file where nothing has a value.
- `unplaced`: lists, blocks and values that no grant can name or the format can't place.
- `file.path`, `file.root` and `format` are the typed entry's `path`, `root` and `format`.

`--allow` takes a pointer with its leading `/` or without it, since Git Bash on Windows rewrites an
argument that starts with `/`. A program that shows a command to copy leaves the `/` out, and shows none
for a name that isn't safe in a shell, such as `$(id)`. The pointers here always have the `/`.

With `--allow`, `--allow-all`, `--as-text`, `--require-stopped` or `--no-require-stopped`, the same
shape has `granted` too. The MCP tool never grants, so it
never has it.

`--allow-all` grants every setting with a value, and the names without one only together with
`--show-empty`. A plan grants at most 200 settings of one file; above that the answer is `not-granted`.

```json
{
  "granted": {
    "file": "opscrew/declared.yaml",
    "added": ["/ServerSettings/DifficultyOffset"],
    "kept": [],
    "retyped": [],
    "requireStopped": false,
    "requireStoppedChanged": false,
    "next": ["Run `opscrew design` to take the grant into the plan.", "Run `opscrew provision`: …"]
  }
}
```

- `file`: where the grant was written, from the project's folder: `opscrew/declared.yaml` for a
  bare-metal game, `opscrew/plan.yaml` for one in Docker, whose typed grants come only from the plan.
- `added` and `kept`: the pointers written now, and the chosen ones that were already granted.
- `retyped`: settings already granted that `--as-text` made text, as `{ "pointer", "from", "dropped" }`:
  the type before, and the limits that went with it.
- `requireStopped`: whether the agent changes this file only while the game is stopped, as the grant
  says now (`--require-stopped`, `--no-require-stopped`). `requireStoppedChanged`: whether this run
  changed that.
- `next`: what to run, in plain English. Empty when nothing changed. The grant takes effect only
  with a plan approved by its hash.

## An error

```json
{ "version": 1, "error": { "code": "no-format", "message": "OpsCrew can't read this file: …", "line": 12 } }
```

`message` is plain English, says what to do next, and holds nothing of the file. `line` and `formats`
are there only where the table says so.

| `code` | When | Extra |
|---|---|---|
| `not-a-game-server` | The app has no game server. | |
| `no-agent` | A Docker game without the game agent, so its data folder isn't known. | |
| `moving` | The game is being moved between Docker and bare metal. | |
| `no-login` | No login reaches the server from here. | |
| `path-refused` | No plan could grant this path: its extension, or a file the plan's checks refuse. | |
| `no-such-file` | The file isn't there. | |
| `not-readable` | A link, a folder, a pipe, another hard link, or another user's file. | |
| `too-large` | The file is over 1 MiB. | |
| `no-format` | No format reads the whole file. | `line`, when the reason has one |
| `several-formats` | Formats read it differently. Ask again with `--format`. | `formats`: their names |
| `not-listed` | `--allow` or `--as-text` names a setting the list doesn't have. Nothing was changed. | |
| `not-granted` | The plan's checks or an entry already there refuse the grant. Nothing was changed. | |
| `server-error` | The server couldn't run the read. | |
| `failed` | Any other error OpsCrew explains, such as a missing plan. | |

The command exits with 0 for a list, 1 for a refusal and 2 for `failed`.
