#!/usr/bin/env node
// Test de la détection des modèles (replis Ollama / llama.cpp, formats de liste)
// et des modèles .gguf trouvés dans un dossier, avec démarrage de llama-server.
//
// Prérequis (trois serveurs Plume avec le binaire courant) :
//   # mode local ouvert, sans dossier ni binaire llama-server
//   PORT=3010 WEB_DIR=web/dist DATA_DIR=/tmp/plume-m-open ./server/target/release/plume-server &
//   # liste blanche + dossier autorisé + llama-server, sans AI_ALLOW_MODEL_LAUNCH
//   # (sécurité, scan, démarrage refusé)
//   PORT=3011 WEB_DIR=web/dist DATA_DIR=/tmp/plume-m-restricted \
//     AI_ALLOWED_ENDPOINTS=http://127.0.0.1:8097 AI_MODELS_DIR=/tmp/plume-models-test \
//     LLAMA_SERVER_BIN=/chemin/llama-server ./server/target/release/plume-server &
//   # liste blanche + dossier des vrais .gguf + llama-server + AI_ALLOW_MODEL_LAUNCH=1
//   # (démarrage réel)
//   PORT=3012 WEB_DIR=web/dist DATA_DIR=/tmp/plume-m-launch \
//     AI_ALLOWED_ENDPOINTS=http://127.0.0.1:8097 AI_MODELS_DIR=/tmp/models \
//     LLAMA_SERVER_BIN=/chemin/llama-server AI_ALLOW_MODEL_LAUNCH=1 \
//     ./server/target/release/plume-server &
//   node tools/test-ai-models.mjs --launch-gguf /tmp/models/qwen2.5-0.5b-instruct-q4_k_m.gguf
//   # mode local avec un dossier personnel contenant le cache Hugging Face
//   # (~/.cache/huggingface/hub) et l’ancien dossier LOCALAPPDATA (Windows) :
//   # le test crée /tmp/plume-hf-home ; lancer Plume avec un HOME « Git Bash » qui
//   # n’existe pas (HOME=/c/Users/ruhtr) et USERPROFILE=/tmp/plume-hf-home, plus
//   # LOCALAPPDATA, sans AI_MODELS_DIR, AI_ALLOWED_ENDPOINTS, HF_HOME ni HF_HUB_CACHE
//   HOME=/c/Users/ruhtr USERPROFILE=/tmp/plume-hf-home LOCALAPPDATA=/tmp/plume-hf-home/AppData/Local \
//     PORT=3013 WEB_DIR=web/dist DATA_DIR=/tmp/plume-m-hf ./server/target/release/plume-server &
//   node tools/test-ai-models.mjs --hfcache http://127.0.0.1:3013 \
//     --launch-gguf /tmp/models/qwen2.5-0.5b-instruct-q4_k_m.gguf
//   # mode local sans LLAMA_SERVER_BIN : llama-server trouvé seul dans un dossier
//   # d’installation (le test crée /tmp/plume-launch-home/llama.cpp/build/bin/Release/
//   # llama-server, lien vers --llama-bin ; lancer Plume avec HOME=/tmp/plume-launch-home,
//   # sans LLAMA_SERVER_BIN, AI_ALLOWED_ENDPOINTS ni AI_MODELS_DIR)
//   HOME=/tmp/plume-launch-home PORT=3014 WEB_DIR=web/dist DATA_DIR=/tmp/plume-m-auto \
//     ./server/target/release/plume-server &
//   node tools/test-ai-models.mjs --autodetect http://127.0.0.1:3014 \
//     --llama-bin /tmp/llama/llama-b13710/llama-server \
//     --launch-gguf /tmp/models/qwen2.5-0.5b-instruct-q4_k_m.gguf
//
// Le test lance lui-même quatre mocks (8097 OpenAI autorisé, 8096 Ollama, 8095 /props,
// 8094 models[]). Options : --open --restricted --launch --hfcache --hf-home --root
// --autodetect --launch-home --llama-bin --launch-gguf --openai --ollama --props
// --models-fmt.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const OPEN = arg('open', process.env.PLUME_OPEN || 'http://127.0.0.1:3010').replace(/\/$/, '');
const RESTRICTED = arg('restricted', process.env.PLUME_RESTRICTED || 'http://127.0.0.1:3011').replace(/\/$/, '');
const LAUNCH = arg('launch', process.env.PLUME_LAUNCH || 'http://127.0.0.1:3012').replace(/\/$/, '');
const HFCACHE = arg('hfcache', process.env.PLUME_HFCACHE || '').replace(/\/$/, '');
const AUTODETECT = arg('autodetect', process.env.PLUME_AUTODETECT || '').replace(/\/$/, '');
const LAUNCH_HOME = path.resolve(arg('launch-home', '/tmp/plume-launch-home'));
const LLAMA_BIN = arg('llama-bin', '/tmp/llama/llama-b13710/llama-server');
const HF_HOME_TEST = path.resolve(arg('hf-home', '/tmp/plume-hf-home'));
const ROOT = path.resolve(arg('root', '/tmp/plume-models-test'));
const LAUNCH_GGUF = arg('launch-gguf', '');
const OPENAI = arg('openai', 'http://127.0.0.1:8097').replace(/\/$/, '');
const OLLAMA = arg('ollama', 'http://127.0.0.1:8096').replace(/\/$/, '');
const PROPS = arg('props', 'http://127.0.0.1:8095').replace(/\/$/, '');
const MODELS_FMT = arg('models-fmt', 'http://127.0.0.1:8094').replace(/\/$/, '');
const here = path.dirname(fileURLToPath(import.meta.url));
const q = encodeURIComponent;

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

