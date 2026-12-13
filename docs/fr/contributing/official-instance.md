# Exploitation de l’instance officielle

Cette page s’adresse aux mainteneurs de l’instance officielle du dépôt `NapoSky/picket`. Elle ne constitue pas un prérequis pour héberger sa propre instance. Le self-hosting utilise les [commandes Docker Compose et le rollout manuel](../self-hosting/install). Un compte GitHub, un fork et un environnement GitHub `production` ne sont pas nécessaires.

Les exemples ci-dessous utilisent le compte et le chemin de l’instance officielle : `picket-deploy` et `/opt/picket/deploy`.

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

## Budget de connexions PostgreSQL

Pour l’instance officielle, définir ces valeurs dans `/opt/picket/deploy/.env` lors du déploiement d’une image prenant en charge `DATABASE_LOCK_POOL_MAX` :

```dotenv
DATABASE_POOL_MAX=10
DATABASE_LOCK_POOL_MAX=10
DASHBOARD_POOL_MAX=2
```

Cela prévoit au maximum 22 connexions applicatives pour un bot et un processus Stats, ou 44 si les deux services ont chacun deux réplicas simultanés. Garder une marge pour le monitoring, le CLI, les sauvegardes et l’administration, et refaire le calcul avant d’ajouter des réplicas. Les instances auto-hébergées conservent le pool de verrous par défaut de 2. Augmenter le pool ne change pas les limites Discord et ne permet pas de modifier un même message en parallèle.


## Maintenance et releases

Avant une migration d’infrastructure, suspendre Deploy puis ne le réactiver qu’après les contrôles fonctionnels décrits dans le [guide de migration](../self-hosting/migration).

```sh
gh workflow disable deploy.yml --repo NapoSky/picket
# Après validation
gh workflow enable deploy.yml --repo NapoSky/picket
```

Le fichier joint `image-reference.txt` de la release 2.0.0 est un simple relevé texte de la référence Docker testée, au format `ghcr.io/…@sha256:…`. Il a été ajouté lors de la publication ; ce n’est ni un fichier de configuration, ni un fichier créé par Docker. Les guides self-hosting donnent directement cette référence et ne demandent pas ce fichier.
