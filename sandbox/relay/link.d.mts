import type { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";

export const MAX_MESSAGE: number;
export interface Channel extends Duplex {
  note(value: unknown): void;
}
export class Link extends EventEmitter {
  constructor(first: 1 | 2, onOpen: (channel: Channel, value: unknown) => void);
  received: number;
  open(value?: unknown): Channel;
  follow(socket: WebSocket): Promise<void>;
  attach(socket: WebSocket, received: number): void;
  detach(): void;
  fail(error: Error): void;
}
export function join(socket: Socket, channel: Channel): void;
