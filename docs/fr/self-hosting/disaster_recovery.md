# Reprise après sinistre — PICKET 2.0.0

Suspendre Deploy d'abord. Utiliser les fichiers correspondant à la sauvegarde, le même projet Compose et le
**digest immuable compatible** enregistré. La [migration de version](./migration) traite les mises à jour d'une
installation disponible. Tag de release, archive SQL et fichier LUKS sont des éléments de reprise distincts.

## Choisir le parcours

| Matériel disponible | Parcours | Historique Stats |
| --- | --- | --- |
| Hôte chiffré et conteneurs intacts | Déverrouiller/reprendre | Conservé |
| Copie LUKS complète à froid, dossier privé et déploiement | Reconstruire le stockage complet | Conservé à la date de copie |
| Archive SQL et identité privée age | Restaurer une base PostgreSQL vide | Exclu de ces sauvegardes |
| Seulement clé et en-tête LUKS, sans fichier de données ni archive SQL | Aucune donnée à restaurer | Non récupérable à partir des clés |

`secrets/backup_identity` déchiffre le SQL. `/etc/picket/<projet>/volume.key` déverrouille LUKS et reste sur le serveur
pour le redémarrage automatique. Aucune ne remplace l'autre. Voir les [emplacements](./encrypted-volumes#emplacements-et-cles).

## Hôte chiffré existant

En root, depuis `/opt/picket/deploy` :

```sh
python3 ./encrypted-volumes.py status
python3 ./encrypted-volumes.py unlock
python3 ./encrypted-volumes.py resume
```

`unlock` réutilise le stockage sans le formater. `resume` démarre uniquement les conteneurs existants. S'ils ont
été supprimés, utiliser la reconstruction ci-dessous ; ne pas relancer `init` sur le fichier récupéré.

## Préparer une copie complète à froid

Cette copie demande une maintenance : PICKET reste arrêté pendant la copie du fichier `.luks`. Une copie ordinaire
en service n'est pas une sauvegarde PostgreSQL cohérente. `/run/picket-volumes/` contient les données déchiffrées.

Conserver cet ensemble dans un emplacement protégé hors hôte :

| Élément | Rôle |
| --- | --- |
| Tout deploy, avec .env, secrets, override généré et marqueurs | Configuration cohérente |
| `/opt/picket/encrypted-volumes/picket.luks` | Données complètes chiffrées |
| Tout `/etc/picket/picket/`, avec clé, état, en-tête et garde exécutable | Identité et métadonnées du stockage |
| Digest en service, UID/GID, projet et release/révision du déploiement | Reconstruction compatible |

Protéger les fichiers privés : ils contiennent les clés. Une copie complète inclut les Stats et sessions exclues
du SQL quotidien. Garder ces copies opérationnelles temporaires, tenir compte des effacements et des dates originales,
puis les retirer après leur usage. La rotation SQL ne gère pas ces copies complètes.

Exemple pour les chemins standards, dans une session Bash root, avec un coffre hors hôte **déjà monté et protégé**
sur `/mnt/private-vault`. Le trap reprend PICKET même si la copie échoue ; ne pas utiliser un ensemble incomplet :

```bash
(
  set -euo pipefail
  mountpoint -q /mnt/private-vault
  recovery_dir="/mnt/private-vault/picket-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -m 700 "$recovery_dir"
  cd /opt/picket/deploy
  docker inspect "$(docker compose ps -q picket)" --format '{{.Config.Image}}' > "$recovery_dir/image-reference.txt"
  stat -c '%u:%g' /opt/picket/deploy > "$recovery_dir/deployment-owner.txt"
  trap 'systemctl start picket-volumes-picket.service' EXIT
  systemctl stop picket-volumes-picket.service
  cp -a /opt/picket/deploy "$recovery_dir/deploy"
  cp -a /etc/picket/picket "$recovery_dir/private"
  cp -a /opt/picket/encrypted-volumes/picket.luks "$recovery_dir/picket.luks"
  (cd "$recovery_dir" && sha256sum picket.luks > picket.luks.sha256)
  touch "$recovery_dir/COMPLETE"
)
```

Noter aussi la release des scripts et des images d'infrastructure. Le digest de `volumes.json` peut dater de la
migration initiale : utiliser **celui du conteneur en service relevé avec cette copie**, pas l'ancienne valeur.

## Reconstruire sur un autre hôte

1. Installer Docker/Compose et les [prérequis du chiffrement](./encrypted-volumes). Recréer le compte avec l'UID/GID
   enregistré. Conserver les mêmes chemins absolus et le même projet Compose.
2. Vérifier `COMPLETE` et le checksum `.luks`. Restaurer deploy dans `/opt/picket/deploy`, private dans `/etc/picket/picket`
   et le fichier dans `/opt/picket/encrypted-volumes/picket.luks`. Préserver propriétaires et permissions : dossier
   privé root/700, fichiers privés root/600, **garde exécutable root/755**, dossier de stockage root/700 et fichier root/600.
   Corriger le compte de déploiement uniquement dans `deploy/`.
3. Conserver `.env`, override et marqueurs. L'état doit être `finalized`. Traiter effacements et temps écoulé avant
   réouverture. Si le serveur change, actualiser DNS et secrets GitHub. Ne pas connecter un second bot tant que
   l'ancien hôte sert encore la production.
