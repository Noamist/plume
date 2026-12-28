import * as Y from 'yjs';
import type { AiChatMessage } from './api';
import { escapeHtml } from './util';

// ---------------------------------------------------------------------------
// L'atelier du roman : fiches de personnages, structure narrative, univers.
// Les données vivent dans le document Yjs de la salle (maps « atelier:* ») :
// elles sont synchronisées entre les participants et enregistrées par le serveur.
// ---------------------------------------------------------------------------

type AiComplete = (
  messages: AiChatMessage[],
  opts: { temperature: number; maxTokens: number; label: string },
) => Promise<string>;

export type AtelierHost = {
  /** Document Yjs de la salle ouverte (null si aucune salle). */
  docRef: () => Y.Doc | null;
  /** Texte actuel du manuscrit. */
  docText: () => string;
  /** Vrai si l'utilisateur peut modifier le document. */
  editable: () => boolean;
  /** Ajoute un titre de chapitre « ## … » à la fin du manuscrit. */
  appendHeading: (heading: string) => void;
  /** Insère un texte à la fin de la section qui suit ce titre. */
  insertUnderHeading: (heading: string, text: string) => boolean;
  /** Place le curseur sur ce titre dans l'éditeur. */
  jumpToHeading: (heading: string) => boolean;
  /** Titre de la salle (utilisé comme titre du roman par défaut). */
  roomTitle: () => string;
  aiReady: () => boolean;
  aiBusyElsewhere: () => boolean;
  aiIsLocal: () => boolean;
  aiComplete: AiComplete;
  snapshot: (label: string) => Promise<void>;
  toast: (message: string, kind?: 'info' | 'error') => void;
  openModal: (html: string) => void;
  closeModal: () => void;
};

export type CharFieldKey =
  | 'name'
  | 'role'
  | 'aka'
  | 'age'
  | 'job'
  | 'appearance'
  | 'presence'
  | 'traits'
  | 'want'
  | 'need'
  | 'wound'
  | 'fear'
  | 'flaw'
  | 'values'
  | 'backstory'
  | 'turning'
  | 'secret'
  | 'arcStart'
  | 'arcMid'
  | 'arcEnd'
  | 'voice'
  | 'notes';

export type CharField = { key: CharFieldKey; label: string; ai: string; hint: string; big?: boolean };

const F = (key: CharFieldKey, label: string, ai: string, hint: string, big = false): CharField => ({ key, label, ai, hint, big });

/** Schéma de fiche personnage : les rubriques qui font un personnage profond. */
export const CHAR_GROUPS: { title: string; fields: CharField[] }[] = [
  {
    title: 'Apparence',
    fields: [
      F('appearance', 'Description physique', 'Apparence', 'Visage, silhouette, regard, signes particuliers…', true),
      F('presence', 'Allure et tenue', 'Allure', 'Style vestimentaire, posture, objets toujours sur soi…', true),
    ],
  },
  {
    title: 'Moteur intérieur',
    fields: [
      F('traits', 'Traits de caractère', 'Traits', 'Qualités, défauts, contradictions…'),
      F('want', 'Désir (objectif conscient)', 'Désir', 'Ce que le personnage poursuit et veut obtenir', true),
      F('need', 'Besoin profond', 'Besoin', 'Ce dont il a vraiment besoin, même s’il l’ignore', true),
      F('wound', 'Blessure', 'Blessure', 'L’événement du passé qui l’a marqué', true),
      F('fear', 'Peur', 'Peur', 'Ce qu’il redoute le plus'),
      F('flaw', 'Faille', 'Faille', 'Le défaut qui le fait échouer ou se tromper', true),
      F('values', 'Valeurs', 'Valeurs', 'Ce qui compte pour lui, ses limites morales'),
    ],
  },
  {
    title: 'Histoire',
    fields: [
      F('backstory', 'Histoire personnelle', 'Histoire', 'Origines, étapes clés, situation au début du récit', true),
      F('turning', 'Moment charnière', 'Tournant', 'Le tournant qui le transforme', true),
      F('secret', 'Secret', 'Secret', 'Ce qu’il cache aux autres (et pourquoi)', true),
    ],
  },
  {
    title: 'Arc du personnage',
    fields: [
      F('arcStart', 'Début', 'Arc début', 'Qui est-il au début ? Que veut-il ?', true),
      F('arcMid', 'Milieu', 'Arc milieu', 'Ce qui vacille, ce qu’il comprend', true),
      F('arcEnd', 'Fin', 'Arc fin', 'Qui est-il devenu ? Quel est le prix du changement ?', true),
    ],
  },
  {
    title: 'Voix et notes',
    fields: [
      F('voice', 'Voix', 'Voix', 'Débit, vocabulaire, tics de langage, phrases types', true),
      F('notes', 'Notes libres', 'Notes', 'Idées, scènes, questions à trancher…', true),
    ],
  },
];

const IDENTITY_KEYS: CharFieldKey[] = ['aka', 'age', 'job'];
const ALL_FIELDS: CharField[] = CHAR_GROUPS.flatMap((g) => g.fields);
/** Tous les champs texte d'une fiche (identité + rubriques des groupes). */
const CHAR_TEXT_KEYS: CharFieldKey[] = ['name', 'role', ...IDENTITY_KEYS, ...ALL_FIELDS.map((f) => f.key)];
const FIELD_BY_KEY = new Map<CharFieldKey, CharField>(ALL_FIELDS.map((f) => [f.key, f]));

const IDENTITIES: { key: CharFieldKey; label: string; hint: string }[] = [
  { key: 'aka', label: 'Surnom', hint: 'Alias ou surnom' },
  { key: 'age', label: 'Âge', hint: 'Âge ou tranche d’âge' },
  { key: 'job', label: 'Métier / statut', hint: 'Profession, fonction, origine' },
];

const ROLES = ['Protagoniste', 'Antagoniste', 'Secondaire', 'Mentor', 'Allié', 'Rival', 'Amour', 'Mystère'];

/** Champs qui comptent pour la profondeur d'une fiche. */
const DEPTH_FIELDS: { key: CharFieldKey; label: string }[] = [
  { key: 'appearance', label: 'Apparence' },
  { key: 'traits', label: 'Traits' },
  { key: 'want', label: 'Désir' },
  { key: 'need', label: 'Besoin' },
  { key: 'wound', label: 'Blessure' },
  { key: 'fear', label: 'Peur' },
  { key: 'flaw', label: 'Faille' },
  { key: 'backstory', label: 'Histoire' },
  { key: 'secret', label: 'Secret' },
  { key: 'arcStart', label: 'Arc début' },
  { key: 'arcMid', label: 'Arc milieu' },
  { key: 'arcEnd', label: 'Arc fin' },
  { key: 'voice', label: 'Voix' },
];
const DEPTH_TOTAL = DEPTH_FIELDS.length + 2; // + image + relations

export type Relation = { id: string; label: string };

export type Character = {
  id: string;
  relations: Relation[];
  created: number;
  updated: number;
} & { [K in CharFieldKey]: string };

export type SceneStatus = 'idea' | 'draft' | 'done';

type Beat = { id: string; title: string };
type Act = { id: string; title: string; beats: Beat[] };
type Scene = {
  id: string;
  beatId: string;
  title: string;
  synopsis: string;
  pov: string;
  chars: string[];
  status: SceneStatus;
  target: string;
  heading: string;
};
type Story = {
  premise: string;
  genre: string;
  tone: string;
  theme: string;
  goalWords: string;
  schema: string;
  acts: Act[];
  scenes: Scene[];
};

type WorldCard = {
  id: string;
  name: string;
  type: string;
  description: string;
  details: string;
  link: string;
  created: number;
  updated: number;
};

const WORLD_TYPES = ['Lieu', 'Objet', 'Organisation', 'Peuple ou espèce', 'Magie ou lore', 'Événement', 'Autre'];

type SchemaDef = { id: string; name: string; acts: { title: string; beats: string[] }[] };

const SCHEMAS: SchemaDef[] = [
  {
    id: 'three-act',
    name: 'Trois actes',
    acts: [
      { title: 'Acte I — Mise en place', beats: ['Exposition', 'Élément déclencheur', 'Premier obstacle'] },
      { title: 'Acte II — Confrontation', beats: ['Développement', 'Point médian', 'Fausse victoire ou défaite'] },
      { title: 'Acte III — Résolution', beats: ['Climax', 'Chute', 'Dénouement'] },
    ],
  },
  {
    id: 'hero',
    name: 'Voyage du héros',
    acts: [
      { title: 'Acte I — Le départ', beats: ['Monde ordinaire', 'Appel de l’aventure', 'Refus de l’appel', 'Rencontre du mentor', 'Passage de la porte'] },
      { title: 'Acte II — L’initiation', beats: ['Épreuves et alliés', 'Approche de la caverne', 'Épreuve suprême', 'Récompense'] },
      { title: 'Acte III — Le retour', beats: ['Chemin du retour', 'Résurrection', 'Retour avec l’élixir'] },
    ],
  },
  {
    id: 'save-cat',
    name: 'Save the Cat (15 temps forts)',
    acts: [
      { title: 'Acte I — Le début', beats: ['Image d’ouverture', 'Thème exposé', 'Mise en place', 'Catalyseur', 'Débat'] },
      {
        title: 'Acte II — La confrontation',
        beats: ['Bascule dans le nouveau monde', 'Sous-intrigues', 'Moments de détente', 'Point médian', 'Les ennuis s’accumulent', 'Tout est perdu', 'Nuit noire de l’âme'],
      },
      { title: 'Acte III — La résolution', beats: ['Finale', 'Image finale'] },
    ],
  },
  {
    id: 'freytag',
    name: 'Pyramide de Freytag',
    acts: [{ title: 'Le récit', beats: ['Exposition', 'Incident déclencheur', 'Progression', 'Point culminant', 'Chute et dénouement'] }],
  },
  { id: 'custom', name: 'Personnalisé', acts: [{ title: 'Partie 1', beats: [] }] },
];

export type AtelierSceneBrief = {
  id: string;
  title: string;
  heading: string;
  synopsis: string;
  pov: string;
  povId: string;
  charIds: string[];
  charsText: string;
  beat: string;
  act: string;
  target: number;
  words: number;
};

// ---------------------------------------------------------------------------
// État du module
// ---------------------------------------------------------------------------

const ORIGIN = 'atelier';

type AtlTab = 'persos' | 'structure' | 'univers';
type ImgTarget = { kind: 'char' | 'world'; id: string };

let host: AtelierHost | null = null;
let doc: Y.Doc | null = null;
let charsMap: Y.Map<string> | null = null;
let storyMap: Y.Map<string> | null = null;
let worldMap: Y.Map<string> | null = null;
let imgsMap: Y.Map<string> | null = null;
let listenersBound = false;

const chars = new Map<string, Character>();
const worlds = new Map<string, WorldCard>();
const imgs = new Map<string, string>();
let story: Story = emptyStory();

let opened = false;
let atlTab: AtlTab = 'persos';
let selChar = '';
let selWorld = '';
let selScene = '';
let charFilter = '';
let schemaChoice = '';
let aiBusy = '';
let pendingImg: ImgTarget | null = null;
let renderTimer = 0;
let docTimer = 0;
/** Vrai dès que l'atelier a été ouvert dans cette salle (suit alors les mots du jour). */
let tracking = false;
/** Change à chaque salle : les réponses IA d'une ancienne salle sont ignorées. */
let session = 0;

const pendingCharWrites = new Set<string>();
const pendingStoryWrites = new Set<string>();
const pendingWorldWrites = new Set<string>();
let pendingTimer = 0;

let today = { key: '', words: 0 };
let lastDocWords = -1;

function emptyStory(): Story {
  return { premise: '', genre: '', tone: '', theme: '', goalWords: '', schema: '', acts: [], scenes: [] };
}

