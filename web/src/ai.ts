import type { AiChatMessage } from './api';

export type AiTaskId =
  | 'correct'
  | 'continue'
  | 'rewrite'
  | 'shorten'
  | 'expand'
  | 'summarize'
  | 'actions'
  | 'title'
  | 'outline'
  | 'translate'
  | 'ask';

export type AiTaskKind = 'edit' | 'insert' | 'answer';

export type AiTaskDef = {
  id: AiTaskId;
  label: string;
  /** Mot-clé de tâche envoyé au modèle (et reconnu par le serveur de test). */
  mark: string;
  kind: AiTaskKind;
  temperature: number;
  maxTokens: number;
};

export const AI_TASKS: Record<AiTaskId, AiTaskDef> = {
  correct: { id: 'correct', label: 'Corriger', mark: 'correction', kind: 'edit', temperature: 0.05, maxTokens: 768 },
  continue: { id: 'continue', label: 'Continuer', mark: 'continuation', kind: 'insert', temperature: 0.5, maxTokens: 24 },
  rewrite: { id: 'rewrite', label: 'Reformuler', mark: 'reformulation', kind: 'edit', temperature: 0.4, maxTokens: 768 },
  shorten: { id: 'shorten', label: 'Raccourcir', mark: 'raccourcir', kind: 'edit', temperature: 0.3, maxTokens: 320 },
  expand: { id: 'expand', label: 'Développer', mark: 'développer', kind: 'edit', temperature: 0.5, maxTokens: 1024 },
  summarize: { id: 'summarize', label: 'Résumer', mark: 'résumé', kind: 'answer', temperature: 0.2, maxTokens: 256 },
  actions: { id: 'actions', label: 'Liste d’actions', mark: 'actions', kind: 'answer', temperature: 0.2, maxTokens: 320 },
  title: { id: 'title', label: 'Titre', mark: 'titre', kind: 'answer', temperature: 0.4, maxTokens: 24 },
  outline: { id: 'outline', label: 'Plan', mark: 'plan', kind: 'answer', temperature: 0.2, maxTokens: 192 },
  translate: { id: 'translate', label: 'Traduire', mark: 'traduction', kind: 'edit', temperature: 0.2, maxTokens: 768 },
  ask: { id: 'ask', label: 'Demande', mark: 'question', kind: 'answer', temperature: 0.3, maxTokens: 512 },
};

/** Limites de contexte pour les actions automatiques (mesurées sur un CPU lent). */
export const AUTO_LIMITS = {
  /** Longueur maximale d'une ligne corrigée pendant la frappe. */
  correctLineChars: 500,
  /** Longueur maximale d'une sélection corrigée pendant la frappe. */
  correctSelectionChars: 2000,
  /** Au-delà de cette taille, « Corriger » découpe le texte en morceaux. */
  correctChunkChars: 700,
  /** Fin du texte envoyée pour la suggestion pendant la frappe. */
  suggestTailChars: 400,
  /** Fin du texte envoyée pour l'action « Continuer ». */
  continueTailChars: 800,
  /** Début du texte envoyé pour l'action « Titre ». */
  titleChars: 600,
};

/** Délais après la dernière frappe (ms). */
export const AUTO_DELAYS = {
  suggest: 900,
  correct: 2000,
};

export const TRANSLATE_LANGUAGES = ['anglais', 'français', 'espagnol', 'allemand', 'italien', 'portugais'];

