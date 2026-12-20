# Coach Vision — compteur de répétitions par caméra (v2)

**Pour qui / à quoi ça sert** : auto-hébergé, mono-utilisateur, Coach Vision compte vos
répétitions (pompes, dips) à la caméra du téléphone et estime les calories dépensées.
L'inférence MediaPipe Pose tourne **entièrement dans le navigateur** ; le serveur ne
reçoit que des métriques JSON (aucune image, aucun landmark).

- Backend : FastAPI + uvicorn (Python 3.12), port interne 8080, hôte 8087
- Frontend : HTML/CSS/JS vanilla en ES modules, sans build, **sans service worker**
- Base : SQLite `/data/vision.db` (créée et migrée au démarrage)

## Exercices et variantes

| `exercise_type` | Libellé | `variant` | Seuils (angle épaule-coude-poignet) | kcal/rép @70 kg |
|---|---|---|---|---|
| `pushup` | Pompes | `classic` « Classique » | haut 150° · bas 100° · ±6° · 400 ms · visibilité 0,5 | 0.45 |
| `pushup` | Pompes | `knee` « À genoux » | idem, **350 ms** | 0.28 |
| `dips` | Dips sur chaise | `legs_straight` « Jambes tendues » | haut 150° · bas **105°** · ±6° · **500 ms** · visibilité **0,45** | 0.55 |
| `dips` | Dips sur chaise | `knees_bent` « Genoux fléchis » | idem | 0.40 |

Une répétition = un cycle complet `UP → DESCENDING → DOWN → ASCENDING → UP` (machine à états
commune `FlexionDetector`, inchangée depuis la v1). Après une perte de suivi de plus de 2 s,
il faut revoir la position haute avant de recompter.

Test de position (lumière 2) : pompes classiques = épaule-hanche-cheville ≥ 155° ;
pompes à genoux = épaule-hanche-genou ≥ 150° ; dips = poignets sous les hanches et torse
vertical (bras tendus ≥ 140° : information non bloquante).

## Calories (estimation indicative, ±25 %)

```
kcal = arrondi( reps × coef(exercice, variante) × poids_kg / 70 , 1 décimale )
```

Coefficients ancrés sur le Compendium of Physical Activities (callisthénie vigoureuse ≈ 8 MET).
Calcul **côté serveur** (`app/calories.py`) ; le client n'envoie jamais de kcal (champ refusé).
Le poids (30–200 kg, défaut 70,0) est réglable dans l'app, envoyé avec la séance
(`body_weight_kg`) et stocké avec elle : une correction ultérieure recalcule avec ce poids.
Ce n'est pas une mesure.

## Webhook de synchronisation (optionnel)

Les séances de pompes peuvent être poussées vers un **service parent** externe
(`app/sync.py`) — par exemple un autre outil d'auto-suivi que vous hébergez. Désactivée
tant que `SYNC_URL` et `SYNC_TOKEN` sont vides.

- **Requête** : `POST <SYNC_URL>`, corps JSON `{"user_id": uid, "session": {...}}`,
  en-tête `X-Vision-Token: <SYNC_TOKEN>`. Aucune calorie n'est transmise.
- **Réponse attendue** : `{"status": "ok"}` → séance marquée `sent` ;
  `{"status": "duplicate"}` → déjà connue (déduplication par identifiant de séance),
  aucun doublon créé.
- **Dips** : **aucun envoi**, la séance reste locale (`sync_status = 'local'`).
- Un échec de synchro ne fait jamais échouer l'enregistrement local (`failed`, rejouable).
- Corriger ou supprimer une séance déjà envoyée ne modifie pas la ligne côté service parent.

## Configuration (variables d'environnement)

| Variable | Rôle |
|---|---|
| `VISION_ACCESS_KEY` | 32 hex. `GET /?k=<clé>` pose un cookie signé 30 j puis redirige |
| `VISION_SESSION_SECRET` | 32 hex. Signe cookies et jetons de séance `?t=` (TTL 2 h) |
| `DB_PATH` | défaut `/data/vision.db` |
| `PATH_PREFIX` | défaut `/vision`, retiré s'il est présent (vide = aucun) |
| `SYNC_URL`, `SYNC_TOKEN` | webhook optionnel de synchro des pompes (vide = désactivé) |

Production : `docker-compose.yml` fourni (volume `./data`, variables via `.env`,
port `127.0.0.1:8087`). Générer les secrets : `openssl rand -hex 16` (32 hex).

## Prérequis

- Docker + Docker Compose (recommandé), ou Python 3.12 + Node.js 20 pour le développement.
- Un navigateur Safari ou Chrome avec accès caméra — **HTTPS obligatoire**
  (`getUserMedia` exige un contexte sécurisé), par exemple `https://coach-vision.example.com`.

## Installation (Docker Compose)

```bash
cp .env.example .env
# Éditer .env : VISION_ACCESS_KEY et VISION_SESSION_SECRET (openssl rand -hex 16)
docker compose up -d --build
curl http://127.0.0.1:8087/api/health
```

Le `Dockerfile` télécharge les assets MediaPipe (~20 Mo) au build. Les données SQLite
vivent dans `./data` (monté sur `/data`). Servir ensuite derrière un reverse proxy HTTPS
(Caddy, nginx…) ou un tunnel sécurisé, en exposant `127.0.0.1:8087`.

Note : le modèle `pose_landmarker_lite.task` est récupéré à l'URL `.../float16/latest/…`
de Google au build ; MediaPipe ne publie pas d'URL versionnée stable pour ce modèle,
le build n'est donc pas strictement reproductible sur cet asset.

