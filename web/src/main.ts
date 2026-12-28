import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { Awareness } from 'y-protocols/awareness';
import { EditorView, KeyBinding } from '@codemirror/view';
import { api, AiChatMessage, AiDetectedServer, AiGgufModel, AiStatus, AiTestResult, Role, RoomInfo, SnapshotMeta } from './api';
import { ConnState, PlumeProvider } from './collab';
import {
  clearGhost,
  createEditor,
  EditorHandle,
  getGhost,
  loadFontSize,
  setGhost,
} from './editor';
import {
  AI_LENGTH_SCALES,
  AI_PREFS_DEFAULTS,
  AI_TASKS,
  AUTO_DELAYS,
  AUTO_LIMITS,
  AiPlan,
  AiPrefs,
  AiTaskId,
  AiTaskKind,
  applyAiPrefs,
  autoCorrectPlan,
  autoSuggestPlan,
  buildAiMessages,
  cleanModelText,
  DiffSegment,
  ensureLeadingSpace,
  hasMeaningfulChange,
  hashText,
  isTruncated,
  repeatsRecent,
  restoreMarkdown,
  splitForCorrection,
  tailContext,
  trimEcho,
  tokenBudget,
  TRANSLATE_LANGUAGES,
  tuneTemperature,
  wordDiff,
} from './ai';
import { DiffLine, diffSummary } from './diff';
import {
  atelierContextText,
  atelierEnsureHeading,
  atelierFlush,
  atelierNextScenes,
  atelierOnDocChange,
  atelierPreviousHeading,
  atelierSceneBrief,
  atelierSectionTail,
  closeAtelier,
  destroyAtelier,
  initAtelier,
  isAtelierOpen,
  toggleAtelier,
  type AtelierHost,
  type AtelierSceneBrief,
} from './atelier';
import { documentStats, escapeHtml, outline, relativeTime, renderMarkdown } from './util';
import './styles.css';

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T =>
  document.querySelector(selector) as T;

const app = $('#app');
const roomListEl = $('#room-list');
const roomsCountEl = $('#rooms-count');
const sidePanelEl = $('#side-panel');
const presenceEl = $('#presence');
const statusPill = $('#status-pill');
const titleInput = $<HTMLInputElement>('#title-input');
const catchupEl = $('#catchup');
const statsEl = $('#stats');
const roomIdEl = $('#room-id');
const previewEl = $('#preview');
const workspaceEl = $('#workspace');
const paletteEl = $('#palette');
const paletteInput = $<HTMLInputElement>('#palette-input');
const paletteList = $('#palette-list');
const modalEl = $('#modal');
const toastsEl = $('#toasts');
const nameInput = $<HTMLInputElement>('#name-input');
const meAvatar = $('#me-avatar');
const followInfo = $('#follow-info');
const rolePill = $<HTMLButtonElement>('#role-pill');

const COLORS = ['#7c5cff', '#22c55e', '#f59e0b', '#ec4899', '#06b6d4', '#ef4444', '#14b8a6', '#a3e635'];

const ICONS = {
  close:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>',
  send:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>',
  plus:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>',
};

type Tab = 'chat' | 'history' | 'outline' | 'info' | 'ai';

type Identity = { name: string; color: string };

type ChatMessage = {
  id: string;
  name: string;
  color: string;
  text: string;
  at: number;
};

const state = {
  rooms: [] as RoomInfo[],
  room: null as RoomInfo | null,
  roomId: null as string | null,
  role: 'view' as Role,
  doc: null as Y.Doc | null,
  provider: null as PlumeProvider | null,
  persistence: null as IndexeddbPersistence | null,
  awareness: null as Awareness | null,
  editor: null as EditorHandle | null,
  tab: 'chat' as Tab,
  history: [] as SnapshotMeta[],
  followId: null as number | null,
  previewOn: false,
  focusOn: false,
  paletteItems: [] as PaletteAction[],
  paletteIndex: 0,
  searchTerm: '',
  typingSentAt: 0,
  timers: {
    stats: 0,
    preview: 0,
    typing: 0,
    rename: 0,
    catchup: 0,
  },
  ai: {
    enabled: localStorage.getItem('plume:ai:enabled') !== '0',
    /** Adresse saisie par l'utilisateur ('' = détection automatique). */
    custom: localStorage.getItem('plume:ai:endpoint') || '',
    /** Clé API d'un fournisseur en ligne (Freebuff, OpenAI…), vide pour un serveur local. */
    apiKey: localStorage.getItem('plume:ai:key') || '',
    /** Serveur actif, choisi parmi les serveurs détectés. */
    endpoint: '',
    /** Modèle actif, choisi parmi les modèles détectés. */
    model: localStorage.getItem('plume:ai:model') || '',
    /** Serveurs et modèles trouvés par la détection automatique. */
    detected: [] as AiDetectedServer[],
    /** Modèles .gguf trouvés : `folder` = chemin affiché, `key` = dossier demandé (pour comparer). */
    gguf: { folder: '', key: '', models: [] as AiGgufModel[], loading: false, error: '', truncated: false },
    /** Analyse de dossier autorisée par le serveur. */
    folderEnabled: true,
    /** Dossier de modèles proposé par le serveur (AI_MODELS_DIR). */
    modelsDir: '',
    /** llama-server peut être démarré par le serveur. */
    canLaunch: true,
    /** Modèle .gguf en cours de démarrage (chemin), '' sinon. */
    launching: '',
    /** Serveur llama-server lancé par Plume (endpoint), '' sinon. */
    managedEndpoint: '',
    /** Serveur public avec assistant IA coupé (AI_ALLOWED_ENDPOINTS vide). */
    remoteDisabled: false,
    detectedAt: 0,
    detecting: false,
    prefs: loadAiPrefs(),
    status: null as AiStatus | null,
    statusError: '',
    checkedAt: 0,
    inFlight: false,
    busy: false,
    busyLabel: '',
    live: null as { text: string; mono: boolean } | null,
    startedAt: 0,
    seq: 0,
    notice: '',
    result: null as AiResult | null,
    proposal: null as AiProposal | null,
    test: null as AiTestResult | null,
    testing: false,
    ghostActive: false,
    lastAutoCorrect: '',
    lastAutoSuggest: '',
    autoSeq: 0,
    suggestSeq: 0,
    /** Mode Full IA : planifie, rédige, relit et améliore le document en autonomie. */
    full: {
      on: false,
      seq: 0,
      reqSeq: 0,
      timer: 0,
      round: 0,
      stage: '',
      blockCursor: 0,
      failures: 0,
      offline: 0,
      status: '',
      abort: null,
      goal: localStorage.getItem('plume:ai:fullGoal') || '',
      plan: [] as string[],
      planTotal: 0,
      planDone: 0,
      failed: [] as string[],
      corrected: 0,
      cycles: 0,
      pending: null as { item: string; text: string } | null,
      improveLeft: 0,
      lastSummary: '',
    } as FullState,
    timers: {
      correct: 0,
      suggest: 0,
      poll: 0,
      tick: 0,
    },
  },
};

// Sans adresse personnalisée, la détection automatique choisit le serveur.
state.ai.custom = normalizeEndpoint(state.ai.custom);
state.ai.endpoint = state.ai.custom;

type AiResult = {
  label: string;
  kind: AiTaskKind;
  before: string;
  after: string;
  from: number;
  to: number;
  segments: DiffSegment[];
  model: string;
  ms: number;
  hadSelection: boolean;
};

type AiProposal = {
  before: string;
  after: string;
  segments: DiffSegment[];
  from: number;
  to: number;
};

type AiSettings = {
  autoCorrect: boolean;
  autoSuggest: boolean;
  autoApply: boolean;
  translateTo: string;
};

const AI_DEFAULTS: AiSettings = {
  autoCorrect: true,
  autoSuggest: true,
  autoApply: false,
  translateTo: 'anglais',
};

/** Mode Full IA : l'assistant travaille seul (plan, rédaction, relecture, amélioration). */
const FULL_AI = {
  /** Pause entre deux tours avec un modèle local (ms). */
  pauseMs: 2500,
  /** Pause entre deux tours avec une IA en ligne, plus rapide (ms). */
  onlinePauseMs: 800,
  /** Attente quand le modèle est occupé par une autre génération (ms). */
  waitMs: 900,
  /** Délai avant un nouvel essai quand le modèle est hors ligne (ms). */
  retryMs: 6000,
  /** Longueur minimale d'un passage à améliorer. */
  minBlockChars: 50,
  /** Longueur maximale d'un passage envoyé pour amélioration. */
  maxBlockChars: 1400,
  /** Fin du document envoyée pour ajouter du contenu. */
  tailChars: 1800,
  /** Longueur maximale d'un ajout libre (caractères). */
  maxAddChars: 1800,
  /** Longueur maximale d'une section rédigée (caractères). */
  maxSectionChars: 2600,
  /** Fin du document envoyée pour préparer le plan (caractères). */
  planTailChars: 1200,
  /** Nombre maximal de sections proposées par un plan. */
  maxPlanSteps: 6,
  /** Passages améliorés après chaque plan avant de replanifier. */
  improveRoundsPerCycle: 2,
  /** Nombre maximal de plans avant l'arrêt (garde-fou). */
  maxCycles: 6,
  /** Nombre maximal de tours (requêtes) avant l'arrêt automatique. */
  maxRounds: 40,
  /** Échecs de suite avant l'arrêt automatique. */
  maxFailures: 3,
};

/** Fournisseurs en ligne proposés : API compatible OpenAI, avec clé Bearer. */
type AiProvider = { id: string; label: string; endpoint: string; keyUrl?: string };
const AI_PROVIDERS: AiProvider[] = [
  { id: 'local', label: 'Local / automatique', endpoint: '' },
  { id: 'freebuff', label: 'Freebuff (en ligne)', endpoint: 'https://api.freebuff.page', keyUrl: 'https://freebuff.com/account/api' },
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'openrouter', label: 'OpenRouter', endpoint: 'https://openrouter.ai/api', keyUrl: 'https://openrouter.ai/keys' },
  { id: 'groq', label: 'Groq', endpoint: 'https://api.groq.com/openai', keyUrl: 'https://console.groq.com/keys' },
  { id: 'mistral', label: 'Mistral', endpoint: 'https://api.mistral.ai', keyUrl: 'https://console.mistral.ai/api-keys' },
  { id: 'deepseek', label: 'DeepSeek', endpoint: 'https://api.deepseek.com', keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'together', label: 'Together', endpoint: 'https://api.together.xyz', keyUrl: 'https://api.together.ai/settings/api-keys' },
  { id: 'gemini', label: 'Google Gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', keyUrl: 'https://aistudio.google.com/apikey' },
  { id: 'other', label: 'Autre (compatible OpenAI)', endpoint: '' },
];

type FullStage = 'plan' | 'write' | 'review' | 'improve';

type FullBlock = { from: number; to: number; text: string };

type FullState = {
  on: boolean;
  /** Jeton du cycle en cours : change à chaque arrêt pour ignorer les réponses en retard. */
  seq: number;
  /** Jeton de la requête en cours : seule la dernière peut rendre la main. */
  reqSeq: number;
  timer: number;
  round: number;
  stage: '' | FullStage;
  /** Passage suivant à améliorer (rotation dans le document). */
  blockCursor: number;
  failures: number;
  /** Essais de suite avec le modèle hors ligne. */
  offline: number;
  status: string;
  /** Requête en cours, annulée par l'arrêt du mode. */
  abort: AbortController | null;
  /** Objectif donné par l'utilisateur ('' = déduire du titre et du document). */
  goal: string;
  /** Sections restantes du plan courant. */
  plan: string[];
  /** Sections prévues au total et déjà traitées (affichage). */
  planTotal: number;
  planDone: number;
  /** Titres de sections que le modèle n'a pas su écrire (ignorés jusqu'à la fin de la session). */
  failed: string[];
  /** Corrections appliquées par la relecture. */
  corrected: number;
  /** Plans reçus depuis le démarrage (garde-fou). */
  cycles: number;
  /** Section écrite qui attend sa relecture. */
  pending: { item: string; text: string } | null;
  /** Passages restant à améliorer avant de replanifier. */
  improveLeft: number;
  /** Chapitres de la structure en cours de rédaction (mode roman). */
  scenes: { id: string; title: string; heading: string }[];
  /** Passages améliorés avec succès. */
  improved: number;
  /** Modifications appliquées pendant le cycle en cours (garde-fou anti-boucle). */
  cycleProgress: number;
  /** Vrai pendant la rédaction de chapitres guidés par la structure. */
  chapter: boolean;
  /** Bilan de la dernière session (affiché quand le mode est arrêté). */
  lastSummary: string;
};

type PaletteAction = {
  label: string;
  hint?: string;
  run: () => void | Promise<void>;
};

// ---------------------------------------------------------------------------
// Identité locale
// ---------------------------------------------------------------------------

const identity: Identity = {
  name: localStorage.getItem('plume:name') || `Invité ${Math.floor(1000 + Math.random() * 9000)}`,
  color: localStorage.getItem('plume:color') || COLORS[Math.floor(Math.random() * COLORS.length)],
};
localStorage.setItem('plume:name', identity.name);
localStorage.setItem('plume:color', identity.color);

function initial(name: string): string {
  return (name.trim()[0] || '?').toUpperCase();
}

// ---------------------------------------------------------------------------
// Droits d'accès (la clé d'édition reste locale ; le serveur décide du rôle)
// ---------------------------------------------------------------------------

function storedKey(id: string): string | null {
  return localStorage.getItem(`plume:key:${id}`);
}

function storeKey(id: string, key: string) {
  if (key) localStorage.setItem(`plume:key:${id}`, key);
}

function canEdit(): boolean {
  return state.role === 'edit';
}

function renderRole() {
  const edit = canEdit();
  rolePill.hidden = !state.roomId;
  rolePill.className = `role-pill ${edit ? 'edit' : 'view'}`;
  rolePill.textContent = edit ? 'Édition' : 'Lecture seule';
  rolePill.title = edit
    ? 'Vous pouvez modifier ce document et partager le lien d’édition.'
    : 'Vous ne pouvez pas modifier ce document. Cliquez pour le lien d’édition.';
  app.classList.toggle('read-only', !edit);
  titleInput.readOnly = !edit;
  titleInput.title = edit ? '' : 'Lecture seule : le titre ne se modifie pas';
}

function renderIdentity() {
  nameInput.value = identity.name;
  meAvatar.textContent = initial(identity.name);
  meAvatar.setAttribute('style', `--c:${identity.color}`);
  meAvatar.title = `${identity.name} — cliquer pour changer de couleur`;
}

// ---------------------------------------------------------------------------
// Thème
// ---------------------------------------------------------------------------

function isDark(): boolean {
  return document.documentElement.dataset.theme !== 'light';
}

function applyTheme(theme: 'dark' | 'light') {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('plume:theme', theme);
  $<HTMLMetaElement>('meta[name="theme-color"]').content = theme === 'dark' ? '#0e0f11' : '#fbfbfc';
  state.editor?.setTheme(theme === 'dark');
}

function toggleTheme() {
  applyTheme(isDark() ? 'light' : 'dark');
  toast(`Thème ${isDark() ? 'sombre' : 'clair'}`);
}

/** Style roman : texte en serif, interligne plus large (confort de lecture). */
function applyRomanStyle(on: boolean) {
  app.classList.toggle('style-roman', on);
  try {
    localStorage.setItem('plume:roman', on ? '1' : '0');
  } catch {
    /* stockage indisponible */
  }
  const btn = document.getElementById('roman-btn');
  btn?.classList.toggle('active', on);
  btn?.setAttribute('aria-pressed', on ? 'true' : 'false');
}

// ---------------------------------------------------------------------------
// Salles
// ---------------------------------------------------------------------------

async function refreshRooms(silent = false): Promise<void> {
  try {
    const { rooms } = await api.list();
    state.rooms = rooms;
    if (state.roomId) {
      const current = rooms.find((r) => r.room.id === state.roomId);
      if (current) {
        state.room = current;
        if (document.activeElement !== titleInput) titleInput.value = current.room.title;
        renderStatus();
      }
    }
    renderRooms();
  } catch {
    if (!silent) toast('Impossible de charger les salles', 'error');
  }
}

function renderRooms() {
  const term = state.searchTerm.trim().toLowerCase();
  const rooms = state.rooms.filter((r) => !term || r.room.title.toLowerCase().includes(term));
  roomsCountEl.textContent = rooms.length ? `${rooms.length}` : '';
  if (!rooms.length) {
    roomListEl.innerHTML = `<p class="empty">Aucune salle. Créez-en une.</p>`;
    return;
  }
  roomListEl.innerHTML = rooms
    .map((info) => {
      const active = info.room.id === state.roomId ? 'active' : '';
      const dots = info.online
        .slice(0, 3)
        .map((u) => `<i style="background:${safeColor(u.color)}"></i>`)
        .join('');
      const excerpt = info.excerpt || (info.room.words ? `${info.room.words} mots` : 'Document vide');
      return `<button class="room ${active}" data-room="${info.room.id}">
        <div class="room-top">
          <span class="room-title">${escapeHtml(info.room.title)}</span>
          <span class="room-time">${relativeTime(info.room.updated_at)}</span>
        </div>
        <div class="room-excerpt">${escapeHtml(excerpt)}</div>
        <div class="room-meta">${dots ? `<span class="dots">${dots}</span>` : ''}<span>${info.online.length ? `${info.online.length} en ligne` : ''}</span></div>
      </button>`;
    })
    .join('');
}

roomListEl.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest('[data-room]') as HTMLElement | null;
  if (!target) return;
  const id = target.dataset.room!;
  void openRoom(id);
  app.classList.remove('sidebar-open');
});

// ---------------------------------------------------------------------------
// Ouverture / fermeture d'une salle
// ---------------------------------------------------------------------------

let switchToken = 0;

async function openRoom(
  id: string,
  opts: { push?: boolean; replace?: boolean; key?: string } = {},
): Promise<RoomInfo | null> {
  if (state.roomId === id) return null;
  const token = ++switchToken;
  saveLastSeen();
  teardownRoom();
  resetAiRoom();

  // Clé d'édition : depuis le lien (`?k=`), sinon depuis ce navigateur.
  const params = new URLSearchParams(location.search);
  const urlKey = params.get('r') === id ? params.get('k') : null;
  const key = opts.key ?? urlKey ?? storedKey(id);
  if (key) storeKey(id, key);

  let info: RoomInfo;
  try {
    info = await api.get(id, key);
  } catch (err) {
    toast((err as Error).message || 'Salle introuvable', 'error');
    if (window.location.search.includes('r=')) {
      window.history.replaceState({}, '', window.location.pathname);
    }
    return null;
  }
  if (token !== switchToken) return null;

  state.room = info;
  state.roomId = id;
  state.role = info.role;
  localStorage.setItem('plume:lastRoom', id);
  const url = new URL(window.location.href);
  url.searchParams.set('r', id);
  if (info.role === 'edit' && key) url.searchParams.set('k', key);
  else url.searchParams.delete('k');
  if (opts.replace) window.history.replaceState({ room: id }, '', url.toString());
  else if (opts.push !== false) window.history.pushState({ room: id }, '', url.toString());
  document.title = `${info.room.title} — Plume`;
  titleInput.value = info.room.title;
  roomIdEl.textContent = `#${id}`;
  catchupEl.classList.add('hidden');

  const doc = new Y.Doc({ guid: `plume:${id}` });
  const awareness = new Awareness(doc);
  awareness.setLocalStateField('user', { name: identity.name, color: identity.color });
  awareness.on('change', renderPresence);

  const provider = new PlumeProvider(id, doc, awareness, {
    readOnly: info.role === 'view',
    key: info.role === 'edit' ? key : null,
  });
  provider.on('status', (status: ConnState) => renderStatus(status));
  provider.on('message', onServerEvent);
  provider.on('synced', () => renderStatus());

  const persistence = new IndexeddbPersistence(`plume:${id}`, doc);

  state.doc = doc;
  state.provider = provider;
  state.persistence = persistence;
  state.awareness = awareness;
  state.followId = null;

  const editor = createEditor({
    parent: $('#editor'),
    ytext: doc.getText('content'),
    awareness,
    dark: isDark(),
    readOnly: info.role === 'view',
    extraKeymap: editorKeymap,
    onChange: () => {},
    onSelection: () => onEditorSelectionAi(),
  });
  state.editor = editor;

  doc.getMap('ai').observe(handleAiMapChanged);
  syncAiSettingsUi();
  void refreshAiStatus(true);

  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === provider) return;
    if (origin === 'restore') return;
    pingTyping();
    if (state.followId !== null) stopFollow(false);
    onLocalAiEdit();
  });
  doc.on('update', onDocChanged);

  const chat = doc.getArray<string>('chat');
  chat.observe(renderChatMessages);

  const seenText = localStorage.getItem(`plume:seen:${id}`);
  void persistence.whenSynced.then(() => {
    if (token !== switchToken) return;
    window.clearTimeout(state.timers.catchup);
    state.timers.catchup = window.setTimeout(() => {
      if (token === switchToken) showCatchup(seenText);
    }, 1500);
  });

  renderPresence();
  renderStatus();
  renderRole();
  updateStats();
  renderSidePanel();
  initAtelier(atelierHost());
  void refreshHistory();
  return info;
}

function teardownRoom() {
  destroyAtelier();
  window.clearTimeout(state.timers.catchup);
  state.editor?.destroy();
  state.provider?.destroy();
  state.persistence?.destroy();
  state.awareness?.destroy();
  state.doc?.destroy();
  state.editor = null;
  state.provider = null;
  state.persistence = null;
  state.awareness = null;
  state.doc = null;
  state.role = 'view';
  state.followId = null;
  rolePill.hidden = true;
  app.classList.remove('read-only');
  followInfo.textContent = '';
  $('#editor').innerHTML = '';
  presenceEl.innerHTML = '';
  statsEl.textContent = '';
  roomIdEl.textContent = '';
  catchupEl.classList.add('hidden');
}

function currentText(): string {
  return state.doc ? state.doc.getText('content').toString() : '';
}

function saveLastSeen() {
  if (!state.roomId || !state.doc) return;
  try {
    localStorage.setItem(`plume:seen:${state.roomId}`, currentText());
    localStorage.setItem(`plume:seenAt:${state.roomId}`, String(Date.now()));
  } catch {
    /* quota */
  }
}

async function createRoom() {
  try {
    const created = await api.create();
    storeKey(created.room.id, created.key);
    await refreshRooms(true);
    await openRoom(created.room.id);
    titleInput.focus();
    titleInput.select();
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Synchro, statut, présence
// ---------------------------------------------------------------------------

function renderStatus(force?: ConnState) {
  const status = force ?? state.provider?.status ?? 'connecting';
  const labels: Record<ConnState, string> = {
    connecting: 'Synchronisation…',
    online: 'En ligne',
    offline: 'Hors ligne — édition locale',
    error: 'Réseau indisponible',
  };
  statusPill.className = `status-pill ${status}`;
  statusPill.innerHTML = `<i></i><span>${labels[status]}</span>`;
  statusPill.title = status === 'online' ? 'Connecté au serveur temps réel' : labels[status];
}

type PresenceUser = { id: number; name: string; color: string; typing: boolean; self: boolean };

function presenceUsers(): PresenceUser[] {
  const doc = state.doc;
  const awareness = state.awareness;
  if (!doc || !awareness) return [];
  const users: PresenceUser[] = [];
  awareness.getStates().forEach((value: any, clientId: number) => {
    const user = value?.user;
    if (!user?.name) return;
    users.push({
      id: clientId,
      name: String(user.name),
      color: String(user.color || '#7c5cff'),
      typing: typeof value.typing === 'number' && Date.now() - value.typing < 2600,
      self: clientId === doc.clientID,
    });
  });
  users.sort((a, b) => Number(a.self) - Number(b.self));
  return users;
}

function renderPresence() {
  const users = presenceUsers();
  const shown = users.slice(0, 7);
  presenceEl.innerHTML =
    shown
      .map(
        (u) => `<button class="avatar ${u.self ? 'self' : ''} ${u.typing ? 'typing' : ''}" data-client="${u.id}"
          style="--c:${safeColor(u.color)}" title="${escapeHtml(u.name)}${u.self ? ' (vous)' : ' — cliquer pour suivre'}${u.typing ? ' — écrit…' : ''}">${initial(u.name)}</button>`,
      )
      .join('') +
    (users.length > shown.length ? `<span class="avatar more">+${users.length - shown.length}</span>` : '');
}

presenceEl.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest('[data-client]') as HTMLElement | null;
  if (!target) return;
  const id = Number(target.dataset.client);
  if (Number.isFinite(id)) startFollow(id);
});

