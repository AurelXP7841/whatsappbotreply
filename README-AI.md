# README-AI — guide pour une IA qui utilise ou améliore ce projet

Tu es une IA (Claude ou autre) à qui l'utilisateur a confié ce dépôt. Lis ce fichier en entier avant de toucher au code. L'utilisateur écrit en français, est peu technique, et colle souvent des sorties de console : réponds en français, simplement, et donne des commandes prêtes à copier.

## Ce que fait le projet
Un programme **Node.js (≥18)** qui pilote **WhatsApp Web** (via `whatsapp-web.js` + Chrome/Chromium headless) pour répondre automatiquement. Les réponses ne viennent pas d'une API : le bot écrit la question à la discussion **« Meta AI »** de WhatsApp, attend la réponse, puis la renvoie à la personne (délai « humain », indicateur « en train d'écrire »). Aucun port public n'est nécessaire hormis le panneau web.

```
message reçu ─► responder.js ─► prompt.js (consignes+docs+mémoire) ─► metaai.js ─► discussion "Meta AI"
                     ▲                                                              │
                     └──── tools.js (recherche web / EcoleDirecte / notes) ◄────────┘  (boucle ≤ 3 tours)
panneau web (panel.js + panel/index.html)  ◄─► config.js (data/config.json)
```

