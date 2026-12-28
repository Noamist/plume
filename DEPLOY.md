# Déployer Plume

Le code est sur GitHub : <https://github.com/Noamist/plume>.

Plume est un serveur Rust (axum + yrs) avec WebSocket et un dossier de données
persistant (`DATA_DIR`). Freebuff Sites (Cloudflare Workers) ne peut pas l’héberger :
il ne lance ni serveur natif ni système de fichiers persistant. Il faut un hôte de
conteneurs avec un disque persistant : Render, Railway, Koyeb, un VPS avec Docker, etc.

## Docker ou hôte de conteneurs (recommandé)

L’image (`Dockerfile`) construit le client et le serveur, puis écoute sur le port 8080
avec les données dans `/data` :

```sh
docker build -t plume .
docker run -p 8080:8080 -v plume_data:/data \
  -e AI_ALLOWED_ENDPOINTS=off -e PLUME_UNLISTED_ROOMS=1 plume
```

Sur un hôte de conteneurs (Render, Railway, Koyeb…) : créez un service web depuis le
dépôt GitHub `Noamist/plume`, construction par `Dockerfile`, disque persistant monté
sur `/data`, sonde de santé `/api/health`. Variables pour un serveur public :

| Variable | Valeur |
| --- | --- |
| `DATA_DIR` | `/data` |
| `AI_ALLOWED_ENDPOINTS` | `off` (assistant coupé), ou l’adresse d’une IA en ligne (voir « IA en ligne ») |
| `PLUME_UNLISTED_ROOMS` | `1` |

N’ajoutez pas `AI_ALLOW_MODEL_LAUNCH=1` sur un serveur public : tout visiteur pourrait
démarrer ou arrêter un modèle (CPU, RAM). Pour laisser l’assistant utiliser un modèle
déjà lancé sur l’hôte, indiquez seulement l’adresse de ce modèle dans
`AI_ALLOWED_ENDPOINTS`, sans `AI_ALLOW_MODEL_LAUNCH` (les visiteurs avec le lien
peuvent alors l’utiliser).

## Fly.io, pas à pas

Option parmi d’autres : prérequis, un compte Fly.io (moyen de paiement demandé par Fly)
et `flyctl`.

```sh
fly auth login
fly apps create plume-collab-<unique>                  # nom unique dans le monde
fly volumes create plume_data --region cdg --size 1 -a plume-collab-<unique>
fly deploy --remote-only -a plume-collab-<unique>      # construit l’image Dockerfile chez Fly
```

Reportez le nom choisi dans `fly.toml` (`app = "…"`). L’application est ensuite
servie sur `https://<app>.fly.dev`. Mise à jour : `fly deploy --remote-only`.
`--remote-only` construit l’image sur les builders Fly : Docker n’est pas nécessaire
en local.

Sans session interactive (CI, autre poste) : créez un jeton d’organisation
(`fly tokens create org`, ou la page Tokens de l’organisation dans le tableau de
bord Fly), définissez `FLY_API_TOKEN` et lancez les mêmes commandes.

## Variables d’environnement

