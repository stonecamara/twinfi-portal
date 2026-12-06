#!/usr/bin/env bash
# Diagnostic en lecture seule du portail captif (ne modifie rien).
#   sudo bash twinfi-portal/diag.sh
set -u

APIF=${TWINFI_AP_IF:-wlo1_ap}
IF=${TWINFI_UPLINK:-wlo1}
GW=192.168.50.1

line() { printf '\n===== %s =====\n' "$*"; }

line "clients vus par openNDS"
ndsctl json 2>&1 | head -20

line "clients associes au point d'acces"
iw dev "$APIF" station dump 2>/dev/null | grep -E '^Station|signal:' || echo "aucun"

line "baux DHCP"
cat /var/lib/misc/dnsmasq.leases 2>/dev/null || echo "aucun bail"

line "regles FORWARD (openNDS filtre ici)"
iptables -S FORWARD 2>&1 | head -30

line "regles NAT"
iptables -t nat -S 2>&1 | head -25

line "chaine openNDS"
iptables -S ndsNET 2>&1 | head -20
nft list table inet opennds 2>/dev/null | head -40

line "portail joignable en HTTP sur la passerelle"
curl -s -m 4 -o /dev/null -w "http://%{url_effective} -> %{http_code}\n" "http://$GW:2090/" 2>&1 || echo "echec"

line "resolution status.client depuis la passerelle"
getent hosts status.client || echo "status.client ne resout pas"

line "chemin reseau d'un client authentifie"
ip route get 1.1.1.1 from 192.168.50.71 2>&1 | head -3

line "journal openNDS (30 dernieres lignes)"
journalctl -u opennds -n 30 --no-pager 2>&1 | tail -30

line "log openNDS"
tail -30 /run/ndslog/ndslog.log 2>&1 || echo "illisible"
