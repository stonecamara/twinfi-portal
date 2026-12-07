# Installation détaillée

Ce guide part d'un Linux vierge (Ubuntu 24.04+ ou dérivé) avec NetworkManager et une carte
Wi-Fi. Comptez vingt minutes. Les commandes supposent que le dépôt est cloné dans
`~/twinfi-portal` ; adaptez les chemins sinon.

## 0. Schéma réseau utilisé

| Élément | Valeur |
|---|---|
| Interface amont (Internet) | `wlo1`, adresse fournie par le réseau Wi-Fi existant |
| Interface point d'accès | `wlo1_ap` (créée à la volée, `192.168.50.1/24`) |
| Plage DHCP des clients | `192.168.50.10` → `.100` |
| SSID / mot de passe | `Internet for Everyone` / `portail2026` |
| Portail | `192.168.50.1:2090` (alias DNS `status.client`) |
| openNDS | port `2050`, interface `wlo1_ap` |

Si votre réseau amont utilise déjà `192.168.50.0/24`, changez la constante `GW` dans
`demarrer-partage.sh`, les plages dans la conf dnsmasq générée et `fasremoteip` côté openNDS.

## 1. Dépendances

```bash
sudo apt update
sudo apt install -y opennds dnsmasq iptables iw sqlite3 openssl git \
  build-essential pkg-config libnl-3-dev libnl-genl-3-dev libssl-dev
```

Les quatre derniers paquets servent uniquement à compiler hostapd (étape 3) : sans les
en-têtes `libnl`, la compilation s'arrête sur `netlink/genl/genl.h: No such file`.

Node.js ≥ 22.5 est nécessaire (le projet utilise le module intégré `node:sqlite`). Les
dépôts Ubuntu 24.04 ne proposent que Node 18, qui échoue au démarrage :

```bash
node -v   # v22.5.0 ou plus ? sinon, installer Node 22 :
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # doit afficher v22.5.0 ou plus
```

`weasyprint` est facultatif, uniquement pour l'export PDF des tickets :

```bash
sudo apt install -y weasyprint   # ou : pipx install weasyprint
```

## 2. Récupérer le projet

```bash
git clone https://github.com/<votre-compte>/twinfi-portal.git
cd twinfi-portal
```

## 3. Compiler hostapd corrigé

Les cartes Intel (iwlwifi) refusent une commande `nl80211` optionnelle ; hostapd ≥ 2.11 la
traite comme fatale et refuse de démarrer l'AP. Le script récupère les sources amont,
neutralise ce contrôle et installe le binaire dans `bin/hostapd-twinfi` :

```bash
bash build-hostapd.sh
bin/hostapd-twinfi -v    # doit afficher une version 2.11 ou plus
```

Sur une carte non Intel, vous pouvez utiliser l'hostapd du système (`sudo apt install hostapd`
puis `TWINFI_HOSTAPD=/usr/sbin/hostapd`), mais le binaire corrigé fonctionne partout.

## 4. Premier lancement : clé FAS et mot de passe admin

```bash
node server.js
```

Au premier démarrage, le serveur crée `/var/lib/twinfi/` (base SQLite), génère
`secret.key` (clé partagée avec openNDS) et `admin.pass`, puis affiche l'URL de
l'administration. Notez le mot de passe, puis arrêtez avec `Ctrl+C`.

Si le dossier n'est pas accessible en écriture :

```bash
sudo mkdir -p /var/lib/twinfi && sudo chown "$(id -u):$(id -g)" /var/lib/twinfi
```

Récupérez la clé, elle servira à l'étape suivante :

```bash
sudo cat /var/lib/twinfi/secret.key
```

## 5. Autoriser le portail à piloter openNDS sans mot de passe

Le veilleur de quotas appelle `ndsctl json` et `ndsctl deauth`. Accordez uniquement ces
deux commandes :

```bash
printf '%s ALL=(root) NOPASSWD: /usr/bin/ndsctl json, /usr/bin/ndsctl deauth *\n' "$USER" \
  | sudo tee /etc/sudoers.d/twinfi-portal
sudo chmod 0440 /etc/sudoers.d/twinfi-portal
sudo visudo -c -f /etc/sudoers.d/twinfi-portal   # doit dire "parsed OK"
```

Sans cette étape, mettez `TWINFI_SUDO=0` et lancez le portail en root : moins recommandé.

## 6. Configurer openNDS

Sous Debian et Ubuntu, openNDS lit **`/etc/opennds/opennds.conf`** — un fichier plat au
format `Cle valeur`, complété par des blocs `FirewallRuleSet`. Le format `uci`
(`/etc/config/opennds`, commandes `uci set`) ne concerne que OpenWrt et n'a aucun effet ici.

Écrivez les options TwinFi à la fin du fichier en remplaçant `<cle-secrete>` par le contenu
de `secret.key` :