function startFollow(clientId: number) {
  if (!state.awareness || !state.doc) return;
  if (clientId === state.doc.clientID) return;
  const presence = presenceUsers().find((u) => u.id === clientId);
  if (!presence) return;
  state.followId = clientId;
  renderFollowInfo();
  scrollToFollow();
  toast(`Vous suivez ${presence.name}`);
}

function scrollToFollow() {
  const doc = state.doc;
  const awareness = state.awareness;
  const editor = state.editor;
  if (!doc || !awareness || !editor || state.followId === null) return;
  const value: any = awareness.getStates().get(state.followId);
  const anchor = value?.cursor?.anchor;
  if (!anchor) return;
  try {
    const absolute = Y.createAbsolutePositionFromRelativePosition(anchor, doc);
    if (absolute && absolute.index <= editor.view.state.doc.length) {
      editor.view.dispatch({
        effects: EditorView.scrollIntoView(absolute.index, { y: 'center' }),
      });
    }
  } catch {
    /* position obsolète */
  }
}

function stopFollow(notify = true) {
  if (state.followId === null) return;
  state.followId = null;
  renderFollowInfo();
  if (notify) toast('Suivi arrêté');
}

function renderFollowInfo() {
  if (state.followId === null) {
    followInfo.innerHTML = '';
    return;
  }
  const user = presenceUsers().find((u) => u.id === state.followId);
  followInfo.innerHTML = `<span class="follow">Suivi : ${escapeHtml(user?.name || 'utilisateur')} <button class="link" id="stop-follow">arrêter</button></span>`;
  $('#stop-follow').addEventListener('click', () => stopFollow());
}

function pingTyping() {
  const now = Date.now();
  if (!state.awareness) return;
  if (now - state.typingSentAt < 1200) return;
  state.typingSentAt = now;
  state.awareness.setLocalStateField('typing', now);
  window.clearTimeout(state.timers.typing);
  state.timers.typing = window.setTimeout(() => {
    state.awareness?.setLocalStateField('typing', 0);
    renderPresence();
  }, 2800);
}

window.setInterval(() => {
  if (presenceUsers().some((u) => u.typing)) renderPresence();
}, 1500);

// ---------------------------------------------------------------------------
// Stats, aperçu, sommaire
// ---------------------------------------------------------------------------

function onDocChanged() {
  atelierOnDocChange();
  window.clearTimeout(state.timers.stats);
  state.timers.stats = window.setTimeout(() => {
    updateStats();
    if (state.previewOn) schedulePreview();
    if (state.tab === 'outline') renderSidePanel();
  }, 220);
}

function updateStats() {
  const stats = documentStats(currentText());
  statsEl.textContent = `${stats.words} mots · ${stats.chars} car. · ${stats.readingMinutes} min`;
  if (state.tab === 'info') renderSidePanel();
}

function schedulePreview() {
  window.clearTimeout(state.timers.preview);
  state.timers.preview = window.setTimeout(renderPreview, 400);
}

function renderPreview() {
  previewEl.innerHTML = renderMarkdown(currentText());
}

function togglePreview() {
  if (isAtelierOpen()) closeAtelier();
  state.previewOn = !state.previewOn;
  workspaceEl.classList.toggle('preview-on', state.previewOn);
  $('#preview-btn').classList.toggle('active', state.previewOn);
  if (state.previewOn) renderPreview();
}

function toggleFocus() {
  state.focusOn = !state.focusOn;
  app.classList.toggle('focus-on', state.focusOn);
  $('#focus-btn').classList.toggle('active', state.focusOn);
  toast(state.focusOn ? 'Mode concentration activé' : 'Mode concentration désactivé');
}

// ---------------------------------------------------------------------------
// Panneau latéral
// ---------------------------------------------------------------------------

function selectTab(tab: Tab) {
  state.tab = tab;
  document.querySelectorAll('#side-tabs button').forEach((button) => {
    button.classList.toggle('active', (button as HTMLElement).dataset.tab === tab);
  });
  renderSidePanel();
  // Les versions changent aussi avec la Full IA, l'atelier ou un autre participant :
  // on relit la liste du serveur à chaque ouverture de l'onglet.
  if (tab === 'history') void refreshHistory();
}

function renderSidePanel() {
  switch (state.tab) {
    case 'chat':
      renderChatPanel();
      break;
    case 'history':
      renderHistoryPanel();
      break;
    case 'outline':
      renderOutlinePanel();
      break;
    case 'info':
      renderInfoPanel();
      break;
    case 'ai':
      renderAiPanel();
      break;
  }
}

// --- Chat ---

function renderChatPanel() {
  const edit = canEdit();
  sidePanelEl.innerHTML = `
    <div class="panel-head"><span>Discussion</span><span class="muted small">${edit ? 'en direct' : 'lecture seule'}</span></div>
    <div id="chat-messages" class="chat-messages"></div>
    ${
      edit
        ? `<form id="chat-form" class="chat-form">
      <input id="chat-input" type="text" maxlength="2000" placeholder="Écrire un message…" autocomplete="off" />
      <button class="btn primary" type="submit" aria-label="Envoyer">${ICONS.send}</button>
    </form>`
        : '<p class="empty">Lecture seule : la discussion est fermée. Demandez le lien d’édition pour écrire et discuter.</p>'
    }`;
  renderChatMessages();
  $('#chat-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    sendChat();
  });
}

function sendChat() {
  if (!canEdit()) return;
  const input = document.getElementById('chat-input') as HTMLInputElement | null;
  if (!input) return;
  const text = input.value.trim();
  if (!text || !state.doc) return;
  const message: ChatMessage = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: identity.name,
    color: identity.color,
    text,
    at: Date.now(),
  };
  state.doc.getArray<string>('chat').push([JSON.stringify(message)]);
  input.value = '';
  input.focus();
}

function renderChatMessages() {
  const box = document.getElementById('chat-messages');
  if (!box || !state.doc) return;
  const messages: ChatMessage[] = state.doc
    .getArray<string>('chat')
    .toArray()
    .map((raw) => {
      try {
        return JSON.parse(raw) as ChatMessage;
      } catch {
        return null;
      }
    })
    .filter((m): m is ChatMessage => Boolean(m && m.text));
  if (!messages.length) {
    box.innerHTML = `<p class="empty">Aucun message. La discussion est stockée dans le document : elle fonctionne aussi hors ligne.</p>`;
    return;
  }
  box.innerHTML = messages
    .slice(-200)
    .map(
      (m) => `<div class="msg ${m.name === identity.name ? 'own' : ''}">
        <span class="avatar small" style="--c:${safeColor(m.color)}">${initial(m.name)}</span>
        <div class="msg-body">
          <div class="msg-head"><b>${escapeHtml(m.name)}</b><time>${new Date(m.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</time></div>
          <div class="msg-text">${escapeHtml(m.text).replace(/\n/g, '<br />')}</div>
        </div>
      </div>`,
    )
    .join('');
  box.scrollTop = box.scrollHeight;
}

// --- Historique ---

async function refreshHistory() {
  if (!state.roomId) return;
  try {
    const { history } = await api.history(state.roomId);
    state.history = history.slice().reverse();
  } catch {
    state.history = [];
  }
  if (state.tab === 'history') renderHistoryPanel();
}

function renderHistoryPanel() {
  const edit = canEdit();
  sidePanelEl.innerHTML = `
    <div class="panel-head"><span>Versions</span>${edit ? `<button class="btn small primary" id="new-snapshot">${ICONS.plus} Créer</button>` : ''}</div>
    <p class="muted small">${
      edit
        ? "Une version est créée automatiquement toutes les 5 minutes d'activité. La restauration crée d'abord une sauvegarde de sécurité."
        : 'Lecture seule : vous pouvez consulter les versions, pas en créer ni en restaurer.'
    }</p>
    <div class="snap-list">
      ${
        state.history.length
          ? state.history
              .map(
                (snap) => `<div class="snap">
          <div class="snap-main">
            <b>${escapeHtml(snap.label)}</b>
            <span class="muted small">${relativeTime(snap.at)} · ${snap.words} mots</span>
          </div>
          <div class="snap-actions">
            <button class="link" data-view="${snap.id}">Voir</button>
            ${edit ? `<button class="link" data-restore="${snap.id}">Restaurer</button>` : ''}
          </div>
        </div>`,
              )
              .join('')
          : '<p class="empty">Aucune version pour le moment.</p>'
      }
    </div>`;

  $('#new-snapshot')?.addEventListener('click', () => void makeSnapshot());
  sidePanelEl.querySelectorAll<HTMLElement>('[data-view]').forEach((button) => {
    button.addEventListener('click', () => void previewSnapshot(button.dataset.view!));
  });
  sidePanelEl.querySelectorAll<HTMLElement>('[data-restore]').forEach((button) => {
    button.addEventListener('click', () => void confirmRestore(button.dataset.restore!));
  });
}