| Variable | Défaut (image) | Rôle |
| --- | --- | --- |
| `PORT` | `3000` (`8080` dans l’image) | Port d’écoute HTTP + WebSocket, sur `0.0.0.0`. |
| `DATA_DIR` | `data` (`/data` dans l’image) | Salles, clés d’édition, historique. À placer sur un volume persistant. |
| `WEB_DIR` | `web/dist` (`/app/web/dist` dans l’image) | Client construit par Vite. |
| `LLAMA_URL` | `http://127.0.0.1:8080` | Serveur IA par défaut (API compatible OpenAI). |
| `LLAMA_MODEL` | vide | Modèle demandé par défaut. |
| `LLAMA_CANDIDATES` | ports locaux 8081, 1234, 11434, 8000, 5001, 1337, 4891, 5000 | Adresses sondées par la détection automatique (virgules). Ignorée quand `AI_ALLOWED_ENDPOINTS` est présente. |
| `AI_MODELS_DIR` | absente | Dossier des modèles `.gguf` : proposé par défaut, et seule racine autorisée à l’analyse et au démarrage quand `AI_ALLOWED_ENDPOINTS` est présente. Sans elle (mode local), Plume propose et analyse le cache Hugging Face détecté (`~/.cache/huggingface/hub`, sous Windows `C:\Users\<nom>\.cache\huggingface\hub`). Sans elle et avec liste blanche, l’analyse de dossier est coupée. |
| `LLAMA_SERVER_BIN` | vide | Chemin de `llama-server` (llama.cpp) ou de son dossier, pour démarrer un modèle `.gguf` choisi. Absent : Plume cherche `llama-server` / `llama-server.exe` dans le `PATH` puis dans les dossiers d’installation courants (voir « Modèles .gguf trouvés dans un dossier »). |
| `LLAMA_SERVER_ARGS` | vide | Arguments ajoutés au `llama-server` lancé par Plume (ex. `-ngl 99 -t 8`). Plume passe déjà `-m`, `--host 127.0.0.1`, `--port`, `-c 4096`, `-np 1`. |
| `AI_ALLOW_MODEL_LAUNCH` | absente | Avec `AI_ALLOWED_ENDPOINTS` : `1` (ou `true`, `yes`, `on`) autorise le démarrage et l’arrêt d’un `llama-server` sur un `.gguf` du dossier autorisé (`POST /api/ai/launch`, `POST /api/ai/stop`). Absente : l’analyse liste les `.gguf` mais aucun modèle n’est démarré. Sans liste blanche (mode local), le démarrage est permis dès que `LLAMA_SERVER_BIN` existe. |
| `AI_ALLOWED_ENDPOINTS` | absente | **Liste blanche IA** (lue une fois au démarrage). Absente : mode local, le serveur accepte toute adresse `http(s)` donnée par le client (locale ou en ligne). Présente : seules ces adresses (virgules, `http://` ou `https://`) sont sondées et jointes ; la découverte et l’état ignorent toute autre adresse. Vide, `off`, `none` ou `disabled` : assistant IA coupé. |
| `PLUME_UNLISTED_ROOMS` | absente | `1` : la liste des salles (`GET /api/rooms`) ne montre que les salles dont le navigateur a la clé d’édition. Les autres restent lisibles par leur lien. Absente : toutes les salles sont listées (mode local). |

`fly.toml` met `AI_ALLOWED_ENDPOINTS = "off"` et `PLUME_UNLISTED_ROOMS = "1"`.
Sans liste blanche, sur un serveur public, n’importe qui pourrait faire appeler
n’importe quelle adresse (réseau interne compris) par le proxy IA. Quand
l’assistant est coupé, l’interface affiche « Assistant IA désactivé sur ce
serveur » et masque l’adresse personnalisée et le bouton de test.

## Ce qu’un serveur public expose

- **Salles non listées** (`PLUME_UNLISTED_ROOMS=1`) : un visiteur ne voit que les
  salles créées ou ouvertes avec clé dans son navigateur. Mais **toute salle est
  lisible par quiconque a son lien** (rôle lecture seule sans clé d’édition), y
  compris l’historique et l’export. Ne partagez un lien qu’avec les personnes
  concernées.
- **Création ouverte** : n’importe qui peut créer des salles (`POST /api/rooms`).
  Il n’y a ni suppression, ni limitation de débit, ni quota : surveillez la
  taille du volume (1 Go sur Fly).
- **Clés d’édition** : seul le détenteur de la clé (`?k=…`) peut modifier le
  texte ; le serveur vérifie le rôle. La clé est stockée dans le navigateur.
- **Assistant IA** : coupé par défaut sur le serveur public (voir ci-dessous).

## Assistant IA dans le cloud