```bash
KEY=$(sudo cat /var/lib/twinfi/secret.key)
sudo cp /etc/opennds/opennds.conf /etc/opennds/opennds.conf.bak
# supprime d'abord d'eventuelles valeurs precedentes (etape re-executable)
sudo sed -i '/^\(login_option_enabled\|fasport\|faspath\|fas_secure_enabled\|gatewayfqdn\|fasremoteip\|fasremotefqdn\|faskey\)[[:space:]]/d' \
  /etc/opennds/opennds.conf
sudo tee -a /etc/opennds/opennds.conf >/dev/null <<EOF

# --- TwinFi ---
login_option_enabled 0
fasport 2090
faspath /
fas_secure_enabled 1
gatewayfqdn status.client
fasremoteip 192.168.50.1
fasremotefqdn status.client
faskey $KEY
EOF
grep -cE '^(faskey|fasport)[[:space:]]' /etc/opennds/opennds.conf   # doit afficher 2
```

Puis l'interface gérée : la ligne `GatewayInterface` existe déjà, souvent commentée et
réglée sur `br-lan`. Décommentez-la et mettez le nom de votre interface AP :

```bash
sudo sed -i 's/^#\?GatewayInterface .*/GatewayInterface wlo1_ap/' /etc/opennds/opennds.conf
grep -n '^GatewayInterface' /etc/opennds/opennds.conf     # GatewayInterface wlo1_ap
```

Vérifiez les règles `users-to-router` du fichier : elles doivent autoriser DNS (53, udp et
tcp), DHCP (67), le portail (2090) et, si vous voulez administrer depuis le Wi-Fi, 22 et 443.

```bash
sed -n '/FirewallRuleSet users-to-router/,/^}/p' /etc/opennds/opennds.conf
```

Trois options sont indispensables au bon fonctionnement : `fas_secure_enabled 1` (sinon la
page du portail n'affiche aucun formulaire), `faskey` identique à `secret.key` (sinon
« Token is invalid ») et `GatewayInterface` = nom exact de l'interface AP. Le fichier complet
de référence est [`examples/opennds.conf.example`](../examples/opennds.conf.example).

## 7. Brancher le BinAuth

openNDS appelle `/usr/lib/opennds/binauth_log.sh`, qui source le fichier
`custombinauth.sh` s'il existe. Créez donc un aiguillage vers **votre** copie :

```bash
sudo tee /usr/lib/opennds/custombinauth.sh >/dev/null <<EOF
#!/bin/bash
[ -r "$PWD/custombinauth.sh" ] && . "$PWD/custombinauth.sh"
EOF
sudo chmod 755 /usr/lib/opennds/custombinauth.sh
```

Le fichier est *sourcé* : il ne doit jamais contenir `exit`, seulement `return`.

## 8. (Facultatif) Service systemd pour le portail

```bash
sudo cp examples/twinfi-portal.service /etc/systemd/system/
sudo sed -i "s|/opt/twinfi-portal|$PWD|g; s|User=twinfi|User=$USER|g" \
  /etc/systemd/system/twinfi-portal.service
sudo systemctl daemon-reload
sudo systemctl enable --now twinfi-portal
systemctl status twinfi-portal --no-pager
```

Le portail écoute sur `127.0.0.1` par défaut ; mettez `Environment=TWINFI_BIND=0.0.0.0`
dans le service (c'est le cas dans l'exemple) pour qu'il réponde aux clients du Wi-Fi.

## 9. Démarrer le partage

Connectez d'abord le PC au Wi-Fi qui fournit Internet (point d'accès du téléphone, box…),
puis :

```bash
sudo bash demarrer-partage.sh start
```

Le script : détecte le canal de l'amont, déclare `wlo1_ap` non gérée par NetworkManager,
crée l'interface AP, démarre hostapd, écrit la conf DHCP/DNS, active le NAT et les
acceptations `FORWARD`, force `fas_secure_enabled=1` et redémarre openNDS.

## 10. Vérifications

À faire une fois, dans l'ordre. Chaque ligne doit renvoyer la valeur indiquée.

```bash
iw dev wlo1_ap info | grep -E 'type|channel'      # type AP, channel = celui de wlo1
ip -4 addr show wlo1_ap | grep inet               # 192.168.50.1/24
cat /var/lib/misc/dnsmasq.leases                  # un bail apparaît quand un client se connecte
sudo -n ndsctl json | grep -E 'state|client_list_length'   # client Preauthenticated
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.50.1:2090/   # 200
dig +short @192.168.50.1 status.client            # 192.168.50.1
dig +short @192.168.50.1 example.com              # une adresse IP (DNS amont)
```

Ensuite, sur un téléphone : oublier le réseau, se reconnecter, la notification « Se connecter
au réseau » doit apparaître, la page s'ouvrir avec un champ de code. Côté admin, créez un
ticket, saisissez-le, puis vérifiez :

```bash
sudo -n ndsctl json | grep -E 'state|this_session'   # Authenticated, octets qui montent
```

## 11. Si quelque chose ne va pas

```bash
sudo bash diag.sh
```

Puis comparez avec [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md), qui reprend les pannes réelles
et leur correctif.
