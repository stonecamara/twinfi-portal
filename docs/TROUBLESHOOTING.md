# Dépannage

Toutes les pannes de ce document ont été rencontrées en conditions réelles et chacune renvoie
au symptôme exact, à sa cause et à la vérification qui le confirme.

Outils de base :

```bash
sudo bash diag.sh                                  # lecture seule, vue complete
sudo -n ndsctl json | head -40                     # etat vu par openNDS
journalctl -u opennds -n 40 --no-pager             # journal openNDS
tail -30 /run/twinfi/auth.log                      # decisions du BinAuth
tail -30 /var/log/twinfi-hotspot.log               # journal hostapd
```

---

## 1. « Je ne reçois pas la notification de portail captif »

**Symptôme** : le Wi-Fi se connecte, mais le téléphone affiche « Pas d'Internet » et n'ouvre
jamais la page de connexion.

**Cause** : la détection de portail du téléphone interroge un nom externe
(`connectivitycheck.gstatic.com`, `captive.apple.com`…). Si le DNS local ne résout rien, la
sonde échoue et le système conclut « pas d'Internet » au lieu de « portail captif ».

**Vérifier** :

```bash
dig +short @192.168.50.1 status.client    # doit renvoyer 192.168.50.1
dig +short @192.168.50.1 example.com      # doit renvoyer une IP, PAS une reponse vide
```

**Correctif** : dnsmasq ignore les résolveurs locaux (`127.0.0.53`) ; il faut déclarer un
serveur amont dans `/etc/dnsmasq.d/twinfi.conf` :

```
server=172.20.10.1
server=1.1.1.1
```

puis `sudo systemctl restart dnsmasq`. `demarrer-partage.sh` l'écrit désormais automatiquement.

---

## 2. « La page s'ouvre mais il n'y a pas de champ pour le code »

**Symptôme** : le portail s'affiche, sans formulaire (ou avec un message d'attente).

**Cause** : `fas_secure_enabled = 0`. Ce mode autorise une page statique que le portail ne
peut pas lier à la session openNDS : sans `hid`, il n'y a rien à signer, donc rien à valider.

**Vérifier** :

```bash
grep -E '^fas_secure_enabled' /etc/opennds/opennds.conf    # fas_secure_enabled 1
```

**Correctif** :

```bash
sudo sed -i '/^fas_secure_enabled[[:space:]]/d' /etc/opennds/opennds.conf
echo 'fas_secure_enabled 1' | sudo tee -a /etc/opennds/opennds.conf
sudo systemctl restart opennds
```

(`demarrer-partage.sh start` force déjà cette valeur à chaque démarrage.)

---

## 3. « Token is invalid » après la saisie du code

**Symptôme** : message d'erreur renvoyé par openNDS, la page revient en boucle.

**Cause** : la clé du portail et l'option `faskey` d'openNDS diffèrent — le `tok` recalculé
ne correspond pas. Cela arrive après avoir supprimé `secret.key` (nouvelle clé générée) ou
modifié la configuration openNDS.

**Vérifier** (les deux empreintes doivent être identiques) :

```bash
[ "$(sudo tr -d '\n' < /var/lib/twinfi/secret.key)" = \
  "$(sudo awk '/^faskey /{print $2}' /etc/opennds/opennds.conf)" ] \
  && echo "identiques" || echo "DIFFERENTES"
```

**Correctif** :

```bash
KEY=$(sudo cat /var/lib/twinfi/secret.key)
sudo sed -i '/^faskey[[:space:]]/d' /etc/opennds/opennds.conf
echo "faskey $KEY" | sudo tee -a /etc/opennds/opennds.conf
sudo systemctl restart opennds
```

---

## 4. « Le ticket est accepté mais je n'ai pas Internet »

**Symptôme** : `state: Authenticated` dans `ndsctl json`, mais `download_this_session: 0` et
`upload_this_session` qui reste à quelques dizaines d'octets.

**Cause** : Docker laisse la politique `FORWARD` en `DROP`. openNDS autorise les clients
authentifiés dans ses propres règles, mais la chaîne `FORWARD` est traversée ensuite et jette
les paquets.

**Vérifier** :

```bash
sudo iptables -S FORWARD | head -5          # -P FORWARD DROP ?
sudo -n ndsctl json | grep this_session     # compteurs figes a ~0
```

**Correctif** (déjà posé par `demarrer-partage.sh`) :

```bash
sudo iptables -C FORWARD -i wlo1_ap -o wlo1 -j ACCEPT 2>/dev/null || \
  sudo iptables -A FORWARD -i wlo1_ap -o wlo1 -j ACCEPT
sudo iptables -C FORWARD -i wlo1 -o wlo1_ap -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || \
  sudo iptables -A FORWARD -i wlo1 -o wlo1_ap -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
```

