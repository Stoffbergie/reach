import { strict as assert } from "node:assert";
import fc from "fast-check";
import { test } from "vite-plus/test";
import { baseUrl, createSession, end, postResult, takeCommand, testAddress } from "../helpers/reach";

const asciiWhitespace = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20];

function trimAsciiWhitespace(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.byteLength;
  while (start < end && asciiWhitespace.includes(bytes[start])) start += 1;
  while (end > start && asciiWhitespace.includes(bytes[end - 1])) end -= 1;
  return bytes.subarray(start, end);
}

function expectedCommand(body: Uint8Array): Uint8Array {
  try {
    return new TextEncoder().encode(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body).trim());
  } catch {
    return trimAsciiWhitespace(body);
  }
}

async function deliver(code: string, body: BodyInit, headers: Record<string, string> = {}): Promise<Uint8Array> {
  const sent = fetch(`${baseUrl}/${code}`, { method: "POST", headers: { ...testAddress(), ...headers }, body });
  const command = await takeCommand(code);
  await postResult(code, command.id, { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() });
  assert.equal((await sent).status, 200);
  return command.body;
}

test("raw command bytes reach the agent exactly as sent, less surrounding whitespace and a UTF-8 BOM", async () => {
  const code = await createSession();
  try {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 1, maxLength: 64 }), async (body) => {
        const expected = expectedCommand(body);
        fc.pre(expected.byteLength > 0);
        assert.deepEqual([...(await deliver(code, body))], [...expected]);
      }),
      { numRuns: 40, examples: [[Uint8Array.from(Buffer.from("printf '%s' 'caf\u00e9'\n", "latin1"))], [new TextEncoder().encode("\uFEFFprintf ok\n")]] }
    );
  } finally {
    await end(code);
  }
}, 60_000);

test("JSON commands reach the agent as UTF-8", async () => {
  const code = await createSession();
  try {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "binary", minLength: 1, maxLength: 40 }), async (command) => {
        fc.pre(command.trim() !== "");
        const delivered = await deliver(code, JSON.stringify({ command }), { "Content-Type": "application/json" });
        assert.equal(new TextDecoder().decode(delivered), command.trim());
      }),
      { numRuns: 40 }
    );
  } finally {
    await end(code);
  }
}, 60_000);