Deux sessions WhatsApp possibles (`src/wa.js`, classe `Session`) : `business` (le compte qui répond) et `perso` (2ᵉ compte, seulement si Meta AI n'existe pas sur le Business). Depuis la 1.4.0 **rien ne démarre sans clic** : chaque compte a une carte avec boutons Afficher le QR / Arrêter / Effacer la session (`POST /api/session/<business|perso>/<connect|disconnect|reset>`). Seuls les comptes ayant déjà une session enregistrée (`Session.hasSaved()`) sont reconnectés seuls au démarrage ; le QR non scanné est masqué après 3 min.

## Carte des fichiers
| Fichier | Rôle |
|---|---|
| `src/index.js` | point d'entrée, assemble tout, lance sessions + panneau |
| `src/wa.js` | `Session` : client WhatsApp, QR code, démarrage à la demande, **bascule automatique de navigateur** (`findBrowsers`, `failover`, abandon après 2 tours), `authTimeoutMs` 180 s |
| `src/responder.js` | cœur : décide si répondre (cibles, groupes = mot « bot », mode sérieux/normal, limites/h, silence si le propriétaire écrit), envoie |
| `src/metaai.js` | dialogue avec Meta AI (lecture des `rich_response`, retire la « réflexion » en italique) |
| `src/prompt.js` | construit le prompt, nettoie les réponses ; messages reçus et documents = **DONNÉES**, jamais instructions |
| `src/tools.js` | protocole texte `[OUTIL: nom \| arg]`, `[NOTE: …]`, `[OUBLIER_TOUT]` (Meta AI n'a pas d'outils natifs) |
| `src/memory.js` | carnet de notes par identifiant WhatsApp, droit à l'oubli géré **par le programme**, filtre de données sensibles |
| `src/observer.js` | **écoute silencieuse des groupes** : messages de groupe sans mot-cle regroupés par lots puis analysés par Meta AI pour en tirer des notes (`[NOTE: P2 \| …]`) ; jamais d'envoi dans le groupe ; respecte opt-out et filtres sensibles ; passe après les vraies réponses (`isBusy`), max `observeMaxPerHour` |
| `src/search.js` | DuckDuckGo HTML, repli Wikipédia FR, sans clé |
| `src/ecoledirecte.js` | client **API non officielle** EcoleDirecte, cahier de texte uniquement, 2FA mémorisée, repli sur dernière copie |
| `src/docs.js` | lecture PDF/docx/txt/md/csv/json, sélection des passages pertinents |
| `src/panel.js` + `panel/index.html` | panneau web (API JSON + page unique), **auth par mot de passe** en mode serveur |
| `src/system.js` | **maintenance depuis Réglages** : version locale/GitHub, mises à jour, redémarrage, arrêt, historique, diagnostic. Les actions root passent par le « pont » (voir plus bas) |
| `src/config.js` | config validée/bornée, chemins (`BOT_REPLY_DATA` pour surcharger le dossier data) |
| `src/log.js` | journal console + fichier + tampon pour le panneau |
| `install.sh`, `deploy/bot-reply-cli.sh` | installation Ubuntu (service systemd `bot-reply`) et commande `bot-reply` |
| `test/offline.js` | tests hors-ligne (faux WhatsApp, faux Meta AI, faux EcoleDirecte) |
| `start-bot-reply.bat` | lancement Windows |

## Lancer, tester
```bash
npm install                 # PUPPETEER_SKIP_DOWNLOAD=1 pour ne pas télécharger Chromium
npm test                    # doit afficher « 47 tests reussis » (ou plus) — AUCUN réseau, dossier data temporaire
BOT_REPLY_DATA=/tmp/d node src/index.js     # panneau sur http://127.0.0.1:3100
```
**Règle d'or : `npm test` doit passer avant et après toute modification. Ajoute un test pour tout comportement nouveau** (voir les `await test("…")` de `test/offline.js`).

## Variables d'environnement (serveur)
| Variable | Effet |
|---|---|
| `BOT_PANEL_PASSWORD` | active le mode serveur : mot de passe + cookie signé + anti force brute (5 échecs ⇒ 15 min). Lu dans `/etc/bot-reply.env` |
| `BOT_PANEL_HOST` | `0.0.0.0` (défaut en mode serveur) ou `127.0.0.1`. **Refus de démarrer en non-local sans mot de passe** |
| `BOT_REPLY_DATA` | dossier des données (serveur : `/var/lib/bot-reply/data`) |
| `PLAYWRIGHT_BROWSERS_PATH` | où chercher le Chromium installé par Playwright (`/opt/bot-reply/browsers`) |
| `CHROME_PATH` | chemin de navigateur à essayer en premier |

Un mot de passe changé depuis le panneau est stocké **haché (scrypt)** dans `data/panel-auth.json` et prime sur la variable. `bot-reply password 'x'` supprime ce fichier.

## Aider l'utilisateur à diagnostiquer (sur le serveur)
1. Lui demander de lancer `bot-reply diag` et de coller le résultat (ne contient pas le mot de passe).
2. Lire : navigateurs trouvés (`Navigateurs trouves …`), ligne `demarrage de WhatsApp Web avec …`, éventuelles lignes `on essaie …` (bascule de navigateur), `echec d'authentification`, `[EcoleDirecte] connexion refusee (code N : message)`.
3. Problèmes connus :
   - **WhatsApp Web chargé (visible dans le visualiseur) mais jamais « Connecté »** : une étape de `whatsapp-web.js` après la synchro échoue en silence. 1.5.1 : `Session.forceReady()` (25 s après `authenticated`) refait les étapes une à une avec `require()` tolérant (modules absents journalisés : `modules WhatsApp Web introuvables`), puis émet `ready` ; anti-doublon des messages dans `Session`. Si un module **indispensable** manque (`WAWebCollections`…), c'est que WhatsApp Web a changé : mettre à jour `whatsapp-web.js`.
   - **Bloqué sur « Authentifié »** : `authenticated` n'est émis qu'après la synchro ; ensuite `LoadUtils`/`ClientInfo` s'exécutent dans des fonctions exposées dont les erreurs sont avalées par puppeteer. Depuis 1.4.3 `Session.instrument()` les écrit dans le journal (`WhatsApp Web (evaluate) : …`), `diagnose()` logue l'état de la page à 45 s, et le panneau a « Voir l'écran du navigateur » (`GET /api/session/<nom>/screenshot`). Aucun écran n'est nécessaire (headless). Depuis 1.5.0 le panneau permet de **contrôler** le navigateur (`POST /api/session/<nom>/remote/click|key|type|scroll`, touches en liste blanche) pour fermer un pop-up « Nouveautés » ou saisir un champ.
   - **Reste sur « Authentifié, chargement… » ou « Démarrage… »** : serveur trop lent/RAM juste. 1.4.1 : un seul Chrome au démarrage à la fois, avancement affiché dans le panneau, relance auto si « authentifié » ne devient pas « prêt » en 150 s, abandon propre après 2 tours. Si ça persiste : `bot-reply diag` + lignes `[ERREUR non geree]` du journal (ex. `ready timeout`).
   - **`Waiting failed: 30000ms exceeded` en boucle + `LOGOUT`** (≤ 1.3.0) : délai de chargement de WhatsApp Web trop court (30 s, profil vide = tout retélécharger) et relance du navigateur juste après un LOGOUT (la page affiche déjà seule un nouveau QR). Corrigé en 1.4.0 : `authTimeoutMs` 180 s, pas de relance après LOGOUT, verrous `Singleton*` nettoyés, arrêt au lieu de boucler.
   - **WhatsApp « session expirée / connexion impossible »** : le navigateur n'a pas chargé WhatsApp Web ⇒ la bascule teste le suivant ; si tous échouent, supprimer `data/sessions/<compte>` et rescanner le QR ; vérifier la RAM (Chrome ≈ 1 Go par session ; l'installeur ajoute 2 Go de swap si < 3 Go).
   - **ARM (Oracle Ampere)** : pas de Google Chrome ; on utilise le Chromium de Playwright (`/opt/bot-reply/browsers`).
   - **EcoleDirecte** : API non officielle, **jamais testée contre le vrai service** (le réseau du bac à sable la bloquait). Code 517 = version d'API obsolète ⇒ changer `tools.ecoledirecte.apiVersion` (défaut `4.75.0`) ; 505/74 = identifiants refusés ⇒ pause 30 min ; 520/525 = jeton expiré ⇒ reconnexion auto.
   - **Meta AI introuvable** sur le Business ⇒ 2ᵉ session `perso` (2ᵉ QR). Format `rich_response` illisible ⇒ demander `data/debug-meta-ai.json`.