async function makeSnapshot() {
  if (!state.roomId) return;
  if (!canEdit()) {
    toast('Lecture seule : action impossible', 'error');
    return;
  }
  const label = `Version de ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  try {
    await api.snapshot(state.roomId, label, storedKey(state.roomId));
    toast('Version créée');
    await refreshHistory();
    await refreshRooms(true);
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

async function previewSnapshot(sid: string) {
  if (!state.roomId) return;
  try {
    const { snapshot, text } = await api.snapshotText(state.roomId, sid);
    const summary = diffSummary(text, currentText());
    openModal(`
      <h2>${escapeHtml(snapshot?.label || 'Version')}</h2>
      <p class="muted">${snapshot ? new Date(snapshot.at).toLocaleString('fr-FR') : ''} · ${snapshot?.words ?? 0} mots · différences avec le texte actuel</p>
      ${diffHtml(summary.lines)}
      <div class="modal-actions">
        <button class="btn" id="snap-copy">Copier cette version</button>
        <button class="btn primary" id="snap-restore">Restaurer cette version</button>
      </div>`);
    $('#snap-copy').addEventListener('click', async () => {
      await copyText(text);
      toast('Version copiée');
    });
    $('#snap-restore').addEventListener('click', () => {
      closeModal();
      void confirmRestore(sid);
    });
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

function confirmRestore(sid: string) {
  if (!canEdit()) {
    toast('Lecture seule : action impossible', 'error');
    return;
  }
  openModal(`
    <h2>Restaurer cette version ?</h2>
    <p>Le texte actuel sera remplacé pour toutes les personnes connectées. Une sauvegarde « Avant restauration » est créée automatiquement.</p>
    <div class="modal-actions">
      <button class="btn" id="cancel-restore">Annuler</button>
      <button class="btn danger" id="do-restore">Restaurer</button>
    </div>`);
  $('#cancel-restore').addEventListener('click', closeModal);
  $('#do-restore').addEventListener('click', async () => {
    if (!state.roomId) return;
    closeModal();
    try {
      await api.restore(state.roomId, sid, storedKey(state.roomId));
      toast('Version restaurée');
      await refreshHistory();
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  });
}

// --- Sommaire ---

function renderOutlinePanel() {
  const headings = outline(currentText());
  sidePanelEl.innerHTML = `
    <div class="panel-head"><span>Sommaire</span><span class="muted small">${headings.length} titre(s)</span></div>
    <div class="outline-list" id="outline-list">
      ${
        headings.length
          ? headings
              .map(
                (heading) => `<button class="outline-item lvl-${heading.level}" data-line="${heading.line}">${escapeHtml(heading.text)}</button>`,
              )
              .join('')
          : '<p class="empty">Ajoutez des titres Markdown (# Titre) pour naviguer.</p>'
      }
    </div>
    ${canEdit() ? '<button class="btn block" id="insert-heading">Insérer un titre</button>' : ''}`;
  sidePanelEl.querySelectorAll<HTMLElement>('[data-line]').forEach((button) => {
    button.addEventListener('click', () => jumpToLine(Number(button.dataset.line)));
  });
  $('#insert-heading')?.addEventListener('click', () => {
    insertAtCursor('\n## Nouveau titre\n');
    selectTab('outline');
  });
}

function jumpToLine(line: number) {
  const editor = state.editor;
  if (!editor) return;
  const safeLine = Math.min(line + 1, editor.view.state.doc.lines);
  const pos = editor.view.state.doc.line(safeLine).from;
  editor.view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: 'center' }),
  });
  editor.view.focus();
}

function insertAtCursor(text: string) {
  const editor = state.editor;
  if (!editor || !canEdit()) return;
  const { from, to } = editor.view.state.selection.main;
  editor.view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + text.length },
  });
  editor.view.focus();
}

// --- Infos ---

function renderInfoPanel() {
  const stats = documentStats(currentText());
  const room = state.room?.room;
  const online = state.room?.online ?? [];
  sidePanelEl.innerHTML = `
    <div class="panel-head"><span>Document</span></div>
    <div class="info-grid">
      <div><span>Mots</span><b>${stats.words}</b></div>
      <div><span>Caractères</span><b>${stats.chars}</b></div>
      <div><span>Lignes</span><b>${stats.lines}</b></div>
      <div><span>Lecture</span><b>${stats.readingMinutes} min</b></div>
      <div><span>Titres</span><b>${stats.headings}</b></div>
      <div><span>Tâches</span><b>${stats.doneTasks}/${stats.tasks}</b></div>
      <div><span>Liens</span><b>${stats.links}</b></div>
      <div><span>Versions</span><b>${state.history.length}</b></div>
      <div><span>Rôle</span><b>${canEdit() ? 'Édition' : 'Lecture'}</b></div>
    </div>
    <div class="panel-head"><span>Connectés</span><span class="muted small">${online.length}</span></div>
    <div class="online-list">
      ${
        online.length
          ? online
              .map(
                (user) =>
                  `<div class="online-row"><i style="background:${safeColor(user.color)}"></i>${escapeHtml(user.name)}</div>`,
              )
              .join('')
          : '<p class="empty">Personne pour le moment.</p>'
      }
    </div>
    <div class="panel-head"><span>Salle</span></div>
    <p class="muted small">Identifiant <code>${state.roomId ?? ''}</code><br />
    Créée le ${room ? new Date(room.created_at).toLocaleDateString('fr-FR') : ''}<br />
    Texte synchronisé · stockage local</p>
    <div class="panel-actions">
      <button class="btn block" id="info-share">Partager</button>
      <a class="btn block" id="info-export" href="${state.roomId ? api.exportUrl(state.roomId) : '#'}" download>Télécharger en Markdown</a>
      ${canEdit() ? '<button class="btn block" id="info-snapshot">Créer une version</button>' : ''}
    </div>`;
  $('#info-share').addEventListener('click', openShare);
  $('#info-snapshot')?.addEventListener('click', () => void makeSnapshot());
}

// ---------------------------------------------------------------------------
// Rattrapage (ce qui a changé depuis la dernière visite)
// ---------------------------------------------------------------------------

function showCatchup(seenText: string | null) {
  if (!seenText) return;
  const current = currentText();
  if (seenText === current) return;
  const summary = diffSummary(seenText, current);
  if (!summary.changed) return;
  catchupEl.innerHTML = `
    <span class="banner-text"><b>Depuis votre dernière visite</b> · ${summary.added} ligne(s) ajoutée(s), ${summary.removed} supprimée(s).</span>
    <button class="btn small primary" id="catchup-view">Voir les changements</button>
    <button class="icon-btn" id="catchup-close" aria-label="Fermer">${ICONS.close}</button>`;
  catchupEl.classList.remove('hidden');
  $('#catchup-view').addEventListener('click', () => {
    openModal(`
      <h2>Changements depuis votre dernière visite</h2>
      <p class="muted">Les lignes précédées de + sont nouvelles, celles précédées de − ont été retirées.</p>
      ${diffHtml(summary.lines, 600)}`);
  });
  $('#catchup-close').addEventListener('click', () => catchupEl.classList.add('hidden'));
}

function diffHtml(lines: DiffLine[], limit = 400): string {
  const slice = lines.slice(0, limit);
  const body = slice
    .map((line) => {
      const prefix = line.type === 'add' ? '+ ' : line.type === 'del' ? '− ' : '  ';
      return `<span class="diff-${line.type}">${escapeHtml(prefix + line.text)}</span>`;
    })
    .join('\n');
  const more =
    lines.length > limit ? `<p class="muted small">… ${lines.length - limit} lignes non affichées</p>` : '';
  return `<pre class="diff">${body}</pre>${more}`;
}

// ---------------------------------------------------------------------------
// Palette de commandes
// ---------------------------------------------------------------------------

function buildActions(): PaletteAction[] {
  const actions: PaletteAction[] = [
    { label: 'Nouvelle salle', hint: 'créer', run: () => createRoom() },
    {
      label: isAtelierOpen() ? 'Fermer l’atelier du roman' : 'Atelier du roman (personnages, structure, univers)',
      hint: '⌘/Ctrl + Maj + A',
      run: () => toggleAtelier(),
    },
    { label: 'Partager la salle (lecture / édition)', run: () => openShare() },
    { label: 'Télécharger en Markdown', run: () => downloadMarkdown() },
    ...(canEdit()
      ? [{ label: 'Créer une version', hint: '⌘/Ctrl + S', run: () => makeSnapshot() }]
      : []),
    {
      label: state.previewOn ? "Masquer l'aperçu Markdown" : "Afficher l'aperçu Markdown",
      hint: '⌘/Ctrl + Maj + P',
      run: () => togglePreview(),
    },
    {
      label: state.focusOn ? 'Quitter le mode concentration' : 'Mode concentration',
      hint: '⌘/Ctrl + Maj + F',
      run: () => toggleFocus(),
    },
    { label: 'Versions du document', run: () => selectTab('history') },
    { label: 'Discussion', run: () => selectTab('chat') },
    { label: 'Sommaire', run: () => selectTab('outline') },
    { label: 'Infos du document', run: () => selectTab('info') },
    { label: 'Assistant IA', hint: 'local ou en ligne', run: () => openAiTab() },
    { label: 'Réglages…', hint: 'IA', run: () => openSettings() },
    ...(canEdit()
      ? [
          { label: 'Corriger avec l’IA', hint: 'IA', run: () => runAiTask('correct') },
          { label: 'Continuer avec l’IA', hint: 'IA', run: () => runAiTask('continue') },
          { label: 'Reformuler avec l’IA', hint: 'IA', run: () => runAiTask('rewrite') },
        ]
      : []),
    { label: 'Résumer avec l’IA', hint: 'IA', run: () => runAiTask('summarize') },
    { label: 'Police plus grande', run: () => changeFont(1) },
    { label: 'Police plus petite', run: () => changeFont(-1) },
    { label: 'Thème clair / sombre', run: () => toggleTheme() },
    { label: 'Aide et raccourcis', hint: '?', run: () => openHelp() },
  ];
  const states = state.awareness?.getStates();
  states?.forEach((value: any, clientId: number) => {
    if (clientId !== state.doc?.clientID && value?.user?.name) {
      actions.push({ label: `Suivre ${value.user.name}`, run: () => startFollow(clientId) });
    }
  });
  for (const room of state.rooms) {
    if (room.room.id !== state.roomId) {
      actions.push({
        label: `Aller à « ${room.room.title} »`,
        hint: 'salle',
        run: () => {
          void openRoom(room.room.id);
        },
      });
    }
  }
  return actions;
}

function openPalette() {
  state.paletteItems = buildActions();
  paletteEl.classList.remove('hidden');
  paletteInput.value = '';
  state.paletteIndex = 0;
  renderPalette();
  paletteInput.focus();
}

function closePalette() {
  paletteEl.classList.add('hidden');
}

function filterActions(term: string): PaletteAction[] {
  const needle = term
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!needle) return state.paletteItems;
  return state.paletteItems.filter((action) =>
    action.label
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .includes(needle),
  );
}

function renderPalette() {
  const items = filterActions(paletteInput.value).slice(0, 40);
  state.paletteIndex = Math.min(state.paletteIndex, Math.max(0, items.length - 1));
  paletteList.innerHTML = items.length
    ? items
        .map(
          (action, index) => `<button class="palette-item ${index === state.paletteIndex ? 'active' : ''}" data-index="${index}">
            <span>${escapeHtml(action.label)}</span>
            ${action.hint ? `<kbd>${escapeHtml(action.hint)}</kbd>` : ''}
          </button>`,
        )
        .join('')
    : `<p class="empty">Aucune commande.</p>`;
  paletteList.querySelectorAll<HTMLElement>('[data-index]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = filterActions(paletteInput.value)[Number(button.dataset.index)];
      if (action) void runAction(action);
    });
  });
}

async function runAction(action: PaletteAction) {
  closePalette();
  try {
    await action.run();
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

paletteInput.addEventListener('input', () => {
  state.paletteIndex = 0;
  renderPalette();
});

paletteInput.addEventListener('keydown', (event) => {
  const items = filterActions(paletteInput.value).slice(0, 40);
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    state.paletteIndex = Math.min(state.paletteIndex + 1, items.length - 1);
    renderPalette();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    state.paletteIndex = Math.max(state.paletteIndex - 1, 0);
    renderPalette();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const action = items[state.paletteIndex];
    if (action) void runAction(action);
  }
});

paletteEl.addEventListener('click', (event) => {
  if (event.target === paletteEl) closePalette();
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function changeFont(delta: number) {
  const stored = Number(localStorage.getItem('plume:font'));
  const current = Number.isFinite(stored) && stored >= 12 && stored <= 22 ? stored : loadFontSize();
  state.editor?.setFontSize(current + delta);
  toast('Taille de police ajustée');
}

function safeColor(value: unknown): string {
  const color = String(value ?? '');
  return /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : '#7c5cff';
}

function downloadMarkdown() {
  if (!state.roomId) return;
  const link = document.createElement('a');
  link.href = api.exportUrl(state.roomId);
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
}

function shareLinks(id: string) {
  const base = `${location.origin}${location.pathname}?r=${id}`;
  const key = storedKey(id);
  return { read: base, edit: key ? `${base}&k=${encodeURIComponent(key)}` : null };
}

function openShare() {
  if (!state.roomId) return;
  const id = state.roomId;
  const { read, edit } = shareLinks(id);
  const editor = canEdit();
  openModal(`
    <h2>Partager cette salle</h2>
    <p class="muted">Le lien <b>édition</b> permet d’écrire. Le lien <b>lecture seule</b> montre le document et les curseurs en direct, mais le serveur refuse toute écriture.</p>
    <div class="share-block">
      <label>Lien lecture seule</label>
      <div class="share-row">
        <input id="share-read" readonly value="${escapeHtml(read)}" />
        <button class="btn" id="copy-read">Copier</button>
      </div>
    </div>
    ${
      editor && edit
        ? `<div class="share-block">
      <label>Lien édition</label>
      <div class="share-row">
        <input id="share-edit" readonly value="${escapeHtml(edit)}" />
        <button class="btn primary" id="copy-edit">Copier</button>
      </div>
      <p class="muted small">Ce lien contient la clé d’écriture : ne le donnez qu’aux personnes de confiance.</p>
    </div>`
        : `<div class="share-block">
      <label>Lien édition</label>
      <p class="muted small">Vous êtes en lecture seule. Si vous avez reçu le lien d’édition, collez-le ici pour débloquer l’écriture.</p>
      <div class="share-row">
        <input id="edit-link" placeholder="Lien ou clé d’édition" autocomplete="off" spellcheck="false" />
        <button class="btn primary" id="unlock-edit">Activer</button>
      </div>
    </div>`
    }
    <div class="modal-actions">
      <button class="btn" id="share-export">Exporter en Markdown</button>
      ${editor ? '<button class="btn" id="share-snapshot">Créer une version</button>' : ''}
    </div>`);
  const readInput = $('#share-read') as HTMLInputElement;
  readInput.focus();
  readInput.select();
  $('#copy-read').addEventListener('click', async () => {
    await copyText(read);
    toast('Lien lecture seule copié');
  });
  $('#copy-edit')?.addEventListener('click', async () => {
    if (edit) await copyText(edit);
    toast('Lien édition copié');
  });
  $('#share-export').addEventListener('click', downloadMarkdown);
  $('#share-snapshot')?.addEventListener('click', () => {
    closeModal();
    void makeSnapshot();
  });
  if (!editor) {
    const input = $('#edit-link') as HTMLInputElement;
    const unlock = () => void unlockEdit(input.value);
    $('#unlock-edit').addEventListener('click', unlock);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        unlock();
      }
    });
  }
}

async function unlockEdit(raw: string) {
  const id = state.roomId;
  const value = raw.trim();
  if (!id || !value) return;
  let key = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      key = new URL(value).searchParams.get('k') || '';
    } catch {
      key = '';
    }
  }
  if (!key) {
    toast("Ce lien ne contient pas de clé d'édition", 'error');
    return;
  }
  closeModal();
  storeKey(id, key);
  state.roomId = null;
  const info = await openRoom(id, { replace: true, key });
  if (info?.role === 'edit') toast('Édition activée');
  else toast('Clé invalide : accès en lecture seule', 'error');
}

function openHelp() {
  openModal(`
    <h2>Plume — aide rapide</h2>
    <div class="help-grid">
      <div><kbd>⌘/Ctrl + K</kbd><span>Palette de commandes</span></div>
      <div><kbd>⌘/Ctrl + S</kbd><span>Créer une version</span></div>
      <div><kbd>⌘/Ctrl + Maj + F</kbd><span>Mode concentration</span></div>
      <div><kbd>⌘/Ctrl + Maj + P</kbd><span>Aperçu Markdown</span></div>
      <div><kbd>⌘/Ctrl + F</kbd><span>Rechercher dans le texte</span></div>
      <div><kbd>Échap</kbd><span>Fermer / arrêter le suivi</span></div>
    </div>
    <h3>Ce que Plume ajoute</h3>
    <ul class="help-list">
      <li><b>Suivre une personne</b> : cliquez sur son avatar pour suivre son curseur. Tapez pour arrêter.</li>
      <li><b>Hors-ligne d'abord</b> : le texte est stocké dans IndexedDB. Au retour du réseau, tout fusionne sans perte.</li>
      <li><b>Rattrapage</b> : après une absence, une bannière résume les changements (diff ligne à ligne).</li>
      <li><b>Versions nommées</b> : créées à la demande, toutes les 5 minutes d'activité, et avant chaque restauration.</li>
      <li><b>Discussion intégrée</b> : les messages voyagent dans le même document, donc hors-ligne aussi.</li>
      <li><b>Curseurs colorés</b> : nom, couleur et sélection visibles en direct.</li>
      <li><b>Assistant IA</b> : Plume détecte seul les serveurs et modèles locaux (llama.cpp, Ollama, LM Studio). Il peut aussi utiliser une IA en ligne (Freebuff, OpenAI…) avec une clé API dans <b>Réglages → Connexion</b>. Choisissez le modèle dans l’onglet IA et réglez le comportement dans <b>Réglages</b>. Correction et suite proposées pendant la frappe (<kbd>Tab</kbd> pour accepter, <kbd>Échap</kbd> pour ignorer). Sans modèle, l’éditeur fonctionne normalement.</li>
    </ul>`);
}

// ---------------------------------------------------------------------------
// Modale et notifications
// ---------------------------------------------------------------------------

function openModal(html: string) {
  modalEl.innerHTML = `<div class="modal-card"><button class="modal-close" aria-label="Fermer">${ICONS.close}</button>${html}</div>`;
  modalEl.classList.remove('hidden');
  modalEl.querySelector('.modal-close')!.addEventListener('click', closeModal);
  modalEl.addEventListener(
    'click',
    (event) => {
      if (event.target === modalEl) closeModal();
    },
    { once: true },
  );
}

function closeModal() {
  modalEl.classList.add('hidden');
  modalEl.innerHTML = '';
}

function toast(message: string, kind: 'info' | 'error' = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  toastsEl.appendChild(node);
  window.setTimeout(() => {
    node.classList.add('out');
    window.setTimeout(() => node.remove(), 250);
  }, 3000);
}

// ---------------------------------------------------------------------------
// Événements serveur
// ---------------------------------------------------------------------------

function onServerEvent(message: any) {
  if (message?.type === 'meta' && message.room && state.room) {
    state.room.room = message.room;
    if (document.activeElement !== titleInput) titleInput.value = message.room.title;
    document.title = `${message.room.title} — Plume`;
    if (state.tab === 'history') void refreshHistory();
  }
}

// ---------------------------------------------------------------------------
// Raccourcis clavier
// ---------------------------------------------------------------------------

const editorKeymap: KeyBinding[] = [
  {
    key: 'Tab',
    run: () => {
      const editor = state.editor;
      if (!editor || !getGhost(editor.view)) return false;
      return acceptGhost();
    },
  },
  {
    key: 'Mod-k',
    run: () => {
      openPalette();
      return true;
    },
  },
  {
    key: 'Mod-s',
    run: () => {
      void makeSnapshot();
      return true;
    },
  },
  {
    key: 'Mod-Shift-p',
    run: () => {
      togglePreview();
      return true;
    },
  },
  {
    key: 'Mod-Shift-f',
    run: () => {
      toggleFocus();
      return true;
    },
  },
];

window.addEventListener('keydown', (event) => {
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (mod && !event.shiftKey && key === 'k') {
    event.preventDefault();
    openPalette();
    return;
  }
  if (mod && !event.shiftKey && key === 's') {
    event.preventDefault();
    void makeSnapshot();
    return;
  }
  if (mod && event.shiftKey && key === 'p') {
    event.preventDefault();
    togglePreview();
    return;
  }
  if (mod && event.shiftKey && key === 'f') {
    event.preventDefault();
    toggleFocus();
    return;
  }
  if (mod && event.shiftKey && key === 'a') {
    event.preventDefault();
    if (state.roomId && modalEl.classList.contains('hidden')) toggleAtelier();
    return;
  }
  if (key === 'escape') {
    if (dismissGhost()) {
      // La suggestion disparaît, rien d'autre ne se ferme.
    } else if (!paletteEl.classList.contains('hidden')) {
      closePalette();
    } else if (!modalEl.classList.contains('hidden')) {
      closeModal();
    } else if (isAtelierOpen()) {
      closeAtelier();
    } else if (state.followId !== null) {
      stopFollow();
    } else {
      app.classList.remove('sidebar-open');
    }
    return;
  }
  if (key === '?' && !mod && document.activeElement === document.body) {
    openHelp();
  }
});

// ---------------------------------------------------------------------------
// Assistant local (llama.cpp)
// ---------------------------------------------------------------------------

let aiStatusSeq = 0;
let aiDiscoverSeq = 0;

/** Nettoie une adresse saisie : sans « / » final ni « /v1 » final. */
function normalizeEndpoint(raw: string): string {
  let value = raw.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(value)) value = value.slice(0, -'/chat/completions'.length).replace(/\/+$/, '');
  if (/\/v1$/i.test(value)) value = value.slice(0, -3).replace(/\/+$/, '');
  return value;
}

/** Clé API du fournisseur en ligne (null si vide). */
function aiKey(): string | null {
  const key = state.ai.apiKey.trim();
  return key || null;
}

function saveAiKey(): void {
  localStorage.setItem('plume:ai:key', state.ai.apiKey);
}

/** Vrai si l'adresse vise la machine locale (llama.cpp, Ollama, LM Studio…). */
function aiIsLocalEndpoint(endpoint: string): boolean {
  const rest = endpoint.replace(/^https?:\/\//i, '');
  const host = rest.split('/')[0].split('@').pop() || '';
  const name = host.startsWith('[') ? host.slice(1).split(']')[0] : host.split(':')[0];
  const lower = name.toLowerCase();
  return lower === 'localhost' || lower === '::1' || lower === '0.0.0.0' || lower.startsWith('127.') || lower.endsWith('.localhost');
}

/** Fournisseur correspondant à l'adresse saisie. */
function aiProviderFor(endpoint: string): AiProvider {
  const norm = normalizeEndpoint(endpoint).toLowerCase();
  if (!norm) return AI_PROVIDERS[0];
  return (
    AI_PROVIDERS.find((p) => p.endpoint && normalizeEndpoint(p.endpoint).toLowerCase() === norm) ||
    AI_PROVIDERS[AI_PROVIDERS.length - 1]
  );
}

/** Change de fournisseur depuis Réglages : adresse, clé conservée, vérification immédiate. */
function applyAiProvider(id: string): void {
  const ai = state.ai;
  const provider = AI_PROVIDERS.find((p) => p.id === id) || AI_PROVIDERS[0];
  if (id === 'other') {
    openSettings();
    (document.getElementById('ai-endpoint') as HTMLInputElement | null)?.focus();
    return;
  }
  ai.custom = provider.endpoint;
  ai.endpoint = provider.endpoint;
  if (!provider.endpoint) ai.model = '';
  if (!ai.enabled) {
    ai.enabled = true;
    localStorage.setItem('plume:ai:enabled', '1');
  }
  saveAiSelection();
  ai.notice = '';
  ai.checkedAt = 0;
  ai.detectedAt = 0;
  ai.status = null;
  ai.statusError = '';
  openSettings();
  void checkAiNow();
  renderAiIndicators();
  syncAiModelPickers(true);
}

function loadAiPrefs(): AiPrefs {
  const rawCreativity = localStorage.getItem('plume:ai:creativity');
  const rawLength = localStorage.getItem('plume:ai:length');
  const creativity = rawCreativity === null ? AI_PREFS_DEFAULTS.creativity : Number(rawCreativity);
  return {
    autoDetect: localStorage.getItem('plume:ai:autoDetect') !== '0',
    creativity: Number.isFinite(creativity) ? Math.min(1, Math.max(0, creativity)) : AI_PREFS_DEFAULTS.creativity,
    length: rawLength === 'short' || rawLength === 'long' ? rawLength : 'normal',
    lang: (() => {
      const value = localStorage.getItem('plume:ai:lang') || 'auto';
      return value === 'auto' || TRANSLATE_LANGUAGES.includes(value) ? value : 'auto';
    })(),
    custom: localStorage.getItem('plume:ai:custom') || '',
    folder: localStorage.getItem('plume:ai:folder') || '',
  };
}

function saveAiPrefs() {
  const p = state.ai.prefs;
  localStorage.setItem('plume:ai:autoDetect', p.autoDetect ? '1' : '0');
  localStorage.setItem('plume:ai:creativity', String(p.creativity));
  localStorage.setItem('plume:ai:length', p.length);
  localStorage.setItem('plume:ai:lang', p.lang);
  localStorage.setItem('plume:ai:custom', p.custom);
  localStorage.setItem('plume:ai:folder', p.folder);
}

function aiPrefs(): AiPrefs {
  return state.ai.prefs;
}

function saveAiSelection() {
  localStorage.setItem('plume:ai:model', state.ai.model || '');
  localStorage.setItem('plume:ai:endpoint', state.ai.custom || '');
}

/** Nom court d'un modèle : dernier segment du chemin, sans « .gguf ». */
function shortModel(id: string): string {
  const base = id.split(/[\\/]/).pop() || id;
  return base.replace(/\.gguf$/i, '');
}

function endpointLabel(endpoint: string): string {
  return endpoint.replace(/^https?:\/\//, '');
}

function aiEndpoint(): string {
  return state.ai.endpoint.trim();
}

function aiModel(): string | null {
  return state.ai.model || state.ai.status?.model || null;
}

function aiConnected(): boolean {
  return state.ai.enabled && state.ai.status?.available === true;
}

function aiMap(): Y.Map<any> | null {
  return state.doc ? state.doc.getMap('ai') : null;
}

function aiSettingBool(key: 'autoCorrect' | 'autoSuggest' | 'autoApply'): boolean {
  const value = aiMap()?.get(key);
  return typeof value === 'boolean' ? value : AI_DEFAULTS[key];
}

function aiTranslateTo(): string {
  const value = aiMap()?.get('translateTo');
  return typeof value === 'string' && value ? value : AI_DEFAULTS.translateTo;
}

function setAiSetting(key: keyof AiSettings, value: boolean | string) {
  if (!canEdit()) {
    toast('Lecture seule : réglage non modifiable', 'error');
    syncAiSettingsUi();
    return;
  }
  const map = aiMap();
  const doc = state.doc;
  if (!map || !doc) return;
  doc.transact(() => {
    map.set(key, value);
  });
  syncAiSettingsUi();
  scheduleAiAuto();
}

function syncAiSettingsUi() {
  document.querySelectorAll<HTMLInputElement>('input[data-ai-setting="autoCorrect"]').forEach((el) => {
    el.checked = aiSettingBool('autoCorrect');
  });
  document.querySelectorAll<HTMLInputElement>('input[data-ai-setting="autoSuggest"]').forEach((el) => {
    el.checked = aiSettingBool('autoSuggest');
  });
  document.querySelectorAll<HTMLInputElement>('input[data-ai-setting="autoApply"]').forEach((el) => {
    el.checked = aiSettingBool('autoApply');
  });
  document.querySelectorAll<HTMLSelectElement>('select[data-ai-setting="translateTo"]').forEach((el) => {
    el.value = aiTranslateTo();
  });
}

function handleAiMapChanged() {
  syncAiSettingsUi();
  scheduleAiAuto();
}

/** Taille lisible d'un fichier : « 477 Mo », « 1,2 Go ». */
function formatAiSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const mo = bytes / (1024 * 1024);
  if (mo >= 1024) return `${(mo / 1024).toFixed(1).replace('.', ',')} Go`;
  return `${Math.round(mo)} Mo`;
}

/** Serveurs et modèles proposés : détection automatique + serveur actif s'il est connecté. */
function aiChoiceGroups(): { endpoint: string; models: string[] }[] {
  const ai = state.ai;
  const groups = new Map<string, string[]>();
  for (const server of ai.detected) {
    if (server.models.length) groups.set(server.endpoint, [...server.models]);
  }
  const st = ai.status;
  if (st?.available && st.models.length && !groups.has(st.endpoint)) groups.set(st.endpoint, [...st.models]);
  return [...groups].map(([endpoint, models]) => ({ endpoint, models }));
}

/** Vrai si le serveur actif ne répond pas (adresse personnalisée hors ligne, par exemple). */
function aiActiveOffline(): boolean {
  const ai = state.ai;
  return Boolean(ai.endpoint) && ai.status !== null && !ai.status.available;
}

/** Dossier affiché : celui saisi, sinon le dossier proposé par le serveur (AI_MODELS_DIR ou cache Hugging Face). */
function aiEffectiveFolder(): string {
  const ai = state.ai;
  const typed = ai.prefs.folder.trim();
  if (typed) return typed;
  return ai.folderEnabled === false ? '' : ai.modelsDir.trim();
}

/** Dossier demandé au serveur : '' = ses dossiers par défaut (AI_MODELS_DIR, cache Hugging Face…). */
function aiFolderRequest(): string {
  return state.ai.folderEnabled === false ? '' : state.ai.prefs.folder.trim();
}

/** Modèles .gguf du dossier qui ne sont pas déjà servis par un serveur détecté. */
function aiGgufOptions(): { folder: string; models: AiGgufModel[] } | null {
  const ai = state.ai;
  const folder = aiEffectiveFolder();
  if (ai.remoteDisabled || !folder || ai.gguf.key !== aiFolderRequest() || !ai.gguf.models.length) return null;
  const live = new Set<string>();
  const liveShort = new Set<string>();
  for (const group of aiChoiceGroups()) {
    for (const model of group.models) {
      live.add(model);
      liveShort.add(shortModel(model));
    }
  }
  const models = ai.gguf.models.filter((m) => !live.has(m.path) && !liveShort.has(shortModel(m.path)));
  return models.length ? { folder: ai.gguf.folder, models } : null;
}

function aiModelOptionsHtml(): string {
  const ai = state.ai;
  if (ai.remoteDisabled) return '<option value="">Assistant IA désactivé</option>';
  const groups = aiChoiceGroups();
  const gguf = aiGgufOptions();
  if (!groups.length && !ai.endpoint && !gguf) {
    return `<option value="">${
      ai.detecting ? 'Recherche de modèles…' : ai.gguf.loading ? 'Analyse du dossier .gguf…' : 'Aucun modèle détecté'
    }</option>`;
  }
  let html = '';
  if (!groups.length && !ai.endpoint && gguf) html += '<option value="">Choisir un modèle…</option>';
  html += groups
    .map((group) => {
      const options = group.models
        .map((model) => {
          const selected = group.endpoint === ai.endpoint && model === ai.model ? ' selected' : '';
          return `<option value="${escapeHtml(`${group.endpoint}|${model}`)}"${selected}>${escapeHtml(shortModel(model))}</option>`;
        })
        .join('');
      return `<optgroup label="${escapeHtml(group.endpoint)}">${options}</optgroup>`;
    })
    .join('');
  // Le serveur actif n'est pas dans la liste détectée : on l'affiche quand même,
  // marqué hors ligne, pour que la liste ne montre pas un autre modèle comme choisi.
  const inGroups = groups.some((g) => g.endpoint === ai.endpoint && g.models.includes(ai.model));
  if (ai.endpoint && !inGroups) {
    const offline = aiActiveOffline();
    const label = `${ai.model ? shortModel(ai.model) : 'Aucun modèle chargé'}${offline ? ' (hors ligne)' : ''}`;
    html += `<optgroup label="${escapeHtml(`${ai.endpoint}${offline ? ' · hors ligne' : ''}`)}"><option value="${escapeHtml(
      `${ai.endpoint}|${ai.model}`,
    )}" selected>${escapeHtml(label)}</option></optgroup>`;
  }
  // Fichiers .gguf du dossier : en choisir un démarre llama-server avec ce modèle.
  if (gguf) {
    const options = gguf.models
      .map((m) => {
        const size = formatAiSize(m.size);
        return `<option value="${escapeHtml(`gguf|${m.path}`)}">${escapeHtml(shortModel(m.name || m.path))}${size ? ` · ${size}` : ''}</option>`;
      })
      .join('');
    const label = `Dossier .gguf · ${gguf.folder}${!ai.canLaunch ? ' · llama-server introuvable' : ''}`;
    html += `<optgroup label="${escapeHtml(label)}">${options}</optgroup>`;
  }
  return html;
}

function aiModelPickerDisabled(): boolean {
  const ai = state.ai;
  return ai.remoteDisabled || Boolean(ai.launching) || (aiChoiceGroups().length === 0 && !ai.endpoint && !aiGgufOptions());
}

function aiModelPickerHtml(id?: string): string {
  const idAttr = id ? ` id="${id}"` : '';
  const disabled = aiModelPickerDisabled() ? ' disabled' : '';
  return `<select${idAttr} class="ai-model-picker" aria-label="Modèle IA"${disabled}>${aiModelOptionsHtml()}</select>`;
}

/** Met à jour les listes de modèles (panneau IA et Réglages) sans fermer une liste ouverte. */
function syncAiModelPickers(force = false) {
  const ai = state.ai;
  const groups = aiChoiceGroups();
  const gguf = aiGgufOptions();
  const offline = aiActiveOffline() ? 1 : 0;
  const sig = `${ai.remoteDisabled ? 1 : 0}|${ai.detecting ? 1 : 0}|${offline}|${ai.endpoint}|${ai.model}|${ai.launching}|${
    ai.gguf.loading ? 1 : 0
  }|${ai.canLaunch ? 1 : 0}|${gguf ? `${gguf.folder}=${gguf.models.map((m) => m.path).join(',')}` : ''}|${groups
    .map((g) => `${g.endpoint}=${g.models.join(',')}`)
    .join(';')}`;
  const html = aiModelOptionsHtml();
  const value = `${ai.endpoint}|${ai.model}`;
  document.querySelectorAll<HTMLSelectElement>('select.ai-model-picker').forEach((sel) => {
    if (!force && sel.dataset.sig === sig) return;
    if (!force && document.activeElement === sel) return;
    sel.innerHTML = html;
    if ([...sel.options].some((o) => o.value === value)) sel.value = value;
    sel.disabled = aiModelPickerDisabled();
    sel.dataset.sig = sig;
  });
}

function selectAiModel(raw: string) {
  const ai = state.ai;
  if (raw.startsWith('gguf|')) {
    void launchAiGguf(raw.slice('gguf|'.length));
    return;
  }
  const sep = raw.indexOf('|');
  if (sep <= 0) return;
  const endpoint = raw.slice(0, sep);
  const model = raw.slice(sep + 1);
  if (!endpoint || !model) return;
  ai.endpoint = endpoint;
  ai.model = model;
  if (ai.custom && ai.custom !== endpoint) ai.custom = '';
  saveAiSelection();
  ai.checkedAt = 0;
  ai.notice = '';
  const multi = aiChoiceGroups().length > 1;
  syncAiModelPickers(true);
  renderAiIndicators();
  void refreshAiStatus(true);
  toast(`Modèle sélectionné : ${shortModel(model)}${multi ? ` · ${endpointLabel(endpoint)}` : ''}`);
}

let aiFolderSeq = 0;
let aiFolderScanAt = 0;

/** Lance llama-server sur un modèle .gguf trouvé dans le dossier configuré. */
async function launchAiGguf(path: string): Promise<void> {
  const ai = state.ai;
  if (ai.launching) return;
  const prevEndpoint = ai.endpoint;
  const prevModel = ai.model;
  ai.launching = path;
  ai.notice = '';
  syncAiModelPickers(true);
  renderAiIndicators();
  updateAiFolderText();
  try {
    const res = await api.aiLaunch(path);
    ai.custom = '';
    ai.endpoint = res.endpoint;
    ai.model = res.model || path;
    saveAiSelection();
    ai.checkedAt = 0;
    ai.detectedAt = 0;
    ai.status = null;
    ai.statusError = '';
    toast(`Modèle démarré : ${shortModel(path)}`);
  } catch (err) {
    ai.endpoint = prevEndpoint;
    ai.model = prevModel;
    ai.notice = (err as Error).message || 'Démarrage du modèle impossible';
    toast(ai.notice, 'error');
  } finally {
    ai.launching = '';
    updateAiFolderText();
    syncAiModelPickers(true);
    if (ai.enabled) {
      await checkAiNow();
    } else {
      renderAiIndicators();
    }
  }
}

/** Arrête le llama-server lancé par Plume sur un modèle .gguf du dossier. */
async function stopAiModel(): Promise<void> {
  const ai = state.ai;
  if (ai.launching) return;
  try {
    await api.aiStop();
  } catch (err) {
    toast((err as Error).message || 'Arrêt du modèle impossible', 'error');
    return;
  }
  document.querySelectorAll('#modal [data-ai-action="stop-model"]').forEach((el) => el.remove());
  if (ai.managedEndpoint && ai.endpoint === ai.managedEndpoint) {
    ai.endpoint = '';
    ai.model = '';
    saveAiSelection();
  }
  ai.managedEndpoint = '';
  ai.checkedAt = 0;
  ai.detectedAt = 0;
  toast('Modèle lancé arrêté');
  await checkAiNow();
}

/** Analyse le dossier .gguf configuré et met à jour la liste des modèles trouvés. */
async function scanAiFolder(): Promise<void> {
  const ai = state.ai;
  if (!ai.enabled || ai.remoteDisabled) return;
  const folder = aiEffectiveFolder();
  const request = aiFolderRequest();
  const seq = ++aiFolderSeq;
  aiFolderScanAt = Date.now();
  if (!folder) {
    ai.gguf = { folder: '', key: '', models: [], loading: false, error: '', truncated: false };
    updateAiFolderText();
    syncAiModelPickers(true);
    updateAiDetectionText();
    return;
  }
  const same = ai.gguf.key === request && !ai.gguf.error;
  ai.gguf = { ...(same ? ai.gguf : { folder, key: request, models: [], loading: false, error: '', truncated: false }), loading: true };
  updateAiFolderText();
  syncAiModelPickers(true);
  try {
    // Sans dossier saisi, le serveur analyse tous ses dossiers par défaut (cache Hugging Face…).
    const res = await api.aiFolder(request || null);
    if (seq !== aiFolderSeq) return;
    ai.gguf = {
      folder: res.folder || folder,
      key: request,
      models: res.models || [],
      loading: false,
      error: '',
      truncated: Boolean(res.truncated),
    };
    ai.canLaunch = res.can_launch !== false;
  } catch (err) {
    if (seq !== aiFolderSeq) return;
    ai.gguf = {
      folder,
      key: request,
      models: [],
      loading: false,
      error: (err as Error).message || 'Analyse du dossier impossible',
      truncated: false,
    };
  }
  updateAiFolderText();
  syncAiModelPickers(true);
  updateAiDetectionText();
}

