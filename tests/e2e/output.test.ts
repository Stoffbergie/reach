import { strict as assert } from "node:assert";
import fc from "fast-check";
import { test } from "vite-plus/test";
import { baseUrl, createSession, end, postResult, takeCommand, testAddress } from "../helpers/reach";

const exitCodes = fc.oneof(fc.constantFrom(0, 1, 2, 124, 126, 127, 128, 137, 143, 255), fc.integer({ min: 0, max: 255 }));

test("output bytes and exit codes come back exactly as the agent produced them", async () => {
  const code = await createSession();
  try {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 64 }), fc.uint8Array({ maxLength: 64 }), exitCodes, async (stdout, stderr, exitCode) => {
        const sent = fetch(`${baseUrl}/${code}`, { method: "POST", headers: testAddress(), body: "run" });
        const command = await takeCommand(code);
        await postResult(code, command.id, { exitCode, stdout, stderr });
        const response = await sent;
        assert.equal(response.headers.get("X-Exit-Code"), String(exitCode));
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...stdout, ...stderr]);
      }),
      { numRuns: 40, examples: [[Uint8Array.from([0xff, 0xd8, 0xff]), new Uint8Array(), 0]] }
    );
  } finally {
    await end(code);
  }
}, 60_000);

test("JSON output keeps stdout, stderr and the exit code apart", async () => {
  const code = await createSession();
  try {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "binary", maxLength: 40 }), fc.string({ unit: "binary", maxLength: 40 }), exitCodes, async (stdout, stderr, exitCode) => {
        const sent = fetch(`${baseUrl}/${code}`, { method: "POST", headers: { ...testAddress(), Accept: "application/json" }, body: "run" });
        const command = await takeCommand(code);
        await postResult(code, command.id, { exitCode, stdout: new TextEncoder().encode(stdout), stderr: new TextEncoder().encode(stderr) });
        assert.deepEqual(await (await sent).json(), { exitCode, stdout, stderr });
      }),
      { numRuns: 40, examples: [["\uFEFFout", "\uFEFFerr", 0]] }
    );
  } finally {
    await end(code);
  }
}, 60_000);
