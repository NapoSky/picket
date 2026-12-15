# Configuration

PICKET se configure par variables d'environnement. Une valeur secrète peut être fournie à la place sous forme de fichier
en suffixant le nom par `_FILE` (Docker secrets) ; fournir les deux est une erreur.

## Application

| Variable | Défaut | Signification |
| --- | --- | --- |
| `DISCORD_APPLICATION_ID` | obligatoire | Identifiant de l'application. |
| `DISCORD_PUBLIC_KEY` | obligatoire | 64 caractères hexadécimaux ; vérifie la signature des interactions reçues. |
| `DISCORD_BOT_TOKEN` / `_FILE` | obligatoire | Token du bot. Jamais journalisé. |
| `DISCORD_REST_GLOBAL_RPS` | `20` | Plafond partagé des appels REST authentifiés par processus (1 à 40). Inclut messages, rôles, salons et Gateway ; les réponses d’interaction utilisent un client distinct. |
| `DATABASE_URL` / `_FILE` | obligatoire | Chaîne de connexion PostgreSQL du **rôle applicatif** (ne possède rien, soumis à la sécurité par ligne). |
| `DATABASE_POOL_MAX` | `10` | Connexions maximales du pool principal par réplica bot (1 à 100). Le pool de verrous est distinct. |
| `DATABASE_LOCK_POOL_MAX` | `2` | Connexions maximales du pool distinct de verrous de messages/tableaux par réplica bot (1 à 100). Augmentez pour les interactions simultanées en respectant le budget total de connexions PostgreSQL. |
| `ROLES` | `http-ingress` | Rôles du processus, séparés par des virgules : `http-ingress` (reçoit les interactions), `shard-runner` (connexion Gateway) et `job-runner` (alertes de timers, mise à jour des tableaux et purges). Chaque réplica peut tous les exécuter : les shards et les tâches sont tenus par une seule réplique à la fois, grâce à un bail. |
| `SHARD_COUNT` | `1` | Nombre total de shards Gateway (1 à 256). Un shard suffit jusqu'à environ 2 500 serveurs. |
| `GUILD_RETENTION_DAYS` | `30` | Jours entre le moment où un serveur devient inactif et l'effacement de ses données (1 à 365). |
| `SUPPORT_GUILD_EVENTS_CHANNEL_ID` | vide | Salon privé des notifications de cycle de vie et de `/picket-ops servers`, réservé au propriétaire de l’application. Son serveur est déduit via Discord, sans identifiant de serveur supplémentaire. Un retrait opérateur mentionne son auteur et son motif. Vide : les deux fonctionnalités sont désactivées. Le bot doit voir le salon et pouvoir y écrire. Les notifications utilisent la langue forcée dans PICKET sur le serveur de support, puis la langue Discord de ce serveur, puis l’anglais. Les messages envoyés restent dans Discord. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug` ou `trace`. |
| `PICKET_VERSION` | `unknown` | Identifiant ajouté aux journaux du bot et du CLI. Compose fournit la référence de `PICKET_IMAGE` ; un build manuel peut aussi définir l’argument `PICKET_VERSION`. |
| `NODE_ENV` | `production` | `development`, `test` ou `production`. |

`DISCORD_REST_GLOBAL_RPS`, `DATABASE_POOL_MAX` et `DATABASE_LOCK_POOL_MAX` sont transmis par le `.env` de Compose. Leurs valeurs par défaut
prévoient une réplique permanente et une seconde pendant la bascule. Pour plusieurs répliques, tenez compte du pic de
déploiement et des outils ponctuels avant de choisir les plafonds ; ils restent locaux à chaque processus.
Le CLI de publication des commandes utilise un budget REST distinct de 5 requêtes/s.

## Journal de guerre

Ajoutez `warlog-poller` à `ROLES` pour lancer le collecteur partagé. Compose l’inclut par défaut.
Toutes les répliques peuvent le déclarer ; un seul détenteur du bail collecte et diffuse. Le bot coordonne également
un budget REST authentifié de 40 requêtes/s via PostgreSQL ; la limite locale configurée continue de s’appliquer.

| Variable | Défaut | Sens |
| --- | --- | --- |
| `WAR_API_URL` | `https://war-service-live.foxholeservices.com` | Racine HTTPS de l’API du shard Foxhole. |
| `WAR_LOG_POLL_INTERVAL` | `15` | Secondes entre cycles de collecte (5 à 300). |

