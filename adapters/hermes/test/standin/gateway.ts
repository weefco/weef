// A gateway of Hermes as far as the adapter talks to one, in the test's own process: a fresh ticket per connection, no
// `Origin`, a session resumed before its prompt, and one prompt for each `input_id`.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { lives } from "../support.ts";

const PROTOCOL = "hermes-gateway-v1";
const TICKET = "hermes-gateway-ticket.";

type Fields = Record<string, unknown>;
type Chat = { readonly running: boolean; readonly generation: number; readonly sinceMs?: number | undefined };
/** One prompt that a session took. */
export type Heard = { readonly session: string; readonly id: string; readonly text: string };
/** A command in the background of a session, as `process.list` shows it beside its `pid`. */
type Left = { readonly session: string; readonly pid: number; readonly row: Fields };

export type StandinGateway = {
  readonly up: () => Promise<void>;
  readonly down: () => void;
  /** Makes a session, or changes whether it is in a turn. That of an agent goes on without the agent then, as it does while somebody looks at it. */
  readonly chat: (id: string, running: boolean, sinceMs?: number) => void;
  readonly isRunning: (id: string) => boolean;
  /** A compaction that went on in a new session: who resumes the old one is given the new one, which has its commands. */
  readonly goesOn: (old: string, next: string) => void;
  /** Leaves a command in the background of a session, with its row as it is but for `more`. */
  readonly leave: (session: string, more?: Fields) => Left;
  readonly left: Set<Left>;
  /** How many clients have connected. */
  readonly clients: () => number;
  /** The prompts the sessions took, each once. */
  readonly heard: readonly Heard[];
  /** Every `prompt.submit` that came, by its `input_id`: one that comes twice is taken once. */
  readonly submits: readonly string[];
  /** The method of every call that came, refused or not. */
  readonly calls: readonly string[];
  /** The texts that were handed to a turn. */
  readonly steered: readonly { readonly session: string; readonly text: string }[];
  /** Refuses a method with this word, until it is undefined again. */
  readonly refuse: (method: string, reason: string | undefined) => void;
  /** Answers no `prompt.submit`, though it takes the prompt. */
  mute: boolean;
  /** It answers nothing while it is. */
  slow: boolean;
  /** Is told each method that it has answered. */
  after?: (method: string) => void;
};

