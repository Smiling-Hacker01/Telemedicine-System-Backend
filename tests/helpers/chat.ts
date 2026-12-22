import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";

export type Frame = { type: string } & Record<string, unknown>;

/** Starts the app on a free port; sockets need a real server. */
export async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  return `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

/** A chat client that records frames and lets a test wait for one. */
export class ChatClient {
  readonly frames: Frame[] = [];
  readonly socket: WebSocket;
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly waiting = new Set<() => void>();

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (data) => {
      this.frames.push(JSON.parse(data.toString()) as Frame);
      for (const check of [...this.waiting]) check();
    });
    this.socket.on("error", () => undefined);
    this.closed = new Promise((resolve) =>
      this.socket.on("close", (code, reason) =>
        resolve({ code, reason: reason.toString() }),
      ),
    );
  }

  send(frame: unknown): void {
    this.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  /** The first frame (past or future) that matches. */
  waitFor(
    match: string | ((frame: Frame) => boolean),
    timeoutMs = 5000,
  ): Promise<Frame> {
    const matches =
      typeof match === "string" ? (f: Frame) => f.type === match : match;
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.frames.find(matches);
        if (!found) return;
        this.waiting.delete(check);
        clearTimeout(timer);
        resolve(found);
      };
      const timer = setTimeout(() => {
        this.waiting.delete(check);
        reject(
          new Error(
            `No such frame within ${timeoutMs} ms; got ${JSON.stringify(this.frames)}`,
          ),
        );
      }, timeoutMs);
      this.waiting.add(check);
      check();
    });
  }

  of(type: string): Frame[] {
    return this.frames.filter((f) => f.type === type);
  }

  /** The close code, or an error if the socket stays open. */
  async closeCode(timeoutMs = 5000): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("The socket is still open")),
        timeoutMs,
      );
    });
    try {
      return (await Promise.race([this.closed, late])).code;
    } finally {
      clearTimeout(timer);
    }
  }
}
