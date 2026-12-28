#!/usr/bin/env node
// Serveur llama.cpp factice (API compatible OpenAI) pour tester Plume sans modèle.
//
//   node tools/mock-llama.mjs [--port 8080] [--delay 120] [--model mock-llama-3.2-1b] [--key secret] [--fail-review]
//
// Routes : GET /health, GET /v1/models, POST /v1/chat/completions,
//          GET /__stats, POST /__reset.
// Avec --key, chaque route (sauf /__stats et /__reset) exige
// « Authorization: Bearer <clé> » et répond 401 sinon, comme un fournisseur en ligne.
// Les préfixes /v1beta/openai (Gemini) et /openai/v1 (Groq) sont acceptés comme /v1.
// Avec --fail-review, la tâche « révision » de la Full IA répond 500 (test d'échec).
// Avec --termine, la tâche « plan » de la Full IA répond toujours TERMINE
// (test du plan de secours quand un petit modèle veut s'arrêter tout de suite).
// Les réponses sont déterministes et reconnaissent la tâche Plume dans le
// message système (« Tâche : correction », « Tâche : continuation », ...).
// Tâches de l'atelier du roman : fiche (fiche personnage), idée (idée de scène),
// chapitre (rédaction d'un chapitre depuis la structure).
// Un texte contenant « __ECHEC__ » déclenche une erreur 500 simulée.

import http from 'node:http';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(arg('port', process.env.MOCK_PORT || 8080));
const DELAY = Number(arg('delay', process.env.MOCK_DELAY_MS || 120));
// Plusieurs modèles : --models a,b,c (le premier sert de modèle par défaut).
const MODELS = arg('models', process.env.MOCK_MODELS || arg('model', process.env.MOCK_MODEL || 'mock-llama-3.2-1b'))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MODEL = MODELS[0] || 'mock-llama-3.2-1b';
if (!MODELS.length) MODELS.push(MODEL);
// Mode de découverte des modèles :
//   openai (défaut)  : GET /v1/models → { data: [{ id }] }
//   ollama           : /v1/models → 404, GET /api/tags → { models: [{ name }] }
//   props            : /v1/models → 404, GET /props → { model_path, model_alias }
//   llama-models     : GET /v1/models → { models: [{ name, model }] } (sans data[])
const MODE = arg('mode', process.env.MOCK_MODE || 'openai');
// Clé API exigée ('' = serveur local sans authentification).
const KEY = arg('key', process.env.MOCK_KEY || '');
// Simule une panne du serveur pendant la relecture de la Full IA.
const FAIL_REVIEW = args.includes('--fail-review');
// Répond toujours TERMINE au plan de la Full IA (petit modèle trop pressé).
const ALWAYS_TERMINE = args.includes('--termine');