const SYSTEMS: Record<AiTaskId, string> = {
  correct:
    "Tu corriges l'orthographe, la grammaire, la conjugaison et la ponctuation d'un texte. Conserve la langue d'origine, le sens, le style, la mise en forme Markdown et les sauts de ligne. Ne commente pas. Réponds uniquement avec le texte corrigé, sans guillemets ni bloc de code. Tâche : correction.",
  continue:
    "Continue le texte fourni : écris seulement la suite, 2 à 10 mots, dans la même langue et le même style. La suite enchaîne la fin du texte sans la répéter. Pas de titre, pas de nouvelle liste, pas de nouveau paragraphe, pas de guillemets, pas de commentaire. Tâche : continuation.",
  rewrite:
    "Améliore le style du texte fourni : rends-le plus clair et plus fluide, avec le même sens et la même langue. Ne recopie pas le texte tel quel. Garde les titres et les listes Markdown. Réponds uniquement avec le texte réécrit, sans commentaire ni bloc de code. Tâche : reformulation.",
  shorten:
    "Résume le texte pour le raccourcir : environ 30 % de moins, dans la même langue, en gardant les titres et le sens. Réponds uniquement avec le texte raccourci, sans commentaire ni bloc de code. Tâche : raccourcir.",
  expand:
    "Tu développes le texte fourni avec des détails concrets et utiles, dans la même langue et le même ton, en gardant sa structure Markdown. Ne commente pas, n'ajoute pas de phrase d'introduction. Réponds uniquement avec le texte développé, sans guillemets ni bloc de code. Tâche : développer.",
  summarize:
    "Tu résumes le texte fourni en quelques phrases claires, dans la même langue, en Markdown simple. N'ajoute pas de titre, ne recopie pas les listes du texte. Ne commente pas. Réponds uniquement avec le résumé, sans bloc de code. Tâche : résumé.",
  actions:
    "Tu extrais du texte fourni uniquement les actions concrètes (tâches à faire, consignes à appliquer) et tu les présentes en liste Markdown de cases à cocher (- [ ] ...), dans la même langue. Chaque action tient en une ligne. N'inclus pas les descriptions, les définitions ni les faits. Réponds uniquement avec la liste. Tâche : actions.",
  title:
    "Propose un titre court (3 à 7 mots) qui résume le sujet du texte, dans la même langue. Ne recopie pas la première phrase. Réponds uniquement avec le titre, sans #, sans guillemets, sans point final. Tâche : titre.",
  outline:
    "Liste 3 à 5 titres de section pour ce texte, dans la même langue, un par ligne, chacun précédé de « ## ». N'écris que des titres courts de 2 à 6 mots, jamais de phrases complètes ni de contenu. Tâche : plan.",
  translate:
    "Traduis le texte suivant en anglais. Conserve le format Markdown et les noms propres. N'ajoute rien au texte. Ne commente pas. Réponds uniquement avec la traduction, sans guillemets ni bloc de code. Tâche : traduction.",
  ask:
    "Tu es un assistant d'édition. Réponds uniquement à la demande, de façon concise, sans commentaire ni consigne répétée. Tâche : question.",
};