const post = (url, payload) =>
  req(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });

function portOf(url) {
  return Number(new URL(url).port);
}

async function startMock(port, mode, models) {
  const child = spawn(
    process.execPath,
    [path.join(here, 'mock-llama.mjs'), '--port', String(port), '--mode', mode, '--models', models],
    { stdio: 'ignore' },
  );
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return child;
    } catch {
      /* pas encore prêt */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`Le mock ${mode} n’a pas démarré sur ${port}`);
}

function buildFolders() {
  fs.rmSync(ROOT, { recursive: true, force: true });
  const models = path.join(ROOT, 'models');
  const sub = path.join(models, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(models, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(models, 'alpha.gguf'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(sub, 'beta.GGUF'), Buffer.alloc(2000));
  fs.writeFileSync(path.join(sub, 'gamma-00001-of-00002.gguf'), Buffer.alloc(3000));
  fs.writeFileSync(path.join(sub, 'gamma-00002-of-00002.gguf'), Buffer.alloc(10));
  fs.writeFileSync(path.join(models, 'notes.txt'), 'pas un modèle');
  fs.writeFileSync(path.join(models, '.cache.gguf'), Buffer.alloc(10));
  fs.writeFileSync(path.join(models, '.hidden', 'hidden.gguf'), Buffer.alloc(10));
  fs.symlinkSync(path.join(models, 'alpha.gguf'), path.join(models, 'link.gguf'));

  // Dépôt façon cache Hugging Face : blobs/ (cible sans extension, leurre .gguf),
  // snapshots/<commit>/nom.gguf en lien vers blobs/, partie 2 ignorée.
  const repo = path.join(models, 'models--org--demo');
  fs.mkdirSync(path.join(repo, 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'refs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'snapshots', 'c0ffee'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'blobs', 'sha256delta'), Buffer.alloc(4000));
  fs.writeFileSync(path.join(repo, 'blobs', 'decoy.gguf'), Buffer.alloc(10));
  fs.writeFileSync(path.join(repo, 'refs', 'main'), 'c0ffee');
  fs.symlinkSync('../../blobs/sha256delta', path.join(repo, 'snapshots', 'c0ffee', 'Delta-Q4_K_M.gguf'));
  fs.symlinkSync('../../blobs/sha256delta', path.join(repo, 'snapshots', 'c0ffee', 'Delta-00002-of-00002.gguf'));
  const deltaSnapshot = path.join(repo, 'snapshots', 'c0ffee', 'Delta-Q4_K_M.gguf');

  const outside = `/tmp/plume-models-outside-${process.pid}`;
  fs.rmSync(outside, { recursive: true, force: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'outside.gguf'), Buffer.alloc(500));
  fs.symlinkSync(outside, path.join(models, 'escape'));
  return { outside, alpha: path.join(models, 'alpha.gguf'), notes: path.join(models, 'notes.txt'), delta: deltaSnapshot };
}

// Dossier personnel de test : cache Hugging Face (~/.cache/huggingface/hub) et ancien
// dossier LOCALAPPDATA (Windows) avec un deuxième modèle.
function buildHfHome() {
  fs.rmSync(HF_HOME_TEST, { recursive: true, force: true });
  const hub = path.join(HF_HOME_TEST, '.cache', 'huggingface', 'hub');
  const repo = path.join(hub, 'models--Qwen--Echo-1.5B-GGUF');
  fs.mkdirSync(path.join(repo, 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'refs'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'snapshots', 'a1b2c3'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'blobs', 'blob-sha-echo'), Buffer.alloc(5000));
  fs.writeFileSync(path.join(repo, 'blobs', 'weights.gguf'), Buffer.alloc(10));
  fs.writeFileSync(path.join(repo, 'refs', 'main'), 'a1b2c3');
  fs.symlinkSync('../../blobs/blob-sha-echo', path.join(repo, 'snapshots', 'a1b2c3', 'Echo-1.5B-Q4_K_M.gguf'));
  fs.writeFileSync(path.join(repo, 'snapshots', 'a1b2c3', 'tokenizer.json'), '{}');
  fs.mkdirSync(path.join(hub, 'models--Qwen--Echo-1.5B-GGUF', 'snapshots', 'a1b2c3', '.no_exist'), { recursive: true });
  const appdata = path.join(HF_HOME_TEST, 'AppData', 'Local', 'huggingface', 'hub');
  const extra = path.join(appdata, 'models--local--extra', 'snapshots', 'c1');
  fs.mkdirSync(extra, { recursive: true });
  fs.writeFileSync(path.join(extra, 'Extra-0.5B-Q8_0.gguf'), Buffer.alloc(1200));
  const hubReal = fs.realpathSync(hub);
  return {
    home: HF_HOME_TEST,
    hub: hubReal,
    appdata: fs.realpathSync(appdata),
    echo: path.join(hubReal, 'models--Qwen--Echo-1.5B-GGUF', 'snapshots', 'a1b2c3', 'Echo-1.5B-Q4_K_M.gguf'),
    blob: path.join(hubReal, 'models--Qwen--Echo-1.5B-GGUF', 'blobs', 'blob-sha-echo'),
  };
}

const mocks = [];

async function main() {
  const files = buildFolders();
  files.hf = buildHfHome();
  mocks.push(await startMock(portOf(OPENAI), 'openai', 'allowed-model-1b'));
  mocks.push(await startMock(portOf(OLLAMA), 'ollama', 'mistral:7b-instruct'));
  mocks.push(await startMock(portOf(PROPS), 'props', 'qwen-props-7b'));
  mocks.push(await startMock(portOf(MODELS_FMT), 'llama-models', 'llama-models-3b'));

  try {
    console.log('Serveur local ouvert (sans liste blanche ni dossier imposé)');
    const dOllama = await req(`${OPEN}/api/ai/discover?endpoint=${q(OLLAMA)}`);
    const sOllama = (dOllama.body?.servers || []).find((s) => s.endpoint === OLLAMA);
    check(
      'Ollama sans /v1/models : détecté par /api/tags',
      dOllama.status === 200 && !!sOllama && sOllama.models.includes('mistral:7b-instruct'),
      JSON.stringify(sOllama?.models),
    );
    const dProps = await req(`${OPEN}/api/ai/discover?endpoint=${q(PROPS)}`);
    const sProps = (dProps.body?.servers || []).find((s) => s.endpoint === PROPS);
    check(
      'llama.cpp sans /v1/models : détecté par /props',
      dProps.status === 200 &&
        !!sProps &&
        sProps.models.includes('/models/qwen-props-7b') &&
        sProps.models.includes('qwen-props-7b'),
      JSON.stringify(sProps?.models),
    );
    const dFmt = await req(`${OPEN}/api/ai/discover?endpoint=${q(MODELS_FMT)}`);
    const sFmt = (dFmt.body?.servers || []).find((s) => s.endpoint === MODELS_FMT);
    check(
      'liste « models[].name » (sans data[]) reconnue',
      dFmt.status === 200 && !!sFmt && sFmt.models.includes('llama-models-3b'),
      JSON.stringify(sFmt?.models),
    );
    check(
      'découverte : dossier autorisé, pas de llama-server',
      dOllama.body?.folder_enabled === true &&
        dOllama.body?.can_launch === false &&
        dOllama.body?.models_dir === '' &&
        dOllama.body?.managed_endpoint === '',
      `folder_enabled=${dOllama.body?.folder_enabled} can_launch=${dOllama.body?.can_launch}`,
    );
    const stOllama = await req(`${OPEN}/api/ai/status?endpoint=${q(OLLAMA)}`);
    check(
      'statut via /api/tags : disponible avec le bon modèle',
      stOllama.status === 200 && stOllama.body?.available === true && stOllama.body?.model === 'mistral:7b-instruct',
      `${stOllama.body?.available} ${stOllama.body?.model}`,
    );
    const stProps = await req(`${OPEN}/api/ai/status?endpoint=${q(PROPS)}`);
    check(
      'statut via /props : disponible, deux identifiants',
      stProps.status === 200 && stProps.body?.available === true && stProps.body?.models?.length === 2,
      JSON.stringify(stProps.body?.models),
    );

    console.log('\nDossier .gguf : analyse (mode local)');
    const scan = await req(`${OPEN}/api/ai/folder?folder=${q(ROOT)}`);
    const names = (scan.body?.models || []).map((m) => m.name);
    check(
      'analyse récursive : .gguf trouvés, triés, sans doublon ni partie 2',
      scan.status === 200 && JSON.stringify(names) === JSON.stringify(['alpha.gguf', 'beta.GGUF', 'Delta-Q4_K_M.gguf', 'gamma-00001-of-00002.gguf']),
      JSON.stringify(names),
    );
    const delta = (scan.body?.models || []).find((m) => m.name === 'Delta-Q4_K_M.gguf');
    check(
      'dépôt Hugging Face : lien snapshot en .gguf gardé, taille de la cible, blobs/ et leurre ignorés',
      delta?.path === files.delta && delta?.size === 4000 && !(scan.body?.models || []).some((m) => /[\\/]blobs[\\/]|decoy|00002-of-00002/i.test(m.path)),
      `${delta?.path} · ${delta?.size}`,
    );
    const launchDelta = await post(`${OPEN}/api/ai/launch`, { model: files.delta });
    check(
      'démarrage d’un lien snapshot : validation acceptée (seul llama-server manque)',
      launchDelta.status === 400 && /llama-server introuvable/i.test(launchDelta.body?.error || ''),
      `${launchDelta.status} ${launchDelta.body?.error}`,
    );
    check(
      'tailles et chemins absolus fournis',
      scan.body?.models?.every((m) => path.isAbsolute(m.path) && typeof m.size === 'number') &&
        scan.body.models[0].size === 1000 &&
        scan.body.models[1].size === 2000,
      JSON.stringify((scan.body?.models || []).map((m) => m.size)),
    );
    check('fichier caché, dossier caché, texte et lien de dossier ignorés', !names.includes('hidden.gguf') && !names.includes('notes.txt') && !names.includes('outside.gguf'));
    check('analyse : can_launch false sans llama-server', scan.body?.can_launch === false && scan.body?.truncated === false);
    const scanEmpty = await req(`${OPEN}/api/ai/folder`);
    check(
      'dossier par défaut sans AI_MODELS_DIR → 400 explicite, ou cache Hugging Face du poste',
      scanEmpty.status === 400
        ? /Indiquez un dossier/.test(scanEmpty.body?.error || '')
        : scanEmpty.status === 200 && Array.isArray(scanEmpty.body?.models) && /huggingface/.test(scanEmpty.body?.folder || ''),
      `${scanEmpty.status} ${scanEmpty.body?.error || scanEmpty.body?.folder}`,
    );
    const scanMissing = await req(`${OPEN}/api/ai/folder?folder=${q(path.join(ROOT, 'absent'))}`);
    check('dossier absent → 400', scanMissing.status === 400 && /introuvable/i.test(scanMissing.body?.error || ''), scanMissing.body?.error);
    const scanFile = await req(`${OPEN}/api/ai/folder?folder=${q(files.alpha)}`);
    check('chemin d’un fichier → 400', scanFile.status === 400 && /pas un dossier/i.test(scanFile.body?.error || ''), scanFile.body?.error);
    const launchOpen = await post(`${OPEN}/api/ai/launch`, { model: files.alpha });
    check(
      'démarrage sans llama-server → 400 clair',
      launchOpen.status === 400 && /llama-server introuvable/i.test(launchOpen.body?.error || ''),
      `${launchOpen.status} ${launchOpen.body?.error}`,
    );
    const launchTxtOpen = await post(`${OPEN}/api/ai/launch`, { model: files.notes });
    check(
      'démarrage (mode local) : fichier non .gguf → 400',
      launchTxtOpen.status === 400 && /pas un modèle \.gguf/i.test(launchTxtOpen.body?.error || ''),
      launchTxtOpen.body?.error,
    );
    const launchMissingOpen = await post(`${OPEN}/api/ai/launch`, { model: path.join(ROOT, 'models', 'absent.gguf') });
    check(
      'démarrage (mode local) : fichier absent → 400 introuvable',
      launchMissingOpen.status === 400 && /introuvable/i.test(launchMissingOpen.body?.error || ''),
      launchMissingOpen.body?.error,
    );
    const launchDirOpen = await post(`${OPEN}/api/ai/launch`, { model: path.join(ROOT, 'models') });
    check(
      'démarrage (mode local) : dossier → 400 pas un fichier',
      launchDirOpen.status === 400 && /pas un fichier/i.test(launchDirOpen.body?.error || ''),
      launchDirOpen.body?.error,
    );
    const stopOpen = await post(`${OPEN}/api/ai/stop`, {});
    check('arrêt sans serveur géré → 200', stopOpen.status === 200 && stopOpen.body?.ok === true);

    console.log('\nListe blanche + dossier autorisé (AI_MODELS_DIR + LLAMA_SERVER_BIN, sans AI_ALLOW_MODEL_LAUNCH)');
    // Lien .gguf vers un fichier hors racine : il ne doit pas apparaître dans l’analyse autorisée.
    fs.symlinkSync(path.join(files.outside, 'outside.gguf'), path.join(ROOT, 'models', 'escape-file.gguf'));
    const rDiscover = await req(`${RESTRICTED}/api/ai/discover`);
    const rEndpoints = (rDiscover.body?.servers || []).map((s) => s.endpoint);
    check(
      'découverte : seule l’adresse autorisée est sondée',
      rDiscover.status === 200 && rEndpoints.length === 1 && rEndpoints[0] === OPENAI,
      rEndpoints.join(', '),
    );
    check(
      'découverte : dossier autorisé, llama-server présent mais démarrage non autorisé',
      rDiscover.body?.folder_enabled === true &&
        rDiscover.body?.can_launch === false &&
        rDiscover.body?.managed_endpoint === '' &&
        path.resolve(rDiscover.body?.models_dir || '') === ROOT,
      `models_dir=${rDiscover.body?.models_dir} can_launch=${rDiscover.body?.can_launch}`,
    );
    const rDiscoverOther = await req(`${RESTRICTED}/api/ai/discover?endpoint=${q(OLLAMA)}`);
    check(
      'découverte avec adresse libre : l’autre mock reste invisible',
      !(rDiscoverOther.body?.servers || []).some((s) => s.endpoint === OLLAMA),
    );
    const rStatusOther = await req(`${RESTRICTED}/api/ai/status?endpoint=${q(OLLAMA)}`);
    check('statut d’une adresse non autorisée → 400', rStatusOther.status === 400 && /non autorisée/.test(rStatusOther.body?.error || ''));
    const rScanDefault = await req(`${RESTRICTED}/api/ai/folder`);
    const rNames = (rScanDefault.body?.models || []).map((m) => m.name);
    check(
      'dossier par défaut = AI_MODELS_DIR : 4 modèles dont le snapshot Hugging Face',
      rScanDefault.status === 200 &&
        JSON.stringify(rNames) === JSON.stringify(['alpha.gguf', 'beta.GGUF', 'Delta-Q4_K_M.gguf', 'gamma-00001-of-00002.gguf']) &&
        path.resolve(rScanDefault.body?.folder || '') === ROOT,
      `${rScanDefault.body?.folder} · ${JSON.stringify(rNames)}`,
    );
    const rLaunchDelta = await post(`${RESTRICTED}/api/ai/launch`, { model: files.delta });
    check(
      'lien snapshot sous la racine : validation acceptée, démarrage refusé sans AI_ALLOW_MODEL_LAUNCH',
      rLaunchDelta.status === 403 && /désactivé/i.test(rLaunchDelta.body?.error || ''),
      `${rLaunchDelta.status} ${rLaunchDelta.body?.error}`,
    );
    check(
      'lien .gguf vers l’extérieur de la racine masqué',
      rScanDefault.status === 200 && !(rScanDefault.body?.models || []).some((m) => /escape|outside/i.test(`${m.name} ${m.path}`)),
      JSON.stringify((rScanDefault.body?.models || []).map((m) => m.name)),
    );
    const rScanSub = await req(`${RESTRICTED}/api/ai/folder?folder=${q(path.join(ROOT, 'models', 'sub'))}`);
    check(
      'sous-dossier du dossier autorisé accepté',
      rScanSub.status === 200 && JSON.stringify((rScanSub.body?.models || []).map((m) => m.name)) === JSON.stringify(['beta.GGUF', 'gamma-00001-of-00002.gguf']),
      JSON.stringify((rScanSub.body?.models || []).map((m) => m.name)),
    );
    const rScanOutside = await req(`${RESTRICTED}/api/ai/folder?folder=${q(files.outside)}`);
    check('dossier hors racine → 403', rScanOutside.status === 403 && /non autorisé/i.test(rScanOutside.body?.error || ''), `${rScanOutside.status} ${rScanOutside.body?.error}`);
    const rScanTmp = await req(`${RESTRICTED}/api/ai/folder?folder=${q('/tmp')}`);
    check('/tmp hors racine → 403', rScanTmp.status === 403, `${rScanTmp.status}`);
    // Démarrage non autorisé : 403 avant toute lecture de fichier (aucun indice sur le disque).
    for (const [label, payload] of [
      ['modèle hors racine', { model: path.join(files.outside, 'outside.gguf') }],
      ['fichier non .gguf', { model: files.notes }],
      ['fichier absent', { model: path.join(ROOT, 'models', 'absent.gguf') }],
      ['modèle vide', { model: '' }],
    ]) {
      const res = await post(`${RESTRICTED}/api/ai/launch`, payload);
      check(
        `démarrage non autorisé (${label}) → 403 « désactivé », sans détail de fichier`,
        res.status === 403 && /désactivé/i.test(res.body?.error || ''),
        `${res.status} ${res.body?.error}`,
      );
    }
    const rLaunchValid = await post(`${RESTRICTED}/api/ai/launch`, { model: files.alpha });
    check(
      'démarrage sans AI_ALLOW_MODEL_LAUNCH → 403 explicite',
      rLaunchValid.status === 403 && /désactivé/i.test(rLaunchValid.body?.error || ''),
      `${rLaunchValid.status} ${rLaunchValid.body?.error}`,
    );
    const rStop = await post(`${RESTRICTED}/api/ai/stop`, {});
    check(
      'arrêt sans AI_ALLOW_MODEL_LAUNCH → 403 explicite',
      rStop.status === 403 && /désactivé/i.test(rStop.body?.error || ''),
      `${rStop.status} ${rStop.body?.error}`,
    );

    if (HFCACHE) {
      console.log('\nCache Hugging Face détecté sans configuration (mode local)');
      const hfDiscover = await req(`${HFCACHE}/api/ai/discover`);
      check(
        'découverte : cache Hugging Face proposé par défaut (models_dir)',
        hfDiscover.status === 200 && hfDiscover.body?.folder_enabled === true && hfDiscover.body?.models_dir === files.hf.hub,
        `${hfDiscover.body?.models_dir} · folder_enabled=${hfDiscover.body?.folder_enabled}`,
      );
      const hfDefault = await req(`${HFCACHE}/api/ai/folder`);
      const hfNames = (hfDefault.body?.models || []).map((m) => m.name);
      check(
        'dossier par défaut : cache ~/.cache/huggingface/hub + ancien dossier LOCALAPPDATA',
        hfDefault.status === 200 &&
          hfDefault.body?.folder === `${files.hf.hub} · ${files.hf.appdata}` &&
          JSON.stringify(hfNames) === JSON.stringify(['Echo-1.5B-Q4_K_M.gguf', 'Extra-0.5B-Q8_0.gguf']),
        `${hfDefault.body?.folder} · ${JSON.stringify(hfNames)}`,
      );
      const echo = (hfDefault.body?.models || []).find((m) => m.name === 'Echo-1.5B-Q4_K_M.gguf');
      check(
        'modèle du cache : chemin snapshot en .gguf, taille réelle, blobs/ et leurre ignorés',
        echo?.path === files.hf.echo && echo?.size === 5000 && !(hfDefault.body?.models || []).some((m) => /blobs|weights/.test(m.path)),
        `${echo?.path} · ${echo?.size}`,
      );
      const hfHub = await req(`${HFCACHE}/api/ai/folder?folder=${q(files.hf.hub)}`);
      check(
        'analyse du hub seul (dossier proposé au client) : un seul modèle',
        hfHub.status === 200 && JSON.stringify((hfHub.body?.models || []).map((m) => m.name)) === JSON.stringify(['Echo-1.5B-Q4_K_M.gguf']),
        JSON.stringify((hfHub.body?.models || []).map((m) => m.name)),
      );
      const hfCache = await req(`${HFCACHE}/api/ai/folder?folder=${q(path.join(files.hf.home, '.cache'))}`);
      check(
        'dossier .cache analysé (dossier caché autorisé)',
        hfCache.status === 200 && (hfCache.body?.models || []).some((m) => m.name === 'Echo-1.5B-Q4_K_M.gguf'),
        JSON.stringify((hfCache.body?.models || []).map((m) => m.name)),
      );
      const hfHomeScan = await req(`${HFCACHE}/api/ai/folder?folder=${q(files.hf.home)}`);
      check(
        'dossier personnel analysé : .cache/huggingface/hub trouvé',
        hfHomeScan.status === 200 && (hfHomeScan.body?.models || []).some((m) => m.name === 'Echo-1.5B-Q4_K_M.gguf'),
        JSON.stringify((hfHomeScan.body?.models || []).map((m) => m.name)),
      );
      const hfLaunch = await post(`${HFCACHE}/api/ai/launch`, { model: files.hf.echo });
      check(
        'démarrage du snapshot Echo : validation acceptée (seul llama-server manque)',
        hfLaunch.status === 400 && /llama-server introuvable/i.test(hfLaunch.body?.error || ''),
        `${hfLaunch.status} ${hfLaunch.body?.error}`,
      );
      const hfLaunchBlob = await post(`${HFCACHE}/api/ai/launch`, { model: files.hf.blob });
      check(
        'démarrage : la cible blob sans extension est refusée',
        hfLaunchBlob.status === 400 && /pas un modèle \.gguf/i.test(hfLaunchBlob.body?.error || ''),
        hfLaunchBlob.body?.error,
      );
    } else {
      console.log('\nCache Hugging Face : ignoré (--hfcache absent)');
    }

    if (AUTODETECT) {
      console.log('\nllama-server trouvé sans LLAMA_SERVER_BIN (dossier d’installation, mode local)');
      const installBin = path.join(LAUNCH_HOME, 'llama.cpp', 'build', 'bin', 'Release', 'llama-server');
      fs.rmSync(LAUNCH_HOME, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(installBin), { recursive: true });
      if (fs.existsSync(LLAMA_BIN)) fs.symlinkSync(LLAMA_BIN, installBin);
      const autoDiscover = await req(`${AUTODETECT}/api/ai/discover`);
      check(
        'découverte : llama-server trouvé dans ~/llama.cpp/build/bin/Release sans configuration',
        autoDiscover.status === 200 && autoDiscover.body?.can_launch === true && autoDiscover.body?.folder_enabled === true,
        `can_launch=${autoDiscover.body?.can_launch} folder_enabled=${autoDiscover.body?.folder_enabled}`,
      );
      if (LAUNCH_GGUF && fs.existsSync(LAUNCH_GGUF)) {
        const autoLaunch = await post(`${AUTODETECT}/api/ai/launch`, { model: LAUNCH_GGUF });
        check(
          'démarrage réel avec le llama-server trouvé automatiquement',
          autoLaunch.status === 200 && autoLaunch.body?.ok === true && /^http:\/\/127\.0\.0\.1:\d+$/.test(autoLaunch.body?.endpoint || ''),
          `${autoLaunch.status} ${autoLaunch.body?.endpoint || autoLaunch.body?.error || ''}`,
        );
        if (autoLaunch.body?.endpoint) {
          const autoStop = await post(`${AUTODETECT}/api/ai/stop`, {});
          check('arrêt du serveur géré → 200', autoStop.status === 200 && autoStop.body?.ok === true);
        }
      }
    } else {
      console.log('\nRecherche automatique de llama-server : ignorée (--autodetect absent)');
    }

    if (LAUNCH_GGUF && fs.existsSync(LAUNCH_GGUF)) {
      console.log('\nDémarrage réel de llama-server avec un .gguf du dossier');
      const launchDir = fs.realpathSync(path.dirname(LAUNCH_GGUF));
      const ggufName = path.basename(LAUNCH_GGUF);
      const lScan = await req(`${LAUNCH}/api/ai/folder`);
      check(
        'analyse du dossier réel',
        lScan.status === 200 && fs.realpathSync(lScan.body?.folder || '/') === launchDir && (lScan.body?.models || []).some((m) => m.name === ggufName) && lScan.body?.can_launch === true,
        `${lScan.body?.folder} · ${(lScan.body?.models || []).map((m) => m.name).join(', ')}`,
      );
      const before = await req(`${LAUNCH}/api/ai/discover`);
      check(
        'avant démarrage : serveur autorisé seul, aucun serveur géré',
        (before.body?.servers || []).length === 1 && before.body.servers[0].endpoint === OPENAI && before.body?.managed_endpoint === '',
      );

      const lOutside = await post(`${LAUNCH}/api/ai/launch`, { model: path.join(files.outside, 'outside.gguf') });
      check(
        'démarrage autorisé : hors AI_MODELS_DIR → 400 hors dossier',
        lOutside.status === 400 && /hors du dossier autorisé/i.test(lOutside.body?.error || ''),
        `${lOutside.status} ${lOutside.body?.error}`,
      );
      const lMissing = await post(`${LAUNCH}/api/ai/launch`, { model: '/tmp/models/absent-xyz.gguf' });
      check(
        'démarrage autorisé : fichier absent → 400, même message que hors dossier',
        lMissing.status === 400 && lMissing.body?.error === lOutside.body?.error,
        `${lMissing.body?.error}`,
      );
      const started = Date.now();
      const launch = await post(`${LAUNCH}/api/ai/launch`, { model: LAUNCH_GGUF });
      let managed = launch.body?.endpoint || '';
      check(
        'llama-server démarré et prêt',
        launch.status === 200 && launch.body?.ok === true && /^http:\/\/127\.0\.0\.1:\d+$/.test(managed),
        `${launch.status} ${managed} ${launch.body?.error || ''} (${Math.round((Date.now() - started) / 1000)} s)`,
      );
      check('modèle renvoyé = fichier .gguf choisi', typeof launch.body?.model === 'string' && launch.body.model.includes(ggufName), launch.body?.model);
      if (managed) {
        const st = await req(`${LAUNCH}/api/ai/status?endpoint=${q(managed)}`);
        check(
          'statut du serveur géré : disponible avec ce modèle',
          st.status === 200 && st.body?.available === true && (st.body?.models || []).some((m) => String(m).includes(ggufName)),
          `${st.body?.model} · ${JSON.stringify(st.body?.models)}`,
        );
        const chat = await post(`${LAUNCH}/api/ai/chat`, {
          endpoint: managed,
          messages: [{ role: 'user', content: 'Réponds uniquement par le mot OK.' }],
          temperature: 0,
          max_tokens: 12,
        });
        check(
          'génération via le serveur géré',
          chat.status === 200 && typeof chat.body?.content === 'string' && chat.body.content.trim().length > 0,
          JSON.stringify(chat.body?.content ?? chat.body?.error).slice(0, 80),
        );
        const dManaged = await req(`${LAUNCH}/api/ai/discover`);
        const mEndpoints = (dManaged.body?.servers || []).map((s) => s.endpoint);
        check(
          'découverte : serveur autorisé + serveur géré',
          mEndpoints.includes(OPENAI) && mEndpoints.includes(managed) && mEndpoints.length === 2 && dManaged.body?.managed_endpoint === managed,
          `${mEndpoints.join(', ')} · géré=${dManaged.body?.managed_endpoint}`,
        );
        // Deuxième démarrage pendant que le premier tourne : remplacement à chaud.
        const relaunch = await post(`${LAUNCH}/api/ai/launch`, { model: LAUNCH_GGUF });
        const managed2 = relaunch.body?.endpoint || '';
        check(
          'remplacement : nouveau serveur prêt sur un autre port',
          relaunch.status === 200 && relaunch.body?.ok === true && managed2 !== '' && managed2 !== managed,
          `${relaunch.status} ${managed} → ${managed2} ${relaunch.body?.error || ''}`,
        );
        if (managed2) {
          const oldRes = await req(`${LAUNCH}/api/ai/status?endpoint=${q(managed)}`);
          check(
            'remplacement : ancien serveur arrêté',
            oldRes.status === 400 || oldRes.body?.available === false,
            `${oldRes.status} ${oldRes.body?.error || oldRes.body?.available}`,
          );
          const d2 = await req(`${LAUNCH}/api/ai/discover`);
          const e2 = (d2.body?.servers || []).map((s) => s.endpoint);
          check(
            'remplacement : seul le nouveau serveur géré est listé',
            e2.includes(managed2) && !e2.includes(managed) && d2.body?.managed_endpoint === managed2,
            `${e2.join(', ')} · géré=${d2.body?.managed_endpoint}`,
          );
          managed = managed2;
        }
        const stop = await post(`${LAUNCH}/api/ai/stop`, {});
        check('arrêt du serveur géré → 200', stop.status === 200 && stop.body?.ok === true);
        await new Promise((resolve) => setTimeout(resolve, 400));
        const after = await req(`${LAUNCH}/api/ai/discover`);
        check(
          'après arrêt : le serveur géré disparaît',
          !(after.body?.servers || []).some((s) => s.endpoint === managed) && after.body?.managed_endpoint === '',
        );
        const stAfter = await req(`${LAUNCH}/api/ai/status?endpoint=${q(managed)}`);
        check(
          'après arrêt : adresse du serveur géré refusée ou hors ligne',
          stAfter.status === 400 || stAfter.body?.available === false,
          `${stAfter.status} ${stAfter.body?.error || stAfter.body?.available}`,
        );
      }
    } else {
      console.log('\nDémarrage réel : ignoré (--launch-gguf absent ou fichier introuvable)');
    }

    console.log(`\nRésultat : ${passed} réussi(s), ${failed} échec(s)`);
    process.exitCode = failed ? 1 : 0;
  } finally {
    for (const child of mocks) child.kill();
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.rmSync(files.outside, { recursive: true, force: true });
    fs.rmSync(HF_HOME_TEST, { recursive: true, force: true });
    fs.rmSync(LAUNCH_HOME, { recursive: true, force: true });
  }
}

main().catch((err) => {
  for (const child of mocks) child.kill();
  console.error('Test interrompu :', err?.message || err);
  process.exit(1);
});
