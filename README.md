<div align="center">

<img src="public/apple-touch-icon.png" width="72" height="72" alt="reach">

# reach

**Run commands on remote machines over HTTPS.**

[![Deploy](https://github.com/Stoffbergie/reach/actions/workflows/deploy.yml/badge.svg)](https://github.com/Stoffbergie/reach/actions/workflows/deploy.yml)
[![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-111?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)
[![Agents](https://img.shields.io/badge/agents-sh%20%C2%B7%20PowerShell-111)](#start-the-agent)
[![License: MIT](https://img.shields.io/badge/license-MIT-111)](./LICENSE)

[Website](https://reach.stoff.dev) · [How it works](#how-it-works) · [Issues](https://github.com/Stoffbergie/reach/issues)

<img src="docs/demo.svg" alt="A terminal starts the reach agent with curl, gets a session code, runs uname and a failing ls through it with curl, gets the JSON result and ends the session.">

</div>

---

Paste one line on the machine you want to reach. It prints a code. Send commands to that code with curl from anywhere and get the output back. When you're done, press Ctrl+C and the session is gone.

```console
# On the machine you want to reach
$ curl -sS https://reach.stoff.dev | sh
Session: 1234abcd (copied to clipboard)
Stop anytime: Ctrl+C

# From anywhere
$ curl https://reach.stoff.dev/1234abcd -d 'uname -sr'
Linux 6.8.0-45-generic
```

## Features

- **Nothing to install.** The agent is plain POSIX sh or PowerShell, piped straight from curl.
- **Outbound only.** The target only makes HTTPS requests, so it works behind NAT and firewalls that block inbound traffic.
- **Text for people, JSON for machines.** Plain output by default. Ask for JSON to get the exit code, stdout and stderr separately.
- **Safe to run in parallel.** Commands run one at a time and every result goes back to the request that sent it. When the order matters, wait for each answer.
- **Gone when you're done.** Ctrl+C or `DELETE` ends the session. Sessions expire after 2 hours and delete themselves.
- **No command history on the relay.** Commands and output pass through the service's memory only; it stores session details. Agents use local temporary files.

## Start the agent

```sh
curl -sS https://reach.stoff.dev | sh     # macOS and Linux
irm https://reach.stoff.dev | iex         # Windows PowerShell
```

The agent prints an 8-character code and copies it to your clipboard.

### Prepare it for someone else

Make the code first, so the other person only runs one line and sends nothing back:

```console
$ curl -X POST https://reach.stoff.dev/prepare
Session: 1234abcd

Send one of these to the person at the machine:

macOS and Linux:     curl -sS https://reach.stoff.dev/1234abcd/join | sh
Windows PowerShell:  irm https://reach.stoff.dev/1234abcd/join | iex
Either, in a browser: https://reach.stoff.dev/1234abcd/join
```

Commands you send before they run it wait, and start the moment the machine connects. The link works once, within 24 hours. It contains the code, so send it privately.

## Send commands

| Do this                      | With                                                              |
| ---------------------------- | ----------------------------------------------------------------- |
| Run a command                | `curl https://reach.stoff.dev/<code> -d pwd`                      |
| Pick a directory and timeout | `curl 'https://reach.stoff.dev/<code>?cwd=/tmp&timeout=10' -d ls` |
| Run a script file            | `curl https://reach.stoff.dev/<code> --data-binary @deploy.sh`    |
| Check the session            | `curl https://reach.stoff.dev/<code>`                             |
| End the session              | `curl -X DELETE https://reach.stoff.dev/<code>`                   |

Output comes back exactly as the command wrote it, binary included, stdout then stderr, with the exit code in the `X-Exit-Code` header. A command that hits its timeout (default 30 seconds, up to 50) returns exit code 124 with `Command timed out after N seconds` on stderr.

The session check returns JSON with `code`, `shell` (`sh` or `powershell`), `platform`, `connected`, `waiting` (prepared, nobody has connected yet) and `expiresAt`.

<details>
<summary><strong>For scripts and AI agents</strong></summary>

<br>

Ask for JSON to get the exit code, stdout and stderr separately:

```sh
curl https://reach.stoff.dev/<code> -H 'Accept: application/json' -d 'npm test'
```

```json
{ "exitCode": 0, "stdout": "...", "stderr": "" }
```

Send JSON instead of a raw body and query string:

```sh
curl https://reach.stoff.dev/<code> \
  -H 'Content-Type: application/json' \
  -d '{"command": "npm test", "cwd": "/app", "timeout": 50}'
```

Errors are plain text with a status code:

| Status | Meaning                                                      |
| ------ | ------------------------------------------------------------ |
| 400    | Empty command or invalid JSON                                |
| 404    | Unknown or expired session                                   |
| 410    | Session ended                                                |
| 409    | Prepared link already used                                   |
| 413    | Command over 64 KB or output over 1 MB                       |
| 429    | More than 300 lookups a minute from your IP or IPv6 /64      |
| 503    | Machine not connected or still busy; the command did not run |
| 504    | No result in time; the command may have run                  |

Check `shell` in the session status before choosing command syntax. The top of each agent script carries the usage, so `curl https://reach.stoff.dev` explains itself. The full guide is at [`/llms.txt`](https://reach.stoff.dev/llms.txt) and `/SKILL.md`: recipes for long jobs, files, large output and PowerShell, and what every error means.

</details>

## Security

The 8-character code is the only key to the session. Treat it like a password, share it only with whoever needs the shell, and end the session when you're done. Each IPv4 address or IPv6 /64 network gets 300 session lookups a minute, so codes can't be guessed. Commands run as the user who started the agent, with that user's permissions.

## Limits

| Item                 | Limit        |
| -------------------- | ------------ |
| Session              | 2 hours      |
| Unused prepared link | 24 hours     |
| Command              | 64 KB        |
| Output               | 1 MB         |
| Timeout              | 1-50 seconds |

## How it works

```mermaid
sequenceDiagram
    participant Target as "Target shell"
    participant Session as "Worker + Durable Object"
    participant Sender as "Sender"

    Target->>Session: "GET / | sh"
    Target->>Session: "POST / (create session, get code)"
    Target->>Session: "GET /code/next (long poll)"
    Sender->>Session: "POST /code"
    Session-->>Target: "command"
    Target->>Target: "run it"
    Target->>Session: "POST /code/result/id"
    Session-->>Sender: "output"
```

One Cloudflare Worker serves the agent, the website and the API. Each session is a Durable Object named after its code: it holds the session, queues commands in order, matches every result to its sender, and deletes itself with an alarm when the session expires. The agent long-polls for work, so it never needs an open port.

## Development

Requires [Vite+](https://viteplus.dev). Docker is only needed for the container tests.

```sh
vp install
vp dev
curl -sS http://127.0.0.1:8787 | sh
```

| Command                  | What it does                                                                |
| ------------------------ | --------------------------------------------------------------------------- |
| `vp dev`                 | Run the Worker locally                                                      |
| `vp check`               | Format, lint and type-check (also runs on every commit)                     |
| `vp test`                | End-to-end tests against the real Worker with real sh and PowerShell agents |
| `vp run test:containers` | Run the agent in Alpine, Debian and Ubuntu containers                       |
| `vp build`               | Build the Worker for deployment                                             |

Pushing to `main` runs the checks, deploys to Cloudflare and smoke-tests production with a real agent.

## License

[MIT](./LICENSE) © Dirk Beukes
