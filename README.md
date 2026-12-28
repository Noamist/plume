# Plume

Éditeur de texte collaboratif en temps réel pensé pour les auteurs de romans.
Serveur en **Rust** (axum + CRDT [yrs](https://github.com/y-crdt/y-crdt)), client en
**TypeScript** (CodeMirror 6 + Yjs).

## Fonctions

- **Édition collaborative** : curseurs en direct, mode suivre, chat intégré,
  hors-ligne d'abord (tout se fusionne au retour), historique de versions nommé,
  export Markdown, palette de commandes (`Ctrl + K`), aperçu Markdown.
- **Atelier du roman** (`Atelier` ou `Ctrl + Maj + A`) :
  - **Personnages** : fiches complètes (identité, désir, besoin, blessure, peur,
    faille, valeurs, histoire, secret, arc début / milieu / fin, voix), relations,
    image importée (WebP compressé dans le navigateur), indicateur de profondeur.
  - **Structure** : prémisse, genre, ton, thème, objectif de mots, schémas narratifs
    (trois actes, voyage du héros, Save the Cat, pyramide de Freytag, personnalisé),
    actes, temps forts et scènes avec suivi des mots du manuscrit.
  - **Univers** : lieux, objets, organisations, magie… avec image facultative.
  - **Export** du projet complet en Markdown, mode roman (`Aa`).
- **Assistant IA** (local avec [llama.cpp](https://github.com/ggml-org/llama.cpp), ou
  en ligne compatible OpenAI) : correction, reformulation, résumé, traduction,
  complétion de fiche personnage, idée de scène, rédaction de chapitre et
  **Full IA** autonome (plan, rédaction, relecture, amélioration).

![Atelier — personnages](docs/atelier-personnages.png)

![Atelier — structure](docs/atelier-structure.png)

## Lancer en local

Prérequis : Rust (stable), Node.js 22+ et npm.

```sh
# 1. Construire le client
cd web
npm ci
npm run build
cd ..

# 2. Lancer le serveur (sert web/dist et les salles)
cargo run --release --manifest-path server/Cargo.toml
```

Ouvrez <http://127.0.0.1:3000>. Les salles sont enregistrées dans `data/rooms/`.

Pour développer le client avec rechargement à chaud : `cd web && npm run dev`
(port 5173, proxy vers le serveur sur 3000).

## Docker

```sh
docker build -t plume .
docker run -p 8080:8080 -v plume_data:/data \
  -e AI_ALLOWED_ENDPOINTS=off -e PLUME_UNLISTED_ROOMS=1 plume
```

## Configuration

Toutes les variables d’environnement (`PORT`, `DATA_DIR`, `WEB_DIR`,
`AI_ALLOWED_ENDPOINTS`, `PLUME_UNLISTED_ROOMS`, `LLAMA_URL`, `AI_MODELS_DIR`…) sont
décrites dans [DEPLOY.md](DEPLOY.md), avec le déploiement sur un hôte de conteneurs
et l’utilisation de l’IA locale ou en ligne.

## Tests

```sh
node tools/mock-llama.mjs --port 8180 &
LLAMA_URL=http://127.0.0.1:8180 node tools/test-ai.mjs
node tools/test-ai-allowlist.mjs
node tools/test-ai-models.mjs
```

## Structure

- `server/` — serveur Rust : salles, CRDT `yrs`, WebSocket, historique, proxy IA.
- `web/` — client TypeScript : éditeur CodeMirror, atelier (`src/atelier.ts`),
  assistant IA (`src/ai.ts`, Full IA dans `src/main.ts`).
- `tools/` — serveur IA factice et scripts de test.
- `Dockerfile`, `DEPLOY.md` — image et guide de déploiement.
