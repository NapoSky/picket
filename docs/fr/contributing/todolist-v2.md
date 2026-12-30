# Cycle de vie V2 et retrait des anciennes todolists

## Déploiement de janvier

**Ne pas fusionner ni déployer ce retrait avant le 1er janvier 2027.** La date a été communiquée dans
[l'annonce officielle](https://discord.com/channels/1557268355386187827/1557271242040680519/1582208389809836123)
et dans [la demande d'origine](https://discord.com/channels/1557268355386187827/1581813300600115300/1582207791752290515).
Les membres ont été invités à terminer ou recréer leurs anciennes listes d'ici le 31 décembre 2026.

Le retrait prend effet au déploiement de cette version. Il n'y a ni expiration automatique à une date donnée,
ni variable d'environnement, ni migration de base de données. La production conserve sa compatibilité actuelle
jusqu'à ce déploiement. Pendant la rotation, un ancien réplica peut encore traiter un clic V1 : attendre la fin
de la rotation avant de vérifier la réponse de retrait.

Les nouvelles listes utilisent V2 et gardent les deux images facultatives. Les noms et options de commande ne
changent pas ; il n'est pas nécessaire de réenregistrer les commandes. Les formulaires V2 déjà ouverts restent
valides. L'ancien formulaire texte `td:1:create` expire sans publier de message.

## Anciens messages

Un clic sur un ancien embed reçoit une réponse privée traduite invitant à recréer la liste avec
`/todolist create`. Le contenu, les compteurs, les boutons et les messages historiques restent inchangés.
Le lecteur/éditeur `legacy-page.ts` et la constante de l'ancienne modale sont supprimés. Une détection minimale
du format reste nécessaire pour expliquer ce retrait ; elle ne permet aucune édition ou suppression V1.
Les messages V2 illisibles conservent leur erreur distincte.

**Conserver le protocole `td:1`**, utilisé par les boutons V2, les formulaires ouverts et les liens vers les suites
de notes. Son numéro ne désigne pas le format du message. Conserver aussi le parseur, les quantités, catégories,
fusions de doublons, verrous PostgreSQL, contrôles d'accès et transport générique des embeds utilisés par les timers.
Une version de repli doit toujours conserver le lecteur V2 et la rétention des pièces jointes de galerie.

## Images et suites de notes V2

Les pages gardent 25 boutons au maximum ; 70 tâches courtes donnent 25 / 25 / 20. Les images restent sur le premier
et le dernier message, au-dessus des contrôles, puis disparaissent avec eux sans se déplacer.

Discord expose souvent les fichiers des galeries via `media.attachment_id`, avec un tableau `attachments` vide.
Le lecteur V2 récupère ces identifiants et noms de fichiers pour les conserver à chaque édition, sans télécharger
ni renvoyer les images. Ce mécanisme reste nécessaire après le retrait V1.

Les très longues notes peuvent produire une suite sans boutons, liée à une page de tâches par les identifiants
de ses boutons. Les contrôles restent désactivés pendant l'installation des liens. La complétion supprime les
suites avant leur propriétaire ; une erreur permet de réessayer et une suite déjà supprimée est tolérée.
Ces liens survivent aux redémarrages. Le texte et les images restent dans Discord ; seuls les métadonnées et
journaux déjà prévus sont conservés en base.

## Tests à conserver

Les cas partagés de verrous, concurrence, quantités, erreurs, boutons obsolètes et complétion utilisent désormais
V2. Les fixtures V1 de 1, 25 et 70 tâches, avec texte long ou quantités/catégories, vérifient le refus sans mutation.
Les sept langues disposent de la réponse de retrait. Les anciens formulaires expirent sans publication.

Conserver tous les tests V2 : images, 25/70 tâches, catégories, quantités, concurrence, 4 000 caractères, suites de
notes, reprise après redémarrage, nettoyage après échec, permissions et audit. Les tests de galeries, dont
`read-panel.test.ts`, restent indispensables. La construction historique dans `legacy-fixture.ts` sert uniquement
à vérifier le refus des anciens messages.

Le [plan technique anglais](../../contributing/todolist-v2) donne l'inventaire des tests. Avant fusion en janvier,
vérifier l'annonce, les CI et le périmètre du diff. Après déploiement, vérifier qu'un ancien message reste intact
avec sa réponse de retrait et qu'une liste V2 illustrée continue de progresser et de se terminer normalement.