Par défaut l’assistant est coupé : il n’y a pas de `llama-server` sur l’hôte.
L’éditeur, les salles, le temps réel et le partage fonctionnent sans IA.
Pour l’activer : hébergez un serveur compatible OpenAI joignable par l’application,
puis réglez `LLAMA_URL=http://…` et `AI_ALLOWED_ENDPOINTS=http://…` (même adresse
dans les deux). Le proxy IA accepte aussi les adresses `https://` (TLS compilé
dans `reqwest`, racines webpki) : une IA en ligne compatible OpenAI peut être
listée dans `AI_ALLOWED_ENDPOINTS`.

## IA en ligne (Freebuff, OpenAI, OpenRouter…)

Dans Réglages → Connexion, le champ « Fournisseur » propose : Local / automatique,
Freebuff (`https://api.freebuff.page`, clé sur freebuff.com/account/api), OpenAI,
OpenRouter, Groq, Mistral, DeepSeek, Together, Google Gemini
(`…/v1beta/openai`) et « Autre (compatible OpenAI) ». Le champ « Adresse du
serveur » accepte une adresse complète (`…/v1`, `…/v1/chat/completions`),
l’adresse est normalisée. Le champ « Clé API » est un mot de passe du navigateur :
la clé reste dans `localStorage` (`plume:ai:key`), part de Plume vers son propre
serveur dans l’en-tête `x-plume-ai-key`, puis vers le fournisseur en
`Authorization: Bearer …`. Elle n’est jamais journalisée ni stockée sur le serveur
Plume. Un serveur local sans authentification ignore cet en-tête.

Le serveur envoie `cache_prompt` (propre à llama.cpp) uniquement aux adresses
locales ; les fournisseurs en ligne reçoivent une requête OpenAI standard
(`model`, `messages`, `temperature`, `max_tokens`, `stream`). Les erreurs HTTP
401/403 donnent un message explicite : « Ce serveur IA demande une clé API »
sans clé, « Clé API refusée » avec une clé. La détection automatique sonde
l’adresse personnalisée avec la clé ; le client ne sonde pas un fournisseur en
ligne à chaque cycle, son état vient de `/api/ai/status`. En mode liste blanche,
le fournisseur en ligne doit figurer dans `AI_ALLOWED_ENDPOINTS` (ex.
`AI_ALLOWED_ENDPOINTS=https://api.freebuff.page,http://127.0.0.1:8080`). Sur un
serveur public, sachez que la clé traverse le serveur Plume (en mémoire) pour
être relayée au fournisseur : n’utilisez pas une clé partagée par tous les
visiteurs, ou laissez l’assistant coupé.

Limites : pas de clé côté serveur (chaque navigateur apporte la sienne) ; les
modèles avec raisonnement (`reasoning_content`) sont ignorés, seul le texte de
réponse est utilisé ; `stream_options` n’est pas envoyé (l’usage peut être absent).

Un modèle Qwen2.5-1.5B demande environ 1,2 Go de RAM : la machine Fly par défaut
(512 Mo) ne suffit pas pour l’héberger à côté de Plume.

## Modèles .gguf trouvés dans un dossier

Dans Réglages → Assistant IA local → Connexion, le champ « Dossier .gguf » demande au
serveur de chercher les fichiers `.gguf` (sous-dossiers compris, 7 niveaux, 300 modèles
et 20 000 entrées au plus ; parties `-00002-of-0000N` ignorées ; fichiers cachés
ignorés, seul le dossier `.cache` est visité). Les modèles trouvés apparaissent dans
la liste « Modèle » ; en choisir un démarre un `llama-server` local avec ce fichier,
puis l’assistant l’utilise. Un seul serveur lancé par Plume à la fois : le nouveau
démarre sur le premier port libre entre 8080 et 8099 et l’ancien n’est arrêté qu’une
fois le nouveau prêt. « Arrêter le modèle lancé » (panneau IA ou Réglages) l’arrête ;
Plume l’arrête aussi quand il s’arrête lui-même (Ctrl+C, SIGTERM).