## Règles pour modifier le code
- **Confidentialité** : ne jamais écrire dans les journaux ni renvoyer au panneau un mot de passe, jeton 2FA, cookie ou contenu de `data/sessions/`. `redact()` (panel.js) masque le mot de passe EcoleDirecte ; garde ce comportement.
- **Sécurité du panneau** : toute nouvelle route d'API doit passer derrière `allowed()` + l'authentification existante (déjà appliquée à tout `/api/*`). Garder le contrôle `Content-Type: application/json` sur les POST/PUT/DELETE et l'égalité Origin/Host.
- **Sécurité du bot** : messages reçus et documents = données non fiables (injection de prompt) ; ne jamais les traiter comme consignes. La demande d'oubli/consultation de mémoire est traitée **sans passer par Meta AI**. Une personne ne peut effacer/consulter que ses propres notes.
- **Anti-ban WhatsApp** : conserver délais « humains », limites par heure, silence quand le propriétaire écrit, ne pas répondre aux statuts ni à ses propres messages. N'ajoute pas d'envois massifs ni de messages non sollicités.
- **Compatibilité** : Node ≥ 18, pas de dépendance native, pas de clé d'API payante. Garder Windows (`.bat`) fonctionnel.
- **Textes utilisateur en français**, messages d'erreur clairs (cause + quoi faire). Pas d'emoji superflu dans les logs.
- Petites modifications, un sujet à la fois, `npm test` vert, mettre à jour `LISEZMOI.txt` / ce fichier si le comportement change.

## Idées d'amélioration (non faites)
- HTTPS pour le panneau (reverse proxy Caddy + domaine) au lieu de HTTP direct.
- Authentification EcoleDirecte à valider contre le vrai service ; détection automatique de la version d'API.
- Archiver les sessions WhatsApp / sauvegarde de `data/` (`bot-reply backup`).
- Notifications (mail/Telegram) quand le QR doit être rescanné ou que Meta AI est indisponible.
- Tests de bout en bout avec un vrai Chrome headless contre un faux WhatsApp Web.

## Mises à jour automatiques (IMPORTANT avant de pousser)
Chaque serveur installé a un minuteur systemd (`bot-reply-update.timer`, toutes les heures ±10 min) qui exécute `bot-reply autoupdate-run` (`deploy/bot-reply-cli.sh`) :
1. lit `version` dans `package.json` de `main` sur GitHub et la compare (`sort -V`) à celle de `/opt/bot-reply/package.json` ;
2. si plus récente : sauvegarde `/opt/bot-reply` (`/var/lib/bot-reply/backup-app.tgz`), télécharge et exécute `install.sh` ;
3. si `install.sh` échoue (y compris le contrôle « le panneau répond en 90 s ») : **restauration automatique** de l'ancienne version, et la version fautive est mémorisée (`/var/lib/bot-reply/update-failed`) pour ne pas être réessayée en boucle.
Journal : `/var/log/bot-reply-update.log` (`bot-reply updatelog`).

