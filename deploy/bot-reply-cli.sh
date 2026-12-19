#!/usr/bin/env bash
# Commande "bot-reply" (installee dans /usr/local/bin)
ENVF=${BOT_REPLY_ENVF:-/etc/bot-reply.env}
APP=${BOT_REPLY_APP:-/opt/bot-reply}
BACKUP=${BOT_REPLY_BACKUP:-/var/lib/bot-reply/backup-app.tgz}
UPLOG=${BOT_REPLY_UPLOG:-/var/log/bot-reply-update.log}
FAILED=${BOT_REPLY_FAILED:-/var/lib/bot-reply/update-failed}
DATA=${BOT_REPLY_DATA_DIR:-/var/lib/bot-reply/data}
PORT=3100
envget() { sed -n "s/^$1=//p" "$ENVF" 2>/dev/null | head -1; }
REPO=$(envget BOT_REPLY_REPO); REPO=${REPO:-AurelXP7841/whatsappbotreply}
REF=$(envget BOT_REPLY_REF); REF=${REF:-main}
RAW=${BOT_REPLY_RAW:-https://raw.githubusercontent.com/$REPO/$REF}
localver() { node -p 'require(process.argv[1]).version' "$APP/package.json" 2>/dev/null || echo 0.0.0; }
remotever() { curl -fsS -m 20 "$RAW/package.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))'; }
newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ]; }   # $1 est plus recent que $2
stamp() { date '+%F %T'; }
need_root() { [ "$(id -u)" = 0 ] || { echo "Ajoutez sudo :  sudo bot-reply $1"; exit 1; }; }
# Nettoyage complet des navigateurs puis reinstallation : arrete le bot, supprime Chromium (Playwright), Google Chrome,
# leurs caches et les sessions WhatsApp (profils Chrome), puis reinstalle tout depuis GitHub (install.sh, avec retour arriere automatique du programme).
# CONSERVE : reglages, documents, memoire, mot de passe (data/ hors sessions).
clean_reinstall() {
  systemctl stop bot-reply 2>/dev/null
  pkill -f "$APP/browsers" 2>/dev/null; pkill -f "/var/lib/bot-reply/data/sessions" 2>/dev/null
  rm -rf --one-file-system -- "${APP:?}/browsers" "${DATA:?}/sessions" "${HOME_BOT:-/var/lib/bot-reply}/.cache" "${BOT_REPLY_ROOT_HOME:-/root}/.cache/ms-playwright" "${BOT_REPLY_ROOT_HOME:-/root}/.cache/puppeteer" 2>/dev/null
  [ -n "${BOT_REPLY_NO_APT:-}" ] || DEBIAN_FRONTEND=noninteractive apt-get purge -y google-chrome-stable chromium chromium-browser >/dev/null 2>&1 || true
  echo "$(stamp) navigateurs et sessions WhatsApp effaces : reinstallation" >>"$UPLOG" 2>/dev/null
  BOT_REPLY_FORCE=1 bash "$0" autoupdate-run
}
case "${1:-help}" in
  clean-reinstall) need_root clean-reinstall; clean_reinstall; echo "Termine. Rescannez les QR codes dans le panneau (Accueil)." ;;
  status)  echo "bot-reply v$(localver)"; systemctl status bot-reply --no-pager -l | head -20 ;;
  logs)    echo "(Ctrl+C pour quitter)"; journalctl -u bot-reply -f -n 80 --no-pager -o cat ;;
  start|stop|restart) need_root "$1"; systemctl "$1" bot-reply && echo "OK : $1" ;;
  url)
    IP=$(curl -fsS -m 6 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')
    echo "Panneau : http://$IP:$PORT   (ou via tunnel SSH : http://127.0.0.1:$PORT)" ;;
  version) echo "installee : $(localver) | disponible : $(remotever 2>/dev/null || echo '?')" ;;
  update)   # mise a jour immediate (meme si la version n'a pas change)
    need_root update
    curl -fsSL "$RAW/install.sh" | bash ;;
  autoupdate-run)   # appele par le minuteur systemd (toutes les heures) : met a jour seulement si une version plus recente existe ; retour arriere automatique si ca echoue
    need_root autoupdate-run
    exec >>"$UPLOG" 2>&1
    L=$(localver); R=$(remotever) || { echo "$(stamp) verification impossible (reseau ?)"; exit 0; }
    FORCE=${BOT_REPLY_FORCE:-0}   # 1 = reinstalle meme sans version plus recente (bouton du panneau), avec le meme retour arriere automatique
    if [ "$FORCE" != 1 ] && ! newer "$R" "$L"; then echo "$(stamp) a jour (v$L)"; exit 0; fi
    if [ "$FORCE" != 1 ] && [ "$(cat "$FAILED" 2>/dev/null)" = "$R" ]; then echo "$(stamp) v$R deja essayee et echouee : on attend une version plus recente"; exit 0; fi
    echo "$(stamp) nouvelle version : v$L -> v$R"
    mkdir -p "$(dirname "$BACKUP")"
    tar -C "$(dirname "$APP")" -czf "$BACKUP" --exclude="$(basename "$APP")/browsers" "$(basename "$APP")" || { echo "$(stamp) sauvegarde impossible : mise a jour annulee"; exit 1; }
    T=$(mktemp)
    if curl -fsSL -m 60 "$RAW/install.sh" -o "$T" && bash "$T"; then
      rm -f "$FAILED"; echo "$(stamp) mise a jour terminee : v$(localver)"
    else
      echo "$R" > "$FAILED"; echo "$(stamp) ECHEC de la mise a jour : retour a la version v$L"
      systemctl stop bot-reply 2>/dev/null
      find "$APP" -mindepth 1 -maxdepth 1 ! -name browsers -exec rm -rf {} +
      tar -C "$(dirname "$APP")" -xzf "$BACKUP" && systemctl start bot-reply
      echo "$(stamp) ancienne version restauree (v$(localver))"
      exit 1
    fi
    rm -f "$T" ;;
  ctl-run)   # appele par bot-reply-ctl.path (root) : execute les demandes deposees par le panneau. LISTE BLANCHE stricte, aucun argument ne vient du panneau.
    need_root ctl-run
    CIN=${BOT_REPLY_CTL_IN:-/var/lib/bot-reply/ctl-in}; COUT=${BOT_REPLY_CTL_OUT:-/var/lib/bot-reply-ctl}
    mkdir -p "$COUT"; touch "$UPLOG"; chmod 644 "$UPLOG"
    result() { printf '{"action":"%s","state":"%s","at":%s000,"message":"%s"}\n' "$1" "$2" "$(date +%s)" "$3" > "$COUT/.last.tmp" && chmod 644 "$COUT/.last.tmp" && mv -f "$COUT/.last.tmp" "$COUT/last.json"; }
    while IFS= read -r -d '' f; do
      # tout ce qui n'est pas un simple fichier (lien, tube, dossier) est supprime sans etre lu
      if [ ! -f "$f" ] || [ -L "$f" ]; then rm -rf --one-file-system -- "$f"; continue; fi
      A=$(timeout 2 head -c 40 -- "$f" 2>/dev/null | tr -dc 'a-z-'); rm -f -- "$f"
      case "$A" in
        update|force-update)
          B=$(localver)
          result "$A" running "Mise à jour en cours (3 à 6 minutes) : le panneau va se couper puis revenir."
          if [ "$A" = force-update ]; then BOT_REPLY_FORCE=1 bash "$0" autoupdate-run; else bash "$0" autoupdate-run; fi
          RC=$?; N=$(localver)
          if [ "$RC" != 0 ]; then result "$A" error "La mise à jour a échoué : l'ancienne version (v$N) a été restaurée. Voir l'historique."
          elif [ "$A" = force-update ]; then result "$A" done "Réinstallation terminée (v$N)."
          elif [ "$B" != "$N" ]; then result "$A" done "Mise à jour terminée : v$B vers v$N."
          else
            FV=$(cat "$FAILED" 2>/dev/null | tr -dc '0-9A-Za-z.+-')
            if [ -n "$FV" ] && newer "$FV" "$N"; then result "$A" error "La version v$FV a déjà échoué ici et n'est plus retentée. Publiez une version plus récente, ou utilisez « Réinstaller »."
            else result "$A" done "Déjà à jour (v$N)."; fi
          fi ;;
        clean-reinstall)
          result "$A" running "Nettoyage complet puis réinstallation (5 à 10 minutes) : le panneau va se couper puis revenir."
          if clean_reinstall; then result "$A" done "Nettoyage et réinstallation terminés (v$(localver)). Rescannez les QR codes dans l'onglet Accueil."
          else result "$A" error "La réinstallation a échoué. Voir l'historique ; en SSH : sudo bot-reply clean-reinstall"; fi ;;
        autoupdate-on)
          if systemctl enable --now bot-reply-update.timer >/dev/null 2>&1; then result "$A" done "Mises à jour automatiques activées."; else result "$A" error "Impossible d'activer le minuteur de mise à jour."; fi ;;
        autoupdate-off)
          if systemctl disable --now bot-reply-update.timer >/dev/null 2>&1; then result "$A" done "Mises à jour automatiques désactivées."; else result "$A" error "Impossible de désactiver le minuteur de mise à jour."; fi ;;
        stop)
          result "$A" done "Bot arrêté. Pour le relancer : sudo bot-reply start (SSH)."
          systemctl stop bot-reply ;;
        *) result "${A:-vide}" error "Demande inconnue ignorée." ;;
      esac
    done < <(find "$CIN" -mindepth 1 -maxdepth 1 -print0 2>/dev/null | sort -z) ;;
  autoupdate)
    need_root autoupdate
    case "${2:-}" in
      on)  systemctl enable --now bot-reply-update.timer && echo "Mises a jour automatiques : ACTIVEES" ;;
      off) systemctl disable --now bot-reply-update.timer && echo "Mises a jour automatiques : desactivees" ;;
      *)   echo "Etat : $(systemctl is-enabled bot-reply-update.timer 2>&1) | version $(localver)"; echo "Usage : sudo bot-reply autoupdate on|off | historique : bot-reply updatelog" ;;
    esac ;;
  updatelog) tail -n 40 "$UPLOG" 2>/dev/null || echo "Aucune mise a jour pour l'instant." ;;
  password)
    need_root password
    if [ -z "${2:-}" ]; then echo "Usage : sudo bot-reply password 'nouveau mot de passe'"; exit 1; fi
    case "$2" in *\'*|*\"*|*\\*|*\$*|*\`*) echo "Caracteres interdits : ' \" \\ \$ \`"; exit 1;; esac
    sed -i "s|^BOT_PANEL_PASSWORD=.*|BOT_PANEL_PASSWORD=$2|" "$ENVF" && rm -f /var/lib/bot-reply/data/panel-auth.json && systemctl restart bot-reply && echo "Mot de passe change." ;;
  diag)
    echo "===== bot-reply diag ($(date '+%F %T')) ====="
    . /etc/os-release 2>/dev/null; echo "Systeme : ${PRETTY_NAME:-?} $(uname -m) | noyau $(uname -r)"
    echo "bot-reply : v$(localver) | mises a jour auto : $(systemctl is-enabled bot-reply-update.timer 2>&1)"
    echo "Node : $(node -v 2>&1) | RAM : $(free -m | awk '/Mem:/{print $2" Mo (libre "$7" Mo)"}') | swap : $(free -m | awk '/Swap:/{print $2" Mo"}') | disque libre : $(df -h / | awk 'NR==2{print $4}')"
    echo "--- service ---"; systemctl is-active bot-reply; systemctl is-enabled bot-reply
    echo "--- port $PORT ---"; (ss -ltnp 2>/dev/null | grep ":$PORT " || echo "rien n'ecoute sur $PORT")
    echo "--- panneau en local ---"; curl -s -o /dev/null -m 5 -w "HTTP %{http_code}\n" "http://127.0.0.1:$PORT/" || echo "ne repond pas"
    echo "--- navigateurs ---"
    for b in /usr/bin/google-chrome-stable /usr/bin/chromium /snap/bin/chromium; do [ -x "$b" ] && echo "$b : $("$b" --version 2>&1 | head -1)"; done
    ls -d /opt/bot-reply/browsers/chromium-* 2>/dev/null
    echo "--- pare-feu ---"; (ufw status 2>/dev/null | head -5); (iptables -S INPUT 2>/dev/null | grep -E "$PORT|REJECT" | head -5)
    echo "--- journal (120 dernieres lignes) ---"
    journalctl -u bot-reply -n 120 --no-pager -o cat
    echo "===== fin ====="; echo "(le mot de passe n'apparait pas ici : vous pouvez tout copier-coller)" ;;
  *) cat <<H
bot-reply : status | logs | url | restart | stop | start | password 'nouveau' | update | version | autoupdate on/off | updatelog | diag
H
  ;;
esac
