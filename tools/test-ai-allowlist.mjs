#!/usr/bin/env node
// Vérifie la liste blanche IA (AI_ALLOWED_ENDPOINTS) et les salles non listées
// (PLUME_UNLISTED_ROOMS), utilisées pour un déploiement public.
//
// Prérequis : un mock (node tools/mock-llama.mjs --port 8099) et quatre serveurs Plume :
//   # mode normal (comportement local inchangé)
//   PORT=3000 WEB_DIR=web/dist DATA_DIR=/tmp/plume-open ./server/target/release/plume-server &
//   # assistant coupé (« off » ; vide, none et disabled sont équivalents)
//   PORT=3002 WEB_DIR=web/dist DATA_DIR=/tmp/plume-off AI_ALLOWED_ENDPOINTS=off ./server/target/release/plume-server &
//   # assistant limité au mock
//   PORT=3003 WEB_DIR=web/dist DATA_DIR=/tmp/plume-on AI_ALLOWED_ENDPOINTS=http://127.0.0.1:8099 ./server/target/release/plume-server &
//   # salles non listées (optionnel, --unlisted)
//   PORT=3004 WEB_DIR=web/dist DATA_DIR=/tmp/plume-unlisted PLUME_UNLISTED_ROOMS=1 ./server/target/release/plume-server &
//   node tools/test-ai-allowlist.mjs
//
// Options : --open <url> --disabled <url> --restricted <url> --mock <url>
//           --unlisted <url> --other-mock-port <port>
// Le test lance lui-même un second mock (port 8100 par défaut) pour vérifier que le
// serveur limité ne le sonde jamais (compteur « probes » de /__stats).

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const OPEN = arg('open', process.env.PLUME_OPEN || 'http://127.0.0.1:3000').replace(/\/$/, '');
const DISABLED = arg('disabled', process.env.PLUME_DISABLED || 'http://127.0.0.1:3002').replace(/\/$/, '');
const RESTRICTED = arg('restricted', process.env.PLUME_RESTRICTED || 'http://127.0.0.1:3003').replace(/\/$/, '');
const UNLISTED = arg('unlisted', process.env.PLUME_UNLISTED || '').replace(/\/$/, '');
const MOCK = arg('mock', 'http://127.0.0.1:8099').replace(/\/$/, '');
const OTHER_PORT = Number(arg('other-mock-port', '8100'));
const OTHER = `http://127.0.0.1:${OTHER_PORT}`;
const here = path.dirname(fileURLToPath(import.meta.url));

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

async function req(url, init) {
  const res = await fetch(url, init);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const post = (url, payload, headers = {}) =>
  req(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });

const MESSAGES = [{ role: 'user', content: 'Dis bonjour en un mot.' }];
const q = encodeURIComponent;

async function startOtherMock() {
  const child = spawn(
    process.execPath,
    [path.join(here, 'mock-llama.mjs'), '--port', String(OTHER_PORT), '--models', 'mock-other-1b'],
    { stdio: 'ignore' },
  );
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`${OTHER}/health`);
      if (res.ok) return child;
    } catch {
      /* pas encore prêt */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`Le second mock n’a pas démarré sur ${OTHER}`);
}