/** Relance l'analyse du dossier si besoin (nouveau dossier ou résultat ancien). */
function maybeScanAiFolder(force = false): void {
  const ai = state.ai;
  if (!ai.enabled || ai.remoteDisabled || !aiEffectiveFolder()) return;
  if (ai.gguf.loading) return;
  if (!force && ai.gguf.key === aiFolderRequest() && Date.now() - aiFolderScanAt < 15000) return;
  void scanAiFolder();
}

function updateAiFolderText(): void {
  const el = document.getElementById('ai-folder-text');
  if (!el) return;
  const ai = state.ai;
  const g = ai.gguf;
  const typed = ai.prefs.folder.trim();
  const request = aiFolderRequest();
  const folder = aiEffectiveFolder();
  if (ai.launching) {
    el.textContent = `Démarrage de ${shortModel(ai.launching)}… Le chargement du modèle peut prendre quelques secondes.`;
    return;
  }
  if (ai.folderEnabled === false) {
    el.textContent = 'Analyse de dossier désactivée sur ce serveur.';
    return;
  }
  if (!folder) {
    el.textContent = 'Laissez vide pour ignorer.';
    return;
  }
  const origin = typed ? '' : ' (dossier du serveur)';
  if (g.loading) {
    el.textContent = `Analyse de ${folder}${origin}…`;
    return;
  }
  if (g.error) {
    el.textContent = g.error;
    return;
  }
  if (g.key !== request) {
    el.textContent = typed
      ? 'Appuyez sur Entrée ou « Analyser » pour chercher les fichiers .gguf.'
      : `Dossier du serveur : ${folder}. Analyse en cours…`;
    return;
  }
  if (!g.models.length) {
    el.textContent = `Aucun fichier .gguf dans ${g.folder}${origin}.`;
    return;
  }
  const names = g.models
    .slice(0, 4)
    .map((m) => shortModel(m.name || m.path))
    .join(', ');
  let text = `${typed ? '' : `Dossier du serveur ${g.folder} : `}${g.models.length} modèle${
    g.models.length > 1 ? 's' : ''
  } .gguf trouvé${g.models.length > 1 ? 's' : ''} : ${names}${g.models.length > 4 ? '…' : ''}${
    g.truncated ? ' (liste partielle)' : ''
  }.`;
  text += ai.canLaunch
    ? ' Choisissez-en un dans « Modèle » pour démarrer llama-server.'
    : ' llama-server est introuvable ou son démarrage est désactivé sur ce serveur.';
  el.textContent = text;
}

function aiDetectionSummary(): string {
  const ai = state.ai;
  const groups = aiChoiceGroups();
  const models = groups.reduce((n, g) => n + g.models.length, 0);
  const servers = groups.length;
  const detected = `${models} modèle${models > 1 ? 's' : ''} sur ${servers} serveur${servers > 1 ? 's' : ''} · ${groups
    .map((g) => endpointLabel(g.endpoint))
    .join(', ')}`;
  const folder = aiEffectiveFolder();
  const ggufCount = ai.remoteDisabled || !folder || ai.gguf.key !== aiFolderRequest() ? 0 : ai.gguf.models.length;
  const ggufLabel = ggufCount
    ? `${ggufCount} modèle${ggufCount > 1 ? 's' : ''} .gguf trouvé${ggufCount > 1 ? 's' : ''} dans ${ai.gguf.folder || folder}`
    : '';
  const ggufTail = ggufLabel ? ` · ${ggufLabel}.` : '';
  if (!ai.enabled) return 'Assistant désactivé.';
  if (ai.remoteDisabled) return 'Assistant IA désactivé sur ce serveur.';
  if (ai.detecting && !groups.length && !ai.endpoint) return 'Recherche de serveurs locaux…';
  if (aiActiveOffline()) {
    const head = `Serveur ${endpointLabel(ai.endpoint)} hors ligne`;
    if (groups.length) return `${head} · ${detected}${ggufTail}`;
    return `${head}. Vérifiez l’adresse ou videz le champ pour la détection automatique.${
      ggufLabel ? ` ${ggufLabel}.` : ''
    }`;
  }
  if (!ai.prefs.autoDetect) {
    if (groups.length) {
      return `Détection automatique désactivée · ${groups.map((g) => endpointLabel(g.endpoint)).join(', ')}${ggufTail}`;
    }
    if (ggufLabel) return `Détection automatique désactivée. ${ggufLabel}. Choisissez un modèle .gguf dans la liste.`;
    return 'Détection automatique désactivée. Indiquez l’adresse d’un serveur ci-dessous.';
  }
  if (!groups.length) {
    return ggufLabel
      ? `Aucun serveur IA détecté. ${ggufLabel}. Choisissez un modèle .gguf dans la liste pour démarrer llama-server.`
      : 'Aucun serveur IA détecté. Vérifiez que llama.cpp, Ollama ou LM Studio tourne, ou choisissez une IA en ligne dans Réglages → Connexion.';
  }
  return `${detected}${ggufTail}`;
}

function updateAiDetectionText() {
  const el = document.getElementById('ai-detect-text');
  if (el) el.textContent = aiDetectionSummary();
}

function creativityName(value: number): string {
  if (value <= 0.25) return 'Précis';
  if (value >= 0.75) return 'Créatif';
  return 'Équilibré';
}

function syncAiPrefsUi() {
  const p = aiPrefs();
  document.querySelectorAll<HTMLInputElement>('input[data-ai-pref="autoDetect"]').forEach((el) => {
    el.checked = p.autoDetect;
  });
  const creativity = document.getElementById('set-creativity') as HTMLInputElement | null;
  if (creativity) creativity.value = String(p.creativity);
  const creativityLabel = document.getElementById('set-creativity-label');
  if (creativityLabel) creativityLabel.textContent = creativityName(p.creativity);
  const length = document.getElementById('set-length') as HTMLSelectElement | null;
  if (length) length.value = p.length;
  const lang = document.getElementById('set-lang') as HTMLSelectElement | null;
  if (lang) lang.value = p.lang;
  const custom = document.getElementById('set-custom') as HTMLInputElement | null;
  if (custom && document.activeElement !== custom) custom.value = p.custom;
  const folder = document.getElementById('ai-folder') as HTMLInputElement | null;
  if (folder && document.activeElement !== folder) folder.value = p.folder;
  const keyInput = document.getElementById('ai-key') as HTMLInputElement | null;
  if (keyInput && document.activeElement !== keyInput) keyInput.value = state.ai.apiKey;
}

function setAiPref(key: 'autoDetect' | 'creativity' | 'length' | 'lang' | 'custom' | 'folder', value: boolean | number | string) {
  const p = state.ai.prefs;
  if (key === 'autoDetect') p.autoDetect = Boolean(value);
  else if (key === 'creativity') {
    const n = Number(value);
    p.creativity = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : AI_PREFS_DEFAULTS.creativity;
  } else if (key === 'length') p.length = value === 'short' || value === 'long' ? value : 'normal';
  else if (key === 'lang') p.lang = String(value) || 'auto';
  else if (key === 'folder') p.folder = String(value).slice(0, 400);
  else p.custom = String(value).slice(0, 200);
  saveAiPrefs();
  syncAiPrefsUi();
  if (key === 'creativity') state.ai.lastAutoSuggest = '';
  if (key === 'autoDetect') {
    state.ai.detectedAt = 0;
    state.ai.checkedAt = 0;
    if (p.autoDetect) void checkAiNow();
    else {
      if (state.ai.custom) state.ai.endpoint = state.ai.custom;
      void refreshAiStatus(true);
    }
  }
  if (key === 'folder') {
    updateAiFolderText();
    syncAiModelPickers(true);
  }
  updateAiDetectionText();
}

/** Changements des contrôles de la modale Réglages (préférences et options partagées). */
function handleSettingsChange(event: Event) {
  const target = event.target as HTMLInputElement | HTMLSelectElement;
  if (target.matches('select.ai-model-picker')) {
    selectAiModel(target.value);
    return;
  }
  if (target.id === 'ai-provider') {
    applyAiProvider(target.value);
    return;
  }
  const pref = target.dataset.aiPref;
  if (pref === 'autoDetect') setAiPref('autoDetect', (target as HTMLInputElement).checked);
  else if (pref === 'creativity') setAiPref('creativity', Number(target.value));
  else if (pref === 'length') setAiPref('length', target.value);
  else if (pref === 'lang') setAiPref('lang', target.value);
  else if (pref === 'custom') setAiPref('custom', target.value);
  else if (pref === 'key') {
    state.ai.apiKey = target.value.trim();
    saveAiKey();
    state.ai.checkedAt = 0;
  } else if (pref === 'folder') {
    setAiPref('folder', target.value);
    void scanAiFolder();
  }
  const shared = target.dataset.aiSetting;
  if (shared === 'autoCorrect' || shared === 'autoSuggest' || shared === 'autoApply') {
    setAiSetting(shared, (target as HTMLInputElement).checked);
  } else if (shared === 'translateTo') {
    setAiSetting('translateTo', target.value);
  }
}

function aiStatusState(): 'off' | 'ok' | 'down' | 'busy' | 'idle' {
  const ai = state.ai;
  if (!ai.enabled) return 'off';
  if (ai.remoteDisabled && !ai.busy && !ai.testing) return 'off';
  if (ai.launching || ai.busy || ai.testing || (ai.inFlight && !ai.status)) return 'busy';
  if (ai.status?.available) return 'ok';
  if (ai.status || ai.statusError) return 'down';
  return 'idle';
}

function renderAiIndicators() {
  const ai = state.ai;
  const stopBtn = document.getElementById('ai-stop-model');
  if (stopBtn) stopBtn.style.display = ai.managedEndpoint && !ai.launching ? '' : 'none';
  const mode = aiStatusState();
  const fullOn = ai.full.on;
  const fullDown = fullOn && mode === 'down';
  const statusEl = $('#ai-status');
  statusEl.hidden = !state.roomId || !ai.enabled;
  statusEl.className = `ai-status ${mode}${fullOn ? (fullDown ? ' full-off' : ' full') : ''}`;
  statusEl.textContent = fullOn
    ? fullDown
      ? 'Full IA · hors ligne'
      : ai.busy
        ? 'Full IA…'
        : 'Full IA'
    : mode === 'ok'
      ? 'IA prête'
      : mode === 'busy'
        ? 'IA…'
        : ai.remoteDisabled
          ? 'IA coupée'
          : 'IA hors ligne';
  statusEl.title = fullOn
    ? fullDown
      ? `Full IA active mais serveur IA hors ligne${ai.full.status ? ` · ${ai.full.status}` : ''} — cliquez pour arrêter`
      : `Full IA active${ai.full.status ? ` · ${ai.full.status}` : ''} — cliquez pour arrêter`
    : mode === 'ok'
      ? `Assistant IA prêt${ai.status?.model ? ` · ${ai.status.model}` : ''}${ai.status?.endpoint ? ` · ${ai.status.endpoint}` : ''}`
      : ai.remoteDisabled
        ? 'Assistant IA désactivé sur ce serveur'
        : mode === 'off'
          ? 'Assistant désactivé'
          : 'Aucun modèle détecté : l’éditeur continue sans IA';

  const dot = document.getElementById('ai-tab-dot');
  if (dot) dot.className = `tab-dot ${fullOn ? 'busy' : mode === 'ok' ? 'ok' : mode === 'busy' ? 'busy' : 'off'}`;

  // Le bloc « Tester » n'a pas de sens quand le serveur public coupe l'assistant.
  const testBox = document.getElementById('ai-test-box');
  if (testBox) testBox.style.display = ai.remoteDisabled ? 'none' : '';

  const conn = document.getElementById('ai-conn');
  if (conn) {
    const labels: Record<string, [string, string]> = {
      off: ['off', 'Désactivé'],
      ok: ['ok', shortModel(ai.model || ai.status?.model || '') || 'Connecté'],
      down: ['off', 'Hors ligne'],
      busy: ['busy', ai.launching ? 'Démarrage…' : ai.full.on ? 'Écriture…' : 'Connexion…'],
      idle: ['busy', 'Vérification…'],
    };
    const [cls, text] = labels[mode];
    conn.className = `ai-conn ${cls}`;
    conn.innerHTML = `<i></i>${escapeHtml(text)}`;
  }

  const help = document.getElementById('ai-help');
  if (help) {
    if (!ai.enabled) {
      help.textContent = 'Assistant désactivé. Toutes les fonctions d’écriture et de collaboration restent disponibles.';
    } else if (ai.launching) {
      help.textContent = `Démarrage de ${shortModel(ai.launching)}… Le chargement du modèle peut prendre quelques secondes.`;
    } else if (ai.status?.available) {
      const groups = aiChoiceGroups();
      const models = groups.reduce((n, g) => n + g.models.length, 0);
      help.textContent = `Serveur ${endpointLabel(ai.status.endpoint)} · ${ai.status.latency_ms} ms${
        models > 1 ? ` · ${models} modèles détectés` : ''
      }`;
    } else if (ai.status || ai.statusError) {
      const reason = ai.status?.error || ai.statusError || 'Aucun serveur IA détecté.';
      help.textContent = `${reason} L’éditeur continue sans IA.`;
    } else {
      help.textContent = ai.prefs.autoDetect ? 'Recherche de modèles…' : 'Vérification du serveur…';
    }
  }
  updateAiDetectionText();
  renderAiHint();
  renderFullAiUi();
}

async function refreshAiStatus(force = false) {
  const ai = state.ai;
  if (!ai.enabled) {
    ai.status = null;
    ai.statusError = '';
    ai.inFlight = false;
    renderAiIndicators();
    syncAiModelPickers();
    return;
  }
  if (ai.inFlight && !force) return;
  if (!force && Date.now() - ai.checkedAt < 12000) return;
  const seq = ++aiStatusSeq;
  ai.inFlight = true;
  renderAiIndicators();
  try {
    const status = await api.aiStatus(aiEndpoint() || null, ai.model || null, aiKey());
    if (seq !== aiStatusSeq) return;
    const before = JSON.stringify([ai.status?.available, ai.status?.model, ai.status?.endpoint]);
    const after = JSON.stringify([status.available, status.model, status.endpoint]);
    ai.status = status;
    ai.statusError = '';
    ai.checkedAt = Date.now();
    // Le serveur indique l'adresse normalisée et le modèle réellement retenu.
    if (status.endpoint && status.endpoint !== ai.endpoint) ai.endpoint = status.endpoint;
    if (status.available && status.models.length) {
      if (!ai.model || !status.models.includes(ai.model)) ai.model = status.model || status.models[0];
      saveAiSelection();
    }
    if (before !== after && !status.available) {
      clearGhostNow();
      ai.proposal = null;
      ai.result = null;
      renderProposalBar();
      renderAiProposal();
      renderAiResult();
    }
    syncAiModelPickers();
  } catch (err) {
    if (seq !== aiStatusSeq) return;
    ai.statusError = (err as Error).message || 'Serveur Plume injoignable';
    ai.checkedAt = Date.now();
  } finally {
    if (seq === aiStatusSeq) {
      ai.inFlight = false;
      renderAiIndicators();
      syncAiModelPickers();
      if (ai.status?.available) scheduleAiAuto();
    }
  }
}

/** Choisit le serveur et le modèle actifs parmi les serveurs détectés. */
function resolveAiSelection(servers: AiDetectedServer[]): boolean {
  const ai = state.ai;
  const prevEndpoint = ai.endpoint;
  const prevModel = ai.model;
  const find = (endpoint: string) => servers.find((s) => s.endpoint === endpoint && s.models.length > 0);
  if (ai.custom) {
    ai.endpoint = ai.custom;
    const server = find(ai.custom);
    if (server && !server.models.includes(ai.model)) ai.model = server.models[0];
  } else {
    let target = find(ai.endpoint);
    if (ai.model) {
      const withModel = servers.find((s) => s.models.includes(ai.model));
      if (withModel && (!target || !target.models.includes(ai.model))) target = withModel;
    }
    if (!target) target = servers.find((s) => s.models.length > 0);
    ai.endpoint = target?.endpoint || '';
    if (target && !target.models.includes(ai.model)) ai.model = target.models[0];
  }
  const changed = ai.endpoint !== prevEndpoint || ai.model !== prevModel;
  if (changed) saveAiSelection();
  return changed;
}

/** Détection automatique : sonde les serveurs locaux et met à jour la liste des modèles. */
async function discoverAi(): Promise<void> {
  const ai = state.ai;
  if (!ai.enabled || !ai.prefs.autoDetect) return;
  const seq = ++aiDiscoverSeq;
  ai.detecting = true;
  syncAiModelPickers();
  renderAiIndicators();
  try {
    // Un fournisseur en ligne n'est pas sondé à chaque cycle : son état vient de /api/ai/status.
    const custom = ai.custom && aiIsLocalEndpoint(ai.custom) ? ai.custom : null;
    const res = await api.aiDiscover(custom, aiKey());
    if (seq !== aiDiscoverSeq) return;
    ai.detected = res.servers;
    ai.remoteDisabled = Boolean(res.ai_disabled);
    ai.folderEnabled = res.folder_enabled !== false && !ai.remoteDisabled;
    ai.modelsDir = res.models_dir || '';
    ai.canLaunch = res.can_launch !== false;
    ai.managedEndpoint = res.managed_endpoint || '';
    if (ai.remoteDisabled) {
      ai.managedEndpoint = '';
      ai.gguf = { folder: '', key: '', models: [], loading: false, error: '', truncated: false };
    }
    const changed = resolveAiSelection(res.servers);
    if (changed) {
      ai.checkedAt = 0;
      void refreshAiStatus(true);
    }
  } catch {
    // Serveur Plume injoignable ou adresse personnalisée invalide : le prochain cycle réessaie.
  } finally {
    if (seq === aiDiscoverSeq) {
      ai.detectedAt = Date.now();
      ai.detecting = false;
      syncAiModelPickers();
      renderAiIndicators();
    }
  }
}

/** Vérifie tout de suite : détection automatique puis état du serveur actif. */
async function checkAiNow() {
  const ai = state.ai;
  ai.checkedAt = 0;
  if (ai.enabled && ai.prefs.autoDetect) await discoverAi();
  await refreshAiStatus(true);
  maybeScanAiFolder(true);
}

/** Cycle périodique : repère les serveurs et modèles apparus ou disparus, puis vérifie l'état. */
async function pollAi() {
  const ai = state.ai;
  if (!ai.enabled) return;
  if (ai.prefs.autoDetect && Date.now() - ai.detectedAt > 5000) await discoverAi();
  await refreshAiStatus(false);
}

function openAiTab() {
  selectTab('ai');
  if (window.matchMedia('(max-width: 860px)').matches) app.classList.add('sidebar-open');
  // Le dossier .gguf n'est pas réanalysé à chaque cycle : seulement à l'ouverture du panneau.
  void pollAi().then(() => maybeScanAiFolder());
}