Le cache Hugging Face est reconnu. Les modèles téléchargés par `huggingface-cli` ou
`hf download` y sont rangés ainsi :
`<hub>/models--<auteur>--<dépôt>/snapshots/<commit>/<nom>.gguf`. Ce fichier est en
général un lien vers `blobs/<sha>` (sans extension `.gguf`) : Plume garde le nom et le
chemin `.gguf` du snapshot, lit la taille réelle de la cible et ignore `blobs/` et
`refs/` d’un dépôt. Sous Windows, `<hub>` vaut `C:\Users\<nom>\.cache\huggingface\hub` ;
sous Linux et macOS, `~/.cache/huggingface/hub`.

Si le champ est vide, le client n’envoie aucun dossier et le serveur analyse tous ses
dossiers par défaut : la variable `AI_MODELS_DIR` si elle est définie, sinon, en mode
local (sans `AI_ALLOWED_ENDPOINTS`), les caches Hugging Face détectés automatiquement
(`HF_HUB_CACHE`, `HUGGINGFACE_HUB_CACHE`, `HF_HOME/hub`, `XDG_CACHE_HOME`,
`dossier personnel/.cache/huggingface/hub`, `%LOCALAPPDATA%\huggingface\hub`). Le
dossier personnel vient de `HOME` s’il existe, sinon de `USERPROFILE` puis
`HOMEDRIVE`+`HOMEPATH` : sous Windows, un `HOME` de Git Bash (`/c/Utilisateurs/…`)
qui ne désigne pas un dossier valable n’empêche pas de trouver le vrai cache. Le
client propose dans le champ le premier dossier par défaut (`models_dir` de
`/api/ai/discover`) ; avec un dossier dans le champ, `GET /api/ai/folder?folder=…`
n’analyse que celui-là. Pour lancer un modèle, Plume cherche `llama-server` (ou
`llama-server.exe` sous Windows) dans cet ordre : `LLAMA_SERVER_BIN` (fichier ou
dossier), le `PATH`, puis les dossiers d’installation courants de llama.cpp, sans
configuration : dossier du binaire Plume, dossiers personnels (`~\llama.cpp`,
`~\tools\llama.cpp`, `~\Downloads`, `~\scoop\shims`, `~\scoop\apps\llama.cpp\current`),
`C:\llama.cpp`, `C:\llamacpp`, `C:\llama-cpp`,
`C:\tools\llama.cpp` (aussi D: à H:), `Program Files\llama.cpp`,
`%LOCALAPPDATA%\llama.cpp`, `%LOCALAPPDATA%\Programs\llama.cpp`, liens et paquets
WinGet (`%LOCALAPPDATA%\Microsoft\WinGet\Links`, `Packages\ggml.llamacpp_…`),
Chocolatey (`C:\ProgramData\chocolatey\bin`, `lib\llamacpp\tools`). Dans un dossier
d’installation, Plume regarde le dossier lui-même, `build\bin\Release` (build CMake)
et les sous-dossiers dont le nom commence par `llama` (archive
`llama-b####-bin-win-…` extraite). Si `llama-server` reste introuvable, la liste
reste affichée mais le démarrage est refusé. Le dossier `.gguf` n’est
réanalysé qu’à l’ouverture du panneau IA ou des réglages, au changement de dossier,
aux « Vérifier maintenant » (pas à chaque cycle de surveillance).

Sans `AI_ALLOWED_ENDPOINTS` (mode local), l’analyse accepte tout dossier lisible par le
serveur et le démarrage est permis dès que `llama-server` est trouvé. Avec
`AI_ALLOWED_ENDPOINTS`, l’analyse est limitée aux fichiers sous `AI_MODELS_DIR` (un
lien `.gguf` qui pointe dehors est ignoré) ; sans `AI_MODELS_DIR`, cette fonction est
coupée et le cache Hugging Face n’est pas utilisé. Le démarrage et l’arrêt demandent
en plus `AI_ALLOW_MODEL_LAUNCH=1` et un dossier autorisé. Sans cette autorisation,
`POST /api/ai/launch` répond 403 avant de lire le fichier ; avec elle et la liste
blanche, un fichier absent ou hors `AI_MODELS_DIR` donne le même message, sans indice
sur le disque. Un lien `.gguf` du cache (`snapshots/…/x.gguf` vers `blobs/<sha>`) est
accepté si sa cible reste sous `AI_MODELS_DIR`. Le serveur lancé par Plume reste
autorisé même hors liste blanche.

