import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { test } from "vite-plus/test";
import { baseUrl, end, findCommand, sleep, startShellAgent, testAddress, type Agent, type JsonOutput } from "../helpers/reach";

const posix = Boolean(findCommand("sh") && findCommand("curl"));
const busybox = findCommand("busybox");
const agentCommands = ["awk", "base64", "cat", "mktemp", "ps", "rm", "sh", "sleep", "uname", "wc"];
const exitCodes = fc.oneof(fc.constantFrom(0, 1, 2, 124, 126, 127, 128, 137, 143, 255), fc.integer({ min: 0, max: 255 }));
const text = fc.stringMatching(/^[^\0']{0,40}$/u);

async function run(agent: Agent, command: string, timeout: number): Promise<JsonOutput> {
  const response = await fetch(`${baseUrl}/${agent.code}?timeout=${timeout}`, { method: "POST", headers: { ...testAddress(), Accept: "application/json" }, body: command });
  assert.equal(response.status, 200);
  return (await response.json()) as JsonOutput;
}

async function assertExactOutput(agent: Agent, dir: string): Promise<void> {
  await fc.assert(
    fc.asyncProperty(text, text, exitCodes, async (stdout, stderr, exitCode) => {
      assert.deepEqual(await run(agent, `printf '%s' '${stdout}'; printf '%s' '${stderr}' >&2; exit ${exitCode}`, 10), { exitCode, stdout, stderr });
    }),
    {
      numRuns: 15,
      examples: [
        ["", "", 124],
        ["", "", 143]
      ]
    }
  );
  for (const exitCode of [124, 143, 124, 143]) {
    assert.deepEqual(await run(agent, `sleep 0.6; printf finished; exit ${exitCode}`, 2), { exitCode, stdout: "finished", stderr: "" });
  }
  const leftover = join(dir, "too-late");
  const timedOut = await run(agent, `sh -c 'sleep 2; printf late > ${leftover}'; printf too-late`, 1);
  assert.deepEqual(timedOut, { exitCode: 124, stdout: "", stderr: "Command timed out after 1 seconds\n" });
  await sleep(2500);
  assert.equal(existsSync(leftover), false, agent.output());
}

async function withAgent(links: Record<string, string> | null): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "reach-exit-codes-"));
  try {
    let env = {};
    if (links) {
      const bin = join(dir, "bin");
      await mkdir(bin);
      for (const [name, path] of Object.entries(links)) await symlink(path, join(bin, name));
      env = { PATH: bin };
    }
    const agent = await startShellAgent({ env });
    try {
      await assertExactOutput(agent, dir);
    } finally {
      await end(agent.code);
      agent.stop();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

test.skipIf(!posix)("the shell agent returns any exit code, stdout and stderr exactly", () => withAgent(null), 60_000);

test.skipIf(!posix || process.platform === "win32")(
  "the shell agent returns any exit code, stdout and stderr exactly without a timeout binary",
  () => withAgent(Object.fromEntries(["curl", ...agentCommands].map((name) => [name, findCommand(name)]).filter(([, path]) => path))),
  60_000
);

test.skipIf(!posix || !busybox)(
  "the shell agent returns any exit code, stdout and stderr exactly with BusyBox",
  () => withAgent({ curl: findCommand("curl"), ...Object.fromEntries([...agentCommands, "timeout"].map((name) => [name, busybox])) }),
  60_000
);
