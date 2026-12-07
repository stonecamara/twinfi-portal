#!/usr/bin/env bash
# Demarre le partage de connexion (point d'acces + DHCP + NAT) en gardant la
# connexion Internet existante sur la meme carte, et branche le portail.
#   sudo bash twinfi-portal/demarrer-partage.sh start
#   sudo bash twinfi-portal/demarrer-partage.sh stop
#   sudo bash twinfi-portal/demarrer-partage.sh status
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
HOSTAPD=${TWINFI_HOSTAPD:-$HERE/bin/hostapd-twinfi}
IF=${TWINFI_UPLINK:-wlo1}
APIF=${TWINFI_AP_IF:-wlo1_ap}
SSID=${TWINFI_AP_SSID:-"Internet for Everyone"}
PASS=${TWINFI_AP_PASS:-portail2026}
GW=192.168.50.1
HAPD_CONF=/run/twinfi-hostapd.conf
HAPD_LOG=/var/log/twinfi-hotspot.log
HAPD_PID=/run/twinfi-hostapd.pid
DNS_CONF=/run/twinfi-dnsmasq.conf
DNS_PID=/run/twinfi-dnsmasq.pid
PORTAL_URL=http://status.client/

need_root() {
  [[ $EUID -eq 0 ]] || { echo "Ce script doit tourner en root : sudo bash $0 $*"; exit 1; }
}

die() { echo "[!] $*" >&2; exit 1; }

stop_all() {
  for p in "$HAPD_PID" "$DNS_PID"; do
    [[ -f "$p" ]] && kill "$(cat "$p")" 2>/dev/null
    rm -f "$p"
  done
  pkill -f "hostapd-twinfi" 2>/dev/null
  pkill -f "dnsmasq --conf-file=$DNS_CONF" 2>/dev/null
  if [[ -f /etc/dnsmasq.d/twinfi.conf ]]; then
    rm -f /etc/dnsmasq.d/twinfi.conf
    systemctl restart dnsmasq >/dev/null 2>&1 || true
  fi
  iw dev "$APIF" del 2>/dev/null
  iptables -t nat -D POSTROUTING -o "$IF" -j MASQUERADE 2>/dev/null
  echo "[*] partage arrete"
}

show_status() {
  echo "--- interface Wi-Fi partagee ---"
  iw dev "$APIF" info 2>/dev/null | grep -E 'type|channel' || echo "  (absente)"
  echo "--- connexion Internet amont ---"
  iw dev "$IF" link 2>/dev/null | sed -n '1,2p'
  echo "--- processus ---"
  pgrep -af hostapd-twinfi || echo "  hostapd : arrete"
  pgrep -af "dnsmasq --conf-file=$DNS_CONF" || echo "  dnsmasq : arrete"
  echo "--- clients connectes ---"
  iw dev "$APIF" station dump 2>/dev/null | grep Station || echo "  aucun client"
}