Les clients non authentifiés restent bloqués : openNDS les rejette avant ces acceptations.

---

## 5. Le point d'accès refuse de démarrer (`Could not configure driver mode`)

**Symptôme** dans `/var/log/twinfi-hotspot.log` :

```
nl80211: Register spurious class3 failed: ret=-22
Could not configure driver mode
```

puis hostapd s'arrête (parfois par segfault).

**Cause** : sur les cartes Intel (iwlwifi), `NL80211_CMD_UNEXPECTED_FRAME` renvoie `-EINVAL`.
hostapd 2.11 considère cette erreur optionnelle comme fatale.

**Correctif** : utiliser le binaire recompilé — `bash build-hostapd.sh`, puis relancer
`demarrer-partage.sh start` (le script pointe dessus par défaut, ou `TWINFI_HOSTAPD=...`).

---

## 6. L'AP apparaît puis repasse en mode client, ou disparaît

**Symptôme** : `iw dev wlo1_ap info` renvoie `type managed`, ou l'interface disparaît
quelques secondes après la création.

**Cause** : NetworkManager récupère l'interface et la remet en mode station.

**Vérifier** :

```bash
nmcli device status | grep wlo1_ap      # doit afficher "non-géré"
cat /etc/NetworkManager/conf.d/99-twinfi-unmanaged.conf
```

**Correctif** :

```bash
printf '[keyfile]\nunmanaged-devices=interface-name:wlo1_ap\n' \
  | sudo tee /etc/NetworkManager/conf.d/99-twinfi-unmanaged.conf
sudo systemctl reload NetworkManager
```

---

## 7. Aucun bail DHCP / le client n'obtient pas d'adresse

```bash
cat /var/lib/misc/dnsmasq.leases
systemctl status dnsmasq --no-pager
ss -lunp | grep ':67 '
```

- Un bail existe mais l'IP n'est pas dans `192.168.50.0/24` : une autre configuration DHCP
  répond (ancienne instance, autre fichier dans `/etc/dnsmasq.d/`).
- Aucun bail : l'interface AP n'est pas `UP` avec `192.168.50.1/24`, ou dnsmasq n'a pas
  redémarré après l'écriture de la conf.

---

## 8. Le client reste `Preauthenticated` et revient sans cesse

```bash
sudo -n ndsctl json | grep -E 'state|client_type'
```

`client_type: cpd_can` qui se répète signifie que le client sonde, reçoit une redirection,
mais n'aboutit pas : voir les points 1 et 2 (souvent les deux à la fois). Vérifiez aussi que
le portail répond bien sur la passerelle :

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.50.1:2090/
```

---

## 9. Le partage démarre mais « aucun réseau amont »

`demarrer-partage.sh` refuse de démarrer si l'interface amont n'a pas de canal. Il lit
d'abord `iw dev wlo1 info`, puis se rabat sur `freq:` de `iw dev wlo1 link` (certains
pilotes n'affichent pas le mot `channel`). Connectez le PC au Wi-Fi qui fournit Internet
**avant** de lancer le script.

---

## 10. Administration inaccessible ou mot de passe refusé

- `401` en boucle : le mot de passe utilisé n'est pas celui du fichier
  `/var/lib/twinfi/admin.pass`. Pour le réinitialiser, supprimez le fichier et redémarrez le
  portail (un nouveau mot de passe est généré et affiché dans le journal).
- Le serveur écoute par défaut sur `127.0.0.1` : depuis un autre appareil, lancez-le avec
  `TWINFI_BIND=0.0.0.0`.

---

## 11. Un ticket est « déjà utilisé » alors que personne ne navigue

Le BinAuth refuse un second appareil tant qu'une session est ouverte pour le même ticket.
Une session orpheline (client parti sans se déconnecter) la garde ouverte : révoquez le
ticket puis recréez-en un, ou attendez la fin de session côté openNDS. Le veilleur clôt les
sessions dont le client a disparu, mais uniquement si `ndsctl` confirme son absence.

---

## 12. Repartir de zéro sans perdre les tickets

```bash
sudo bash demarrer-partage.sh stop
sudo bash demarrer-partage.sh start
```

`stop` n'efface ni la base ni les tickets : seules les règles réseau, l'interface AP et la
conf dnsmasq temporaire sont retirées. Pour repartir vraiment de zéro, supprimez
`/var/lib/twinfi/twinfi.db` (les tickets sont perdus) et `secret.key` (il faudra alors
recopier la nouvelle clé dans openNDS).
