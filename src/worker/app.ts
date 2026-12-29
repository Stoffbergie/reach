import type { Context } from "hono";
import { HonoBase } from "hono/hono-base";
import { TrieRouter } from "hono/router/trie-router";
import { powerShellAgentScript } from "../agent/powershell";
import { shellAgentScript } from "../agent/shell";
import { maxCommandBytes, maxResultBytes } from "../shared/config";
import { base64Encode, randomSessionCode } from "../shared/crypto";
import { BadRequestError, cleanString, normalizeTimeout, PayloadTooLargeError, readLimitedBytes, textResponse } from "../shared/http";
import { logInfo } from "../shared/log";
import { guide } from "../site/guide";
import { homePage, joinPage, notFoundPage, startCommands } from "../site/pages";
import type { Agent, CommandBridge, Session } from "./durable-objects/command-bridge";
import type { Env } from "./env";

type AppContext = Context<{ Bindings: Env }>;
type SessionGuard = { session: Session & { connected?: boolean }; bridge: DurableObjectStub<CommandBridge> } | { response: Response };

const sessionCodePattern = /^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const outputDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export const app = new HonoBase<{ Bindings: Env }>({ router: new TrieRouter() });

app.onError((error) => {
  if (error instanceof PayloadTooLargeError) return textResponse(`${error.message}\n`, 413);
  if (error instanceof BadRequestError) return textResponse(`${error.message}\n`, 400);
  console.error(error);
  return textResponse("Internal server error\n", 500);
});

app.use("*", async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", "no-store");
});

app.get("/", (c) => {
  const baseUrl = new URL(c.req.url).origin;
  if (wantsMarkdown(c.req.raw.headers)) return guideResponse(baseUrl);
  if (wantsHtml(c.req.raw.headers)) return c.html(homePage(baseUrl));
  return agentResponse(c);
});

app.get("/llms.txt", (c) => guideResponse(new URL(c.req.url).origin));

app.get("/SKILL.md", (c) => guideResponse(new URL(c.req.url).origin));

app.get("/robots.txt", (c) => textResponse(`User-agent: *\nAllow: /\nSitemap: ${new URL(c.req.url).origin}/sitemap.xml\n`));

