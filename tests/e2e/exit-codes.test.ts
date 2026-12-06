import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { test } from "vite-plus/test";
import { baseUrl, end, findCommand, startShellAgent, testAddress, type Agent, type JsonOutput } from "../helpers/reach";

const posix = Boolean(findCommand("sh") && findCommand("curl"));
const exitCodes = fc.oneof(fc.constantFrom(0, 1, 2, 124, 126, 127, 128, 137, 143, 255), fc.integer({ min: 0, max: 255 }));
const text = fc.stringMatching(/^[^\0']{0,40}$/u);

async function assertExactOutput(agent: Agent): Promise<void> {
  await fc.assert(
    fc.asyncProperty(text, text, exitCodes, async (stdout, stderr, exitCode) => {
      const command = `printf '%s' '${stdout}'; printf '%s' '${stderr}' >&2; exit ${exitCode}`;
      const response = await fetch(`${baseUrl}/${agent.code}?timeout=10`, { method: "POST", headers: { ...testAddress(), Accept: "application/json" }, body: command });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()) as JsonOutput, { exitCode, stdout, stderr });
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
    const quick = await fetch(`${baseUrl}/${agent.code}?timeout=2`, {
      method: "POST",
      headers: { ...testAddress(), Accept: "application/json" },
      body: `sleep 0.6; printf finished; exit ${exitCode}`
    });
    assert.deepEqual((await quick.json()) as JsonOutput, { exitCode, stdout: "finished", stderr: "" });
  }
  const slow = await fetch(`${baseUrl}/${agent.code}?timeout=1`, { method: "POST", headers: { ...testAddress(), Accept: "application/json" }, body: "sleep 5" });
  const timedOut = (await slow.json()) as JsonOutput;
  assert.equal(timedOut.exitCode, 124);
  assert.match(timedOut.stderr, /Command timed out after 1 seconds/);
}

test.skipIf(!posix)(
  "the shell agent returns any exit code, stdout and stderr exactly",
  async () => {
    const agent = await startShellAgent();
    try {
      await assertExactOutput(agent);
    } finally {
      await end(agent.code);
      agent.stop();
    }
  },
  60_000
);

test.skipIf(!posix || process.platform === "win32")(
  "the shell agent returns any exit code, stdout and stderr exactly without a timeout binary",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "reach-no-timeout-"));
    try {
      const bin = join(dir, "bin");
      await mkdir(bin);
      for (const command of ["awk", "base64", "cat", "curl", "date", "kill", "mktemp", "rm", "sh", "sleep", "uname", "wc"]) {
        const path = findCommand(command);
        if (path) await symlink(path, join(bin, command));
      }
      const agent = await startShellAgent({ env: { PATH: bin } });
      try {
        await assertExactOutput(agent);
      } finally {
        await end(agent.code);
        agent.stop();
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
  60_000
);