export function buildAiMessages(task: AiTaskId, text: string, arg?: string): AiChatMessage[] {
  let system = SYSTEMS[task];
  let user = text;
  if (task === 'translate') {
    const language = (arg || 'anglais').trim();
    system = system.replace('en anglais.', `en ${language}.`);
    user = text;
  } else if (task === 'ask') {
    system += ` Instruction : ${(arg || '').trim()}`;
  }
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export type AiPlan = { messages: AiChatMessage[]; temperature: number; maxTokens: number };

/**
 * Budget de jetons en sortie, proportionnel au texte d'entrée.
 * Un petit modèle sur CPU écrit à environ 14 jetons/s : borner la sortie borne l'attente.
 */
export function tokenBudget(task: AiTaskId, text: string): number {
  const def = AI_TASKS[task];
  const n = text.length;
  let budget: number;
  switch (task) {
    case 'correct':
      budget = Math.ceil(n / 3) + 24;
      break;
    case 'rewrite':
      budget = Math.ceil(n / 2.5) + 48;
      break;
    case 'shorten':
      budget = Math.ceil(n / 5) + 48;
      break;
    case 'expand':
      budget = Math.ceil(n / 1.4) + 48;
      break;
    case 'translate':
      budget = Math.ceil(n / 2.2) + 48;
      break;
    case 'summarize':
      budget = Math.min(256, Math.ceil(n / 8) + 64);
      break;
    case 'actions':
      budget = Math.min(320, Math.ceil(n / 12) + 48);
      break;
    case 'outline':
      budget = 192;
      break;
    case 'title':
      budget = 24;
      break;
    case 'continue':
      budget = 24;
      break;
    case 'ask':
      budget = Math.min(512, Math.ceil(n / 4) + 128);
      break;
    default:
      budget = def.maxTokens;
  }
  return Math.max(16, Math.min(def.maxTokens, budget));
}

export type CorrectionChunk = { text: string; sep: string };

/**
 * Découpe un texte en morceaux sur des fins de ligne, sans perdre les séparateurs.
 * Un petit modèle omet la fin d'un long texte : on corrige morceau par morceau.
 * `text + sep` recollés dans l'ordre redonnent exactement le texte d'origine.
 */
export function splitForCorrection(
  text: string,
  maxChars = AUTO_LIMITS.correctChunkChars,
): CorrectionChunk[] {
  const out: CorrectionChunk[] = [];
  const n = text.length;
  let start = 0;
  while (start < n) {
    while (start < n && /\s/.test(text[start])) start += 1;
    if (start >= n) break;
    let end: number;
    if (start + maxChars >= n) {
      end = n;
    } else {
      const limit = start + maxChars;
      let cut = text.lastIndexOf('\n', limit);
      if (cut <= start) cut = text.indexOf('\n', limit);
      end = cut > start ? cut : limit;
    }
    const chunk = text.slice(start, end).replace(/\s+$/, '');
    let next = start + chunk.length;
    while (next < n && /\s/.test(text[next])) next += 1;
    out.push({ text: chunk, sep: text.slice(start + chunk.length, next) });
    start = next;
  }
  return out;
}

/** Fin du paragraphe courant (ou du texte), coupée proprement et bornée. */
export function tailContext(before: string, limit: number): string {
  const lastBreak = before.lastIndexOf('\n\n');
  let block = lastBreak >= 0 ? before.slice(lastBreak + 2) : before;
  if (block.trim().length < 40) block = before.slice(Math.max(0, before.length - limit));
  if (block.length <= limit) return block.replace(/^\s+/, '');
  let cut = block.slice(-limit);
  const firstSpace = cut.search(/\s/);
  if (firstSpace > 0 && firstSpace < 60) cut = cut.slice(firstSpace + 1);
  return cut;
}

/** Consigne stricte pour corriger une ligne pendant la frappe, sans la reformuler ni ajouter de saut de ligne. */
export const AUTO_CORRECT_SYSTEM =
  "Corrige uniquement les fautes d'orthographe, de grammaire, de conjugaison et de ponctuation du texte, dans sa langue. Ne change rien d'autre : ni les mots corrects, ni les symboles Markdown (#, *, -, |, >, `), ni les retours à la ligne. S'il n'y a pas de retour à la ligne dans le texte, il ne doit pas y en avoir dans la réponse. Réponds uniquement avec le texte corrigé, sans guillemets, sans bloc de code, sans commentaire ni phrase d'introduction. Tâche : correction.";

/** Réglages mesurés pour la correction automatique. */
export function autoCorrectPlan(text: string): AiPlan {
  return {
    messages: [
      { role: 'system', content: AUTO_CORRECT_SYSTEM },
      { role: 'user', content: text },
    ],
    temperature: 0,
    maxTokens: tokenBudget('correct', text),
  };
}

/**
 * Vrai si la réponse a perdu la fin du texte source.
 * Qwen2.5 1.5B omet parfois le dernier bloc (une citation) d'un long texte.
 */
export function isTruncated(before: string, after: string): boolean {
  const b = wordsOf(before);
  if (b.length < 14) return false;
  const tail = b.slice(-10);
  const seen = new Set(wordsOf(after));
  const kept = tail.filter((w) => seen.has(w)).length;
  return kept < 5;
}

/** Réglages mesurés pour la suggestion de suite (texte fantôme). */
export function autoSuggestPlan(tail: string): AiPlan {
  return {
    messages: buildAiMessages('continue', tail),
    temperature: 0.4,
    maxTokens: tokenBudget('continue', tail),
  };
}

function wordsOf(value: string): string[] {
  return (
    value
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .match(/[\p{L}\p{N}]+/gu) || []
  );
}

/**
 * Retire du début d'une suggestion la fin du texte déjà écrite.
 * Les petits modèles répètent souvent la phrase en cours avant de la finir.
 */
export function trimEcho(before: string, suggestion: string): string {
  const bWords = wordsOf(before).slice(-40);
  const matches = [...suggestion.matchAll(/[\p{L}\p{N}]+/gu)];
  if (!matches.length) return '';
  const sWords = matches.map((m) => wordsOf(m[0])[0] || '');
  let best = 0;
  const max = Math.min(bWords.length, sWords.length);
  for (let k = 1; k <= max; k += 1) {
    let same = true;
    for (let i = 0; i < k; i += 1) {
      if (sWords[i] !== bWords[bWords.length - k + i]) {
        same = false;
        break;
      }
    }
    if (same) best = k;
  }
  if (best < 3) return suggestion.trim();
  const last = matches[best - 1];
  const cut = (last.index || 0) + last[0].length;
  return suggestion.slice(cut).trim();
}

/** Vrai si la suggestion recopie une suite de 4 mots déjà présente dans la fin du texte. */
export function repeatsRecent(before: string, suggestion: string): boolean {
  const b = wordsOf(before).slice(-60);
  const s = wordsOf(suggestion);
  if (b.length < 4 || s.length < 4) return false;
  const grams = new Set<string>();
  for (let i = 0; i + 4 <= b.length; i += 1) grams.add(b.slice(i, i + 4).join(' '));
  for (let i = 0; i + 4 <= s.length; i += 1) {
    if (grams.has(s.slice(i, i + 4).join(' '))) return true;
  }
  return false;
}

/**
 * Remet le gras, les titres, les citations et le code inline que le modèle a retirés.
 * Qwen2.5 1.5B retire souvent `#` et `**` quand il corrige du Markdown.
 */
export function restoreMarkdown(before: string, after: string): string {
  if (!before || !after) return after;
  const key = (value: string) => wordsOf(value).join(' ');
  const words = (value: string, last: boolean, count: number) => {
    const list = key(value).split(' ').filter(Boolean);
    return last ? list.slice(-count) : list.slice(0, count);
  };
  let out = after;
  // 1. Préfixes de titre (#) et de citation (>) retirés par le modèle.
  for (const line of before.split('\n')) {
    const m = /^(#{1,6}|>)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const titleKey = key(m[2]);
    if (titleKey.length < 2) continue;
    const lines = out.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith(`${m[1]} `) && key(trimmed) === titleKey) {
        lines[i] = `${m[1]} ${trimmed}`;
        out = lines.join('\n');
        break;
      }
    }
  }
  // 2. Gras (**) et code inline (`), replacés à la bonne occurrence grâce au contexte.
  const applySpans = (marker: string, pattern: RegExp) => {
    for (const m of before.matchAll(pattern)) {
      const inner = m[1];
      const start = m.index || 0;
      if (!inner.trim() || out.includes(`${marker}${inner}${marker}`)) continue;
      const leftCtx = words(before.slice(Math.max(0, start - 80), start), true, 3);
      const rightCtx = words(before.slice(start + m[0].length, start + m[0].length + 60), false, 2);
      let best = -1;
      let bestScore = 0;
      let from = 0;
      while (true) {
        const idx = out.indexOf(inner, from);
        if (idx < 0) break;
        from = idx + 1;
        if (out.slice(Math.max(0, idx - marker.length), idx) === marker) continue;
        const left = words(out.slice(Math.max(0, idx - 80), idx), true, 3);
        const right = words(out.slice(idx + inner.length, idx + inner.length + 60), false, 2);
        let score = 0;
        for (let i = 1; i <= Math.min(left.length, leftCtx.length); i += 1) {
          if (left[left.length - i] === leftCtx[leftCtx.length - i]) score += 1;
        }
        for (let i = 0; i < Math.min(right.length, rightCtx.length); i += 1) {
          if (right[i] === rightCtx[i]) score += 1;
        }
        if (score > bestScore) {
          bestScore = score;
          best = idx;
        }
      }
      if (best < 0 || bestScore === 0) continue;
      out = `${out.slice(0, best)}${marker}${out.slice(best, best + inner.length)}${marker}${out.slice(best + inner.length)}`;
    }
  };
  applySpans('**', /\*\*([^*\n]{1,120})\*\*/g);
  applySpans('`', /`([^`\n]{1,120})`/g);
  return out;
}

/** Nettoie la sortie du modèle : blocs de code, guillemets et préfixes parasites. */
export function cleanModelText(raw: string, kind: AiTaskKind): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  const fenced = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  if (kind !== 'answer') {
    // Phrases d'introduction des petits modèles : « Je corrige… Voici le texte corrigé : ».
    text = text
      .replace(
        /^(?:voici|voilà|bien sûr|d'accord|je (?:corrige|réécris|traduis|raccourcis|développe|complète)|texte (?:corrigé|réécrit|traduit|raccourci|développé)|correction|traduction|réécriture|réponse|suite)\b[^\n]{0,180}:\s*/i,
        '',
      )
      .trim();
    text = text.replace(
      /^(?:\*\*)?(?:texte (?:corrigé|réécrit|traduit|raccourci|développé)|correction|réponse|réécriture|traduction|suite)\s*:\s*(?:\*\*)?\s*/i,
      '',
    );
    const pairs: [string, string][] = [
      ['« ', ' »'],
      ['"', '"'],
      ['“', '”'],
    ];
    for (const [open, close] of pairs) {
      if (text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length).trim();
        break;
      }
    }
  }
  return text;
}

export function ensureLeadingSpace(before: string, after: string): string {
  if (!after) return after;
  if (/^\s/.test(after) || /^[,.;:!?)\]]/.test(after)) return after;
  const last = before.slice(-1);
  if (!last || /\s/.test(last) || /[([«"'`]/.test(last)) return after;
  return ` ${after}`;
}

