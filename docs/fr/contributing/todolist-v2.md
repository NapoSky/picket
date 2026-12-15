# Déploiement des todolists V2 et retrait des anciens embeds

## Déploiement

Toutes les nouvelles todolists utilisent directement Components V2, avec ou sans image. La modale existante
propose toujours les deux images facultatives. Il n'y a pas de variable d'environnement ni d'étape d'activation.
Le nom et les options de commande restent identiques : cette évolution de modale ne demande pas de redéployer
les commandes Discord.

Le déploiement suit la rotation habituelle. Pendant cette rotation, un ancien réplica peut brièvement refuser un
clic sur une liste V2 publiée par un nouveau réplica ; ce risque transitoire est accepté. Une fois la rotation
terminée, tous les réplicas comprennent les deux formats. Les anciens formulaires déjà ouverts sont également
acceptés et créent des listes V2 sur la nouvelle version.

Après la première liste V2, une version de repli doit conserver son lecteur V2. Un retour à un binaire antérieur
à cette évolution rendrait les nouvelles listes inutilisables. Aucun réglage ne réactive les créations V1.

## Fonctionnement

Les images sont récupérées depuis les uploads Discord, contrôlées puis jointes aux messages publiés. Les clics
conservent leurs identifiants de pièces jointes ; ils ne téléchargent ni ne renvoient les images. Leur contenu
et celui des tâches restent dans Discord, sans nouvelle table ni migration de base de données.
Discord expose les uploads des galeries via `media.attachment_id`, souvent avec un tableau `attachments` vide
sur le message. Le lecteur V2 récupère ces identifiants et noms de fichiers pour les conserver à chaque édition.
Ce code reste nécessaire après le retrait de V1.

Les pages conservent 25 boutons au maximum ; 70 tâches courtes donnent 25 / 25 / 20. Les images restent sur le
premier et le dernier message, avant les boutons, et disparaissent avec eux sans se déplacer. Une très longue
note peut produire une suite sans boutons, liée à une page de tâches et supprimée avec elle. Le lien persiste
dans les identifiants des boutons pour survivre aux redémarrages. Si une suppression échoue, le bouton de la
page reste disponible pour réessayer.

## Retrait prévu de V1

La date butoir proposée est le **1er janvier 2027**, à confirmer et annoncer avant le retrait. Le retrait sera une
modification explicite ultérieure ; ce code ne désactive pas silencieusement les anciens messages à une date
fixe. Les anciens boutons devront alors indiquer qu'il faut recréer la liste, avec une réponse traduite ; les
messages resteront visibles.

Le code temporaire porte des commentaires `TEMPORARY V1`. La lecture et l'édition des anciens
embeds sont regroupées dans `packages/todolist/src/application/legacy-page.ts`. Les appels de compatibilité
dans `tick-todolist-item.ts` sont également repérés. La construction de messages historiques est réservée
à `packages/todolist/tests/legacy-fixture.ts`, pour les tests ; les créations en production utilisent toujours V2.

**Conservez le protocole de boutons `td:1`**, utilisé aussi par V2 : son numéro ne désigne pas le format du message.
Conservez aussi le parseur, les quantités, catégories, verrous, pièces jointes, suites de notes et contrôles
d'accès. Le transport des embeds sert également aux timers et aux autres fonctionnalités ; il ne fait pas partie
du code V1 à supprimer.

Le [plan technique anglais](../../contributing/todolist-v2) détaille les fichiers et les tests à conserver.
Tous les cas de compatibilité portent `TEMPORARY V1` dans leur nom de test ou de groupe ; les parcours V2
utilisent leur propre identifiant de modale. Le plan anglais contient l'inventaire précis des cas à remplacer,
y compris les listes historiques de 25 et 70 tâches et les anciens formulaires ouverts.
Lors du retrait, remplacez les attentes propres aux anciens embeds par la réponse d'expiration ; gardez les tests
V2 et les contrôles partagés. Avant déploiement, vérifiez également le rendu et les fichiers sur Discord desktop
et mobile : les tests HTTP simulés ne prouvent pas ce rendu.