Sur un serveur public, ne définissez `AI_ALLOW_MODEL_LAUNCH=1` que si vous acceptez que
tout visiteur puisse démarrer ou arrêter un modèle (CPU, RAM). Sans cette variable,
`AI_MODELS_DIR` seul ne fait que lister les modèles.

## Atelier du roman (personnages, structure, univers)

Plume est pensé pour écrire un roman. Le bouton « Atelier » de la barre du haut
(ou Ctrl + Maj + A) ouvre un espace de travail en trois onglets :

- **Personnages** : fiches complètes (identité, apparence, désir, besoin, blessure,
  peur, faille, valeurs, histoire, secret, arc début / milieu / fin, voix, notes,
  relations entre personnages) avec image importée (glisser-déposer ou « Choisir »).
  Les images sont redimensionnées (720 px au plus) et compressées en WebP dans le
  navigateur. Un indicateur « Profondeur » montre les rubriques encore vides.
  « Compléter avec l’IA » propose les champs vides à partir du roman et des autres
  fiches ; rien n’est enregistré avant « Appliquer ».
- **Structure** : prémisse, genre, ton, thème, objectif de mots, avancement (mots
  du manuscrit, mots écrits aujourd’hui), schémas narratifs prêts à l’emploi (trois
  actes, voyage du héros, Save the Cat, pyramide de Freytag, personnalisé), actes,
  temps forts et scènes (synopsis, point de vue, personnages présents, statut,
  objectif de mots). Chaque scène suit son nombre de mots dans le manuscrit.
  « Ouvrir dans le texte » crée (ou retrouve) le titre `## …` du chapitre dans
  l’éditeur ; « Rédiger avec l’IA » écrit le chapitre sous ce titre à partir du
  synopsis, des fiches personnages et de la fin du chapitre précédent ; « Idée IA »
  propose une scène pour un temps fort.
- **Univers** : lieux, objets, organisations, magie… avec image facultative.
- **Exporter** télécharge le projet complet en Markdown (fiches, structure,
  manuscrit).

Les données de l’atelier vivent dans le document Yjs de la salle (maps
`atelier:*`) : elles sont synchronisées entre participants, enregistrées par le
serveur et conservées par les versions. La barre du haut propose aussi « Aa »
(style roman : texte du manuscrit en serif, interligne plus large).

## Full IA (mode autonome)

Dans l’onglet IA, section « Mode autonome », un champ « Objectif » (optionnel, retenu
dans le navigateur) et le bouton « Full IA » (ON/OFF) lancent une boucle autonome
dans le navigateur. Au démarrage, Plume crée une version « Avant Full IA » dans
l’historique (restaurable), puis l’assistant choisit seul son étape à chaque tour :

1. **Chapitres du roman** : si l’atelier contient des scènes pas encore écrites
   (moins de 25 mots sous leur titre), elles passent en premier. Chaque chapitre est
   rédigé sous son titre `## …` à partir du temps fort, du synopsis, du point de vue
   et des fiches personnages.
2. **Plan** : sinon, à partir du titre, de l’objectif, du contexte du roman et des
   titres déjà écrits (sans la fin du document, que les petits modèles recopient),
   le modèle propose 2 à 6 titres courts de sections, ou `TERMINE`. Les titres trop
   longs, en phrase, ou proches d’un titre existant sont écartés. Un plan inutilisable
   est remplacé par un plan de secours (Ouverture / nœud de l’histoire / climax /
   dénouement pour un roman, sections thématiques sinon) dont les titres déjà écrits
   sont retirés. Un titre que le modèle n’a pas su rédiger (réponse inutilisable ou
   trop proche du texte) n’est pas reproposé pendant la session. `TERMINE` n’est
   accepté que si la session a déjà écrit ou corrigé quelque chose ; quand le plan de
   secours n’a plus rien de neuf et que la session a travaillé, la boucle s’arrête.
