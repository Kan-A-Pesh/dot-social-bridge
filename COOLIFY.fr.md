# WhatsApp pour Dot sur Coolify

Par défaut, seul le propriétaire vérifié peut déclencher une réponse, dans son privé ou en mentionnant le bot dans un groupe. L’administrateur peut aussi [ouvrir un groupe à ses membres, le désactiver ou autoriser un autre privé](docs/dot-groupes.fr.md). Sans OWNER_LID, aucun envoi n’est permis.

## Vérification avant publication

Depuis la racine du fork, utiliser Node 24 ou supérieur et Python 3, puis exécuter les commandes suivantes.

```sh
npm ci --ignore-scripts
npm test
sh check-dot.sh
```

Le contrôle Docker utilise un réseau isolé, des valeurs fictives et un volume temporaire. Il vérifie la découverte OAuth, le refus des requêtes MCP anonymes, le redémarrage et la conservation des données. Il ne valide ni une session WhatsApp réelle ni les permissions du compte Dot.

## Configuration du serveur

Après revue et accord de déploiement, créer une application Docker Compose dans Coolify avec le fichier compose.yaml. Utiliser une seule instance et le proxy HTTPS de Coolify vers le service dot sur le port interne 4391. Vérifier le DNS et le certificat du domaine dédié. Ne pas utiliser le domaine du panneau d’administration. Ne pas publier le port directement sur Internet.

En mode conteneur, seuls les transports et événements WhatsApp sont activés. Les éventuels contrôles Instagram ou Facebook de la console commune sont inactifs.

Définir les variables dans Coolify au démarrage uniquement, sans les enregistrer dans Git.

- TRUSTED_PROXY désigne le proxy Coolify sur le réseau Docker, par défaut `coolify-proxy`. Vérifier que ce nom résout uniquement vers le proxy ou préciser son IPv4 interne. Le service résout cette adresse au démarrage et doit être redémarré si elle change. Seule la dernière adresse de X-Forwarded-For ajoutée par ce proxy sert aux quotas. Si un CDN précède Coolify, le quota peut être commun aux visiteurs d’un même relais CDN. Ne jamais autoriser les en-têtes transmis par des clients directs.
- PUBLIC_URL contient l’origine HTTPS dédiée sans chemin.
- ADMIN_TOKEN contient un secret aléatoire unique de 32 caractères minimum, conservé dans un gestionnaire de mots de passe. Autre possibilité, monter un fichier privé lisible par l’utilisateur node (mode 0600 ou 0400) et définir ADMIN_TOKEN_FILE avec son chemin dans le conteneur. Le fichier est prioritaire.
- AI_GATEWAY_API_KEY est facultative et active la compréhension des vocaux. Créer la clé dans Vercel, AI Gateway, API Keys, de préférence avec une limite de dépense. Le compte doit être Pro payant ou avoir des crédits AI Gateway achetés. Le modèle MAI-Transcribe 2.5 de Microsoft reçoit uniquement les vocaux privés du propriétaire et ceux [visés par une mention autorisée](docs/dot-groupes.fr.md#vocaux), limités à 10 minutes et 5 Mio. Seuls les vocaux enregistrés dans WhatsApp (Ogg Opus) sont acceptés, leur durée est mesurée avant l’envoi. Chaque demande exige que l’audio ne soit ni conservé ni utilisé pour entraîner un modèle, sinon elle échoue. Le traitement en Europe n’est pas garanti. Un échec est signalé dans les journaux sans contenu ni clé. Le texte reste dans le volume privé, comme les autres messages. Sans clé, les vocaux ne sont pas transcrits. Une installation qui utilisait ASSEMBLYAI_API_KEY doit définir AI_GATEWAY_API_KEY avant le redéploiement, puis supprimer l’ancienne variable.
- OWNER_LID reste vide avant vérification. Le démarrage réécrit owner-identities.json depuis cette variable. La vider et redémarrer retire le propriétaire. Les autorisations par conversation restent dans le volume. Désactiver les accès existants avant de changer de propriétaire.

Conserver le volume dot-data monté sur /data. Il contient des messages, des médias, des autorisations et des données de connexion sensibles. Réserver son accès aux administrateurs et chiffrer ses sauvegardes. Une réponse positive de /healthz indique que le serveur répond, sans garantir que WhatsApp est connecté.

## Association et essai

1. Sur /admin en HTTPS, saisir le secret puis scanner le QR depuis les appareils connectés du compte WhatsApp dédié au bot. Baileys est non officiel et le compte peut être restreint. Réserver ce numéro à cet usage. Après configuration, les lectures concernent le privé du propriétaire et le contexte d’une demande autorisée dans sa conversation.
2. Sur le compte ChatGPT concerné, vérifier que les événements MCP sont disponibles, connecter PUBLIC_URL suivi de /mcp avec OAuth et vérifier la présence de whatsapp.message_received.
3. Depuis le téléphone de la propriétaire, envoyer un message unique au bot. Vérifier avec elle son contenu et son heure. Retrouver le message via whatsapp_list_chats et whatsapp_get_messages. Vérifier fromMe=false et chatId identique à senderId au format chiffres@lid. Ne jamais déduire cet identifiant du numéro de téléphone.
4. Si cet identifiant figure déjà parmi les utilisateurs de la console, retirer d’abord ce profil de la liste des non-propriétaires. Un conflit bloque le démarrage pour éviter une politique invalide. Mettre cet identifiant dans OWNER_LID et redémarrer le service. Pour la tâche privée du propriétaire, limiter l’abonnement whatsapp.message_received à ce seul chatId dans chatIds. Suivre uniquement la [règle 1](docs/dot-prompts.en.md#rule-1-verified-owner-direct-messages) et fixer la date de début à l’instant de l’activation pour éviter le traitement de l’historique. Demander à Dot de ne répondre que si fromMe=false, senderRole=owner et replyAllowed=true, dans le chat d’origine. Conserver les demandes de confirmation de la plateforme.
5. Avec son accord, vérifier un texte, une image et un document sans données sensibles, puis vérifier que le bot ne répond pas à un autre compte. Aucun appel n’est prévu.

Pour arrêter le service, le stopper dans Coolify. Pour révoquer les accès, déconnecter l’appareil dans WhatsApp et retirer le connecteur dans ChatGPT. Ne pas supprimer le volume lors d’une mise à jour.


## Changement de propriétaire et retour en arrière

- **Changement de propriétaire** — Ne pas vider `OWNER_LID` sur un volume déjà utilisé. Sans propriétaire ni règle active, le mode d’association permet à nouveau au connecteur de lire les privés conservés. Révoquer les anciens accès OAuth et tâches, désactiver les règles puis remplacer directement la valeur par un identifiant vérifié. Pour refaire l’association depuis zéro, utiliser un volume vierge et conserver l’ancien hors ligne.
- **Retour à la version précédente** — Avant toute mise à jour, sauvegarder le volume. Une version antérieure ne comprend pas les réglages de groupe « propriétaire seulement » et « désactivé » et refuse alors toute réponse. Remettre le fichier `access-policy.json` sauvegardé avant la mise à jour, avec le service arrêté. Si l’ancienne version ne connaît aucun réglage par conversation, la clé `conversations` doit en être absente. Suspendre les tâches Dot correspondantes.