export type DiffSegment = { type: 'same' | 'add' | 'del'; text: string };

/** Diff mot à mot, borné pour rester instantané. */
export function wordDiff(before: string, after: string): DiffSegment[] {
  if (before === after) return before ? [{ type: 'same', text: before }] : [];
  const tokens = (value: string) => value.match(/\s+|[^\s]+/g) || [];
  const a = tokens(before);
  const b = tokens(after);
  if (a.length > 700 || b.length > 700) {
    let start = 0;
    const min = Math.min(before.length, after.length);
    while (start < min && before[start] === after[start]) start += 1;
    let endA = before.length;
    let endB = after.length;
    while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
      endA -= 1;
      endB -= 1;
    }
    const out: DiffSegment[] = [];
    if (start) out.push({ type: 'same', text: before.slice(0, start) });
    if (endA > start) out.push({ type: 'del', text: before.slice(start, endA) });
    if (endB > start) out.push({ type: 'add', text: after.slice(start, endB) });
    if (endB < after.length) out.push({ type: 'same', text: after.slice(endB) });
    return mergeSegments(out);
  }
  const n = a.length;
  const m = b.length;
  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      out.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return mergeSegments(out);
}

function mergeSegments(segments: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = [];
  for (const segment of segments) {
    const last = out[out.length - 1];
    if (last && last.type === segment.type) last.text += segment.text;
    else out.push({ ...segment });
  }
  return out;
}

