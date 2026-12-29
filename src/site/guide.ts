import {
  agentReturnMs,
  defaultCommandTimeoutSeconds,
  maxCommandBytes,
  maxCommandTimeoutSeconds,
  maxResultBytes,
  nextWaitMs,
  pickupCheckMs,
  preparedHoldMs,
  preparedTtlMs,
  resultGraceMs,
  sessionTtlMs
} from "../shared/config";
import { startCommands } from "./pages";

const maxCommandSize = `${maxCommandBytes / 1024} KB`;
const maxOutputSize = `${maxResultBytes / 1024 / 1024} MB`;
const sessionLength = `${sessionTtlMs / 3_600_000} hours`;
const preparedHours = preparedTtlMs / 3_600_000;
const preparedHoldMinutes = preparedHoldMs / 60_000;
const lostNetworkSeconds = (nextWaitMs + agentReturnMs) / 1000;
const pickupSeconds = pickupCheckMs / 1000;
const resultGraceSeconds = resultGraceMs / 1000;

/** The full guide for AI agents and scripts, served at /llms.txt and /SKILL.md. Every example in it is meant to be copied as is. */
export function guide(origin: string): string {
  const { sh, powershell } = startCommands(origin);
  return `---
name: reach
description: Run commands on a remote machine over HTTPS with curl. Use when you need a shell on a machine you cannot SSH into, or to copy files to or from it.
---

# reach

A small agent on the remote machine waits for commands. You send them with curl and get the output back. There is nothing to install and no account.

## Quick start

1. Someone at the remote machine runs one line and leaves it running. It prints \`Session: <code>\`.

   \`\`\`sh
   ${sh}     # macOS and Linux
   ${powershell}         # Windows PowerShell
   \`\`\`

   Never run that line on your own computer: it gives whoever has the code a shell there.

2. Send commands from anywhere:

   \`\`\`sh
   curl -sS ${origin}/<code> -H 'Accept: application/json' -d 'pwd'
   \`\`\`

   \`\`\`json
   {"exitCode":0,"stdout":"/home/ann\\n","stderr":""}
   \`\`\`

3. End the session when every command and download has finished. The code stops working for good, and the agent exits.

   \`\`\`sh
   curl -sS -X DELETE ${origin}/<code>
   \`\`\`

The code is the only key. Treat it like a password.

If the person is not at the machine yet, prepare the connection first: see "Connect the moment someone runs your line".

## How commands run

- Each command starts a fresh shell. The directory and variables do not carry over, so set them every time: \`-d '. ./env.sh && ./build'\` with \`?cwd=/srv/app\` on the URL. If that directory does not exist, the command does not run: you get exit code 1 and \`Working directory does not exist\` on stderr.
- Commands run in \`sh\`, or in PowerShell when the session status says \`"shell":"powershell"\`. In many \`sh\` shells \`command -v a b\` looks up only \`a\`, so check for tools one at a time. A \`#!/bin/bash\` line at the top of the text you send is ignored: see "Run a bash script". Scripts already on the machine run as usual.
- Commands run one at a time. When the order matters, wait for each answer before you send the next: commands sent together can run in any order. To do anything else while a long command runs, start the long one in the background: see "Run a long job".
- Commands have no stdin. Anything that prompts gets end of file: see "Send quotes safely, or answer a program that asks questions".
- The time limit is ${defaultCommandTimeoutSeconds} seconds. Set 1 to ${maxCommandTimeoutSeconds} with \`?timeout=${maxCommandTimeoutSeconds}\`. At the limit, the command and everything it started in the foreground is killed. You still get the output so far, with exit code 124. Let your own HTTP client wait at least 120 seconds, because a command may first wait for an earlier one.
- HTTP 200 means you have the command's result, whatever its exit code. Any other status is an error from reach: see "Errors".
- Use \`--data-raw\` for a command that starts with \`@\`, and \`--data-binary @script.sh\` to send a script file with its newlines.
- Without \`Accept: application/json\` you get the raw bytes, stdout then stderr, and the exit code in the \`X-Exit-Code\` header. Use that for binary output from macOS and Linux: JSON replaces bytes that are not UTF-8.

## Recipes

These use \`URL=${origin}/<code>\`. The shell recipes need only tools that come with macOS and Linux, including \`base64\` and \`cksum\`. "Run a bash script" also needs \`bash\`, which a small Linux such as Alpine does not have.

### Connect the moment someone runs your line

Use this when the person is not at the machine yet. They run one line and send nothing back.

\`\`\`sh
curl -sS -X POST ${origin}/prepare -H 'Accept: application/json'
\`\`\`

\`\`\`json
{"code":"<code>","link":"${origin}/<code>/join","sh":"curl -sS ${origin}/<code>/join | sh","powershell":"irm ${origin}/<code>/join | iex"}
\`\`\`

Give your user \`sh\` (macOS and Linux) or \`powershell\` (Windows) to send on. If you do not know the system, give them \`link\`: in a browser it shows both lines. Then start this in the background. It finishes the moment the machine connects, which is your signal to carry on:

\`\`\`sh
curl -fsS --retry 300 --retry-delay 1 "$URL" -d 'echo connected'
\`\`\`

- Any command sent before the machine connects waits up to ${preparedHoldMinutes} minutes for it, then answers 503 without running. \`--retry\` sends it again. It also resends after a 504, when the command may have run, so use it only on a command that is safe to run twice.
- To queue real work, add \`&&\` after that line and put one curl per command below it in the same background script. With \`&&\`, nothing more is sent if the wait fails, such as when the link expires. If you stop curl while a command waits, the command does not run.
- \`shell\` and \`platform\` in the session status are empty until the machine connects. Check \`shell\` before you send anything that differs between sh and PowerShell.
- The link works once, within ${preparedHours} hours. It contains the code, so send it privately. The ${sessionLength} of the session start when the machine connects.

### Run a long job (over ${maxCommandTimeoutSeconds} seconds), or watch a job while it runs

Start it in the background. \`mkdir\` fails if the job was already started, so sending this twice cannot run it twice. The job keeps running if the session ends.

\`\`\`sh
curl -sS "$URL" --data-binary @- <<'EOF'
mkdir /tmp/job1 || exit 1
nohup sh -c './long-job > /tmp/job1/out 2>&1; echo $? > /tmp/job1/exit' </dev/null >/dev/null 2>&1 &
EOF
\`\`\`

Wait for it. Repeat this until it prints an exit code instead of \`running\`:

\`\`\`sh
curl -sS "$URL?timeout=50" -d 'n=0; until [ -s /tmp/job1/exit ] || [ $n -ge 45 ]; do sleep 1; n=$((n+1)); done; tail -n 5 /tmp/job1/out; cat /tmp/job1/exit 2>/dev/null || echo running'
\`\`\`

A server that should stay up needs one line, and it also keeps running after the session ends: \`nohup ./server > /tmp/server.log 2>&1 </dev/null &\`.

### Send quotes safely, or answer a program that asks questions

Send the command as a heredoc. Nothing between the \`EOF\` lines is changed on the way, so quote it as you would on the machine itself:

\`\`\`sh
curl -sS "$URL" -H 'Accept: application/json' --data-binary @- <<'EOF'
./install <<'ANSWERS'
Ann's "shop" for $5
8080
y
ANSWERS
EOF
\`\`\`

### Run a bash script, or give a command input

The script and its input can be about 45 KB together. Send a larger file first, with the next recipe.

\`\`\`sh
{ echo "base64 -d <<'EOF' > /tmp/job.sh"; base64 < job.sh; echo EOF
  echo "base64 -d <<'EOF' | bash /tmp/job.sh"; base64 < input.csv; echo EOF; } |
  curl -sS "$URL" -H 'Accept: application/json' --data-binary @-
\`\`\`

### Send a file

A command holds up to ${maxCommandSize} (${maxCommandBytes.toLocaleString("en-US")} bytes), so larger files go in parts. This copies \`app.tgz\` to \`/tmp/app.tgz\`. The two checksums must match. If they differ, run all of it again:

\`\`\`sh
parts=$(mktemp -d)
split -a 4 -b 45000 app.tgz "$parts/"
curl -fsS --retry 3 "$URL" -d 'rm -rf /tmp/app.parts; mkdir /tmp/app.parts'
for part in "$parts"/*; do
  { echo "base64 -d <<'EOF' > /tmp/app.parts/\${part##*/}"; base64 < "$part"; echo EOF; } | curl -fsS --retry 3 "$URL" --data-binary @- || break
done
rm -r "$parts"
cksum app.tgz
curl -fsS --retry 3 "$URL" -d 'cat /tmp/app.parts/* > /tmp/app.tgz; cksum /tmp/app.tgz' &&
  curl -fsS --retry 3 "$URL" -d 'rm -r /tmp/app.parts'
\`\`\`

\`--retry\` waits a minute when you reach the limit of 300 requests a minute, so expect about 5 MB a minute. It needs curl 7.67 or newer (\`curl --version\`) for that. Have the machine download a file over 500 MB from a link instead, because the session would end first.

For a folder, send \`tar -czf app.tgz folder\` and unpack it with \`tar -xpzf /tmp/app.tgz -C /where\`, where \`p\` keeps the file permissions.

### Fetch a file, or large output (over ${maxOutputSize})

Files up to ${maxOutputSize} (${maxResultBytes.toLocaleString("en-US")} bytes): \`curl -fsS -D - "$URL" -d 'cat /path/file' -o file | grep -i x-exit-code\`. Anything but \`x-exit-code: 0\` means it failed and \`file\` is not your file.

For more, save the output to a file on the machine, then fetch it in parts. If making it takes over ${defaultCommandTimeoutSeconds} seconds, do that part as a long job. The exit code must be 0 and the two checksums must match:

\`\`\`sh
curl -sS "$URL" -d './export > /tmp/out 2> /tmp/out.err; echo "exit $?"; cksum < /tmp/out'
n=0; : > out
while curl -fsS --retry 3 "$URL" -d "dd if=/tmp/out bs=1000000 skip=$n count=1 2>/dev/null" -o part && [ -s part ]; do cat part >> out; n=$((n+1)); done
cksum < out
\`\`\`

### Call it from Python

\`\`\`python
import json, urllib.request
body = json.dumps({"command": "ls -la", "cwd": "/tmp", "timeout": 10}).encode()
headers = {"Content-Type": "application/json", "Accept": "application/json"}
print(json.load(urllib.request.urlopen(urllib.request.Request("${origin}/<code>", body, headers))))
\`\`\`

### Work with a PowerShell machine

When the session status says \`"shell":"powershell"\`, send PowerShell. Everything above about the URL, JSON, timeouts and limits still applies.

\`\`\`sh
curl -sS "$URL" -H 'Accept: application/json' --data-binary @- <<'EOF'
$env:STAGE = 'test'
& ./deploy.ps1 -Region 'north & south'
EOF
\`\`\`

- The exit code is the one from the last script or program, or from \`exit 3\`. A cmdlet that fails writes to stderr but leaves the exit code at 0. An error that stops the script gives 1.
- stderr holds the errors. stdout holds everything else, warnings included.
- Output is text. To fetch a binary file up to 750 KB, send \`[Convert]::ToBase64String([IO.File]::ReadAllBytes('C:\\path\\file'))\` without the JSON header and pipe the answer through \`tr -d '\\r' | base64 -d > file\`.
- At the time limit you get exit code 124 without the output so far.

## Is the machine still there?

\`curl -sS ${origin}/<code>\` returns \`{"code":...,"shell":"sh","platform":"Linux","connected":true,"waiting":false,"expiresAt":...}\`.

- \`"waiting":true\`: you prepared this session and nobody has run the line yet.
- \`"connected":false\` with \`"waiting":false\`: the machine is off, restarted or lost its network. This shows within a second when the agent dies, and within ${lostNetworkSeconds} seconds when the power or network goes. While a command runs, it shows only ${resultGraceSeconds} seconds after that command's time limit.
- A brief drop shows it too, so you can still send the command: reach waits ${pickupSeconds} seconds for the machine, then answers 503 without running it.
- A restarted machine does not come back under the old code: someone runs the start line again and you use the new code.
- 410: the session was ended, by you or with Ctrl+C on the machine. The code never works again.
- 404: no such session. Its ${sessionLength} ran out, nobody used the prepared link within ${preparedHours} hours, or the code has a typo.

## Errors

| Status | Meaning | Did the command run? |
| --- | --- | --- |
| 400 | Empty command, or invalid JSON | No |
| 404 | No session with this code, its ${sessionLength} ran out, or its prepared link expired | No |
| 410 | The session has ended | No, unless the machine had already started it |
| 409 | The prepared link was already used. Only the machine sees this | No |
| 413 | The command is over ${maxCommandSize}, or stdout and stderr together are over ${maxOutputSize} | If it was the output, yes |
| 429 | More than 300 requests a minute from your address | No |
| 503 | The machine is not connected, or still busy with an earlier command | No, so it is safe to send again |
| 504 | The command was sent to the machine but no result came back | Maybe, and it may still be running, so check before sending again |
`;
}