Appliquez les migrations avant de redémarrer les répliques, puis déployez les commandes. Les abonnements sont désactivés
par défaut ; les officiers utilisent `/warlog settings`. Une reprise reconstruit la référence publique sans rejeu historique.

## Sauvegardes Docker

Ces paramètres appartiennent au `.env` de la stack, pas à la configuration applicative du bot :

| Paramètre | Défaut | Signification |
| --- | --- | --- |
| `BACKUP_DIR` | `../backups` | Dossier de l’hôte monté dans `/backups`. Un chemin relatif est résolu depuis `deploy/` ; créez le dossier avec le mode `700` avant de démarrer. |
| `secrets/backup_recipients` | obligatoire | Clés publiques `age1…`, une par ligne, créées par `init-secrets.sh`. Conservées sur le serveur. |

`init-secrets.sh` crée aussi `secrets/backup_identity` (clé privée, mode `600`) et demande de la conserver dans un coffre
puis de la retirer du serveur. Ce fichier n’est monté dans aucun service ; il sert uniquement à la restauration.

`backup.sh` et `rollout.sh` calculent les UID/GID de l’utilisateur de déploiement et les transmettent à Compose dans
l’environnement du processus. Vous n’avez pas à les définir dans `.env` ; les scripts n’écrivent pas dans ce fichier.

Le service `backup` utilise aussi `secrets/postgres_password` pour un dump incluant les tables soumises à FORCE RLS, sauf l’historique statistique et les sessions OAuth. Il chiffre directement le flux ; aucune archive en clair n’est écrite sur disque. `rollout.sh` bloque avant
les migrations si la sauvegarde ou sa vérification échoue.

