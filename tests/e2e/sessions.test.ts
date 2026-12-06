import { strict as assert } from "node:assert";
import fc from "fast-check";
import { test } from "vite-plus/test";
import { baseUrl, createSession, end, postResult, sessionCodePattern, startShellAgent, takeCommand, testAddress, type JsonOutput } from "../helpers/reach";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const command = fc.string({ minLength: 1, maxLength: 30 }).filter((value) => value.trim() !== "");

function lookup(path: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { ...init, headers: { ...testAddress(), ...init.headers } });
}

test("session codes are 8 characters from the unambiguous alphabet and differ across live sessions", async () => {
  const codes = await Promise.all(Array.from({ length: 40 }, () => createSession()));
  try {
    for (const code of codes) assert.match(code, sessionCodePattern);
    assert.equal(new Set(codes).size, codes.length);
  } finally {
    await Promise.all(codes.map((code) => end(code)));
  }
});

test("a wrong code on any session route reveals nothing but not found", async () => {
  const live = await createSession();
  try {
    const guess = fc.stringMatching(/^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/).filter((value) => value !== live);
    const routes = [
      ["GET", ""],
      ["POST", ""],
      ["DELETE", ""],
      ["GET", "/next"],
      ["POST", "/result/x"]
    ];
    await fc.assert(
      fc.asyncProperty(guess, async (code) => {
        for (const [method, suffix] of routes) {
          const response = await lookup(`/${code}${suffix}`, { method, body: method === "POST" ? "pwd" : undefined });
          assert.equal(response.status, 404, `${method} ${suffix}`);
          assert.equal(await response.text(), "Session not found\n");
        }
      }),
      { numRuns: 20 }
    );
  } finally {
    await end(live);
  }
});

test("an ended session refuses commands, status, polls and results", async () => {
  await fc.assert(
    fc.asyncProperty(command, async (body) => {
      const code = await createSession();
      assert.equal((await end(code)).status, 200);
      assert.equal((await lookup(`/${code}`, { method: "POST", body })).status, 410);
      assert.equal((await lookup(`/${code}`)).status, 410);
      assert.equal((await lookup(`/${code}/next`)).status, 410);
      assert.equal((await lookup(`/${code}/result/x?exit=0`, { method: "POST", body })).status, 410);
    }),
    { numRuns: 10 }
  );
});

test("one session never sees or answers another session's commands", async () => {
  await fc.assert(
    fc.asyncProperty(command, command, async (first, second) => {
      const [a, b] = await Promise.all([createSession(), createSession()]);
      try {
        const sentToA = lookup(`/${a}`, { method: "POST", headers: { Accept: "application/json" }, body: first });
        const sentToB = lookup(`/${b}`, { method: "POST", headers: { Accept: "application/json" }, body: second });
        const [commandA, commandB] = await Promise.all([takeCommand(a), takeCommand(b)]);
        assert.equal(decoder.decode(commandA.body), first.trim());
        assert.equal(decoder.decode(commandB.body), second.trim());
        await postResult(b, commandA.id, { exitCode: 9, stdout: encoder.encode("forged"), stderr: new Uint8Array() });
        await postResult(a, commandB.id, { exitCode: 9, stdout: encoder.encode("forged"), stderr: new Uint8Array() });
        await postResult(a, commandA.id, { exitCode: 0, stdout: encoder.encode("from a"), stderr: new Uint8Array() });
        await postResult(b, commandB.id, { exitCode: 0, stdout: encoder.encode("from b"), stderr: new Uint8Array() });
        assert.deepEqual(await (await sentToA).json(), { exitCode: 0, stdout: "from a", stderr: "" });
        assert.deepEqual(await (await sentToB).json(), { exitCode: 0, stdout: "from b", stderr: "" });
      } finally {
        await Promise.all([end(a), end(b)]);
      }
    }),
    { numRuns: 10 }
  );
});

test("parallel commands on one session never mix their output", async () => {
  const agent = await startShellAgent();
  try {
    const text = fc.stringMatching(/^[^\0']{0,40}$/u);
    await fc.assert(
      fc.asyncProperty(fc.array(text, { minLength: 2, maxLength: 6 }), async (texts) => {
        const expected = texts.map((value, index) => ({ exitCode: index, stdout: `out ${index} ${value}`, stderr: `err ${index} ${value}` }));
        const responses = await Promise.all(
          expected.map((result) =>
            lookup(`/${agent.code}`, { method: "POST", headers: { Accept: "application/json" }, body: `printf '%s' '${result.stdout}'; printf '%s' '${result.stderr}' >&2; exit ${result.exitCode}` })
          )
        );
        assert.deepEqual(await Promise.all(responses.map((response) => response.json() as Promise<JsonOutput>)), expected);
      }),
      { numRuns: 8, endOnFailure: true }
    );
  } finally {
    try {
      await end(agent.code);
    } finally {
      agent.stop();
    }
  }
}, 90_000);
