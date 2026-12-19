import type { MessageEntryDirection } from './results.js';

/** A frame of a WebSocket, as the component sent or received it; `render` is the one that created the socket. */
export interface SocketMessage<Render> {
  render: Render;
  /** The URL of the socket. */
  url: string;
  direction: MessageEntryDirection;
  data: unknown;
}

// A socket the component created while a render recorded. It only counts once MSW reported it with its
// `connection` event: any other socket (e.g. of the preview itself) is none of the addon's business.
interface TrackedSocket {
  render: unknown;
  href: string;
  connected: boolean;
}

// MSW's `connection` event carries the URL but not the socket, so the sockets wait here until it arrives. MSW reports
// a socket right after its construction, so one that is still waiting when the next render starts never will be.
let unreported: TrackedSocket[] = [];
// Set by recordWebSockets, which runs before the wrapper can construct a socket.
let renderOf: () => unknown;
let deliver: (message: SocketMessage<unknown>) => void;

const WRAPPED = Symbol('mokapi.websocket');

function track(socket: WebSocket): void {
  const render = renderOf();
  if (render === undefined) return;
  const tracked: TrackedSocket = { render, href: new URL(socket.url).href, connected: false };
  unreported = unreported.filter((waiting) => waiting.render === render);
  unreported.push(tracked);
  const record = (direction: MessageEntryDirection, data: unknown) => {
    if (!tracked.connected) return;
    try {
      deliver({ render, url: tracked.href, direction, data });
    } catch {
      // The component's socket works whatever the addon does with the frame.
    }
  };
  // Registered first, so a message is recorded before the component's own listeners react to it.
  socket.addEventListener('message', (event) => record('server-to-client', event.data));
  const send = socket.send;
  // Recorded before the call: a mocked server may answer from within it.
  socket.send = (data) => {
    record('client-to-server', data);
    return send.call(socket, data);
  };
}

function wrap(webSocket: typeof WebSocket): typeof WebSocket {
  return new Proxy(webSocket, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(target, args, newTarget) as WebSocket;
      track(socket);
      return socket;
    },
    get: (target, property, receiver) => property === WRAPPED || Reflect.get(target, property, receiver),
  });
}

/**
 * Records the frames of the sockets the component creates while `currentRender` names a render; the render is the one
 * that was current at construction. MSW patches `globalThis.WebSocket` when it starts, so this wraps what is there,
 * once, and again when something else replaced it (MSW restarted). The wrapper stays: it records nothing without a render.
 */
export function recordWebSockets<Render>(currentRender: () => Render | undefined, onMessage: (message: SocketMessage<Render>) => void): void {
  renderOf = currentRender;
  deliver = onMessage as (message: SocketMessage<unknown>) => void;
  const { WebSocket: webSocket } = globalThis;
  if (typeof webSocket !== 'function' || (webSocket as unknown as Record<symbol, unknown>)[WRAPPED]) return;
  globalThis.WebSocket = wrap(webSocket);
}

/** MSW reported a connection to this URL: the oldest socket of the current render waiting for it is the one. */
export function socketConnected(url: string | URL): void {
  const href = new URL(url).href;
  // Without a waiting socket renderOf is not called: a connection can be reported before anything records.
  const index = unreported.findIndex((socket) => socket.href === href && socket.render === renderOf());
  if (index >= 0) unreported.splice(index, 1)[0].connected = true;
}
