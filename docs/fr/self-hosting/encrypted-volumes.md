# Volumes PICKET chiffrés

Le chiffrement reste facultatif pour le self-hosting. Il protège les volumes de données nommés du projet Compose
dans un fichier LUKS ordinaire. Il ne chiffre aucun disque, ne déplace pas le Docker data-root et ne configure pas
les autres projets. Les logs de l'hôte et les secrets montés depuis le déploiement restent hors de ce périmètre.

## Emplacements et clés {#emplacements-et-cles}

Les exemples utilisent le compte `picket-deploy`, le projet `picket` et `/opt/picket/deploy`.
Conserver le même nom de projet et les mêmes chemins absolus pendant la migration ou la reprise.

| Emplacement | Propriétaire / mode | Usage |
| --- | --- | --- |
| `/opt/picket/deploy/` | Compte de déploiement | Scripts versionnés, `.env`, `secrets/` et `compose.encrypted.yml` généré |
| `/opt/picket/encrypted-volumes/` | root / `700` | Fichier de stockage `picket.luks`, root / `600` |
| `/etc/picket/picket/` | root / `700` | État privé et matériel de déverrouillage, hors synchronisation du déploiement |
| `/etc/picket/picket/volume.key` | root / `600` | Clé de déverrouillage automatique, conservée sur le serveur |
| `/etc/picket/picket/luks-header.backup` | root / `600` | Copie de récupération de l'en-tête LUKS, sans les données des volumes |
| `/etc/picket/picket/volumes.json` | root / `600` | Chemins, identité du stockage et état de migration |
| `/etc/picket/picket/volume-guard` | root / `755` | Exécutable monté en lecture seule dans les conteneurs protégés |
| `/etc/systemd/system/picket-volumes-picket.service` | root / `644` | Déverrouille le stockage et reprend les conteneurs existants |
| `/run/picket-volumes/picket/` | Géré par le helper | Montage déchiffré temporaire ; ne pas le copier comme une sauvegarde chiffrée |

`secrets/backup_identity` est une autre clé : elle déchiffre les archives SQL produites avec `age`, pas LUKS.
Inversement, `volume.key` ne déchiffre pas les archives SQL. Conserver des copies de récupération des clés hors
du serveur. Une clé et un en-tête seuls ne permettent pas de récupérer un fichier `.luks` perdu.

Le dossier privé est hors de `deploy/` pour que les synchronisations et corrections ordinaires des propriétaires
ne modifient pas ses fichiers. Après copie des scripts, limiter les corrections à `deploy/` :

```sh
chown -R picket-deploy:picket-deploy /opt/picket/deploy
```

Ne pas changer récursivement les propriétaires de tout `/opt/picket` : le fichier chiffré voisin doit rester root.

## 1. Préparer une installation existante

Terminer d'abord la [migration de version](./migration), PostgreSQL 19 compris, avec un déploiement ordinaire réussi.
Le helper migre une installation **déjà en service** : exactement une réplique stable du bot, une base démarrée et
le schéma Stats existant. Une installation neuve doit donc terminer son premier déploiement avant cette procédure.

Suspendre les déploiements automatiques pendant la maintenance. Copier tout `deploy/`, y compris `volume-guard/`
et `backup/`, en préservant `.env`, `secrets/` et l'éventuel `compose.encrypted.yml` généré. Conserver le compte de
déploiement pour les rollouts et sauvegardes ; utiliser une session administrateur/root distincte pour le stockage.
Le compte de déploiement n'a pas besoin de droits sudo.

Outils requis sur l'hôte : Python 3, cryptsetup, e2fsprogs, rsync, systemd et util-linux (`findmnt`, `lsblk`, `losetup`,
`mount`). La première préparation compile le garde avec Docker ; Go n'est pas nécessaire sur l'hôte. PICKET n'installe
aucun paquet système automatiquement. Prévoir la place du nouveau fichier **et** des volumes originaux conservés.
La capacité par défaut est d'au moins 16 Gio et augmente selon l'usage existant ; `init --size-gib <n>` permet de
choisir une capacité supérieure.

Avec le compte de déploiement :

