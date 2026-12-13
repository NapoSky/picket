# Migrer vers PICKET 2.0.0

Voici l'ordre complet pour une installation existante : transition PostgreSQL 18 → 19 et chiffrement **facultatif**
des volumes. Un rollout applicatif ordinaire ne réalise pas ces migrations. Une installation neuve suit
[Installation](./install) ; le chiffrement reste un choix explicite de l'opérateur.

Utiliser la [release 2.0.0](https://github.com/NapoSky/picket/releases/tag/2.0.0) et ses fichiers de déploiement, sans
mélanger plusieurs versions. Son `image-reference.txt` donne l'image applicative immuable testée. Les exemples
utilisent `picket`, `picket-deploy` et `/opt/picket/deploy` ; adapter ces valeurs de façon cohérente pour un fork.

## 1. Relever l'existant et suspendre Deploy

Sur le serveur, avec le compte de déploiement :

```sh
cd /opt/picket/deploy
docker compose ps
docker compose exec -T postgres psql -U postgres -d picket -c 'SHOW server_version;'
docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}'
docker inspect "$(docker compose ps -q picket)" --format '{{.Config.Image}}'
```

Conserver ces résultats, le nom du projet Compose, l'UID/GID du déploiement et la configuration de l'hôte dans le
dossier privé de reprise. Préserver `.env`, `secrets/`, la configuration de chiffrement générée et les anciens
fichiers de déploiement. Garder une sauvegarde récupérable hors hôte ; le backup SQL exclut l'historique Stats et
ne remplace pas un transfert planifié complet.

Suspendre le workflow GitHub Deploy dans Actions avant de copier ou changer l'infrastructure. Avec GitHub CLI,
depuis le poste d'administration :

```sh
gh workflow disable deploy.yml --repo NapoSky/picket
```

Pour un fork, utiliser son dépôt. Garder le déploiement automatique suspendu jusqu'aux contrôles fonctionnels.

## 2. Copier tout le déploiement 2.0.0

Depuis le poste local, télécharger les fichiers de la release dans un dossier de travail vide :

```sh
mkdir picket-2.0.0
cd picket-2.0.0
for asset in picket-deploy-2.0.0.tar.gz image-reference.txt SHA256SUMS; do
  curl --fail --location --output "$asset" "https://github.com/NapoSky/picket/releases/download/2.0.0/$asset"
done
sha256sum --check SHA256SUMS
tar -xzf picket-deploy-2.0.0.tar.gz
rsync -av --exclude='.env' --exclude='secrets/' --exclude='compose.encrypted.yml' --exclude='.rollout.lock' \
  deploy/ picket-deploy@picket-server:/opt/picket/deploy/
```

Cela inclut `backup/`, `postgres/`, le monitoring et `volume-guard/` ; un rollout de l'image ne met pas ces fichiers
de l'hôte à jour. Utiliser l'hôte SSH réel. Si root corrige ensuite les propriétaires, limiter la commande à `deploy/` :

```sh
chown -R picket-deploy:picket-deploy /opt/picket/deploy
```

Le fichier LUKS voisin et `/etc/picket/<projet>/` restent root. Ne pas écraser la `.env` de production avec une copie
locale, retirer les fichiers générés de chiffrement ou changer le volume PostgreSQL avant le transfert.

Sur le serveur, avec le compte de déploiement :

```sh
cd /opt/picket/deploy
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
./rollout.sh ghcr.io/naposky/picket@sha256:REMPLACER_PAR_LE_DIGEST_DE_LA_RELEASE
```

Utiliser la référence complète de `image-reference.txt` pour la dernière commande, ou l'image testée du fork.
Le rollout exige une sauvegarde vérifiée avant les migrations SQL, remplace les deux services applicatifs, puis
met à jour et redémarre le monitoring activé. Il conserve le conteneur PostgreSQL existant. Les modifications
de la base et du proxy restent des opérations explicites de maintenance ; recopier Compose ne les applique pas.

## 5. Vérifier, puis chiffrer si choisi

Contrôler `docker compose ps`, **l'historique réel des Stats**, une commande Discord, le monitoring et `./backup.sh daily`.
Pour adopter le chiffrement, suivre maintenant [Volumes chiffrés](./encrypted-volumes), sur cette instance PostgreSQL 19
stable. Le guide couvre préparation, copie à froid, vérification des cibles, retrait des sources et déverrouillage
automatique. Une instance déjà chiffrée ne répète pas `init` ou `migrate` pour une mise à jour applicative.

## 6. Réactiver le déploiement automatique

Après validation et l'éventuelle finalisation du chiffrement, depuis le poste d'administration :

```sh
gh workflow enable deploy.yml --repo NapoSky/picket
```

Vérifier le prochain Deploy : sauvegarde validée, aucune migration SQL inattendue, applications saines et aucune
recréation de PostgreSQL. Une instance chiffrée doit passer le contrôle strict des volumes avant le déploiement.

## Limite du retour arrière

Avant les nouvelles écritures, une source PostgreSQL 18 conservée peut être reprise avec sa configuration initiale.
Après des écritures sur 19, elle est périmée et demande une réconciliation. Après des écritures sur le stockage
chiffré, les anciens volumes ordinaires le sont aussi. `finalize` supprime ces originaux : utiliser ensuite une
sauvegarde adaptée ou le stockage chiffré actif. Les parcours de [reprise après sinistre](./disaster_recovery) sont distincts.
