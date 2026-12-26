# Configurer Dot pour un groupe WhatsApp

Ces réglages concernent le service Coolify avec `DOT_CONTAINER=1`. Le propriétaire doit être configuré et WhatsApp connecté.

## Choisir qui peut solliciter Dot

Ajouter le numéro de Dot au groupe suffit. Dès la première mention, il répond à son propriétaire. Une mention directe est toujours obligatoire : `@tous`, une citation seule ou un message ordinaire ne déclenchent rien.

Le réglage se change dans `/admin` sur le domaine HTTPS du connecteur, sous **Groupes et conversations privées → Groupes**. Le groupe y apparaît dès que WhatsApp le signale ou au premier message reçu. Saisir le mot de passe administrateur du service (`ADMIN_TOKEN` ou le contenu de `ADMIN_TOKEN_FILE` si configuré), ne jamais le copier dans Dot ni WhatsApp.

| Réglage | Qui peut mentionner Dot |
| --- | --- |
| Propriétaire seulement (par défaut) | Le propriétaire vérifié |
| Tous les membres | Toute personne ou tout autre bot présent dans le groupe, futurs membres compris. Aucune liste à tenir |
| Membres choisis | Uniquement les participants cochés à la main |
| Ouvert | Toute personne ou tout autre bot présent dans le groupe, avec accès complet : voir ci-dessous |
| Désactivé | Personne. Dot ne lit plus et n’écrit plus dans ce groupe |

Dot reprend le pseudo affiché pour s’adresser à la personne. Ce pseudo ne donne aucun droit : la présence dans le groupe est vérifiée auprès de WhatsApp avant chaque réponse. Pour **Membres choisis**, les participants proposés viennent des messages conservés, une personne silencieuse peut donc manquer.

Quand une mention autorisée est transmise à Dot, le groupe voit « écrit… » jusqu’à la réponse, deux minutes au plus. Si Dot choisit de se taire, ce statut disparaît au bout de ces deux minutes.

Chaque changement de réglage invalide les demandes encore en attente. Un message déjà transmis ne peut pas être rappelé. Informer les membres que leurs messages peuvent servir de contexte, même sans mention.

## Ouvrir complètement un groupe

Avec **Ouvert**, Dot traite la demande de chaque membre comme celle de son propriétaire. Il peut utiliser sa mémoire, lire les comptes reliés et agir dessus, puis répond directement dans le groupe. `whatsapp_ask_owner` y est refusé.

N’importe quel membre, actuel ou futur, ou un autre bot peut donc obtenir une information privée ou déclencher une action. Un message piégé peut suffire. Choisir ce réglage seulement avec l’accord du propriétaire du Dot.

La mention, la présence dans le groupe, la limite d’envois et les confirmations de ChatGPT restent en place. La consigne exclut les mots de passe, les codes, les réglages d’accès et la modification des tâches de Dot. C’est une consigne, pas un blocage technique.

Le serveur signale ce réglage par `groupOpen=true` sur la demande. Revenir à un autre réglage prend effet tout de suite. Le faire aussi avant de réinstaller une version qui ne connaît pas **Ouvert**, sinon elle bloque toutes les réponses.

## Une seule tâche pour tous les groupes

Ouvrir **Règle à copier dans Dot** au-dessus de la liste des groupes et copier le texte dans Dot avec le connecteur WhatsApp déjà associé. La tâche utilise `whatsapp.message_received` avec `{"ownerGroups":true}`. Elle couvre aussi les futurs groupes. Supprimer les anciennes tâches propres à un groupe, sinon Dot est réveillé deux fois. Conserver la tâche privée du propriétaire à part. L’admin ne crée pas les tâches natives.

Après une mise à jour du connecteur, actualiser le plugin dans ChatGPT pour voir les nouveaux outils et `ownerGroups`.

## Lire et écrire dans un groupe depuis le privé

Dans son privé ou dans ChatGPT, le propriétaire peut demander à Dot de :

- lire les messages récents d’un groupe non désactivé (`whatsapp_group_recent`) ;
- y écrire et mentionner quelqu’un, dont un autre Dot (`whatsapp_group_send`). La mention utilise l’identifiant reçu ou le numéro de téléphone d’un membre présent. Le propriétaire et Dot doivent être dans le groupe.

