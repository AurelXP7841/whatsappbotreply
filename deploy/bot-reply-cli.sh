#!/usr/bin/env bash
# Commande "bot-reply" (installee dans /usr/local/bin)
ENVF=/etc/bot-reply.env
PORT=3100
need_root() { [ "$(id -u)" = 0 ] || { echo "Ajoutez sudo :  sudo bot-reply $1"; exit 1; }; }
case "${1:-help}" in
  status)  systemctl status bot-reply --no-pager -l | head -20 ;;
  logs)    echo "(Ctrl+C pour quitter)"; journalctl -u bot-reply -f -n 80 --no-pager -o cat ;;
  start|stop|restart) need_root "$1"; systemctl "$1" bot-reply && echo "OK : $1" ;;
  url)
    IP=$(curl -fsS -m 6 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')
    echo "Panneau : http://$IP:$PORT   (ou via tunnel SSH : http://127.0.0.1:$PORT)" ;;
  update)
    need_root update
    curl -fsSL https://raw.githubusercontent.com/AurelXP7841/whatsappbotreply/main/install.sh | bash ;;
  password)
    need_root password
    if [ -z "${2:-}" ]; then echo "Usage : sudo bot-reply password 'nouveau mot de passe'"; exit 1; fi
    case "$2" in *\'*|*\"*|*\\*|*\$*|*\`*) echo "Caracteres interdits : ' \" \\ \$ \`"; exit 1;; esac
    sed -i "s|^BOT_PANEL_PASSWORD=.*|BOT_PANEL_PASSWORD=$2|" "$ENVF" && rm -f /var/lib/bot-reply/data/panel-auth.json && systemctl restart bot-reply && echo "Mot de passe change." ;;
  diag)
    echo "===== bot-reply diag ($(date '+%F %T')) ====="
    . /etc/os-release 2>/dev/null; echo "Systeme : ${PRETTY_NAME:-?} $(uname -m) | noyau $(uname -r)"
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
bot-reply : status | logs | url | restart | stop | start | password 'nouveau' | update | diag
H
  ;;
esac