/** Vrai si la différence dépasse de simples espaces. */
export function hasMeaningfulChange(before: string, after: string): boolean {
  const norm = (value: string) => value.replace(/\s+/g, ' ').trim();
  return norm(before) !== norm(after);
}

export function hashText(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

// ---------------------------------------------------------------------------
// Réglages de l'assistant (préférences par navigateur)
// ---------------------------------------------------------------------------

export type AiReplyLength = 'short' | 'normal' | 'long';

export type AiPrefs = {
  /** Sonde les serveurs locaux automatiquement. */
  autoDetect: boolean;
  /** 0 = précis, 0.5 = équilibré, 1 = créatif. */
  creativity: number;
  /** Longueur des réponses (résumés, plans, listes d'actions, demandes). */
  length: AiReplyLength;
  /** Langue des réponses : 'auto' (langue du texte) ou un nom français de langue. */
  lang: string;
  /** Consigne personnelle ajoutée aux demandes manuelles. */
  custom: string;
  /** Dossier où chercher les modèles .gguf ('' = dossier proposé par le serveur : AI_MODELS_DIR ou cache Hugging Face). */
  folder: string;
};

export const AI_PREFS_DEFAULTS: AiPrefs = {
  autoDetect: true,
  creativity: 0.5,
  length: 'normal',
  lang: 'auto',
  custom: '',
  folder: '',
};

export const AI_LENGTH_SCALES: Record<AiReplyLength, number> = { short: 0.6, normal: 1, long: 1.6 };

/** Ajuste la température d'une tâche selon la créativité choisie (0,5 = inchangé). */
export function tuneTemperature(base: number, creativity: number): number {
  if (base <= 0) return 0;
  const c = Math.min(1, Math.max(0, Number.isFinite(creativity) ? creativity : AI_PREFS_DEFAULTS.creativity));
  return Math.round(Math.min(2, base * (0.5 + c)) * 100) / 100;
}

/** Consignes de longueur ajoutées au modèle pour les réponses libres et les résumés. */
const LENGTH_HINTS: Partial<Record<AiTaskId, Partial<Record<AiReplyLength, string>>>> = {
  summarize: {
    short: 'Fais un résumé très court, en une ou deux phrases.',
    long: "Fais un résumé plus complet, en un paragraphe d'une dizaine de lignes au plus.",
  },
  ask: {
    short: 'Réponds en une ou deux phrases.',
    long: 'Donne une réponse détaillée, avec des exemples ou des étapes concrètes.',
  },
};

/**
 * Applique les réglages à un plan de génération manuel :
 * - température ajustée par la créativité ;
 * - budget de sortie ajusté par la longueur (réponses seulement) ;
 * - langue des réponses, longueur et consigne personnelle ajoutées au message système.
 * Les tâches de réécriture (corriger, traduire…) gardent la langue et la longueur du texte.
 */
export function applyAiPrefs(task: AiTaskId, kind: AiTaskKind, plan: AiPlan, prefs: AiPrefs): AiPlan {
  const temperature = tuneTemperature(plan.temperature, prefs.creativity);
  const answer = kind === 'answer' && task !== 'title';
  const scale = AI_LENGTH_SCALES[prefs.length] ?? 1;
  const maxTokens = answer ? Math.max(16, Math.min(2048, Math.round(plan.maxTokens * scale))) : plan.maxTokens;
  const extra: string[] = [];
  if (answer && prefs.lang && prefs.lang !== 'auto') extra.push(`Réponds en ${prefs.lang}.`);
  const lengthHint = answer ? LENGTH_HINTS[task]?.[prefs.length] : '';
  if (lengthHint) extra.push(lengthHint);
  const custom = prefs.custom.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (custom) extra.push(`Consigne de l'utilisateur : ${custom}`);
  let messages = plan.messages;
  if (extra.length) {
    const line = extra.join(' ');
    messages = messages.some((m, i) => i === 0 && m.role === 'system')
      ? messages.map((m, i) => (i === 0 ? { ...m, content: `${m.content} ${line}` } : m))
      : [{ role: 'system', content: line } as AiChatMessage, ...messages];
  }
  return { messages, temperature, maxTokens };
}