Si le groupe et le message sont clairs, Dot envoie directement. Sinon il demande une précision.

Sauf dans un groupe **Ouvert**, où Dot répond directement, quand un membre pose une question dont la réponse manque ou dépend du privé, `whatsapp_ask_owner` transmet la question au propriétaire. Il peut écrire à son bot **/publier CODE Texte exact** dans les 30 minutes. Seul le texte après le code est publié, en réponse à la question. Ignorer la demande pour refuser. La question transmise ne contient que le texte de la demande, pas le contenu d’un vocal lié. Le code est à usage unique. Vérifier le groupe si rien n’apparaît.

## Deux Dot dans le même groupe

Chaque Dot garde son application, son domaine, son volume, son secret administrateur, son numéro WhatsApp et son propriétaire. Ne jamais partager un volume. Choisir **Tous les membres** dans les deux consoles pour qu’ils puissent se répondre, ou cocher l’autre Dot dans **Membres choisis**. Chacun peut lancer et relancer l’autre par une mention.

Pour éviter les boucles, chaque Dot est limité par groupe à six envois par minute et trente par heure, réponses comprises. Un texte identique est bloqué pendant une minute. Au-delà, l’envoi est refusé et Dot en reçoit la raison.

## Privés et contexte

Dans **Autres contacts privés**, autoriser individuellement un contact après réception de son premier message et installer sa règle dédiée. Cela ne lui donne aucun privilège du propriétaire. Les niveaux L2 à L5 seuls ne déclenchent aucune réponse. La pause générale reste prioritaire.

La tâche d’un contact utilise un seul `chatId`, celle des groupes `ownerGroups`. La règle proposée demande le message déclencheur et jusqu’à 19 messages antérieurs, puis peut remonter par pages avec `before` et le même `sourceMessageId`. L’historique de groupe comporte les messages reçus des observateurs et les réponses envoyées par le connecteur. Les échanges conservés avant activation peuvent servir de contexte mais ne déclenchent aucune réponse rétroactive. Les pièces jointes des nouveaux chats sont décrites par leurs métadonnées et légendes. Leur contenu n’est pas téléchargé par cette règle.

## Vocaux

Si `AI_GATEWAY_API_KEY` est définie, Dot peut comprendre un vocal du groupe dans deux cas.

- Répondre au vocal en mentionnant Dot, par exemple « @Dot fais-le stp ». Le vocal peut venir d’un autre membre.
- Envoyer un vocal puis mentionner Dot dans les cinq minutes, même avec d’autres messages entre les deux. Dot reçoit le dernier vocal de la personne qui le mentionne avec le contexte, et juge s’il concerne la demande. Pour viser un vocal précis, y répondre directement.

Dans l’historique, `voiceMessageId` désigne ce vocal. S’il est plus ancien que la page demandée, son contenu est fourni dans `voiceMessage` sur le message déclencheur. Le dernier message de la page reste donc utilisable avec `before`.

La personne qui mentionne Dot doit être autorisée. Dot suit la demande du vocal si elle vient de cette même personne. Le vocal d’un autre membre sert seulement de contexte. Aucun autre vocal du groupe n’est envoyé au service de transcription (Microsoft, par l’AI Gateway de Vercel). Informer les membres de ce traitement. Copier à nouveau la règle des groupes dans Dot après l’ajout de la clé.

Le connecteur conserve localement les messages pris en charge, y compris dans les chats désactivés. Il ne synchronise pas tout le passé WhatsApp. La limite par défaut est de sept jours et de 2 000 messages **au total**. Un groupe actif peut donc réduire l’historique disponible ailleurs. Les règles et les profils partagent une limite de 4 096 octets dans le fichier de permissions.

Le privé et les groupes passent par la même connexion OAuth. Le serveur vérifie qui parle, dans quel groupe et avec quel réglage. Il ne peut pas empêcher Dot d’utiliser sa mémoire : seules ses consignes lui demandent de ne rien publier de privé. Avec des données sensibles, laisser le groupe désactivé.

Si WhatsApp ne peut pas confirmer une mention ou la présence des membres, la file conserve la demande et réessaie pendant cinq minutes au maximum, dans la limite de validité de l’abonnement. Un refus confirmé annule la demande. Après une panne prolongée, mentionner à nouveau Dot une fois la connexion rétablie.
