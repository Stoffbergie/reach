import { DurableObject } from "cloudflare:workers";
import { agentReturnMs, maxCommandWaitMs, nextWaitMs, pickupCheckMs, preparedHoldMs, preparedTtlMs, resultGraceMs, sessionTtlMs } from "../../shared/config";
import { logInfo } from "../../shared/log";
import type { Env } from "../env";

export type Agent = {
  shell: string;
  platform: string;
};

export type Session = Agent & {
  code: string;
  createdAt: number;
  expiresAt: number;
  endedAt?: number;
  waiting?: boolean;
};

export type Command = {
  id: string;
  command: Uint8Array;
  cwd: string;
  timeout: number;
};

export type CommandOutput = {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
};

export type CommandOutcome =
  | { kind: "done"; output: CommandOutput }
  | { kind: "timeout" }
  | { kind: "ended" }
  | { kind: "oversized" }
  | { kind: "disconnected" }
  | { kind: "waiting" }
  | { kind: "busy" };

type Pending = {
  resolve: (outcome: CommandOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Poller = {
  id: string;
  resolve: (command: Command | null) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class CommandBridge extends DurableObject<Env> {
  private queue: Command[] = [];
  private pending = new Map<string, Pending>();
  private pollers: Poller[] = [];
  private agentDueBy = 0;
  private delivered: Command | null = null;

  async create(code: string, agent: Agent): Promise<boolean> {
    if (await this.session()) return false;
    const now = Date.now();
    const session: Session = { code, ...agent, createdAt: now, expiresAt: now + sessionTtlMs };
    await this.ctx.storage.put("session", session);
    await this.ctx.storage.setAlarm(session.expiresAt);
    this.expectAgentWithin(agentReturnMs);
    return true;
  }

  async prepare(code: string): Promise<boolean> {
    if (await this.session()) return false;
    const now = Date.now();
    const session: Session = { code, shell: "", platform: "", createdAt: now, expiresAt: now + preparedTtlMs, waiting: true };
    await this.ctx.storage.put("session", session);
    await this.ctx.storage.setAlarm(session.expiresAt);
    return true;
  }

  async join(agent: Agent): Promise<boolean> {
    const session = await this.session();
    if (!session?.waiting || session.endedAt) return false;
    const now = Date.now();
    const joined: Session = { ...session, ...agent, waiting: false, expiresAt: now + sessionTtlMs };
    await this.ctx.storage.put("session", joined);
    await this.ctx.storage.setAlarm(joined.expiresAt);
    this.expectAgentWithin(agentReturnMs);
    for (const [commandId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.timer = this.schedulePickupCheck(commandId, now);
    }
    return true;
  }

  async session(): Promise<Session | undefined> {
    return this.ctx.storage.get<Session>("session");
  }

  async sessionStatus(): Promise<(Session & { connected: boolean }) | undefined> {
    const session = await this.session();
    if (!session) return undefined;
    return { ...session, connected: this.connected() };
  }

  connected(): boolean {
    return this.pollers.length > 0 || Date.now() < this.agentDueBy;
  }

  async run(input: Omit<Command, "id"> & { id?: string }): Promise<CommandOutcome> {
    const session = await this.session();
    if (!session || session.endedAt) return { kind: "ended" };
    const command: Command = { id: crypto.randomUUID(), ...input };
    logInfo("command_sent", { commandId: command.id, bytes: command.command.byteLength, timeout: command.timeout });
    return new Promise((resolve) => {
      const timer = session.waiting ? setTimeout(() => this.finish(command.id, { kind: "waiting" }), preparedHoldMs) : this.schedulePickupCheck(command.id, Date.now());
      this.pending.set(command.id, { resolve, timer });
      this.dispatch(command);
    });
  }

  withdraw(commandId: string): void {
    if (this.queue.some((command) => command.id === commandId)) this.finish(commandId, { kind: "disconnected" });
  }

  async next(pollId: string, lastReceivedId?: string): Promise<Command | null> {
    if (!(await this.active())) return null;
    this.releasePollers();
    const lost = this.lostDelivery(lastReceivedId);
    if (lost) {
      this.expectAgentWithin(lost.timeout * 1000 + resultGraceMs);
      return lost;
    }
    const queued = this.queue.shift();
    if (queued) return this.deliver(queued);
    return new Promise((resolve) => {
      const poller: Poller = {
        id: pollId,
        resolve,
        timer: setTimeout(() => {
          this.pollers = this.pollers.filter((waiting) => waiting !== poller);
          this.expectAgentWithin(agentReturnMs);
          poller.resolve(null);
        }, nextWaitMs)
      };
      this.pollers.push(poller);
    });
  }

  abandonPoll(pollId: string): void {
    const poller = this.pollers.find((waiting) => waiting.id === pollId);
    if (!poller) return;
    clearTimeout(poller.timer);
    this.pollers = this.pollers.filter((waiting) => waiting !== poller);
    poller.resolve(null);
    this.agentDueBy = 0;
  }

  result(commandId: string, output: CommandOutput): void {
    this.expectAgentWithin(agentReturnMs);
    logInfo("command_result", { commandId, exitCode: output.exitCode, bytes: output.stdout.byteLength + output.stderr.byteLength });
    this.finish(commandId, { kind: "done", output });
  }

  rejectOversizedResult(commandId: string): void {
    this.finish(commandId, { kind: "oversized" });
  }

  async end(): Promise<void> {
    const session = await this.session();
    if (session && !session.endedAt) await this.ctx.storage.put("session", { ...session, endedAt: Date.now() });
    this.cancelAll();
  }

  async alarm(): Promise<void> {
    this.cancelAll();
    await this.ctx.storage.deleteAll();
  }

  private async active(): Promise<boolean> {
    const session = await this.session();
    return Boolean(session && !session.endedAt);
  }

  private expectAgentWithin(waitMs: number): void {
    this.agentDueBy = Date.now() + waitMs;
  }

  private schedulePickupCheck(commandId: string, queuedAt: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      const pending = this.pending.get(commandId);
      if (!pending) return;
      if (!this.connected()) this.finish(commandId, { kind: "disconnected" });
      else if (Date.now() - queuedAt >= maxCommandWaitMs) this.finish(commandId, { kind: "busy" });
      else pending.timer = this.schedulePickupCheck(commandId, queuedAt);
    }, pickupCheckMs);
  }

  private dispatch(command: Command): void {
    const poller = this.pollers.shift();
    if (!poller) {
      this.queue.push(command);
      return;
    }
    clearTimeout(poller.timer);
    poller.resolve(this.deliver(command));
  }

  /** A command is sent again only when the agent says it never received it, so it cannot run twice. */
  private lostDelivery(lastReceivedId?: string): Command | null {
    if (lastReceivedId === undefined || !this.delivered) return null;
    return this.pending.has(this.delivered.id) && this.delivered.id !== lastReceivedId ? this.delivered : null;
  }

  private deliver(command: Command): Command {
    this.delivered = command;
    this.expectAgentWithin(command.timeout * 1000 + resultGraceMs);
    const pending = this.pending.get(command.id);
    if (pending) {
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => this.finish(command.id, { kind: "timeout" }), command.timeout * 1000 + resultGraceMs);
    }
    return command;
  }

  private finish(commandId: string, outcome: CommandOutcome): void {
    const pending = this.pending.get(commandId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(commandId);
    if (this.queue.length > 0) {
      const queueIndex = this.queue.findIndex((command) => command.id === commandId);
      if (queueIndex !== -1) this.queue.splice(queueIndex, 1);
    }
    if (outcome.kind === "timeout") logInfo("command_timeout", { commandId });
    pending.resolve(outcome);
  }

  /** The agent polls once at a time, so an older poll that still waits is dead and must not be given a command. */
  private releasePollers(): void {
    for (const poller of this.pollers) {
      clearTimeout(poller.timer);
      poller.resolve(null);
    }
    this.pollers = [];
  }

  private cancelAll(): void {
    this.queue = [];
    for (const commandId of this.pending.keys()) this.finish(commandId, { kind: "ended" });
    this.releasePollers();
  }
}
