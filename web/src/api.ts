export type SnapshotMeta = {
  id: string;
  label: string;
  at: number;
  chars: number;
  words: number;
};

export type RoomMeta = {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  chars: number;
  words: number;
  history: SnapshotMeta[];
};

export type OnlineUser = { name: string; color: string };

export type Role = 'edit' | 'view';

export type RoomInfo = {
  room: RoomMeta;
  role: Role;
  online: OnlineUser[];
  peers: number;
  excerpt: string;
};

export type CreatedRoom = RoomInfo & { key: string };

/** Clés d'édition connues du navigateur, pour que la liste affiche le bon rôle. */
export function storedKeys(): Record<string, string> {
  const keys: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const name = localStorage.key(i);
    if (name && name.startsWith('plume:key:')) {
      keys[name.slice('plume:key:'.length)] = localStorage.getItem(name) || '';
    }
  }
  return keys;
}

function authHeaders(key?: string | null, withKeys = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (key) headers['x-plume-key'] = key;
  if (withKeys) headers['x-plume-keys'] = JSON.stringify(storedKeys());
  return headers;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
  });
  if (!res.ok) {
    let message = `Erreur ${res.status}`;
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string') message = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export type AiChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type AiStatus = {
  available: boolean;
  endpoint: string;
  model: string;
  models: string[];
  latency_ms: number;
  error?: string | null;
  default_endpoint: string;
  default_model?: string;
};

export type AiDetectedServer = { endpoint: string; models: string[]; latency_ms: number };

export type AiDiscoverResult = {
  servers: AiDetectedServer[];
  scanned: number;
  /** Vrai quand le serveur public coupe l'assistant IA (AI_ALLOWED_ENDPOINTS vide). */
  ai_disabled?: boolean;
  default_endpoint: string;
  default_model?: string;
  /** Analyse d'un dossier de modèles .gguf autorisée sur le serveur. */
  folder_enabled?: boolean;
  /** Dossier de modèles proposé par le serveur (AI_MODELS_DIR, sinon cache Hugging Face en mode local). */
  models_dir?: string;
  /** llama-server est disponible pour démarrer un modèle .gguf choisi. */
  can_launch?: boolean;
  /** Adresse du llama-server lancé par Plume, vide sinon. */
  managed_endpoint?: string;
};

export type AiGgufModel = { name: string; path: string; size: number };

export type AiFolderResult = {
  folder: string;
  /** Dossiers analysés (plusieurs en mode local sans dossier choisi). */
  folders?: string[];
  models: AiGgufModel[];
  truncated?: boolean;
  can_launch?: boolean;
};

export type AiLaunchResult = {
  ok: boolean;
  endpoint: string;
  model: string;
  models: string[];
  port?: number;
  pid?: number;
};

export type AiChatResult = {
  content: string;
  model: string;
  latency_ms: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  endpoint?: string;
};

export type AiTestCheck = { name: string; ok: boolean; detail: string; ms: number };

export type AiTestResult = {
  ok: boolean;
  endpoint: string;
  model: string;
  checks: AiTestCheck[];
  latency_ms: number;
  error?: string | null;
  default_endpoint?: string;
};

export type AiChatRequest = {
  endpoint?: string | null;
  model?: string | null;
  messages: AiChatMessage[];
  temperature?: number;
  max_tokens?: number;
  task?: string;
};

type AiChatStreamEvent = {
  delta?: string;
  done?: boolean;
  error?: string;
  content?: string;
  model?: string;
  latency_ms?: number;
  usage?: AiChatResult['usage'];
  endpoint?: string;
};

/**
 * Appelle /api/ai/chat en flux SSE : `onDelta` reçoit le texte au fur et à mesure.
 * Renvoie le résultat complet (texte, modèle, durée) à la fin du flux.
 */
/** En-tête de la clé API d'un fournisseur en ligne (jamais dans l'URL). */
function aiKeyHeaders(key?: string | null): Record<string, string> {
  const value = (key || '').trim();
  return value ? { 'x-plume-ai-key': value } : {};
}

