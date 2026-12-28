#!/usr/bin/env node
// Mesure les réponses réelles d'un modèle llama.cpp branché sur Plume.
// Utilise les vrais prompts de web/src/ai.ts (import TypeScript direct, Node >= 23).
// Les cas « manuels » envoient une seule requête, comme l'interface pour un texte court ;
// « Corriger » sur un texte long est découpé en morceaux par l'interface (splitForCorrection).
//
//   node tools/bench-ai.mjs                 # tous les cas, 1 passe
//   node tools/bench-ai.mjs --repeat 2      # 2 passes (la 2e profite du cache de prompt)
//   node tools/bench-ai.mjs --only auto-correct-short,auto-suggest
//   node tools/bench-ai.mjs --url http://127.0.0.1:3000 --json /tmp/bench.json
//
// Mesure : latence, jetons d'entrée/sortie, vitesse de sortie, et le texte obtenu.

import { writeFileSync } from 'node:fs';
import {
  AI_TASKS,
  AUTO_LIMITS,
  autoCorrectPlan,
  autoSuggestPlan,
  buildAiMessages,
  cleanModelText,
  ensureLeadingSpace,
  hasMeaningfulChange,
  tailContext,
  tokenBudget,
} from '../web/src/ai.ts';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PLUME = arg('url', process.env.PLUME_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const REPEAT = Math.max(1, Number(arg('repeat', '1')));
const ONLY = arg('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const JSON_OUT = arg('json', '');

// Extrait du document de démonstration « Bienvenue sur Plume ».
const DOC = `# Bienvenue sur Plume

Bienvenue dans **Plume**, un éditeur collaboratif écrit en Rust.

## Ce qui rend Plume différent

- **Curseurs en direct** : chaque personne a une couleur, un nom et une sélection visible.
- **Mode suivre** : cliquez sur une personne pour suivre son curseur dans le texte.
- **Hors-ligne d'abord** : vous continuez à écrire sans réseau. Tout se fusionne au retour.
- **Historique nommé** : créez des versions, prévisualisez-les, restaurez en un clic (une sauvegarde de sécurité est prise avant).
- **Rattrapage** : à l'ouverture, Plume résume ce qui a changé depuis votre dernière visite.
- **Chat intégré au document** : les messages sont stockés dans le même document, donc hors-ligne aussi.
- **Palette de commandes** : \`Cmd/Ctrl + K\` pour tout faire au clavier.
- **Aperçu Markdown** : basculez avec \`Cmd/Ctrl + Maj + P\` (\`Ctrl + Maj + P\` sur Windows et Linux).

## Conseils

1. Partagez le lien de la salle : les personnes qui l'ouvrent arrivent ici.
2. Laissez la salle ouverte : chaque frappe part en delta binaire, compressé par le CRDT.
3. Écrivez en Markdown : le sommaire se met à jour à droite.

> Le moteur est un CRDT \`yrs\` : les fusions ne perdent jamais de texte, même après une coupure.`;

const SHORT_LINE = 'je pense que le document et tres utile mais il manque des exemple';
const LONG_LINE =
  "Bonjour a tous, je voulais vous dire que le projet avance bien est que nous somme tres content du resultat, mais il reste encore beaucoup de travail a faire avant la sortie.";
const LONG_TEXT =
  "Bonjour a tous, je voulais vous dire que le projet avance bien est que nous somme tres content du resultat, mais il reste encore beaucoup de travail a faire avant la sortie. " +
  "Nous avons besoin de plus de test sur les telephone, sur les navigateur et sur les diferente taille d'ecran. " +
  "Si vous avez des idée ou des remarque, n'hesiter pas a les partager dans le chat du document, nous les regarderons chaque semaine pendant la reunion.";

// --- Cas « automatiques » : mêmes plans que l'interface (web/src/ai.ts).
const autoCase = (id, text, plan, extra = {}) => ({
  id,
  text,
  kind: 'edit',
  temperature: plan.temperature,
  maxTokens: plan.maxTokens,
  task: 'correct',
  messages: plan.messages,
  tail: 0,
  ...extra,
});
const autoCases = [
  autoCase('auto-correct-short', SHORT_LINE, autoCorrectPlan(SHORT_LINE)),
  autoCase('auto-correct-line', LONG_LINE, autoCorrectPlan(LONG_LINE)),
  autoCase('auto-correct-long', LONG_TEXT, autoCorrectPlan(LONG_TEXT), { overLineLimit: LONG_TEXT.length > AUTO_LIMITS.correctLineChars }),
  (() => {
    const tail = tailContext(DOC, AUTO_LIMITS.suggestTailChars);
    const plan = autoSuggestPlan(tail);
    return {
      id: 'auto-suggest',
      text: tail,
      kind: 'insert',
      temperature: plan.temperature,
      maxTokens: plan.maxTokens,
      task: 'continue',
      messages: plan.messages,
      tail: tail.length,
    };
  })(),
];

// --- Cas « manuels » : un appel par action de AI_TASKS, comme l'interface.
const manualText = (id) => {
  if (id === 'continue') return tailContext(DOC, AUTO_LIMITS.continueTailChars);
  if (id === 'title') return DOC.slice(0, AUTO_LIMITS.titleChars);
  return DOC.slice(0, 12000);
};
const manualCases = Object.values(AI_TASKS).map((task) => {
  const text = manualText(task.id);
  const arg =
    task.id === 'translate' ? 'anglais' : task.id === 'ask' ? 'Rends le premier paragraphe plus direct.' : undefined;
  return {
    id: `manual-${task.id}`,
    text,
    kind: task.kind,
    temperature: task.temperature,
    maxTokens: tokenBudget(task.id, text),
    task: task.mark,
    messages: buildAiMessages(task.id, text, arg),
    tail: task.id === 'continue' ? text.length : 0,
  };
});

const cases = [...autoCases, ...manualCases].filter((c) => !ONLY.length || ONLY.includes(c.id));

async function runCase(c) {
  const started = Date.now();
  const res = await fetch(`${PLUME}/api/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      endpoint: arg('mock', '') || null,
      model: arg('model', '') || null,
      messages: c.messages,
      temperature: c.temperature,
      max_tokens: c.maxTokens,
      task: c.task,
    }),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const ms = Date.now() - started;
  if (!res.ok || !body || typeof body.content !== 'string') {
    return { ...c, ok: false, ms, status: res.status, error: body?.error || `HTTP ${res.status}` };
  }
  let cleaned = cleanModelText(body.content, c.kind === 'answer' ? 'answer' : 'edit');
  if (c.id === 'auto-suggest' || c.id === 'manual-continue') cleaned = ensureLeadingSpace(c.text, cleaned);
  const usage = body.usage || {};
  const promptTokens = usage.prompt_tokens ?? null;
  const outTokens = usage.completion_tokens ?? null;
  const changed = c.kind === 'edit' ? hasMeaningfulChange(c.text, cleaned) : null;
  return {
    ...c,
    ok: true,
    ms,
    serverMs: body.latency_ms ?? null,
    model: body.model || '',
    promptTokens,
    outTokens,
    tps: outTokens && ms > 0 ? (outTokens / (ms / 1000)) : null,
    raw: body.content,
    cleaned,
    changed,
  };
}

const oneLine = (s, max = 240) => JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);

async function main() {
  console.log(`Plume : ${PLUME}`);
  const status = await fetch(`${PLUME}/api/ai/status`).then((r) => r.json()).catch(() => null);
  if (!status?.available) {
    console.error(`Aucun modèle local disponible : ${status?.error || 'statut illisible'}`);
    process.exit(1);
  }
  console.log(`Modèle : ${status.model}\n`);
  const results = [];
  for (let pass = 1; pass <= REPEAT; pass += 1) {
    if (REPEAT > 1) console.log(`\n######## Passe ${pass}/${REPEAT}`);
    for (const c of cases) {
      const r = await runCase(c);
      results.push({ pass, ...r });
      if (!r.ok) {
        console.log(`[${c.id}] ÉCHEC HTTP ${r.status} en ${r.ms} ms : ${r.error}`);
        continue;
      }
      const changed = r.changed === null ? '' : r.changed ? 'modifié' : 'inchangé';
      console.log(
        `[${c.id}] ${r.ms} ms | entrée ${r.promptTokens ?? '?'} tok | sortie ${r.outTokens ?? '?'}/${c.maxTokens} tok | ${r.tps ? r.tps.toFixed(1) : '?'} tok/s | ${changed}${c.overLineLimit ? ' | (dépasse la limite de ligne auto)' : ''}`,
      );
      console.log(`   -> ${oneLine(r.cleaned)}`);
    }
  }
  const okRuns = results.filter((r) => r.ok);
  const totalMs = okRuns.reduce((n, r) => n + r.ms, 0);
  console.log(`\nTotal : ${okRuns.length}/${results.length} réussis, ${(totalMs / 1000).toFixed(1)} s cumulées.`);
  if (JSON_OUT) {
    writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
    console.log(`Détail JSON : ${JSON_OUT}`);
  }
  if (okRuns.length !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('Bench interrompu :', err?.message || err);
  process.exit(1);
});