Le quotidien tourne à **03 h 30 Europe/Paris**. La conservation est fixée à **cinq sauvegardes réussies au total**,
quotidiennes et pré-migration confondues, avec une limite d’âge de **30 jours**. Ces limites ne dépendent pas de
`GUILD_RETENTION_DAYS`. Voir [l’installation](./install#_3-preparer-les-sauvegardes) pour la préparation des clés et les
droits du dossier.

## Réseau et arrêt

| Variable | Défaut | Signification |
| --- | --- | --- |
| `HTTP_PORT` | `8080` | Port du point d'accès des interactions. |
| `HEALTH_PORT` | `8081` | Port de `/healthz` et `/readyz`. À garder interne. |
| `SHUTDOWN_DRAIN_MS` | `10000` | Durée pendant laquelle le processus se déclare « non prêt » avant de s'arrêter, pour que le reverse proxy le retire (0 à 120000). |

Le bot retire sa disponibilité dès SIGTERM. Le drainage HTTP se déroule indépendamment de l'arrêt des jobs ;
la base reste ouverte jusqu'à la fin des interactions et workers en cours. L'arrêt forcé intervient après
le drainage du proxy plus 75 secondes. Compose prévoit 15 secondes de drainage et 100 secondes de grâce ;
avec un autre superviseur, prévoyez au moins le drainage plus 75 secondes et une marge. Un job dépassant
ce délai est interrompu après le drainage de l'écoute HTTP.

## Limiter le port 443 à Cloudflare

Si Cloudflare sert de proxy pour vos domaines PICKET et que vous gérez le pare-feu de l’hôte Linux, vous
pouvez réserver le `TCP/443` entrant aux [plages IPv4](https://www.cloudflare.com/ips-v4) et
[IPv6](https://www.cloudflare.com/ips-v6) publiées par Cloudflare. Le proxy DNS et le mode TLS **Full (strict)**
demandent une règle de pare-feu distincte pour bloquer les connexions directes à l’origine.
[Guide Cloudflare sur la protection de l’origine](https://developers.cloudflare.com/fundamentals/concepts/cloudflare-ip-addresses/#block-other-ip-addresses-recommended)

**La règle s’applique à l’échelle de l’hôte.** Elle concerne tous les services et domaines partageant le
`TCP/443` sur une IP d’origine ciblée, même en dehors de PICKET. Si un autre service HTTPS doit rester
joignable en direct, attribuez-lui une IP d’origine distincte. Les exemples ciblent uniquement le
`TCP/443` entrant, utilisé par le Traefik fourni.

Choisissez l’une des deux méthodes ci-dessous. Elles filtrent le trafic **avant que Docker réécrive la
destination** et couvrent ainsi les connexions redirigées vers Traefik comme celles destinées à une écoute
sur l’hôte. Une règle dans `INPUT` seule peut manquer les ports publiés par Docker. Remplacez `WAN_IF` par
le nom de votre interface publique et les valeurs `ORIGIN_IP*` par les adresses sur lesquelles l’hôte reçoit
le trafic destiné à l’origine. Si Docker publie le 443 sur plusieurs adresses ou interfaces publiques,
couvrez tous les chemins vers l’origine. Renseignez la liste Cloudflare complète et à jour pour chaque
famille d’adresses publique avant d’appliquer l’exemple. [Documentation Docker sur le pare-feu](https://docs.docker.com/engine/network/packet-filtering-firewalls/)

### nftables

Enregistrez cet exemple dans `picket-cloudflare.nft`. Remplacez chaque valeur `CF_IPV*_CIDRS` par la liste
complète, séparée par des virgules, de la famille correspondante. La table dédiée applique le filtre avant
la traduction d’adresse de destination de Docker. Si l’origine n’est joignable que sur une seule famille
d’adresses, retirez l’ensemble d’adresses et la règle de la famille inutilisée.

```text
table inet picket_cloudflare {
    set cloudflare4 {
        type ipv4_addr
        flags interval
        elements = { CF_IPV4_CIDRS }
    }

    set cloudflare6 {
        type ipv6_addr
        flags interval
        elements = { CF_IPV6_CIDRS }
    }

    chain https_ingress {
        type filter hook prerouting priority -110; policy accept;
        iifname "WAN_IF" ip daddr ORIGIN_IPV4 tcp dport 443 ip saddr != @cloudflare4 counter drop
        iifname "WAN_IF" ip6 daddr ORIGIN_IPV6 tcp dport 443 ip6 saddr != @cloudflare6 counter drop
    }
}
```

Vérifiez l’exemple avec `sudo nft -c -f picket-cloudflare.nft`, puis chargez-le avec
`sudo nft -f picket-cloudflare.nft`. Pour revenir en arrière, exécutez
`sudo nft delete table inet picket_cloudflare`.

### iptables et ip6tables

Préparez un fichier de règles par famille publique, par exemple `picket-cloudflare.v4` et
`picket-cloudflare.v6`. Remplacez la ligne `CF_CIDR` par une ligne pour chaque plage Cloudflare du fichier
et `ORIGIN_IP` par l’adresse de l’hôte dans la même famille. `RETURN` laisse le trafic correspondant
poursuivre son chemin dans le pare-feu existant.
Le `DROP` final bloque les autres sources sélectionnées par le saut de chaîne.

```text
*raw
:PICKET_CF_HTTPS - [0:0]
-A PICKET_CF_HTTPS -s CF_CIDR -j RETURN
-A PICKET_CF_HTTPS -j DROP
-I PREROUTING 1 -i WAN_IF -d ORIGIN_IP -p tcp --dport 443 -j PICKET_CF_HTTPS
COMMIT
```

Vérifiez les fichiers des familles d’adresses que vous utilisez.

```sh
sudo iptables-restore --test --noflush picket-cloudflare.v4
sudo ip6tables-restore --test --noflush picket-cloudflare.v6
```

Une fois les vérifications passées, chargez chaque fichier une seule fois avec `--noflush` pour préserver les
règles existantes.

```sh
sudo iptables-restore --noflush picket-cloudflare.v4
sudo ip6tables-restore --noflush picket-cloudflare.v6
```

Pour revenir en arrière, retirez le saut de chaîne pour chaque famille configurée en utilisant
le même nom d’interface et les mêmes adresses.

```sh
sudo iptables -t raw -D PREROUTING -i WAN_IF -d ORIGIN_IPV4 -p tcp --dport 443 -j PICKET_CF_HTTPS
sudo ip6tables -t raw -D PREROUTING -i WAN_IF -d ORIGIN_IPV6 -p tcp --dport 443 -j PICKET_CF_HTTPS
```

### Vérifier et conserver les règles

Depuis l’extérieur de l’hôte, vérifiez que les domaines HTTPS proxifiés et les interactions Discord
fonctionnent toujours. Depuis un réseau hors Cloudflare, vérifiez qu’une connexion TCP directe au 443 de
l’IP d’origine est bloquée pour chaque famille publique. Une fois les tests passés, rendez les règles
persistantes avec le mécanisme de pare-feu de votre hôte et maintenez les plages Cloudflare à jour.
Ces plages sont partagées entre les clients Cloudflare. Pour authentifier votre zone Cloudflare en
particulier, consultez [Authenticated Origin Pulls](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/).

## Migrations

Utilisées par la tâche `migrate` uniquement, avec le rôle **propriétaire** de la base :

| Variable | Défaut | Signification |
| --- | --- | --- |
| `DATABASE_MIGRATOR_URL` / `_FILE` | obligatoire | Chaîne de connexion du rôle propriétaire. |
| `DATABASE_APP_ROLE` | `picket_app` | Rôle qui reçoit les privilèges sur les tables. |

## Ligne de commande

```sh
node apps/bot/dist/cli.js migrate               # applique les migrations de la base
node apps/bot/dist/cli.js deploy-commands       # enregistre les commandes slash (--force pour redéployer)
node apps/bot/dist/cli.js purge                 # efface les serveurs échus, journaux > 30 jours et traces d’interaction > 7 jours
```

Depuis `deploy/`, pour les sauvegardes :

```sh
./backup.sh daily                 # sauvegarde ponctuelle chiffrée et vérifiée
./backup.sh prune                 # applique uniquement la rotation et la limite d’âge
./backup.sh start                 # démarre le service quotidien avec les droits détectés automatiquement
```

## Administration privée du service

Le retrait confirmé par un administrateur dans `/picket settings` → Données fait quitter le serveur à PICKET et
programme immédiatement l’effacement selon `GUILD_RETENTION_DAYS`. La migration 018 reprend aussi les demandes
explicites de suppression existantes. Le job-runner reprend les départs inachevés ; un envoi au résultat incertain
n’est jamais répété aveuglément, afin de protéger les réinstallations ultérieures. Ce parcours ne dépend pas du salon support.

Exécutez `migrate`, puis `deploy-commands`, et déployez le bot mis à jour. La CLI déduit le serveur contenant
`SUPPORT_GUILD_EVENTS_CHANNEL_ID` et y enregistre **`/picket-ops servers` uniquement**, séparément des commandes
publiques. Ouvrez-la dans n’importe quel salon de ce serveur. Le salon configuré reste la destination des
notifications de cycle de vie. Le panneau éphémère est indépendant de Stats.

Seul le **propriétaire de l’application Discord**, ou le **propriétaire de l’équipe de développeurs** si elle possède
l’application, est habilité. L’identité provient de l’API du bot : aucune nouvelle variable d’environnement ni intent
Gateway supplémentaire. Les permissions Discord de la commande doivent aussi autoriser cette personne ; elle est
enregistrée avec un accès administrateur par défaut. Un rôle administrateur de serveur ne suffit jamais à obtenir
les droits opérateur. Cette version ne propose pas de délégation.

Recherchez un serveur par nom, sans distinction de casse ou d’accents, filtrez sa présence et examinez sa date
d’enregistrement, ses modules, ses nombres de tableaux/timers actifs et sa configuration Warlog. Présence du bot
et suspension du service sont distinctes. L’enregistrement n’est pas nécessairement la dernière invitation et un
module activé ne prouve pas son utilisation. Cinq serveurs sont affichés par page. Les noms et motifs sont échappés,
les mentions neutralisées. Le retrait est bloqué pour des serveurs indiscernables de même nom enregistrés à la même minute.

Choisissez **Préparer le retrait**, renseignez un motif interne de 10 à 500 caractères, puis saisissez **`QUITTER`**.
L’envoi du formulaire demande le départ. Une session dure dix minutes ; une confirmation reste valable au plus
deux minutes et n’est utilisable qu’une fois entre toutes les répliques. Actualisez la fiche après expiration.
Propriétaire, serveur support, génération de présence, nom, configuration et rétention sont revérifiés avant
l’envoi. Le serveur support est toujours protégé.

Le départ suit la rétention habituelle et conserve une échéance de suppression déjà fixée. Une réinvitation peut
réactiver le serveur, mais n’annule pas une suppression explicitement demandée. Aucun effacement immédiat,
retrait en masse ou blocage des réinvitations. Auteur et motif restent dans l’historique privé de l’instance, hors exports de guilde.

Les demandes sont persistantes. Le job-runner réconcilie les opérations inachevées toutes les 15 secondes. Une
réponse incertaine est vérifiée après au moins 30 secondes **sans répéter le départ**. Actualisez l’opération ou
consultez l’historique pour son dernier état ; la synchronisation locale est retentée et une présence ultérieure est
protégée. Une seule notification privée mentionne auteur, motif et échéance ; les autres messages Discord restent.
L’historique abrège les motifs ; **Examiner** affiche l’opération et son motif complet.

Les opérations terminées sont conservées 30 jours après leur fin, indépendamment de la purge des guildes.
Les demandes non résolues restent disponibles pour réconciliation. Le job-runner nettoie sessions expirées et
confirmations non envoyées. Les notifications déjà envoyées dans le salon privé y restent.

Relancez `deploy-commands` si le salon change de serveur ou si la variable est vidée : les anciennes commandes
sont retirées et les nouvelles enregistrées si la fonctionnalité reste activée. Les contrôles d’exécution imposent
toujours le salon actuel. Si le salon ou le propriétaire est indéterminable, les actions sensibles sont refusées ;
les fonctions ordinaires et le déploiement public continuent, avec un diagnostic opérateur. Rétablissez l’accès au
salon puis relancez `deploy-commands` si l’enregistrement privé avait échoué.

## Statistiques vocales et dashboard

L'instance officielle utilise **[https://stats.picket-foxhole.com](https://stats.picket-foxhole.com)**, avec la redirection
OAuth `https://stats.picket-foxhole.com/auth/callback`. Pour votre instance, choisissez votre propre domaine ; les
exemples ci-dessous utilisent `stats.example.org` et votre application Discord.

La collecte est désactivée par défaut dans chaque guilde. Jouez les migrations et déployez les commandes, activez **Server Members Intent** dans le Developer Portal, puis configurez `/stats settings`. Presence Intent et Message Content Intent restent désactivés. Guilds et Voice States sont demandés dans le code et ne sont pas privilégiés. Discord peut exiger une approbation pour une application vérifiée : voir [les conditions actuelles](https://docs.discord.com/developers/events/gateway#privileged-intents).

### Réglages de la stack Docker principale

Les sessions Gateway enregistrent les intents utilisés à leur ouverture. Après une mise à jour de ces intents,
ou si une ancienne session ne possède pas ce masque, le bot ouvre automatiquement une nouvelle session une fois.
Les logs du bot affichent `gateway session incompatible; identifying with current intents`, puis `gateway ready`.
Les rollouts suivants reprennent normalement les sessions compatibles. Une activité vocale jamais reçue avec
l'ancienne session ne peut pas être reconstruite.

Accordez au bot **Voir les salons** sur les salons vocaux suivis, y compris les salons privés ; les dérogations
des salons/catégories peuvent remplacer la permission accordée à l'invitation. Les statistiques ne demandent pas
**Se connecter**, **Parler** ou **Administrateur**. Le dashboard vérifie l'appartenance via les scopes OAuth de
l'utilisateur connecté. Ajouter des permissions au bot ne modifie pas les limites OAuth Discord : le dashboard
gère automatiquement les délais courts et affiche le délai à respecter pour les limites plus longues.

`picket` et `picket-stats` utilisent le même `deploy/.env`, la même image et la même base PostgreSQL. Les deux
services héritent de `x-picket-environment` dans `deploy/compose.yml` : l’ID de l’application Discord, le token
du bot et la connexion à la base existants sont réutilisés. Aucun fichier d’environnement propre aux stats ni
seconde application Discord à configurer. La clé publique du bot reste celle des signatures d’interactions ;
OAuth utilise le secret client de cette même application, un credential distinct fourni par Discord.

Renseignez ces valeurs dans **`deploy/.env`**, à partir de `deploy/.env.example` :

| Réglage | Défaut | Rôle |
| --- | --- | --- |
| `DASHBOARD_HOST` | absent | Domaine public seul, par exemple `stats.example.org`. Compose en déduit `DASHBOARD_URL=https://stats.example.org` pour les deux services et configure Traefik. Vide : dashboard désactivé. |
| `DASHBOARD_POOL_MAX` | `2` | Connexions PostgreSQL maximales par processus dédié `picket-stats` (1–10). Le bot conserve son pool `DATABASE_POOL_MAX` existant. |
| `TZ` | `Europe/Paris` | Fuseau commun de l’instance. Le job-runner du bot l’utilise pour les crons et la rétention quotidienne à 03h. |
| `STATS_ADMIN_REFRESH_CRON` | `0 0,12 * * *` | Cron à cinq champs pour les instantanés vocaux admin, interprété dans `TZ` et exécuté par le job-runner du bot. Entourez la valeur de guillemets dans `.env`. |
| `STATS_BUFFER_MAX_MIB` | `128` | Allocation disque maximale des fichiers d’événements en attente, commune aux services et aux réplicas pendant un rollout (1–1024 MiB). Les petits fichiers de verrou, compteur et confidentialité ajoutent un surcoût filesystem. |

Par exemple, pour activer le dashboard de votre instance avec le calendrier de rafraîchissement par défaut :

```dotenv
DASHBOARD_HOST=stats.example.org
DASHBOARD_POOL_MAX=2
TZ=Europe/Paris
STATS_ADMIN_REFRESH_CRON="0 0,12 * * *"
STATS_BUFFER_MAX_MIB=128
```

Les credentials restent dans **`deploy/secrets/`**, créés par le workflow existant `./init-secrets.sh` :

| Fichier | Usage |
| --- | --- |
| `secrets/discord_bot_token` | Token existant du bot, monté dans les deux services via `DISCORD_BOT_TOKEN_FILE`. |
| `secrets/database_url` | Connexion existante du rôle applicatif, montée dans les deux services via `DATABASE_URL_FILE`. |
| `secrets/discord_client_secret` | Secret OAuth2 de la même application, monté uniquement dans `picket-stats` via `DISCORD_CLIENT_SECRET_FILE`. Obligatoire lorsque le dashboard est activé ; le script crée un fichier vide, pas un credential OAuth. |

Compose fixe le port interne du dashboard à **8082** et le chemin du tampon partagé à **`/app/data/voice-buffer`**,
adossé au volume `voice-buffer`. `DASHBOARD_URL`, `DASHBOARD_PORT`, `STATS_BUFFER_PATH` et les chemins des fichiers
secrets ne sont pas des réglages à ajouter dans `deploy/.env` : le Compose actuel les déduit ou les fixe.
Changer le port interne ou le chemin du tampon exige de mettre à jour ensemble la configuration du service
et son routage ou son montage de volume.

### Activer le dashboard Docker

1. Pour l’administration de l’instance, l’application doit appartenir à une **Team Discord**. Tous les membres ayant accepté l’invitation obtiennent cet accès ; une invitation en attente ne suffit pas. Aucun filtrage supplémentaire du rôle Team, ID administrateur ou secret d’enrôlement. Les dashboards membre et officier ne nécessitent pas d’appartenir à la Team.
2. Enregistrez `https://stats.example.org/auth/callback` comme redirection OAuth2 de cette application. Les scopes utilisateurs sont `identify`, `guilds`, `guilds.members.read` : ils sont distincts des intents Gateway.
3. Lancez `./init-secrets.sh` dans `deploy/` : il crée les fichiers vides du token du bot et du secret OAuth2, à côté des secrets PostgreSQL générés. Collez le **vrai secret OAuth2** de la même application dans `secrets/discord_client_secret`. Il est distinct du token du bot et de la clé publique ; ces deux credentials sont fournis par Discord. Les valeurs existantes sont conservées lors des relances.
4. Ajoutez `DASHBOARD_HOST=stats.example.org` dans `deploy/.env`. Configurez ce domaine Cloudflare comme `PICKET_HOST`. Tout est intégré au `compose.yml` principal ; aucun override ni seconde application n'est nécessaire. Laissez le domaine absent et le fichier OAuth vide pour garder le dashboard désactivé.
5. Déployez avec le script de rollout habituel : il met à jour `picket` et `picket-stats` séparément après les migrations. Traefik envoie le dashboard vers `picket-stats:8082` et les interactions vers `picket:8080`. Chaque service a son endpoint de santé interne et son arrêt progressif.

### Lancer hors Compose

Pour un lancement Node.js manuel, configurez directement `DASHBOARD_URL` au lieu de `DASHBOARD_HOST` et
fournissez au processus HTTP les valeurs existantes `DISCORD_APPLICATION_ID`, `DISCORD_BOT_TOKEN` / `_FILE`
et `DATABASE_URL` / `_FILE`. `DISCORD_CLIENT_SECRET` / `_FILE` est obligatoire lorsque l’URL est définie.
Le processus HTTP ne demande ni `DISCORD_PUBLIC_KEY` ni les `ROLES` du bot.

| Variable | Défaut du processus | Rôle |
| --- | --- | --- |
| `DASHBOARD_URL` | absent | Origine HTTPS publique sans chemin ; hors production, HTTP est aussi autorisé sur `localhost` ou `127.0.0.1`. |
| `DASHBOARD_PORT` | `8082` | Port d’écoute HTTP du dashboard. |
| `STATS_BUFFER_PATH` | `./data/voice-buffer` | Dossier privé, persistant et partagé en écriture avec le bot. |

Le développement local réutilise `.env.example`, `.env.dev` et `compose.dev.yml` à la racine. Utilisez
`pnpm stats:dev` pour des données fictives, `pnpm stats:dev:live` pour PostgreSQL local avec une identité simulée,
ou `pnpm stats:dev:oauth` pour une vraie connexion Discord. Consultez la [configuration de développement](https://github.com/NapoSky/picket/blob/main/SELF_HOSTING.md#develop-and-test-the-stats-dashboard)
pour les commandes, credentials et ports. Les horaires restent configurés sur le bot lancé séparément.
Le lancement admin simulé prépare son instantané une fois au démarrage ; les rafraîchissements planifiés suivants nécessitent le job-runner du bot.

### Fonctionnement, rafraîchissement et rétention

Cookies de session opaques, Secure/HttpOnly/SameSite=Lax en HTTPS. État OAuth à usage unique, valable dix minutes ; tokens chiffrés et sessions expirent sous huit heures. Les mutations POST exigent une validation CSRF de même origine. Aucun token OAuth n’est transmis au JavaScript du navigateur. Une rotation du secret client invalide les sessions chiffrées existantes ; reconnectez-vous.

Les quotas HTTP sont propres à chaque processus du dashboard : plafond général de 900 requêtes/minute par IP,
90 requêtes d'authentification/minute par IP, 90 tentatives de session invalide/minute par IP et 90 requêtes
authentifiées/minute par compte vérifié. Un cookie invalide ne crée pas d'identité de quota ; une nouvelle session
ne réinitialise pas le quota du compte. Les compteurs séparés préservent les utilisateurs authentifiés derrière une
IP ayant envoyé des cookies invalides. Les réponses indiquent `Retry-After`. Les compteurs ont une taille bornée et
évincent d'anciennes entrées à saturation sans bloquer tous les utilisateurs. Un quota strict pour l'ensemble des
réplicas relève du proxy de confiance ; les quotas applicatifs ne sont pas partagés entre réplicas. Ils ne nécessitent
aucune vérification Discord supplémentaire.

En production, le dashboard tourne dans **son propre processus Node.js et conteneur** (`apps/stats`), avec sa boucle événementielle et sa mémoire. Il ne démarre ni shard Gateway, ni collecteur vocal, ni job de maintenance. La collecte reste dans `picket` ; PostgreSQL et le volume privé du tampon vocal sont partagés. Le service HTTP doit pouvoir écrire dans ce volume pour les marqueurs de confidentialité et l’effacement des faits en attente. Sans domaine de dashboard, il lance uniquement sa santé interne, sans pool SQL ni écoute HTTP publique. Le secret OAuth est monté uniquement dans `picket-stats`.

Comptez **réplicas bot × (`DATABASE_POOL_MAX` + `DATABASE_LOCK_POOL_MAX`) + réplicas stats × `DASHBOARD_POOL_MAX`**, puis CLI, sauvegardes et administration. Un bot et un service HTTP activé utilisent par défaut 10 + 2 + 2 connexions. Les appels authentifiés avec le token du bot partagent le budget Discord PostgreSQL ; le dashboard borne aussi son débit local à 5 RPS. Les rapports utilisent les segments précis indexés et la RLS transactionnelle ; aucun Superset, Grafana, ClickHouse, Redis ou service de métadonnées BI. Les vues membre et officier calculent les totaux horaires et journaliers à la lecture. Le rapport admin global et ses exports utilisent des vues matérialisées PostgreSQL privées, reconstruites par défaut à minuit et midi. L’interface affiche la date de l’instantané ; les personnes en vocal correspondent à cette date. `STATS_ADMIN_REFRESH_CRON` et `TZ` règlent le calendrier. Le job existant avec bail gère les rafraîchissements, le rattrapage après panne et les tentatives suivantes ; le service HTTP ne rafraîchit jamais une vue. La première alimentation utilise `REFRESH` ; les suivantes utilisent `CONCURRENTLY` et publient les vues atomiquement. Un rafraîchissement peut occuper une connexion du pool principal pendant au maximum dix minutes ; mesurez et surveillez la charge réelle.

La lecture borne tout l’historique à 60 jours. Le job avec bail nettoie les lignes expirées par lots bornés, environ toutes les deux minutes ; un gros retard ou une panne peut retarder l’effacement physique. Le tampon purge les événements expirés pendant sa maintenance même si le rejeu SQL échoue. Surveillez les jobs et rétablissez les pannes rapidement. PostgreSQL reste nécessaire aux baux de shards ; le tampon ne garantit pas une collecte continue pendant une panne de la base.

L’effacement et la purge d’une guilde invalident l’instantané global dans la même transaction. Pendant sa reconstruction, rapports et exports admin sont temporairement indisponibles : aucune contribution obsolète n’est affichée. Les vues guilde et personnelles restent disponibles. Le worker vérifie les invalidations chaque minute et rafraîchit hors calendrier normal. La passe quotidienne de rétention invalide également l’instantané. Toutes les lectures appliquent les 60 jours glissants actuels, même sur un instantané plus ancien ; le nettoyage physique des agrégats suit la fin du rafraîchissement.

**Les sauvegardes excluent l’historique statistique, les données des vues matérialisées et les données OAuth/session**, tout en gardant schéma, réglages et préférences de confidentialité. Elles ne prolongent ainsi pas la rétention statistique et ne restaurent pas les activités effacées. La perte du volume de base implique la perte de cet historique. Snapshots externes, exports téléchargés et sauvegardes de l’opérateur doivent suivre la même politique : l’application ne peut pas purger les copies qu’elle ne gère pas.