function renderAiPanel() {
  const ai = state.ai;
  const edit = canEdit();
  const lang = aiTranslateTo();
  const dis = edit ? '' : 'disabled';
  sidePanelEl.innerHTML = `
    <div class="panel-head"><span>Assistant IA</span><span id="ai-conn" class="ai-conn"></span></div>
    <div class="ai-box">
      <label class="ai-label" for="ai-model-select">Modèle</label>
      ${aiModelPickerHtml('ai-model-select')}
      <p class="muted small" id="ai-help"></p>
      <div class="ai-box-foot">
        <button class="link small" data-ai-action="toggle">${ai.enabled ? 'Désactiver l’assistant' : 'Activer l’assistant'}</button>
        <span class="ai-foot-links">
          <button class="link small" id="ai-stop-model" data-ai-action="stop-model" style="display: none">Arrêter le modèle lancé</button>
          <button class="link small" data-ai-action="retry">Revérifier</button>
          <button class="link small" data-ai-action="settings">Réglages…</button>
        </span>
      </div>
    </div>
    <div class="ai-box" id="ai-full-box">
      <div class="ai-label">Mode autonome</div>
      <input id="ai-full-goal" class="full-ai-goal" maxlength="300" value="${escapeHtml(ai.full.goal)}" placeholder="Objectif (optionnel) : ex. rédiger un guide complet sur…" autocomplete="off" aria-label="Objectif du mode autonome" />
      <button class="btn full-ai-btn" id="ai-full-toggle" data-ai-action="full-toggle" aria-pressed="${ai.full.on}"><span>Full IA</span><b>${ai.full.on ? 'ON' : 'OFF'}</b></button>
      <p class="muted small" id="ai-full-text" aria-live="polite"></p>
    </div>
    <div class="ai-box">
      <div class="ai-label">Pendant la frappe <span class="muted">· partagé avec la salle</span></div>
      <label class="ai-check-line"><input type="checkbox" data-ai-setting="autoCorrect" ${aiSettingBool('autoCorrect') ? 'checked' : ''} ${dis} /><span>Correction auto</span></label>
      <label class="ai-check-line"><input type="checkbox" data-ai-setting="autoSuggest" ${aiSettingBool('autoSuggest') ? 'checked' : ''} ${dis} /><span>Suite auto <kbd>Tab</kbd></span></label>
      <label class="ai-check-line"><input type="checkbox" data-ai-setting="autoApply" ${aiSettingBool('autoApply') ? 'checked' : ''} ${dis} /><span>Appliquer les corrections sans demander</span></label>
    </div>
    <div class="ai-box">
      <div class="ai-label">Actions</div>
      <div class="ai-grid">
        <button class="btn small" data-ai-task="correct" ${dis}>Corriger</button>
        <button class="btn small" data-ai-task="continue" ${dis}>Continuer</button>
        <button class="btn small" data-ai-task="rewrite" ${dis}>Reformuler</button>
        <button class="btn small" data-ai-task="shorten" ${dis}>Raccourcir</button>
        <button class="btn small" data-ai-task="expand" ${dis}>Développer</button>
        <button class="btn small" data-ai-task="summarize">Résumer</button>
        <button class="btn small" data-ai-task="actions">Actions</button>
        <button class="btn small" data-ai-task="title">Titre</button>
        <button class="btn small" data-ai-task="outline">Plan</button>
      </div>
      <div class="share-row ai-translate">
        <select id="ai-lang" class="ai-select" data-ai-setting="translateTo" aria-label="Langue de traduction" ${dis}>
          ${TRANSLATE_LANGUAGES.map((l) => `<option value="${l}" ${l === lang ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <button class="btn small" data-ai-task="translate" ${dis}>Traduire</button>
      </div>
      <p class="muted small">${
        edit
          ? 'Sans sélection : le document ou le paragraphe courant. Avec sélection : elle seule.'
          : 'Lecture seule : l’IA peut résumer, planifier ou répondre, pas modifier le texte.'
      }</p>
    </div>
    <div class="ai-box">
      <label class="ai-label" for="ai-ask">Demander</label>
      <div class="share-row">
        <input id="ai-ask" placeholder="Ex. « Rends ce paragraphe plus direct »" autocomplete="off" />
        <button class="btn small" data-ai-action="ask">Envoyer</button>
      </div>
    </div>
    <div id="ai-result"></div>
    <div id="ai-inline"></div>
    <div class="ai-box" id="ai-test-box">
      <div class="ai-test-head"><div class="ai-label">Tester</div><button class="btn small" data-ai-action="test">Lancer le test</button></div>
      <div id="ai-test-out"></div>
    </div>`;
  renderAiStatusBlock();
  renderAiResult();
  renderAiProposal();
  renderAiTest();
  renderAiIndicators();
  syncAiModelPickers(true);
}

function renderAiStatusBlock() {
  const ai = state.ai;
  const box = document.getElementById('ai-conn');
  if (box) {
    const mode = aiStatusState();
    const labels: Record<string, [string, string]> = {
      off: ['off', 'Désactivé'],
      ok: ['ok', shortModel(ai.model || ai.status?.model || '') || 'Connecté'],
      down: ['off', 'Hors ligne'],
      busy: ['busy', ai.launching ? 'Démarrage…' : ai.full.on ? 'Écriture…' : 'Connexion…'],
      idle: ['busy', 'Vérification…'],
    };
    const [cls, text] = labels[mode];
    box.className = `ai-conn ${cls}`;
    box.innerHTML = `<i></i>${escapeHtml(text)}`;
  }
  syncAiSettingsUi();
  renderAiIndicators();
  syncAiModelPickers(true);
}

function segmentsHtml(segments: DiffSegment[]): string {
  return segments
    .map((seg) => {
      if (seg.type === 'same') return `<span class="seg-same">${escapeHtml(seg.text)}</span>`;
      if (seg.type === 'del') return `<span class="seg-del">${escapeHtml(seg.text)}</span>`;
      return `<span class="seg-add">${escapeHtml(seg.text)}</span>`;
    })
    .join('');
}

function formatElapsed(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1).replace('.', ',')} s`;
}

function aiTick() {
  const ai = state.ai;
  if (!ai.busy || !ai.startedAt) return;
  const el = document.getElementById('ai-elapsed');
  if (el) el.textContent = formatElapsed(performance.now() - ai.startedAt);
}

function startAiTimer() {
  const ai = state.ai;
  ai.startedAt = performance.now();
  window.clearInterval(ai.timers.tick);
  ai.timers.tick = window.setInterval(aiTick, 100);
}

function stopAiTimer() {
  const ai = state.ai;
  window.clearInterval(ai.timers.tick);
  ai.timers.tick = 0;
  ai.startedAt = 0;
}

/** Met à jour le texte affiché au fil de l'eau, sans reconstruire le panneau. */
function updateAiLive() {
  const live = state.ai.live;
  if (!live) return;
  const el = document.getElementById('ai-live-text');
  if (!el) {
    renderAiResult();
    return;
  }
  el.textContent = live.text;
  const box = document.getElementById('ai-live');
  if (box) box.scrollTop = box.scrollHeight;
}

/** Fait apparaître la zone de résultat si elle est hors de la partie visible du panneau. */
function revealAiResult() {
  const el = document.getElementById('ai-result');
  if (!el || !el.firstElementChild) return;
  const box = el.getBoundingClientRect();
  const panel = sidePanelEl.getBoundingClientRect();
  if (box.bottom > panel.bottom - 6 || box.top < panel.top) {
    el.scrollIntoView({ block: 'nearest' });
  }
}

function renderAiResult() {
  const el = document.getElementById('ai-result');
  if (!el) return;
  const ai = state.ai;
  const edit = canEdit();
  let html = '';
  if (ai.notice) {
    html += `<div class="ai-notice"><p>${escapeHtml(ai.notice)}</p>${
      !aiConnected() ? '<p class="muted small">Optionnel : l’éditeur continue de fonctionner sans IA.</p>' : ''
    }</div>`;
  }
  if (ai.busy) {
    const elapsed = ai.startedAt ? formatElapsed(performance.now() - ai.startedAt) : '';
    html += `<div class="ai-busy"><span class="ai-spinner"></span><span>${escapeHtml(ai.busyLabel || 'Génération')}…</span><span class="ai-elapsed" id="ai-elapsed">${elapsed}</span></div>`;
    if (ai.live) {
      html += `<div class="ai-live${ai.live.mono ? ' mono' : ''}" id="ai-live"><div class="ai-live-text" id="ai-live-text">${escapeHtml(ai.live.text)}</div></div>`;
    }
  }
  const result = ai.result;
  if (result) {
    const actions: string[] = [];
    if (result.kind === 'edit' && edit) actions.push('<button class="btn small primary" data-ai-result="apply">Appliquer</button>');
    if (result.kind === 'insert' && edit) actions.push('<button class="btn small primary" data-ai-result="insert">Insérer</button>');
    if (result.kind === 'answer' && edit) actions.push('<button class="btn small primary" data-ai-result="insert">Insérer au curseur</button>');
    actions.push('<button class="btn small" data-ai-result="copy">Copier</button>');
    actions.push('<button class="btn small" data-ai-result="discard">Rejeter</button>');
    html += `<div class="ai-card">
      <div class="ai-card-head"><b>${escapeHtml(result.label)}</b><span class="muted small">${result.ms} ms</span></div>
      ${result.kind === 'edit' ? `<div class="ai-diff">${segmentsHtml(result.segments)}</div>` : `<div class="ai-out">${escapeHtml(result.after)}</div>`}
      <div class="ai-card-actions">${actions.join('')}</div>
    </div>`;
  }
  el.innerHTML = html;
}

function renderAiProposal() {
  const el = document.getElementById('ai-inline');
  if (!el) return;
  const p = state.ai.proposal;
  if (!p) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `<div class="ai-card">
    <div class="ai-card-head"><b>Correction proposée</b><span class="muted small">${aiSettingBool('autoApply') ? 'auto' : 'à valider'}</span></div>
    <div class="ai-diff">${segmentsHtml(p.segments)}</div>
    <div class="ai-card-actions">
      <button class="btn small primary" data-ai-proposal="apply" ${canEdit() ? '' : 'disabled'}>Appliquer</button>
      <button class="btn small" data-ai-proposal="discard">Ignorer</button>
    </div>
  </div>`;
}

function renderProposalBar() {
  const bar = $('#ai-proposal');
  const p = state.ai.proposal;
  if (!p) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = `<span class="ai-proposal-label">Correction proposée</span>
    <span class="ai-proposal-diff">${segmentsHtml(p.segments)}</span>
    <span class="ai-proposal-actions">
      <button class="btn small primary" data-ai-proposal="apply">Appliquer</button>
      <button class="btn small" data-ai-proposal="discard">Ignorer</button>
    </span>`;
}

function renderAiTest() {
  const el = document.getElementById('ai-test-out');
  if (!el) return;
  const ai = state.ai;
  if (ai.testing) {
    el.innerHTML = `<div class="ai-busy"><span class="ai-spinner"></span>Test en cours…</div>`;
    return;
  }
  const test = ai.test;
  if (!test) {
    el.innerHTML = `<p class="muted small">Vérifie le serveur, les modèles et une vraie génération.</p>`;
    return;
  }
  if (test.error && !test.checks.length) {
    el.innerHTML = `<div class="ai-notice"><p>${escapeHtml(test.error)}</p></div>`;
    return;
  }
  const passed = test.checks.filter((c) => c.ok).length;
  const checks = test.checks
    .map(
      (c) => `<div class="ai-check ${c.ok ? 'ok' : 'bad'}"><i></i><span class="ai-check-name">${escapeHtml(c.name)}</span><span class="ai-check-detail">${escapeHtml(c.detail)}</span><span class="muted small">${c.ms} ms</span></div>`,
    )
    .join('');
  el.innerHTML = `<div class="ai-test-sum ${test.ok ? 'ok' : 'bad'}">${test.ok ? 'Tout fonctionne' : 'Test incomplet'} · ${passed}/${test.checks.length}</div>${checks}`;
}

function renderAiHint() {
  const hint = $('#ai-hint');
  const editor = state.editor;
  const ghost = editor ? getGhost(editor.view) : null;
  hint.hidden = !ghost;
  hint.textContent = ghost && ghost.text ? 'Tab : accepter la suggestion · Échap : ignorer' : '';
}

async function connectAi() {
  const input = document.getElementById('ai-endpoint') as HTMLInputElement | null;
  const keyInput = document.getElementById('ai-key') as HTMLInputElement | null;
  const raw = normalizeEndpoint(input?.value || '');
  const ai = state.ai;
  if (keyInput) {
    ai.apiKey = keyInput.value.trim();
    saveAiKey();
  }
  if (raw && !/^https?:\/\//i.test(raw)) {
    toast('L’adresse doit commencer par http:// ou https://', 'error');
    return;
  }
  ai.custom = raw;
  ai.endpoint = raw;
  if (!raw) ai.model = '';
  if (input) input.value = raw;
  if (!ai.enabled) {
    ai.enabled = true;
    localStorage.setItem('plume:ai:enabled', '1');
    renderAiPanel();
  }
  saveAiSelection();
  ai.notice = '';
  ai.checkedAt = 0;
  ai.detectedAt = 0;
  if (ai.prefs.autoDetect) await discoverAi();
  ai.checkedAt = 0;
  await refreshAiStatus(true);
  syncAiModelPickers(true);
  updateAiDetectionText();
  renderAiIndicators();
  if (ai.status?.available) {
    toast(`IA connectée${ai.status.model ? ` · ${shortModel(ai.status.model)}` : ''}`);
  } else {
    toast(ai.status?.error || 'Aucun modèle détecté : l’éditeur continue sans IA', 'error');
  }
}

function resetAiTransient() {
  const ai = state.ai;
  cancelFullAi(true);
  window.clearTimeout(ai.timers.correct);
  window.clearTimeout(ai.timers.suggest);
  ai.autoSeq += 1;
  ai.suggestSeq += 1;
  ai.seq += 1;
  stopAiTimer();
  ai.live = null;
  ai.result = null;
  ai.proposal = null;
  ai.notice = '';
  ai.busy = false;
  ai.busyLabel = '';
  ai.ghostActive = false;
  ai.lastAutoCorrect = '';
  ai.lastAutoSuggest = '';
  renderProposalBar();
  renderAiHint();
}

function resetAiRoom() {
  resetAiTransient();
  state.ai.test = null;
  state.ai.testing = false;
  renderAiIndicators();
}

function toggleAiEnabled() {
  const ai = state.ai;
  ai.enabled = !ai.enabled;
  localStorage.setItem('plume:ai:enabled', ai.enabled ? '1' : '0');
  resetAiTransient();
  if (ai.enabled) {
    ai.checkedAt = 0;
    ai.detectedAt = 0;
    void checkAiNow();
  } else {
    ai.status = null;
    ai.statusError = '';
    renderAiIndicators();
    syncAiModelPickers();
  }
  renderAiPanel();
}

async function runAiConnectionTest() {
  const ai = state.ai;
  if (ai.testing) return;
  if (!ai.enabled) {
    ai.notice = 'Assistant désactivé : activez-le pour lancer le test.';
    renderAiResult();
    return;
  }
  ai.testing = true;
  ai.test = null;
  ai.notice = '';
  renderAiTest();
  renderAiIndicators();
  try {
    ai.test = await api.aiTest(aiEndpoint() || null, aiModel(), aiKey());
  } catch (err) {
    ai.test = {
      ok: false,
      endpoint: aiEndpoint(),
      model: '',
      checks: [],
      latency_ms: 0,
      error: (err as Error).message || 'Test impossible',
    };
  } finally {
    ai.testing = false;
    ai.checkedAt = 0;
    renderAiTest();
    renderAiIndicators();
    void refreshAiStatus(true);
  }
}

const AI_REPLY_LANGS = ['auto', ...TRANSLATE_LANGUAGES];

/** Modale « Réglages » : modèle détecté, comportement de l'assistant, connexion, options partagées. */
function openSettings() {
  const ai = state.ai;
  const edit = canEdit();
  const dis = edit ? '' : 'disabled';
  const p = aiPrefs();
  const langs = AI_REPLY_LANGS.map(
    (l) =>
      `<option value="${l}" ${l === p.lang ? 'selected' : ''}>${
        l === 'auto' ? 'Automatique (langue du texte)' : l.charAt(0).toUpperCase() + l.slice(1)
      }</option>`,
  ).join('');
  const provider = aiProviderFor(ai.custom);
  const providerOptions = AI_PROVIDERS.map(
    (item) => `<option value="${item.id}" ${item.id === provider.id ? 'selected' : ''}>${escapeHtml(item.label)}</option>`,
  ).join('');
  const providerHelp = provider.keyUrl
    ? `Clé API : <a href="${escapeHtml(provider.keyUrl)}" target="_blank" rel="noopener">créer une clé ${escapeHtml(
        provider.label.replace(/ \(.*$/, ''),
      )}</a>. La clé reste dans ce navigateur et n’est jamais enregistrée sur le serveur.`
    : provider.id === 'local'
      ? 'Laissez l’adresse vide pour la détection automatique des serveurs locaux (llama.cpp, Ollama, LM Studio). Pour une IA en ligne (Freebuff, OpenAI…), choisissez un fournisseur, puis collez sa clé.'
      : 'Adresse d’un serveur compatible OpenAI (https). La clé reste dans ce navigateur et n’est jamais enregistrée sur le serveur.';
  openModal(`
    <h2>Réglages</h2>
    <p class="muted">L’assistant marche avec un modèle local (sans compte) ou une IA en ligne (clé API). Ces choix restent dans ce navigateur. Les options « partagées » s’appliquent à toute la salle.</p>
    <h3>Assistant IA</h3>
    <div class="set-row">
      <label for="set-model">Modèle</label>
      ${aiModelPickerHtml('set-model')}
    </div>
    <p class="muted small set-help" id="ai-detect-text">${escapeHtml(aiDetectionSummary())}</p>
    ${
      ai.remoteDisabled
        ? ''
        : `<div class="set-row">
      <span class="set-label">Détection</span>
      <label class="ai-check-line"><input type="checkbox" data-ai-pref="autoDetect" ${p.autoDetect ? 'checked' : ''} /><span>Détecter automatiquement les serveurs locaux (llama.cpp, Ollama, LM Studio…)</span></label>
    </div>`
    }
    <div class="set-row">
      <label for="set-creativity">Créativité</label>
      <div class="set-range">
        <input type="range" id="set-creativity" data-ai-pref="creativity" min="0" max="1" step="0.5" value="${p.creativity}" aria-describedby="set-creativity-label" />
        <span id="set-creativity-label" class="set-range-label">${creativityName(p.creativity)}</span>
      </div>
    </div>
    <div class="set-row">
      <label for="set-length">Longueur</label>
      <select id="set-length" data-ai-pref="length" class="ai-select">
        <option value="short" ${p.length === 'short' ? 'selected' : ''}>Courtes</option>
        <option value="normal" ${p.length === 'normal' ? 'selected' : ''}>Normales</option>
        <option value="long" ${p.length === 'long' ? 'selected' : ''}>Détaillées</option>
      </select>
    </div>
    <div class="set-row">
      <label for="set-lang">Langue des réponses</label>
      <select id="set-lang" data-ai-pref="lang" class="ai-select">${langs}</select>
    </div>
    <div class="set-row">
      <label for="set-custom">Consigne perso.</label>
      <input id="set-custom" data-ai-pref="custom" maxlength="200" value="${escapeHtml(p.custom)}" placeholder="Ex. « Tutoie-moi », « Réponses très courtes »" autocomplete="off" />
    </div>
    <p class="muted small set-help">La longueur et la langue s’appliquent aux réponses (résumés, plans, listes d’actions, demandes). Les corrections et traductions gardent la langue et la longueur du texte. La consigne est ajoutée aux actions manuelles.</p>
    ${
      ai.remoteDisabled
        ? ''
        : `<h3>Connexion</h3>
    <div class="set-row">
      <label for="ai-provider">Fournisseur</label>
      <select id="ai-provider" class="ai-select">${providerOptions}</select>
    </div>
    <div class="set-row">
      <label for="ai-endpoint">Adresse du serveur</label>
      <div class="share-row">
        <input id="ai-endpoint" value="${escapeHtml(ai.custom)}" placeholder="Automatique (http://127.0.0.1:8080)" autocomplete="off" spellcheck="false" />
        <button class="btn small" data-ai-action="connect">Connecter</button>
      </div>
    </div>
    <div class="set-row">
      <label for="ai-key">Clé API</label>
      <input id="ai-key" data-ai-pref="key" type="password" maxlength="400" value="${escapeHtml(ai.apiKey)}" placeholder="Pour une IA en ligne (Freebuff, OpenAI…)" autocomplete="off" spellcheck="false" />
    </div>
    <p class="muted small set-help">${providerHelp}</p>
    ${
      ai.folderEnabled
        ? `<div class="set-row">
      <label for="ai-folder">Dossier .gguf</label>
      <div class="share-row">
        <input id="ai-folder" data-ai-pref="folder" maxlength="400" value="${escapeHtml(p.folder)}" placeholder="${escapeHtml(ai.modelsDir || 'Ex. C:\\Users\\moi\\.cache\\huggingface\\hub')}" autocomplete="off" spellcheck="false" />
        <button class="btn small" data-ai-action="scan-folder">Analyser</button>
      </div>
    </div>
    <p class="muted small set-help" id="ai-folder-text"></p>
    <p class="muted small set-help">Plume cherche les fichiers .gguf dans ce dossier et ses sous-dossiers. Choisir un modèle trouvé démarre llama-server avec ce modèle. Laissez vide pour utiliser AI_MODELS_DIR ou, en mode local, le cache Hugging Face (dossier personnel, .cache/huggingface/hub).</p>`
        : '<p class="muted small set-help">Analyse de dossier .gguf désactivée sur ce serveur.</p>'
    }`
    }
    <h3>Pendant la frappe <span class="muted">· partagé avec la salle</span></h3>
    <label class="ai-check-line"><input type="checkbox" data-ai-setting="autoCorrect" ${aiSettingBool('autoCorrect') ? 'checked' : ''} ${dis} /><span>Correction auto</span></label>
    <label class="ai-check-line"><input type="checkbox" data-ai-setting="autoSuggest" ${aiSettingBool('autoSuggest') ? 'checked' : ''} ${dis} /><span>Suite auto <kbd>Tab</kbd></span></label>
    <label class="ai-check-line"><input type="checkbox" data-ai-setting="autoApply" ${aiSettingBool('autoApply') ? 'checked' : ''} ${dis} /><span>Appliquer les corrections sans demander</span></label>
    <div class="set-row">
      <label for="set-translate">Traduire vers</label>
      <select id="set-translate" data-ai-setting="translateTo" class="ai-select" ${dis}>
        ${TRANSLATE_LANGUAGES.map((l) => `<option value="${l}" ${l === aiTranslateTo() ? 'selected' : ''}>${l.charAt(0).toUpperCase() + l.slice(1)}</option>`).join('')}
      </select>
    </div>
    ${edit ? '' : '<p class="muted small set-help">Lecture seule : les options partagées avec la salle ne sont pas modifiables.</p>'}
    <div class="modal-actions">
      ${ai.remoteDisabled ? '' : '<button class="btn" data-ai-action="test">Lancer le test</button>'}
      ${ai.managedEndpoint && !ai.remoteDisabled ? '<button class="btn" data-ai-action="stop-model">Arrêter le modèle lancé</button>' : ''}
      <button class="btn" data-ai-action="retry">Revérifier maintenant</button>
      <button class="btn primary" data-settings-close>Fermer</button>
    </div>`);
  syncAiModelPickers(true);
  updateAiDetectionText();
  updateAiFolderText();
  maybeScanAiFolder();
  modalEl.querySelector('[data-settings-close]')?.addEventListener('click', closeModal);
}

// --- Application des modifications ---------------------------------------

function replaceRange(from: number, to: number, before: string, after: string): boolean {
  const editor = state.editor;
  if (!editor || !canEdit()) {
    toast('Lecture seule : action impossible', 'error');
    return false;
  }
  const view = editor.view;
  const doc = view.state.doc;
  let start = Math.max(0, Math.min(from, doc.length));
  let end = Math.max(0, Math.min(to, doc.length));
  if (before && doc.sliceString(start, end) !== before) {
    const text = doc.toString();
    const index = text.indexOf(before);
    if (index === -1 || text.indexOf(before, index + 1) !== -1) {
      toast('Le texte a changé depuis la proposition', 'error');
      return false;
    }
    start = index;
    end = index + before.length;
  }
  view.dispatch({
    changes: { from: start, to: end, insert: after },
    selection: { anchor: start + after.length },
    effects: EditorView.scrollIntoView(start + after.length, { y: 'nearest' }),
  });
  view.focus();
  return true;
}

function applyProposal() {
  const p = state.ai.proposal;
  if (!p) return;
  if (!replaceRange(p.from, p.to, p.before, p.after)) return;
  state.ai.proposal = null;
  renderProposalBar();
  renderAiProposal();
  toast('Correction appliquée · synchronisée');
}

function discardProposal() {
  state.ai.proposal = null;
  renderProposalBar();
  renderAiProposal();
}

function handleProposalAction(action: string) {
  if (action === 'apply') applyProposal();
  else discardProposal();
}

function handleAiResultAction(action: string) {
  const ai = state.ai;
  const result = ai.result;
  if (!result) return;
  if (action === 'discard') {
    ai.result = null;
    renderAiResult();
    return;
  }
  if (action === 'copy') {
    void copyText(result.after).then(() => toast('Résultat copié'));
    return;
  }
  if (!canEdit()) {
    toast('Lecture seule : action impossible', 'error');
    return;
  }
  if (action === 'apply' && result.kind === 'edit') {
    if (!replaceRange(result.from, result.to, result.before, result.after)) return;
    ai.result = null;
    renderAiResult();
    toast('Modification appliquée · synchronisée');
    return;
  }
  if (action === 'insert') {
    insertAtCursor(result.after);
    ai.result = null;
    renderAiResult();
    toast(result.kind === 'insert' ? 'Suite insérée · synchronisée' : 'Texte inséré · synchronisé');
  }
}

// --- Texte fantôme (suggestion de suite) ----------------------------------

function clearGhostNow() {
  const editor = state.editor;
  if (editor && getGhost(editor.view)) clearGhost(editor.view);
  state.ai.ghostActive = false;
  renderAiHint();
}

function dismissGhost(): boolean {
  const editor = state.editor;
  if (!editor || !getGhost(editor.view)) return false;
  clearGhostNow();
  return true;
}

function acceptGhost(): boolean {
  const editor = state.editor;
  if (!editor || !canEdit()) return false;
  const ghost = getGhost(editor.view);
  if (!ghost) return false;
  const view = editor.view;
  const pos = Math.min(ghost.pos, view.state.doc.length);
  view.dispatch({
    changes: { from: pos, to: pos, insert: ghost.text },
    selection: { anchor: pos + ghost.text.length },
  });
  state.ai.ghostActive = false;
  state.ai.lastAutoSuggest = '';
  renderAiHint();
  return true;
}

function onEditorSelectionAi() {
  const editor = state.editor;
  if (!editor) return;
  const ghost = getGhost(editor.view);
  if (!ghost) return;
  const sel = editor.view.state.selection.main;
  if (sel.from !== sel.to || sel.head !== ghost.pos) clearGhostNow();
}

// --- Déclenchement automatique ---------------------------------------------

function scheduleAiAuto() {
  const ai = state.ai;
  window.clearTimeout(ai.timers.correct);
  window.clearTimeout(ai.timers.suggest);
  // En Full IA, l'assistant écrit lui-même : pas de correction ni de suggestion pendant la frappe.
  if (!aiConnected() || !canEdit() || !state.editor || ai.full.on) return;
  const autoCorrect = aiSettingBool('autoCorrect');
  const autoSuggest = aiSettingBool('autoSuggest');
  if (!autoCorrect && !autoSuggest) return;
  const length = currentText().length;
  if (length === 0 || length > 60000) return;
  if (autoCorrect) ai.timers.correct = window.setTimeout(() => void runAutoCorrect(), AUTO_DELAYS.correct);
  if (autoSuggest) ai.timers.suggest = window.setTimeout(() => void runAutoSuggest(), AUTO_DELAYS.suggest);
}

function onLocalAiEdit() {
  const ai = state.ai;
  ai.lastAutoCorrect = '';
  ai.lastAutoSuggest = '';
  ai.autoSeq += 1;
  ai.suggestSeq += 1;
  if (ai.ghostActive) {
    ai.ghostActive = false;
    renderAiHint();
  }
  if (ai.proposal && state.editor) {
    const view = state.editor.view;
    const p = ai.proposal;
    const valid = p.to <= view.state.doc.length && view.state.sliceDoc(p.from, p.to) === p.before;
    if (!valid) {
      ai.proposal = null;
      renderProposalBar();
      renderAiProposal();
    }
  }
  scheduleAiAuto();
}

function blockRangeAt(view: EditorView, pos: number): { from: number; to: number } {
  const doc = view.state.doc;
  const line = doc.lineAt(pos);
  let from = line.from;
  let to = line.to;
  while (from > 0) {
    const prev = doc.lineAt(from - 1);
    if (!prev.text.trim()) break;
    from = prev.from;
  }
  while (to < doc.length) {
    const next = doc.lineAt(to + 1);
    if (!next.text.trim()) break;
    to = next.to;
  }
  return { from, to };
}

async function runAutoCorrect() {
  const ai = state.ai;
  if (ai.busy || ai.testing || ai.full.on || !aiConnected() || !canEdit() || !state.editor) return;
  if (document.hidden) return;
  const view = state.editor.view;
  const sel = view.state.selection.main;
  let target: { from: number; to: number; text: string } | null = null;
  if (sel.from !== sel.to) {
    const text = view.state.sliceDoc(sel.from, sel.to);
    if (text.trim().length >= 3 && text.length <= AUTO_LIMITS.correctSelectionChars) {
      target = { from: sel.from, to: sel.to, text };
    }
  }
  if (!target) {
    const line = view.state.doc.lineAt(sel.head);
    const text = line.text;
    if (
      text.trim().length >= 4 &&
      text.length <= AUTO_LIMITS.correctLineChars &&
      /\p{L}{3,}/u.test(text) &&
      !/^\s*(https?:\/\/|\|)/.test(text)
    ) {
      target = { from: line.from, to: line.to, text };
    }
  }
  if (!target) return;
  const key = `${aiModel()}|${target.text}`;
  if (ai.lastAutoCorrect === key) return;
  ai.lastAutoCorrect = key;
  const seq = ++ai.autoSeq;
  const roomId = state.roomId;
  const plan = autoCorrectPlan(target.text);
  try {
    const res = await api.aiChat(
      {
        endpoint: aiEndpoint() || null,
        model: aiModel(),
        messages: plan.messages,
        temperature: plan.temperature,
        max_tokens: plan.maxTokens,
        task: 'correct',
      },
      undefined,
      aiKey(),
    );
    if (seq !== ai.autoSeq || roomId !== state.roomId || !canEdit() || !state.editor) return;
    if (ai.proposal) return;
    const raw = cleanModelText(res.content, 'edit');
    if (!raw) return;
    const after = restoreMarkdown(target.text, raw);
    if (!hasMeaningfulChange(target.text, after)) return;
    if (isTruncated(target.text, after)) return;
    ai.proposal = {
      before: target.text,
      after,
      segments: wordDiff(target.text, after),
      from: target.from,
      to: target.to,
    };
    renderProposalBar();
    renderAiProposal();
    if (aiSettingBool('autoApply')) applyProposal();
  } catch {
    // Silencieux : l'écriture continue sans IA.
    ai.checkedAt = 0;
  }
}

async function runAutoSuggest() {
  const ai = state.ai;
  if (ai.busy || ai.testing || ai.full.on || !aiConnected() || !canEdit() || !state.editor) return;
  if (document.hidden) return;
  const view = state.editor.view;
  const sel = view.state.selection.main;
  if (sel.from !== sel.to || getGhost(view)) return;
  const pos = sel.head;
  const full = view.state.doc.toString();
  const nextChar = full.slice(pos, pos + 1);
  if (nextChar && /\S/.test(nextChar)) return;
  const before = full.slice(0, pos);
  if (before.trim().length < 12) return;
  const tail = tailContext(before, AUTO_LIMITS.suggestTailChars);
  const key = `${aiModel()}|${pos}|${hashText(tail)}`;
  if (ai.lastAutoSuggest === key) return;
  ai.lastAutoSuggest = key;
  const seq = ++ai.suggestSeq;
  const roomId = state.roomId;
  const plan = autoSuggestPlan(tail);
  try {
    const res = await api.aiChat(
      {
        endpoint: aiEndpoint() || null,
        model: aiModel(),
        messages: plan.messages,
        temperature: tuneTemperature(plan.temperature, aiPrefs().creativity),
        max_tokens: plan.maxTokens,
        task: 'continue',
      },
      undefined,
      aiKey(),
    );
    if (seq !== ai.suggestSeq || roomId !== state.roomId || !state.editor || !canEdit()) return;
    const current = state.editor.view;
    const currentSel = current.state.selection.main;
    if (currentSel.from !== currentSel.to || currentSel.head !== pos) return;
    if (current.state.doc.toString() !== full) return;
    let text = cleanModelText(res.content, 'insert');
    if (!text) return;
    text = trimEcho(before, text);
    if (!text || !/[\p{L}\p{N}]/u.test(text) || repeatsRecent(before, text)) return;
    if (text.split('\n').length > 4) text = text.split('\n').slice(0, 4).join('\n');
    text = ensureLeadingSpace(before, text).slice(0, 240);
    if (!text.trim()) return;
    setGhost(current, text, pos);
    ai.ghostActive = true;
    renderAiHint();
  } catch {
    ai.checkedAt = 0;
  }
}

// --- Actions manuelles -----------------------------------------------------

type AiContext = { text: string; from: number; to: number; hadSelection: boolean };

function getAiContext(taskId: AiTaskId): AiContext | null {
  const editor = state.editor;
  if (!editor) return null;
  const view = editor.view;
  const sel = view.state.selection.main;
  const full = view.state.doc.toString();
  const selected = view.state.sliceDoc(sel.from, sel.to);
  const task = AI_TASKS[taskId];
  if (taskId === 'continue') {
    const before = full.slice(0, sel.head);
    if (!before.trim()) {
      state.ai.notice = 'Écrivez quelques mots avant de demander une suite.';
      return null;
    }
    return {
      text: tailContext(before, AUTO_LIMITS.continueTailChars),
      from: sel.head,
      to: sel.head,
      hadSelection: false,
    };
  }
  if (selected.trim()) return { text: selected.slice(0, 12000), from: sel.from, to: sel.to, hadSelection: true };
  if (!full.trim()) {
    state.ai.notice = 'Le document est vide.';
    return null;
  }
  if (taskId === 'title') {
    return { text: full.slice(0, AUTO_LIMITS.titleChars), from: sel.head, to: sel.head, hadSelection: false };
  }
  if (task.kind === 'edit') {
    if (full.length <= 8000) return { text: full, from: 0, to: full.length, hadSelection: false };
    const block = blockRangeAt(view, sel.head);
    return {
      text: view.state.sliceDoc(block.from, block.to).slice(0, 12000),
      from: block.from,
      to: block.to,
      hadSelection: false,
    };
  }
  return { text: full.slice(0, 12000), from: sel.head, to: sel.head, hadSelection: false };
}

type ModelRequest = {
  label: string;
  mark: string;
  kind: AiTaskKind;
  messages: AiChatMessage[];
  before: string;
  from: number;
  to: number;
  temperature: number;
  maxTokens: number;
  hadSelection: boolean;
  afterClean?: (text: string) => string;
};

async function runModelRequest(req: ModelRequest) {
  const ai = state.ai;
  if (ai.busy) return;
  if (!aiConnected()) {
    ai.notice = ai.status?.error || ai.statusError || 'Aucun modèle détecté.';
    ai.result = null;
    renderAiResult();
    return;
  }
  const roomId = state.roomId;
  const seq = ++ai.seq;
  ai.busy = true;
  ai.busyLabel = req.label;
  ai.notice = '';
  ai.result = null;
  ai.proposal = null;
  ai.live = { text: '', mono: req.kind === 'edit' };
  clearGhostNow();
  startAiTimer();
  renderProposalBar();
  renderAiProposal();
  renderAiResult();
  renderAiIndicators();
  revealAiResult();
  const started = performance.now();
  try {
    const res = await api.aiChatStream(
      {
        endpoint: aiEndpoint() || null,
        model: aiModel(),
        messages: req.messages,
        temperature: req.temperature,
        max_tokens: req.maxTokens,
        task: req.mark,
      },
      (content) => {
        if (ai.seq !== seq || !ai.live) return;
        ai.live.text = content;
        updateAiLive();
      },
      undefined,
      aiKey(),
    );
    if (state.roomId !== roomId || ai.seq !== seq) return;
    let cleaned = cleanModelText(res.content, req.kind === 'answer' ? 'answer' : 'edit');
    if (req.afterClean) cleaned = req.afterClean(cleaned);
    if (!cleaned.trim()) throw new Error('Le serveur IA a renvoyé une réponse vide.');
    ai.result = {
      label: req.label,
      kind: req.kind,
      before: req.kind === 'edit' ? req.before : '',
      after: cleaned,
      from: req.from,
      to: req.to,
      segments: req.kind === 'edit' ? wordDiff(req.before, cleaned) : [],
      model: res.model || ai.status?.model || '',
      ms: res.latency_ms || Math.round(performance.now() - started),
      hadSelection: req.hadSelection,
    };
  } catch (err) {
    if (state.roomId !== roomId || ai.seq !== seq) return;
    ai.notice = (err as Error).message || 'Le serveur IA n’a pas répondu.';
    ai.checkedAt = 0;
    void pollAi();
  } finally {
    if (ai.seq === seq) {
      ai.busy = false;
      ai.busyLabel = '';
      ai.live = null;
      stopAiTimer();
      renderAiIndicators();
      renderAiResult();
      renderProposalBar();
      revealAiResult();
    }
  }
}

/** « Corriger » sur un texte long : un appel par morceau, puis un seul diff. */
async function runChunkedCorrect(ctx: AiContext) {
  const ai = state.ai;
  const roomId = state.roomId;
  const seq = ++ai.seq;
  const chunks = splitForCorrection(ctx.text);
  ai.busy = true;
  ai.busyLabel = 'Corriger';
  ai.notice = '';
  ai.result = null;
  ai.proposal = null;
  ai.live = { text: '', mono: true };
  clearGhostNow();
  startAiTimer();
  renderProposalBar();
  renderAiProposal();
  renderAiResult();
  renderAiIndicators();
  revealAiResult();
  const started = performance.now();
  try {
    const parts: string[] = [];
    let model = '';
    let livePrefix = '';
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      ai.busyLabel = chunks.length > 1 ? `Corriger ${i + 1}/${chunks.length}` : 'Corriger';
      renderAiResult();
      renderAiIndicators();
      const chunkPlan = applyAiPrefs(
        'correct',
        'edit',
        {
          messages: buildAiMessages('correct', chunk.text),
          temperature: AI_TASKS.correct.temperature,
          maxTokens: tokenBudget('correct', chunk.text),
        },
        aiPrefs(),
      );
      const res = await api.aiChatStream(
        {
          endpoint: aiEndpoint() || null,
          model: aiModel(),
          messages: chunkPlan.messages,
          temperature: chunkPlan.temperature,
          max_tokens: chunkPlan.maxTokens,
          task: AI_TASKS.correct.mark,
        },
        (content) => {
          if (ai.seq !== seq || !ai.live) return;
          ai.live.text = livePrefix + content;
          updateAiLive();
        },
        undefined,
        aiKey(),
      );
      if (state.roomId !== roomId || !state.editor || ai.seq !== seq) return;
      model = res.model || model;
      const raw = cleanModelText(res.content, 'edit');
      if (!raw.trim()) throw new Error('Le serveur IA a renvoyé une réponse vide.');
      const fixed = restoreMarkdown(chunk.text, raw);
      if (isTruncated(chunk.text, fixed)) {
        throw new Error(
          'Réponse incomplète : le modèle a omis la fin d’un passage. Réessayez ou corrigez une sélection plus courte.',
        );
      }
      parts.push(fixed.trim() + chunk.sep);
      livePrefix = parts.join('');
      if (ai.live) {
        ai.live.text = livePrefix;
        updateAiLive();
      }
    }
    const after = parts.join('');
    ai.result = {
      label: 'Corriger',
      kind: 'edit',
      before: ctx.text,
      after,
      from: ctx.from,
      to: ctx.to,
      segments: wordDiff(ctx.text, after),
      model,
      ms: Math.round(performance.now() - started),
      hadSelection: ctx.hadSelection,
    };
  } catch (err) {
    if (state.roomId !== roomId || ai.seq !== seq) return;
    ai.notice = (err as Error).message || 'Le serveur IA n’a pas répondu.';
    ai.checkedAt = 0;
    void pollAi();
  } finally {
    if (ai.seq === seq) {
      ai.busy = false;
      ai.busyLabel = '';
      ai.live = null;
      stopAiTimer();
      renderAiIndicators();
      renderAiResult();
      renderProposalBar();
      revealAiResult();
    }
  }
}

