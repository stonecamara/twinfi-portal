# Sécurité

TwinFi a été conçu pour un usage de proximité (cybercafé, salle de classe, événement) et non
comme un portail opérateur. Ce document décrit le modèle de menace réel et les réglages à
faire avant de l'exposer.

## Modèle de confiance

| Acteur | Peut | Ne peut pas |
|---|---|---|
| Client non authentifié | voir la page de portail, résoudre le DNS, joindre les ports de `users_to_router` | atteindre le reste du réseau, lire le mot de passe admin |
| Client authentifié | naviguer, consommer son quota | dépasser son volume, réutiliser un ticket d'un autre appareil |
| Titulaire d'un ticket | s'authentifier sur un appareil à la fois | accéder à l'administration sans mot de passe |

## Secrets du système

| Secret | Emplacement | Droits | Doit être publié ? |
|---|---|---|---|
| Clé FAS | `/var/lib/twinfi/secret.key` (ou `TWINFI_SECRET`) | `0600` | **jamais** |
| Mot de passe admin | `/var/lib/twinfi/admin.pass` | `0600` | **jamais** |
| Mot de passe Wi-Fi | `demarrer-partage.sh` (`TWINFI_AP_PASS`) | — | à changer avant toute mise en service |

`.gitignore` exclut `secret.key`, `admin.pass`, `*.db`, `*.env` et le dossier `bin/`. Si vous
changez `TWINFI_AP_PASS`, pensez que ce mot de passe est lisible dans le script : ne publiez
pas de capture d'écran de la configuration.

## Ce qui protège la décision d'authentification

1. Le portail ne fait jamais confiance au contenu envoyé par le navigateur : il relit le
   ticket dans SQLite, vérifie statut, expiration, volume restant et usage en cours.
2. Il signe sa décision : `custom = base64("ticket=<id>,sig=HMAC-SHA256(id, faskey)")`.
3. Le BinAuth revérifie cette signature avec la même clé, et **relit** le volume restant : un
   `custom` forgé ne passe pas, et un `custom` rejoué après consommation est refusé.
4. openNDS signe de son côté le lien avec la session client (`tok = sha256(hid + faskey)`).

Les codes de ticket ne sont donc pas des mots de passe : les connaître ne suffit pas à
contourner les quotas, il faut passer par le portail.

## Limites à connaître avant d'exposer le service

- **Pas de HTTPS** entre le client et le portail : le code du ticket circule en clair sur le
  réseau local. Quelqu'un qui écoute le Wi-Fi peut le lire pendant la saisie. Pour un
  déploiement public, termine le portail par un proxy TLS et accepte le certificat sur le
  réseau (ou limite la durée de vie des tickets).
- **Administration protégée par un seul mot de passe**, sans limitation stricte du nombre
  d'essais (seul un compteur de tentatives par IP existe sur le formulaire client). Placez
  l'administration derrière un tunnel SSH plutôt que de l'exposer sur Internet.
- **Écoute par défaut sur `127.0.0.1`** : n'ouvrez `0.0.0.0` que si les clients doivent
  atteindre le portail (c'est nécessaire au fonctionnement du FAS).
- **Pas de limitation de débit par ticket** par défaut : un ticket peut saturer la bande
  passante amont. Ajoutez `upload_rate` / `download_rate` dans `custombinauth.sh` si besoin.
- **Le port SSH (22) est ouvert aux clients** dans `users_to_router` de l'exemple : retirez-le
  si vous n'en avez pas besoin.

## Durcissement recommandé

```bash
# 1. Changez le mot de passe Wi-Fi et le SSID
TWINFI_AP_PASS='<mot-de-passe-solide>' sudo -E bash demarrer-partage.sh start

# 2. Restreignez sudo aux deux commandes ndsctl utilisees (voir docs/INSTALL.md §5)

# 3. Chiffrez le disque ou au minimum /var/lib/twinfi, qui contient la base des tickets

# 4. Sauvegardez la base et la cle ensemble, sinon les tickets deviennent illisibles
sudo cp -a /var/lib/twinfi/{twinfi.db,secret.key,admin.pass} /chemin/sauvegarde/
```

## Signaler une vulnérabilité

Merci de ne pas ouvrir de ticket public pour une faille exploitable. Décrivez-la
(version, étapes de reproduction, impact) en privé au mainteneur du dépôt, et laissez un
délai raisonnable avant publication.