## Développement local (sans Docker)

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt   # requirements.txt + httpx + pytest (tests)
mkdir -p data
DB_PATH=./data/vision.db PATH_PREFIX=/vision \
  VISION_ACCESS_KEY=$(openssl rand -hex 16) \
  VISION_SESSION_SECRET=$(openssl rand -hex 16) \
  uvicorn app.main:app --reload --port 8080
```

Ouvrir ensuite `http://127.0.0.1:8080/vision/?k=<VISION_ACCESS_KEY>`. En local (HTTP sur
localhost), l'accès caméra est accepté par Chrome et Safari (contexte `localhost`).

Sans l'image Docker, le dossier `static/vision/` n'existe pas : `static/pose.js` retombe
alors automatiquement sur le CDN jsDelivr pour `vision_bundle.mjs`, le WASM et le modèle
(connexion Internet requise au premier chargement).

## API (toutes protégées par le cookie `cv_auth`, sauf `/api/health`)

| Route | |
|---|---|
| `GET /api/health` | public : `{status, version, db}` |
| `GET /api/me` | 200 si authentifié, sinon 401 |
| `POST /api/sessions` | séance terminée ; idempotent sur `id`. Champs v2 optionnels : `variant` (cohérent avec `exercise_type`, sinon 422 ; défaut `classic` / `legs_straight`), `body_weight_kg` (30–200, défaut 70.0). Réponse `{id, created, coach, variant, kcal}` |
| `GET /api/sessions?limit=&from=&to=&exercise=` | `from` inclus / `to` exclu (ISO 8601) sur `completed_at`, tri récent d'abord. Chaque séance porte `variant`, `body_weight_kg`, `kcal`, `sets` |
| `PATCH /api/sessions/{id}` | `{total_reps}` et/ou `{variant}`. L'écart est réparti depuis la dernière série (0–500 par série). Recalcule `kcal`. 404 si inconnue ou d'un autre utilisateur |
| `DELETE /api/sessions/{id}` | supprime séance + séries + événements. `{deleted, sync_status}`. 404 si inconnue ou d'un autre utilisateur. Pas de suppression en masse |

Chaque PATCH/DELETE écrit une ligne dans `vision_audit` (append-only).

Les séances v1 encore en file sur le téléphone (`cv_queue`) sont acceptées telles quelles
(valeurs par défaut appliquées).

## Base de données

Migration v2 idempotente au démarrage (`db.migrate`) : colonnes `variant`, `body_weight_kg`,
`kcal` ajoutées à `vision_sessions` si absentes, table `vision_audit` créée si absente, kcal
estimées (poids 70,0) pour les séances existantes qui n'en ont pas. Aucun `DROP`, aucune ligne
supprimée.

## Écrans

Préparation (exercice, variante, séries, reps, récup, poids, caméra) → test de position →
séance → récupération → résultats (≈ kcal) → **Aujourd'hui** : totaux du jour par exercice et
≈ kcal, liste des séances avec `−1` / `+1` / `🗑` (confirmation en deux temps). Les séances
encore en file locale se corrigent sans réseau.

## Fichiers

- `static/detector.mjs` — moteur sans DOM : `FlexionDetector`, `PushupDetector`, `DipsDetector`,
  `EXERCISES`, `makeDetector`, `positionCheck`, `SetCounter`
- `static/scenarios.mjs` — séquences simulées (pompes et dips) pour les tests et `selftest.html`
- `static/pose.js`, `static/voice.js`, `static/app.js`, `static/index.html` — application
- `app/calories.py` — estimation kcal (pur) · `app/schemas.py` — validation stricte
- `app/db.py` — SQLite, migration, édition, suppression, audit · `app/main.py` — routes
- `app/sync.py` — webhook optionnel de synchronisation (service parent)
- Les assets MediaPipe (~20 Mo) sont téléchargés par le `Dockerfile`.

## Tests

```
node --test tests/*.test.mjs                          # moteur (pompes + dips), commande de la CI
python -m unittest discover -s tests -p 'test_*.py' -v  # calories, schémas, base, API
# ou, avec les dépendances de dev installées : pytest -q tests
```

`pip install -r requirements-dev.txt` installe tout le nécessaire (dont `httpx`).
`tests/test_api.py` est sauté sans FastAPI ; dans l'image :
`docker run --rm coach-vision:latest python -m unittest discover -s tests -p 'test_*.py' -v`.

## Utilisation sur téléphone

1. Ouvrir le lien `…/vision/?k=<clé>` dans Safari ou Chrome.
2. Safari : Partager › « Sur l'écran d'accueil ».
3. Téléphone posé à ~2 m, de profil. « Activer le son », « Tester la position », puis « Démarrer ».

## Limites et sécurité

- **Confidentialité** : l'inférence MediaPipe Pose tourne entièrement dans le navigateur ;
  aucune image ni aucun landmark n'est transmis. Le serveur ne reçoit que des métriques
  JSON (répétitions, angles agrégés, poids déclaré).
- **Estimation, pas mesure** : les calories sont indicatives (±25 %) ; le comptage dépend
  de l'éclairage, du cadrage de profil et de la visibilité des articulations.
- **Authentification simple** : une seule clé d'accès statique (cookie signé HMAC, 30 j) ;
  pas de multi-utilisateurs, pas de récupération de compte. Ne pas exposer sans HTTPS.
- **Mono-utilisateur** : SQLite local, pas de sauvegarde intégrée — sauvegarder `./data`.

## Crédits et licences tierces

- [MediaPipe Tasks Vision](https://www.npmjs.com/package/@mediapipe/tasks-vision) (@1.1.1) — Apache-2.0.
- Modèle [Pose Landmarker (lite)](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker)
  de Google — Apache-2.0.
- Les deux sont téléchargés au build (Dockerfile) ou, en développement, servis par le CDN jsDelivr.

## Licence

MIT — voir [LICENSE](LICENSE). © 2026 VDH.