app.get("/sitemap.xml", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.body(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/</loc></url></urlset>`, 200, {
    "Content-Type": "application/xml; charset=utf-8"
  });
});

app.post("/", async (c) => {
  const agent = readAgent(c);
  const code = await allocateSession(c, (bridge, candidate) => bridge.create(candidate, agent));
  logInfo("session_created", agent);
  return textResponse(`${code}\n`, 201);
});

app.post("/prepare", async (c) => {
  const code = await allocateSession(c, (bridge, candidate) => bridge.prepare(candidate));
  logInfo("session_prepared", {});
  const link = `${new URL(c.req.url).origin}/${code}/join`;
  const { sh, powershell } = startCommands(link);
  if (c.req.header("accept")?.includes("application/json")) return Response.json({ code, link, sh, powershell }, { status: 201 });
  return textResponse(`Session: ${code}\n\nSend one of these to the person at the machine:\n\nmacOS and Linux:     ${sh}\nWindows PowerShell:  ${powershell}\nEither, in a browser: ${link}\n`, 201);
});

app.get("/:code/join", (c) => {
  const code = c.req.param("code").toLowerCase();
  if (!sessionCodePattern.test(code)) return c.notFound();
  if (wantsHtml(c.req.raw.headers)) return c.html(joinPage(`${new URL(c.req.url).origin}/${code}/join`));
  return agentResponse(c, code);
});

app.post("/:code/join", async (c) => {
  const guard = await requireSession(c);
  if ("response" in guard) return guard.response;

  const agent = readAgent(c);
  if (!guard.session.waiting || !(await guard.bridge.join(agent))) return textResponse("This link was already used. Ask for a new one.\n", 409);
  logInfo("session_joined", agent);
  return textResponse(`${guard.session.code}\n`);
});

app.get("/:code", async (c) => {
  const guard = await requireSession(c, { includeConnectionStatus: true });
  if ("response" in guard) return guard.response;

  const { session } = guard;
  return Response.json({
    code: session.code,
    shell: session.shell,
    platform: session.platform,
    connected: session.connected,
    waiting: Boolean(session.waiting),
    expiresAt: new Date(session.expiresAt).toISOString()
  });
});

app.post("/:code", async (c) => {
  const guard = await requireSession(c);
  if ("response" in guard) return guard.response;

  const input = await readCommand(c.req.raw);
  if (input.command.byteLength === 0) return textResponse("Command is required\n", 400);

  const commandId = crypto.randomUUID();
  if (guard.session.waiting) {
    const { signal } = c.req.raw;
    if (signal.aborted) return new Response(null, { status: 204 });
    signal.addEventListener("abort", () => c.executionCtx.waitUntil(guard.bridge.withdraw(commandId)));
  }
  const outcome = await guard.bridge.run({ id: commandId, ...input });
  if (outcome.kind === "waiting") return textResponse("Nobody has connected the machine yet, so the command did not run. Send it again to keep waiting.\n", 503);
  if (outcome.kind === "disconnected") return textResponse(`The machine is not connected, so the command did not run. ${reconnectHint(c, guard.session)}\n`, 503);
  if (outcome.kind === "busy") return textResponse("The machine is still busy with an earlier command, so this one did not run. Commands run one at a time. Try again.\n", 503);
  if (outcome.kind === "timeout")
    return textResponse(`The command was sent to the machine but no result came back in time. It may have run, so check before running it again. ${reconnectHint(c, guard.session)}\n`, 504);
  if (outcome.kind === "ended") return textResponse("Session ended\n", 410);
  if (outcome.kind === "oversized") return textResponse(`Command output exceeds ${maxResultBytes} bytes\n`, 413);

  const { exitCode, stdout, stderr } = outcome.output;
  if (c.req.header("accept")?.includes("application/json")) return Response.json({ exitCode, stdout: outputDecoder.decode(stdout), stderr: outputDecoder.decode(stderr) });
  return new Response(new Blob([stdout, stderr]), { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Exit-Code": String(exitCode) } });
});

app.delete("/:code", async (c) => {
  const guard = await requireSession(c, { allowEnded: true });
  if ("response" in guard) return guard.response;

  await guard.bridge.end();
  return textResponse("ended\n");
});

app.get("/:code/next", async (c) => {
  const guard = await requireSession(c);
  if ("response" in guard) return guard.response;

  const { signal } = c.req.raw;
  if (signal.aborted) return new Response(null, { status: 204 });
  const pollId = crypto.randomUUID();
  signal.addEventListener("abort", () => c.executionCtx.waitUntil(guard.bridge.abandonPoll(pollId)));
  const command = await guard.bridge.next(pollId, c.req.query("last"));
  if (!command) return new Response(null, { status: 204 });

  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "X-Command-Id": command.id,
    "X-Command-Timeout": String(command.timeout)
  };
  if (command.cwd) headers["X-Command-Cwd-Base64"] = base64Encode(command.cwd);
  return new Response(command.command, { headers });
});

app.post("/:code/result/:commandId", async (c) => {
  const guard = await requireSession(c);
  if ("response" in guard) return guard.response;

  let bytes: Uint8Array;
  try {
    bytes = await readLimitedBytes(c.req.raw, maxResultBytes);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) await guard.bridge.rejectOversizedResult(c.req.param("commandId"));
    throw error;
  }
  const stdoutBytes = Math.min(Number(c.req.header("x-stdout-bytes")) || 0, bytes.byteLength);
  const exitCode = Number.parseInt(c.req.query("exit") ?? "", 10);
  await guard.bridge.result(c.req.param("commandId"), {
    exitCode: Number.isNaN(exitCode) ? 1 : exitCode,
    stdout: bytes.subarray(0, stdoutBytes),
    stderr: bytes.subarray(stdoutBytes)
  });
  return textResponse("ok\n");
});

app.notFound((c) => (wantsHtml(c.req.raw.headers) ? c.html(notFoundPage(), 404) : textResponse("Not found\n", 404)));

function agentResponse(c: AppContext, preparedCode?: string): Response {
  const baseUrl = new URL(c.req.url).origin;
  if (wantsPowerShell(c.req.raw.headers)) return textResponse(powerShellAgentScript(baseUrl, preparedCode));
  return textResponse(shellAgentScript(baseUrl, preparedCode), 200, { "Content-Type": "text/x-shellscript; charset=utf-8" });
}

function readAgent(c: AppContext): Agent {
  return {
    shell: cleanString(c.req.header("x-agent-shell"), 40) || "sh",
    platform: cleanString(c.req.header("x-agent-platform"), 120)
  };
}

async function allocateSession(c: AppContext, claim: (bridge: DurableObjectStub<CommandBridge>, code: string) => Promise<boolean>): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = randomSessionCode();
    if (await claim(c.env.COMMAND_BRIDGES.getByName(code), code)) return code;
  }
  throw new Error("Could not allocate session code");
}

async function requireSession(c: AppContext, options: { allowEnded?: boolean; includeConnectionStatus?: boolean } = {}): Promise<SessionGuard> {
  const address = c.req.header("cf-connecting-ip");
  if (address && !(await c.env.LOOKUPS.limit({ key: lookupLimitKey(address) })).success) {
    return { response: textResponse("Too many requests. Try again in a minute.\n", 429, { "Retry-After": "60" }) };
  }

  const code = (c.req.param("code") ?? "").toLowerCase();
  if (!sessionCodePattern.test(code)) return { response: textResponse(`Not a session code. Codes are 8 letters and digits. Guide: ${new URL(c.req.url).origin}/llms.txt\n`, 404) };

  const bridge = c.env.COMMAND_BRIDGES.getByName(code);
  const session = options.includeConnectionStatus ? await bridge.sessionStatus() : await bridge.session();
  if (!session) return { response: textResponse("Session not found\n", 404) };
  const ended = Boolean(session.endedAt) || Date.now() >= session.expiresAt;
  if (ended && !options.allowEnded) return { response: textResponse("Session ended\n", 410) };
  return { session, bridge };
}

function reconnectHint(c: AppContext, session: Session): string {
  const { sh, powershell } = startCommands(new URL(c.req.url).origin);
  return `To reconnect, run this on the machine and use the new code it prints: ${session.shell === "powershell" ? powershell : sh}`;
}

function lookupLimitKey(address: string): string {
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const zeroGroups = tail === undefined ? [] : Array.from({ length: Math.max(8 - headGroups.length - tailGroups.length, 0) }, () => "0");
  const networkGroups = [...headGroups, ...zeroGroups, ...tailGroups].slice(0, 4);
  return `${networkGroups.map((group) => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
}

async function readCommand(request: Request): Promise<{ command: Uint8Array; cwd: string; timeout: number }> {
  const url = new URL(request.url);
  const bytes = await readLimitedBytes(request, maxCommandBytes);
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return {
      command: rawCommand(bytes),
      cwd: cleanString(url.searchParams.get("cwd"), 500),
      timeout: normalizeTimeout(url.searchParams.get("timeout"))
    };
  }

  let payload: { command?: unknown; cwd?: unknown; timeout?: unknown } | null;
  try {
    payload = JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new BadRequestError("Invalid JSON");
  }
  if (payload === null) throw new BadRequestError("Command is required");
  return {
    command: textEncoder.encode(cleanString(payload.command, maxCommandBytes).trim()),
    cwd: cleanString(payload.cwd ?? url.searchParams.get("cwd"), 500),
    timeout: normalizeTimeout(payload.timeout ?? url.searchParams.get("timeout"))
  };
}

function rawCommand(bytes: Uint8Array): Uint8Array {
  try {
    return textEncoder.encode(strictDecoder.decode(bytes).trim());
  } catch {
    return trimWhitespaceBytes(bytes);
  }
}

function trimWhitespaceBytes(bytes: Uint8Array): Uint8Array {
  const whitespace = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20]);
  let start = 0;
  let end = bytes.byteLength;
  while (start < end && whitespace.has(bytes[start])) start += 1;
  while (end > start && whitespace.has(bytes[end - 1])) end -= 1;
  return bytes.subarray(start, end);
}

function guideResponse(origin: string): Response {
  return textResponse(guide(origin), 200, { "Content-Type": "text/markdown; charset=utf-8" });
}

function wantsMarkdown(headers: Headers): boolean {
  const accept = headers.get("accept") ?? "";
  const markdownAt = accept.indexOf("text/markdown");
  const htmlAt = accept.indexOf("text/html");
  return markdownAt !== -1 && (htmlAt === -1 || markdownAt < htmlAt);
}

function wantsHtml(headers: Headers): boolean {
  const crawler = /WhatsApp|facebookexternalhit|Facebot|meta-externalagent|meta-externalfetcher|Twitterbot|LinkedInBot|Slackbot|Discordbot|TelegramBot|Googlebot|bingbot/i;
  return (headers.get("accept") ?? "").includes("text/html") || crawler.test(headers.get("user-agent") ?? "");
}

function wantsPowerShell(headers: Headers): boolean {
  const signal = `${headers.get("accept") ?? ""} ${headers.get("user-agent") ?? ""}`;
  return /\b(?:windowspowershell|powershell|pwsh)\b/i.test(signal);
}