function uid(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function normText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

function fmtNum(n: number): string {
  return Math.round(n).toLocaleString('fr-FR');
}

function short(value: string, max: number): string {
  const v = (value || '').trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

function paletteColor(id: string): string {
  const palette = ['#7c5cff', '#22c55e', '#f59e0b', '#ec4899', '#06b6d4', '#ef4444', '#14b8a6', '#a3e635'];
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}

function emptyChar(id: string): Character {
  const base = {
    id,
    relations: [] as Relation[],
    created: Date.now(),
    updated: Date.now(),
  } as Character;
  for (const k of CHAR_TEXT_KEYS) base[k] = '';
  return base;
}

function normalizeChar(raw: Partial<Character> & { id: string }): Character {
  const base = emptyChar(raw.id);
  Object.assign(base, raw);
  base.relations = Array.isArray(raw.relations) ? raw.relations.filter((r) => r && typeof r.id === 'string') : [];
  for (const k of CHAR_TEXT_KEYS) base[k] = typeof (raw as any)[k] === 'string' ? (raw as any)[k] : '';
  return base;
}

// ---------------------------------------------------------------------------
// Chargement des données Yjs
// ---------------------------------------------------------------------------

function reloadChars(): void {
  chars.clear();
  if (!charsMap) return;
  for (const [id, raw] of charsMap.entries()) {
    try {
      const parsed = JSON.parse(raw) as Partial<Character>;
      if (parsed && typeof parsed === 'object') chars.set(id, normalizeChar({ ...parsed, id: parsed.id || id }));
    } catch {
      /* entrée illisible : ignorée */
    }
  }
}

function reloadStory(): void {
  story = emptyStory();
  if (!storyMap) return;
  const s = (key: string) => {
    const v = storyMap!.get(key);
    return typeof v === 'string' ? v : '';
  };
  story.premise = s('premise');
  story.genre = s('genre');
  story.tone = s('tone');
  story.theme = s('theme');
  story.goalWords = s('goalWords');
  story.schema = s('schema');
  try {
    const acts = JSON.parse(s('acts') || '[]');
    if (Array.isArray(acts)) story.acts = acts.filter((a: any) => a && typeof a.id === 'string');
  } catch {
    /* ignore */
  }
  try {
    const scenes = JSON.parse(s('scenes') || '[]');
    if (Array.isArray(scenes)) {
      story.scenes = scenes
        .filter((sc: any) => sc && typeof sc.id === 'string')
        .map((sc: any) => ({
          id: String(sc.id),
          beatId: String(sc.beatId || ''),
          title: String(sc.title || ''),
          synopsis: String(sc.synopsis || ''),
          pov: String(sc.pov || ''),
          chars: Array.isArray(sc.chars) ? sc.chars.map(String) : [],
          status: sc.status === 'draft' || sc.status === 'done' ? sc.status : 'idea',
          target: String(sc.target ?? ''),
          heading: String(sc.heading || ''),
        }));
    }
  } catch {
    /* ignore */
  }
}

function reloadWorld(): void {
  worlds.clear();
  if (!worldMap) return;
  for (const [id, raw] of worldMap.entries()) {
    try {
      const parsed = JSON.parse(raw) as Partial<WorldCard>;
      if (parsed && typeof parsed === 'object') {
        worlds.set(id, {
          id,
          name: String(parsed.name || ''),
          type: String(parsed.type || 'Lieu'),
          description: String(parsed.description || ''),
          details: String(parsed.details || ''),
          link: String(parsed.link || ''),
          created: Number(parsed.created) || Date.now(),
          updated: Number(parsed.updated) || Date.now(),
        });
      }
    } catch {
      /* ignore */
    }
  }
}

// Seules des images bitmap en data URL sont acceptées (une valeur forgée dans le
// document partagé ne doit jamais devenir un « src » actif).
const IMG_DATA_RE = /^data:image\/(?:webp|png|jpeg|jpg);base64,[A-Za-z0-9+/]+={0,2}$/;

function safeImg(value: unknown): string {
  return typeof value === 'string' && value.length <= 900000 && IMG_DATA_RE.test(value) ? value : '';
}

function reloadImgs(): void {
  imgs.clear();
  if (!imgsMap) return;
  for (const [key, value] of imgsMap.entries()) {
    const safe = safeImg(value);
    if (safe) imgs.set(key, safe);
  }
}

// ---------------------------------------------------------------------------
// Écritures (lot différé pour ne pas saturer Yjs à chaque frappe)
// ---------------------------------------------------------------------------

function writeCharsNow(ids: Iterable<string>): void {
  if (!doc || !charsMap) return;
  const list = [...ids];
  if (!list.length) return;
  doc.transact(() => {
    for (const id of list) {
      const c = chars.get(id);
      if (c) charsMap!.set(id, JSON.stringify(c));
    }
  }, ORIGIN);
}

function writeStoryNow(keys: Iterable<string>): void {
  if (!doc || !storyMap) return;
  const list = [...keys];
  if (!list.length) return;
  doc.transact(() => {
    for (const key of list) {
      if (key === 'acts') storyMap!.set('acts', JSON.stringify(story.acts));
      else if (key === 'scenes') storyMap!.set('scenes', JSON.stringify(story.scenes));
      else storyMap!.set(key, (story as any)[key] ?? '');
    }
  }, ORIGIN);
}

function writeWorldNow(ids: Iterable<string>): void {
  if (!doc || !worldMap) return;
  const list = [...ids];
  if (!list.length) return;
  doc.transact(() => {
    for (const id of list) {
      const w = worlds.get(id);
      if (w) worldMap!.set(id, JSON.stringify(w));
    }
  }, ORIGIN);
}

function flushAllPending(): void {
  window.clearTimeout(pendingTimer);
  pendingTimer = 0;
  if (pendingCharWrites.size) {
    const ids = [...pendingCharWrites];
    pendingCharWrites.clear();
    writeCharsNow(ids);
  }
  if (pendingStoryWrites.size) {
    const keys = [...pendingStoryWrites];
    pendingStoryWrites.clear();
    writeStoryNow(keys);
  }
  if (pendingWorldWrites.size) {
    const ids = [...pendingWorldWrites];
    pendingWorldWrites.clear();
    writeWorldNow(ids);
  }
}

function scheduleFlush(): void {
  window.clearTimeout(pendingTimer);
  pendingTimer = window.setTimeout(flushAllPending, 320);
}

function queueCharWrite(id: string): void {
  pendingCharWrites.add(id);
  scheduleFlush();
}

function queueStoryWrite(key: string): void {
  pendingStoryWrites.add(key);
  scheduleFlush();
}

function queueWorldWrite(id: string): void {
  pendingWorldWrites.add(id);
  scheduleFlush();
}

/** Écriture immédiate d'un personnage (création, suppression, relation, IA). */
function commitChar(id: string): void {
  pendingCharWrites.delete(id);
  writeCharsNow([id]);
}

function commitStory(...keys: string[]): void {
  for (const k of keys) pendingStoryWrites.delete(k);
  writeStoryNow(keys);
}

function commitWorld(id: string): void {
  pendingWorldWrites.delete(id);
  writeWorldNow([id]);
}

// ---------------------------------------------------------------------------
// Suivi des mots du jour
// ---------------------------------------------------------------------------

function dayStamp(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function loadToday(): void {
  const key = `${doc?.guid || 'plume'}:${dayStamp()}`;
  if (today.key === key) return;
  let words = 0;
  try {
    words = Number(localStorage.getItem(`plume:atelier:words:${key}`)) || 0;
  } catch {
    words = 0;
  }
  today = { key, words };
}

function trackWords(): void {
  if (!doc || !host) return;
  loadToday();
  const words = countWords(host.docText());
  if (lastDocWords < 0) {
    lastDocWords = words;
    return;
  }
  if (words > lastDocWords) {
    today.words += words - lastDocWords;
    try {
      localStorage.setItem(`plume:atelier:words:${today.key}`, String(today.words));
    } catch {
      /* quota */
    }
  }
  lastDocWords = words;
}

// ---------------------------------------------------------------------------
// Analyse du manuscrit : mots par chapitre (en une passe)
// ---------------------------------------------------------------------------

function manuscriptSectionWords(docText: string): Map<string, number> {
  const map = new Map<string, number>();
  const lines = docText.split('\n');
  let current = '';
  let words = 0;
  const flush = () => {
    if (!current) return;
    const key = normText(current);
    map.set(key, (map.get(key) || 0) + words);
  };
  for (const line of lines) {
    const m = /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    if (m) {
      flush();
      current = m[2].replace(/[*_`~]/g, '').trim();
      words = 0;
    } else if (current) {
      words += countWords(line);
    }
  }
  flush();
  return map;
}

function sceneHeading(scene: Scene): string {
  return (scene.heading || scene.title || '').trim();
}

function sceneWordsOf(scene: Scene, sections: Map<string, number>): number {
  const heading = sceneHeading(scene);
  if (!heading) return 0;
  return sections.get(normText(heading)) || 0;
}

function sectionTail(docText: string, heading: string, maxChars: number): string {
  if (!heading) return '';
  const want = normText(heading);
  const lines = docText.split('\n');
  let offset = 0;
  let sectionStart = -1;
  let sectionEnd = docText.length;
  let level = 2;
  for (const line of lines) {
    const m = /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    if (m) {
      const title = normText(m[2].replace(/[*_`~]/g, ''));
      if (sectionStart >= 0) {
        sectionEnd = offset;
        break;
      }
      if (title === want) {
        sectionStart = offset + line.length + 1;
        level = m[1].length;
      }
    }
    offset += line.length + 1;
  }
  if (sectionStart < 0) return '';
  void level;
  const body = docText.slice(sectionStart, sectionEnd).trim();
  return body.length > maxChars ? body.slice(-maxChars) : body;
}

// ---------------------------------------------------------------------------
// Recherche de scènes / personnages
// ---------------------------------------------------------------------------

function charById(id: string): Character | undefined {
  return chars.get(id);
}

function worldById(id: string): WorldCard | undefined {
  return worlds.get(id);
}

function sortedChars(): Character[] {
  return [...chars.values()].sort((a, b) => (a.created || 0) - (b.created || 0));
}

function sortedWorlds(): WorldCard[] {
  return [...worlds.values()].sort((a, b) => (a.created || 0) - (b.created || 0));
}

function sceneOrder(): { scene: Scene; beat: Beat; act: Act }[] {
  const out: { scene: Scene; beat: Beat; act: Act }[] = [];
  for (const act of story.acts) {
    for (const beat of act.beats) {
      for (const scene of story.scenes) {
        if (scene.beatId === beat.id) out.push({ scene, beat, act });
      }
    }
  }
  for (const scene of story.scenes) {
    if (!out.some((o) => o.scene.id === scene.id)) {
      const act = story.acts[0];
      const beat = act?.beats[0];
      if (act && beat) out.push({ scene, beat, act });
    }
  }
  return out;
}

function findScene(id: string): Scene | undefined {
  return story.scenes.find((s) => s.id === id);
}

function scenePovName(scene: Scene): string {
  return charById(scene.pov)?.name || '';
}

// ---------------------------------------------------------------------------
// Profondeur d'une fiche
// ---------------------------------------------------------------------------

function depthInfo(c: Character): { pct: number; missing: string[] } {
  let done = 0;
  const missing: string[] = [];
  for (const f of DEPTH_FIELDS) {
    if ((c[f.key] || '').trim().length >= 6) done += 1;
    else missing.push(f.label);
  }
  if (imgs.has(c.id)) done += 1;
  else missing.push('Image');
  if ((c.relations || []).some((r) => r.id && chars.has(r.id))) done += 1;
  else missing.push('Relations');
  return { pct: Math.round((done / DEPTH_TOTAL) * 100), missing };
}

function depthHtml(c: Character): string {
  const { pct, missing } = depthInfo(c);
  const hint = missing.length ? `<span class="muted">À compléter : ${escapeHtml(missing.slice(0, 3).join(', '))}${missing.length > 3 ? '…' : ''}</span>` : '<span class="muted">Fiche complète</span>';
  return `<div class="atl-depth-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></div><span class="atl-depth-val">Profondeur ${pct} %</span>${hint}`;
}

// ---------------------------------------------------------------------------
// Rendu : cadre et onglets
// ---------------------------------------------------------------------------

function rootEl(): HTMLElement | null {
  return document.getElementById('atelier-view');
}

export function isAtelierOpen(): boolean {
  return opened;
}

export function openAtelier(): void {
  if (!host || !doc) return;
  if (opened) return;
  opened = true;
  tracking = true;
  loadToday();
  lastDocWords = countWords(host.docText());
  const el = rootEl();
  if (el) el.hidden = false;
  document.getElementById('app')?.classList.add('atelier-on');
  document.getElementById('atelier-btn')?.classList.add('active');
  flushAllPending();
  render();
  void host;
}

export function closeAtelier(): void {
  if (!opened) return;
  flushAllPending();
  opened = false;
  const el = rootEl();
  if (el) el.hidden = true;
  document.getElementById('app')?.classList.remove('atelier-on');
  document.getElementById('atelier-btn')?.classList.remove('active');
}

export function toggleAtelier(): void {
  if (opened) closeAtelier();
  else openAtelier();
}

function scheduleRender(): void {
  if (!opened) return;
  const active = document.activeElement as HTMLElement | null;
  if (active && rootEl()?.contains(active) && active.matches('input, textarea, select')) {
    // Ne pas remplacer un champ en cours de saisie : on réessaie quand le focus part.
    window.setTimeout(() => {
      if (!opened) return;
      const now = document.activeElement as HTMLElement | null;
      if (now && rootEl()?.contains(now) && now.matches('input, textarea, select')) return;
      render();
    }, 900);
    return;
  }
  window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(() => render(), 60);
}

function render(keepFocus = false): void {
  if (!opened) return;
  const el = rootEl();
  if (!el) return;
  const bodyBefore = el.querySelector<HTMLElement>('.atl-body');
  const scroll = keepFocus && bodyBefore ? bodyBefore.scrollTop : 0;
  const active = document.activeElement as HTMLElement | null;
  const focusId = keepFocus && active && el.contains(active) ? active.id : '';
  el.innerHTML = shellHtml();
  if (scroll) {
    const body = el.querySelector<HTMLElement>('.atl-body');
    if (body) body.scrollTop = scroll;
  }
  if (focusId) document.getElementById(focusId)?.focus();
}

function shellHtml(): string {
  const charCount = chars.size;
  const sceneCount = story.scenes.length;
  const tabs: { id: AtlTab; label: string; count?: number }[] = [
    { id: 'persos', label: 'Personnages', count: charCount },
    { id: 'structure', label: 'Structure', count: sceneCount || undefined },
    { id: 'univers', label: 'Univers', count: worlds.size || undefined },
  ];
  const body = atlTab === 'persos' ? persosHtml() : atlTab === 'structure' ? structureHtml() : universHtml();
  return `
    <div class="atl-head">
      <div class="atl-brand"><span class="atl-brand-mark">A</span><b>Atelier du roman</b></div>
      <nav class="atl-tabs" role="tablist" aria-label="Atelier">
        ${tabs
          .map(
            (t) =>
              `<button role="tab" aria-selected="${atlTab === t.id}" class="atl-tab ${atlTab === t.id ? 'active' : ''}" data-atl-tab="${t.id}">${t.label}${
                t.count ? `<i>${t.count}</i>` : ''
              }</button>`,
          )
          .join('')}
      </nav>
      <div class="atl-head-actions">
        <button class="btn small" data-atl-action="export" title="Télécharger le projet en Markdown (fiches, structure, manuscrit)">Exporter</button>
        <button class="btn small" data-atl-action="close" title="Revenir au manuscrit">Retour au texte</button>
      </div>
    </div>
    <div class="atl-body">${body}</div>
    <input type="file" id="atl-file" accept="image/*" hidden />
  `;
}

// ---------------------------------------------------------------------------
// Onglet Personnages
// ---------------------------------------------------------------------------

function charListHtml(): string {
  const term = normText(charFilter);
  const list = sortedChars().filter((c) => !term || normText(`${c.name} ${c.role} ${c.aka}`).includes(term));
  if (!chars.size) {
    return `<p class="empty">Aucun personnage. Créez une fiche : désir, blessure, faille, arc… l’atelier mesure sa profondeur.</p>`;
  }
  if (!list.length) return `<p class="empty">Aucun personnage ne correspond à « ${escapeHtml(charFilter)} ».</p>`;
  return list
    .map((c) => {
      const img = imgs.get(c.id);
      const { pct } = depthInfo(c);
      const active = c.id === selChar ? 'active' : '';
      const thumb = img
        ? `<img src="${escapeHtml(img)}" alt="" loading="lazy" />`
        : `<span class="atl-initial" style="--c:${paletteColor(c.id)}">${escapeHtml((c.name.trim()[0] || '?').toUpperCase())}</span>`;
      return `<button class="atl-card ${active}" data-char-id="${c.id}" title="${escapeHtml(c.name || 'Sans nom')}">
        <span class="atl-thumb">${thumb}</span>
        <span class="atl-card-info">
          <b>${escapeHtml(c.name.trim() || 'Sans nom')}</b>
          <span class="atl-card-role">${escapeHtml(c.role.trim() || 'Rôle à définir')}</span>
          <span class="atl-mini-bar"><i style="width:${pct}%"></i></span>
        </span>
      </button>`;
    })
    .join('');
}

function relationRowsHtml(c: Character): string {
  const rows = (c.relations || []).map((rel, index) => {
    const target = charById(rel.id);
    const others = sortedChars().filter((o) => o.id !== c.id);
    const options = others
      .map((o) => `<option value="${o.id}" ${o.id === rel.id ? 'selected' : ''}>${escapeHtml(o.name.trim() || 'Sans nom')}</option>`)
      .join('');
    return `<div class="atl-rel-row">
      <select data-rel-target="${index}" aria-label="Personnage lié" ${host?.editable() ? '' : 'disabled'}>
        <option value="">Choisir…</option>${options}
      </select>
      <input data-rel-label="${index}" value="${escapeHtml(rel.label || '')}" placeholder="Lien : sœur, rival, mentor…" ${host?.editable() ? '' : 'disabled'} />
      <button class="icon-btn" data-atl-action="rel-del" data-index="${index}" title="Retirer ce lien" aria-label="Retirer ce lien" ${host?.editable() ? '' : 'disabled'}>×</button>
    </div>`;
  });
  const add = host?.editable() && sortedChars().length > 1 ? `<button class="btn small" data-atl-action="rel-add">+ Ajouter une relation</button>` : '';
  if (!sortedChars().length || sortedChars().length === 1) {
    return `<p class="empty">Ajoutez un autre personnage pour créer des liens entre eux.</p>`;
  }
  return `${rows.join('')}${add}`;
}

function charEditorHtml(c: Character): string {
  const editable = Boolean(host?.editable());
  const dis = editable ? '' : 'disabled';
  const img = imgs.get(c.id) || '';
  const others = sortedChars().filter((o) => o.id !== c.id);
  const relCount = (c.relations || []).filter((r) => charById(r.id)).length;
  void others;
  void relCount;
  const fieldHtml = (f: CharField) => {
    const value = escapeHtml(c[f.key] || '');
    return f.big
      ? `<textarea rows="3" data-char-field="${f.key}" placeholder="${escapeHtml(f.hint)}" ${dis}>${value}</textarea>`
      : `<input type="text" data-char-field="${f.key}" value="${value}" placeholder="${escapeHtml(f.hint)}" ${dis} />`;
  };
  const groups = CHAR_GROUPS.map(
    (g) => `<section class="atl-group">
      <h4>${g.title}</h4>
      <div class="atl-fields">${g.fields.map((f) => `<label class="atl-field atl-field-${f.key}"><span>${escapeHtml(f.label)}</span>${fieldHtml(f)}</label>`).join('')}</div>
    </section>`,
  ).join('');
  const identity = IDENTITIES.map(
    (f) => `<input type="text" data-char-field="${f.key}" value="${escapeHtml(c[f.key] || '')}" placeholder="${escapeHtml(f.hint)}" aria-label="${escapeHtml(f.label)}" ${dis} />`,
  ).join('');
  const portrait = img
    ? `<img src="${escapeHtml(img)}" alt="Portrait de ${escapeHtml(c.name || 'Sans nom')}" /><div class="atl-portrait-btns"><button class="btn small" data-atl-action="img-pick" ${dis}>Changer</button><button class="btn small" data-atl-action="img-del" ${dis}>Retirer</button></div>`
    : `<div class="atl-portrait-empty"><span>${escapeHtml((c.name.trim()[0] || '+').toUpperCase())}</span><p>Importer une image</p></div>${editable ? '<button class="btn small" data-atl-action="img-pick">Choisir…</button>' : ''}`;
  return `
    <div class="atl-edit-head">
      <div class="atl-portrait ${img ? 'has-img' : ''}" data-atl-drop="1" title="${editable ? 'Glissez une image ici ou cliquez sur Choisir' : ''}">
        ${portrait}
      </div>
      <div class="atl-edit-title">
        <input class="atl-char-name" type="text" data-char-field="name" value="${escapeHtml(c.name || '')}" placeholder="Nom du personnage" aria-label="Nom du personnage" ${dis} />
        <div class="atl-role-row">
          <input type="text" list="atl-roles" data-char-field="role" value="${escapeHtml(c.role || '')}" placeholder="Rôle : protagoniste, antagoniste, mentor…" aria-label="Rôle" ${dis} />
          <datalist id="atl-roles">${ROLES.map((r) => `<option value="${r}"></option>`).join('')}</datalist>
        </div>
        <div class="atl-identity">${identity}</div>
        <div class="atl-depth" id="atl-depth">${depthHtml(c)}</div>
        <div class="atl-char-actions">
          <button class="btn small" data-atl-action="char-ai" title="L’IA remplit les champs encore vides à partir du roman et des autres fiches" ${dis}>${aiBusy === 'char' ? 'L’IA rédige…' : 'Compléter avec l’IA'}</button>
          <button class="btn small atl-ghost-danger" data-atl-action="del-char" ${dis}>Supprimer</button>
        </div>
      </div>
    </div>
    ${groups}
    <section class="atl-group">
      <h4>Relations</h4>
      <div class="atl-rels">${relationRowsHtml(c)}</div>
    </section>
  `;
}

function persosHtml(): string {
  const editable = Boolean(host?.editable());
  let current = charById(selChar);
  if (!current && chars.size) {
    current = sortedChars()[0];
    selChar = current.id;
  }
  const listHead = `
    <div class="atl-list-head">
      <input id="atl-char-filter" type="search" placeholder="Filtrer…" value="${escapeHtml(charFilter)}" aria-label="Filtrer les personnages" autocomplete="off" />
      <button class="btn small primary" data-atl-action="new-char" ${editable ? '' : 'disabled'} title="Créer une fiche personnage">+ Nouveau</button>
    </div>`;
  const right = current
    ? charEditorHtml(current)
    : `<div class="atl-empty-editor">
        <h3>Des personnages qui tiennent debout</h3>
        <p class="muted">Une fiche complète aide l’auteur à rester cohérent et donne à l’IA tout le contexte utile : désir, besoin, blessure, faille, arc, voix.</p>
        <button class="btn primary" data-atl-action="new-char" ${editable ? '' : 'disabled'}>Créer un premier personnage</button>
        ${editable ? '' : '<p class="muted small">Lecture seule : vous pouvez consulter les fiches.</p>'}
      </div>`;
  return `
    <div class="atl-persos">
      <aside class="atl-char-list">
        ${listHead}
        <div class="atl-cards" id="atl-cards">${charListHtml()}</div>
      </aside>
      <div class="atl-char-edit" id="atl-char-edit">${right}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Onglet Structure
// ---------------------------------------------------------------------------

function statusLabel(status: SceneStatus): string {
  return status === 'done' ? 'Terminé' : status === 'draft' ? 'Brouillon' : 'Idée';
}

function sceneEditorHtml(scene: Scene): string {
  const editable = Boolean(host?.editable());
  const dis = editable ? '' : 'disabled';
  const chapterChars = sortedChars();
  const chips = chapterChars.length
    ? `<div class="atl-chips">${chapterChars
        .map(
          (c) =>
            `<button type="button" class="atl-chip ${scene.chars.includes(c.id) ? 'on' : ''}" data-scene-char="${c.id}" aria-pressed="${scene.chars.includes(c.id)}" ${dis}>${escapeHtml(c.name.trim() || 'Sans nom')}</button>`,
        )
        .join('')}</div>`
    : '<p class="muted small">Créez des personnages dans l’onglet Personnages pour les lier à cette scène.</p>';
  const povOptions = [`<option value="">—</option>`]
    .concat(
      chapterChars.map((c) => `<option value="${c.id}" ${scene.pov === c.id ? 'selected' : ''}>${escapeHtml(c.name.trim() || 'Sans nom')}</option>`),
    )
    .join('');
  const linked = scene.heading || scene.title;
  return `<div class="atl-scene-edit">
    <label class="atl-field"><span>Titre de la scène</span><input type="text" data-scene-field="title" data-scene-id="${scene.id}" value="${escapeHtml(scene.title)}" placeholder="Ex. Le seuil de la maison brûlée" ${dis} /></label>
    <label class="atl-field"><span>Synopsis</span><textarea rows="2" data-scene-field="synopsis" data-scene-id="${scene.id}" placeholder="Ce qui se passe, ce qui change, ce que le lecteur apprend…" ${dis}>${escapeHtml(scene.synopsis)}</textarea></label>
    <div class="atl-scene-grid">
      <label class="atl-field"><span>Point de vue</span><select data-scene-field="pov" data-scene-id="${scene.id}" ${dis}>${povOptions}</select></label>
      <label class="atl-field"><span>Statut</span><select data-scene-field="status" data-scene-id="${scene.id}" ${dis}>
        <option value="idea" ${scene.status === 'idea' ? 'selected' : ''}>Idée</option>
        <option value="draft" ${scene.status === 'draft' ? 'selected' : ''}>Brouillon</option>
        <option value="done" ${scene.status === 'done' ? 'selected' : ''}>Terminé</option>
      </select></label>
      <label class="atl-field"><span>Objectif (mots)</span><input type="number" min="0" max="20000" step="50" data-scene-field="target" data-scene-id="${scene.id}" value="${escapeHtml(scene.target)}" placeholder="800" ${dis} /></label>
    </div>
    <div class="atl-field"><span>Personnages présents</span>${chips}</div>
    <div class="atl-scene-foot">
      <button class="btn small primary" data-atl-action="scene-write" data-scene="${scene.id}" title="Ouvrir ou créer le titre du chapitre dans le manuscrit">Ouvrir dans le texte</button>
      <button class="btn small" data-atl-action="scene-ai" data-scene="${scene.id}" ${dis || !scene.title.trim() ? 'disabled' : ''} title="L’IA rédige ce chapitre à partir du synopsis et des fiches">${aiBusy === `scene:${scene.id}` ? 'Rédaction en cours…' : 'Rédiger avec l’IA'}</button>
      <button class="btn small atl-ghost-danger" data-atl-action="scene-del" data-scene="${scene.id}" ${dis}>Supprimer</button>
      <span class="muted small atl-scene-hint">${linked ? `Titre dans le texte : « ${escapeHtml(linked)} »` : ''}</span>
    </div>
  </div>`;
}

function structureHtml(): string {
  const editable = Boolean(host?.editable());
  const dis = editable ? '' : 'disabled';
  const docText = host?.docText() || '';
  const sections = manuscriptSectionWords(docText);
  const totalWords = countWords(docText);
  const goal = Math.max(0, Number(story.goalWords) || 0);
  const pct = goal > 0 ? Math.min(100, Math.round((totalWords / goal) * 100)) : 0;
  loadToday();

  if (!schemaChoice) schemaChoice = story.schema || 'three-act';
  const schemaOpts = SCHEMAS.map((s) => `<option value="${s.id}" ${s.id === schemaChoice ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('');

  const actHtml = story.acts
    .map((act) => {
      const beatHtml = act.beats
        .map((beat) => {
          const scenes = story.scenes.filter((s) => s.beatId === beat.id);
          const sceneHtml = scenes
            .map((scene) => {
              const words = sceneWordsOf(scene, sections);
              const pov = scenePovName(scene);
              const selected = scene.id === selScene;
              const target = Number(scene.target) || 0;
              const ratio = target > 0 ? Math.min(100, Math.round((words / target) * 100)) : 0;
              return `<div class="atl-scene ${selected ? 'selected' : ''}" data-scene-row="${scene.id}">
                <div class="atl-scene-line">
                  <button class="atl-scene-main" data-scene-select="${scene.id}" aria-expanded="${selected}">
                    <i class="atl-status-dot ${scene.status}"></i>
                    <span class="atl-scene-title">${escapeHtml(scene.title.trim() || 'Sans titre')}</span>
                    ${pov ? `<span class="atl-scene-pov">${escapeHtml(pov)}</span>` : ''}
                    <span class="atl-scene-words" data-atl-words="${scene.id}">${words ? `${fmtNum(words)} mots` : 'Pas encore écrit'}${target ? ` / ${fmtNum(target)}${ratio >= 100 ? ' ✓' : ''}` : ''}</span>
                  </button>
                  <button class="btn small" data-atl-action="scene-write" data-scene="${scene.id}">Écrire</button>
                  <button class="btn small" data-atl-action="scene-ai" data-scene="${scene.id}" ${dis || !scene.title.trim() ? 'disabled' : ''}>${aiBusy === `scene:${scene.id}` ? 'IA…' : 'IA'}</button>
                </div>
                ${selected ? sceneEditorHtml(scene) : ''}
              </div>`;
            })
            .join('');
          return `<div class="atl-beat">
            <div class="atl-beat-head">
              <input class="atl-beat-title" type="text" data-story-beat="${beat.id}" value="${escapeHtml(beat.title)}" placeholder="Temps fort" aria-label="Temps fort" ${dis} />
              <button class="btn small" data-atl-action="beat-idea" data-beat="${beat.id}" ${dis} title="Demander une idée de scène à l’IA">Idée IA</button>
              <button class="btn small" data-atl-action="add-scene" data-beat="${beat.id}" ${dis} title="Ajouter une scène à ce temps fort">+ Scène</button>
              <button class="icon-btn" data-atl-action="del-beat" data-act="${act.id}" data-beat="${beat.id}" title="Supprimer ce temps fort" aria-label="Supprimer ce temps fort" ${dis}>×</button>
            </div>
            <div class="atl-scenes">${sceneHtml || '<p class="empty atl-scene-empty">Aucune scène. Ajoutez une scène ou demandez une idée à l’IA.</p>'}</div>
          </div>`;
        })
        .join('');
      return `<section class="atl-act">
        <div class="atl-act-head">
          <input class="atl-act-title" type="text" data-story-act="${act.id}" value="${escapeHtml(act.title)}" placeholder="Acte" aria-label="Acte" ${dis} />
          <button class="btn small" data-atl-action="add-beat" data-act="${act.id}" ${dis}>+ Temps fort</button>
          <button class="icon-btn" data-atl-action="del-act" data-act="${act.id}" title="Supprimer cet acte" aria-label="Supprimer cet acte" ${dis}>×</button>
        </div>
        ${beatHtml || '<p class="empty">Aucun temps fort dans cet acte.</p>'}
      </section>`;
    })
    .join('');

  return `
    <div class="atl-structure">
      <section class="atl-story-top">
        <div class="atl-story-main">
          <h3>Le roman</h3>
          <label class="atl-field"><span>Prémisse</span><textarea rows="2" data-story-field="premise" placeholder="De quoi parle le roman ? En une ou deux phrases : qui veut quoi, et qu’est-ce qui l’en empêche ?" ${dis}>${escapeHtml(story.premise)}</textarea></label>
          <div class="atl-story-grid">
            <label class="atl-field"><span>Genre</span><input type="text" data-story-field="genre" value="${escapeHtml(story.genre)}" placeholder="Fantasy, polar, SF…" ${dis} /></label>
            <label class="atl-field"><span>Ton</span><input type="text" data-story-field="tone" value="${escapeHtml(story.tone)}" placeholder="Sombre, épique, intime…" ${dis} /></label>
            <label class="atl-field"><span>Thème</span><input type="text" data-story-field="theme" value="${escapeHtml(story.theme)}" placeholder="Deuil, liberté, trahison…" ${dis} /></label>
            <label class="atl-field"><span>Objectif (mots)</span><input type="number" min="0" max="2000000" step="1000" data-story-field="goalWords" value="${escapeHtml(story.goalWords)}" placeholder="80000" ${dis} /></label>
          </div>
        </div>
        <aside class="atl-schema-box">
          <h3>Schéma narratif</h3>
          <label class="atl-field"><span>Modèle</span><select id="atl-schema-select" ${dis}>${schemaOpts}</select></label>
          <button class="btn small" data-atl-action="apply-schema" ${dis}>Appliquer le schéma</button>
          <p class="muted small">Le schéma remplit les actes et les temps forts. Les scènes déjà créées sont conservées.</p>
          <div class="atl-progress" id="atl-progress">
            <div class="atl-progress-line">
              <b>${fmtNum(totalWords)} mots</b>
              ${goal > 0 ? `<span>/ ${fmtNum(goal)} objectif (${pct} %)</span>` : '<span class="muted">· pas d’objectif fixé</span>'}
            </div>
            <div class="atl-progress-bar"><i style="width:${pct}%"></i></div>
            <div class="muted small">Aujourd’hui : +${fmtNum(today.words)} mot${today.words > 1 ? 's' : ''} · ${story.scenes.length} scène${story.scenes.length > 1 ? 's' : ''}</div>
          </div>
        </aside>
      </section>
      <div class="atl-acts" id="atl-acts">
        ${
          story.acts.length
            ? actHtml
            : `<div class="atl-empty-editor"><h3>Construisez la trame</h3><p class="muted">Choisissez un schéma (trois actes, voyage du héros, Save the Cat…) puis cliquez « Appliquer le schéma ». Ajoutez ensuite vos scènes, leur synopsis et les personnages présents. Le manuscrit reste dans l’éditeur, chapitre par chapitre.</p></div>`
        }
      </div>
      <div class="atl-acts-foot">
        <button class="btn small" data-atl-action="add-act" ${dis}>+ Ajouter un acte</button>
        ${story.scenes.length ? `<span class="muted small">${story.scenes.filter((s) => sceneWordsOf(s, sections) > 0).length}/${story.scenes.length} scène(s) commencée(s)</span>` : ''}
      </div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Onglet Univers
// ---------------------------------------------------------------------------

function worldListHtml(): string {
  if (!worlds.size) return `<p class="empty">Aucune fiche. Lieux, objets, organisations, magie… rassemblez ici tout ce qui fait tenir votre monde.</p>`;
  return sortedWorlds()
    .map((w) => {
      const img = imgs.get(`w:${w.id}`);
      const thumb = img
        ? `<img src="${escapeHtml(img)}" alt="" loading="lazy" />`
        : `<span class="atl-initial" style="--c:${paletteColor(w.id)}">${escapeHtml((w.name.trim()[0] || '?').toUpperCase())}</span>`;
      return `<button class="atl-card ${w.id === selWorld ? 'active' : ''}" data-world-id="${w.id}" title="${escapeHtml(w.name || 'Sans nom')}">
        <span class="atl-thumb">${thumb}</span>
        <span class="atl-card-info"><b>${escapeHtml(w.name.trim() || 'Sans nom')}</b><span class="atl-card-role">${escapeHtml(w.type)}</span></span>
      </button>`;
    })
    .join('');
}

function worldEditorHtml(w: WorldCard): string {
  const editable = Boolean(host?.editable());
  const dis = editable ? '' : 'disabled';
  const img = imgs.get(`w:${w.id}`) || '';
  const portrait = img
    ? `<img src="${escapeHtml(img)}" alt="" /><div class="atl-portrait-btns"><button class="btn small" data-atl-action="wimg-pick" ${dis}>Changer</button><button class="btn small" data-atl-action="wimg-del" ${dis}>Retirer</button></div>`
    : `<div class="atl-portrait-empty"><span>${escapeHtml((w.name.trim()[0] || '+').toUpperCase())}</span><p>Importer une image</p></div>${editable ? '<button class="btn small" data-atl-action="wimg-pick">Choisir…</button>' : ''}`;
  const types = WORLD_TYPES.map((t) => `<option value="${t}" ${t === w.type ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('');
  return `
    <div class="atl-edit-head">
      <div class="atl-portrait ${img ? 'has-img' : ''}" data-atl-drop="world" title="${editable ? 'Glissez une image ici ou cliquez sur Choisir' : ''}">${portrait}</div>
      <div class="atl-edit-title">
        <input class="atl-char-name" type="text" data-world-field="name" value="${escapeHtml(w.name)}" placeholder="Nom du lieu, de l’objet…" aria-label="Nom" ${dis} />
        <div class="atl-role-row"><select data-world-field="type" aria-label="Type de fiche" ${dis}>${types}</select></div>
        <div class="atl-char-actions">
          <button class="btn small atl-ghost-danger" data-atl-action="del-world" ${dis}>Supprimer</button>
        </div>
      </div>
    </div>
    <section class="atl-group">
      <h4>Description</h4>
      <div class="atl-fields">
        <label class="atl-field"><textarea rows="4" data-world-field="description" placeholder="À quoi cela ressemble, comment cela fonctionne, quelle atmosphère…" ${dis}>${escapeHtml(w.description)}</textarea></label>
      </div>
    </section>
    <section class="atl-group">
      <h4>Détails clés</h4>
      <div class="atl-fields">
        <label class="atl-field"><textarea rows="3" data-world-field="details" placeholder="Règles, anecdotes, contraintes, secrets…" ${dis}>${escapeHtml(w.details)}</textarea></label>
      </div>
    </section>
    <section class="atl-group">
      <h4>Rôle dans l’histoire</h4>
      <div class="atl-fields">
        <label class="atl-field"><textarea rows="2" data-world-field="link" placeholder="Comment cet élément pèse sur l’intrigue ou sur les personnages…" ${dis}>${escapeHtml(w.link)}</textarea></label>
      </div>
    </section>`;
}

function universHtml(): string {
  const editable = Boolean(host?.editable());
  let current = worldById(selWorld);
  if (!current && worlds.size) {
    current = sortedWorlds()[0];
    selWorld = current.id;
  }
  const right = current
    ? worldEditorHtml(current)
    : `<div class="atl-empty-editor">
        <h3>Le monde autour de l’histoire</h3>
        <p class="muted">Lieux, objets, organisations, peuples, magie : gardez ici les détails qui rendent le roman crédible, avec une image si vous voulez.</p>
        <button class="btn primary" data-atl-action="new-world" ${editable ? '' : 'disabled'}>Créer une première fiche</button>
      </div>`;
  return `
    <div class="atl-persos">
      <aside class="atl-char-list">
        <div class="atl-list-head">
          <span class="atl-list-label">Fiches</span>
          <button class="btn small primary" data-atl-action="new-world" ${editable ? '' : 'disabled'}>+ Nouvelle</button>
        </div>
        <div class="atl-cards">${worldListHtml()}</div>
      </aside>
      <div class="atl-char-edit">${right}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Mises à jour ciblées (sans re-rendu complet)
// ---------------------------------------------------------------------------

function updateCharList(): void {
  const box = document.getElementById('atl-cards');
  if (box) box.innerHTML = charListHtml();
}

function updateCharMeta(c: Character): void {
  // Titre dans la carte + profondeur, sans reconstruire l'éditeur (le curseur reste en place).
  const cards = document.querySelectorAll<HTMLElement>('[data-char-id]');
  cards.forEach((card) => {
    if (card.dataset.charId !== c.id) return;
    const b = card.querySelector('b');
    if (b) b.textContent = c.name.trim() || 'Sans nom';
    const role = card.querySelector('.atl-card-role');
    if (role) role.textContent = c.role.trim() || 'Rôle à définir';
    const bar = card.querySelector<HTMLElement>('.atl-mini-bar i');
    if (bar) bar.style.width = `${depthInfo(c).pct}%`;
    const init = card.querySelector<HTMLElement>('.atl-initial');
    if (init) init.textContent = (c.name.trim()[0] || '?').toUpperCase();
  });
  const depth = document.getElementById('atl-depth');
  if (depth) depth.innerHTML = depthHtml(c);
}

function updateStoryProgress(): void {
  const el = document.getElementById('atl-progress');
  if (!el || !host) return;
  const docText = host.docText();
  const totalWords = countWords(docText);
  const goal = Math.max(0, Number(story.goalWords) || 0);
  const pct = goal > 0 ? Math.min(100, Math.round((totalWords / goal) * 100)) : 0;
  el.innerHTML = `<div class="atl-progress-line"><b>${fmtNum(totalWords)} mots</b>${
    goal > 0 ? `<span>/ ${fmtNum(goal)} objectif (${pct} %)</span>` : '<span class="muted">· pas d’objectif fixé</span>'
  }</div><div class="atl-progress-bar"><i style="width:${pct}%"></i></div><div class="muted small">Aujourd’hui : +${fmtNum(today.words)} mot${today.words > 1 ? 's' : ''} · ${story.scenes.length} scène${story.scenes.length > 1 ? 's' : ''}</div>`;
  const sections = manuscriptSectionWords(docText);
  document.querySelectorAll<HTMLElement>('[data-atl-words]').forEach((node) => {
    const id = node.dataset.atlWords!;
    const scene = findScene(id);
    if (!scene) return;
    const words = sceneWordsOf(scene, sections);
    const target = Number(scene.target) || 0;
    const ratio = target > 0 ? Math.min(100, Math.round((words / target) * 100)) : 0;
    node.textContent = `${words ? `${fmtNum(words)} mots` : 'Pas encore écrit'}${target ? ` / ${fmtNum(target)}${ratio >= 100 ? ' ✓' : ''}` : ''}`;
  });
}

/**
 * Appelé par l'éditeur quand le manuscrit change (stats, aperçu…).
 * Met à jour les compteurs de mots de l'atelier sans perturber la saisie.
 */
export function atelierOnDocChange(): void {
  // Aucun travail par frappe : une seule analyse, 500 ms après la fin de la saisie,
  // et seulement si l'atelier a déjà été ouvert dans cette salle.
  if (!doc || !host || !tracking) return;
  window.clearTimeout(docTimer);
  docTimer = window.setTimeout(() => {
    if (!doc || !host) return;
    trackWords();
    if (opened && atlTab === 'structure') updateStoryProgress();
  }, 500);
}

// ---------------------------------------------------------------------------
// Images : import, compression, stockage
// ---------------------------------------------------------------------------

async function loadViaImg(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('image illisible'));
    };
    img.src = url;
  });
}

/** Redimensionne l'image (720 px max) et la compresse en WebP pour un stockage léger. */
async function shrinkImage(file: File): Promise<string> {
  let source: ImageBitmap | HTMLImageElement;
  try {
    source = await createImageBitmap(file);
  } catch {
    source = await loadViaImg(file);
  }
  const width = (source as ImageBitmap).width || (source as HTMLImageElement).naturalWidth;
  const height = (source as ImageBitmap).height || (source as HTMLImageElement).naturalHeight;
  if (!width || !height) throw new Error('image vide');
  const max = 720;
  const scale = Math.min(1, max / Math.max(width, height));
  const cw = Math.max(1, Math.round(width * scale));
  const ch = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas indisponible');
  ctx.drawImage(source as CanvasImageSource, 0, 0, cw, ch);
  if ('close' in source) {
    try {
      (source as ImageBitmap).close();
    } catch {
      /* ignore */
    }
  }
  let quality = 0.84;
  let out = canvas.toDataURL('image/webp', quality);
  if (!out.startsWith('data:image/webp')) {
    // Navigateur sans encodage WebP : repli JPEG sur fond blanc.
    const flat = document.createElement('canvas');
    flat.width = cw;
    flat.height = ch;
    const fctx = flat.getContext('2d');
    if (fctx) {
      fctx.fillStyle = '#ffffff';
      fctx.fillRect(0, 0, cw, ch);
      fctx.drawImage(canvas, 0, 0);
      out = flat.toDataURL('image/jpeg', 0.82);
    }
  }
  while (out.length > 420_000 && quality > 0.5) {
    quality -= 0.12;
    out = canvas.toDataURL('image/webp', quality);
  }
  return out;
}

function pickImage(kind: 'char' | 'world', id: string): void {
  if (!host?.editable()) return;
  pendingImg = { kind, id };
  const input = document.getElementById('atl-file') as HTMLInputElement | null;
  input?.click();
}

async function handleFile(file: File | null | undefined): Promise<void> {
  const target = pendingImg;
  pendingImg = null;
  if (!file || !target || !host || !doc || !imgsMap) return;
  if (!host.editable()) return;
  if (!/^image\//.test(file.type)) {
    host.toast('Fichier ignoré : choisissez une image.', 'error');
    return;
  }
  if (file.size > 15 * 1024 * 1024) {
    host.toast('Image trop lourde (15 Mo au maximum).', 'error');
    return;
  }
  try {
    const data = await shrinkImage(file);
    flushAllPending();
    const key = target.kind === 'world' ? `w:${target.id}` : target.id;
    doc.transact(() => imgsMap!.set(key, data), ORIGIN);
    imgs.set(key, data);
    render();
    host.toast(`Image importée (${Math.round(data.length / 1024)} Ko)`);
  } catch {
    host.toast('Impossible de lire cette image.', 'error');
  }
}

function removeImage(kind: 'char' | 'world', id: string): void {
  if (!host?.editable() || !doc || !imgsMap) return;
  const key = kind === 'world' ? `w:${id}` : id;
  doc.transact(() => imgsMap!.delete(key), ORIGIN);
  imgs.delete(key);
  render();
  host.toast('Image retirée');
}

// ---------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------

function confirmBox(title: string, text: string, actionLabel: string, onConfirm: () => void): void {
  if (!host) return;
  host.openModal(`<h2>${escapeHtml(title)}</h2><p>${escapeHtml(text)}</p><div class="modal-actions"><button class="btn" id="atl-cancel">Annuler</button><button class="btn danger" id="atl-confirm">${escapeHtml(actionLabel)}</button></div>`);
  document.getElementById('atl-cancel')?.addEventListener('click', () => host?.closeModal());
  document.getElementById('atl-confirm')?.addEventListener('click', () => {
    host?.closeModal();
    if (host?.editable()) onConfirm();
  });
}

function applySchema(): void {
  if (!host?.editable()) return;
  const def = SCHEMAS.find((s) => s.id === schemaChoice) || SCHEMAS[0];
  const build = () => {
    const acts: Act[] = def.acts.map((a) => ({
      id: uid('a'),
      title: a.title,
      beats: a.beats.map((b) => ({ id: uid('b'), title: b })),
    }));
    const firstBeat = acts[0]?.beats[0]?.id || '';
    story.acts = acts;
    for (const sc of story.scenes) if (!acts.some((a) => a.beats.some((b) => b.id === sc.beatId))) sc.beatId = firstBeat;
    story.schema = def.id;
    commitStory('acts', 'scenes', 'schema');
    render();
    host?.toast(`Schéma appliqué : ${acts.length} acte${acts.length > 1 ? 's' : ''}, ${acts.reduce((n, a) => n + a.beats.length, 0)} temps fort${acts.reduce((n, a) => n + a.beats.length, 0) > 1 ? 's' : ''}`);
  };
  const hasStructure = story.acts.some((a) => a.beats.length > 0) || story.scenes.length > 0;
  if (hasStructure) {
    confirmBox(
      'Appliquer ce schéma ?',
      `La structure actuelle (${story.acts.length} acte(s), ${story.scenes.length} scène(s)) sera remplacée par « ${def.name} ». Les scènes sont conservées et rattachées au premier temps fort.`,
      'Appliquer',
      build,
    );
  } else {
    build();
  }
}

function addCharacter(): void {
  if (!host?.editable() || !doc || !charsMap) return;
  flushAllPending();
  const c = emptyChar(uid('c'));
  chars.set(c.id, c);
  commitChar(c.id);
  selChar = c.id;
  render();
  const input = document.querySelector<HTMLInputElement>('.atl-char-name');
  input?.focus();
}

function deleteCharacter(): void {
  const c = charById(selChar);
  if (!c || !host?.editable()) return;
  confirmBox('Supprimer ce personnage ?', `La fiche « ${c.name.trim() || 'Sans nom'} » et son image seront supprimées pour tous les participants. Le manuscrit n’est pas modifié.`, 'Supprimer', () => {
    if (!doc || !charsMap || !imgsMap) return;
    flushAllPending();
    chars.delete(c.id);
    imgs.delete(c.id);
    const touched: string[] = [];
    for (const other of chars.values()) {
      if (other.relations.some((r) => r.id === c.id)) {
        other.relations = other.relations.filter((r) => r.id !== c.id);
        other.updated = Date.now();
        touched.push(other.id);
      }
    }
    for (const s of story.scenes) {
      if (s.pov === c.id) s.pov = '';
      if (s.chars.includes(c.id)) s.chars = s.chars.filter((x) => x !== c.id);
    }
    doc.transact(() => {
      charsMap!.delete(c.id);
      imgsMap!.delete(c.id);
    }, ORIGIN);
    writeCharsNow(touched);
    commitStory('scenes');
    selChar = '';
    render();
    host?.toast('Personnage supprimé');
  });
}

function addRelation(): void {
  const c = charById(selChar);
  if (!c || !host?.editable()) return;
  c.relations = [...(c.relations || []), { id: '', label: '' }];
  commitChar(c.id);
  render();
}

function deleteRelation(index: number): void {
  const c = charById(selChar);
  if (!c || !host?.editable()) return;
  c.relations = (c.relations || []).filter((_, i) => i !== index);
  c.updated = Date.now();
  commitChar(c.id);
  render();
}

function newWorld(): void {
  if (!host?.editable() || !doc || !worldMap) return;
  flushAllPending();
  const w: WorldCard = { id: uid('w'), name: '', type: 'Lieu', description: '', details: '', link: '', created: Date.now(), updated: Date.now() };
  worlds.set(w.id, w);
  commitWorld(w.id);
  selWorld = w.id;
  render();
  document.querySelector<HTMLInputElement>('.atl-char-name')?.focus();
}

function deleteWorld(): void {
  const w = worldById(selWorld);
  if (!w || !host?.editable()) return;
  confirmBox('Supprimer cette fiche ?', `« ${w.name.trim() || 'Sans nom'} » et son image seront supprimés pour tous les participants.`, 'Supprimer', () => {
    if (!doc || !worldMap || !imgsMap) return;
    flushAllPending();
    worlds.delete(w.id);
    imgs.delete(`w:${w.id}`);
    doc.transact(() => {
      worldMap!.delete(w.id);
      imgsMap!.delete(`w:${w.id}`);
    }, ORIGIN);
    selWorld = '';
    render();
    host?.toast('Fiche supprimée');
  });
}

function addAct(): void {
  if (!host?.editable()) return;
  story.acts = [...story.acts, { id: uid('a'), title: 'Nouvel acte', beats: [] }];
  commitStory('acts');
  render();
}

function deleteAct(actId: string): void {
  if (!host?.editable()) return;
  const act = story.acts.find((a) => a.id === actId);
  if (!act) return;
  const beatIds = new Set(act.beats.map((b) => b.id));
  const sceneCount = story.scenes.filter((s) => beatIds.has(s.beatId)).length;
  confirmBox(
    'Supprimer cet acte ?',
    sceneCount ? `« ${act.title || 'Acte'} » et ses ${sceneCount} scène(s) seront supprimés de la structure. Le texte déjà écrit dans le manuscrit est conservé.` : `« ${act.title || 'Acte'} » sera supprimé de la structure.`,
    'Supprimer',
    () => {
      story.acts = story.acts.filter((a) => a.id !== actId);
      story.scenes = story.scenes.filter((s) => !beatIds.has(s.beatId));
      commitStory('acts', 'scenes');
      render();
    },
  );
}

function addBeat(actId: string): void {
  if (!host?.editable()) return;
  const act = story.acts.find((a) => a.id === actId);
  if (!act) return;
  act.beats = [...act.beats, { id: uid('b'), title: 'Nouveau temps fort' }];
  commitStory('acts');
  render();
}

function deleteBeat(actId: string, beatId: string): void {
  if (!host?.editable()) return;
  const act = story.acts.find((a) => a.id === actId);
  const beat = act?.beats.find((b) => b.id === beatId);
  if (!act || !beat) return;
  const sceneCount = story.scenes.filter((s) => s.beatId === beatId).length;
  confirmBox(
    'Supprimer ce temps fort ?',
    sceneCount ? `« ${beat.title || 'Temps fort'} » et ses ${sceneCount} scène(s) seront supprimés de la structure. Le texte déjà écrit est conservé.` : `« ${beat.title || 'Temps fort'} » sera supprimé de la structure.`,
    'Supprimer',
    () => {
      act.beats = act.beats.filter((b) => b.id !== beatId);
      story.scenes = story.scenes.filter((s) => s.beatId !== beatId);
      commitStory('acts', 'scenes');
      render();
    },
  );
}

function addScene(beatId: string): void {
  if (!host?.editable()) return;
  const beat = story.acts.flatMap((a) => a.beats).find((b) => b.id === beatId);
  if (!beat) return;
  const scene: Scene = { id: uid('s'), beatId, title: 'Nouvelle scène', synopsis: '', pov: '', chars: [], status: 'idea', target: '', heading: '' };
  story.scenes = [...story.scenes, scene];
  selScene = scene.id;
  commitStory('scenes');
  render();
  const input = document.querySelector<HTMLInputElement>(`[data-scene-field="title"][data-scene-id="${scene.id}"]`);
  input?.focus();
  input?.select();
}

function deleteScene(sceneId: string): void {
  const scene = findScene(sceneId);
  if (!scene || !host?.editable()) return;
  confirmBox('Supprimer cette scène ?', `« ${scene.title.trim() || 'Sans titre'} » sera retirée de la structure. Le texte déjà écrit dans le manuscrit est conservé.`, 'Supprimer', () => {
    story.scenes = story.scenes.filter((s) => s.id !== sceneId);
    if (selScene === sceneId) selScene = '';
    commitStory('scenes');
    render();
  });
}

/** Ouvre (ou crée) le titre du chapitre dans le manuscrit et place le curseur dessus. */
function openSceneInText(sceneId: string): void {
  if (!host) return;
  const scene = findScene(sceneId);
  if (!scene) return;
  const heading = ensureSceneHeading(scene);
  if (!heading) {
    host.toast(
      host.editable() ? 'Donnez d’abord un titre à la scène.' : 'Lecture seule : ce chapitre n’a pas encore de titre dans le manuscrit.',
      'error',
    );
    return;
  }
  flushAllPending();
  closeAtelier();
  if (!host.jumpToHeading(heading)) host.toast('Titre introuvable dans le manuscrit.', 'error');
}

// ---------------------------------------------------------------------------
// IA : contexte, fiche, idée de scène, chapitre
// ---------------------------------------------------------------------------

const CHAR_AI_SYSTEM =
  "Tu aides un auteur à créer des fiches de personnages profondes, cohérentes et exploitables dans un roman. Complète les rubriques utiles du personnage décrit, dans la langue du roman (français par défaut). Réponds uniquement par des lignes au format « Rubrique : contenu », une rubrique par ligne, sans titre, sans puce, sans commentaire, sans bloc de code. Rubriques possibles : Apparence, Allure, Traits, Désir, Besoin, Blessure, Peur, Faille, Valeurs, Histoire, Tournant, Secret, Arc début, Arc milieu, Arc fin, Voix, Notes. Chaque contenu est une à deux phrases concrètes. Tâche : fiche.";

const BEAT_AI_SYSTEM =
  "Tu proposes une idée de scène pour un roman, cohérente avec le temps fort et les personnages. Réponds par une seule ligne au format « Titre — synopsis » : le titre fait 2 à 7 mots, le synopsis 1 à 2 phrases. Pas de puce, pas de guillemets, pas de commentaire. Tâche : idée.";

function chapterAiSystem(target: number): string {
  return `Tu écris le texte d'un chapitre de roman, dans la langue du roman (français par défaut), avec un style littéraire clair, des phrases concrètes et des dialogues quand c'est utile. Écris uniquement le corps du chapitre : ni titre, ni commentaire, ni liste, ni bloc de code. Longueur : environ ${target} mots. Tâche : chapitre.`;
}

const AI_LABEL_ALIASES: Record<string, CharFieldKey> = {
  apparence: 'appearance',
  physique: 'appearance',
  allure: 'presence',
  tenue: 'presence',
  traits: 'traits',
  caractere: 'traits',
  personnalite: 'traits',
  desir: 'want',
  objectif: 'want',
  motivation: 'want',
  besoin: 'need',
  blessure: 'wound',
  passe: 'backstory',
  peur: 'fear',
  faille: 'flaw',
  defaut: 'flaw',
  valeurs: 'values',
  histoire: 'backstory',
  tournant: 'turning',
  secret: 'secret',
  voix: 'voice',
  notes: 'notes',
};

const AI_LABELS: Record<string, CharFieldKey> = (() => {
  const map: Record<string, CharFieldKey> = { ...AI_LABEL_ALIASES };
  for (const f of ALL_FIELDS) {
    map[normText(f.ai)] = f.key;
    map[normText(f.label)] = f.key;
  }
  map[normText('Arc début')] = 'arcStart';
  map[normText('Arc milieu')] = 'arcMid';
  map[normText('Arc fin')] = 'arcEnd';
  map[normText('Arc — fin')] = 'arcEnd';
  map[normText('Arc - fin')] = 'arcEnd';
  return map;
})();

function aiLabelKey(rawLabel: string): CharFieldKey | null {
  let label = normText(rawLabel)
    .replace(/\([^)]*\)/g, '')
    .replace(/[.!?]+$/g, '')
    .trim();
  label = label.replace(/^(arc|arc du personnage)\s*[-–—]?\s*(debut|milieu|fin)$/, (_, __, part) => `arc${normText(part)}`);
  if (label === 'arc' || label === 'arc narratif') return 'arcEnd';
  return AI_LABELS[label] || null;
}

export function storyContextText(): string {
  const title = host?.roomTitle().trim() || 'Sans titre';
  const lines = [`Roman : ${short(title, 90)}`];
  if (story.premise.trim()) lines.push(`Prémisse : ${short(story.premise, 420)}`);
  if (story.genre.trim()) lines.push(`Genre : ${short(story.genre, 60)}`);
  if (story.tone.trim()) lines.push(`Ton : ${short(story.tone, 60)}`);
  if (story.theme.trim()) lines.push(`Thème : ${short(story.theme, 80)}`);
  const main = sortedChars()
    .filter((c) => c.name.trim())
    .slice(0, 8)
    .map((c) => `${c.name.trim()}${c.role.trim() ? ` (${c.role.trim()})` : ''}`);
  if (main.length) lines.push(`Personnages : ${main.join(', ')}`);
  return lines.join('\n');
}

/** Contexte compact pour la Full IA (roman en cours). */
export function atelierContextText(): string {
  if (!chars.size && !story.premise.trim() && !story.scenes.length) return '';
  const lines: string[] = [];
  if (story.premise.trim() || story.genre.trim() || story.scenes.length) lines.push(`Contexte du roman :\n${storyContextText()}`);
  const sheets = sortedChars()
    .filter((c) => c.name.trim())
    .slice(0, 5)
    .map((c) => {
      const bits = [
        c.role.trim() && c.role.trim(),
        c.traits.trim() && `traits : ${short(c.traits, 90)}`,
        c.want.trim() && `désir : ${short(c.want, 90)}`,
        c.flaw.trim() && `faille : ${short(c.flaw, 80)}`,
        c.voice.trim() && `voix : ${short(c.voice, 70)}`,
      ].filter(Boolean);
      return `- ${c.name.trim()}${bits.length ? ` — ${bits.join(' ; ')}` : ''}`;
    });
  if (sheets.length) lines.push(`Fiches personnages :\n${sheets.join('\n')}`);
  return lines.join('\n\n');
}

function charBrief(c: Character): string {
  const bits = [
    c.role.trim(),
    c.traits.trim() && `traits : ${short(c.traits, 120)}`,
    c.want.trim() && `désir : ${short(c.want, 120)}`,
    c.fear.trim() && `peur : ${short(c.fear, 90)}`,
    c.flaw.trim() && `faille : ${short(c.flaw, 90)}`,
    c.voice.trim() && `voix : ${short(c.voice, 90)}`,
  ].filter(Boolean);
  return `${c.name.trim() || 'Sans nom'}${bits.length ? ` (${bits.join(' ; ')})` : ''}`;
}

function stripFences(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  const fence = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(text);
  if (fence) text = fence[1].trim();
  return text;
}

function parseCharAi(raw: string, c: Character): { key: CharFieldKey; label: string; value: string }[] {
  const text = stripFences(raw);
  const found: { key: CharFieldKey; value: string }[] = [];
  let current: { key: CharFieldKey; value: string } | null = null;
  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+/, '').trim();
    const m = /^(?:\*\*)?([^:\n]{2,48}?)(?:\*\*)?\s*[:：]\s*(.*)$/.exec(line);
    if (m) {
      const key = aiLabelKey(m[1]);
      if (key) {
        const value = m[2].replace(/^\*\*/, '').trim();
        current = { key, value };
        found.push(current);
        continue;
      }
    }
    if (current && current.value.length < 900) {
      current.value = `${current.value ? `${current.value} ` : ''}${line}`.trim();
    }
  }
  const out: { key: CharFieldKey; label: string; value: string }[] = [];
  const seen = new Set<CharFieldKey>();
  for (const item of found) {
    if (seen.has(item.key)) continue;
    if (item.key === 'name' || item.key === 'role') continue;
    const value = item.value.replace(/\s+/g, ' ').trim();
    if (value.length < 4) continue;
    if ((c[item.key] || '').trim().length > 0) continue; // ne remplit que les champs vides
    seen.add(item.key);
    out.push({ key: item.key, label: FIELD_BY_KEY.get(item.key)?.label || item.key, value: short(value, 900) });
  }
  return out;
}

async function completeCharWithAi(): Promise<void> {
  const c = charById(selChar);
  if (!c || !host || aiBusy) return;
  if (!host.editable()) return;
  if (!host.aiReady()) {
    host.toast(host.aiBusyElsewhere() ? 'Une génération IA est déjà en cours.' : 'Assistant IA indisponible : vérifiez le modèle dans l’onglet IA.', 'error');
    return;
  }
  if (host.aiBusyElsewhere()) {
    host.toast('Une génération IA est déjà en cours.', 'error');
    return;
  }
  if (!c.name.trim() && !c.role.trim()) {
    host.toast('Écrivez d’abord un nom ou un rôle pour guider l’IA.', 'error');
    return;
  }
  const mySession = session;
  flushAllPending();
  aiBusy = 'char';
  render(true);
  try {
    const existing = ALL_FIELDS.filter((f) => !['name', 'role'].includes(f.key) && (c[f.key] || '').trim())
      .map((f) => `${f.ai} : ${short(c[f.key], 220)}`)
      .join('\n');
    const others = sortedChars()
      .filter((o) => o.id !== c.id && o.name.trim())
      .map((o) => `${o.name.trim()}${o.role.trim() ? ` (${o.role.trim()})` : ''}`)
      .join(', ');
    const user = [
      storyContextText(),
      `Personnage : ${c.name.trim() || 'Sans nom'}${c.role.trim() ? ` — rôle : ${c.role.trim()}` : ''}${c.aka.trim() ? ` — surnom : ${c.aka.trim()}` : ''}${
        c.age.trim() ? ` — âge : ${c.age.trim()}` : ''
      }${c.job.trim() ? ` — métier : ${c.job.trim()}` : ''}`,
      existing ? `Déjà rempli :\n${existing}` : 'Déjà rempli : rien (propose toutes les rubriques utiles)',
      others ? `Autres personnages : ${others}` : '',
      'Complète les rubriques encore vides de ce personnage.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const raw = await host.aiComplete(
      [
        { role: 'system', content: CHAR_AI_SYSTEM },
        { role: 'user', content: user },
      ],
      { temperature: 0.75, maxTokens: 520, label: 'Atelier · fiche' },
    );
    if (mySession !== session) return;
    const fresh = charById(c.id) || c;
    const proposed = parseCharAi(raw, fresh);
    if (!proposed.length) {
      host.toast('L’IA n’a proposé aucun champ utilisable. Réessayez.', 'error');
      return;
    }
    const targetId = c.id;
    host.openModal(`<h2>Compléter « ${escapeHtml(fresh.name.trim() || 'Sans nom')} »</h2>
      <p class="muted">Propositions de l’IA pour les champs encore vides. Rien n’est enregistré avant votre validation.</p>
      <div class="atl-proposal">
        ${proposed.map((p) => `<div><b>${escapeHtml(p.label)}</b><p>${escapeHtml(p.value)}</p></div>`).join('')}
      </div>
      <div class="modal-actions">
        <button class="btn" id="atl-ai-cancel">Annuler</button>
        <button class="btn primary" id="atl-ai-apply">Appliquer</button>
      </div>`);
    document.getElementById('atl-ai-cancel')?.addEventListener('click', () => host?.closeModal());
    document.getElementById('atl-ai-apply')?.addEventListener('click', () => {
      const live = charById(targetId);
      host?.closeModal();
      if (!live || !host?.editable()) return;
      let added = 0;
      for (const p of proposed) {
        if ((live[p.key] || '').trim() === '') {
          live[p.key] = p.value;
          added += 1;
        }
      }
      if (added) {
        live.updated = Date.now();
        commitChar(live.id);
        selChar = live.id;
        render();
        host.toast(`Fiche complétée : ${added} champ${added > 1 ? 's' : ''} ajouté${added > 1 ? 's' : ''}`);
      } else {
        host.toast('Ces champs sont déjà remplis.');
      }
    });
  } catch (err) {
    if (mySession === session) host.toast((err as Error).message || 'Échec de la génération.', 'error');
  } finally {
    if (mySession === session) {
      aiBusy = '';
      if (opened) render(true);
    }
  }
}

function parseIdea(raw: string): { title: string; synopsis: string } | null {
  const text = stripFences(raw)
    .split('\n')
    .map((l) => l.trim().replace(/^[-*•\d.)\s]+/, '').replace(/^["«]\s*|\s*["»]$/g, '').trim())
    .filter(Boolean);
  if (!text.length) return null;
  const first = text[0];
  const sep = /^(.{2,70}?)\s*(?:—|–|\s-\s|\s\|\s|:\s)\s*(.+)$/.exec(first);
  if (sep) {
    return { title: short(sep[1].replace(/[*_#]/g, '').trim(), 70), synopsis: short([sep[2], ...text.slice(1)].join(' '), 500) };
  }
  const words = first.split(/\s+/);
  const title = short(first, 64);
  const rest = [words.length > 9 ? words.slice(9).join(' ') : '', ...text.slice(1)].filter(Boolean).join(' ');
  return { title: title.replace(/[.:]$/, ''), synopsis: short(rest, 500) };
}

async function beatIdeaWithAi(beatId: string): Promise<void> {
  if (!host || aiBusy) return;
  if (!host.editable()) return;
  let beat: Beat | undefined;
  let actTitle = '';
  for (const a of story.acts) {
    const b = a.beats.find((x) => x.id === beatId);
    if (b) {
      beat = b;
      actTitle = a.title;
      break;
    }
  }
  if (!beat) return;
  if (!host.aiReady()) {
    host.toast(host.aiBusyElsewhere() ? 'Une génération IA est déjà en cours.' : 'Assistant IA indisponible : vérifiez le modèle dans l’onglet IA.', 'error');
    return;
  }
  if (host.aiBusyElsewhere()) {
    host.toast('Une génération IA est déjà en cours.', 'error');
    return;
  }
  const mySession = session;
  flushAllPending();
  aiBusy = `beat:${beatId}`;
  render(true);
  try {
    const existing = story.scenes.filter((s) => s.beatId === beatId).map((s) => s.title.trim()).filter(Boolean);
    const user = [
      storyContextText(),
      `${actTitle ? `${actTitle} — ` : ''}Temps fort : ${beat.title || 'Temps fort'}`,
      existing.length ? `Scènes déjà prévues : ${existing.join(' ; ')}` : '',
      'Propose une nouvelle scène pour ce temps fort.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const raw = await host.aiComplete(
      [
        { role: 'system', content: BEAT_AI_SYSTEM },
        { role: 'user', content: user },
      ],
      { temperature: 0.8, maxTokens: 140, label: 'Atelier · idée' },
    );
    if (mySession !== session) return;
    const idea = parseIdea(raw);
    const liveBeat = story.acts.flatMap((a) => a.beats).find((b) => b.id === beatId);
    if (!idea || !liveBeat) {
      host.toast('L’IA n’a pas renvoyé d’idée exploitable. Réessayez.', 'error');
      return;
    }
    const scene: Scene = { id: uid('s'), beatId, title: idea.title, synopsis: idea.synopsis, pov: '', chars: [], status: 'idea', target: '', heading: '' };
    story.scenes = [...story.scenes, scene];
    selScene = scene.id;
    commitStory('scenes');
    render();
    host.toast(`Scène ajoutée : « ${short(idea.title, 40)} »`);
  } catch (err) {
    if (mySession === session) host.toast((err as Error).message || 'Échec de la génération.', 'error');
  } finally {
    if (mySession === session) {
      aiBusy = '';
      if (opened) render(true);
    }
  }
}

async function writeSceneWithAi(sceneId: string): Promise<void> {
  if (!host || aiBusy) return;
  if (!host.editable()) return;
  const scene = findScene(sceneId);
  if (!scene) return;
  if (!scene.title.trim()) {
    host.toast('Donnez d’abord un titre à la scène.', 'error');
    return;
  }
  if (!host.aiReady()) {
    host.toast(host.aiBusyElsewhere() ? 'Une génération IA est déjà en cours.' : 'Assistant IA indisponible : vérifiez le modèle dans l’onglet IA.', 'error');
    return;
  }
  if (host.aiBusyElsewhere()) {
    host.toast('Une génération IA est déjà en cours.', 'error');
    return;
  }
  const mySession = session;
  flushAllPending();
  aiBusy = `scene:${sceneId}`;
  render(true);
  try {
    const brief = sceneBrief(scene);
    const local = host.aiIsLocal();
    const target = brief.target || (local ? 160 : 280);
    const docText = host.docText();
    const previous = previousHeadingFor(sceneId);
    const tail = previous ? sectionTail(docText, previous, 600) : '';
    const members = [brief.pov, brief.charsText].filter(Boolean).join(' ; ');
    const user = [
      storyContextText(),
      `${brief.act ? `${brief.act} — ` : ''}Temps fort : ${brief.beat || 'récit'}`,
      `Chapitre : ${short(brief.title, 90)}`,
      brief.synopsis ? `Synopsis : ${short(brief.synopsis, 500)}` : '',
      brief.pov ? `Point de vue : ${brief.pov}` : '',
      brief.charsText ? `Personnages présents : ${brief.charsText}` : '',
      tail ? `Fin du chapitre précédent :\n…${tail}` : '',
      `Section à rédiger : ${short(brief.title, 90)}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    void members;
    const maxTokens = Math.max(180, Math.min(local ? 560 : 1200, Math.round(target * 1.9 + 90)));
    const raw = await host.aiComplete(
      [
        { role: 'system', content: chapterAiSystem(target) },
        { role: 'user', content: user },
      ],
      { temperature: 0.85, maxTokens, label: 'Atelier · chapitre' },
    );
    if (mySession !== session) return;
    let body = stripFences(raw).replace(/^(?:#{1,6}\s+[^\n]*\n+)+/, '').trim();
    body = body
      .split('\n')
      .map((l) => l.replace(/\s+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (body.length < 30 || !/[\p{L}]/u.test(body)) {
      host.toast('L’IA n’a pas produit de texte exploitable. Réessayez.', 'error');
      return;
    }
    await host.snapshot('Avant chapitre IA').catch(() => {});
    if (!host.editable()) {
      host.toast('Le document est passé en lecture seule.', 'error');
      return;
    }
    const heading = ensureSceneHeading(scene);
    if (!heading) {
      host.toast('Impossible de créer le titre du chapitre.', 'error');
      return;
    }
    if (!host.insertUnderHeading(heading, body)) {
      host.toast('Titre du chapitre introuvable dans le manuscrit.', 'error');
      return;
    }
    if (scene.status === 'idea') scene.status = 'draft';
    commitStory('scenes');
    render();
    host.toast(`Chapitre « ${short(scene.title, 36)} » rédigé (+${fmtNum(countWords(body))} mots)`);
  } catch (err) {
    if (mySession === session) host.toast((err as Error).message || 'Échec de la génération.', 'error');
  } finally {
    if (mySession === session) {
      aiBusy = '';
      if (opened) render(true);
    }
  }
}

// ---------------------------------------------------------------------------
// Liens avec le manuscrit (utilisés par l'atelier et par la Full IA)
// ---------------------------------------------------------------------------

function sceneBrief(scene: Scene): AtelierSceneBrief {
  let beatTitle = '';
  let actTitle = '';
  for (const a of story.acts) {
    const b = a.beats.find((x) => x.id === scene.beatId);
    if (b) {
      beatTitle = b.title;
      actTitle = a.title;
      break;
    }
  }
  const names = scene.chars.map((id) => charById(id)).filter((c): c is Character => Boolean(c && c.name.trim()));
  const povChar = charById(scene.pov);
  const charsText = names.slice(0, 5).map(charBrief).join(' | ');
  return {
    id: scene.id,
    title: scene.title.trim(),
    heading: sceneHeading(scene),
    synopsis: scene.synopsis.trim(),
    pov: povChar?.name.trim() || '',
    povId: povChar?.id || '',
    charIds: [...scene.chars],
    charsText,
    beat: beatTitle,
    act: actTitle,
    target: Number(scene.target) || 0,
    words: 0,
  };
}

function previousHeadingFor(sceneId: string): string {
  const order = sceneOrder();
  const index = order.findIndex((o) => o.scene.id === sceneId);
  if (index <= 0) return '';
  for (let i = index - 1; i >= 0; i -= 1) {
    const heading = sceneHeading(order[i].scene);
    if (heading) return heading;
  }
  return '';
}

/** Vrai si le manuscrit contient déjà un titre qui correspond à ce texte (ligne « ## … »). */
function docHeadingMatches(docText: string, heading: string): string {
  const want = normText(heading);
  if (!want) return '';
  for (const line of docText.split('\n')) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m && normText(m[1].replace(/[*_`~]/g, '')) === want) return m[1].replace(/[*_`~]/g, '').trim();
  }
  return '';
}

function ensureSceneHeading(scene: Scene): string {
  if (!host) return '';
  const docText = host.docText();
  const candidate = sceneHeading(scene);
  if (!candidate) return '';
  const existing = docHeadingMatches(docText, candidate) || docHeadingMatches(docText, scene.title);
  if (existing) {
    if (scene.heading !== existing) {
      scene.heading = existing;
      commitStory('scenes');
    }
    return existing;
  }
  if (!host.editable()) return '';
  const heading = scene.heading || scene.title.trim();
  host.appendHeading(heading);
  scene.heading = heading;
  commitStory('scenes');
  return heading;
}

/**
 * Chapitres de la structure qui ne sont pas encore écrits : la Full IA les
 * rédige dans l'ordre, à la place d'un plan générique.
 */
export function atelierNextScenes(limit = 6): AtelierSceneBrief[] {
  if (!story.scenes.length) return [];
  const sections = manuscriptSectionWords(host?.docText() || '');
  const out: AtelierSceneBrief[] = [];
  for (const { scene } of sceneOrder()) {
    if (!scene.title.trim()) continue;
    const words = sceneWordsOf(scene, sections);
    if (words >= 25) continue;
    const brief = sceneBrief(scene);
    brief.words = words;
    out.push(brief);
    if (out.length >= limit) break;
  }
  return out;
}

export function atelierSceneBrief(id: string): AtelierSceneBrief | null {
  const scene = findScene(id);
  return scene ? sceneBrief(scene) : null;
}

/** Crée le titre du chapitre dans le manuscrit s'il manque, et renvoie son texte. */
export function atelierEnsureHeading(sceneId: string): string {
  const scene = findScene(sceneId);
  return scene ? ensureSceneHeading(scene) : '';
}

/** Titre du chapitre précédent dans la structure (pour enchaîner le texte). */
export function atelierPreviousHeading(sceneId: string): string {
  return previousHeadingFor(sceneId);
}

/** Fin du texte d'un chapitre du manuscrit (contexte pour la suite). */
export function atelierSectionTail(heading: string, maxChars: number): string {
  return sectionTail(host?.docText() || '', heading, maxChars);
}

// ---------------------------------------------------------------------------
// Export du projet
// ---------------------------------------------------------------------------

function slug(value: string): string {
  return (
    normText(value)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'roman'
  );
}

function exportProject(): void {
  if (!host) return;
  flushAllPending();
  const title = host.roomTitle().trim() || 'Roman';
  const out: string[] = [`# ${title}`, ''];
  if (story.premise.trim()) out.push(`> ${story.premise.trim().replace(/\n+/g, '\n> ')}`, '');
  const meta = [story.genre.trim() && `**Genre** : ${story.genre.trim()}`, story.tone.trim() && `**Ton** : ${story.tone.trim()}`, story.theme.trim() && `**Thème** : ${story.theme.trim()}`].filter(Boolean);
  if (meta.length) out.push(meta.join(' · '), '');

  if (chars.size) {
    out.push('## Personnages', '');
    for (const c of sortedChars()) {
      out.push(`### ${c.name.trim() || 'Sans nom'}${c.role.trim() ? ` — ${c.role.trim()}` : ''}`, '');
      const ident = [c.aka.trim() && `Surnom : ${c.aka.trim()}`, c.age.trim() && `Âge : ${c.age.trim()}`, c.job.trim() && `Métier : ${c.job.trim()}`].filter(Boolean);
      if (ident.length) out.push(`- ${ident.join(' · ')}`);
      for (const f of ALL_FIELDS) {
        if (f.key === 'name' || f.key === 'role') continue;
        const v = (c[f.key] || '').trim();
        if (v) out.push(`- **${f.label}** : ${v.replace(/\n+/g, ' ')}`);
      }
      const rels = (c.relations || [])
        .filter((r) => charById(r.id))
        .map((r) => `${charById(r.id)!.name.trim() || 'Sans nom'}${r.label.trim() ? ` (${r.label.trim()})` : ''}`);
      if (rels.length) out.push(`- **Relations** : ${rels.join(', ')}`);
      out.push('');
    }
  }

  if (worlds.size) {
    out.push('## Univers', '');
    for (const w of sortedWorlds()) {
      out.push(`### ${w.name.trim() || 'Sans nom'} — ${w.type}`, '');
      if (w.description.trim()) out.push(w.description.trim(), '');
      if (w.details.trim()) out.push(`**Détails clés** : ${w.details.trim().replace(/\n+/g, ' ')}`, '');
      if (w.link.trim()) out.push(`**Rôle dans l’histoire** : ${w.link.trim().replace(/\n+/g, ' ')}`, '');
    }
  }

  if (story.acts.length) {
    out.push('## Structure', '');
    for (const act of story.acts) {
      out.push(`### ${act.title || 'Acte'}`, '');
      for (const beat of act.beats) {
        out.push(`**${beat.title || 'Temps fort'}**`, '');
        for (const sc of story.scenes.filter((s) => s.beatId === beat.id)) {
          const bits = [statusLabel(sc.status), sc.synopsis.trim(), sc.pov && charById(sc.pov) ? `POV : ${charById(sc.pov)!.name.trim()}` : ''].filter(Boolean);
          out.push(`- ${sc.title.trim() || 'Sans titre'}${bits.length ? ` — ${bits.join(' · ')}` : ''}`);
        }
        out.push('');
      }
    }
  }

  out.push('## Manuscrit', '', host.docText().trim(), '');
  const blob = new Blob([out.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slug(title)}-projet.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  host.toast('Projet exporté en Markdown');
}

// ---------------------------------------------------------------------------
// Événements (délégués une seule fois sur #atelier-view)
// ---------------------------------------------------------------------------

function selCharObj(): Character | undefined {
  return charById(selChar);
}

function updateRel(charId: string, index: number, patch: Partial<Relation>, commit: boolean): void {
  const c = charById(charId);
  if (!c) return;
  const rel = (c.relations || [])[index];
  if (!rel) return;
  Object.assign(rel, patch);
  c.updated = Date.now();
  if (commit) commitChar(c.id);
  else queueCharWrite(c.id);
}

function bindEvents(): void {
  const el = rootEl();
  if (!el || listenersBound) return;
  listenersBound = true;

  el.addEventListener('click', (event) => {
    const t = event.target as HTMLElement;
    const tabBtn = t.closest<HTMLElement>('[data-atl-tab]');
    if (tabBtn) {
      flushAllPending();
      atlTab = tabBtn.dataset.atlTab as AtlTab;
      render();
      return;
    }
    const card = t.closest<HTMLElement>('[data-char-id]');
    if (card) {
      flushAllPending();
      selChar = card.dataset.charId || '';
      render();
      return;
    }
    const wcard = t.closest<HTMLElement>('[data-world-id]');
    if (wcard) {
      flushAllPending();
      selWorld = wcard.dataset.worldId || '';
      render();
      return;
    }
    const sceneSel = t.closest<HTMLElement>('[data-scene-select]');
    if (sceneSel) {
      flushAllPending();
      const id = sceneSel.dataset.sceneSelect || '';
      selScene = selScene === id ? '' : id;
      render();
      return;
    }
    const chip = t.closest<HTMLElement>('[data-scene-char]');
    if (chip) {
      if (!host?.editable()) return;
      const scene = findScene(selScene);
      const id = chip.dataset.sceneChar || '';
      if (!scene || !id) return;
      scene.chars = scene.chars.includes(id) ? scene.chars.filter((x) => x !== id) : [...scene.chars, id];
      chip.classList.toggle('on', scene.chars.includes(id));
      chip.setAttribute('aria-pressed', String(scene.chars.includes(id)));
      queueStoryWrite('scenes');
      return;
    }
    const actionEl = t.closest<HTMLElement>('[data-atl-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.atlAction || '';
    switch (action) {
      case 'close':
        closeAtelier();
        break;
      case 'export':
        exportProject();
        break;
      case 'new-char':
        addCharacter();
        break;
      case 'del-char':
        deleteCharacter();
        break;
      case 'rel-add':
        if (host?.editable()) {
          addRelation();
        }
        break;
      case 'rel-del':
        deleteRelation(Number(actionEl.dataset.index));
        break;
      case 'char-ai':
        void completeCharWithAi();
        break;
      case 'img-pick':
        pickImage('char', selChar);
        break;
      case 'img-del':
        removeImage('char', selChar);
        break;
      case 'new-world':
        newWorld();
        break;
      case 'del-world':
        deleteWorld();
        break;
      case 'wimg-pick':
        pickImage('world', selWorld);
        break;
      case 'wimg-del':
        removeImage('world', selWorld);
        break;
      case 'apply-schema':
        applySchema();
        break;
      case 'add-act':
        addAct();
        break;
      case 'del-act':
        deleteAct(actionEl.dataset.act || '');
        break;
      case 'add-beat':
        addBeat(actionEl.dataset.act || '');
        break;
      case 'del-beat':
        deleteBeat(actionEl.dataset.act || '', actionEl.dataset.beat || '');
        break;
      case 'add-scene':
        addScene(actionEl.dataset.beat || '');
        break;
      case 'beat-idea':
        void beatIdeaWithAi(actionEl.dataset.beat || '');
        break;
      case 'scene-write':
        openSceneInText(actionEl.dataset.scene || '');
        break;
      case 'scene-ai':
        void writeSceneWithAi(actionEl.dataset.scene || '');
        break;
      case 'scene-del':
        deleteScene(actionEl.dataset.scene || '');
        break;
      default:
        break;
    }
  });

  el.addEventListener('input', (event) => {
    const t = event.target as HTMLInputElement | HTMLTextAreaElement;
    if (t.id === 'atl-char-filter') {
      charFilter = t.value;
      updateCharList();
      return;
    }
    if (t.dataset.charField) {
      const c = selCharObj();
      if (!c || !host?.editable()) return;
      const key = t.dataset.charField as CharFieldKey;
      if (!(key in c)) return;
      c[key] = t.value;
      c.updated = Date.now();
      queueCharWrite(c.id);
      updateCharMeta(c);
      return;
    }
    if (t.dataset.storyField) {
      if (!host?.editable()) return;
      const key = t.dataset.storyField;
      if (!['premise', 'genre', 'tone', 'theme', 'goalWords'].includes(key)) return;
      (story as any)[key] = t.value;
      queueStoryWrite(key);
      return;
    }
    if (t.dataset.sceneField) {
      if (!host?.editable()) return;
      const scene = findScene(t.dataset.sceneId || '');
      if (!scene) return;
      const key = t.dataset.sceneField as 'title' | 'synopsis' | 'pov' | 'status' | 'target';
      if (key === 'title' || key === 'synopsis') (scene[key] as string) = t.value;
      queueStoryWrite('scenes');
      if (key === 'title') {
        const row = document.querySelector<HTMLElement>(`[data-scene-row="${scene.id}"] .atl-scene-title`);
        if (row) row.textContent = t.value.trim() || 'Sans titre';
      }
      return;
    }
    if (t.dataset.worldField) {
      if (!host?.editable()) return;
      const w = worldById(selWorld);
      if (!w) return;
      const key = t.dataset.worldField as 'name' | 'type' | 'description' | 'details' | 'link';
      if (!(key in w)) return;
      (w as any)[key] = t.value;
      w.updated = Date.now();
      queueWorldWrite(w.id);
      const card = document.querySelector<HTMLElement>(`[data-world-id="${w.id}"]`);
      if (card) {
        const b = card.querySelector('b');
        if (b) b.textContent = w.name.trim() || 'Sans nom';
        const init = card.querySelector<HTMLElement>('.atl-initial');
        if (init) init.textContent = (w.name.trim()[0] || '?').toUpperCase();
      }
      return;
    }
    if (t.dataset.storyAct) {
      if (!host?.editable()) return;
      const act = story.acts.find((a) => a.id === t.dataset.storyAct);
      if (!act) return;
      act.title = t.value;
      queueStoryWrite('acts');
      return;
    }
    if (t.dataset.storyBeat) {
      if (!host?.editable()) return;
      for (const a of story.acts) {
        const b = a.beats.find((x) => x.id === t.dataset.storyBeat);
        if (b) {
          b.title = t.value;
          queueStoryWrite('acts');
          return;
        }
      }
      return;
    }
    if (t.dataset.relLabel !== undefined) {
      const idx = Number(t.dataset.relLabel);
      updateRel(selChar, idx, { label: t.value }, false);
    }
  });

  el.addEventListener('change', (event) => {
    const t = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    if (t.id === 'atl-file') {
      const input = t as HTMLInputElement;
      void handleFile(input.files?.[0]);
      input.value = '';
      return;
    }
    if (t.id === 'atl-schema-select') {
      schemaChoice = (t as HTMLSelectElement).value;
      return;
    }
    if (t.dataset.relTarget !== undefined) {
      updateRel(selChar, Number(t.dataset.relTarget), { id: (t as HTMLSelectElement).value }, true);
      const current = selCharObj();
      if (current) updateCharMeta(current);
      return;
    }
    if (t.dataset.sceneField) {
      if (!host?.editable()) return;
      const scene = findScene(t.dataset.sceneId || '');
      if (!scene) return;
      const key = t.dataset.sceneField;
      if (key === 'pov' || key === 'status' || key === 'target') {
        (scene as any)[key] = t.value;
        if (key === 'status') {
          scene.status = t.value === 'draft' || t.value === 'done' ? t.value : 'idea';
        }
        commitStory('scenes');
        if (key === 'pov' || key === 'status') render();
      }
      return;
    }
    if (t.dataset.storyField === 'goalWords') {
      if (!host?.editable()) return;
      story.goalWords = t.value.replace(/[^\d]/g, '');
      commitStory('goalWords');
      updateStoryProgress();
      return;
    }
    if (t.dataset.worldField === 'type') {
      if (!host?.editable()) return;
      const w = worldById(selWorld);
      if (!w) return;
      w.type = t.value;
      commitWorld(w.id);
      updateWorldList();
      return;
    }
    if (t.dataset.charField || t.dataset.storyField || t.dataset.storyAct || t.dataset.storyBeat || t.dataset.worldField || t.dataset.relLabel !== undefined) {
      flushAllPending();
    }
  });

  el.addEventListener('focusout', (event) => {
    const t = event.target as HTMLElement;
    if (t && (t.dataset.charField || t.dataset.storyField || t.dataset.sceneField || t.dataset.worldField || t.dataset.storyAct || t.dataset.storyBeat || t.dataset.relLabel !== undefined)) {
      flushAllPending();
    }
  });

  el.addEventListener('dragover', (event) => {
    if ((event.target as HTMLElement).closest('[data-atl-drop]')) event.preventDefault();
  });

  el.addEventListener('drop', (event) => {
    const zone = (event.target as HTMLElement).closest<HTMLElement>('[data-atl-drop]');
    if (!zone) return;
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (zone.dataset.atlDrop === 'world') pendingImg = { kind: 'world', id: selWorld };
    else pendingImg = { kind: 'char', id: selChar };
    void handleFile(file);
  });

  el.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const modal = document.getElementById('modal');
      if (modal && !modal.classList.contains('hidden')) return;
      event.stopPropagation();
      closeAtelier();
    }
  });
}

function updateWorldList(): void {
  const box = document.querySelector<HTMLElement>('.atl-cards');
  if (box && atlTab === 'univers') box.innerHTML = worldListHtml();
}

// ---------------------------------------------------------------------------
// Cycle de vie (appelé par main.ts à l'ouverture / fermeture d'une salle)
// ---------------------------------------------------------------------------

export function initAtelier(nextHost: AtelierHost): void {
  flushAllPending();
  session += 1;
  tracking = false;
  host = nextHost;
  doc = null;
  charsMap = null;
  storyMap = null;
  worldMap = null;
  imgsMap = null;
  bindEvents();
  // La salle a changé : on repart sur une vue fermée.
  closeAtelier();
  opened = false;
  const el = rootEl();
  if (el) {
    el.hidden = true;
    el.innerHTML = '';
  }
  document.getElementById('app')?.classList.remove('atelier-on');
  document.getElementById('atelier-btn')?.classList.remove('active');

  const d = nextHost.docRef ? nextHost.docRef() : null;
  if (!d) return;
  doc = d;
  charsMap = doc.getMap<string>('atelier:chars');
  storyMap = doc.getMap<string>('atelier:story');
  worldMap = doc.getMap<string>('atelier:world');
  imgsMap = doc.getMap<string>('atelier:imgs');

  atlTab = 'persos';
  selChar = '';
  selWorld = '';
  selScene = '';
  charFilter = '';
  schemaChoice = '';
  aiBusy = '';
  pendingImg = null;
  today = { key: '', words: 0 };
  lastDocWords = -1;
  pendingCharWrites.clear();
  pendingStoryWrites.clear();
  pendingWorldWrites.clear();

  reloadChars();
  reloadStory();
  reloadWorld();
  reloadImgs();

  const onRemote = (event: Y.YMapEvent<string>, tr: Y.Transaction) => {
    if (tr.origin === ORIGIN) return;
    // Conflit sur une clé de la structure (actes, scènes…) : le changement distant
    // prime, on abandonne la saisie locale en attente pour cette clé au lieu de
    // l'écraser. Les autres saisies en attente (personnages, univers…) sont écrites.
    if (event.target === storyMap && event.keysChanged) {
      const changed = new Set<string>([...event.keysChanged]);
      for (const key of [...pendingStoryWrites]) {
        if (changed.has(key)) pendingStoryWrites.delete(key);
      }
    }
    flushAllPending();
    reloadChars();
    reloadStory();
    reloadWorld();
    reloadImgs();
    scheduleRender();
  };
  charsMap.observe(onRemote);
  storyMap.observe(onRemote);
  worldMap.observe(onRemote);
  imgsMap.observe(onRemote);
  doc.on('destroy', () => {
    /* les observers disparaissent avec le document */
  });
}

/** Enregistre tout de suite les saisies en attente (fermeture de page, Full IA…). */
export function atelierFlush(): void {
  flushAllPending();
}

export function destroyAtelier(): void {
  flushAllPending();
  session += 1;
  tracking = false;
  closeAtelier();
  host = null;
  doc = null;
  charsMap = null;
  storyMap = null;
  worldMap = null;
  imgsMap = null;
  chars.clear();
  worlds.clear();
  imgs.clear();
  story = emptyStory();
}
