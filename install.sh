#!/usr/bin/env bash
# bot-reply : installeur Ubuntu/Debian. Telecharge le programme depuis GitHub puis l'installe en service systemd.
#   curl -fsSL https://raw.githubusercontent.com/AurelXP7841/whatsappbotreply/main/install.sh | sudo bash
# Mot de passe du panneau par defaut : azerty123 (a changer dans le panneau). Relancer = mise a jour (donnees conservees).
# Mises a jour automatiques : un minuteur systemd verifie GitHub toutes les heures (desactiver : sudo bot-reply autoupdate off).
# Variables facultatives : BOT_AUTOUPDATE=0 (pas de mise a jour auto), BOT_PANEL_PASSWORD, BOT_PANEL_PORT, BOT_REPLY_REPO (defaut AurelXP7841/whatsappbotreply), BOT_REPLY_REF (defaut main), BOT_REPLY_SRC (dossier local des sources)
set -Eeuo pipefail

APP=/opt/bot-reply
DATA=/var/lib/bot-reply/data
USR=botreply
PORT="${BOT_PANEL_PORT:-3100}"
REPO="${BOT_REPLY_REPO:-AurelXP7841/whatsappbotreply}"
REF="${BOT_REPLY_REF:-main}"
LOG=/var/log/bot-reply-install.log
ENVF=/etc/bot-reply.env

c() { printf '\033[%sm%s\033[0m\n' "$1" "$2"; }
step() { echo; c "1;36" "=== $* ==="; }
warn() { c "1;33" "ATTENTION : $*"; }

[ "$(id -u)" = 0 ] || { c 1\;31 "Lancez avec sudo (voir README)."; exit 1; }
exec > >(tee -a "$LOG") 2>&1

trap 'rc=$?; echo; c "1;31" "################ ERREUR ################"; echo "Etape en cours : ${CURRENT:-?}"; echo "Ligne $LINENO du script, commande : $BASH_COMMAND (code $rc)"; echo "Journal complet : $LOG"; echo "-> COPIEZ-COLLEZ tout ce texte (a partir de la ligne \"=== \" precedente) pour obtenir de l aide."; exit $rc' ERR

CURRENT="verifications"
step "bot-reply : installation ($(date '+%F %T'))"
command -v apt-get >/dev/null || { c 1\;31 "Ce script est fait pour Ubuntu/Debian (apt)."; exit 1; }
. /etc/os-release 2>/dev/null || true
ARCH=$(dpkg --print-architecture)
echo "Systeme : ${PRETTY_NAME:-inconnu} | architecture : $ARCH | RAM : $(awk '/MemTotal/{printf "%d Mo",$2/1024}' /proc/meminfo)"
systemctl --version >/dev/null 2>&1 || { c 1\;31 "systemd est requis (conteneur non supporte)."; exit 1; }

# --- mot de passe du panneau ---
PW="${BOT_PANEL_PASSWORD:-}"
if [ -z "$PW" ] && [ -f "$ENVF" ]; then PW=$(sed -n 's/^BOT_PANEL_PASSWORD=//p' "$ENVF" | head -1); fi
GENERATED=0
if [ -z "$PW" ]; then PW=azerty123; GENERATED=1; fi   # mot de passe par defaut : a changer dans le panneau (Reglages)
case "$PW" in *\'*|*\"*|*\\*|*\$*|*\`*|*$'\n'*) c 1\;31 "Le mot de passe ne doit contenir ni quote, ni guillemet, ni \\, ni \$, ni accent grave."; exit 1;; esac

# --- swap si peu de memoire (Chrome est gourmand) ---
CURRENT="memoire"
MEM_MB=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 3000 ] && [ "$(swapon --show --noheadings | wc -l)" = 0 ]; then
  step "Ajout de 2 Go de swap (RAM : ${MEM_MB} Mo)"
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile; mkswap /swapfile >/dev/null; swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
[ "$MEM_MB" -lt 900 ] && warn "moins de 1 Go de RAM : WhatsApp Web (Chrome) risque de ne pas tenir. Choisissez un serveur avec au moins 2 Go."

# --- paquets ---
CURRENT="paquets systeme"
step "Paquets systeme"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends curl ca-certificates gnupg tar gzip openssl fonts-liberation xdg-utils tzdata

