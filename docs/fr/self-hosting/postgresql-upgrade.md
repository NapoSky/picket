# PostgreSQL 18 vers 19

Cette page est l'étape base de données du [guide global PICKET 2.0.0](./migration). Y revenir ensuite pour
l'infrastructure et le chiffrement facultatif. Ces commandes concernent les volumes PostgreSQL 18 ordinaires.

Cette opération demande une maintenance pour une installation existante. Changer le tag de l'image ne migre pas un répertoire de données PostgreSQL. Une nouvelle installation peut utiliser directement PostgreSQL 19.

Le serveur, la stack de restauration et les outils de sauvegarde doivent utiliser des versions compatibles. PICKET construit désormais ses outils sur PostgreSQL 19. Les tests d'intégration couvrent les restaurations chiffrées et le transfert complet de 18 vers 19, y compris les statistiques, les propriétaires, la RLS et l'annulation d'un export interrompu.

**Ne pas utiliser une sauvegarde standard comme source d'une migration planifiée : elle exclut les historiques Stats.** Une migration utilise le transfert direct ci-dessous pour préserver l'historique et ses dates d'expiration. La [reprise après sinistre](./disaster_recovery) répond à un autre besoin.

## Préparer la maintenance

1. Conserver les fichiers de déploiement actuels, le digest de l'image applicative et le volume PostgreSQL 18. Identifier le volume réel avec `docker inspect` avant toute modification. Avec un projet Compose personnalisé, renseigner `COMPOSE_PROJECT_NAME` avec son nom ou définir explicitement `POSTGRES_DATA_VOLUME` sur son volume existant.
2. Si vous avez configuré des mises à jour automatiques, les suspendre pendant la maintenance. Conserver une copie de l'ancien dossier de déploiement avant le rsync. Vérifier l'espace disponible pour l'ancien volume, le nouveau et l'archive chiffrée.
3. Garder l'identité privée `age` hors des services permanents. Vérifier une sauvegarde existante avec `./restore.sh verify <dossier-snapshot> <identite-privee>` comme recours après sinistre ; elle ne permet pas de vérifier la conservation des Stats.

## Migrer pendant la maintenance

1. Copier les nouveaux fichiers de `deploy/` avec rsync en conservant `.env` et `secrets/`. Ne pas encore changer `POSTGRES_DATA_VOLUME` ni lancer `rollout.sh`. Construire les nouveaux outils avec `docker compose build backup`.
2. Identifier et noter le volume réellement utilisé :

   ```sh
   OLD_PG_VOLUME="$(docker inspect "$(docker compose ps -q postgres)" --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}')"
   test -n "$OLD_PG_VOLUME"
   ```

3. Arrêter les écritures, prendre la sauvegarde de recours puis arrêter PostgreSQL 18 :

   ```sh
   docker compose stop picket picket-stats backup
   ./backup.sh pre-migration
   docker compose stop postgres
   ```

4. Copier le volume arrêté dans un volume de transfert **neuf**. Ne pas réutiliser un nom existant. Les commandes suivantes préservent l'original et démarrent seulement sa copie, sans réseau ni port publié :

   ```sh
   (
   set -eu
   if docker volume inspect picket_pgdata18_transfer >/dev/null 2>&1; then
     echo 'Le volume de transfert existe : inspecter, ne pas réutiliser.' >&2
     exit 1
   fi
   docker volume create picket_pgdata18_transfer
   docker run --rm --network none --read-only \
     --mount "type=volume,src=$OLD_PG_VOLUME,dst=/source,readonly" \
     --mount type=volume,src=picket_pgdata18_transfer,dst=/copy \
     --entrypoint sh postgres:19-alpine \
     -c 'test -f /source/18/docker/PG_VERSION && test -z "$(ls -A /copy)" && cp -a /source/. /copy/'
   docker run -d --name picket-pg18-transfer --network none \
     -e PGDATA=/var/lib/postgresql/18/docker \
     --mount type=volume,src=picket_pgdata18_transfer,dst=/var/lib/postgresql \
     postgres:18-alpine
   docker exec picket-pg18-transfer pg_isready -U postgres -d picket
   )
   ```

   Attendre que `pg_isready` réussisse avant de continuer. En cas d'échec de copie, s'arrêter ; ne pas lancer le conteneur sur une copie partielle.

5. Définir `POSTGRES_DATA_VOLUME=picket_pgdata19` dans `deploy/.env`, en choisissant également un volume **neuf**. Garder ce réglage après maintenance, puis transférer la base complète :

   ```sh
   docker compose up -d --wait postgres
   ./transfer-database.sh picket-pg18-transfer "$(docker compose ps -q postgres)"
   ```

   Le script refuse une cible non vide et les connexions applicatives encore actives. Il transmet le dump directement entre conteneurs, sans fichier d'archive, compare les nombres de segments, événements, utilisateurs, salons et serveurs, puis recalcule le dashboard. Le transfert et ces vérifications partagent une transaction : une erreur annule tout. Il ne modifie pas les dates de l'historique et ne crée pas de nouveau délai de rétention.

6. Après le message `Full database transfer committed`, réappliquer le rôle de monitoring et redémarrer les conteneurs applicatifs existants :

   ```sh
   docker compose exec -T postgres sh /opt/picket/monitoring-role.sh
   docker compose start picket picket-stats backup
   ```

7. Vérifier PostgreSQL 19, les nombres de lignes, **l'historique réel dans Stats**, les fonctions Discord, les cibles de monitoring et une nouvelle sauvegarde chiffrée. Garder votre automatisation éventuelle suspendue jusqu’à la fin des autres étapes du guide global. Conserver temporairement les volumes de retour arrière ; retirer le conteneur et les copies de transfert après validation, selon les règles de rétention.

Les sauvegardes standard continuent à exclure les historiques Stats et les sessions du dashboard. Elles servent à la reprise après sinistre, pas à transporter les données d'une base encore disponible pendant une migration.

Après contrôle réel de l'historique et nouvelle sauvegarde réussie, identifier les montages du conteneur de transfert
conservé. Arrêter/supprimer seulement ce conteneur, puis retirer son volume et le volume 18 original relevé s'ils
ne sont plus utilisés. Docker refuse les volumes référencés : ne pas forcer ni utiliser de prune global.
Conserver `picket_pgdata19`, encore actif à cette étape. Des copies 18 en clair bloqueraient la finalisation du chiffrement.

## Retour arrière

Avant la réouverture des écritures, arrêter les nouveaux services et rétablir les anciens fichiers et l'ancien volume pour redémarrer PostgreSQL 18. Ne pas monter les données PostgreSQL 19 dans PostgreSQL 18. Après de nouvelles écritures sur 19, le retour arrière demande un plan de réconciliation distinct : l'ancien volume 18 ne contient pas ces écritures.

Les tests locaux valident le logiciel et des données synthétiques. Ils ne prouvent pas que l'archive de production, le choix des volumes ou la fenêtre de maintenance ont été vérifiés.

Références officielles : [mises à niveau majeures](https://www.postgresql.org/support/versioning/#upgrading), [migration vers PostgreSQL 19](https://www.postgresql.org/docs/19/release-19.html#RELEASE-19-MIGRATION), [répertoires Docker](https://hub.docker.com/_/postgres).
