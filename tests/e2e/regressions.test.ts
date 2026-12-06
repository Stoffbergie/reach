import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import fc from "fast-check";
import { test } from "vite-plus/test";
import {
  baseUrl,
  createSession,
  end,
  findCommand,
  postResult,
  send,
  sleep,
  startAgent,
  startPowerShellAgent,
  startShellAgent,
  takeCommand,
  testAddress,
  type Agent,
  type JsonOutput
} from "../helpers/reach";

const posix = Boolean(findCommand("sh") && findCommand("curl"));
const powerShell = findCommand(process.platform === "win32" ? ["pwsh", "powershell.exe"] : ["pwsh"]);
const maxResultBytes = 1024 * 1024;
const notableExitCodes = fc.oneof(fc.constantFrom(0, 1, 2, 124, 126, 127, 128, 137, 143, 255), fc.integer({ min: 0, max: 255 }));
const plainWord = fc.stringMatching(/^[A-Za-z0-9]{1,12}$/);

test("JSON bodies without a command are refused with 400, never a 5xx", async () => {
  const code = await createSession();
  try {
    const withoutCommand = fc.jsonValue().filter((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
      const command = (value as Record<string, unknown>).command;
      return typeof command !== "string" || command.trim() === "";
    });
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.constant(null), withoutCommand), async (payload) => {
        const response = await fetch(`${baseUrl}/${code}`, { method: "POST", headers: { ...testAddress(), "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        assert.equal(response.status, 400, `${JSON.stringify(payload)} -> ${await response.text()}`);
      }),
      { numRuns: 50 }
    );
  } finally {
    await end(code);
  }
});

test("output over the limit is refused at once and output up to it arrives whole", async () => {
  const code = await createSession();
  try {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: maxResultBytes - 64, max: maxResultBytes + 64 }), fc.integer({ min: 0, max: 64 }), async (stdoutBytes, stderrBytes) => {
        const sent = fetch(`${baseUrl}/${code}?timeout=1`, { method: "POST", headers: testAddress(), body: "produce output" });
        const command = await takeCommand(code);
        const startedAt = performance.now();
        await postResult(code, command.id, { exitCode: 0, stdout: new Uint8Array(stdoutBytes).fill(0x61), stderr: new Uint8Array(stderrBytes).fill(0x62) });
        const response = await sent;
        const text = await response.text();
        if (stdoutBytes + stderrBytes > maxResultBytes) {
          assert.equal(response.status, 413);
          assert.ok(performance.now() - startedAt < 4000);
        } else {
          assert.equal(response.status, 200);
          assert.equal(text.length, stdoutBytes + stderrBytes);
        }
      }),
      {
        numRuns: 6,
        endOnFailure: true,
        examples: [
          [maxResultBytes, 0],
          [maxResultBytes + 1, 0]
        ]
      }
    );
  } finally {
    await end(code);
  }
}, 60_000);

test("any client naming PowerShell gets the PowerShell agent and anything else gets the shell agent", async () => {
  const filler = fc.stringMatching(/^[A-Za-z0-9 ;.()/_-]{0,24}$/).filter((value) => !/powershell|pwsh|bot|whatsapp|facebook|meta-external|slack|telegram/i.test(value));
  const token = fc.constantFrom("WindowsPowerShell", "PowerShell", "pwsh", "powershell", "PWSH");
  const version = fc.stringMatching(/^[0-9]{1,2}(\.[0-9]{1,5}){0,3}$/);
  await fc.assert(
    fc.asyncProperty(filler, token, version, filler, fc.boolean(), async (before, name, release, after, namesPowerShell) => {
      const userAgent = namesPowerShell ? `${before} ${name}/${release} ${after}` : `${before} ${after}`;
      const script = await (await fetch(baseUrl, { headers: { "User-Agent": userAgent } })).text();
      if (namesPowerShell) assert.match(script, /\$BaseUrl = /, userAgent);
      else assert.match(script, /^#!\/bin\/sh\n/, userAgent);
    }),
    { numRuns: 60, examples: [["", "WindowsPowerShell", "5.1", "", true]] }
  );
});

test.skipIf(!posix)(
  "any command reports its exit code with a 200",
  async () => {
    const agent = await startShellAgent();
    try {
      await fc.assert(
        fc.asyncProperty(notableExitCodes, async (exitCode) => {
          const result = await send(agent.code, `exit ${exitCode}`);
          assert.equal(result.status, 200, result.text);
          assert.equal(result.headers.get("X-Exit-Code"), String(exitCode));
        }),
        { numRuns: 12 }
      );
    } finally {
      await end(agent.code);
      agent.stop();
    }
  },
  60_000
);

async function waitForPoll(agent: Agent): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    if (spawnSync("pgrep", ["-g", String(agent.pid), "-f", `/${agent.code}/next`]).status === 0) return;
    await sleep(20);
  }
  throw new Error("Agent did not start polling");
}

test.skipIf(!posix || process.platform === "win32")(
  "the shell agent leaves no temporary files behind however it stops",
  async () => {
    const scriptDir = await mkdtemp(join(tmpdir(), "reach-script-"));
    try {
      const script = join(scriptDir, "agent.sh");
      await writeFile(script, await (await fetch(baseUrl)).text());
      await fc.assert(
        fc.asyncProperty(fc.array(plainWord, { maxLength: 3 }), fc.constantFrom("end", "SIGINT", "SIGTERM"), async (words, stop) => {
          const scratch = await mkdtemp(join(tmpdir(), "reach-tmp-"));
          try {
            const agent = await startAgent("sh", [script], { env: { ...process.env, TMPDIR: scratch }, detached: true });
            try {
              for (const word of words) assert.equal((await send(agent.code, `printf ${word}`)).text, word);
              await waitForPoll(agent);
              if (stop === "end") await end(agent.code);
              else process.kill(-agent.pid, stop);
              await agent.exit();
              assert.deepEqual(await readdir(scratch), []);
            } finally {
              agent.stop();
              await end(agent.code);
            }
          } finally {
            await rm(scratch, { force: true, recursive: true });
          }
        }),
        {
          numRuns: 6,
          endOnFailure: true,
          examples: [
            [[], "end"],
            [[], "SIGINT"],
            [[], "SIGTERM"]
          ]
        }
      );
    } finally {
      await rm(scriptDir, { force: true, recursive: true });
    }
  },
  120_000
);

test.skipIf(!powerShell)(
  "the PowerShell agent reports any exit code and its output",
  async () => {
    const agent = await startPowerShellAgent(powerShell);
    try {
      await fc.assert(
        fc.asyncProperty(notableExitCodes, plainWord, async (exitCode, word) => {
          const response = await fetch(`${baseUrl}/${agent.code}`, { method: "POST", headers: { ...testAddress(), Accept: "application/json" }, body: `Write-Output ${word}; exit ${exitCode}` });
          assert.equal(response.status, 200);
          const output = (await response.json()) as JsonOutput;
          assert.equal(output.exitCode, exitCode, agent.output());
          assert.equal(output.stdout.trim(), word);
          assert.equal(output.stderr, "");
        }),
        { numRuns: 4, endOnFailure: true }
      );
    } finally {
      await end(agent.code);
      agent.stop();
    }
  },
  90_000
);