CURRENT="Node.js"
step "Node.js"
NODE_OK=0
if command -v node >/dev/null && [ "$(node -p 'parseInt(process.versions.node)')" -ge 18 ]; then NODE_OK=1; fi
if [ "$NODE_OK" = 0 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
node -v; npm -v

# --- programme ---
CURRENT="telechargement du programme"
step "Installation du programme dans $APP"
UPDATER_WAS_OFF=0
if [ -f /etc/systemd/system/bot-reply-update.timer ] && ! systemctl is-enabled bot-reply-update.timer >/dev/null 2>&1; then UPDATER_WAS_OFF=1; fi
id -u $USR >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/bot-reply --shell /usr/sbin/nologin $USR
systemctl stop bot-reply 2>/dev/null || true
mkdir -p "$APP" "$DATA"
SRC="${BOT_REPLY_SRC:-}"
if [ -z "$SRC" ] && [ -f "$0" ] && [ -f "$(dirname "$0")/package.json" ] && [ -d "$(dirname "$0")/src" ]; then SRC="$(cd "$(dirname "$0")" && pwd)"; fi
if [ -z "$SRC" ]; then
  SRC=$(mktemp -d)
  URL="https://github.com/$REPO/archive/refs/heads/$REF.tar.gz"
  echo "Telechargement : $URL"
  curl -fsSL "$URL" | tar xz -C "$SRC" --strip-components=1
fi
[ -f "$SRC/package.json" ] || { c 1\;31 "Sources introuvables dans $SRC"; exit 1; }
CURRENT="copie du programme"
find "$APP" -mindepth 1 -maxdepth 1 ! -name node_modules ! -name browsers -exec rm -rf {} +
tar -C "$SRC" --exclude=./node_modules --exclude=./.git --exclude=./data -cf - . | tar -C "$APP" -xf -
chmod +x "$APP/deploy/bot-reply-cli.sh"
install -m 755 "$APP/deploy/bot-reply-cli.sh" /usr/local/bin/bot-reply

CURRENT="npm install"
step "Dependances Node (2-5 minutes)"
cd "$APP"
PUPPETEER_SKIP_DOWNLOAD=1 PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1 npm install --omit=dev --no-audit --no-fund

# --- navigateurs ---
CURRENT="navigateurs"
step "Navigateurs (Chrome / Chromium) : le bot essaie l'un puis l'autre"
OKB=0
if [ "$ARCH" = amd64 ]; then
  if command -v google-chrome-stable >/dev/null; then OKB=1; else
    if curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && apt-get install -y /tmp/chrome.deb; then OKB=1; else warn "Google Chrome non installe (on tente Chromium)"; fi
    rm -f /tmp/chrome.deb
  fi
fi
export PLAYWRIGHT_BROWSERS_PATH="$APP/browsers"
mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"
if ls "$PLAYWRIGHT_BROWSERS_PATH"/chromium-* >/dev/null 2>&1; then OKB=1; echo "Chromium deja installe."
elif (cd /tmp && npx --yes playwright@latest install --with-deps chromium); then OKB=1; else
  [ "$OKB" = 1 ] && warn "Chromium (Playwright) non installe, Chrome suffira." || { c 1\;31 "Aucun navigateur n'a pu etre installe."; exit 1; }
fi
chmod -R a+rX "$APP/browsers" 2>/dev/null || true

# --- configuration ---
CURRENT="configuration"
step "Configuration du service"
umask 077
cat > "$ENVF" <<ENV
BOT_PANEL_PASSWORD=$PW
BOT_PANEL_HOST=0.0.0.0
BOT_REPLY_DATA=$DATA
PLAYWRIGHT_BROWSERS_PATH=$APP/browsers
NODE_ENV=production
BOT_REPLY_REPO=$REPO
BOT_REPLY_REF=$REF
ENV
umask 022
chmod 600 "$ENVF"
if [ ! -f "$DATA/config.json" ]; then
  TZN=$(timedatectl show -p Timezone --value 2>/dev/null || echo Europe/Paris)
  echo "Fuseau horaire du serveur : $TZN (change avec : sudo timedatectl set-timezone Europe/Paris)"
fi
# pont panneau -> root (Reglages > Serveur et mises a jour) : le panneau depose une demande dans ctl-in, un service root l'execute (liste blanche)
mkdir -p /var/lib/bot-reply/ctl-in /var/lib/bot-reply-ctl
chown -R $USR:$USR /var/lib/bot-reply
chmod 700 /var/lib/bot-reply/ctl-in
chown root:root /var/lib/bot-reply-ctl; chmod 755 /var/lib/bot-reply-ctl
chown -R root:root "$APP"; chmod -R a+rX "$APP"

cat > /etc/systemd/system/bot-reply.service <<UNIT
[Unit]
Description=bot-reply (WhatsApp + Meta AI)
After=network-online.target
Wants=network-online.target

[Service]
User=$USR
WorkingDirectory=$APP
EnvironmentFile=$ENVF
Environment=HOME=/var/lib/bot-reply
ExecStart=$(command -v node) src/index.js
Restart=always
RestartSec=5
KillMode=control-group
TimeoutStopSec=20
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/bot-reply-update.service <<UNIT
[Unit]
Description=bot-reply : verification des mises a jour
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/bot-reply autoupdate-run
UNIT
cat > /etc/systemd/system/bot-reply-update.timer <<UNIT
[Unit]
Description=bot-reply : mises a jour automatiques (toutes les heures)

[Timer]
OnBootSec=15min
OnUnitActiveSec=1h
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
UNIT
cat > /etc/systemd/system/bot-reply-ctl.service <<UNIT
[Unit]
Description=bot-reply : execute les demandes du panneau (mise a jour, arret...)

[Service]
Type=oneshot
ExecStart=/usr/local/bin/bot-reply ctl-run
TimeoutStartSec=2h
UNIT
cat > /etc/systemd/system/bot-reply-ctl.path <<UNIT
[Unit]
Description=bot-reply : surveille les demandes du panneau

[Path]
DirectoryNotEmpty=/var/lib/bot-reply/ctl-in
Unit=bot-reply-ctl.service

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable bot-reply >/dev/null 2>&1
if systemctl enable --now bot-reply-ctl.path >/dev/null 2>&1; then touch /var/lib/bot-reply-ctl/ready; else warn "pont panneau->serveur non active (les boutons de mise a jour du panneau ne marcheront pas ; commandes SSH inchangees)."; fi
if [ "${BOT_AUTOUPDATE:-1}" = 0 ]; then systemctl disable --now bot-reply-update.timer >/dev/null 2>&1 || true
elif [ "$UPDATER_WAS_OFF" = 1 ]; then echo "Mises a jour automatiques : laissees desactivees (choix precedent)."
else systemctl enable --now bot-reply-update.timer >/dev/null 2>&1 && echo "Mises a jour automatiques : activees (verification toutes les heures)."; fi

# --- pare-feu local ---
CURRENT="pare-feu"
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "$PORT"/tcp >/dev/null && echo "ufw : port $PORT ouvert."
fi
if command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  iptables -C INPUT -p tcp --dport "$PORT" -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport "$PORT" -j ACCEPT
  command -v netfilter-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || true
  echo "iptables : port $PORT ouvert."
fi

# --- demarrage ---
CURRENT="demarrage"
step "Demarrage"
systemctl restart bot-reply
OK=0
for i in $(seq 1 45); do
  if curl -fsS -m 3 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then OK=1; break; fi
  sleep 2
done
if [ "$OK" != 1 ]; then
  c "1;31" "Le panneau ne repond pas apres 90 s. Dernieres lignes du journal :"
  journalctl -u bot-reply -n 60 --no-pager || true
  echo; echo "-> COPIEZ-COLLEZ tout ce texte pour obtenir de l'aide."
  exit 1
fi

IP=$(curl -fsS -m 6 https://api.ipify.org 2>/dev/null || curl -fsS -m 6 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')
echo
c "1;32" "################################################################"
c "1;32" "  INSTALLATION TERMINEE - bot-reply tourne (demarre tout seul au boot)"
c "1;32" "################################################################"
echo
echo "  1) Ouvrez dans votre navigateur :   http://$IP:$PORT"
if [ "$GENERATED" = 1 ]; then echo "     Mot de passe par defaut :        $PW"; c "1;33" "     >>> CHANGEZ-LE tout de suite : Reglages > Mot de passe du panneau (le panneau est visible depuis internet)."; else echo "     Mot de passe :                   celui que vous avez choisi"; fi
echo "  2) Onglet Accueil : scannez le QR code avec le telephone (WhatsApp Business > Appareils connectes)."
echo
echo "  Si la page ne s'ouvre pas : le port $PORT est ferme chez l'hebergeur."
echo "     -> ouvrez le port TCP $PORT dans son pare-feu (Oracle : VCN > Security List > Ingress rule ; AWS/GCP : Security group / regle de pare-feu)."
echo "     -> OU, sans rien ouvrir (plus sur) :  ssh -L $PORT:127.0.0.1:$PORT utilisateur@$IP   puis http://127.0.0.1:$PORT"
echo
echo "  Mises a jour automatiques : activees (toutes les heures). Etat : bot-reply version | historique : bot-reply updatelog | couper : sudo bot-reply autoupdate off"
echo "  Commandes :  bot-reply status | logs | restart | stop | start | update | diag | password"
echo "  En cas d'erreur : tapez  bot-reply diag  et copiez-collez le resultat."
echo
exit 0
