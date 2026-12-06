import { strict as assert } from "node:assert";
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { inject } from "vite-plus/test";

export const baseUrl = inject("baseUrl");
export const sessionCodePattern = /^[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;

export type Agent = {
  code: string;
  pid: number;
  output: () => string;
  exit: (timeoutMs?: number) => Promise<number | null>;
  stop: () => void;
};

export type CommandResult = {
  status: number;
  text: string;
  headers: Headers;
};

export type SessionStatus = {
  code: string;
  shell: string;
  platform: string;
  connected: boolean;
  expiresAt: string;
};

export type JsonOutput = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type SendOptions = {
  timeout?: number;
  cwd?: string;
};

export function findCommand(names: string | string[]): string {
  for (const name of Array.isArray(names) ? names : [names]) {
    const lookup = process.platform === "win32" ? spawnSync("where.exe", [name], { encoding: "utf8" }) : spawnSync("sh", ["-c", `command -v '${name}'`], { encoding: "utf8" });
    if (!lookup.error && lookup.status === 0) return lookup.stdout.trim().split(/\r?\n/, 1)[0] || name;
  }
  return "";
}

export function startShellAgent(options: SpawnOptions = {}): Promise<Agent> {
  return startAgent("sh", ["-c", `curl -sS ${baseUrl} | sh`], options);
}

export function startPowerShellAgent(powerShell: string, options: SpawnOptions = {}): Promise<Agent> {
  return startAgent(powerShell, ["-NoProfile", "-Command", `irm ${baseUrl} | iex`], options);
}

export async function startAgent(command: string, args: string[], options: SpawnOptions = {}, startTimeoutMs = 20_000): Promise<Agent> {
  const child = spawn(command, args, { ...options, env: { ...process.env, NO_PROXY: "*", ...options.env } });
  const chunks: Buffer[] = [];
  child.stdout?.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  child.stderr?.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  const output = () => Buffer.concat(chunks).toString("utf8");
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

  const agent: Agent = {
    code: "",
    pid: child.pid ?? 0,
    output,
    exit: async (timeoutMs = 10_000) => {
      const timeout = sleep(timeoutMs).then(() => {
        throw new Error(`Agent did not exit\n${output()}`);
      });
      return Promise.race([exited, timeout]);
    },
    stop: () => {
      if (child.exitCode === null) child.kill();
    }
  };

  const startedAt = Date.now();
  while (Date.now() - startedAt < startTimeoutMs) {
    const match = output().match(/Session: ([a-z0-9]{8})/);
    if (match) {
      agent.code = match[1];
      return agent;
    }
    if (child.exitCode !== null) break;
    await sleep(50);
  }
  agent.stop();
  throw new Error(`Agent did not print a session code\n${output()}`);
}

export async function send(code: string, command: string, options: SendOptions = {}): Promise<CommandResult> {
  const query = new URLSearchParams({ timeout: String(options.timeout ?? 10) });
  if (options.cwd) query.set("cwd", options.cwd);
  const response = await fetch(`${baseUrl}/${code}?${query.toString()}`, { method: "POST", headers: testAddress(), body: command });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

export async function end(code: string): Promise<Response> {
  return fetch(`${baseUrl}/${code}`, { method: "DELETE", headers: testAddress() });
}

export function testAddress(): Record<string, string> {
  return { "cf-connecting-ip": `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}` };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function assertOk(result: CommandResult, agent: Agent): void {
  assert.equal(result.status, 200, `${result.text}\n${agent.output()}`);
}

export type AgentReply = {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
};

export type DeliveredCommand = {
  id: string;
  body: Uint8Array;
  headers: Headers;
};

export async function createSession(): Promise<string> {
  const response = await fetch(baseUrl, { method: "POST" });
  assert.equal(response.status, 201);
  return (await response.text()).trim();
}

export async function takeCommand(code: string): Promise<DeliveredCommand> {
  const response = await fetch(`${baseUrl}/${code}/next`, { headers: testAddress() });
  assert.equal(response.status, 200);
  return { id: response.headers.get("X-Command-Id") ?? "", body: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
}

export async function postResult(code: string, commandId: string, reply: AgentReply): Promise<Response> {
  const body = new Uint8Array(reply.stdout.byteLength + reply.stderr.byteLength);
  body.set(reply.stdout, 0);
  body.set(reply.stderr, reply.stdout.byteLength);
  return fetch(`${baseUrl}/${code}/result/${commandId}?exit=${reply.exitCode}`, { method: "POST", headers: { ...testAddress(), "X-Stdout-Bytes": String(reply.stdout.byteLength) }, body });
}