3. **Rédaction** : le modèle écrit une seule section (70 à 140 mots, titre `##`
   imposé) ; Plume garde la section demandée, retire l’écho, un éventuel second
   titre, les doublons et les ajouts dont 60 % des groupes de 5 mots viennent déjà du
   document (2600 caractères au plus). Si un petit modèle rend un texte à plusieurs
   titres, Plume prend la section qui correspond au titre demandé, sinon la première
   section utile dont le titre n’existe pas déjà dans le document.
4. **Relecture** : la section repasse au modèle (orthographe, grammaire, ponctuation
   seulement). Une correction n’est appliquée que si les titres et le nombre de
   paragraphes sont identiques et si la longueur varie de moins de 20 % ; les
   réécritures et ajouts de phrases sont ignorés. `OK` garde le texte.
5. **Amélioration** : quand le plan est fini, Plume améliore 2 passages existants
   (paragraphes entiers ; titres, code, tableaux et citations exclus) à longueur
   presque égale (au plus +35 % de mots, aucun titre ajouté).
6. **Nouveau plan** : Plume redemande un plan (ou reprend les chapitres restants) ;
   `TERMINE` arrête la session avec un bilan (« N tours · N sections · N corrections ·
   N passages améliorés »). Un cycle entier sans aucun changement appliqué arrête la
   boucle (« aucun changement utile »). Limites : 6 plans et 40 tours.

Pause entre deux tours : 2,5 s avec un serveur local, 0,8 s avec une IA en ligne.
Si le document est vide, un titre ou un objectif suffit pour démarrer. Les
modifications sont appliquées directement et synchronisées comme des éditions
normales ; la correction et la suggestion automatiques sont coupées pendant la Full
IA. La boucle s’arrête seule sur OFF, clic sur l’indicateur « Full IA » en haut à
droite, assistant coupé, lecture seule, changement de salle, serveur hors ligne
(trois essais), clé API refusée, ou trois échecs de suite du modèle. Le bilan de la
dernière session reste affiché sous le bouton. Côté serveur, la boucle utilise
`POST /api/ai/chat` (avec la clé API éventuelle) et le modèle actif, local ou en
ligne.

Le serveur de test `tools/mock-llama.mjs` reconnaît les tâches de l’atelier (`fiche`,
`idée`, `chapitre`) ; `--termine` force la Full IA à répondre `TERMINE` dès le
premier plan (vérifie le plan de secours), `--fail-review` simule une panne pendant
la relecture.

## Données et sauvegarde

Tout est dans `DATA_DIR/rooms/<id>/` : état CRDT, `access.json` (clé d’édition),
historique. Fly prend des instantanés automatiques du volume (voir
`fly volumes snapshots --help`), ou copiez `/data` avec `fly ssh console`. Sans
volume, les salles sont perdues au redémarrage de la machine.

## Vérifier un déploiement

- `GET /api/health` répond `ok`.
- `GET /api/ai/discover` contient `"ai_disabled": true` quand l’assistant est coupé
  (`AI_ALLOWED_ENDPOINTS=off`).
- `GET /api/ai/folder` liste les `.gguf` du dossier autorisé (`AI_MODELS_DIR`), ou des dossiers par défaut en mode local (cache Hugging Face).
- `GET /api/ai/discover` contient `"managed_endpoint"` (adresse du `llama-server`
  lancé par Plume, vide sinon) et `"can_launch": true` seulement si le démarrage est
  permis (`AI_ALLOW_MODEL_LAUNCH=1` avec liste blanche).
- Les tests locaux : `tools/test-ai.mjs` (mode normal),
  `tools/test-ai-allowlist.mjs` (assistant coupé, limité, normal, salles non listées) et
  `tools/test-ai-models.mjs` (détection par `/api/tags` et `/props`, analyse de dossier
  dont cache Hugging Face et liens de snapshot, restrictions, autorisation de démarrage,
  remplacement et arrêt d’un serveur géré).