async function main() {
  const otherMock = await startOtherMock();

  try {
    console.log('Serveur avec assistant coupé (AI_ALLOWED_ENDPOINTS=off)');
    const offDiscover = await req(`${DISABLED}/api/ai/discover`);
    check(
      'découverte vide et signalée coupée',
      offDiscover.status === 200 &&
        offDiscover.body?.ai_disabled === true &&
        offDiscover.body?.servers?.length === 0 &&
        offDiscover.body?.scanned === 0,
      JSON.stringify(offDiscover.body),
    );
    const offDiscoverCustom = await req(`${DISABLED}/api/ai/discover?endpoint=${q(MOCK)}`);
    check(
      'découverte avec adresse : rien n’est sondé',
      offDiscoverCustom.status === 200 &&
        offDiscoverCustom.body?.ai_disabled === true &&
        offDiscoverCustom.body?.servers?.length === 0,
    );
    const offStatus = await req(`${DISABLED}/api/ai/status`);
    check(
      'état : indisponible, message clair',
      offStatus.status === 200 && offStatus.body?.available === false && /désactivé/.test(offStatus.body?.error || ''),
      offStatus.body?.error,
    );
    const offStatusCustom = await req(`${DISABLED}/api/ai/status?endpoint=${q(MOCK)}`);
    check(
      'état avec adresse personnalisée : indisponible',
      offStatusCustom.status === 200 && offStatusCustom.body?.available === false && /désactivé/.test(offStatusCustom.body?.error || ''),
    );
    const offChat = await post(`${DISABLED}/api/ai/chat`, { endpoint: MOCK, messages: MESSAGES });
    check('génération refusée', offChat.status === 400 && /désactivé/.test(offChat.body?.error || ''), `${offChat.status} ${offChat.body?.error}`);
    const offStream = await post(`${DISABLED}/api/ai/chat`, { endpoint: MOCK, messages: MESSAGES, stream: true });
    check('flux refusé', offStream.status === 400 && /désactivé/.test(offStream.body?.error || ''));
    const offTest = await post(`${DISABLED}/api/ai/test`, { endpoint: MOCK });
    check('test intégré refusé', offTest.status === 400 && /désactivé/.test(offTest.body?.error || ''));

    console.log('\nServeur limité à une liste blanche (AI_ALLOWED_ENDPOINTS = mock)');
    await post(`${OTHER}/__reset`, {});
    const rDiscover = await req(`${RESTRICTED}/api/ai/discover`);
    const endpoints = (rDiscover.body?.servers || []).map((s) => s.endpoint);
    check(
      'détection : seule l’adresse autorisée est trouvée',
      rDiscover.status === 200 && rDiscover.body?.ai_disabled === false && endpoints.length === 1 && endpoints[0] === MOCK,
      endpoints.join(', '),
    );
    check('détection : l’autre mock vivant n’apparaît pas', !endpoints.includes(OTHER), OTHER);
    const rDiscoverOther = await req(`${RESTRICTED}/api/ai/discover?endpoint=${q(OTHER)}`);
    check(
      'découverte avec une adresse refusée : liste blanche renvoyée',
      rDiscoverOther.status === 200 &&
        rDiscoverOther.body?.servers?.length === 1 &&
        rDiscoverOther.body?.servers?.[0]?.endpoint === MOCK &&
        !rDiscoverOther.body?.servers?.some((s) => s.endpoint === OTHER),
    );
    const rStatus = await req(`${RESTRICTED}/api/ai/status`);
    check(
      'état par défaut : première adresse autorisée',
      rStatus.status === 200 && rStatus.body?.available === true && rStatus.body?.endpoint === MOCK,
      `${rStatus.body?.endpoint} · ${rStatus.body?.model}`,
    );
    const rStatusOther = await req(`${RESTRICTED}/api/ai/status?endpoint=${q(OTHER)}`);
    check('état d’une adresse refusée', rStatusOther.status === 400 && /non autorisée/.test(rStatusOther.body?.error || ''), `${rStatusOther.status} ${rStatusOther.body?.error}`);
    const rChatOther = await post(`${RESTRICTED}/api/ai/chat`, { endpoint: OTHER, messages: MESSAGES });
    check('génération vers une adresse refusée', rChatOther.status === 400 && /non autorisée/.test(rChatOther.body?.error || ''));
    const rStreamOther = await post(`${RESTRICTED}/api/ai/chat`, { endpoint: `${OTHER}/`, messages: MESSAGES, stream: true });
    check('flux vers une adresse refusée', rStreamOther.status === 400 && /non autorisée/.test(rStreamOther.body?.error || ''));
    const rTestOther = await post(`${RESTRICTED}/api/ai/test`, { endpoint: OTHER });
    check('test intégré vers une adresse refusée', rTestOther.status === 400 && /non autorisée/.test(rTestOther.body?.error || ''));
    const rChat = await post(`${RESTRICTED}/api/ai/chat`, { endpoint: MOCK, messages: MESSAGES });
    check(
      'génération vers l’adresse autorisée',
      rChat.status === 200 && typeof rChat.body?.content === 'string' && rChat.body.content.length > 0,
      typeof rChat.body?.content === 'string' ? rChat.body.content.slice(0, 40) : rChat.body?.error,
    );
    const rChatNorm = await post(`${RESTRICTED}/api/ai/chat`, { endpoint: `${MOCK}/v1/`, messages: MESSAGES });
    check('adresse autorisée écrite avec /v1/ : normalisée et acceptée', rChatNorm.status === 200);
    const otherStats = await req(`${OTHER}/__stats`);
    check(
      'l’autre mock vivant n’a reçu aucune sonde ni requête',
      otherStats.body?.probes === 0 && otherStats.body?.requests === 0,
      `${otherStats.body?.probes} sonde(s), ${otherStats.body?.requests} requête(s)`,
    );
    const mockStats = await req(`${MOCK}/__stats`);
    check('le mock autorisé a bien été sondé', (mockStats.body?.probes || 0) >= 1, `${mockStats.body?.probes} sonde(s)`);

    console.log('\nServeur normal (AI_ALLOWED_ENDPOINTS absente)');
    const oDiscover = await req(`${OPEN}/api/ai/discover`);
    check(
      'découverte ouverte',
      oDiscover.status === 200 && oDiscover.body?.ai_disabled === false && Array.isArray(oDiscover.body?.servers),
      `${oDiscover.body?.servers?.length} serveur(s)`,
    );
    const oDiscoverCustom = await req(`${OPEN}/api/ai/discover?endpoint=${q(MOCK)}`);
    check(
      'découverte avec adresse libre',
      oDiscoverCustom.status === 200 && (oDiscoverCustom.body?.servers || []).some((s) => s.endpoint === MOCK),
    );
    const oStatus = await req(`${OPEN}/api/ai/status?endpoint=${q(MOCK)}`);
    check('adresse libre acceptée', oStatus.status === 200 && oStatus.body?.available === true && oStatus.body?.endpoint === MOCK);
    const oChat = await post(`${OPEN}/api/ai/chat`, { endpoint: MOCK, messages: MESSAGES });
    check('génération acceptée', oChat.status === 200 && typeof oChat.body?.content === 'string');

    if (UNLISTED) {
      console.log('\nSalles non listées (PLUME_UNLISTED_ROOMS=1)');
      const created = await post(`${UNLISTED}/api/rooms`, {});
      const id = created.body?.room?.id;
      const key = created.body?.key;
      check('création de salle', (created.status === 200 || created.status === 201) && Boolean(id) && Boolean(key), `${created.status} ${id}`);
      const anon = await req(`${UNLISTED}/api/rooms`);
      const anonIds = (anon.body?.rooms || []).map((r) => r.room.id);
      check('liste anonyme : la nouvelle salle n’apparaît pas', anon.status === 200 && !anonIds.includes(id), `${anonIds.length} salle(s)`);
      const known = await req(`${UNLISTED}/api/rooms`, { headers: { 'x-plume-keys': JSON.stringify({ [id]: key }) } });
      const found = (known.body?.rooms || []).find((r) => r.room.id === id);
      check('liste avec clé : la salle apparaît en édition', Boolean(found) && found.role === 'edit');
      const view = await req(`${UNLISTED}/api/rooms/${id}`);
      check('accès par lien sans clé : lecture seule', view.status === 200 && view.body?.role === 'view');
    } else {
      console.log('\nSalles non listées : ignoré (--unlisted absent)');
    }

    console.log(`\nRésultat : ${passed} réussi(s), ${failed} échec(s)`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    otherMock.kill();
  }
}

main().catch((err) => {
  console.error('Test interrompu :', err?.message || err);
  process.exit(1);
});
