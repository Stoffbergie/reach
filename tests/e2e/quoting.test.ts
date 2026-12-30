import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { test } from "vite-plus/test";
import { quotePowerShell, quoteShell } from "../../src/shared/strings";
import { findCommand } from "../helpers/reach";

const powerShell = findCommand(process.platform === "win32" ? ["pwsh", "powershell.exe"] : ["pwsh"]);
const specials = fc.constantFrom("'", '"', "`", "$", "\\", "\n", "‘", "’", "‚", "‛", "“", "”", "„", "(", ")", "{", "}", ";", "&", "|", "#", " ");
const quotable = fc.array(fc.oneof(specials, fc.string({ unit: "binary", maxLength: 3 })), { maxLength: 12 }).map((parts) => parts.join("").replaceAll("\0", ""));

test.skipIf(!findCommand("sh"))("shell quoting round-trips any string", async () => {
  await fc.assert(
    fc.property(quotable, (value) => {
      assert.equal(spawnSync("sh", ["-c", `printf '%s' ${quoteShell(value)}`], { encoding: "utf8" }).stdout, value);
    }),
    { numRuns: 100 }
  );
});

test.skipIf(!powerShell)(
  "PowerShell quoting round-trips any string",
  async () => {
    const values = await fc.sample(quotable, { numRuns: 200 });
    const script = values.map((value) => `[Console]::Out.Write("<" + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${quotePowerShell(value)})) + ">")`).join("\n");
    const dir = await mkdtemp(join(tmpdir(), "reach-quote-"));
    try {
      const file = join(dir, "quote.ps1");
      await writeFile(file, `﻿${script}`);
      const result = spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-File", file], { encoding: "utf8" });
      const decoded = [...result.stdout.matchAll(/<([A-Za-z0-9+/=]*)>/g)].map((match) => Buffer.from(match[1], "base64").toString("utf8"));
      assert.deepEqual(decoded, values, result.stderr);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
  30_000
);
