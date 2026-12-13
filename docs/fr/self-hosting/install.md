# Installation

Les installations PostgreSQL 18 existantes doivent suivre la [procédure de migration vers PostgreSQL 19](./postgresql-upgrade) avant d'utiliser les fichiers Compose actualisés avec leur base.

::: warning Licence
PICKET est sous [licence PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0).
L'héberger pour votre propre communauté, régiment ou association est autorisé ; le vendre ou le proposer comme service
payant ne l'est pas. C'est une licence « source disponible », pas une licence open source reconnue par l'OSI. Foxhole et
son contenu appartiennent à Siege Camp et ne sont pas couverts par cette licence ; PICKET n'est pas affilié à Siege Camp.
Voir les fichiers `LICENSE` et `NOTICE`.
:::

PICKET tourne comme une seule image de conteneur en plusieurs réplicas identiques, adossée à PostgreSQL. Le dossier
`deploy/` contient tout ce qu'il faut pour un hôte Docker Compose, Traefik compris.

## Prérequis

- Un hôte Linux avec Docker, Docker Compose v2 et [BuildKit](https://docs.docker.com/build/buildkit/) activé pour construire
  l’image de sauvegarde. Si nécessaire, lancez `export DOCKER_BUILDKIT=1` dans le terminal de déploiement ; le plugin
  Buildx doit être installé (`docker buildx version`).
- Le plugin [docker-rollout](https://github.com/wowu/docker-rollout), utilisé pour les mises à jour sans interruption.
- `flock` sur l’hôte (fourni par `util-linux`), pour empêcher deux déploiements simultanés.
- Un domaine dont le DNS est géré par Cloudflare, et un jeton d'API Cloudflare limité à cette zone (**Zone → DNS → Edit**).
  La stack embarque son propre Traefik : il n'écoute que sur le port 443 et obtient ses certificats par le défi DNS, donc
  le port 80 reste fermé. Le port 443 doit être libre sur l'hôte.
- Un nom d'hôte pour le point d'accès, proxifié par Cloudflare, avec le mode SSL/TLS **Full (strict)**.

## 1. Créer l'application Discord

Dans le [Developer Portal](https://discord.com/developers/applications), créez une application et notez son
**Application ID** et sa **Public Key**. Créez le bot et copiez son token. **Activez Server Members Intent** pour suivre précisément les rôles pendant une présence vocale. Laissez **Presence Intent** et **Message Content Intent** désactivés. Le code demande `GUILDS`, `GUILD_MEMBERS` et `GUILD_VOICE_STATES` (masque 131). Aucun accès audio ni connexion vocale du bot n’est requis. Voir [les intents Discord](https://docs.discord.com/developers/events/gateway#gateway-intents).

## 2. Préparer l'hôte

Copiez tout le dossier `deploy/` sur le serveur, y compris `backup/`, puis placez-vous dans ce dossier :

```sh
./init-secrets.sh                 # prépare les secrets PostgreSQL et les clés de sauvegarde
read -rsp 'Token du bot : ' TOKEN && printf '%s' "$TOKEN" > secrets/discord_bot_token; unset TOKEN   # hors de l'historique du shell
read -rsp 'Token Cloudflare : ' TOKEN && printf '%s' "$TOKEN" > secrets/cloudflare_dns_token; unset TOKEN
cp .env.example .env              # puis éditez-le : image, nom d’hôte, identifiants Discord
```

Le dossier `secrets/` n'est jamais versionné. Les secrets nécessaires au fonctionnement arrivent dans les conteneurs
sous forme de fichiers (variables `*_FILE`), pas de variables d'environnement. La clé privée de sauvegarde n’est montée
dans aucun service.

Le script crée également le fichier vide `secrets/discord_client_secret`. Pour activer le dashboard stats,
collez-y le secret OAuth2 de la **même application Discord** et renseignez `DASHBOARD_HOST` dans ce `.env` ;
voir [la configuration des statistiques vocales](./configuration#statistiques-vocales-et-dashboard). Laissez le fichier
vide si le dashboard est désactivé. Le token du bot et le secret OAuth ne sont pas générés localement : Discord les fournit.

## 3. Préparer les sauvegardes

Les outils de sauvegarde tournent dans leur propre conteneur, construit depuis `backup/Dockerfile` avec PostgreSQL 19,
`pg_dump` et `age`. Vous n’avez pas à installer ces outils sur le serveur. Préparez le chiffrement **avant le premier
déploiement** : une sauvegarde absente ou en échec bloque les migrations.

`init-secrets.sh` prépare aussi les clés de chiffrement, sans commande de génération supplémentaire :

| Fichier créé dans `secrets/` | Usage |
| --- | --- |
| `backup_recipients` | Clé publique, conservée sur le serveur et utilisée par le service `backup`. |
| `backup_identity` | Clé privée, créée en mode `600`, nécessaire pour restaurer les données. |

Le script utilise `age-keygen` s’il est installé, sinon il construit l’image de sauvegarde et lance cet outil avec
Docker. Il ne remplace pas les clés existantes ; une clé publique déjà présente est conservée même si la privée a été
retirée du serveur. Plusieurs clés publiques `age1…` peuvent être présentes, une par ligne.

Le script affiche une action à effectuer : **copiez `secrets/backup_identity` dans votre coffre**, vérifiez que vous
pouvez la récupérer, puis retirez cette copie du serveur. Conservez `secrets/backup_recipients` sur place.
Sans la clé privée, les sauvegardes ne pourront pas être restaurées.

Sur le serveur, depuis `deploy/`, préparez le dossier de destination avec l’utilisateur qui déploie PICKET :

```sh
install -d -m 700 ../backups
chmod 700 secrets
chmod 644 secrets/backup_recipients
```

`backup.sh` et `rollout.sh` transmettent automatiquement l’identité de l’utilisateur de déploiement à Compose lors de
leur exécution. Aucun UID/GID n’est à renseigner et les scripts préservent le contenu de `.env`. Créez le dossier et lancez les
scripts avec le même utilisateur. `BACKUP_DIR=../backups` est déjà la valeur par défaut. Les secrets créés par l’init
sont lisibles dans le conteneur ; le dossier `secrets/` reste protégé sur l’hôte.

### Chiffrement facultatif des volumes Docker PICKET

Le self-hosting utilise par défaut les volumes Docker ordinaires. Le chiffrement résulte uniquement d'une action
explicite de l'opérateur ; le rollout habituel ne nécessite ni Python, ni cryptsetup, ni nouvelle configuration de
stockage. Chaque rollout maintient `secrets/` en `700`, sans renouveler les identifiants ni changer les modes des
fichiers de secrets utilisés par les conteneurs.

Si l'instance choisit le chiffrement, `encrypted-volumes.py` crée un **fichier LUKS ordinaire** réservé aux volumes du
projet Compose. Il ne chiffre aucun disque physique ni partition, ne déplace pas les données globales de Docker,
ne redémarre pas son daemon et n'arrête pas les autres projets. Le système de fichiers monté contient les répertoires
de données des volumes PICKET. La clé privée reste hors de ces volumes, dans `/etc/picket/<projet>/volume.key`,
réservée à root en `600`. Un service systemd propre au projet déverrouille le stockage automatiquement et reprend
uniquement les conteneurs PICKET existants au redémarrage. Cette protection des volumes ne signifie pas que tout
l'hôte ou les logs Docker situés hors des volumes sont chiffrés.

Prérequis facultatifs sur l'hôte Docker Linux : root, Python 3, cryptsetup, e2fsprogs, rsync, systemd et
`findmnt`/`lsblk`/`losetup` de util-linux. PICKET n'installe aucun paquet automatiquement. Prévoir la place du
nouveau fichier en conservant les volumes originaux. La taille par défaut est d'au moins 16 Gio, augmentée selon
l'occupation actuelle ; `init --size-gib <n>` permet de choisir explicitement une capacité supérieure.

Depuis `deploy/` :

```sh
python3 ./encrypted-volumes.py plan            # inspecter les volumes PICKET concernés
sudo python3 ./encrypted-volumes.py init      # préparer un fichier neuf ; sources toujours en service
# Sauvegarder la clé privée des volumes et l'en-tête LUKS indiqués dans un coffre privé distinct.
sudo python3 ./encrypted-volumes.py migrate   # maintenance : arrêter PICKET, copier, vérifier, basculer
# Vérifier l'historique réel des Stats, Discord et le monitoring avant de retirer les originaux.
sudo python3 ./encrypted-volumes.py finalize  # supprimer les sources inutilisées ; imposer les contrôles
```

La migration préserve tout le contenu des volumes, y compris les Stats exclues des sauvegardes standard. Elle
contrôle la copie à froid par sommes de contrôle rsync et compare les nombres et empreintes SQL avant de relancer
les écritures, avec l'image applicative actuellement en service. `migrate` ne supprime pas les volumes originaux.
Un échec avant la reprise des écritures rétablit la configuration et les services d'origine ; après cette reprise,
les nouvelles données chiffrées sont conservées au lieu de revenir à une copie périmée. Les anciennes copies de
récupération se retirent séparément ; Docker refuse un volume encore référencé par un conteneur.

La migration ajoute `COMPOSE_FILE=compose.yml:compose.encrypted.yml` dans `.env`, en préservant son autre contenu,
son propriétaire et ses permissions. La migration vérifie les cibles existantes avant d'arrêter les services,
puis crée explicitement chaque volume bind et contrôle ses options réelles avant de démarrer les conteneurs.
Un nom identique ne suffit pas : Docker peut réutiliser un volume ordinaire malgré les options bind demandées.
La finalisation revérifie toutes les cibles avant de supprimer la moindre source.
**Préserver `.env`, `secrets/` et le fichier généré `compose.encrypted.yml`
lors des prochains rsync.** Pour corriger les propriétaires après copie, limiter `chown` au dossier `deploy/`.
Le dossier voisin `encrypted-volumes/` et son fichier LUKS doivent rester la propriété de root, avec les modes
`700` et `600`. Un changement récursif sur tout le projet provoque un refus des contrôles de chiffrement.
Le rollout inclut aussi cet override pour docker-rollout. Un garde de démarrage statique
vérifie le fichier témoin et son identité avant la commande d'origine, y compris dans les images sans shell. Docker
peut recréer une source bind absente en répertoire vide ; son existence ne prouve pas le déverrouillage. Le garde
bloque ce démarrage à vide en préservant les commandes/utilisateurs initiaux. Il est compilé avec Docker à l'init ;
Go n'est pas nécessaire sur l'hôte. Une source chiffrée verrouillée ou absente ne doit pas devenir une base vide de
remplacement. `secrets/require_encrypted_volumes` active le contrôle
strict pour cette instance ; les autres installations self-hosted ne reçoivent pas cette obligation.

```sh
sudo python3 ./encrypted-volumes.py status
sudo python3 ./encrypted-volumes.py unlock    # réutiliser le stockage existant ; jamais formater
sudo python3 ./encrypted-volumes.py resume    # déverrouiller et démarrer les conteneurs PICKET existants
python3 ./security-check.py --require        # contrôler uniquement les volumes PICKET
```

Le contrôle couvre les volumes configurés et existants du projet, leurs sources bind et les copies conservées. Il
reconnaît eCryptfs actif sans passthrough en clair et les chemins de stockage protégés par crypt ; un schéma inconnu
n'est pas déclaré sûr. Il ne formate, ne déplace et ne supprime aucune donnée. Garder la clé des volumes et la copie
de l'en-tête séparées du fichier chiffré ; elles sont distinctes de l'identité age des sauvegardes.

## 4. Premier démarrage

```sh
./rollout.sh ghcr.io/<propriétaire>/picket@sha256:<condensat>
```

Le script verrouille le déploiement, récupère l’image, construit l’image de sauvegarde et démarre PostgreSQL et Traefik.
Il exige ensuite une sauvegarde chiffrée vérifiée **avant** les migrations, remplace les réplicas, démarre le service de
sauvegarde quotidienne et enregistre les commandes slash (seulement si leur définition a changé).

Les déploiements applicatifs préservent les conteneurs PostgreSQL et Traefik existants. Les opérations de sauvegarde,
migration, enregistrement des commandes et monitoring ne reconfigurent pas leurs dépendances de base de données.
Appliquez explicitement les changements d'infrastructure pendant une maintenance ; pour une nouvelle version majeure,
suivez la [procédure PostgreSQL](./postgresql-upgrade).

Enfin, dans le Developer Portal, renseignez **Interactions Endpoint URL** avec `https://<votre hôte>/interactions`.
Discord envoie une requête signée pour la vérifier : le point d'accès doit répondre, faites donc cette étape une fois
PICKET démarré.

## 5. Vérifier les tâches automatiques

Le job-runner nettoie les données chaque nuit vers **03 h, heure de Paris** : serveurs dont la rétention est échue,
journaux de plus de 30 jours et traces d’interaction de plus de 7 jours. Aucun cron supplémentaire n’est nécessaire.
Retirez un ancien cron `purge` si vous l’aviez installé. Pour un nettoyage ponctuel :

```sh
docker compose run --rm purge
```

Le service `backup` sauvegarde chaque jour à **03 h 30, heure de Paris**. Après un arrêt, il rattrape une sauvegarde
absente depuis 24 h ; un échec est retenté après quinze minutes. Il conserve **cinq sauvegardes réussies maximum**,
quotidiennes et pré-migration confondues, et retire celles âgées d’au moins **30 jours**. La plus ancienne est remplacée
après vérification et publication de la nouvelle ; un échec ne lui fait pas perdre sa place.

```sh
docker compose ps backup
docker compose logs --tail=50 backup
```

Le contrôle de santé échoue après 26 h sans succès. Activer le
[monitoring opérateur](./monitoring) pour les alertes Discord et suivre la
[procédure de reprise](./disaster_recovery) pour restaurer et vérifier chaque mois.

## Mettre à jour une installation existante

Recopiez les fichiers de `deploy/`, y compris `backup/`, en conservant votre `.env` et vos `secrets/`. Relancez
`./init-secrets.sh` pour créer les clés manquantes sans remplacer les secrets existants. Mettez la clé privée à l’abri,
et renseignez les [nouveaux paramètres](./configuration#sauvegardes-docker) et le dossier comme ci-dessus.
Le déploiement de l’image du bot ne met pas ces fichiers de l’hôte à jour.

Avant le prochain déploiement, vérifiez une sauvegarde puis démarrez le quotidien :

```sh
./init-secrets.sh
docker compose build backup
docker compose up -d --wait postgres
./backup.sh pre-migration
./backup.sh start
```

Les valeurs par défaut `DISCORD_REST_GLOBAL_RPS=20` et `DATABASE_POOL_MAX=10` conviennent au budget d’une réplique
permanente et de son chevauchement pendant un déploiement. Si vous avez plusieurs répliques, dimensionnez les deux
plafonds sur leur pic simultané avant de déployer.

## Derrière Cloudflare

Utilisez un nom d'hôte dédié au point d'accès des interactions. Vérifiez qu'**aucun challenge, protection anti-bot ni
règle WAF** ne répond à `POST /interactions` : Discord doit joindre PICKET avec le corps de la requête inchangé, sinon la
vérification de signature échoue et Discord refuse le point d'accès.

## Mises à jour depuis GitHub Actions

Le dépôt fournit un workflow qui construit l'image, la pousse sur GitHub Container Registry et la déploie par SSH.

1. Créez une paire de clés dédiée et autorisez-la sur le serveur avec une **commande forcée**, dans
   `~/.ssh/authorized_keys` :

   ```text
   command="/opt/picket/deploy/ssh-entrypoint.sh",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA… picket-deploy
   ```

   La clé ne peut rien faire d'autre que déployer une image référencée par son condensat
   (`ghcr.io/<propriétaire>/<image>@sha256:…`).

2. Créez un environnement GitHub nommé `production`, avec des relecteurs obligatoires si vous voulez une validation
   manuelle, et ajoutez les secrets `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY` et `DEPLOY_KNOWN_HOSTS` (la clé d'hôte
   du serveur, épinglée, pour que la connexion ne fasse jamais confiance à un hôte inconnu).
3. Rien à configurer pour le registre : le workflow envoie au serveur le jeton temporaire du job (lecture des paquets), qui
   s'en sert pour télécharger l'image puis se déconnecte aussitôt. Aucun jeton personnel n'est stocké sur le serveur. Pour un
   `./rollout.sh` manuel, rendez le paquet public ou lancez vous-même `docker login ghcr.io` avant.

Le déploiement ne s'exécute qu'après une CI réussie sur `main`, jamais depuis une pull request.

## Pourquoi les mises à jour passent inaperçues

- Les changements de base de données ne font qu'ajouter ; l'ancienne et la nouvelle version cohabitent pendant la bascule.
- Un réplica qui va s'arrêter se déclare d'abord non prêt, Traefik cesse de lui envoyer des requêtes, puis il termine le
  travail en cours.
- La connexion Gateway de Discord est tenue par un seul réplica à la fois. Quand il s'arrête, il transmet la session et le
  réplica suivant la reprend sans repartir de zéro.

## Exploitation

- Les journaux du bot et du CLI sont en JSON sur la sortie standard, avec le champ `version` ; les événements liés à un
  serveur portent aussi son identifiant. Les secrets ne sont pas journalisés.
- `/healthz` et `/readyz` écoutent sur un port interne que Traefik ne route pas.
- Les sauvegardes sont chiffrées dans `../backups` par défaut. Une copie sur le même disque ne protège pas contre sa
  perte : prévoyez une copie indépendante, soumise aux mêmes limites de rétention.
- Testez une restauration dans un environnement isolé : vérifiez `picket.dump.age.sha256`, déchiffrez avec la clé privée
  et utilisez `pg_restore --exit-on-error` sur une base vide après création des rôles de cette stack. Le dump contient
  les données de tous les serveurs malgré la sécurité par ligne, les fonctions, politiques, propriétaires et droits ;
  il ne contient pas les rôles globaux ni leurs mots de passe. Il ne restaure pas les messages Discord ni les cases
  cochées des todolists.
