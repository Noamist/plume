import * as Y from 'yjs';
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';

export type ConnState = 'connecting' | 'online' | 'offline' | 'error';

const TAG_STATE = 0;
const TAG_UPDATE = 1;
const TAG_AWARENESS = 2;

type Listener = (...args: any[]) => void;

function frame(tag: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(payload.length + 1));
  buf[0] = tag;
  buf.set(payload, 1);
  return buf;
}

/**
 * Transport temps réel minimal : deltas binaires Yjs + présence.
 * Hors-ligne, les updates restent dans le document local ; à la reconnexion,
 * l'état complet est renvoyé et le CRDT fusionne sans perte.
 */
export class PlumeProvider {
  status: ConnState = 'connecting';
  private ws?: WebSocket;
  private retry = 0;
  private retryTimer?: number;
  private closed = false;
  private listeners = new Map<string, Set<Listener>>();
  private lastMessage = 0;
  private generation = 0;
  private watchdog = 0;

  constructor(
    public readonly roomId: string,
    public readonly doc: Y.Doc,
    public readonly awareness: Awareness,
    private readonly opts: { readOnly?: boolean; key?: string | null } = {},
  ) {
    doc.on('update', this.onDocUpdate);
    awareness.on('update', this.onAwarenessUpdate);
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.watchdog = window.setInterval(() => this.checkLiveness(), 15000);
    this.connect();
  }

  on(event: string, fn: Listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
  }

  private emit(event: string, ...args: any[]) {
    this.listeners.get(event)?.forEach((fn) => fn(...args));
  }

  private setStatus(status: ConnState) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    // Lecture seule : aucune écriture ne part vers le serveur.
    if (this.opts.readOnly) return;
    if (origin === this) return;
    this.send(TAG_UPDATE, update);
  };

  private onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    if (origin === this) return;
    const ids = [...changes.added, ...changes.updated, ...changes.removed];
    if (ids.length === 0) return;
    this.send(TAG_AWARENESS, encodeAwarenessUpdate(this.awareness, ids));
  };

  private onOnline = () => this.reconnectNow(true);
  private onOffline = () => this.setStatus('offline');
  private onVisibility = () => {
    if (document.visibilityState === 'visible') this.reconnectNow(false);
  };

  // Un socket TCP peut rester "OPEN" alors que le réseau est mort :
  // on force une reconnexion si aucun message n'arrive (le serveur envoie un battement toutes les 25 s).
  private checkLiveness() {
    if (this.closed) return;
    if (this.ws?.readyState !== WebSocket.OPEN) {
      this.reconnectNow(true);
    } else if (Date.now() - this.lastMessage > 45000) {
      this.reconnectNow(true);
    }
  }

  private send(tag: number, payload: Uint8Array) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(frame(tag, payload));
  }

  private connect() {
    if (this.closed) return;
    const generation = ++this.generation;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const params = new URLSearchParams({ room: this.roomId });
    // La clé d'édition voyage dans l'URL : le serveur décide du rôle.
    if (!this.opts.readOnly && this.opts.key) params.set('key', this.opts.key);
    const url = `${proto}://${location.host}/ws?${params.toString()}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.setStatus('error');
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.setStatus('connecting');

    ws.onopen = () => {
      this.retry = 0;
      this.lastMessage = Date.now();
      // État complet local : les modifications hors-ligne sont fusionnées côté serveur.
      if (!this.opts.readOnly) ws.send(frame(TAG_STATE, Y.encodeStateAsUpdate(this.doc)));
      const ids = [...this.awareness.getStates().keys()];
      if (ids.length) ws.send(frame(TAG_AWARENESS, encodeAwarenessUpdate(this.awareness, ids)));
    };

    ws.onmessage = (event) => {
      this.lastMessage = Date.now();
      if (typeof event.data === 'string') {
        try {
          this.emit('message', JSON.parse(event.data));
        } catch {
          /* ignore */
        }
        return;
      }
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      if (bytes.length === 0) return;
      const payload = bytes.subarray(1);
      switch (bytes[0]) {
        case TAG_STATE:
          Y.applyUpdate(this.doc, payload, this);
          this.setStatus('online');
          this.emit('synced');
          break;
        case TAG_UPDATE:
          Y.applyUpdate(this.doc, payload, this);
          break;
        case TAG_AWARENESS:
          applyAwarenessUpdate(this.awareness, payload, this);
          break;
      }
    };

    ws.onclose = () => {
      if (generation !== this.generation || this.closed) return;
      this.ws = undefined;
      this.setStatus(navigator.onLine ? 'connecting' : 'offline');
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  }

  private scheduleReconnect() {
    if (this.closed) return;
    window.clearTimeout(this.retryTimer);
    const delay = Math.min(800 * Math.pow(1.8, this.retry), 8000);
    this.retry += 1;
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
  }

  reconnectNow(force = false) {
    if (this.closed) return;
    window.clearTimeout(this.retryTimer);
    if (!force && this.ws?.readyState === WebSocket.OPEN) return;
    this.retry = 0;
    this.generation += 1;
    const previous = this.ws;
    this.ws = undefined;
    try {
      previous?.close();
    } catch {
      /* ignore */
    }
    this.connect();
  }

  msSinceMessage() {
    return this.lastMessage ? Date.now() - this.lastMessage : Infinity;
  }

  destroy() {
    this.closed = true;
    window.clearInterval(this.watchdog);
    window.clearTimeout(this.retryTimer);
    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisibility);
    removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()], 'local');
    try {
      this.ws?.close(1000, 'bye');
    } catch {
      /* ignore */
    }
    this.ws = undefined;
  }
}
