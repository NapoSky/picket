# Migrer vers PICKET 2.0.0

Voici l'ordre complet pour une installation existante : transition PostgreSQL 18 → 19 et chiffrement **facultatif**
des volumes. Un rollout applicatif ordinaire ne réalise pas ces migrations. Une installation neuve suit
[Installation](./install) ; le chiffrement reste un choix explicite de l'opérateur.

Utiliser les fichiers de la [release 2.0.0](https://github.com/NapoSky/picket/releases/tag/2.0.0), sans mélanger les versions. Ce parcours est manuel : aucun workflow, compte GitHub ou fork n’est requis. Exécuter les commandes sur votre serveur, depuis votre dossier `deploy/` existant, avec son compte propriétaire sauf mention root. Conserver le nom de projet Compose actuel.

## 1. Relever l'existant

Sur le serveur, avec le compte de déploiement :

```sh
docker compose ps
docker compose exec -T postgres psql -U postgres -d picket -c 'SHOW server_version;'
docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}'
docker inspect "$(docker compose ps -q picket)" --format '{{.Config.Image}}'
```

Conserver ces résultats, le nom du projet Compose, l'UID/GID du déploiement et la configuration de l'hôte dans le
dossier privé de reprise. Préserver `.env`, `secrets/`, la configuration de chiffrement générée et les anciens
fichiers de déploiement. Garder une sauvegarde récupérable hors hôte ; le backup SQL exclut l'historique Stats et
ne remplace pas un transfert planifié complet.

Si vous avez configuré un outil de mise à jour automatique (CI, cron ou autre), le suspendre pendant la migration, jusqu’à la validation fonctionnelle. Sinon, aucune action supplémentaire.

## 2. Copier tout le déploiement 2.0.0

Depuis votre dossier `deploy/` sur le serveur, télécharger l’archive publique dans un répertoire temporaire, vérifier sa somme SHA-256, puis extraire les scripts dans le dossier courant :

```sh
(
  set -eu
  update_dir="$(mktemp -d)"
  for asset in picket-deploy-2.0.0.tar.gz SHA256SUMS; do
    curl --fail --location --output "$update_dir/$asset" "https://github.com/NapoSky/picket/releases/download/2.0.0/$asset"
  done
  (cd "$update_dir" && sha256sum --check --ignore-missing SHA256SUMS)
  tar -xzf "$update_dir/picket-deploy-2.0.0.tar.gz" --strip-components=1 --no-same-owner
)
```

`update_dir` est créé par cette commande uniquement pour le téléchargement. `--ignore-missing` vérifie l’archive téléchargée sans demander les autres pièces jointes de la release. L’archive contient les scripts, `backup/`, `postgres/`, le monitoring et `volume-guard/` ; elle ne contient ni `.env`, ni `secrets/`, ni override de chiffrement généré. Un rollout de l’image ne met pas ces fichiers de l’hôte à jour.

Conserver les propriétaires existants. Si une correction est nécessaire, la limiter au dossier `deploy/` avec votre propre compte ; le fichier LUKS voisin et `/etc/picket/<projet>/` doivent rester root. Ne pas changer le volume PostgreSQL avant son transfert. Toujours depuis ce dossier :

```sh
./init-secrets.sh
docker compose build backup
```

`init-secrets.sh` préserve les identifiants et destinataires existants. Garder l'identité privée `age` récupérable ;
son destinataire public reste sur l'hôte. Ne pas lancer PostgreSQL 18 avec la nouvelle image 19 via `compose up`.

## 3. Migrer PostgreSQL si nécessaire

| Base réellement utilisée | Action |
| --- | --- |
| PostgreSQL 18, volume ordinaire | Terminer [PostgreSQL 18 → 19](./postgresql-upgrade), y compris le contrôle réel des Stats |
| PostgreSQL 19, volume ordinaire | Conserver son nom réel dans `POSTGRES_DATA_VOLUME` ; sauter le transfert majeur |
| PostgreSQL 19 déjà chiffré | Préserver `COMPOSE_FILE`, `compose.encrypted.yml` et les marqueurs de politique |
| Autre version ou disposition | Établir son chemin de migration avant d'appliquer l'infrastructure 2.0.0 |

Le guide PostgreSQL utilise un transfert direct complet, pas un backup SQL standard. Après validation, retirer
uniquement les conteneurs et volumes PostgreSQL 18 de récupération identifiés. Des copies en clair conservées
bloqueront les contrôles finaux du chiffrement. Ne pas monter les données 19 dans un conteneur 18.

## 4. Appliquer l'infrastructure, puis l'application

Avec PostgreSQL 19 vérifié, sous le compte de déploiement :

```sh
docker compose pull --ignore-buildable
docker compose build backup
if [ -f secrets/encrypted_volumes_active ]; then
  python3 ./security-check.py --require
  python3 ./encrypted-volumes.py refresh-guards
fi
docker compose up -d --wait --no-recreate postgres
docker compose up -d --wait --no-deps traefik
./rollout.sh ghcr.io/naposky/picket@sha256:5191b44e715f40c31c47e910317d58ca646995b7f2e0a66b4e394189dc667c5c
```

La commande contient la référence exacte de l’image publique 2.0.0 : `sha256:…` identifie son contenu immuable.
Pour une image personnalisée, remplacer la référence entière par celle que vous avez testée.
Le rollout exige une sauvegarde vérifiée avant les migrations SQL, remplace les deux services applicatifs, puis
met à jour et redémarre le monitoring activé. Il conserve le conteneur PostgreSQL existant. Les modifications
de la base et du proxy restent des opérations explicites de maintenance ; recopier Compose ne les applique pas.

## 5. Vérifier, puis chiffrer si choisi

Contrôler `docker compose ps`, **l'historique réel des Stats**, une commande Discord, le monitoring et `./backup.sh daily`.
Pour adopter le chiffrement, suivre maintenant [Volumes chiffrés](./encrypted-volumes), sur cette instance PostgreSQL 19
stable. Le guide couvre préparation, copie à froid, vérification des cibles, retrait des sources et déverrouillage
automatique. Une instance déjà chiffrée ne répète pas `init` ou `migrate` pour une mise à jour applicative.

## 6. Reprendre les mises à jour habituelles

Si vous aviez suspendu votre propre automatisation, la réactiver après validation et finalisation du chiffrement, si choisi. Une installation manuelle continue avec `./rollout.sh <référence-complète>`. Vérifier au prochain rollout : sauvegarde validée, aucune migration SQL inattendue, applications saines et aucune recréation de PostgreSQL. Une instance chiffrée doit passer le contrôle strict des volumes.

## Limite du retour arrière

Avant les nouvelles écritures, une source PostgreSQL 18 conservée peut être reprise avec sa configuration initiale.
Après des écritures sur 19, elle est périmée et demande une réconciliation. Après des écritures sur le stockage
chiffré, les anciens volumes ordinaires le sont aussi. `finalize` supprime ces originaux : utiliser ensuite une
sauvegarde adaptée ou le stockage chiffré actif. Les parcours de [reprise après sinistre](./disaster_recovery) sont distincts.
