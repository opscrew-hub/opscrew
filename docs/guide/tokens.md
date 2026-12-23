# Your provider tokens

OpsCrew reaches your clouds, your domains and GitHub with your own tokens: `HCLOUD_TOKEN`,
`CLOUDFLARE_API_TOKEN`, `GITHUB_TOKEN` and the others the guide's pages name. It reads them from
two places: the environment, and a credentials file on your computer that only you can open.

The file is what lets you add a token while your AI app is already running. An AI app starts
OpsCrew's server with the environment it had when it started, so a token you export afterwards
never reaches it. A token you store in the file does, at the next tool call, with no restart.

## Store a token

```bash
npx opscrew credentials set CLOUDFLARE_API_TOKEN
```

On a terminal it asks for the value at a hidden prompt: paste the token and press Enter. From a
script, pipe it in, one line:

```bash
printf '%s\n' "$TOKEN" | npx opscrew credentials set CLOUDFLARE_API_TOKEN
```

The value never goes on the command line, where your shell's history and other programs could see
it. `set` refuses:

- a name that isn't one of OpsCrew's tokens (`npx opscrew credentials list` shows them);
- an empty value, or one with a line break: a token is one line;
- a run with neither a terminal nor a pipe to read from.

Setting a token again replaces its value.

## See and remove tokens

```bash
npx opscrew credentials list
npx opscrew credentials remove CLOUDFLARE_API_TOKEN
```

`list` shows every token name OpsCrew uses and where each one comes from: `environment`, `file` or
`missing`. It never shows a value. `environment` means the environment of the terminal you run it
in, which can differ from your AI app's: a variable set in the AI app's own settings wins there.
`remove` deletes the token from the file; a token set in the environment stays set there.

## Which value wins

The environment first, then the file. When a token is set in both, OpsCrew uses the environment's
value, so a token you export for one terminal session overrides the stored one without changing
it.

OpsCrew reads both each time it needs a token, in the CLI and in the MCP server, so a change to the
file counts from the next command or tool call. It never reads tokens from your repository's `.env`
or from `OPSCREW_APP_ENV_FILE`, which hold your app's own settings.

## With an AI app

When a tool needs a token you haven't set, its error names the variable and the command to run:

1. In your own terminal, run the command the error gives, such as
   `npx opscrew credentials set HCLOUD_TOKEN`, and paste the token at the prompt.
2. Ask the AI app to try again. The next tool call uses the token; you don't restart the app.

Never paste a token into the chat. No OpsCrew tool takes a token or writes the credentials file:
the token goes from your terminal to the file, and from the file to OpsCrew, without passing
through the model. Tool results, logs and audit entries never contain its value.

## The file

The file is `credentials.env` in OpsCrew's folder for your user: `~/.opscrew/credentials.env`
(`%USERPROFILE%\.opscrew\credentials.env` on Windows), or in the folder `OPSCREW_HOME` names when
you set it. It is never inside a repository.

- **Its lines:** one `NAME=value` per token, with no quotes. Blank lines and `#` comments are kept
  when OpsCrew rewrites it. A line with any other name is ignored, with a warning that names its
  line number but never its text.
- **Owner-only:** OpsCrew writes it so only you can open it: mode `0600` on Linux and macOS, and on
  Windows an access list that lets in only you and SYSTEM, as it does for private keys. Each change
  goes to a temporary file in the same folder first, then replaces the file in one step.
- **Refused when others can read it:** OpsCrew won't read a file that other users on the computer
  may be able to open, and says how to fix it (`chmod 600` on Linux and macOS, an `icacls` command
  on Windows). If it can't make the file owner-only (on Windows, a folder on a drive that isn't
  NTFS), it saves nothing.

To stop using the file, remove each token with `npx opscrew credentials remove`, or delete the
file.
