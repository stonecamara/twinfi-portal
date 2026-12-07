# TwinFi — portail captif Wi-Fi à tickets

TwinFi transforme un PC Linux en borne Wi-Fi à accès payant (ou contrôlé) : le client
choisit le réseau, voit s'ouvrir une page de connexion, saisit un **code de ticket**, et
navigue jusqu'à épuisement de son volume ou de sa date d'expiration.

Pas de cloud, pas de compte, pas de dépendance propriétaire : openNDS pour l'interception
réseau, un petit serveur Node.js pour la page et l'administration, SQLite pour les tickets.

## Sommaire

- [Fonctionnalités](#fonctionnalités)
- [Comment ça marche](#comment-ça-marche)
- [Prérequis](#prérequis)
- [Installation](#installation)
- [Utilisation quotidienne](#utilisation-quotidienne)
- [Configuration](#configuration)
- [Sécurité](#sécurité)
- [Dépannage](#dépannage)
- [Limites connues](#limites-connues)
- [Structure du dépôt](#structure-du-dépôt)
- [Contribuer](#contribuer)
- [Licence](#licence)

## Fonctionnalités

- **Tickets prépayés** : code de 8 caractères (sans tiret, insensible à la casse à la
  saisie), volume en Mo/Go, durée de validité en jours, libellé et note libres.
- **Un ticket = un appareil à la fois** : un code déjà utilisé par un autre appareil est
  refusé tant que la session est ouverte.
- **Quotas appliqués par openNDS** : au moment de l'authentification, le volume restant du
  ticket est converti en quota openNDS ; un veilleur (`poller.js`) enregistre la
  consommation et coupe la session à épuisement.
- **Révocation immédiate** depuis l'administration (déconnexion du client en cours).
- **Administration web** : création, liste, recherche, export CSV, impression et export
  PDF des tickets.
- **Journal local** : sessions, octets entrants/sortants, motif de déconnexion, événements.
- **Auto-hébergé et hors-ligne** : aucune requête sortante, aucune police ni script tiers.

## Comment ça marche

```
   Téléphone                     PC Linux (routeur)                        Internet
 ┌───────────┐    Wi-Fi    ┌───────────────────────┐   NAT    ┌────────────┐
 │  client   │────────────▶│ wlo1_ap 192.168.50.1  │─────────▶│ wlo1 amont │
 └───────────┘             │  hostapd + dnsmasq    │          └────────────┘
       │                   │                       │
       │  requête HTTP     │  openNDS intercepte   │
       └──────────────────▶│  et redirige vers le  │
                           │  portail (port 2090)  │
                           └───────────┬───────────┘
                                       │  FAS : page de saisie du ticket
                                       ▼
                            ┌──────────────────────┐
                            │ server.js → fas.js   │  valide le code,
                            │ admin.js  poller.js  │  fabrique `custom`
                            │ db.js (SQLite)       │  signé (HMAC-SHA256)
                            └──────────┬───────────┘
                                       │  POST /opennds_auth/ (tok + custom)
                                       ▼
                            ┌──────────────────────┐
                            │ openNDS → BinAuth    │  custombinauth.sh vérifie
                            │ custombinauth.sh     │  la signature et le volume
                            └──────────────────────┘
```

Le déroulé exact, en quatre temps :

1. **Détection.** Le client demande une page quelconque ; openNDS répond par une
   redirection vers le portail (`http://status.client:2090/`). `status.client` résout
   localement vers la passerelle, ce qui rend le portail joignable *avant* toute
   authentification.
2. **Page de connexion.** openNDS ajoute un `hid` (identifiant de session) à l'URL ; le
   portail affiche le formulaire. Il ne fait aucune confiance à ce `hid` : la preuve
   d'authenticité est le jeton `tok = sha256(hid + faskey)`, recalculé par openNDS.
   ⚠️ Cela impose `fas_secure_enabled = 1` dans la configuration openNDS : au niveau 0,
   aucun `hid` n'est transmis et la page reste vide.
3. **Validation.** Le portail cherche le ticket, vérifie son statut, son volume restant,
   son expiration, puis fabrique `custom = base64("ticket=<id>,sig=<HMAC-SHA256>")` signé
   avec la même clé. Rien de ce que le navigateur envoie n'est cru sur parole.
4. **Autorisation.** openNDS appelle le BinAuth (`custombinauth.sh`), qui revérifie la
   signature, relit le volume restant dans SQLite et fixe les quotas. En cas de refus, le
   client reste bloqué sur la page du portail avec le motif.

## Prérequis

| Élément | Détail |
|---|---|
| Système | Linux avec NetworkManager, `iw`, `iptables` (testé sur Ubuntu, noyau 7.0) |
| Wi-Fi | Carte capable de faire tourner un point d'accès ; **voir [Limites connues](#limites-connues)** pour les cartes Intel/iwlwifi |
| Node.js | ≥ 22.5 (utilise `node:sqlite`, sans dépendance npm) |
| openNDS | ≥ 10.x (`sudo apt install opennds`), avec BinAuth |
| DHCP/DNS | `dnsmasq` |
| Facultatif | `weasyprint` (export PDF), `sqlite3`, `openssl` (BinAuth) |

## Installation

Guide détaillé et vérifications pas à pas : **[docs/INSTALL.md](docs/INSTALL.md)**.
Résumé :

```bash
git clone https://github.com/<votre-compte>/twinfi-portal.git
cd twinfi-portal

# 1. Dependances (les en-tetes libnl servent a compiler hostapd)
sudo apt install -y opennds dnsmasq iptables iw sqlite3 openssl git \
  build-essential pkg-config libnl-3-dev libnl-genl-3-dev libssl-dev

# Node.js >= 22.5 (Ubuntu 24.04 ne fournit que Node 18) :
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs && node -v

# 2. hostapd corrige (obligatoire sur les cartes Intel, cf. Limites connues)
bash build-hostapd.sh

# 3. BinAuth : openNDS "source" ce fichier, il doit pointer vers votre copie
sudo tee /usr/lib/opennds/custombinauth.sh >/dev/null <<EOF
#!/bin/bash
[ -r "$PWD/custombinauth.sh" ] && . "$PWD/custombinauth.sh"
EOF
sudo chmod 755 /usr/lib/opennds/custombinauth.sh

# 4. Premiere execution : cree le portail, la cle FAS et le mot de passe admin
node server.js

# 5. openNDS lit /etc/opennds/opennds.conf (format uci = OpenWrt uniquement) :
#    y reporter les options de examples/opennds.conf.example, dont
#    faskey = contenu de /var/lib/twinfi/secret.key, puis :
sudo bash demarrer-partage.sh start
```

Le portail se lance soit au premier plan, soit via le service fourni
(`examples/twinfi-portal.service`).

## Utilisation quotidienne

```bash
sudo bash demarrer-partage.sh start    # point d'acces + DHCP + NAT + openNDS
sudo bash demarrer-partage.sh status   # etat : canaux, clients, processus
sudo bash demarrer-partage.sh stop     # coupe tout proprement
sudo bash diag.sh                      # diagnostic en lecture seule
```

- **Réseau diffusé** : `Internet for Everyone` (mot de passe `portail2026`, modifiable via
  `TWINFI_AP_SSID` / `TWINFI_AP_PASS`).
- **Page client** : `http://status.client:2090/` (ou `http://192.168.50.1:2090/`).
- **Administration** : `http://192.168.50.1:2090/admin`, utilisateur `admin`, mot de passe
  généré au premier lancement dans `/var/lib/twinfi/admin.pass`. Lisez-le, puis conservez-le
  hors du dépôt : il n'est jamais versionné.
- **Connexion directe sur le PC** : `node server.js` puis `http://127.0.0.1:2090/admin`
  (`TWINFI_BIND=0.0.0.0` pour écouter sur toutes les interfaces).

Depuis l'administration : créer un lot de tickets (volume, durée, libellé), puis
imprimer, exporter en CSV ou générer un PDF à distribuer.

## Configuration

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `TWINFI_PORT` | `2090` | Port du portail (doit correspondre à `fasport`) |
| `TWINFI_BIND` | `127.0.0.1` | Adresse d'écoute (mettre `0.0.0.0` pour servir les clients) |
| `TWINFI_DATA` | `/var/lib/twinfi` | Dossier des données (base, mot de passe admin) |
| `TWINFI_DB` | `<data>/twinfi.db` | Base SQLite |
| `TWINFI_SECRET` | `<data>/secret.key` | Clé FAS, identique à `faskey` d'openNDS |
| `TWINFI_ADMIN_PASS` | `<data>/admin.pass` | Mot de passe admin (généré si absent) |
| `TWINFI_PUBLIC_URL` | `http://status.client:2090` | URL affichée dans les tickets |
| `TWINFI_POLL_MS` | `5000` | Période du veilleur de quotas |
| `TWINFI_EXPIRY_DAYS` | `30` | Validité par défaut d'un ticket |
| `TWINFI_NDSCTL` | `/usr/bin/ndsctl` | Chemin de `ndsctl` |
| `TWINFI_SUDO` | activé | Préfixe les appels `ndsctl` par `sudo -n` |
| `TWINFI_WEASYPRINT` | `weasyprint` | Binaire d'export PDF |
| `TWINFI_MOCK` | — | Fichier JSON simulant `ndsctl` (tests, `selftest.js`) |

Côté point d'accès : `TWINFI_UPLINK` (interface connectée à Internet, `wlo1`),
`TWINFI_AP_IF` (`wlo1_ap`), `TWINFI_AP_SSID`, `TWINFI_AP_PASS`, `TWINFI_HOSTAPD`.

### Réglages openNDS qui comptent

| Option | Valeur | Pourquoi |
|---|---|---|
| `gatewayinterface` | `wlo1_ap` | doit être l'interface du point d'accès |
| `fasport` / `faspath` | `2090` / `/` | port et chemin du portail |
| `fas_secure_enabled` | **`1`** | niveau 0 = pas de `hid` = page sans formulaire |
| `faskey` | contenu de `secret.key` | même clé des deux côtés, sinon « Token is invalid » |
| `gatewayfqdn` | `status.client` | nom résolu localement vers la passerelle |
| `fasremoteip` | `192.168.50.1` | adresse du portail, indépendante du DNS |
| `users_to_router` | DNS, DHCP, SSH, 80, 443, 2090 | ce que le client peut joindre sans être authentifié |

Exemple complet : [`examples/opennds.conf.example`](examples/opennds.conf.example).

## Sécurité

- Les codes de ticket ne sont **jamais** transmis au client sous forme de secret d'accès :
  c'est le serveur qui décide, puis signe sa décision.
- La clé FAS (`secret.key`) et le mot de passe admin ne doivent pas être versionnés :
  `.gitignore` les exclut, ils sont créés à la volée avec les droits `0600`.
- Le portail s'écoute par défaut sur `127.0.0.1` : n'ouvrez `0.0.0.0` que sur un réseau de
  confiance, l'administration n'est protégée que par mot de passe (pas de TLS).
- Aucune limitation de débit par ticket n'est appliquée par défaut ; openNDS sait le faire
  si vous le souhaitez (`upload_rate`/`download_rate` dans le BinAuth).

Détails et durcissement : **[docs/SECURITY.md](docs/SECURITY.md)**.

## Dépannage

Les cinq pièges rencontrés en conditions réelles, avec le symptôme, la cause et le correctif
(le tout est déjà géré par `demarrer-partage.sh` et documenté dans
[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)) :

| Symptôme | Cause | Correctif |
|---|---|---|
| Aucune notification de portail | Le DNS local ne résout aucun nom externe : la sonde du téléphone échoue | serveurs amont explicites (`server=`) dans la conf dnsmasq |
| Page du portail vide, sans champ de code | `fas_secure_enabled = 0` : openNDS n'envoie pas de `hid` | passer à `1` |
| « Token is invalid » | `faskey` ≠ `secret.key` | recopier la clé dans openNDS |
| Ticket accepté mais pas d'Internet | Docker laisse `FORWARD` en `DROP`, après la chaîne d'openNDS | acceptations explicites `FORWARD` pour `wlo1_ap` |
| Point d'accès qui refuse de démarrer | hostapd 2.11 traite une erreur iwlwifi comme fatale | `build-hostapd.sh` (patch) |

## Limites connues

- **Cartes Intel/iwlwifi** : une seule radio, donc l'AP doit être sur le **même canal** que
  la connexion amont (`demarrer-partage.sh` le détecte et l'applique). Cela interdit de
  changer de canal en cours de route et impose de se connecter au Wi-Fi amont **avant** de
  démarrer le partage.
- Le portail suppose une plage LAN `192.168.50.0/24` (constantes dans les scripts) ;
  adaptez-les si votre réseau amont l'utilise déjà.
- Pas de TLS sur le portail : les tickets circulent en clair sur le réseau local.
- Les quotas sont comptés par openNDS en Ko ; le portail arrondit le volume restant au Ko
  supérieur, ce qui peut laisser quelques centaines d'octets de marge.
- L'export PDF suppose `weasyprint` installé ; sans lui, tout le reste fonctionne.

## Structure du dépôt

```
twinfi-portal/
├── demarrer-partage.sh   point d'acces, DHCP/DNS, NAT, redemarrage d'openNDS
├── diag.sh               diagnostic en lecture seule
├── build-hostapd.sh      recompilation d'hostapd (correctif iwlwifi)
├── custombinauth.sh      BinAuth openNDS : signature + quotas
├── server.js             serveur HTTP (FAS + admin + healthz)
├── fas.js                page de connexion, validation du code, jeton `tok`
├── admin.js              interface d'administration, CSV, PDF
├── poller.js             veilleur de quotas, deconnexion automatique
├── db.js                 schema SQLite et requetes
├── ndsctl.js             appels a ndsctl (avec mode simule pour les tests)
├── config.js             lecture de la configuration (variables d'environnement)
├── selftest.js           tests de bout en bout sans materiel
├── public/style.css      feuille de style
├── docs/                 installation, architecture, depannage, securite
└── examples/             configurations openNDS, dnsmasq, service systemd
```

## Contribuer

Les rapports de bugs et les correctifs sont bienvenus — voir
[CONTRIBUTING.md](CONTRIBUTING.md). Avant toute proposition, lancez :

```bash
node selftest.js
```

## Licence

MIT — voir [LICENSE](LICENSE).

---

### English summary

TwinFi is a self-hosted captive portal for Linux: openNDS intercepts unauthenticated HTTP,
a small Node.js server serves the ticket page and an admin panel, and SQLite stores vouchers
with volume and time quotas. Authentication decisions are signed with an HMAC key shared
with openNDS's BinAuth hook. No cloud, no npm dependencies (Node ≥ 22.5), MIT licensed.
See `docs/INSTALL.md` for setup and `docs/TROUBLESHOOTING.md` for the network pitfalls.