4. En root, reconstruire avec la référence complète enregistrée lors de la copie :

   ```sh
   cd /opt/picket/deploy
   python3 ./encrypted-volumes.py recover --image ghcr.io/naposky/picket@sha256:REMPLACER_PAR_LE_DIGEST_ENREGISTRE
   python3 ./encrypted-volumes.py status
   systemctl is-active picket-volumes-picket.service
   runuser -u picket-deploy -- python3 ./security-check.py --require
   ```

`recover` refuse un projet en service, des dossiers incomplets ou l'absence du cluster PostgreSQL 19. Il déverrouille
le fichier, crée/vérifie les volumes bind, construit les outils de sauvegarde, actualise les gardes, contrôle le
chiffrement et recrée les services ordinaires sélectionnés par les profils Compose récupérés. Il réinstalle et
démarre le service systemd. Il n'importe pas de SQL et ne migre pas le schéma. L'image doit correspondre aux données
et à la configuration. Un échec conserve les données ; inspecter `needs_attention` plutôt qu'initialiser un stockage neuf.

## Restaurer une sauvegarde SQL

Récupérer le dossier contenant `picket.dump.age`, `picket.dump.age.sha256` et `manifest.txt`, son identité privée age
et les secrets. Utiliser le digest compatible du manifeste ; s’il contient un tag ou `unknown`, retrouver la
référence immuable dans le dossier de déploiement, sans considérer `latest` comme une image de reprise. Ces backups excluent l'historique vocal, les sessions
et les états OAuth ; ce parcours ne reconstruit pas ces faits. Les autres volumes Docker (certificats, dashboards,
métriques, logs et fichiers vocaux en attente) ne sont pas non plus contenus dans l’archive SQL.

Préparer l'installation depuis sa release, remettre `.env` et `secrets/`, puis utiliser `./init-secrets.sh` seulement
pour ajouter les fichiers manquants. Sur un nouvel hôte avec seulement le SQL, choisir un volume PostgreSQL ordinaire
neuf : ne pas copier des marqueurs de chiffrement ou un `COMPOSE_FILE` pointant sur un fichier LUKS absent. Ce parcours
ne prépare pas LUKS ; le chiffrement facultatif peut suivre une restauration et un premier déploiement stables.
Une instance déjà chiffrée et déverrouillée peut aussi recevoir du SQL si sa base cible est vide.

Avec le compte de déploiement, écritures arrêtées et base cible **vide** :

```sh
cd /opt/picket/deploy
docker compose stop picket picket-stats backup
./restore.sh restore ../backups/DOSSIER_SNAPSHOT /chemin/vers/identite-age-privee
```

Le wrapper impose le contrôle de chiffrement si activé, préserve le conteneur PostgreSQL existant et lance l'import
sans réconcilier ses dépendances. L'outil vérifie le checksum, refuse une base non vide, importe le flux et vérifie
propriétaires, purge et isolation forcée. Il ne lance pas le bot. Tenir compte des effacements postérieurs, puis
utiliser `./rollout.sh <reference-complete-par-digest>` avec l'image compatible. Les messages Discord, cases cochées
des todolists et écritures postérieures ne sont pas restaurés.

## Exercice SQL mensuel

Sur une installation ordinaire, avec le compte de déploiement :

```sh
./restore.sh verify ../backups/DOSSIER_SNAPSHOT /chemin/vers/identite-age-privee
```

L'exercice utilise un réseau interne et une base temporaires, sans second bot ni volume de base de production.
Il vérifie le résultat, enregistre `.last-restore-check` et supprime le projet isolé.

Sur une instance chiffrée, fournir un parent temporaire **chiffré et accessible en écriture**.
Le préparer en root sur le stockage déverrouillé :

```sh
install -d -m 700 -o picket-deploy -g picket-deploy /run/picket-volumes/picket/.restore-checks
```

Puis, avec le compte de déploiement :

```sh
RESTORE_PGDATA_PARENT=/run/picket-volumes/picket/.restore-checks \
  ./restore.sh verify ../backups/DOSSIER_SNAPSHOT /chemin/vers/identite-age-privee
```

Le wrapper contrôle le chiffrement du parent, crée un dossier unique et son volume bind. Après retrait du projet,
il efface les données et le dossier de l'exercice. Un parent en clair est refusé. Un échec du nettoyage retourne une
erreur ; une perte brutale de l'hôte/processus peut laisser des données temporaires chiffrées à inspecter. Ce dossier
n'est pas un volume applicatif permanent et ne change pas le self-hosting par défaut.

## Vérifier avant réouverture

Contrôler `docker compose ps`, les Stats attendues selon le parcours, une commande Discord, le monitoring et
`./backup.sh daily`. Réactiver ensuite Deploy. Le reboot complet de l'hôte reste un exercice distinct : le succès
du démarrage du service n'est pas présenté comme un test de reboot en production.

Références : [sauvegarde physique PostgreSQL](https://www.postgresql.org/docs/19/backup-file.html),
[récupération des volumes Docker](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes),
[sauvegarde de l'en-tête LUKS](https://man7.org/linux/man-pages/man8/cryptsetup-luksHeaderBackup.8.html).