async function runAiTask(taskId: AiTaskId, arg?: string) {
  const ai = state.ai;
  ai.notice = '';
  const task = AI_TASKS[taskId];
  if (!canEdit() && task.kind !== 'answer') {
    ai.notice = 'Lecture seule : l’IA peut résumer ou répondre, mais pas modifier le texte.';
    renderAiResult();
    return;
  }
  if (!aiConnected()) {
    ai.notice = ai.status?.error || ai.statusError || 'Aucun modèle détecté.';
    ai.result = null;
    renderAiResult();
    return;
  }
  const ctx = getAiContext(taskId);
  renderAiResult();
  if (!ctx) return;
  if (taskId === 'correct' && ctx.text.length > AUTO_LIMITS.correctChunkChars) {
    await runChunkedCorrect(ctx);
    return;
  }
  const language = taskId === 'translate' ? arg || aiTranslateTo() : '';
  const label = taskId === 'translate' ? `${task.label} (${language})` : task.label;
  const plan = applyAiPrefs(
    taskId,
    task.kind,
    {
      messages: buildAiMessages(taskId, ctx.text, taskId === 'translate' ? language : arg),
      temperature: task.temperature,
      maxTokens: tokenBudget(taskId, ctx.text),
    },
    aiPrefs(),
  );
  await runModelRequest({
    label,
    mark: task.mark,
    kind: task.kind,
    messages: plan.messages,
    before: ctx.text,
    from: ctx.from,
    to: ctx.to,
    temperature: plan.temperature,
    maxTokens: plan.maxTokens,
    hadSelection: ctx.hadSelection,
    afterClean:
      taskId === 'continue'
        ? (text: string) => {
            let out = trimEcho(ctx.text, text);
            if (!out || !/[\p{L}\p{N}]/u.test(out) || repeatsRecent(ctx.text, out)) return '';
            if (out.split('\n').length > 6) out = out.split('\n').slice(0, 6).join('\n');
            out = out.slice(0, 600);
            return ensureLeadingSpace(ctx.text, out);
          }
        : taskId === 'correct'
          ? (text: string) => {
              const fixed = restoreMarkdown(ctx.text, text);
              if (isTruncated(ctx.text, fixed)) {
                throw new Error(
                  'Réponse incomplète : le modèle a omis la fin du texte. Réessayez ou corrigez une sélection plus courte.',
                );
              }
              return fixed;
            }
          : undefined,
  });
}

async function runAiAsk() {
  const input = document.getElementById('ai-ask') as HTMLInputElement | null;
  const instruction = (input?.value || '').trim();
  const ai = state.ai;
  if (!instruction) return;
  ai.notice = '';
  if (!aiConnected()) {
    ai.notice = ai.status?.error || ai.statusError || 'Aucun modèle détecté.';
    ai.result = null;
    renderAiResult();
    return;
  }
  const editor = state.editor;
  if (!editor) return;
  const sel = editor.view.state.selection.main;
  const selected = editor.view.state.sliceDoc(sel.from, sel.to);
  const full = currentText();
  const hasSelection = selected.trim().length > 0;
  const target = hasSelection ? selected.slice(0, 12000) : full.slice(0, 12000);
  if (!target.trim()) {
    ai.notice = 'Le document est vide.';
    renderAiResult();
    return;
  }
  if (input) input.value = '';
  const kind: AiTaskKind = hasSelection ? 'edit' : 'answer';
  const plan = applyAiPrefs(
    'ask',
    kind,
    {
      messages: buildAiMessages('ask', target, instruction),
      temperature: AI_TASKS.ask.temperature,
      maxTokens: tokenBudget('ask', target),
    },
    aiPrefs(),
  );
  await runModelRequest({
    label: `Demande : ${instruction.slice(0, 48)}${instruction.length > 48 ? '…' : ''}`,
    mark: 'question',
    kind,
    messages: plan.messages,
    before: hasSelection ? selected : '',
    from: hasSelection ? sel.from : sel.head,
    to: hasSelection ? sel.to : sel.head,
    temperature: plan.temperature,
    maxTokens: plan.maxTokens,
    hadSelection: hasSelection,
  });
}

// --- Full IA : amélioration et ajout de contenu en boucle -------------------

/** Découpe le document en paragraphes (blocs séparés par des lignes vides), avec leurs positions. */
function fullBlocks(text: string): FullBlock[] {
  const blocks: FullBlock[] = [];
  const push = (from: number, to: number) => {
    let start = from;
    let end = to;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (end > start) blocks.push({ from: start, to: end, text: text.slice(start, end) });
  };
  const sep = /\n[ \t]*\n(?:[ \t]*\n)*/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = sep.exec(text))) {
    push(start, match.index);
    start = match.index + match[0].length;
  }
  push(start, text.length);
  return blocks;
}

