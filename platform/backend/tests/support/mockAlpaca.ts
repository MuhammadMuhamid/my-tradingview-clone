/**
 * A loopback stand-in for Alpaca's IEX websocket, speaking the documented
 * protocol (connected → auth → authenticated | error, subscribe → ack).
 */
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

export const KEY = "PKFIXTUREKEY0000";
export const SECRET = "fixture-secret-never-real-0000";

const CONNECTED = `[{"T":"success","msg":"connected"}]`;
const AUTHENTICATED = `[{"T":"success","msg":"authenticated"}]`;
const AUTH_FAILED = `[{"T":"error","code":402,"msg":"auth failed"}]`;
const CONNECTION_LIMIT = `[{"T":"error","code":406,"msg":"connection limit exceeded"}]`;

export interface MockAlpaca {
  url: string;
  sockets: WebSocket[];
  frames: string[];
  connections: number;
  mode: "ok" | "limit";
  close(): Promise<void>;
}

export async function mockAlpaca(): Promise<MockAlpaca> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const state: MockAlpaca = {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v2/iex`, sockets: [], frames: [],
    connections: 0, mode: "ok",
    close: () => new Promise<void>((resolve) => { for (const s of state.sockets) s.terminate(); server.close(() => resolve()); }),
  };
  server.on("connection", (socket) => {
    state.connections += 1;
    state.sockets.push(socket);
    socket.send(CONNECTED);
    socket.on("message", (data) => {
      const text = data.toString();
      state.frames.push(text);
      const message = JSON.parse(text) as { action: string; key?: string; secret?: string; trades?: string[] };
      if (message.action === "auth") {
        if (state.mode === "limit") { socket.send(CONNECTION_LIMIT); socket.close(); return; }
        if (message.key !== KEY || message.secret !== SECRET) { socket.send(AUTH_FAILED); socket.close(); return; }
        socket.send(AUTHENTICATED);
      } else if (message.action === "subscribe") {
        socket.send(JSON.stringify([{ T: "subscription", trades: message.trades, quotes: [], bars: message.trades,
          updatedBars: message.trades }]));
      }
    });
  });
  return state;
}

