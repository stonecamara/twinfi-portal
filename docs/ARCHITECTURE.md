# Architecture

TwinFi est un assemblage de briques simples, chacune remplaçable. Ce document décrit qui
fait quoi, dans quel ordre, et où sont les données.

## Vue d'ensemble

```
┌────────────────────────── PC routeur ──────────────────────────┐
│                                                                │
│  wlo1 (client)          wlo1_ap (AP) 192.168.50.1              │
│      │                        │                                │
│      │  NAT/MASQUERADE        │  hostapd (bin/hostapd-twinfi)   │
│      │◀───────────────────────┤  dnsmasq (DHCP + DNS)          │
│      │                        │                                │
│  iptables FORWARD             │  openNDS : port 2050           │
│                               │    ├─ intercepte le HTTP       │
│                               │    ├─ BinAuth → custombinauth  │
│                               │    └─ règles nft (nds_filter)  │
│                               │                                │
│  server.js :2090 ──────────────┘  FAS / admin                  │
│    ├─ fas.js    page + jeton tok + signature                   │
│    ├─ admin.js  tickets, CSV, PDF                              │
│    ├─ poller.js veilleur de quotas                             │
│    └─ db.js     SQLite /var/lib/twinfi/twinfi.db               │
└────────────────────────────────────────────────────────────────┘
```

## 1. Couche réseau

| Composant | Rôle | Fichier / origine |
|---|---|---|
| `demarrer-partage.sh` | orchestre tout : canal, interface AP, hostapd, DHCP, NAT, openNDS | dépôt |
| `hostapd` | diffuse le SSID et gère les associations | `bin/hostapd-twinfi` (compilé par `build-hostapd.sh`) |
| `dnsmasq` | DHCP `192.168.50.10-100`, DNS local, alias `status.client` | `/etc/dnsmasq.d/twinfi.conf` |
| `iptables` | NAT sortant et acceptations `FORWARD` | règles posées par le script |
| `openNDS` | interception et autorisation des clients | paquet `opennds` |

L'interface AP est créée en `type __ap` à partir de la même radio que `wlo1`, d'où
l'obligation de rester sur le canal de la connexion amont.

### Pourquoi ces acceptations `FORWARD`

Docker installe une politique `FORWARD DROP`. openNDS autorise les clients authentifiés dans
ses propres règles nftables, mais la chaîne `FORWARD` est traversée ensuite : sans
`ACCEPT` explicite pour `wlo1_ap → wlo1` et pour le trafic retour, le client authentifié
reste muet. Les règles ajoutées ne contredisent pas openNDS : les clients non authentifiés
sont rejetés dans la chaîne d'openNDS, avant.

### Pourquoi le DNS amont explicite

dnsmasq ignore les serveurs DNS situés sur la machine elle-même (`127.0.0.53`). Sans
`server=` dans la configuration, il ne résout donc aucun nom externe : la sonde de détection
de portail du téléphone échoue et **aucune notification de portail captif** n'apparaît. La
conf générée déclare la passerelle amont détectée, plus `1.1.1.1` en secours.

## 2. Protocole FAS (Forward Authentication Service)

openNDS ne fait pas d'authentification : il délègue la page à une URL (« FAS ») et attend en
retour un jeton calculé avec une clé partagée.

```
client ── GET http://exemple.fr ──▶ openNDS
                                     │ 302 vers http://status.client:2090/?fas=<b64>&hid=<hid>
client ── GET portail ─────────────▶ fas.js
                                     │ décode fas/hid, affiche le formulaire
client ── POST code ───────────────▶ fas.js
                                     │ valide le ticket en base
                                     │ tok   = sha256(hid + faskey)
                                     │ custom= b64("ticket=<id>,sig=HMAC_SHA256(<id>)")
client ── GET /opennds_auth/?tok=&custom= ──▶ openNDS
                                     │ appelle custombinauth.sh auth_client
                                     │   ré-vérifie sig, statut, volume, unicité
                                     │   renvoie exitlevel + quotas
client ◀── accès Internet autorisé ───┘
```

Points importants :

- **`hid`** identifie la session openNDS, mais n'est jamais cru tel quel : `tok` le
  signe. `fas_secure_enabled=1` est obligatoire pour qu'openNDS fournisse `hid`.