async function aiChatStream(
  payload: AiChatRequest,
  onDelta?: (content: string, delta: string) => void,
  signal?: AbortSignal,
  key?: string | null,
): Promise<AiChatResult> {
  const res = await fetch('/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...aiKeyHeaders(key) },
    body: JSON.stringify({ ...payload, stream: true }),
    signal,
  });
  if (!res.ok) {
    let message = `Erreur ${res.status}`;
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string') message = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  if (!res.body) throw new Error('Flux de réponse indisponible.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let content = '';
  let streamError = '';
  let finalResult: AiChatResult | null = null;

  const applyLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line !== '') {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      return;
    }
    if (!dataLines.length) return;
    const data = dataLines.join('\n');
    dataLines = [];
    if (data === '[DONE]') return;
    let event: AiChatStreamEvent;
    try {
      event = JSON.parse(data) as AiChatStreamEvent;
    } catch {
      return;
    }
    if (typeof event.error === 'string' && event.error) {
      streamError = event.error;
      return;
    }
    if (typeof event.delta === 'string' && event.delta) {
      content += event.delta;
      onDelta?.(content, event.delta);
    }
    if (event.done === true) {
      finalResult = {
        content: typeof event.content === 'string' ? event.content : content,
        model: typeof event.model === 'string' ? event.model : '',
        latency_ms: typeof event.latency_ms === 'number' ? event.latency_ms : 0,
        usage: event.usage ?? null,
        endpoint: typeof event.endpoint === 'string' ? event.endpoint : undefined,
      };
    }
  };

  while (!streamError) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      applyLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      if (streamError) break;
      index = buffer.indexOf('\n');
    }
  }
  if (streamError) {
    void reader.cancel().catch(() => {});
    throw new Error(streamError);
  }
  buffer += decoder.decode();
  if (buffer) applyLine(buffer);
  applyLine('');
  const finished = finalResult as AiChatResult | null;
  if (finished) return finished;
  if (!content.trim()) throw new Error('Le serveur IA a renvoyé une réponse vide.');
  return { content, model: payload.model || '', latency_ms: 0, usage: null };
}

function aiQuery(params: { endpoint?: string | null; model?: string | null }): string {
  const query = new URLSearchParams();
  if (params.endpoint) query.set('endpoint', params.endpoint);
  if (params.model) query.set('model', params.model);
  const raw = query.toString();
  return raw ? `?${raw}` : '';
}

export const api = {
  aiStatus: (endpoint?: string | null, model?: string | null, key?: string | null) =>
    req<AiStatus>(`/api/ai/status${aiQuery({ endpoint, model })}`, { headers: aiKeyHeaders(key) }),
  aiDiscover: (endpoint?: string | null, key?: string | null) =>
    req<AiDiscoverResult>(`/api/ai/discover${aiQuery({ endpoint })}`, { headers: aiKeyHeaders(key) }),
  aiFolder: (folder?: string | null) =>
    req<AiFolderResult>(`/api/ai/folder${folder ? `?folder=${encodeURIComponent(folder)}` : ''}`),
  aiLaunch: (model: string) =>
    req<AiLaunchResult>('/api/ai/launch', { method: 'POST', body: JSON.stringify({ model }) }),
  aiStop: () => req<{ ok: boolean }>('/api/ai/stop', { method: 'POST', body: '{}' }),
  aiChat: (payload: AiChatRequest, signal?: AbortSignal, key?: string | null) =>
    req<AiChatResult>('/api/ai/chat', {
      method: 'POST',
      headers: aiKeyHeaders(key),
      body: JSON.stringify(payload),
      signal,
    }),
  aiChatStream,
  aiTest: (endpoint?: string | null, model?: string | null, key?: string | null) =>
    req<AiTestResult>('/api/ai/test', {
      method: 'POST',
      headers: aiKeyHeaders(key),
      body: JSON.stringify({ endpoint: endpoint || null, model: model || null }),
    }),
  list: () => req<{ rooms: RoomInfo[] }>('/api/rooms', { headers: authHeaders(null, true) }),
  create: (title?: string) =>
    req<CreatedRoom>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ title: title ?? null }),
    }),
  get: (id: string, key?: string | null) =>
    req<RoomInfo>(`/api/rooms/${encodeURIComponent(id)}`, { headers: authHeaders(key) }),
  rename: (id: string, title: string, key?: string | null) =>
    req<RoomInfo>(`/api/rooms/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: authHeaders(key),
      body: JSON.stringify({ title }),
    }),
  history: (id: string) =>
    req<{ history: SnapshotMeta[]; room: RoomMeta }>(`/api/rooms/${encodeURIComponent(id)}/history`),
  snapshot: (id: string, label: string, key?: string | null) =>
    req<{ snapshot: SnapshotMeta }>(`/api/rooms/${encodeURIComponent(id)}/history`, {
      method: 'POST',
      headers: authHeaders(key),
      body: JSON.stringify({ label }),
    }),
  snapshotText: (id: string, sid: string) =>
    req<{ snapshot: SnapshotMeta; text: string }>(
      `/api/rooms/${encodeURIComponent(id)}/history/${encodeURIComponent(sid)}`,
    ),
  restore: (id: string, sid: string, key?: string | null) =>
    req<{ ok: boolean }>(
      `/api/rooms/${encodeURIComponent(id)}/history/${encodeURIComponent(sid)}/restore`,
      { method: 'POST', headers: authHeaders(key), body: '{}' },
    ),
  exportUrl: (id: string) => `/api/rooms/${encodeURIComponent(id)}/export`,
};
