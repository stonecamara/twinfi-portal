# Contribuer

Merci de votre intérêt. Ce projet est volontairement simple : pas de dépendance npm, pas
d'étape de build pour le portail, un seul fichier de test.

## Récupérer et tester

```bash
git clone https://github.com/<votre-compte>/twinfi-portal.git
cd twinfi-portal

node selftest.js        # doit afficher « Tous les tests sont passes »
```

`selftest.js` vérifie les briques sans matériel : format et signature des codes, calcul du
jeton FAS, BinAuth (ticket valide, expiré, révoqué, quota épuisé), export CSV et génération de
la page. Il travaille sur une base temporaire et un `ndsctl` simulé (`TWINFI_MOCK`).

## Style

- JavaScript CommonJS (`require`), pas de transpilation ; Node ≥ 22.5.
- Scripts shell en Bash, vérifiés avec `bash -n`, et `set -u` après une première ligne
  commentée expliquant le but du script.
- Commentaires et messages en français, sans accents dans les sorties de console (compatibilité
  des terminaux), accents autorisés dans la documentation.
- Aucune donnée personnelle, aucun secret, aucun chemin absolu propre à une machine : les
  chemins vont dans `config.js` via des variables d'environnement.

## Ce qu'on attend d'une proposition

1. Un symptôme reproductible ou une amélioration clairement énoncée.
2. Le plus petit changement qui règle le problème, sans refonte annexe.
3. Une mise à jour de `docs/TROUBLESHOOTING.md` si le changement corrige un piège réseau
   (c'est la partie la plus utile du dépôt).
4. `node selftest.js` vert avant l'envoi.

## Commits et pull requests

- Message à l'impératif, une ligne de résumé, puis le contexte si nécessaire.
- Une PR = un sujet. Séparez le nettoyage du fonctionnel.
- Décrivez la vérification effectuée (commande et résultat), pas seulement l'intention.
- Les changements de configuration réseau (iptables, dnsmasq, openNDS) doivent dire quel test
  a été fait sur une vraie carte Wi-Fi, ou préciser qu'ils n'ont pas été testés sur matériel.

## Signaler un bug

Indiquez : distribution et noyau (`uname -a`), carte Wi-Fi (`lspci -nn | grep -i net`),
version d'openNDS (`dpkg -l opennds`), sortie de `sudo bash diag.sh`, et ce que vous
attendiez. Masquez les adresses MAC et les clés avant de coller.

## Sécurité

Pour une faille exploitable, n'ouvrez pas de ticket public : voir
[docs/SECURITY.md](docs/SECURITY.md).
