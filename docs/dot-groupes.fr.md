# Configurer Dot pour un groupe WhatsApp

Ces réglages concernent le service Coolify avec `DOT_CONTAINER=1`. Le propriétaire doit être configuré et WhatsApp connecté. Il peut rester en dehors du groupe.

## Donner accès à deux personnes sur trois

1. Ouvrir `/admin` sur le domaine HTTPS du connecteur. Saisir le mot de passe administrateur du service (`ADMIN_TOKEN` ou le contenu de `ADMIN_TOKEN_FILE` si configuré). Ne jamais le copier dans Dot ni WhatsApp.
2. Ajouter le numéro de Dot au groupe. Informer les membres que leurs messages peuvent servir de contexte, même sans mention. Faire écrire un message à chacun, puis cliquer sur **Actualiser**. Les participants proposés viennent des messages conservés. Une personne silencieuse peut donc manquer.
3. Dans **Groupes et conversations privées → Groupes**, repérer le groupe par son identifiant. Choisir **Mention · membres sélectionnés**, vérifier les identifiants WhatsApp et cocher les deux personnes. Le nom affiché peut être choisi par l’expéditeur. Cliquer sur **Enregistrer** avant de passer à un autre groupe.
4. Ouvrir **Règle à copier dans Dot** sous ce groupe. Copier le texte dans Dot avec le connecteur WhatsApp déjà associé. Vérifier qu’il existe une seule tâche active pour ce groupe, sur l’événement `whatsapp.message_received` avec un seul identifiant dans `chatIds`. L’admin ne crée pas les tâches natives. Conserver la règle privée du propriétaire à part. Remplacer les anciens filtres multi-conversations ou `ownerGroups`, ignorés dans le conteneur.
5. Avec l’accord du groupe, vérifier que les deux membres obtiennent chacun une réponse en sélectionnant Dot dans la liste des mentions WhatsApp. Le troisième peut lire les réponses mais sa mention reste sans réponse. Vérifier aussi un message ordinaire, une citation seule et une mention collective. Aucun ne doit déclencher Dot.

**Mention · tous les membres** permet aussi aux futurs membres de solliciter Dot. **Désactivé** coupe les nouvelles réponses et invalide les demandes encore en attente. Un message déjà transmis ne peut pas être rappelé. Supprimer également la tâche dans Dot si le groupe est retiré définitivement.

## Privés et contexte

Dans **Autres contacts privés**, autoriser individuellement un contact après réception de son premier message et installer sa règle dédiée. Cela ne lui donne aucun privilège du propriétaire. Les niveaux L2 à L5 seuls ne déclenchent aucune réponse. La pause générale reste prioritaire.

Chaque tâche utilise un seul `chatId`. La règle proposée demande le message déclencheur et jusqu’à 19 messages antérieurs, puis peut remonter par pages avec `before` et le même `sourceMessageId`. L’historique de groupe comporte les messages reçus des observateurs et les réponses envoyées par le connecteur. Les échanges conservés avant activation peuvent servir de contexte mais ne déclenchent aucune réponse rétroactive. Les pièces jointes des nouveaux chats sont décrites par leurs métadonnées et légendes. Leur contenu n’est pas téléchargé par cette règle.

Le connecteur conserve localement les messages pris en charge, y compris dans les chats désactivés. Il ne synchronise pas tout le passé WhatsApp. La limite par défaut est de sept jours et de 2 000 messages **au total**. Un groupe actif peut donc réduire l’historique disponible ailleurs. Les règles et les profils partagent une limite de 4 096 octets dans le fichier de permissions.

Une tâche par conversation sépare les déclencheurs. Elle ne garantit pas une mémoire IA ou une session OAuth distincte. Le connecteur OAuth du propriétaire conserve ses droits de lecture du privé du propriétaire. Réserver son accès à un opérateur de confiance. Pour les groupes et les autres contacts, éviter toute mémoire personnelle et tout autre outil privé. Si Dot ne permet pas cette séparation et que les données sont sensibles, utiliser un environnement Dot dédié sans ces accès avant d’activer les groupes.

Si WhatsApp ne peut pas confirmer une mention ou la présence des membres, la file conserve la demande et réessaie pendant cinq minutes au maximum, dans la limite de validité de l’abonnement. Un refus confirmé annule la demande. Après une panne prolongée, mentionner à nouveau Dot une fois la connexion rétablie.