```sh
cd /opt/picket/deploy
python3 ./encrypted-volumes.py plan
docker compose ps
./backup.sh pre-migration
```

Vérifier que les noms planifiés correspondent à l'installation réelle. La sauvegarde SQL sert de recours pour la
configuration ; elle exclut l'historique Stats. La migration des volumes conserve le contenu complet et ses dates.

## 2. Préparer sans arrêter PICKET

Dans une session administrateur/root (`sudo -i` depuis un administrateur autorisé, si nécessaire) :

```sh
cd /opt/picket/deploy
python3 ./encrypted-volumes.py init
python3 ./encrypted-volumes.py status
```

Attendre `Prepared …` et l'état `prepared`. Sauvegarder dans le coffre les fichiers de clé et d'en-tête indiqués.
Ne pas relancer `init` sur une préparation ou un stockage récupéré : ce n'est pas une commande de déverrouillage.

## 3. Basculer pendant la maintenance

Toujours en root :

```sh
python3 ./encrypted-volumes.py migrate
```

Le helper prend une nouvelle sauvegarde vérifiée avec l'UID/GID du déploiement, arrête les services PICKET,
copie les volumes à froid et contrôle les sommes rsync. Il crée et inspecte explicitement chaque cible bind ;
un volume ordinaire existant avec le même nom est refusé. Les nombres et empreintes SQL doivent correspondre avant
la reprise des écritures. L'image applicative en service est conservée. Les sources restent présentes à cette étape.

Après réussite :

```sh
python3 ./encrypted-volumes.py status
docker compose ps
python3 ./security-check.py --require
```

L'état doit être `migrated`. Contrôler **l'historique réel dans Stats**, Discord et le monitoring. Le contrôle strict
voit encore les sources en clair conservées et peut les signaler jusqu'à la finalisation ; cela ne justifie pas
de supprimer un volume non identifié. Inspecter une cible douteuse, en remplaçant `NOM_DU_VOLUME` :

```sh
docker volume inspect NOM_DU_VOLUME --format '{{.Name}} {{json .Options}}'
```

Un préfixe `picket_enc_` ne prouve pas le chiffrement. Conserver sources et destinations si un contrôle échoue.

## 4. Retirer les originaux et imposer les contrôles

Après validation fonctionnelle, retirer uniquement les anciens conteneurs/volumes de récupération identifiés ;
Docker refuse un volume référencé, même par un conteneur arrêté. Ne pas utiliser de prune global.
Puis, en root :

```sh
python3 ./encrypted-volumes.py finalize
python3 ./encrypted-volumes.py status
systemctl is-enabled picket-volumes-picket.service
systemctl is-active picket-volumes-picket.service
runuser -u picket-deploy -- python3 ./security-check.py --require
```

Résultats attendus : `finalized`, `enabled`, `active` et un contrôle réussi de chaque volume configuré. La finalisation
vérifie les options réelles des cibles et toutes les références des sources **avant** leur suppression, puis active
le contrôle strict des déploiements. En cas d'arrêt, inspecter l'état et l'inventaire ; ne pas supposer l'opération finie.

Réactiver les déploiements automatiques et vérifier un rollout ordinaire. Le contrôle doit passer, les gardes être
actualisés et PostgreSQL rester en service. Préserver l'override généré et les deux marqueurs présents dans `secrets/`.

## Redémarrage et reprise

Après un redémarrage ordinaire de l'hôte, le service systemd déverrouille le stockage et reprend les conteneurs
existants enregistrés. `resume` ne recrée pas des conteneurs supprimés et ne restaure pas un hôte perdu.
La [reprise après sinistre](./disaster_recovery) donne les fichiers nécessaires et l'ordre de reconstruction.

```sh
python3 ./encrypted-volumes.py status
python3 ./encrypted-volumes.py unlock
python3 ./encrypted-volumes.py resume
```

Avant la reprise des écritures, un échec tente de rétablir les sources et leur configuration. Après la reprise,
préserver la destination chiffrée : elle peut contenir des données plus récentes. Les états `needs_attention` et
`copy_failed` demandent une inspection, pas un nouvel `init` ni une répétition aveugle de `migrate`.