const stats = {
  requests: 0,
  probes: 0,
  byTask: {},
  models: [],
  last: null,
  history: [],
  authFails: 0,
  authOk: 0,
  lastAuthorized: null,
  autoPlanCalls: 0,
  writeCalls: 0,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error('corps trop grand'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function capitalizeSentences(text) {
  return text.replace(/(^|[.!?]\s+|\n)(\p{Ll})/gu, (match, prefix, letter) => prefix + letter.toLocaleUpperCase('fr'));
}

function mockCorrect(text) {
  let out = text;
  const rules = [
    [/\bsa va\b/gi, 'ça va'],
    [/\bca va\b/gi, 'ça va'],
    [/\bcomme meme\b/gi, 'quand même'],
    [/\bquand meme\b/gi, 'quand même'],
    [/\bmalheuresement\b/gi, 'malheureusement'],
    [/\bdevelopement\b/gi, 'développement'],
    [/\baparament\b/gi, 'apparemment'],
    [/\bmalgrés\b/gi, 'malgré'],
    [/\bsa\b(?= (?:va|marche|fonctionne|permet|sert)\b)/gi, 'ça'],
  ];
  for (const [pattern, replacement] of rules) out = out.replace(pattern, replacement);
  out = out.replace(/[ \t]+([,.!?;:])/g, '$1');
  out = out.replace(/([,;:])(?=[^\s\d])/g, '$1 ');
  out = out.replace(/(\p{L})([?!])/gu, '$1 $2');
  return capitalizeSentences(out);
}

function mockContinue(text) {
  const options = [
    ' et le résultat se synchronise aussitôt.',
    ', puis on vérifie le résultat ensemble.',
    ' Cela fonctionne même hors ligne.',
    ' et tout le monde voit le changement en direct.',
  ];
  const seed = (text.trim().length + text.length) % options.length;
  return options[seed];
}

function mockShorten(text) {
  const words = text.trim().split(/\s+/);
  if (words.length <= 6) return text.trim();
  return `${words.slice(0, Math.max(6, Math.ceil(words.length * 0.65))).join(' ')}…`;
}

function mockSummary(text) {
  const words = text.replace(/[#>*`_]/g, ' ').trim().split(/\s+/).filter(Boolean);
  return `En bref : ${words.slice(0, Math.min(32, words.length)).join(' ')}${words.length > 32 ? '…' : ''}`;
}

function mockTitle(text) {
  const words = text
    .replace(/^#+\s*/gm, '')
    .replace(/[#>*`_]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6)
    .join(' ');
  if (!words) return 'Sans titre';
  return words.charAt(0).toLocaleUpperCase('fr') + words.slice(1);
}

function mockReformulate(text) {
  let out = text.trim();
  out = out.replace(/\bje pense que\b/gi, 'à mon sens,');
  out = out.replace(/\btrès\b/gi, 'particulièrement');
  return capitalizeSentences(out);
}

function mockReply(task, text, instruction, system) {
  const clean = text.trim();
  switch (task) {
    case 'correction':
      return mockCorrect(clean);
    case 'continuation':
      return mockContinue(clean);
    case 'reformulation':
      return mockReformulate(clean);
    case 'raccourcir':
      return mockShorten(clean);
    case 'développer':
      return `${clean}\n\nConcrètement, cela permet de gagner du temps et d’éviter les erreurs.`;
    case 'résumé':
      return mockSummary(clean);
    case 'actions':
      return `- [ ] Relire et corriger le texte\n- [ ] Partager le lien aux personnes concernées\n- [ ] Créer une version de référence`;
    case 'titre':
      return mockTitle(clean);
    case 'plan':
      return '## 1. Contexte\n\n## 2. Idées principales\n\n## 3. Prochaines étapes';
    case 'rédaction': {
      const item = /Section à rédiger\s*:\s*(.+)/.exec(text)?.[1]?.trim().slice(0, 80);
      if (item) {
        // Vocabulaire varié selon la section : chaque section apporte des mots nouveaux.
        const extras = [
          'Les débutants y trouvent des repères simples et des erreurs à éviter. Chaque étape reste accessible avec un exemple chiffré.',
          'Des exemples pratiques illustrent chaque étape avec des gestes précis. Un encadré résume les quantités à respecter.',
          'Un récapitulatif final aide à mémoriser les points essentiels. Des astuces de terrain complètent ce panorama.',
          'Chaque paragraphe propose une méthode concrète et un conseil vérifié. Un schéma mental guide la progression.',
        ];
        const extra = extras[(stats.writeCalls - 1 + extras.length) % extras.length];
        return `## ${item}\n\n${item} : ce chapitre détaille ${item.toLocaleLowerCase('fr')} pas à pas. ${extra} Elle sa va permettre de comprendre la suite.`;
      }
      return `${clean}\n\nConcrètement, cela permet de gagner du temps et d’éviter les erreurs.`;
    }
    case 'révision': {
      const fixed = mockCorrect(clean);
      return fixed.trim() !== clean ? fixed : 'OK';
    }
    case 'fiche': {
      const name = /Personnage\s*:\s*([^\n—]+)/.exec(text)?.[1]?.trim() || 'Le personnage';
      return [
        `Apparence : ${name} a une silhouette élancée, un regard clair et une fine cicatrice au poignet droit.`,
        `Allure : ${name} porte un manteau élimé et garde toujours un carnet relié de cuir dans sa poche.`,
        'Traits : Loyal, obstiné, sarcastique dès qu’il a peur.',
        `Désir : ${name} veut découvrir la vérité sur la disparition de sa sœur.`,
        `Besoin : ${name} doit apprendre à demander de l’aide au lieu de tout porter seul.`,
        `Blessure : Enfant, ${name} a été accusé à tort d’un vol qu’il n’avait pas commis.`,
        `Peur : ${name} redoute qu’on découvre son secret et que ses proches le rejettent.`,
        `Faille : ${name} ment par omission dès qu’il se sent menacé.`,
        'Valeurs : La loyauté, la justice et la parole donnée.',
        `Histoire : ${name} a grandi dans une ville portuaire avant de partir après la disparition de sa sœur.`,
        `Tournant : ${name} découvre que la lettre volée portait son propre nom.`,
        `Secret : ${name} cache une dette impayée auprès du capitaine du port.`,
        `Arc début : ${name} est seul et refuse l’aide des autres.`,
        `Arc milieu : ${name} comprend que son silence a coûté cher à un allié.`,
        `Arc fin : ${name} accepte de faire confiance et affronte la vérité en public.`,
        `Voix : ${name} parle par phrases courtes, avec des images maritimes.`,
        'Notes : À relier à l’enquête du chapitre 3.',
      ].join('\n');
    }
    case 'idée': {
      const ideas = [
        'La lettre sans cachet — Un messager épuisé remet une lettre scellée qui n’était pas destinée au héros ; il hésite puis l’ouvre.',
        'La clé sous la porte — Une clé oubliée sur le seuil conduit le héros dans une pièce condamnée où quelqu’un a vécu.',
        'Le témoin qui se tait — Un témoin reconnaît le héros dans la rue mais détourne le regard et presse le pas.',
      ];
      return ideas[Math.floor(Math.random() * ideas.length)];
    }
    case 'chapitre': {
      const item = /Section à rédiger\s*:\s*(.+)/.exec(text)?.[1]?.trim().slice(0, 80) || 'le chapitre';
      const bodies = [
        `La pluie frappait les volets quand l’histoire de ${item} prit un tour inattendu. Un messager déposa une lettre sans cachet sur le comptoir, puis disparut avant qu’on puisse le retenir. Le personnage la lut deux fois, le souffle court. Une phrase manquait à la fin, et cette absence pesait plus que tout le reste. Sa va mal finir, murmura-t-il en repliant le papier.`,
        `Le phare clignotait au loin sur la jetée déserte. ${item} avançait sans bruit entre les caisses mouillées, une lanterne voilée à la main. Chaque planche gémissait sous ses bottes. Au détour de l’entrepôt, une silhouette connue l’attendait, appuyée contre la grille rouillée, et tenait un carnet identique au sien.`,
        `Dans la salle des archives, la poussière dansait sous les verrières. ${item} ouvrit le registre de 1912 et parcourut les colonnes d’une écriture fiévreuse. Un nom avait été gratté au couteau, puis réécrit par-dessus d’une encre plus sombre. Derrière lui, la porte claqua doucement. Quelqu’un venait de tourner la clé.`,
        `Au matin, la place du marché sentait le pain chaud et la peur. ${item} acheta un citron confit à une marchande qui refusa la pièce et glissa un billet plié dans sa paume. Trois mots y étaient tracés : ne rentre pas. Pourtant, au bout de la ruelle, la maison familiale l’attendait avec ses volets clos et sa cheminée froide.`,
      ];
      const body = bodies[(Math.max(1, stats.writeCalls) - 1 + bodies.length) % bodies.length];
      return body;
    }
    case 'amélioration':
      return `${mockReformulate(clean)}\n\nCe point clé mérite d’être retenu.`;
    case 'traduction': {
      const target = /Langue cible\s*:\s*([^\s.]+)/i.exec(system)?.[1] || 'anglais';
      const isEnglish = /^anglais/i.test(target);
      const body = isEnglish
        ? 'This document brings together the main ideas and the next steps.'
        : clean.slice(0, 180);
      return `(${target}) ${body}`;
    }
    case 'question': {
      const ask = instruction || '';
      if (/résume|resume/i.test(ask)) return mockSummary(clean);
      if (/titre/i.test(ask)) return mockTitle(clean);
      if (/corrig|orthographe|faute/i.test(ask)) return mockCorrect(clean);
      if (/raccourci|court/i.test(ask)) return mockShorten(clean);
      if (/reformul|réécri|reecri|direct|clair/i.test(ask)) return mockReformulate(clean);
      const words = clean.split(/\s+/).filter(Boolean);
      return `Voici une proposition :\n\n${words.slice(0, Math.min(40, words.length)).join(' ')}${words.length > 40 ? '…' : ''}`;
    }
    default:
      return clean;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, authorization');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Les préfixes /v1beta/openai (Gemini) et /openai/v1 (Groq) se comportent comme /v1.
  const pathname = url.pathname.replace(/^(?:\/v1beta\/openai|\/openai\/v1)(?=\/)/, '/v1');
  if (KEY && pathname !== '/__stats' && pathname !== '/__reset') {
    const auth = req.headers.authorization || '';
    stats.lastAuthorized = auth === `Bearer ${KEY}`;
    if (!stats.lastAuthorized) {
      stats.authFails += 1;
      sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
      return;
    }
    stats.authOk += 1;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (req.method === 'GET' && pathname === '/v1/models') {
    stats.probes += 1;
    if (MODE === 'ollama' || MODE === 'props') {
      sendJson(res, 404, { error: { message: 'Route inconnue' } });
      return;
    }
    if (MODE === 'llama-models') {
      sendJson(res, 200, { object: 'list', models: MODELS.map((id) => ({ name: id, model: id })) });
      return;
    }
    sendJson(res, 200, {
      object: 'list',
      data: MODELS.map((id) => ({ id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'llama.cpp' })),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/tags' && MODE === 'ollama') {
    stats.probes += 1;
    sendJson(res, 200, { models: MODELS.map((name) => ({ name, model: name, size: 1234 })) });
    return;
  }

  if (req.method === 'GET' && pathname === '/props' && MODE === 'props') {
    stats.probes += 1;
    sendJson(res, 200, {
      model_path: `/models/${MODEL}`,
      model_alias: MODEL,
      default_generation_settings: { params: {}, n_ctx: 4096 },
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/__stats') {
    sendJson(res, 200, stats);
    return;
  }

  if (req.method === 'POST' && pathname === '/__reset') {
    stats.requests = 0;
    stats.probes = 0;
    stats.byTask = {};
    stats.models = [];
    stats.last = null;
    stats.history = [];
    stats.authFails = 0;
    stats.authOk = 0;
    stats.lastAuthorized = null;
    stats.autoPlanCalls = 0;
    stats.writeCalls = 0;
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && pathname === '/v1/chat/completions') {
    let body;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: { message: 'JSON invalide' } });
      return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content || ''))
      .join('\n');
    const user = messages
      .filter((m) => m.role === 'user')
      .map((m) => String(m.content || ''))
      .join('\n');
    const taskMatch = /Tâche\s*:\s*([\p{L}-]+)/u.exec(system);
    const task = taskMatch ? taskMatch[1].toLocaleLowerCase('fr') : 'inconnue';
    const model = MODELS.includes(body.model) ? body.model : MODEL;
    stats.requests += 1;
    stats.byTask[task] = (stats.byTask[task] || 0) + 1;
    if (!stats.models.includes(model)) stats.models.push(model);
    stats.last = {
      model,
      requestedModel: body.model ?? null,
      temperature: body.temperature ?? null,
      max_tokens: body.max_tokens ?? null,
      stream: body.stream === true,
      system: system.slice(0, 600),
      user: user.slice(0, 200),
    };
    stats.history.push({
      task,
      model,
      temperature: stats.last.temperature,
      max_tokens: stats.last.max_tokens,
      stream: stats.last.stream,
      system: stats.last.system,
      user: stats.last.user.slice(0, 60),
    });
    if (stats.history.length > 20) stats.history.shift();

    if (user.includes('__ECHEC__')) {
      sendJson(res, 500, { error: { message: 'Erreur simulée par le serveur de test' } });
      return;
    }

    if (FAIL_REVIEW && task === 'révision') {
      sendJson(res, 500, { error: { message: 'Panne simulée pendant la relecture' } });
      return;
    }
    if (task === 'rédaction' || task === 'chapitre') stats.writeCalls += 1;

    const instruction = /Instruction\s*:\s*(.+)/i.exec(system)?.[1]?.trim() || '';
    const isProbe = /Réponds uniquement par le mot OK/i.test(user);
    const isAutoPlan = task === 'plan' && /\[mode autonome\]/i.test(system);
    let reply;
    if (isProbe) reply = 'OK';
    else if (isAutoPlan) {
      // Full IA : un premier plan de trois sections, puis « TERMINE » pour que la
      // boucle autonome s'arrête d'elle-même (test déterministe).
      stats.autoPlanCalls += 1;
      reply = ALWAYS_TERMINE || stats.autoPlanCalls > 1 ? 'TERMINE' : '## 1. Présentation\n## 2. Fonctionnement\n## 3. Exemples';
    } else reply = mockReply(task, user, instruction, system);
    await sleep(DELAY + Math.floor(Math.random() * 40));

    const promptTokens = Math.max(1, Math.ceil((system.length + user.length) / 4));
    const completionTokens = Math.max(1, Math.ceil(reply.length / 4));
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };
    const id = `chatcmpl-mock-${stats.requests}`;
    const created = Math.floor(Date.now() / 1000);

    if (body.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      let index = 0;
      while (index < reply.length && !closed) {
        const step = 4 + (index % 5);
        const piece = reply.slice(index, index + step);
        index += step;
        const chunk = {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        await sleep(6);
      }
      if (!closed) {
        const last = {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage,
        };
        res.write(`data: ${JSON.stringify(last)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }

    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
      usage,
      timings: { predicted_ms: DELAY },
    });
    return;
  }

  sendJson(res, 404, { error: { message: `Route inconnue : ${req.method} ${url.pathname}` } });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock llama.cpp écoute sur http://127.0.0.1:${PORT} (modèles ${MODELS.join(', ')}, mode ${MODE}, délai ${DELAY} ms)`);
});