/** Vrai si le passage se prête à une amélioration (texte suivi, ni titre, ni code, ni tableau, ni citation). */
function fullEnhanceable(block: FullBlock): boolean {
  const t = block.text;
  if (t.length < FULL_AI.minBlockChars) return false;
  if (/^(#{1,6}\s|```|\||>| {4})/.test(t)) return false;
  const words = t.match(/[\p{L}\p{N}]{2,}/gu) || [];
  return words.length >= 6 && /\p{L}/u.test(t);
}

/** Coupe un paragraphe trop long en morceaux (fin de phrase ou de ligne), chacun sous la limite. */
function splitLongBlock(block: FullBlock): FullBlock[] {
  const t = block.text;
  if (t.length <= FULL_AI.maxBlockChars) return [block];
  const cuts: number[] = [];
  const re = /[.!?…](?:["»”)\]]*)\s+|\n+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(t))) cuts.push(match.index + match[0].length);
  cuts.push(t.length);
  const out: FullBlock[] = [];
  let start = 0;
  while (start < t.length) {
    while (start < t.length && /\s/.test(t[start])) start += 1;
    if (start >= t.length) break;
    let end: number;
    if (t.length - start <= FULL_AI.maxBlockChars) {
      end = t.length;
    } else {
      let cut = -1;
      for (const c of cuts) {
        if (c <= start) continue;
        if (c - start > FULL_AI.maxBlockChars) break;
        cut = c;
      }
      if (cut <= start) {
        // Aucune fin de phrase dans la fenêtre : coupe au dernier espace.
        const limit = start + FULL_AI.maxBlockChars;
        const space = t.lastIndexOf(' ', limit);
        cut = space > start + FULL_AI.maxBlockChars / 2 ? space + 1 : limit;
      }
      end = cut;
    }
    let a = start;
    let b = Math.min(end, t.length);
    while (a < b && /\s/.test(t[a])) a += 1;
    while (b > a && /\s/.test(t[b - 1])) b -= 1;
    const piece = { from: block.from + a, to: block.from + b, text: t.slice(a, b) };
    if (fullEnhanceable(piece)) out.push(piece);
    start = Math.max(end, start + 1);
  }
  return out;
}

/** Passages à améliorer, dans l'ordre du document : paragraphes courts entiers, paragraphes longs découpés. */
function fullCandidates(text: string): FullBlock[] {
  const out: FullBlock[] = [];
  for (const block of fullBlocks(text)) {
    if (!fullEnhanceable(block)) continue;
    out.push(...splitLongBlock(block));
  }
  return out;
}

const FULL_ENHANCE_SYSTEM =
  "Tu améliores légèrement un passage d'un document. Garde le même sens, la même langue, le même style et presque la même longueur (±15 %). Rends les phrases plus claires et plus fluides. N'ajoute ni titre, ni commentaire, ni guillemets, ni bloc de code. Réponds uniquement avec le passage réécrit. Tâche : amélioration.";

const FULL_PLAN_SYSTEM =
  "[mode autonome] Tu prépares le plan d'un document à compléter. Réponds par 3 ou 4 titres de sections à ajouter, un par ligne, sous la forme « ## Titre court » (2 à 6 mots), dans la langue de l'objectif. N'écris ni phrase, ni numéro, ni explication. Ne recopie pas les titres déjà écrits. Si le document répond déjà complètement à l'objectif, réponds TERMINE. Tâche : plan.";

const FULL_WRITE_SYSTEM =
  "Tu rédiges une section de document. Écris dans la langue de l'objectif et du titre. Commence par « ## » suivi exactement du titre de la section demandée, puis 1 ou 2 paragraphes courts (70 à 140 mots au total), concrets et utiles. N'ajoute aucun autre titre, aucune liste de tout le plan, aucun commentaire, aucun bloc de code, et ne recopie pas les titres déjà écrits. Tâche : rédaction.";

const FULL_REVIEW_SYSTEM =
  "Tu corriges un texte sans le réécrire. Corrige seulement l'orthographe, la grammaire et la ponctuation. Ne change pas les mots corrects, les titres « ## », les listes ni le nombre de paragraphes. Recopie le texte corrigé, ou réponds uniquement OK s'il n'y a aucune faute. Tâche : révision.";

/** Réponse de plan qui annonce la fin du travail. */
const FULL_DONE_RE = /^\s*(?:TERMINE|TERMINÉ|OBJECTIF ATTEINT|FIN[.!]?(?=\s*(?:\r?\n|$))|RIEN À (?:AJOUTER|FAIRE))/i;

/** Titres Markdown du document (sommaire court envoyé au modèle). */
function fullOutline(docText: string): string {
  return (docText.match(/^#{1,6}\s+.+$/gm) || [])
    .slice(0, 30)
    .map((line) => line.trim().slice(0, 90))
    .join('\n');
}

/** Tous les titres du document, sans limite ni troncature (dédoublonnage). */
function fullAllHeadings(docText: string): string {
  return (docText.match(/^#{1,6}\s+.+$/gm) || []).join('\n');
}

/** Nom court d'une étape de plan pour l'affichage. */
function shortItem(item: string): string {
  return item.length > 44 ? `${item.slice(0, 42)}…` : item;
}

/** Pause entre deux tours : plus courte avec une IA en ligne. */
function fullPauseMs(): number {
  const endpoint = aiEndpoint();
  return endpoint && !aiIsLocalEndpoint(endpoint) ? FULL_AI.onlinePauseMs : FULL_AI.pauseMs;
}

/** Comparaison simple de titres : sans accents, ni majuscules, ni espaces en trop. */
function fullNorm(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Part des groupes de 5 mots de l'ajout déjà présents dans le document (0 à 1). */
function fullCopiedShare(addition: string, docText: string): number {
  const a = fullWords(addition);
  const d = fullWords(docText);
  if (a.length < 12 || d.length < 20) return 0;
  const grams = new Set<string>();
  for (let i = 0; i + 5 <= d.length; i += 1) grams.add(d.slice(i, i + 5).join(' '));
  if (!grams.size) return 0;
  let hit = 0;
  let total = 0;
  for (let i = 0; i + 5 <= a.length; i += 1) {
    total += 1;
    if (grams.has(a.slice(i, i + 5).join(' '))) hit += 1;
  }
  return total ? hit / total : 0;
}

/** Découpe une réponse Markdown en sections « # Titre » + corps. */
function fullSplitSections(text: string): { heading: string; body: string }[] {
  const out: { heading: string; body: string }[] = [];
  let cur: { heading: string; body: string[] } | null = null;
  for (const line of text.split('\n')) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (cur) out.push({ heading: cur.heading, body: cur.body.join('\n').trim() });
      cur = { heading: m[2].replace(/[*_`~]/g, '').trim(), body: [] };
    } else if (cur) cur.body.push(line);
  }
  if (cur) out.push({ heading: cur.heading, body: cur.body.join('\n').trim() });
  return out;
}

/** Recouvrement de vocabulaire entre deux titres (0 à 1). */
function fullOverlap(a: string, b: string): number {
  const wa = new Set(fullWords(a));
  const wb = new Set(fullWords(b));
  if (!wa.size || !wb.size) return 0;
  let common = 0;
  wa.forEach((w) => {
    if (wb.has(w)) common += 1;
  });
  return common / Math.max(wa.size, wb.size);
}

/**
 * Corps de la section demandée, extrait de la réponse du modèle :
 * on garde la section qui correspond au titre (ou la première), sans titre,
 * sans les sections suivantes et sans écho du texte déjà écrit.
 */
function fullSectionBody(raw: string, item: string, docText: string): string {
  let text = cleanModelText(raw, 'edit').trim();
  if (!text) return '';
  const sections = fullSplitSections(text);
  if (sections.length) {
    const want = fullNorm(item);
    // Sections réellement utiles : un corps consistant, et pas un titre déjà écrit
    // dans le document (les petits modèles recopient souvent le sommaire en tête).
    const usable = sections.filter((s) => {
      const body = s.body.trim();
      return body.length >= 24 && /\p{L}/u.test(body) && !fullHeadingTaken(docText, s.heading);
    });
    const pick = usable.find((s) => fullOverlap(s.heading, want) >= 0.4) || usable[0];
    text = pick ? pick.body.trim() : '';
  } else {
    text = text.replace(/^#{1,6}\s+.*\n+/, '').trim();
  }
  const cut = /\n#{1,6}\s+/.exec(text);
  if (cut) text = text.slice(0, cut.index).trim();
  return text;
}

/** Mêmes titres Markdown, dans le même ordre. */
function fullSameHeadings(a: string, b: string): boolean {
  const heads = (v: string) => (v.match(/^#{1,6}\s+.+$/gm) || []).map((s) => fullNorm(s.replace(/^#+\s*/, '')));
  const ha = heads(a);
  const hb = heads(b);
  return ha.length === hb.length && ha.every((h, i) => h === hb[i]);
}

/** Nombre de paragraphes (blocs séparés par une ligne vide). */
function fullParaCount(v: string): number {
  return v
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean).length;
}

/**
 * Plan de secours quand le modèle ne fournit aucun titre exploitable
 * (petit modèle local qui recopie le document ou répond TERMINE trop tôt).
 */
/** Vrai si un titre (ou un titre très proche) existe déjà dans le document. */
function fullHeadingTaken(docText: string, candidate: string): boolean {
  const low = fullNorm(candidate);
  if (!low) return true;
  for (const line of fullAllHeadings(docText).split('\n')) {
    const h = fullNorm(line.replace(/^#+\s*/, ''));
    if (!h) continue;
    if (h === low || (h.length > 3 && (h.includes(low) || low.includes(h)))) return true;
  }
  return false;
}

function fullFallbackPlan(goal: string, title: string, docText = '', failed: string[] = []): string[] {
  const fresh = (items: string[]) => items.filter((x) => !failed.includes(fullNorm(x)) && !fullHeadingTaken(docText, x));
  const source = `${goal} ${title}`.toLowerCase();
  if (/\b(roman|histoire|conte|nouvelle|chapitre|livre|récit|recit)\b/.test(source)) {
    return fresh(['Ouverture', 'Le nœud de l’histoire', 'Le climax', 'Le dénouement']);
  }
  const stop = new Set([
    'rediger', 'ecrire', 'creer', 'faire', 'composer', 'developper', 'ameliorer', 'guide', 'article', 'texte', 'document',
    'complet', 'complete', 'sur', 'dans', 'pour', 'avec', 'des', 'les', 'une', 'qui', 'que', 'quoi', 'comment', 'et', 'en',
    'au', 'aux', 'ce', 'cette', 'mon', 'ma', 'mes', 'son', 'sa', 'ses', 'plus', 'tres', 'bien', 'bon', 'bonne', 'nouveau',
    'nouvelle', 'pratique', 'simple', 'clair', 'claire', 'livre', 'roman', 'tous', 'tout', 'sans', 'par', 'leur',
    'la', 'le', 'de', 'du', 'un', 'ne', 'pas', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'votre', 'notre',
  ]);
  // Groupe nominal court : l'article éventuel juste avant le premier mot utile, puis 1 à 3 mots.
  const phrase = (value: string): string => {
    const words = fullWords(value);
    const normed = words.map((w) => fullNorm(w));
    const start = normed.findIndex((w) => w.length >= 4 && !stop.has(w));
    if (start < 0) return '';
    const chunk: string[] = [];
    const prev = start > 0 ? normed[start - 1] : '';
    if (['la', 'le', 'les', 'un', 'une', 'des', 'du', 'de'].includes(prev)) chunk.push(words[start - 1]);
    for (let i = start; i < words.length && chunk.length < 4; i += 1) {
      if (i > start && stop.has(normed[i])) break;
      chunk.push(words[i]);
    }
    return chunk.join(' ');
  };
  const topic = phrase(goal) || phrase(title);
  if (topic) return fresh([`Comprendre ${topic}`, 'Les points essentiels', 'En pratique', 'Pour aller plus loin']);
  return fresh(['Présentation', 'Points clés', 'En pratique', 'Conclusion']);
}

/** Demande un plan de sections (ou TERMINE) pour atteindre l'objectif. */
function fullPlanPlan(docText: string, title: string, goal: string): AiPlan {
  const outline = fullOutline(docText);
  const story = atelierContextText();
  const context = [
    goal ? `Objectif : ${goal}` : 'Objectif : développer et compléter le document.',
    `Titre : ${title || 'Sans titre'}`,
    story ? `Contexte :\n${story}` : '',
    outline ? `Titres déjà écrits (ne pas recopier) :\n${outline}` : 'Le document est vide.',
  ]
    .filter(Boolean)
    .join('\n\n');
  return applyAiPrefs(
    'outline',
    'answer',
    {
      messages: [
        { role: 'system', content: FULL_PLAN_SYSTEM },
        { role: 'user', content: context },
      ],
      temperature: 0.3,
      maxTokens: 180,
    },
    aiPrefs(),
  );
}

/** Lit la réponse du plan : fin annoncée ou liste de sections (sans puces, numéros ni titres existants). */
function parseFullPlan(raw: string, docText: string): { done: boolean; items: string[] } {
  const text = cleanModelText(raw, 'answer');
  if (!text) return { done: false, items: [] };
  if (FULL_DONE_RE.test(text)) return { done: true, items: [] };
  const existing = new Set<string>();
  for (const line of fullAllHeadings(docText).split('\n')) {
    const h = fullNorm(line.replace(/^#+\s*/, ''));
    if (h) existing.add(h);
  }
  const items: string[] = [];
  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim();
    if (!line || FULL_DONE_RE.test(line)) continue;
    line = line
      .replace(/^#+\s*/, '')
      .replace(/^[-*+•]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/^\*\*(.+)\*\*$/, '$1')
      .replace(/^["«]\s*|\s*["»]$/g, '')
      .replace(/[.:;]+$/, '')
      .trim();
    if (!line || line.length < 2 || line.length > 64 || !/\p{L}/u.test(line)) continue;
    if (fullWords(line).length > 10) continue;
    if (/^(voici|plan|objectif|bien sûr|d'accord|voilà)\b/i.test(line) && line.includes(':')) continue;
    const low = fullNorm(line);
    if (existing.has(low)) continue;
    if (items.some((item) => fullNorm(item) === low)) continue;
    if ([...existing].some((h) => h.length > 3 && (h.includes(low) || low.includes(h)))) continue;
    items.push(line);
    if (items.length >= FULL_AI.maxPlanSteps) break;
  }
  return { done: false, items };
}

/** Demande la rédaction d'une section du plan, avec un contexte court (les petits modèles recopient les longs). */
function fullWritePlan(item: string, docText: string, title: string, goal: string, rest: string[]): AiPlan {
  const outline = fullOutline(docText);
  const story = atelierContextText();
  const context = [
    goal ? `Objectif : ${goal}` : '',
    `Titre : ${title || 'Sans titre'}`,
    story ? `Contexte :\n${story}` : '',
    outline ? `Titres déjà écrits (ne pas recopier) :\n${outline}` : '',
    rest.length ? `Sections prévues ensuite : ${rest.join(' · ')}` : '',
    `Section à rédiger : ${item}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const scale = AI_LENGTH_SCALES[aiPrefs().length] ?? 1;
  return applyAiPrefs(
    'continue',
    'insert',
    {
      messages: [
        { role: 'system', content: FULL_WRITE_SYSTEM },
        { role: 'user', content: context },
      ],
      temperature: 0.6,
      maxTokens: Math.max(180, Math.min(420, Math.round(260 * scale))),
    },
    aiPrefs(),
  );
}

/** Rédaction d'un chapitre de la structure (mode roman) : la fiche et le synopsis guident le modèle. */
function fullChapterPlan(brief: AtelierSceneBrief, title: string, goal: string): AiPlan {
  const local = !aiEndpoint() || aiIsLocalEndpoint(aiEndpoint());
  const target = brief.target || (local ? 130 : 240);
  const prev = atelierPreviousHeading(brief.id);
  const tail = prev ? atelierSectionTail(prev, 550) : '';
  const context = [
    goal ? `Objectif : ${goal}` : '',
    `Roman : ${title || 'Sans titre'}`,
    atelierContextText(),
    `${brief.act ? `${brief.act} — ` : ''}Temps fort : ${brief.beat || 'récit'}`,
    `Chapitre : ${brief.title}`,
    brief.synopsis ? `Synopsis : ${brief.synopsis}` : '',
    brief.pov ? `Point de vue : ${brief.pov}` : '',
    brief.charsText ? `Personnages présents : ${brief.charsText}` : '',
    tail ? `Fin du chapitre précédent :\n…${tail}` : '',
    `Section à rédiger : ${brief.title}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const system = `Tu écris le texte d'un chapitre de roman, dans la langue du roman (français par défaut), avec un style littéraire clair, des phrases concrètes et des dialogues quand c'est utile. Écris uniquement le corps du chapitre : ni titre, ni commentaire, ni liste, ni bloc de code. Longueur : environ ${target} mots. Tâche : rédaction.`;
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: context },
    ],
    temperature: 0.85,
    maxTokens: Math.max(200, Math.min(local ? 520 : 1100, Math.round(target * 1.9 + 90))),
  };
}

/** Relecture d'une section écrite : corrections ou « OK ». */
function fullReviewPlan(text: string): AiPlan {
  return applyAiPrefs(
    'correct',
    'edit',
    {
      messages: [
        { role: 'system', content: FULL_REVIEW_SYSTEM },
        { role: 'user', content: text },
      ],
      temperature: 0.1,
      maxTokens: Math.min(460, Math.max(96, Math.ceil(text.length / 2.2) + 64)),
    },
    aiPrefs(),
  );
}

function fullEnhancePlan(block: FullBlock): AiPlan {
  return applyAiPrefs(
    'rewrite',
    'edit',
    {
      messages: [
        { role: 'system', content: FULL_ENHANCE_SYSTEM },
        { role: 'user', content: block.text },
      ],
      temperature: 0.45,
      maxTokens: Math.min(420, Math.max(96, Math.ceil(block.text.length / 2.4) + 64)),
    },
    aiPrefs(),
  );
}


/** Applique une modification du mode Full IA sans déplacer le curseur ni voler le focus. */
function applyFullReplace(from: number, to: number, before: string, after: string): boolean {
  const editor = state.editor;
  if (!editor || !canEdit()) return false;
  const view = editor.view;
  const doc = view.state.doc;
  let start = Math.max(0, Math.min(from, doc.length));
  let end = Math.max(start, Math.min(to, doc.length));
  if (before && doc.sliceString(start, end) !== before) {
    const text = doc.toString();
    const index = text.indexOf(before);
    if (index === -1 || text.indexOf(before, index + 1) !== -1) return false;
    start = index;
    end = index + before.length;
  }
  view.dispatch({ changes: { from: start, to: end, insert: after } });
  return true;
}

function fullWords(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [];
}

/** Nettoie un ajout du modèle : retire l'écho de la fin du document, les doublons et les textes trop proches. */
function cleanFullAddition(raw: string, docText: string, title: string, maxChars = FULL_AI.maxAddChars): { text: string; skip: string } {
  let addition = cleanModelText(raw, 'edit').trim();
  if (!addition) return { text: '', skip: '' };
  const anchor = docText.trim() ? docText.slice(-FULL_AI.tailChars) : title;
  addition = trimEcho(anchor, addition).trim();
  if (!addition || !/[\p{L}]/u.test(addition)) return { text: '', skip: '' };
  if (addition.length < 24) return { text: '', skip: 'Ajout trop court : ignoré' };
  if (addition.length > maxChars) {
    const cut = addition.slice(0, maxChars);
    const breakAt = Math.max(cut.lastIndexOf('\n\n'), cut.lastIndexOf('. '), cut.lastIndexOf('\n'));
    addition =
      breakAt > maxChars * 0.5
        ? cut.slice(0, breakAt + (cut[breakAt] === '.' ? 1 : 0)).trim()
        : cut.trim();
  }
  const norm = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
  const docNorm = norm(docText);
  if (docNorm && docNorm.includes(norm(addition))) return { text: '', skip: 'Ajout déjà présent : ignoré' };
  if (docNorm.length > 80 && fullCopiedShare(addition, docText) >= 0.6) return { text: '', skip: 'Ajout trop proche du texte : ignoré' };
  const known = new Set(fullWords(docText));
  const words = fullWords(addition);
  const fresh = words.filter((w) => w.length >= 4 && !known.has(w)).length;
  if (known.size && words.length >= 8 && fresh < Math.max(2, Math.ceil(words.length * 0.15))) {
    return { text: '', skip: 'Ajout trop proche du texte : ignoré' };
  }
  return { text: addition, skip: '' };
}

/** Met à jour le bouton Full IA, son texte d'état et le style du bloc. */
function renderFullAiUi(): void {
  const ai = state.ai;
  const btn = document.getElementById('ai-full-toggle') as HTMLButtonElement | null;
  if (btn) {
    btn.classList.toggle('on', ai.full.on);
    btn.setAttribute('aria-pressed', ai.full.on ? 'true' : 'false');
    btn.innerHTML = `<span>Full IA</span><b>${ai.full.on ? 'ON' : 'OFF'}</b>`;
    btn.title = ai.full.on ? 'Cliquer pour arrêter la Full IA' : 'L’assistant planifie, rédige, relit et améliore le document seul';
    btn.disabled = !ai.enabled || ai.remoteDisabled || (!ai.full.on && (!canEdit() || !state.roomId));
  }
  const goalInput = document.getElementById('ai-full-goal') as HTMLInputElement | null;
  if (goalInput) goalInput.disabled = ai.full.on;
  const box = document.getElementById('ai-full-box');
  if (box) box.classList.toggle('on', ai.full.on);
  const textEl = document.getElementById('ai-full-text');
  if (textEl) {
    if (ai.full.on) {
      textEl.textContent = ai.full.status || 'Full IA active…';
    } else if (ai.remoteDisabled) {
      textEl.textContent = 'Indisponible : assistant IA désactivé sur ce serveur.';
    } else if (!ai.enabled) {
      textEl.textContent = 'Activez l’assistant pour utiliser la Full IA.';
    } else if (!canEdit() || !state.roomId) {
      textEl.textContent = 'Lecture seule : la Full IA ne peut pas modifier le texte.';
    } else if (!aiConnected()) {
      textEl.textContent = 'OFF · aucun modèle disponible pour l’instant.';
    } else {
      textEl.textContent = ai.full.lastSummary
        ? `Dernière session : ${ai.full.lastSummary}.`
        : 'OFF · l’assistant planifie, rédige une section, la relit, améliore le texte, puis recommence seul. Les modifications sont appliquées et synchronisées.';
    }
  }
}

function scheduleFullRound(delay: number): void {
  const ai = state.ai;
  window.clearTimeout(ai.full.timer);
  const seq = ai.full.seq;
  ai.full.timer = window.setTimeout(() => void runFullRound(seq), delay);
}

/** Coupe le timer, abandonne la requête en cours et invalide les réponses en retard ; `quiet` évite de redessiner. */
function cancelFullAi(quiet = false): void {
  const ai = state.ai;
  window.clearTimeout(ai.full.timer);
  ai.full.timer = 0;
  ai.full.seq += 1;
  ai.full.reqSeq += 1;
  if (ai.full.stage) {
    // Requête en cours : on l'abandonne et on rend la main tout de suite.
    ai.full.abort?.abort();
    ai.full.abort = null;
    if (ai.busy && ai.busyLabel.startsWith('Full IA')) {
      ai.busy = false;
      ai.busyLabel = '';
      stopAiTimer();
    }
  }
  ai.full.on = false;
  ai.full.stage = '';
  ai.full.status = '';
  ai.full.plan = [];
  ai.full.scenes = [];
  ai.full.chapter = false;
  ai.full.pending = null;
  ai.full.improveLeft = 0;
  if (!quiet) {
    renderAiIndicators();
    renderAiResult();
  }
}

function stopFullAi(message = 'Full IA arrêtée', isError = false): void {
  const ai = state.ai;
  const wasOn = ai.full.on;
  cancelFullAi(true);
  if (wasOn && message) {
    // Le bilan reste affiché sous le bouton après la fin de la session.
    ai.full.lastSummary = message;
    if (isError) toast(message, 'error');
    else toast(message);
  }
  renderAiIndicators();
  renderAiResult();
  scheduleAiAuto();
}

/** Bouton Full IA : ON lance la boucle, OFF l'arrête. */
function toggleFullAi(): void {
  const ai = state.ai;
  if (ai.full.on) {
    stopFullAi();
    return;
  }
  if (!state.roomId || !state.editor) {
    toast('Ouvrez un document pour lancer la Full IA', 'error');
    return;
  }
  if (!canEdit()) {
    toast('Lecture seule : la Full IA ne peut pas modifier le texte', 'error');
    return;
  }
  if (!ai.enabled) {
    toast('Activez l’assistant pour lancer la Full IA', 'error');
    return;
  }
  if (ai.remoteDisabled) {
    toast('Assistant IA désactivé sur ce serveur', 'error');
    return;
  }
  if (ai.launching) {
    toast('Attendez la fin du démarrage du modèle', 'error');
    return;
  }
  if (!aiConnected()) {
    toast(ai.status?.error || ai.statusError || 'Aucun modèle disponible pour la Full IA', 'error');
    ai.checkedAt = 0;
    void checkAiNow();
    return;
  }
  const text = state.editor.view.state.doc.toString();
  const title = titleInput.value.trim();
  const goalInput = document.getElementById('ai-full-goal') as HTMLInputElement | null;
  const goal = (goalInput ? goalInput.value.trim() : ai.full.goal).slice(0, 300);
  if (!text.trim() && fullWords(title).length < 2 && fullWords(goal).length < 2) {
    toast('Écrivez un titre, quelques mots ou un objectif pour lancer la Full IA', 'error');
    return;
  }
  cancelFullAi(true);
  ai.full.on = true;
  ai.full.round = 0;
  ai.full.blockCursor = 0;
  ai.full.failures = 0;
  ai.full.offline = 0;
  ai.full.plan = [];
  ai.full.planTotal = 0;
  ai.full.planDone = 0;
  ai.full.failed = [];
  ai.full.corrected = 0;
  ai.full.cycles = 0;
  ai.full.pending = null;
  ai.full.improveLeft = 0;
  ai.full.scenes = [];
  ai.full.improved = 0;
  ai.full.cycleProgress = 0;
  ai.full.chapter = false;
  ai.full.lastSummary = '';
  ai.full.goal = goal;
  atelierFlush();
  localStorage.setItem('plume:ai:fullGoal', goal);
  ai.full.status = 'Démarrage…';
  // Version de sécurité : l'utilisateur peut restaurer l'état d'avant la session.
  // Le premier tour attend la version pour qu'elle précède toute écriture.
  const snapshot = state.roomId
    ? api.snapshot(state.roomId, 'Avant Full IA', storedKey(state.roomId)).catch(() => {})
    : Promise.resolve();
  // Les cartes et remarques d'une action manuelle précédente n'ont plus lieu d'être.
  ai.result = null;
  ai.notice = '';
  if (ai.proposal) {
    ai.proposal = null;
    renderProposalBar();
    renderAiProposal();
  }
  clearGhostNow();
  window.clearTimeout(ai.timers.correct);
  window.clearTimeout(ai.timers.suggest);
  // Une correction ou une suggestion déjà en vol ne doit pas écrire pendant la boucle.
  ai.autoSeq += 1;
  ai.suggestSeq += 1;
  ai.lastAutoCorrect = '';
  ai.lastAutoSuggest = '';
  renderAiResult();
  renderAiIndicators();
  toast('Full IA activée · l’assistant planifie, rédige, relit et améliore le document seul');
  void snapshot.then(() => {
    if (state.ai.full.on) scheduleFullRound(400);
  });
}

/** Fin de session réussie : bilan dans le toast et dans le panneau. */
function finishFullAi(message: string): void {
  state.ai.full.lastSummary = message;
  stopFullAi(message);
}

/** Bilan court d'une session Full IA. */
function fullBilan(): string {
  const full = state.ai.full;
  const parts = [`${full.round} tour${full.round > 1 ? 's' : ''}`];
  parts.push(`${full.planDone} section${full.planDone > 1 ? 's' : ''}`);
  if (full.corrected) parts.push(`${full.corrected} correction${full.corrected > 1 ? 's' : ''}`);
  if (full.improved) parts.push(`${full.improved} passage${full.improved > 1 ? 's' : ''} amélioré${full.improved > 1 ? 's' : ''}`);
  return parts.join(' · ');
}

/**
 * Un tour de Full IA. L'assistant choisit seul son étape :
 * plan (sections à écrire, ou TERMINE), rédaction d'une section, relecture de
 * cette section, puis amélioration de passages ; il replanifie ensuite tant que
 * l'objectif n'est pas atteint (limite : FULL_AI.maxRounds tours).
 */
async function runFullRound(seq: number): Promise<void> {
  const ai = state.ai;
  const full = ai.full;
  if (!full.on || full.seq !== seq) return;
  full.timer = 0;
  if (!ai.enabled || ai.remoteDisabled) {
    stopFullAi('Full IA arrêtée : assistant IA indisponible', true);
    return;
  }
  if (!state.roomId || !state.editor || !canEdit()) {
    stopFullAi('Full IA arrêtée : document fermé ou lecture seule', true);
    return;
  }
  if (ai.launching || ai.testing || ai.busy) {
    full.status = ai.launching || ai.testing ? 'Attente du modèle…' : 'Attente de la génération en cours…';
    renderFullAiUi();
    scheduleFullRound(FULL_AI.waitMs);
    return;
  }
  if (!aiConnected()) {
    full.offline += 1;
    if (full.offline >= FULL_AI.maxFailures) {
      stopFullAi('Full IA arrêtée : serveur IA hors ligne', true);
      return;
    }
    full.status = `Serveur IA hors ligne · nouvel essai dans quelques secondes (${full.offline}/${FULL_AI.maxFailures})…`;
    renderFullAiUi();
    ai.checkedAt = 0;
    void pollAi();
    scheduleFullRound(FULL_AI.retryMs);
    return;
  }
  full.offline = 0;
  if (full.round >= FULL_AI.maxRounds) {
    finishFullAi(`Full IA terminée : limite de ${FULL_AI.maxRounds} tours (${fullBilan()})`);
    return;
  }
  const roomId = state.roomId;
  const docText = state.editor.view.state.doc.toString();
  const title = titleInput.value.trim();
  const goal = full.goal;
  let stage: FullStage;
  let plan: AiPlan;
  let block: FullBlock | null = null;
  let item = '';
  let brief: AtelierSceneBrief | null = null;
  if (full.pending) {
    stage = 'review';
    item = full.pending.item;
    plan = fullReviewPlan(full.pending.text);
  } else if (full.plan.length) {
    stage = 'write';
    item = full.plan[0];
    brief = full.scenes[0] ? atelierSceneBrief(full.scenes[0].id) : null;
    plan = brief ? fullChapterPlan(brief, title, goal) : fullWritePlan(item, docText, title, goal, full.plan.slice(1));
  } else {
    const blocks = fullCandidates(docText);
    if (full.improveLeft > 0 && blocks.length) {
      stage = 'improve';
      block = blocks[full.blockCursor % blocks.length];
      full.blockCursor += 1;
      full.improveLeft -= 1;
      plan = fullEnhancePlan(block);
    } else {
      // Un cycle entier sans aucun changement appliqué : inutile de continuer.
      if (full.cycles > 0 && full.cycleProgress === 0) {
        finishFullAi(`Full IA terminée : aucun changement utile (${fullBilan()})`);
        return;
      }
      // Mode roman : les chapitres de la structure qui ne sont pas encore écrits
      // passent avant toute demande de plan au modèle.
      const queued = atelierNextScenes(FULL_AI.maxPlanSteps);
      if (queued.length) {
        if (full.cycles >= FULL_AI.maxCycles) {
          finishFullAi(`Full IA terminée : limite de ${FULL_AI.maxCycles} plans (${fullBilan()})`);
          return;
        }
        full.cycles += 1;
        full.cycleProgress = 0;
        full.improveLeft = 0;
        full.plan = queued.map((q) => q.title);
        full.scenes = queued.map((q) => ({ id: q.id, title: q.title, heading: q.heading }));
        full.chapter = true;
        full.planTotal = queued.length;
        full.status = `Chapitres de la structure (${queued.length}) : ${queued.map((q) => shortItem(q.title)).join(' · ')}`;
        renderFullAiUi();
        scheduleFullRound(fullPauseMs());
        return;
      }
      if (full.cycles >= FULL_AI.maxCycles) {
        finishFullAi(`Full IA terminée : limite de ${FULL_AI.maxCycles} plans (${fullBilan()})`);
        return;
      }
      stage = 'plan';
      if (!docText.trim() && fullWords(title).length < 2 && fullWords(goal).length < 2) {
        stopFullAi('Full IA arrêtée : écrivez un titre, quelques mots ou un objectif', true);
        return;
      }
      full.improveLeft = 0;
      full.scenes = [];
      full.chapter = false;
      plan = fullPlanPlan(docText, title, goal);
      // Chaque demande de plan compte, qu'il soit suivi d'écritures ou vide.
      full.cycles += 1;
      full.cycleProgress = 0;
    }
  }
  const round = ++full.round;
  const reqId = ++full.reqSeq;
  const abort = new AbortController();
  full.abort = abort;
  full.stage = stage;
  const short = shortItem(item);
  // Position dans le plan en cours (le compteur repart à 1 à chaque nouveau plan).
  const progress = full.planTotal ? ` (${Math.min(full.planTotal - full.plan.length + 1, full.planTotal)}/${full.planTotal})` : '';
  full.status =
    stage === 'plan'
      ? `Tour ${round} · planification…`
      : stage === 'write'
        ? brief
          ? `Tour ${round} · rédaction du chapitre « ${short} »${progress}…`
          : `Tour ${round} · rédaction de « ${short} »${progress}…`
        : stage === 'review'
          ? `Tour ${round} · relecture de « ${short} »…`
          : `Tour ${round} · amélioration d’un passage…`;
  ai.busy = true;
  ai.busyLabel =
    stage === 'plan'
      ? 'Full IA · plan'
      : stage === 'write'
        ? brief
          ? 'Full IA · chapitre'
          : 'Full IA · rédaction'
        : stage === 'review'
          ? 'Full IA · relecture'
          : 'Full IA · amélioration';
  ai.notice = '';
  clearGhostNow();
  startAiTimer();
  renderAiIndicators();
  renderAiResult();
  let raw = '';
  let error = '';
  try {
    const res = await api.aiChat(
      {
        endpoint: aiEndpoint() || null,
        model: aiModel(),
        messages: plan.messages,
        temperature: plan.temperature,
        max_tokens: plan.maxTokens,
      },
      abort.signal,
      aiKey(),
    );
    raw = res.content || '';
  } catch (err) {
    error = (err as Error).message || 'Le serveur IA n’a pas répondu.';
  }
  if (full.abort === abort) full.abort = null;
  if (full.reqSeq === reqId) {
    ai.busy = false;
    ai.busyLabel = '';
    stopAiTimer();
  }
  renderAiIndicators();
  renderAiResult();
  if (!full.on || full.seq !== seq) return;
  if (state.roomId !== roomId || !state.editor || !canEdit()) {
    stopFullAi('Full IA arrêtée : document fermé ou lecture seule', true);
    return;
  }
  const cleaned = error ? '' : cleanModelText(raw, stage === 'plan' ? 'answer' : 'edit');
  // Un échec ou une réponse vide compte pour tous les étages, relecture comprise :
  // une clé API refusée pendant la relecture arrête donc la boucle tout de suite.
  if (!cleaned) {
    full.failures += 1;
    const reason = error || 'le serveur IA a renvoyé une réponse vide';
    if (/clé API/i.test(reason) || full.failures >= FULL_AI.maxFailures) {
      stopFullAi(`Full IA arrêtée : ${reason}`, true);
      return;
    }
    full.stage = '';
    full.status = `Échec (${reason}) · nouvel essai dans quelques secondes…`;
    renderFullAiUi();
    ai.checkedAt = 0;
    void pollAi();
    scheduleFullRound(FULL_AI.retryMs);
    return;
  }
  full.failures = 0;
  full.stage = '';

  if (stage === 'plan') {
    const parsed = parseFullPlan(raw, docText);
    // TERMINE n'est accepté que si la session a déjà produit quelque chose :
    // sinon un petit modèle qui répond TERMINE sur un document vide arrêterait tout.
    const worked = full.planDone > 0 || full.corrected > 0 || full.improved > 0;
    if (parsed.done && worked) {
      finishFullAi(`Full IA terminée : objectif atteint (${fullBilan()})`);
      return;
    }
    // Un titre que le modèle n'a pas su écrire n'est pas reproposé sans fin.
    let items = parsed.items.filter((x) => !full.failed.includes(fullNorm(x)));
    if (!items.length) {
      items = fullFallbackPlan(goal, title, docText, full.failed);
      full.status = 'Plan du modèle inutilisable · plan de secours';
    }
    if (items.length) {
      full.plan = items;
      full.scenes = [];
      full.chapter = false;
      full.planTotal = items.length;
      full.status = `Plan (${items.length} étapes) : ${items.map(shortItem).join(' · ')}`;
      renderFullAiUi();
      scheduleFullRound(fullPauseMs());
      return;
    }
    // Plan de secours déjà écrit dans le document : plus rien de neuf à ajouter.
    if (worked) {
      finishFullAi(`Full IA terminée : objectif atteint (${fullBilan()})`);
      return;
    }
    full.improveLeft = FULL_AI.improveRoundsPerCycle;
    full.status = 'Plan vide · passage à l’amélioration du texte';
    renderFullAiUi();
    scheduleFullRound(fullPauseMs());
    return;
  }

  if (stage === 'write') {
    const view = state.editor.view;
    // Le document a pu changer pendant la génération : on déduplique sur son état actuel.
    const current = view.state.doc.toString();
    const sceneRef = brief ? full.scenes[0] : null;
    full.plan.shift();
    if (sceneRef) full.scenes.shift();
    if (!full.plan.length) full.improveLeft = FULL_AI.improveRoundsPerCycle;
    if (sceneRef) full.chapter = full.scenes.length > 0;
    const nextLabel = full.plan.length ? `prochaine : ${shortItem(full.plan[0])}` : 'plan terminé';
    const body = fullSectionBody(raw, item, current);
    const sectionText = brief ? body : body ? `## ${item}\n\n${body}` : '';
    const addition = sectionText ? cleanFullAddition(sectionText, current, title, FULL_AI.maxSectionChars) : { text: '', skip: 'Section ignorée : réponse inutilisable' };
    if (addition.skip || !addition.text) {
      if (!brief && item) full.failed = [...new Set([...full.failed, fullNorm(item)])];
      full.status = `${addition.skip || 'Section ignorée'} (${short}) · ${nextLabel}`;
      renderFullAiUi();
      scheduleFullRound(fullPauseMs());
      return;
    }
    if (brief && sceneRef) {
      // Chapitre du plan roman : le texte va sous son titre « ## … » dans le manuscrit.
      const heading = atelierEnsureHeading(sceneRef.id);
      if (heading && fullInsertUnderHeading(heading, addition.text)) {
        full.planDone += 1;
        full.cycleProgress += 1;
        full.pending = { item, text: addition.text };
        full.status = `Chapitre « ${short} » ajouté (+${fullWords(addition.text).length} mots) · relecture…`;
      } else {
        full.status = `Chapitre ignoré (titre introuvable) (${short}) · ${nextLabel}`;
      }
      renderFullAiUi();
      scheduleFullRound(fullPauseMs());
      return;
    }
    const sep = !current.trim() ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
    view.dispatch({ changes: { from: current.length, to: current.length, insert: sep + addition.text } });
    full.planDone += 1;
    full.cycleProgress += 1;
    full.pending = { item, text: addition.text };
    full.status = `Section « ${short} » ajoutée (+${fullWords(addition.text).length} mots) · relecture…`;
    renderFullAiUi();
    scheduleFullRound(fullPauseMs());
    return;
  }

  if (stage === 'review') {
    const pending = full.pending;
    full.pending = null;
    let outcome = 'Relecture : rien à corriger';
    const fixed = cleanModelText(raw, 'edit').trim();
    const nothing = /^(ok|ok\.|ok !|rien à corriger|aucune correction|ras)\b/i.test(fixed);
    if (pending && fixed && !nothing && hasMeaningfulChange(pending.text, fixed)) {
      const ratio = fixed.length / Math.max(1, pending.text.length);
      const beforeWords = fullWords(pending.text).length;
      const afterWords = fullWords(fixed).length;
      const structureSame = fullSameHeadings(pending.text, fixed) && fullParaCount(pending.text) === fullParaCount(fixed);
      const sizeOk = ratio >= 0.82 && ratio <= 1.2 && (beforeWords === 0 || (afterWords >= beforeWords * 0.85 && afterWords <= beforeWords * 1.15));
      const view = state.editor.view;
      const current = view.state.doc.toString();
      const at = current.indexOf(pending.text);
      if (structureSame && sizeOk && at >= 0 && current.indexOf(pending.text, at + 1) === -1) {
        view.dispatch({ changes: { from: at, to: at + pending.text.length, insert: fixed } });
        full.corrected += 1;
        full.cycleProgress += 1;
        outcome = 'Relecture : passage corrigé';
      } else {
        outcome = 'Relecture : correction ignorée';
      }
    }
    full.status = `${outcome} · ${full.plan.length ? `prochaine section : ${shortItem(full.plan[0])}` : full.improveLeft > 0 ? 'amélioration…' : 'nouveau plan…'}`;
    renderFullAiUi();
    scheduleFullRound(fullPauseMs());
    return;
  }

  // Étape amélioration : un passage existant est réécrit, à longueur presque égale.
  let outcome = 'Passage inchangé';
  if (block) {
    const after = restoreMarkdown(block.text, cleaned).trim();
    const beforeWords = fullWords(block.text).length;
    const afterWords = fullWords(after).length;
    const ratio = after.length / Math.max(1, block.text.length);
    if (!after || !hasMeaningfulChange(block.text, after)) {
      outcome = 'Passage inchangé';
    } else if (afterWords < Math.max(4, Math.floor(beforeWords * 0.8))) {
      outcome = 'Passage ignoré (réponse trop courte)';
    } else if (afterWords > Math.max(beforeWords + 6, Math.ceil(beforeWords * 1.35))) {
      outcome = 'Passage ignoré (réponse trop longue)';
    } else if (ratio > 1.4 || ratio < 0.72) {
      outcome = 'Passage ignoré (longueur trop différente)';
    } else if (/^#{1,6}\s/m.test(after) && !/^#{1,6}\s/m.test(block.text)) {
      outcome = 'Passage ignoré (titre ajouté)';
    } else if (applyFullReplace(block.from, block.to, block.text, after)) {
      full.improved += 1;
      full.cycleProgress += 1;
      outcome = `Passage amélioré (${afterWords} mots)`;
    } else {
      outcome = 'Passage modifié entre-temps : ignoré';
    }
  }
  full.status = `${outcome} · ${full.improveLeft > 0 ? 'autre passage…' : 'nouveau plan…'}`;
  renderFullAiUi();
  scheduleFullRound(fullPauseMs());
}

function handleAiAction(action: string) {
  if (action === 'connect') void connectAi();
  else if (action === 'test') {
    if (!modalEl.classList.contains('hidden')) closeModal();
    openAiTab();
    void runAiConnectionTest();
  } else if (action === 'ask') void runAiAsk();
  else if (action === 'toggle') toggleAiEnabled();
  else if (action === 'settings') openSettings();
  else if (action === 'scan-folder') void scanAiFolder();
  else if (action === 'stop-model') void stopAiModel();
  else if (action === 'full-toggle') toggleFullAi();
  else if (action === 'retry') void checkAiNow();
}

function bindAiPanel() {
  sidePanelEl.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest(
      '[data-ai-action],[data-ai-task],[data-ai-result],[data-ai-proposal]',
    ) as HTMLElement | null;
    if (!target || !sidePanelEl.contains(target)) return;
    if (target.dataset.aiAction) {
      handleAiAction(target.dataset.aiAction);
      return;
    }
    if (target.dataset.aiTask) {
      const taskId = target.dataset.aiTask as AiTaskId;
      const lang = (document.getElementById('ai-lang') as HTMLSelectElement | null)?.value;
      void runAiTask(taskId, taskId === 'translate' ? lang : undefined);
      return;
    }
    if (target.dataset.aiResult) {
      handleAiResultAction(target.dataset.aiResult);
      return;
    }
    if (target.dataset.aiProposal) handleProposalAction(target.dataset.aiProposal);
  });

  sidePanelEl.addEventListener('change', handleSettingsChange);
  sidePanelEl.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement;
    if (target.id === 'ai-full-goal') {
      state.ai.full.goal = target.value.slice(0, 300);
      localStorage.setItem('plume:ai:fullGoal', state.ai.full.goal);
    }
  });

  sidePanelEl.addEventListener('keydown', (event) => {
    const el = event.target as HTMLElement;
    if (event.key !== 'Enter') return;
    if (el.id === 'ai-ask') {
      event.preventDefault();
      void runAiAsk();
    } else if (el.id === 'ai-full-goal') {
      event.preventDefault();
      if (!state.ai.full.on) toggleFullAi();
    }
  });

  // Modale Réglages : le contenu est recréé à chaque ouverture, les écouteurs restent sur #modal.
  modalEl.addEventListener('click', (event) => {
    if (event.target === modalEl) return;
    const target = (event.target as HTMLElement).closest('[data-ai-action]') as HTMLElement | null;
    if (target?.dataset.aiAction) handleAiAction(target.dataset.aiAction);
  });
  modalEl.addEventListener('change', handleSettingsChange);
  modalEl.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement;
    if (target.id === 'set-creativity') setAiPref('creativity', Number(target.value));
    else if (target.dataset.aiPref === 'custom') setAiPref('custom', target.value);
    else if (target.dataset.aiPref === 'key') {
      state.ai.apiKey = target.value.trim();
      saveAiKey();
    } else if (target.dataset.aiPref === 'folder') setAiPref('folder', target.value);
  });
  modalEl.addEventListener('keydown', (event) => {
    const el = event.target as HTMLElement;
    if (event.key === 'Enter' && el.id === 'ai-endpoint') {
      event.preventDefault();
      void connectAi();
    } else if (event.key === 'Enter' && el.id === 'ai-key') {
      event.preventDefault();
      void connectAi();
    } else if (event.key === 'Enter' && el.id === 'ai-folder') {
      event.preventDefault();
      void scanAiFolder();
    }
  });

  $('#ai-proposal').addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest('[data-ai-proposal]') as HTMLElement | null;
    if (target?.dataset.aiProposal) handleProposalAction(target.dataset.aiProposal);
  });

  document.addEventListener('focusout', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.matches?.('select.ai-model-picker')) {
      window.setTimeout(() => syncAiModelPickers(), 0);
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void pollAi();
  });

  // Pendant la Full IA, l'indicateur du haut sert de bouton d'arrêt direct.
  $('#ai-status').addEventListener('click', () => {
    if (state.ai.full.on) {
      stopFullAi();
      return;
    }
    openAiTab();
  });
  window.setInterval(() => {
    void pollAi();
  }, 20000);
}

// ---------------------------------------------------------------------------
// Atelier du roman : liens avec l'éditeur et l'assistant IA
// ---------------------------------------------------------------------------

type DocHeadingRange = { start: number; lineEnd: number; sectionEnd: number };

/** Repère un titre Markdown par son texte (sans accents ni majuscules) et la fin de sa section. */
function findDocHeadingRange(docText: string, heading: string): DocHeadingRange | null {
  const want = heading
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!want) return null;
  const marks: { level: number; text: string; start: number; lineEnd: number }[] = [];
  let offset = 0;
  for (const line of docText.split('\n')) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) {
      marks.push({
        level: m[1].length,
        text: m[2].replace(/[*_`~]/g, '').trim(),
        start: offset,
        lineEnd: offset + line.length,
      });
    }
    offset += line.length + 1;
  }
  const clean = (v: string) =>
    v
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  for (let i = 0; i < marks.length; i += 1) {
    const h = marks[i];
    if (clean(h.text) !== want) continue;
    let sectionEnd = docText.length;
    for (let j = i + 1; j < marks.length; j += 1) {
      if (marks[j].level <= h.level) {
        sectionEnd = marks[j].start;
        break;
      }
    }
    return { start: h.start, lineEnd: h.lineEnd, sectionEnd };
  }
  return null;
}

function jumpToHeading(heading: string): boolean {
  const editor = state.editor;
  if (!editor) return false;
  const docText = editor.view.state.doc.toString();
  const range = findDocHeadingRange(docText, heading);
  if (!range) return false;
  let pos = Math.min(range.lineEnd, docText.length);
  while (pos < docText.length && docText[pos] === '\n' && pos - range.lineEnd < 2) pos += 1;
  editor.view.dispatch({
    selection: { anchor: pos },
    effects: EditorView.scrollIntoView(pos, { y: 'center' }),
  });
  editor.view.focus();
  return true;
}

/** Ajoute un titre de chapitre « ## … » à la fin du manuscrit. */
function appendHeading(heading: string): void {
  const editor = state.editor;
  if (!editor || !canEdit()) return;
  const view = editor.view;
  const cur = view.state.doc.toString();
  const prefix = !cur.trim() ? '' : cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n';
  view.dispatch({ changes: { from: cur.length, to: cur.length, insert: `${prefix}## ${heading}\n\n` } });
}

/** Insère un texte à la fin de la section qui suit ce titre. */
function insertUnderHeading(heading: string, text: string): boolean {
  const editor = state.editor;
  if (!editor || !canEdit() || !text.trim()) return false;
  const view = editor.view;
  const docText = view.state.doc.toString();
  const range = findDocHeadingRange(docText, heading);
  if (!range) return false;
  let start = range.sectionEnd;
  while (start > range.lineEnd && /\s/.test(docText[start - 1])) start -= 1;
  view.dispatch({ changes: { from: start, to: start, insert: `\n\n${text.trim()}` } });
  return true;
}

/** Version interne utilisée par la Full IA pour écrire un chapitre sous son titre. */
function fullInsertUnderHeading(heading: string, text: string): boolean {
  return insertUnderHeading(heading, text);
}

async function atelierAiComplete(
  messages: AiChatMessage[],
  opts: { temperature: number; maxTokens: number; label: string },
): Promise<string> {
  const ai = state.ai;
  if (!aiConnected()) {
    ai.checkedAt = 0;
    void pollAi();
    throw new Error(ai.status?.error || ai.statusError || 'Aucun modèle IA disponible.');
  }
  const local = !aiEndpoint() || aiIsLocalEndpoint(aiEndpoint());
  const maxTokens = local ? Math.min(opts.maxTokens, 640) : Math.min(opts.maxTokens, 1400);
  ai.busy = true;
  ai.busyLabel = opts.label;
  startAiTimer();
  renderAiIndicators();
  try {
    const res = await api.aiChat(
      {
        endpoint: aiEndpoint() || null,
        model: aiModel(),
        messages,
        temperature: opts.temperature,
        max_tokens: maxTokens,
      },
      undefined,
      aiKey(),
    );
    const text = res.content || '';
    if (!text.trim()) throw new Error('Le serveur IA a renvoyé une réponse vide.');
    return text;
  } finally {
    ai.busy = false;
    ai.busyLabel = '';
    stopAiTimer();
    renderAiIndicators();
    renderAiResult();
    scheduleAiAuto();
  }
}

/** Pont entre l'atelier et l'éditeur : texte, titres, IA, modale, notifications. */
function atelierHost(): AtelierHost {
  return {
    docRef: () => state.doc,
    docText: () => currentText(),
    editable: () => canEdit(),
    appendHeading,
    insertUnderHeading,
    jumpToHeading,
    roomTitle: () => titleInput.value.trim(),
    aiReady: () => aiConnected(),
    aiBusyElsewhere: () => state.ai.full.on || state.ai.busy || state.ai.testing || Boolean(state.ai.launching),
    aiIsLocal: () => {
      const ep = aiEndpoint();
      return !ep || aiIsLocalEndpoint(ep);
    },
    aiComplete: atelierAiComplete,
    snapshot: async (label: string) => {
      if (!state.roomId) return;
      await api.snapshot(state.roomId, label, storedKey(state.roomId));
      void refreshHistory();
      void refreshRooms(true);
    },
    toast: (message, kind) => toast(message, kind),
    openModal: (html) => openModal(html),
    closeModal: () => closeModal(),
  };
}

// ---------------------------------------------------------------------------
// Chrome (boutons fixes)
// ---------------------------------------------------------------------------

function bindChrome() {
  $('#new-room').addEventListener('click', () => void createRoom());
  $('#atelier-btn').addEventListener('click', () => {
    if (state.roomId) toggleAtelier();
  });
  $('#roman-btn').addEventListener('click', () => {
    const on = !app.classList.contains('style-roman');
    applyRomanStyle(on);
    toast(on ? 'Style roman activé' : 'Style roman désactivé');
  });
  $('#share-btn').addEventListener('click', openShare);
  $('#palette-btn').addEventListener('click', openPalette);
  $('#preview-btn').addEventListener('click', togglePreview);
  $('#focus-btn').addEventListener('click', toggleFocus);
  $('#theme-btn').addEventListener('click', toggleTheme);
  $('#settings-btn').addEventListener('click', openSettings);
  $('#menu-btn').addEventListener('click', () => app.classList.toggle('sidebar-open'));
  $('#sidebar-close').addEventListener('click', () => app.classList.remove('sidebar-open'));
  $('#scrim').addEventListener('click', () => app.classList.remove('sidebar-open'));

  $<HTMLInputElement>('#room-search').addEventListener('input', (event) => {
    state.searchTerm = (event.target as HTMLInputElement).value;
    renderRooms();
  });

  document.querySelectorAll<HTMLElement>('#side-tabs button').forEach((button) => {
    button.addEventListener('click', () => selectTab(button.dataset.tab as Tab));
  });

  rolePill.addEventListener('click', openShare);

  titleInput.addEventListener('input', () => {
    window.clearTimeout(state.timers.rename);
    state.timers.rename = window.setTimeout(async () => {
      if (!state.roomId || !canEdit()) return;
      try {
        const info = await api.rename(state.roomId, titleInput.value, storedKey(state.roomId));
        if (state.room) state.room.room = info.room;
        document.title = `${info.room.title} — Plume`;
        await refreshRooms(true);
      } catch {
        /* ignore */
      }
    }, 600);
  });

  nameInput.addEventListener('change', () => {
    const name = nameInput.value.trim().slice(0, 24) || identity.name;
    identity.name = name;
    localStorage.setItem('plume:name', name);
    state.awareness?.setLocalStateField('user', { name, color: identity.color });
    renderIdentity();
    renderPresence();
    renderChatMessages();
    toast(`Vous êtes ${name}`);
  });

  meAvatar.addEventListener('click', () => {
    const index = COLORS.indexOf(identity.color);
    identity.color = COLORS[(index + 1) % COLORS.length];
    localStorage.setItem('plume:color', identity.color);
    state.awareness?.setLocalStateField('user', { name: identity.name, color: identity.color });
    renderIdentity();
    renderPresence();
  });

  window.addEventListener('popstate', () => {
    const id = new URLSearchParams(location.search).get('r');
    if (id) void openRoom(id, { push: false });
  });

  window.addEventListener('pagehide', () => {
    atelierFlush();
    saveLastSeen();
  });
  window.addEventListener('beforeunload', () => {
    atelierFlush();
    saveLastSeen();
  });
  window.addEventListener('online', () => {
    renderStatus();
    void pollAi();
  });
  window.addEventListener('offline', () => renderStatus());

  window.setInterval(() => {
    void refreshRooms(true);
  }, 12000);
}

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------

async function boot() {
  const storedTheme = localStorage.getItem('plume:theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(storedTheme === 'light' || storedTheme === 'dark' ? storedTheme : prefersDark ? 'dark' : 'light');
  applyRomanStyle(localStorage.getItem('plume:roman') === '1');
  renderIdentity();
  bindChrome();
  bindAiPanel();
  renderStatus('connecting');
  void pollAi();

  await refreshRooms(true);
  const params = new URLSearchParams(location.search);
  const fromLink = Boolean(params.get('r'));
  const wanted = params.get('r') || localStorage.getItem('plume:lastRoom') || state.rooms[0]?.room.id || null;

  if (!wanted) {
    try {
      await createAndOpenRoom();
    } catch (err) {
      toast(`Serveur indisponible : ${(err as Error).message}`, 'error');
    }
    return;
  }

  try {
    const opened = await openRoom(wanted, { replace: true });
    if (opened || fromLink) return;
    // Salle mémorisée absente de ce serveur (données réinitialisées…) : on en crée une.
    await createAndOpenRoom();
  } catch (err) {
    toast(`Impossible d'ouvrir la salle : ${(err as Error).message}`, 'error');
  }
}

/** Crée une salle, garde sa clé d'édition dans ce navigateur et l'ouvre. */
async function createAndOpenRoom() {
  const created = await api.create();
  storeKey(created.room.id, created.key);
  await refreshRooms(true);
  await openRoom(created.room.id, { replace: true, key: created.key });
}

void boot();
