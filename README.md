# whatsappbotreply

Bot de réponses automatiques **WhatsApp** (Business ou perso) dont les réponses sont écrites par **Meta AI** (la discussion « Meta AI » dans WhatsApp), avec tes consignes et tes documents. Panneau de contrôle web, mémoire des personnes, recherche internet, cahier de texte EcoleDirecte.

> Usage non officiel (WhatsApp Web automatisé) : WhatsApp peut restreindre un numéro qui envoie des messages automatisés. Voir « Limites » dans `LISEZMOI.txt`.

## Installer sur Ubuntu Server (une commande)

```bash
curl -fsSL https://raw.githubusercontent.com/AurelXP7841/whatsappbotreply/main/install.sh | sudo bash
```

À la fin, la console affiche l'adresse du panneau : `http://IP_DU_SERVEUR:3100`.

- **Mot de passe par défaut : `azerty123`** → à changer tout de suite dans *Réglages > Mot de passe du panneau*.
- Il faut ouvrir le **port TCP 3100** chez l'hébergeur (Oracle Cloud : *VCN > Security List > Ingress rule*).
  Sans ouvrir de port : `ssh -L 3100:127.0.0.1:3100 utilisateur@IP` puis <http://127.0.0.1:3100>.
- Ensuite, onglet **Accueil** : scanner le QR code avec le téléphone (WhatsApp Business > Appareils connectés).
- Choisir son mot de passe dès l'installation : `curl -fsSL …/install.sh | sudo BOT_PANEL_PASSWORD='mon-mot-de-passe' bash` (sans `'`, `"`, `\`, `$`, `` ` ``).

### Hébergement gratuit conseillé
Oracle Cloud « Always Free » : machine **Ubuntu 22.04/24.04 ARM (Ampere A1)**, 2 Go de RAM ou plus (pas la petite machine AMD à 1 Go). Ou un Raspberry Pi / vieux PC à la maison (IP résidentielle, mieux vue par WhatsApp). Vérifier les conditions chez le fournisseur, elles changent.

### Mises à jour automatiques
Un minuteur vérifie GitHub **toutes les heures**. Quand la `version` du `package.json` sur `main` est plus récente que celle installée, le serveur se met à jour tout seul (réglages, sessions WhatsApp, documents et mot de passe conservés). Avant de mettre à jour il fait une sauvegarde : si l'installation ou le redémarrage échoue, il **revient automatiquement à l'ancienne version** et n'insiste pas tant qu'une version plus récente n'est pas publiée. Pour publier une mise à jour : modifier les fichiers, **augmenter `version` dans `package.json`**, pousser sur `main`. Pour ne pas attendre l'heure : Réglages > **Mettre à jour maintenant**. Si vous avez poussé sans augmenter `version` : **Réinstaller (même version)**. Couper : Réglages > Désactiver, ou `sudo bot-reply autoupdate off`.

### Tout est aussi dans le panneau : Réglages
Depuis la version 1.3.0, **chaque commande ci-dessous a son équivalent dans l'onglet Réglages** (cartes « Mot de passe du panneau » et « Serveur et mises à jour »), sans SSH. La seule exception : relancer un bot **arrêté** (`sudo bot-reply start`), puisque le panneau s'arrête avec lui.

### Commandes sur le serveur
| Commande (SSH) | Effet | Dans le panneau (Réglages) |
|---|---|---|
| `bot-reply logs` | journal en direct (erreurs comprises) | bouton « Journal en direct » (onglet Journal) |
| `bot-reply status` | état du service | carte « Serveur et mises à jour » |
| `bot-reply restart` | redémarre le service | « Redémarrer le bot » |
| `bot-reply stop` / `start` | arrête / démarre (démarre seul au boot) | « Arrêter le bot » ; `start` : SSH uniquement |
| `bot-reply url` | affiche l'adresse du panneau | « Adresse du panneau » |
| `bot-reply password 'nouveau'` | réinitialise le mot de passe | « Mot de passe du panneau » (oubli : SSH) |
| `bot-reply update` | met à jour tout de suite depuis GitHub | « Mettre à jour maintenant » / « Réinstaller (même version) » |
| `bot-reply version` | version installée / disponible | « Version installée » / « Version sur GitHub » |
| `sudo bot-reply autoupdate on` / `off` | active / coupe les mises à jour automatiques | bouton Activer / Désactiver |
| `sudo bot-reply clean-reinstall` | arrête le bot, supprime Chromium/Chrome, leurs caches et les sessions WhatsApp, puis réinstalle tout (garde réglages, documents, mémoire, mot de passe) | « Tout nettoyer et réinstaller » |
| `bot-reply updatelog` | historique des mises à jour | « Historique des mises à jour » |
| `bot-reply diag` | rapport complet à copier-coller | « Rapport de diagnostic » |

> **Première fois (passage à la 1.3.0)** : les boutons qui demandent les droits root (mise à jour, arrêt, mises à jour auto) ont besoin d'un petit service installé par `install.sh`. Sur un serveur déjà installé, tapez **une seule fois** `sudo bot-reply update` (ou attendez la mise à jour automatique, ≤ 1 h). Ensuite tout se fait depuis le panneau.

Erreur pendant l'installation : elle s'affiche dans la console (et dans `/var/log/bot-reply-install.log`) — copier-coller le tout.

## Installer sur Windows
Installer Node.js LTS et Chrome, puis double-clic sur `start-bot-reply.bat` (voir `LISEZMOI.txt`). Panneau : <http://127.0.0.1:3100>.

## Fichiers utiles
- `LISEZMOI.txt` : mode d'emploi complet du bot (en français).
- `README-AI.md` : guide pour une IA (Claude…) qui doit utiliser ou améliorer ce projet.
- `install.sh`, `deploy/` : installation Ubuntu.
- `src/`, `panel/`, `test/` : code, interface web, tests (`npm test`).

## Où sont les données (serveur)
`/var/lib/bot-reply/data` : `config.json` (réglages), `sessions/` (sessions WhatsApp = équivalent d'être connecté, **ne jamais partager**), `docs/`, `memory.json`, `ecoledirecte.json`, `logs/`. Le mot de passe du panneau : `/etc/bot-reply.env` (puis `panel-auth.json` une fois changé depuis le panneau).