start_all() {
  [[ -x "$HOSTAPD" ]] || die "hostapd corrige introuvable : $HOSTAPD (voir twinfi-portal/build-hostapd.sh)"
  command -v dnsmasq >/dev/null || die "dnsmasq absent : sudo apt-get install -y dnsmasq"

  # Canal obligatoire : la carte ne supporte qu'un seul canal pour client + AP.
  local chan freq
  chan=$(iw dev "$IF" info 2>/dev/null | sed -n 's/^[[:space:]]*channel \([0-9]\+\).*/\1/p' | head -1)
  if [[ -z "$chan" ]]; then
    freq=$(iw dev "$IF" link 2>/dev/null | sed -n 's/.*freq: \([0-9]\+\).*/\1/p' | head -1)
    if [[ -n "$freq" ]]; then
      if [[ "$freq" -lt 3000 ]]; then chan=$(( (freq - 2407) / 5 )); else chan=$(( (freq - 5000) / 5 )); fi
    fi
  fi
  if [[ -z "$chan" ]]; then
    die "$IF n'est connecte a aucun reseau : connecte d'abord le Wi-Fi amont."
  fi
  local hwmode=g
  [[ "$chan" -ge 36 ]] && hwmode=a
  echo "[*] amont : $(iw dev "$IF" link 2>/dev/null | sed -n 's/.*SSID: //p') - canal $chan"

  stop_all >/dev/null 2>&1
  sleep 1

  # NetworkManager doit ignorer l'interface du point d'acces : sinon il la
  # repasse en mode client (type managed) et casse l'AP.
  local NM_CONF=/etc/NetworkManager/conf.d/99-twinfi-unmanaged.conf
  if ! grep -qs "interface-name:$APIF" "$NM_CONF" 2>/dev/null; then
    mkdir -p /etc/NetworkManager/conf.d
    printf '[keyfile]\nunmanaged-devices=interface-name:%s\n' "$APIF" > "$NM_CONF"
    echo "[*] $APIF declare non gere par NetworkManager"
  fi
  systemctl reload NetworkManager >/dev/null 2>&1 || nmcli general reload >/dev/null 2>&1 || true
  sleep 1

  echo "[*] creation de $APIF (type AP)"
  iw dev "$IF" interface add "$APIF" type __ap || die "creation de $APIF impossible"
  ip link set "$APIF" up || die "impossible d'activer $APIF"
  nmcli device set "$APIF" managed no >/dev/null 2>&1 || true
  ip addr flush dev "$APIF"
  ip addr add "$GW/24" dev "$APIF" || die "impossible d'attribuer $GW"

  cat > "$HAPD_CONF" <<EOF
interface=$APIF
driver=nl80211
ctrl_interface=/run/hostapd
ssid=$SSID
hw_mode=$hwmode
channel=$chan
auth_algs=1
wmm_enabled=1
ieee80211n=1
wpa=2
wpa_passphrase=$PASS
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
EOF

  mkdir -p /run/hostapd
  : > "$HAPD_LOG"
  echo "[*] demarrage du point d'acces (SSID « $SSID »)"
  "$HOSTAPD" -B -P "$HAPD_PID" -f "$HAPD_LOG" "$HAPD_CONF" >/dev/null 2>&1
  sleep 8

  if ! pgrep -f "hostapd-twinfi" >/dev/null; then
    echo "[!] le point d'acces n'a pas demarre. Journal :"
    tail -20 "$HAPD_LOG"
    stop_all
    exit 1
  fi

  local ap_type
  ap_type=$(iw dev "$APIF" info 2>/dev/null | sed -n 's/.*type \(.*\)/\1/p' | head -1)
  if [[ "$ap_type" != "AP"* ]]; then
    echo "[!] $APIF est en type '${ap_type:-absent}' au lieu de AP :"
    tail -12 "$HAPD_LOG"
  fi

  # DHCP + DNS local (status.client doit resoudre vers la passerelle)
  local upstream_gw
  upstream_gw=$(ip route show default | awk '{print $3; exit}')
  local i
  for i in 1 2 3 4 5; do
    ip link show "$APIF" >/dev/null 2>&1 && break
    sleep 1
  done

  # DHCP : le dnsmasq du systeme tourne deja et occupe le port 53, donc on lui
  # ajoute la plage DHCP de l'AP au lieu de lancer une seconde instance.
  local DNS_SYS=/etc/dnsmasq.d/twinfi.conf
  if systemctl list-unit-files 2>/dev/null | grep -q '^dnsmasq\.service'; then
    mkdir -p /etc/dnsmasq.d
    cat > "$DNS_SYS" <<EOF
interface=$APIF
dhcp-authoritative
dhcp-range=192.168.50.10,192.168.50.100,255.255.255.0,12h
dhcp-option=3,$GW
dhcp-option=6,$GW
dhcp-option=114,$PORTAL_URL
address=/status.client/$GW
# Sans serveur amont explicite, dnsmasq ignore 127.0.0.53 (resolved) et ne
# resout aucun nom externe : la detection de portail captif echoue alors.
server=${upstream_gw:-1.1.1.1}
server=1.1.1.1
EOF
    systemctl restart dnsmasq >/dev/null 2>&1 \
      && echo "[*] DHCP/DNS actifs sur $APIF (dnsmasq systeme)" \
      || echo "[!] redemarrage de dnsmasq impossible"
  else
    cat > "$DNS_CONF" <<EOF
interface=$APIF
bind-interfaces
port=0
dhcp-authoritative
dhcp-range=192.168.50.10,192.168.50.100,255.255.255.0,12h
dhcp-option=3,$GW
dhcp-option=6,${upstream_gw:-1.1.1.1}
dhcp-option=114,$PORTAL_URL
address=/status.client/$GW
EOF
    echo "[*] demarrage DHCP/DNS sur $APIF (instance dediee)"
    dnsmasq --conf-file="$DNS_CONF" --pid-file="$DNS_PID" || echo "[!] dnsmasq a signale une erreur"
  fi

  # Routage des clients authentifies vers Internet
  sysctl -qw net.ipv4.ip_forward=1
  iptables -t nat -C POSTROUTING -o "$IF" -j MASQUERADE 2>/dev/null || \
    iptables -t nat -A POSTROUTING -o "$IF" -j MASQUERADE

  # Docker met la politique FORWARD en DROP : sans ces acceptations explicites,
  # les clients authentifies par openNDS passent la chaine nds_filter mais sont
  # jetes ensuite. openNDS continue de bloquer les clients non authentifies.
  iptables -C FORWARD -i "$APIF" -o "$IF" -j ACCEPT 2>/dev/null || \
    iptables -A FORWARD -i "$APIF" -o "$IF" -j ACCEPT
  iptables -C FORWARD -i "$IF" -o "$APIF" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || \
    iptables -A FORWARD -i "$IF" -o "$APIF" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  echo "[*] NAT actif vers $IF ($upstream_gw)"

  # Le portail implemente le mode "hid" (tok = sha256(hid + faskey)) : il faut
  # donc fas_secure_enabled = 1. En mode 0 openNDS n'envoie aucun hid, le
  # portail ne decode rien et n'affiche pas de formulaire de ticket.
  # OpenWrt : commande uci. Debian/Ubuntu : fichier plat /etc/opennds/opennds.conf.
  local NDS_CONF=/etc/opennds/opennds.conf
  if command -v uci >/dev/null 2>&1 && uci -q get opennds.setup >/dev/null 2>&1; then
    if [[ "$(uci -q get opennds.setup.fas_secure_enabled)" != "1" ]]; then
      uci set opennds.setup.fas_secure_enabled='1' && uci commit opennds \
        && echo "[*] openNDS : mode hid (niveau 1) applique"
    fi
  elif [[ -f "$NDS_CONF" ]]; then
    if ! grep -qE '^fas_secure_enabled[[:space:]]+1[[:space:]]*$' "$NDS_CONF"; then
      sed -i '/^fas_secure_enabled[[:space:]]/d' "$NDS_CONF"
      printf 'fas_secure_enabled 1\n' >> "$NDS_CONF"
      echo "[*] openNDS : mode hid (niveau 1) applique"
    fi
  else
    echo "[!] configuration openNDS introuvable : verifier fas_secure_enabled manuellement"
  fi

  # openNDS doit redecouvrir l'interface
  if systemctl list-unit-files 2>/dev/null | grep -q '^opennds'; then
    systemctl restart opennds 2>/dev/null && echo "[*] openNDS redemarre"
  fi
  (service opennds stop; sleep 2; service opennds start) >/dev/null 2>&1 && \
    echo "[*] openNDS redemarre (service)"

  echo
  echo "=== PARTAGE ACTIF ==="
  echo "  reseau  : $SSID"
  echo "  portail : http://$GW:2090  (et $PORTAL_URL apres connexion)"
  echo
  show_status
}

need_root "$@"
case "${1:-start}" in
  start)  start_all ;;
  stop)   stop_all ;;
  status) show_status ;;
  *)      echo "usage: $0 {start|stop|status}"; exit 2 ;;
esac
