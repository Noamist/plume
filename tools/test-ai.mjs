#!/usr/bin/env node
// Test de bout en bout de l'API IA de Plume (Rust + proxy llama.cpp).
//
// Prérequis :
//   node tools/mock-llama.mjs &
//   PORT=3000 WEB_DIR=web/dist DATA_DIR=data ./server/target/release/plume-server &
//   node tools/test-ai.mjs
//
// Options : --url http://127.0.0.1:3000  --mock http://127.0.0.1:8080
//   --auth http://127.0.0.1:8181 --auth-key cle  (mock lancé avec --key cle)
//   pour tester une IA en ligne : clé Bearer, 401, /v1/chat/completions, /v1beta/openai.

import http from 'node:http';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PLUME = arg('url', process.env.PLUME_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const MOCK = arg('mock', process.env.LLAMA_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const DEAD = arg('dead', 'http://127.0.0.1:59999');
const AUTH = arg('auth', process.env.PLUME_AUTH || '').replace(/\/$/, '');
const AUTH_KEY = arg('auth-key', process.env.PLUME_AUTH_KEY || 'fb-free-test-key');

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function request(url, init) {
  const res = await fetch(url, init);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const post = (url, payload) =>
  request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

const correctionMessages = [
  { role: 'system', content: 'Corrige le texte. Tâche : correction.' },
  { role: 'user', content: 'salut sa va?' },
];

async function main() {
  console.log(`Plume : ${PLUME}\nMock llama.cpp : ${MOCK}\n`);

  const health = await request(`${PLUME}/api/health`);
  check('santé du serveur Plume', health.status === 200 && health.body?.ok === true);

  console.log('\nStatut');
  const status = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(MOCK)}`);
  check('modèle local détecté', status.body?.available === true, `modèle ${status.body?.model}`);
  check('liste des modèles non vide', Array.isArray(status.body?.models) && status.body.models.length >= 1);
  check('aucune erreur quand connecté', status.body?.error == null);
  check('latence mesurée', typeof status.body?.latency_ms === 'number');

  const offline = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(DEAD)}`);
  check('serveur absent → 200 + available:false', offline.status === 200 && offline.body?.available === false);
  check('message hors ligne explicite', typeof offline.body?.error === 'string' && offline.body.error.length > 8, offline.body?.error);

  const badUrl = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent('ftp://exemple')}`);
  check('adresse invalide refusée', badUrl.status === 400 && typeof badUrl.body?.error === 'string');

  console.log('\nDétection automatique');
  const discover = await request(`${PLUME}/api/ai/discover?endpoint=${encodeURIComponent(MOCK)}`);
  const found = Array.isArray(discover.body?.servers) ? discover.body.servers.find((s) => s.endpoint === MOCK) : null;
  check('détection → 200', discover.status === 200);
  check(
    'serveur mock détecté avec ses modèles',
    !!found && Array.isArray(found.models) && found.models.includes('mock-llama-3.2-1b'),
    JSON.stringify(found?.models),
  );
  check('latence de détection fournie', !!found && typeof found.latency_ms === 'number');
  check(
    'adresses sondées comptées',
    typeof discover.body?.scanned === 'number' && discover.body.scanned >= 1,
    `${discover.body?.scanned} adresses`,
  );
  const discoverDead = await request(`${PLUME}/api/ai/discover?endpoint=${encodeURIComponent(DEAD)}`);
  check(
    'serveur absent ignoré par la détection',
    discoverDead.status === 200 && !(discoverDead.body?.servers || []).some((s) => s.endpoint === DEAD),
  );
  const discoverBad = await request(`${PLUME}/api/ai/discover?endpoint=${encodeURIComponent('ftp://exemple')}`);
  check('détection, adresse invalide refusée', discoverBad.status === 400);
  const chosen = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(MOCK)}&model=mock-llama-3.2-1b`);
  check(
    'modèle choisi transmis au statut',
    chosen.body?.available === true && chosen.body?.model === 'mock-llama-3.2-1b',
    chosen.body?.model,
  );

  console.log('\nGénération');
  const fixed = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    messages: correctionMessages,
    temperature: 0,
    max_tokens: 128,
    task: 'correct',
  });
  check('correction → 200', fixed.status === 200);
  check('correction appliquée', fixed.body?.content === 'Salut ça va ?', JSON.stringify(fixed.body?.content));
  check('modèle choisi automatiquement', fixed.body?.model === 'mock-llama-3.2-1b', fixed.body?.model);
  check('latence et usage renvoyés', typeof fixed.body?.latency_ms === 'number' && typeof fixed.body?.usage?.completion_tokens === 'number');
  const withModel = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    model: 'mock-llama-3.2-1b',
    messages: correctionMessages,
    temperature: 0,
    max_tokens: 128,
    task: 'correct',
  });
  check(
    'modèle choisi utilisé pour la génération',
    withModel.status === 200 && withModel.body?.model === 'mock-llama-3.2-1b',
    withModel.body?.model,
  );

  const continued = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    messages: [
      { role: 'system', content: 'Continue le texte. Tâche : continuation.' },
      { role: 'user', content: 'Bonjour, ceci est un texte' },
    ],
    temperature: 0.6,
    max_tokens: 28,
  });
  check('suite générée', continued.status === 200 && continued.body?.content?.trim().length > 4, JSON.stringify(continued.body?.content));
  check('suite courte (≤ 14 mots)', continued.body?.content?.trim().split(/\s+/).length <= 14);

  const summary = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    messages: [
      { role: 'system', content: 'Résume. Tâche : résumé.' },
      { role: 'user', content: 'Plume est un éditeur collaboratif en Rust. Il fonctionne hors ligne.' },
    ],
    max_tokens: 128,
  });
  check('résumé généré', summary.status === 200 && summary.body?.content?.startsWith('En bref :'), JSON.stringify(summary.body?.content));

  const asked = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    messages: [
      { role: 'system', content: 'Tu es un assistant. Tâche : question. Instruction : Rends ce texte plus direct' },
      { role: 'user', content: 'Je pense que ce document est très utile.' },
    ],
    max_tokens: 128,
  });
  check('demande libre répondue', asked.status === 200 && typeof asked.body?.content === 'string' && asked.body.content.length > 3);

  console.log('\nFlux SSE (texte au fil de l\'eau)');
  const streamRes = await fetch(`${PLUME}/api/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ endpoint: MOCK, messages: correctionMessages, temperature: 0, max_tokens: 128, task: 'correct', stream: true }),
  });
  const streamType = streamRes.headers.get('content-type') || '';
  const streamEvents = (await streamRes.text())
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => {
      try {
        return JSON.parse(line.slice(5).trim());
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const deltas = streamEvents.filter((e) => typeof e.delta === 'string' && e.delta);
  const doneEvent = streamEvents.find((e) => e.done === true);
  check('flux SSE → 200 text/event-stream', streamRes.status === 200 && streamType.includes('text/event-stream'), streamType);
  check('plusieurs morceaux de texte arrivent', deltas.length >= 2, `${deltas.length} morceaux`);
  check('morceaux recollés = texte complet', deltas.map((e) => e.delta).join('') === 'Salut ça va ?', JSON.stringify(deltas.map((e) => e.delta).join('')));
  check(
    'événement final : texte, modèle, durée et usage',
    doneEvent?.content === 'Salut ça va ?' &&
      doneEvent?.model === 'mock-llama-3.2-1b' &&
      typeof doneEvent?.latency_ms === 'number' &&
      typeof doneEvent?.usage?.completion_tokens === 'number',
  );

  const streamDownRes = await fetch(`${PLUME}/api/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: DEAD, messages: correctionMessages, stream: true }),
  });
  const streamDownBody = await streamDownRes.json().catch(() => ({}));
  check('flux, modèle absent → 502 JSON', streamDownRes.status === 502 && /Connexion refusée/i.test(streamDownBody?.error || ''), streamDownBody?.error);

  const streamErrorRes = await fetch(`${PLUME}/api/ai/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: MOCK, messages: [{ role: 'user', content: '__ECHEC__' }], stream: true }),
  });
  const streamErrorBody = await streamErrorRes.json().catch(() => ({}));
  check('flux, erreur du modèle → 502 JSON', streamErrorRes.status === 502 && /Erreur simulée|refusé/i.test(streamErrorBody?.error || ''), streamErrorBody?.error);

  console.log('\nFichiers statiques (cache)');
  const indexRes = await fetch(`${PLUME}/`);
  const indexHtml = await indexRes.text();
  const indexCache = indexRes.headers.get('cache-control') || '';
  check('index.html jamais mis en cache', indexCache.includes('no-cache'), indexCache);
  check('en-tête nosniff présent', indexRes.headers.get('x-content-type-options') === 'nosniff');
  const assetPath = /\/assets\/[A-Za-z0-9_.-]+\.js/.exec(indexHtml)?.[0];
  if (assetPath) {
    const assetRes = await fetch(`${PLUME}${assetPath}`);
    const assetCache = assetRes.headers.get('cache-control') || '';
    const assetType = assetRes.headers.get('content-type') || '';
    check('fichier haché en cache immuable', assetRes.status === 200 && assetType.includes('javascript') && /immutable/.test(assetCache), `${assetPath} → ${assetCache}`);
  } else {
    check('fichier haché en cache immuable', false, 'aucun fichier /assets/*.js dans index.html');
  }
  const missingAsset = await fetch(`${PLUME}/assets/absent-00000000.js`);
  check(
    'fichier absent en /assets/ non mis en cache',
    missingAsset.status === 404 || /no-cache/.test(missingAsset.headers.get('cache-control') || '') || /text\/html/.test(missingAsset.headers.get('content-type') || ''),
    `HTTP ${missingAsset.status}, ${missingAsset.headers.get('cache-control') || 'sans cache-control'}`,
  );

  console.log('\nErreurs maîtrisées');
  const down = await post(`${PLUME}/api/ai/chat`, { endpoint: DEAD, messages: correctionMessages });
  check('modèle absent → 502', down.status === 502);
  check('erreur de connexion claire', /Connexion refusée/i.test(down.body?.error || ''), down.body?.error);

  const modelError = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    messages: [{ role: 'user', content: '__ECHEC__' }],
  });
  check('erreur du modèle relayée', modelError.status === 502 && /Erreur simulée|refusé/i.test(modelError.body?.error || ''), modelError.body?.error);

  const emptyBody = await post(`${PLUME}/api/ai/chat`, { endpoint: MOCK, messages: [] });
  check('messages vides → 400', emptyBody.status === 400);

  const tooMany = await post(`${PLUME}/api/ai/chat`, {
    endpoint: MOCK,
    messages: [{ role: 'user', content: 'x'.repeat(90000) }],
  });
  check('texte trop long → 400', tooMany.status === 400, tooMany.body?.error);

  console.log('\nTest intégré (bouton « Lancer le test »)');
  const test = await post(`${PLUME}/api/ai/test`, { endpoint: MOCK });
  check('auto-test réussi', test.status === 200 && test.body?.ok === true);
  check('3 vérifications exécutées', Array.isArray(test.body?.checks) && test.body.checks.length === 3);
  check(
    'serveur, modèles et génération OK',
    test.body?.checks?.every((c) => c.ok) === true && /OK/.test(test.body?.checks?.[2]?.detail || ''),
    test.body?.checks?.map((c) => `${c.name}:${c.ok ? 'ok' : 'échec'}`).join(', '),
  );

  const testFail = await post(`${PLUME}/api/ai/test`, { endpoint: DEAD });
  check('auto-test hors ligne → ok:false', testFail.status === 200 && testFail.body?.ok === false);
  check('première vérification en échec explicite', testFail.body?.checks?.[0]?.ok === false && /Connexion refusée/i.test(testFail.body?.checks?.[0]?.detail || ''), testFail.body?.checks?.[0]?.detail);

  const stats = await request(`${MOCK}/__stats`);
  const tasks = stats.body?.byTask || {};
  check('le mock a reçu les tâches', (tasks.correction || 0) >= 1 && (tasks.continuation || 0) >= 1 && (tasks['résumé'] || 0) >= 1, JSON.stringify(tasks));

  if (AUTH) {
    console.log('\nIA en ligne (clé API, /v1, /v1beta/openai)');
    const key = AUTH_KEY;
    const withKey = (value = key) => ({ headers: { 'x-plume-ai-key': value } });
    const authPost = (url, payload, value = key) =>
      request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(value ? { 'x-plume-ai-key': value } : {}) },
        body: JSON.stringify(payload),
      });
    const sNoKey = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(AUTH)}`);
    check(
      'statut sans clé : clé demandée (HTTP 401)',
      sNoKey.status === 200 && sNoKey.body?.available === false && /demande une clé API/i.test(sNoKey.body?.error || '') && /401/.test(sNoKey.body?.error || ''),
      sNoKey.body?.error,
    );
    const sWrong = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(AUTH)}`, withKey('mauvaise-cle'));
    check(
      'statut avec mauvaise clé : clé refusée',
      sWrong.body?.available === false && /Clé API refusée/i.test(sWrong.body?.error || ''),
      sWrong.body?.error,
    );
    const sOk = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(AUTH)}`, withKey());
    check(
      'statut avec clé : modèle en ligne détecté',
      sOk.status === 200 && sOk.body?.available === true && (sOk.body?.models || []).includes('mock-llama-3.2-1b'),
      `${sOk.body?.model} · ${JSON.stringify(sOk.body?.models)}`,
    );
    const sFull = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(`${AUTH}/v1/chat/completions`)}`, withKey());
    check(
      'adresse complète /v1/chat/completions acceptée',
      sFull.status === 200 && sFull.body?.available === true && sFull.body?.endpoint === AUTH,
      `${sFull.body?.endpoint} ${sFull.body?.error || ''}`,
    );
    const sGemini = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(`${AUTH}/v1beta/openai`)}`, withKey());
    check(
      'adresse /v1beta/openai (Gemini) acceptée',
      sGemini.status === 200 && sGemini.body?.available === true && sGemini.body?.endpoint === `${AUTH}/v1beta/openai`,
      `${sGemini.body?.endpoint} ${sGemini.body?.error || ''}`,
    );
    const sGroq = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(`${AUTH}/openai`)}`, withKey());
    check(
      'adresse /openai (Groq) : /v1 ajouté côté serveur',
      sGroq.status === 200 && sGroq.body?.available === true && sGroq.body?.endpoint === `${AUTH}/openai`,
      `${sGroq.body?.endpoint} ${sGroq.body?.error || ''}`,
    );
    const sGroqFull = await request(`${PLUME}/api/ai/status?endpoint=${encodeURIComponent(`${AUTH}/openai/v1/chat/completions`)}`, withKey());
    check(
      'adresse /openai/v1/chat/completions normalisée en /openai',
      sGroqFull.status === 200 && sGroqFull.body?.available === true && sGroqFull.body?.endpoint === `${AUTH}/openai`,
      `${sGroqFull.body?.endpoint} ${sGroqFull.body?.error || ''}`,
    );
    const chatGroq = await authPost(`${PLUME}/api/ai/chat`, { endpoint: `${AUTH}/openai`, messages: correctionMessages, temperature: 0, max_tokens: 128 });
    check('génération via /openai (Groq) → 200', chatGroq.status === 200 && chatGroq.body?.content === 'Salut ça va ?', JSON.stringify(chatGroq.body?.content ?? chatGroq.body?.error));
    const htmlServer = await new Promise((resolve) => {
      const srv = http.createServer((_req, res) => {
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>502 Bad Gateway</body></html>');
      });
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const chatHtml = await authPost(`${PLUME}/api/ai/chat`, { endpoint: `http://127.0.0.1:${htmlServer.address().port}`, messages: correctionMessages }, 'une-cle');
    htmlServer.close();
    check(
      'amont en panne (HTML 502) → message HTTP clair',
      chatHtml.status === 502 && /refusé la requête : HTTP 502/i.test(chatHtml.body?.error || ''),
      chatHtml.body?.error,
    );
    const longKey = await authPost(`${PLUME}/api/ai/chat`, { endpoint: AUTH, messages: correctionMessages }, 'x'.repeat(401));
    check(
      'clé API trop longue → 400 explicite',
      longKey.status === 400 && /trop longue/i.test(longKey.body?.error || ''),
      longKey.body?.error,
    );
    const chatOk = await authPost(`${PLUME}/api/ai/chat`, { endpoint: AUTH, messages: correctionMessages, temperature: 0, max_tokens: 128 });
    check('génération en ligne avec clé → 200', chatOk.status === 200 && chatOk.body?.content === 'Salut ça va ?', JSON.stringify(chatOk.body?.content ?? chatOk.body?.error));
    const chatGemini = await authPost(`${PLUME}/api/ai/chat`, { endpoint: `${AUTH}/v1beta/openai`, model: 'mock-llama-3.2-1b', messages: correctionMessages });
    check('génération via /v1beta/openai → 200', chatGemini.status === 200 && chatGemini.body?.content === 'Salut ça va ?', JSON.stringify(chatGemini.body?.content ?? chatGemini.body?.error));
    const chatNoKey = await authPost(`${PLUME}/api/ai/chat`, { endpoint: AUTH, messages: correctionMessages }, '');
    check('génération sans clé → 502, clé demandée', chatNoKey.status === 502 && /demande une clé API/i.test(chatNoKey.body?.error || ''), chatNoKey.body?.error);
    const chatWrong = await authPost(`${PLUME}/api/ai/chat`, { endpoint: AUTH, messages: correctionMessages }, 'mauvaise-cle');
    check('génération avec mauvaise clé → 502, clé refusée', chatWrong.status === 502 && /Clé API refusée/i.test(chatWrong.body?.error || ''), chatWrong.body?.error);
    const streamRes = await fetch(`${PLUME}/api/ai/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'x-plume-ai-key': key },
      body: JSON.stringify({ endpoint: AUTH, messages: correctionMessages, stream: true }),
    });
    const streamText = await streamRes.text();
    check(
      'flux SSE en ligne avec clé',
      streamRes.status === 200 && streamText.includes('"done":true') && streamText.includes('Salut ça va ?'),
      streamText.slice(0, 90),
    );
    const discNoKey = await request(`${PLUME}/api/ai/discover?endpoint=${encodeURIComponent(AUTH)}`);
    check('détection sans clé : serveur en ligne ignoré', !(discNoKey.body?.servers || []).some((s) => s.endpoint === AUTH));
    const discKey = await request(`${PLUME}/api/ai/discover?endpoint=${encodeURIComponent(AUTH)}`, withKey());
    check(
      'détection avec clé : serveur en ligne listé',
      (discKey.body?.servers || []).some((s) => s.endpoint === AUTH && (s.models || []).includes('mock-llama-3.2-1b')),
    );
    const testOk = await request(`${PLUME}/api/ai/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plume-ai-key': key },
      body: JSON.stringify({ endpoint: AUTH }),
    });
    check(
      'auto-test en ligne : 3 vérifications OK',
      testOk.status === 200 && testOk.body?.ok === true && testOk.body?.checks?.length === 3 && testOk.body.checks.every((c) => c.ok),
      testOk.body?.checks?.map((c) => `${c.name}:${c.ok ? 'ok' : 'échec'} (${c.detail})`).join(' | '),
    );
    const testNoKey = await request(`${PLUME}/api/ai/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: AUTH }),
    });
    check(
      'auto-test sans clé : échec clair',
      testNoKey.status === 200 && testNoKey.body?.ok === false && /demande une clé API/i.test(testNoKey.body?.checks?.[0]?.detail || ''),
      testNoKey.body?.checks?.[0]?.detail,
    );
    const authStats = await request(`${AUTH}/__stats`);
    check(
      'le mock en ligne a reçu la clé Bearer',
      authStats.body?.authOk >= 8 && authStats.body?.authFails >= 3,
      `authOk=${authStats.body?.authOk} authFails=${authStats.body?.authFails}`,
    );
  } else {
    console.log('\nIA en ligne : ignoré (--auth absent)');
  }

  console.log(`\nRésultat : ${passed} réussi(s), ${failed} échec(s)`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('Test interrompu :', err?.message || err);
  process.exit(1);
});
