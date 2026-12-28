import type {
  LiveMessage,
  PresentPerson,
  Role,
  SessionEvent,
} from "@buildmoot/shared";

interface ConnectionOptions {
  /** Opens a connection that sends what is missing. */
  connect: () => WebSocket;
  /** Returns false if something in between is missing, so that it has to be asked for again. */
  onMessage: (data: string) => boolean;
  onLost: () => void;
  /** Called when a connection is lost. Resolves to false if there is no point in trying again. */
  mayRetry: () => Promise<boolean>;
  /** The backend speaks every 15 seconds. Longer silence than this means the connection is dead. */
  silenceMs?: number;
  retryMs?: number;
}

/** Keeps a connection to the backend, and opens a new one whenever it is lost. */
export function keepConnected({
  connect,
  onMessage,
  onLost,
  mayRetry,
  silenceMs = 35_000,
  retryMs = 1000,
}: ConnectionOptions) {
  let socket: WebSocket | undefined;
  let failures = 0;
  let isOver = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;

  const drop = () => {
    clearTimeout(silence);
    const old = socket;
    socket = undefined; // whatever it still says is ignored
    old?.close();
  };
  const lost = () => {
    drop();
    onLost();
    const wait = Math.min(retryMs * 2 ** failures++, 15_000);
    clearTimeout(retry);
    // Not all at the same moment, because a backend that restarts loses everyone at once.
    retry = setTimeout(open, wait * (0.5 + Math.random() / 2));
    void mayRetry().then((may) => {
      if (!may) stop();
    });
  };

  function open() {
    clearTimeout(retry);
    if (isOver || socket) return;
    const mine = (socket = connect());
    const listen = () => {
      clearTimeout(silence);
      silence = setTimeout(lost, silenceMs);
    };
    listen();
    mine.onerror = mine.onclose = () => {
      if (socket === mine) lost();
    };
    mine.onmessage = ({ data }) => {
      if (socket !== mine) return;
      listen();
      if (!onMessage(data)) return lost();
      failures = 0;
    };
  }
  function stop() {
    isOver = true;
    clearTimeout(retry);
    drop();
  }

  open();
  return {
    stop,
    /** Says something if there is a connection. Otherwise nobody hears it. */
    send: (text: string) => {
      if (socket?.readyState === 1) socket.send(text);
    },
    /** For when the browser says that the network is gone, which can be long before a silence shows it. */
    disconnect: () => {
      if (socket) lost();
    },
    /** Tries at once, for when the network is back or the person returns to the page. */
    reconnect: open,
  };
}

/** Lets a connection know what the browser says about the network. Returns a way to end that. */
export function heedNetwork({
  disconnect,
  reconnect,
}: Pick<ReturnType<typeof keepConnected>, "disconnect" | "reconnect">) {
  addEventListener("offline", disconnect);
  addEventListener("online", reconnect);
  document.addEventListener("visibilitychange", reconnect);
  return () => {
    removeEventListener("offline", disconnect);
    removeEventListener("online", reconnect);
    document.removeEventListener("visibilitychange", reconnect);
  };
}

export interface LiveState {
  /** All of them from the first one, in order and without gaps. */
  events: SessionEvent[];
  present: PresentPerson[];
  /** What this person may do now. Null until it is known. */
  role: Role | null;
  /** False while the beginning of a long session is still arriving. */
  isLoaded: boolean;
  isConnected: boolean;
}

interface LiveOptions extends Pick<
  ConnectionOptions,
  "mayRetry" | "silenceMs" | "retryMs"
> {
  /** Opens a connection that sends what comes after event number `after`. */
  connect: (after: number) => WebSocket;
  onChange: (state: LiveState) => void;
}

/** Keeps a copy of a session up to date. After a lost connection it asks for what it missed. */
export function followSession({ connect, onChange, ...options }: LiveOptions) {
  let state: LiveState = {
    events: [],
    present: [],
    role: null,
    isLoaded: false,
    isConnected: false,
  };
  const change = (news: Partial<LiveState>) =>
    onChange((state = { ...state, ...news }));
  const last = () => state.events.at(-1)?.seq ?? 0;
  return keepConnected({
    ...options,
    connect: () => connect(last()),
    onLost: () => {
      if (state.isConnected) change({ isConnected: false });
    },
    onMessage: (data) => {
      const { events, present, role, more } = JSON.parse(data) as LiveMessage;
      const news = events.filter((e) => e.seq > last());
      // Something in between is missing, so ask again from the last one that is certain.
      if (news.some((e, i) => e.seq !== last() + 1 + i)) return false;
      change({
        events: news.length ? [...state.events, ...news] : state.events,
        ...{ present, role },
        isLoaded: state.isLoaded || !more,
        isConnected: true,
      });
      return true;
    },
  });
}
