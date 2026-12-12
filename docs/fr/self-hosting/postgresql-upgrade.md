# PostgreSQL 18 vers 19

Cette opération demande une maintenance pour une installation existante. Changer le tag de l'image ne migre pas un répertoire de données PostgreSQL. Une nouvelle installation peut utiliser directement PostgreSQL 19.

Le serveur, la stack de restauration et les outils de sauvegarde doivent utiliser des versions compatibles. PICKET construit désormais ses outils sur PostgreSQL 19 ; leur `pg_dump` sait aussi lire une source PostgreSQL 18. Les tests d'intégration restaurent des archives chiffrées depuis 18 et 19 vers 19, en vérifiant propriétaires, droits, RLS forcée, fonctions de purge et écritures concurrentes.

## Préparer la maintenance

1. Conserver les fichiers de déploiement actuels, le digest de l'image applicative et le volume PostgreSQL 18. Identifier le volume réel avec `docker inspect` avant toute modification. Avec un projet Compose personnalisé, renseigner `COMPOSE_PROJECT_NAME` avec son nom ou définir explicitement `POSTGRES_DATA_VOLUME` sur son volume existant.
2. Suspendre les déploiements automatiques pendant la maintenance. Conserver une copie de l'ancien dossier de déploiement avant le rsync. Vérifier l'espace disponible pour l'ancien volume, le nouveau et l'archive chiffrée.
3. Garder l'identité privée `age` hors des services permanents. Vérifier une sauvegarde existante avec `./restore.sh verify <dossier-snapshot> <identite-privee>`.

## Migrer pendant la maintenance

1. Copier les nouveaux fichiers de `deploy/` avec rsync en conservant `.env` et `secrets/`. Ne pas encore changer `POSTGRES_DATA_VOLUME` ni lancer `rollout.sh`. Construire les nouveaux outils avec `docker compose build backup`.
2. Arrêter `picket`, `picket-stats` et `backup`. Vérifier qu'aucun autre client applicatif n'écrit. Laisser PostgreSQL 18 actif, puis lancer `./backup.sh pre-migration`. Cette commande utilise `--no-deps` : les outils 19 sauvegardent la base 18 encore active sans recréer PostgreSQL avec le nouveau Compose. Conserver l'archive et son manifeste, puis vérifier le checksum. Ne jamais supprimer l'ancien volume.
3. Arrêter PostgreSQL 18. Définir ensuite `POSTGRES_DATA_VOLUME=picket_pgdata19` dans `deploy/.env`, avec un nom de volume neuf et inutilisé. Consigner le nom de l'ancien volume et les anciens fichiers. Conserver ce réglage après maintenance.
4. Construire les nouveaux outils avec `docker compose build backup`. Lancer `./restore.sh verify <dernier-snapshot> <identite-privee>` avec les nouveaux fichiers : cela vérifie l'archive finale dans une base PostgreSQL 19 isolée.
5. Lancer `./restore.sh restore <dernier-snapshot> <identite-privee>`. Cette commande initialise le nouveau volume PostgreSQL 19 et restaure dans une base vide. L'outil vérifie propriétaires, fonctions de purge et isolation des serveurs ; il refuse une base non vide.
6. Réappliquer le rôle de monitoring avec `docker compose exec -T postgres sh /opt/picket/monitoring-role.sh`. Vérifier les données, réglages et nombres de lignes attendus. Confirmer que le rôle applicatif n'est ni superutilisateur ni `BYPASSRLS`.
7. Relancer avec `./rollout.sh <digest-applicatif-compatible>`. Vérifier la disponibilité, le dashboard, les fonctions Discord, les cibles de monitoring et une nouvelle sauvegarde chiffrée avant de réactiver les déploiements automatiques.

Les sauvegardes standard excluent volontairement les statistiques vocales et sessions du dashboard. Ces historiques repartent à zéro après restauration, conformément à la politique de confidentialité. Prévoir cette conséquence ; ne pas créer un export intégral non chiffré pour contourner les règles de rétention.

## Retour arrière

Avant la réouverture des écritures, arrêter les nouveaux services et rétablir les anciens fichiers et l'ancien volume pour redémarrer PostgreSQL 18. Ne pas monter les données PostgreSQL 19 dans PostgreSQL 18. Après de nouvelles écritures sur 19, le retour arrière demande un plan de réconciliation distinct : l'ancien volume 18 ne contient pas ces écritures.

Les tests locaux valident le logiciel et des données synthétiques. Ils ne prouvent pas que l'archive de production, le choix des volumes ou la fenêtre de maintenance ont été vérifiés.

Références officielles : [mises à niveau majeures](https://www.postgresql.org/support/versioning/#upgrading), [migration vers PostgreSQL 19](https://www.postgresql.org/docs/19/release-19.html#RELEASE-19-MIGRATION), [répertoires Docker](https://hub.docker.com/_/postgres).
