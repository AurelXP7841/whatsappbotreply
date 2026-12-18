#!/usr/bin/env bash
# Commande "bot-reply" (installee dans /usr/local/bin)
ENVF=${BOT_REPLY_ENVF:-/etc/bot-reply.env}
APP=${BOT_REPLY_APP:-/opt/bot-reply}
BACKUP=${BOT_REPLY_BACKUP:-/var/lib/bot-reply/backup-app.tgz}
UPLOG=${BOT_REPLY_UPLOG:-/var/log/bot-reply-update.log}
FAILED=${BOT_REPLY_FAILED:-/var/lib/bot-reply/update-failed}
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
case "${1:-help}" in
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
    if ! newer "$R" "$L"; then echo "$(stamp) a jour (v$L)"; exit 0; fi
    if [ "$(cat "$FAILED" 2>/dev/null)" = "$R" ]; then echo "$(stamp) v$R deja essayee et echouee : on attend une version plus recente"; exit 0; fi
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