- **`custom`** est la décision du portail, encodée et signée à la clé HMAC. Le BinAuth la
  revérifie : même si un client forge le formulaire, il ne peut pas inventer une signature
  valide.
- **Quotas** : openNDS attend des kilo-octets. Le BinAuth convertit le volume restant du
  ticket en Ko et fixe `upload_quota` / `download_quota` ; `session_length=0` signifie
  « pas de limite de temps » (l'expiration est vérifiée à l'authentification).

## 3. Journal d'authentification

`custombinauth.sh` écrit un registre en ajout seul, séparé par des tabulations, dans
`/run/twinfi/auth.log` :

```
AUTH    <ts> <mac> <ip> <token> <ticket_id> <session_start>
DENY    <ts> <mac> <ip> <token> <ticket_id> <motif>
DEAUTH  <ts> <methode> <mac> <octets_in> <octets_out> <debut> <fin> <token>
```

Motifs de refus : `bad_custom`, `bad_signature`, `unknown_ticket`, `revoked`, `expired`,
`already_in_use`, `quota_reached`. Python/Node ne sont pas nécessaires pour le lire : c'est
un simple fichier texte, et c'est aussi la source de vérité pour les octets consommés.

## 4. Veilleur de quotas (`poller.js`)

Toutes les `TWINFI_POLL_MS` millisecondes (5 s) :

1. lit les nouvelles lignes de `auth.log` à partir de son dernier décalage et met à jour la
   base (session démarrée, terminée, volume consommé, refus journalisé) ;
2. interroge `ndsctl json` pour l'état courant des clients ;
3. déconnecte (`ndsctl deauth`) les sessions dont le volume du ticket est épuisé ou dont le
   ticket a été révoqué, puis clôt la session en base.

Les appels `ndsctl` passent par `sudo -n` (règle sudoers restreinte à `json` et `deauth`),
ou directement si le processus est root. `TWINFI_MOCK` remplace `ndsctl` par un fichier JSON
pour les tests hors matériel.

## 5. Base de données

SQLite, mode WAL, fichier `/var/lib/twinfi/twinfi.db`.

```sql
tickets(id, code UNIQUE, label, note, volume_bytes, status,
        created_at, expires_at, first_used_at, revoked_at)
sessions(id, ticket_id, token UNIQUE, mac, ip, started_at, last_seen,
         ended_at, bytes_down, bytes_up, deauth_reason)
events(id, ts, type, ticket_id, mac, ip, detail)
settings(k, v)
```

- `tickets.status` ∈ `unused`, `active`, `exhausted`, `expired`, `revoked`.
- Le code affiché est dérivé de l'identifiant interne ; il est unique et indexé.
- `sessions.token` est l'unique lien avec openNDS (le `token` de `ndsctl`).

## 6. Surface HTTP du serveur

| Méthode et chemin | Rôle |
|---|---|
| `GET /` `/login` `/landing` | page du portail (FAS), formulaire de ticket |
| `GET /admin` | tableau de bord (authentification par cookie signé) |
| `POST /admin/create` | création d'un lot de tickets |
| `POST /admin/revoke` | révocation immédiate |
| `GET /admin/print` / `/admin/pdf` | planche imprimable, PDF via `weasyprint` |
| `GET /admin/export.csv` | export des tickets |
| `GET /healthz` | état JSON (clients, sessions, dernier passage du poller) |
| `GET /static/style.css` | feuille de style |

## 7. Fichiers créés sur le système

| Chemin | Contenu |
|---|---|
| `/var/lib/twinfi/twinfi.db` | base SQLite |
| `/var/lib/twinfi/secret.key` | clé FAS partagée avec openNDS (`0600`) |
| `/var/lib/twinfi/admin.pass` | mot de passe de l'administration (`0600`) |
| `/run/twinfi/auth.log` | registre écrit par le BinAuth |
| `/run/twinfi-hostapd.conf` | configuration hostapd générée à chaque démarrage |
| `/var/log/twinfi-hotspot.log` | journal hostapd |
| `/etc/dnsmasq.d/twinfi.conf` | DHCP/DNS de l'AP |
| `/etc/NetworkManager/conf.d/99-twinfi-unmanaged.conf` | `wlo1_ap` hors de portée de NetworkManager |
| `/etc/opennds/opennds.conf` | configuration openNDS (options FAS, interface gérée) |

Rien de tout cela n'est versionné : voir `.gitignore`.
