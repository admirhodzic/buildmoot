// Carries many streams over one WebSocket between the runner and the relay in a hosted sandbox. When
// the connection breaks, both ends keep what the other may have missed, and a new connection goes on
// from there. Neither end trusts the other: whoever breaks these rules only loses its own link.
import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";

const [ACK, OPEN, DATA, END, RESET, MORE, NOTE] = [0, 1, 2, 3, 4, 5, 6];
/** How much of a stream may be on its way before its reader has taken it. */
const WINDOW = 512 * 1024;
const PART = 64 * 1024;
/** How many streams the other end may have open. */
const MAX_STREAMS = 128;
/** How much is kept for a connection that may come back. */
const MAX_KEPT = 16 * 1024 * 1024;
/** Longer than any message, which is a part of a stream or a command. */
export const MAX_MESSAGE = 1024 * 1024;
const BEAT = 5000;
const QUIET = 15_000;

/** One stream. It closes without an error when the link is gone, so watch "close". */
class Channel extends Duplex {
  #link;
  #id;
  #mayStillSend = WINDOW;
  #mayStillCome = WINDOW;
  #taken = 0;
  #resume = null;
  #hasEnded = false;
  constructor(link, id) {
    super();
    this.#link = link;
    this.#id = id;
    this.on("error", () => {});
  }
  /** Tells the other end something about this stream, apart from what is in it. */
  note(value) {
    this.#link._send(NOTE, this.#id, Buffer.from(JSON.stringify(value)));
  }
  _write(chunk, encoding, done) {
    while (chunk.length) {
      const size = Math.min(chunk.length, PART, this.#mayStillSend);
      if (!size || this.#link._isFull()) {
        this.#resume = () => this._write(chunk, encoding, done);
        return;
      }
      this.#mayStillSend -= size;
      this.#link._send(DATA, this.#id, chunk.subarray(0, size));
      chunk = chunk.subarray(size);
    }
    done();
  }
  _final(done) {
    this.#link._send(END, this.#id);
    done();
  }
  _read() {
    if (this.#taken < WINDOW / 8) return;
    const size = Buffer.alloc(4);
    size.writeUInt32BE(this.#taken);
    this.#mayStillCome += this.#taken;
    this.#taken = 0;
    this.#link._send(MORE, this.#id, size);
  }
  _destroy(error, done) {
    this.#resume = null;
    this.#link._forget(this.#id, this.#hasEnded && this.writableFinished);
    done(error);
  }
  _wake() {
    const resume = this.#resume;
    this.#resume = null;
    resume?.();
  }
  _receive(type, data) {
    if (type === DATA) {
      this.#mayStillCome -= data.length;
      if (this.#hasEnded || this.#mayStillCome < 0)
        throw new Error("A stream sent more than it may");
      this.#taken += data.length;
      this.push(data);
    } else if (type === END) {
      if (!this.#hasEnded) this.push(null);
      this.#hasEnded = true;
    } else if (type === RESET) this.destroy();
    else if (type === MORE) {
      this.#mayStillSend += data.readUInt32BE();
      this._wake();
    } else if (type === NOTE) this.emit("note", JSON.parse(String(data)));
    else throw new Error("Unknown message");
  }
}

/**
 * Emits "detached" when its connection is lost, and "failed" once it cannot go on. `onOpen` gets each
 * stream that the other end opens. One end numbers its streams 1, 3, 5… and the other 2, 4, 6…
 */
export class Link extends EventEmitter {
  /** How many messages have arrived. The other end goes on after them. */
  received = 0;
  #first;
  #nextId;
  #onOpen;
  #channels = new Map();
  #socket = null;
  #beat;
  #confirmed = 0;
  #kept = [];
  #keptSize = 0;
  #unconfirmed = 0;
  #hasFailed = false;

  constructor(first, onOpen) {
    super();
    this.#first = this.#nextId = first;
    this.#onOpen = onOpen;
  }

  open(value = null) {
    const channel = new Channel(this, this.#nextId);
    if (this.#hasFailed) return channel.destroy();
    this.#channels.set(this.#nextId, channel);
    this._send(OPEN, this.#nextId, Buffer.from(JSON.stringify(value)));
    this.#nextId += 2;
    return channel;
  }

  /** Goes on with a new connection to the other end, whose first message says how many it has. */
  follow(socket) {
    return new Promise((resolve, reject) => {
      socket.on("error", () => {});
      socket.on("close", () => reject(new Error("The other end is not there")));
      // At once, because the next message can follow in the same moment.
      socket.once("message", (data) => {
        try {
          resolve(this.attach(socket, Number(String(data))));
        } catch (error) {
          this.fail(error);
          reject(error);
        }
      });
    });
  }
  /** Goes on with a connection from the other end, which has this many messages. */
  attach(socket, received) {
    if (this.#hasFailed) return socket.terminate();
    this.detach();
    this.#confirm(received);
    this.#socket = socket;
    for (const message of this.#kept) socket.send(message);
    let heard = Date.now();
    const hear = () => void (heard = Date.now());
    socket
      .on("ping", hear)
      .on("pong", hear)
      .on("error", () => {});
    socket.on("message", (data, isBinary) => {
      if (this.#socket !== socket) return;
      hear();
      try {
        if (!isBinary) throw new Error("Unknown message");
        this.#receive(data);
      } catch (error) {
        this.fail(error);
      }
    });
    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.detach();
      this.emit("detached");
    });
    this.#beat = setInterval(() => {
      if (Date.now() - heard > QUIET) return socket.terminate();
      this.#acknowledge();
      socket.ping();
    }, BEAT);
    this.#beat.unref();
  }
  detach() {
    clearInterval(this.#beat);
    const socket = this.#socket;
    this.#socket = null;
    socket?.terminate();
  }
  /** Ends everything. Nothing can be opened after this. */
  fail(error) {
    if (this.#hasFailed) return;
    this.#hasFailed = true;
    this.detach();
    this.#kept = [];
    for (const channel of [...this.#channels.values()]) channel.destroy();
    this.emit("failed", error);
  }

  #receive(data) {
    const type = data[0];
    const id = data.readUInt32BE(1);
    if (type === ACK) return this.#confirm(id);
    this.received++;
    this.#unconfirmed += data.length;
    if (this.#unconfirmed > WINDOW / 4) this.#acknowledge();
    const rest = data.subarray(5);
    if (type !== OPEN) return this.#channels.get(id)?._receive(type, rest);
    if (id % 2 === this.#first % 2 || this.#channels.has(id))
      throw new Error("A stream has a wrong number");
    const theirs = [...this.#channels.keys()].filter((n) => n % 2 === id % 2);
    if (theirs.length >= MAX_STREAMS) return this._send(RESET, id);
    const channel = new Channel(this, id);
    this.#channels.set(id, channel);
    this.#onOpen(channel, JSON.parse(String(rest)));
  }
  #acknowledge() {
    if (!this.#unconfirmed) return;
    this.#unconfirmed = 0;
    this.#socket?.send(message(ACK, this.received));
  }
  #confirm(received) {
    const count = received - this.#confirmed;
    if (!(count >= 0 && count <= this.#kept.length))
      throw new Error("The other end lost its place");
    this.#confirmed = received;
    for (const { length } of this.#kept.splice(0, count))
      this.#keptSize -= length;
    if (count && !this._isFull())
      for (const channel of [...this.#channels.values()]) channel._wake();
  }

  // The rest is for channels.
  _isFull() {
    return this.#keptSize > MAX_KEPT;
  }
  _send(type, id, data) {
    if (this.#hasFailed) return;
    const bytes = message(type, id, data);
    this.#kept.push(bytes);
    this.#keptSize += bytes.length;
    this.#socket?.send(bytes);
  }
  _forget(id, isComplete) {
    if (this.#channels.delete(id) && !isComplete) this._send(RESET, id);
  }
}

function message(type, id, data = Buffer.alloc(0)) {
  const bytes = Buffer.allocUnsafe(5 + data.length);
  bytes[0] = type;
  bytes.writeUInt32BE(id, 1);
  bytes.set(data, 5);
  return bytes;
}

/** Connects a network connection with a stream until both have ended or one of them breaks. */
export function join(socket, channel) {
  socket.on("error", () => {});
  socket.pipe(channel).pipe(socket);
  // What has arrived completely may still be on its way to the other side.
  socket.on("close", () => {
    if (!socket.readableEnded) channel.destroy();
    else channel.resume();
  });
  channel.on("close", () => {
    if (!channel.readableEnded) socket.destroy();
  });
}