/** The gateway that serves the Hermes home `home`, and no other. */
export function standinGateway(script: string, home: string): StandinGateway {
  const file = `${script}.gateway`;
  const chats = new Map<string, Chat>();
  const tips = new Map<string, string>();
  const left = new Set<Left>();
  const refused = new Map<string, string>();
  const heard: Heard[] = [];
  const submits: string[] = [];
  const calls: string[] = [];
  const steered: { session: string; text: string }[] = [];
  const tickets = new Set<string>();
  const open = new Set<Duplex>();
  let server: Server | undefined;

  /** The session of an agent is one that the stand-in `hermes` made. It works for as long as its process does. */
  const chatOf = (id: string): Chat | undefined => {
    const file = join(`${script}.sessions`, id);
    if (chats.has(id) || !existsSync(file)) return chats.get(id);
    const { prompts, pid, sinceMs } = JSON.parse(readFileSync(file, "utf8")) as { prompts: readonly string[]; pid: number; sinceMs: number };
    return { running: lives(pid), generation: prompts.length, sinceMs };
  };

  const no = (reason: string): never => { throw new Error(reason); };
  const only = (params: Fields, ...names: readonly string[]): void => {
    if (Object.keys(params).some((name) => !names.includes(name))) no("invalid_params");
  };
  const answer = (method: string, params: Fields, resumed: Set<string>): Fields => {
    calls.push(method);
    const reason = refused.get(method);
    if (reason !== undefined) no(reason);
    const session = tips.get(String(params["session_id"])) ?? String(params["session_id"]);
    const chat = chatOf(session) ?? no("not_found");
    switch (method) {
      case "session.resume":
        only(params, "session_id", "omit_messages");
        resumed.add(session);
        return { session_id: session, stored_session_id: session, running: chat.running, turn_started_at: chat.running && chat.sinceMs !== undefined ? chat.sinceMs / 1000 : null, execution_generation: chat.generation, pending: [] };
      case "prompt.submit": {
        only(params, "session_id", "text", "input_id", "queued", "unattended");
        const { text, input_id: id } = params;
        if (!resumed.has(session)) no("permission_denied");
        if (typeof text !== "string" || typeof id !== "string" || id === "" || id.length > 1024) return no("invalid_params");
        submits.push(id);
        const old = heard.find((one) => one.session === session && one.id === id);
        if (old !== undefined && old.text !== text) no("admission_conflict");
        if (old === undefined) heard.push({ session, id, text });
        return { admission_id: createHash("sha256").update(session + id).digest("hex"), status: "queued" };
      }
      case "session.steer": {
        only(params, "session_id", "text", "execution_generation");
        const { text, execution_generation: generation } = params;
        if (typeof text !== "string" || text.trim() === "" || typeof generation !== "number") return no("invalid_params");
        if (generation !== chat.generation) no("stale_generation");
        if (!chat.running) return { status: "rejected", execution_generation: generation };
        steered.push({ session, text });
        return { status: "queued", execution_generation: generation };
      }
      case "session.interrupt": {
        only(params, "session_id", "execution_generation");
        if (params["execution_generation"] !== chat.generation) no("stale_generation");
        // It is told at once, and is over when the tool call that it is at is.
        setTimeout(() => { if (chatOf(session)?.generation === chat.generation) gateway.chat(session, false); }, 300);
        return { execution_state: chat.running ? "running" : "idle", execution_generation: chat.generation };
      }
      case "process.list":
      case "process.kill": {
        only(params, "session_id", ...(method === "process.kill" ? ["process_id"] : []));
        // Hermes lets a session go when its client ends, and has no process of it until one resumes it.
        if (!resumed.has(session)) no("not_found");
        const mine = [...left].filter((one) => one.session === session);
        if (method === "process.list") return { processes: mine.map(({ row }) => row) };
        const one = mine.find(({ row }) => row["session_id"] === params["process_id"]) ?? no("process_not_found");
        try { process.kill(-one.pid, "SIGKILL"); } catch { return { status: "already_exited" }; }
        return { status: "killed" };
      }
      default: return no("unknown_method");
    }
  };

  const quick = async (): Promise<void> => { while (gateway.slow) await sleep(20); };
  const gateway: StandinGateway = {
    heard, submits, calls, steered, left, mute: false, slow: false,
    clients: () => tickets.size,
    goesOn: (old, next) => { tips.set(old, next); },
    leave: (session, more) => {
      const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
      child.unref();
      const one = { session, pid: child.pid ?? 0, row: { session_id: `proc_${randomUUID().slice(0, 8)}`, command: "sleep 300", status: "running", started_epoch: Date.now() / 1000, ...more } };
      left.add(one);
      return one;
    },
    refuse: (method, reason) => { if (reason === undefined) refused.delete(method); else refused.set(method, reason); },
    chat: (id, running, sinceMs) => {
      const { generation, running: was } = chatOf(id) ?? { generation: 0, running: false };
      chats.set(id, { running, generation: running && !was ? generation + 1 : generation, sinceMs });
    },
    isRunning: (id) => chatOf(id)?.running === true,
    up: async () => {
      server = createServer();
      server.on("upgrade", ({ url, headers }, socket: Duplex) => {
        const [protocol, ticket = ""] = String(headers["sec-websocket-protocol"]).split(", ");
        if (url !== "/api/ws" || headers.origin !== undefined || protocol !== PROTOCOL || !ticket.startsWith(TICKET) || tickets.has(ticket)) {
          socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
          return;
        }
        tickets.add(ticket);
        open.add(socket);
        const accept = createHash("sha1").update(`${String(headers["sec-websocket-key"])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${PROTOCOL}\r\n\r\n`);
        const resumed = new Set<string>();
        let rest = Buffer.alloc(0);
        socket.on("error", () => {});
        socket.on("close", () => { open.delete(socket); });
        socket.on("data", (chunk: Buffer) => {
          rest = Buffer.concat([rest, chunk]);
          for (let frame = frameOf(rest); frame !== undefined; frame = frameOf(rest)) {
            rest = rest.subarray(frame.length);
            if (frame.opcode === 8) { socket.end(framed(8, frame.body)); return; }
            if (frame.opcode !== 1) continue;
            const { id, method, params } = JSON.parse(frame.body.toString("utf8")) as { id: unknown; method: string; params: Fields };
            let said: Fields;
            try {
              said = { result: answer(method, params, resumed) };
            } catch (cause) {
              said = { error: { code: 4001, message: (cause as Error).message, data: { reason: (cause as Error).message } } };
            }
            if (gateway.mute && method === "prompt.submit") continue;
            // The real one sends what happens in the session between its answers.
            socket.write(framed(1, Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "event", params: {} }))));
            void quick().then(() => { if (!socket.destroyed) socket.write(framed(1, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, ...said })))); gateway.after?.(method); });
          }
        });
      });
      await new Promise<void>((resolve) => { server?.listen(0, "127.0.0.1", resolve); });
      writeFileSync(file, JSON.stringify({ home, url: `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/ws`, protocol: PROTOCOL, ticket: TICKET }));
    },
    down: () => {
      rmSync(file, { force: true });
      for (const socket of open) socket.destroy();
      server?.close();
    },
  };
  return gateway;
}

function framed(opcode: number, body: Buffer): Buffer {
  const { length } = body;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length]) : Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]);
  return Buffer.concat([head, body]);
}

/** The first whole frame of what came. A client masks every one. */
function frameOf(bytes: Buffer): { readonly opcode: number; readonly body: Buffer; readonly length: number } | undefined {
  if (bytes.length < 2) return undefined;
  const short = (bytes[1] as number) & 127;
  const at = short === 126 ? 4 : short === 127 ? 10 : 2;
  if (bytes.length < at + 4) return undefined;
  const size = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
  const length = at + 4 + size;
  if (bytes.length < length) return undefined;
  const mask = bytes.subarray(at, at + 4);
  const body = Buffer.from(bytes.subarray(at + 4, length).map((byte, index) => byte ^ (mask[index % 4] as number)));
  return { opcode: (bytes[0] as number) & 15, body, length };
}