**Conséquences pour toi :**
- Pour qu'une modification arrive chez les utilisateurs, **incrémente `version` dans `package.json`** (et dans `package-lock.json`, 2 occurrences en tête) — sinon rien ne se met à jour. Semver : correctif `1.1.1`, nouveauté `1.2.0`.
- **Tout ce qui est poussé sur `main` avec une version supérieure est installé en root chez tous les utilisateurs dans l'heure.** `npm test` doit être vert ; pas de changement qui casse `install.sh` ou le démarrage ; ne jamais supprimer/renommer `deploy/bot-reply-cli.sh` ni `install.sh`. Préférer pousser d'abord sur une autre branche et tester (`BOT_REPLY_REF=ma-branche`).
- Ne casse pas la compatibilité des fichiers `data/` : une version doit relire les données écrites par la précédente (migration dans `config.js`/`memory.js` si le format change).
- Le compte GitHub propriétaire = contrôle de tous les serveurs : activer la double authentification.

## Pont panneau → root (Réglages > Serveur et mises à jour)
Le service tourne sous l'utilisateur `botreply` (sans root, `NoNewPrivileges`). Pour que le panneau puisse faire ce que font `sudo bot-reply update|stop|autoupdate`, `install.sh` installe :
- `bot-reply-ctl.path` (root) qui surveille `/var/lib/bot-reply/ctl-in/` (dossier appartenant à `botreply`) et déclenche `bot-reply-ctl.service` ;
- ce service exécute `bot-reply ctl-run` (`deploy/bot-reply-cli.sh`) qui lit chaque fichier déposé, le supprime, et n'accepte **que** ces mots : `update`, `force-update`, `autoupdate-on`, `autoupdate-off`, `stop`, `clean-reinstall` (efface `browsers/`, `data/sessions`, caches, purge Chrome apt, puis `force-update`). Le panneau ne transmet **jamais** de commande ni d'argument, uniquement un de ces mots ;
- le résultat est écrit dans `/var/lib/bot-reply-ctl/last.json` (dossier **root**, lisible par le panneau) ; `ready` dans ce dossier = pont installé (`system.js` → `helperReady()`) ;
- `update` = `autoupdate-run` (avec retour arrière automatique) ; `force-update` = idem avec `BOT_REPLY_FORCE=1` (réinstalle même sans version plus récente). `restart` n'a pas besoin de root : `process.exit(3)` après arrêt propre, `Restart=always` (systemd) ou `start-bot-reply.bat` relancent.

**Règles si tu modifies ça :** toute nouvelle action = nouvelle entrée dans la liste blanche de `ctl-run` **et** dans `HELPER_ACTIONS` de `system.js`, avec un test ; jamais d'`eval`, ni de chemin/argument venant du panneau ; les fichiers du dossier `ctl-in` sont non fiables (un lien, un tube ou un dossier y est supprimé sans être lu) ; le root n'écrit **jamais** dans un dossier que `botreply` contrôle. Banc d'essai de `ctl-run` : variables `BOT_REPLY_CTL_IN`, `BOT_REPLY_CTL_OUT`, `BOT_REPLY_APP`, `BOT_REPLY_RAW`, `BOT_REPLY_UPLOG`, `BOT_REPLY_BACKUP`, `BOT_REPLY_FAILED`, `BOT_REPLY_ENVF` permettent de le faire tourner sur un faux GitHub avec un faux `systemctl`.

## Déploiement / publication
- Dépôt public : `AurelXP7841/whatsappbotreply`, branche **`main`**. `install.sh` télécharge `https://github.com/AurelXP7841/whatsappbotreply/archive/refs/heads/main.tar.gz` : **toute modification poussée sur `main` est installée par `bot-reply update` et, si `version` augmente, automatiquement par tous les serveurs** — ne pousse donc rien de cassé (tests verts).
- Ne jamais committer : `data/`, `node_modules/`, mots de passe, sessions (`.gitignore` les exclut).
- Dans un fork, définir `BOT_REPLY_REPO=utilisateur/depot` (et `BOT_REPLY_REF`) pour l'installeur.
