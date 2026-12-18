# WhatsApp pour Dot sur Coolify

Utiliser le fork avec sa configuration Docker et les modifications de bridge.mjs et server.mjs. Dans le conteneur, seuls les messages directs du propriétaire vérifié déclenchent de nouveaux événements. Les envois WhatsApp manuels et automatiques sont limités à ce destinataire. Sans OWNER_LID, les envois sont bloqués. Les outils de lecture restent accessibles pour identifier le propriétaire.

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
- OWNER_LID reste vide avant vérification. Le démarrage réécrit owner-identities.json depuis cette variable. La vider et redémarrer retire le propriétaire. Les réponses aux groupes sont désactivées dans cette configuration.

Conserver le volume dot-data monté sur /data. Il contient des messages, des médias, des autorisations et des données de connexion sensibles. Réserver son accès aux administrateurs et chiffrer ses sauvegardes. Une réponse positive de /healthz indique que le serveur répond, sans garantir que WhatsApp est connecté.

## Association et essai

1. Sur /admin en HTTPS, saisir le secret puis scanner le QR depuis les appareils connectés du compte WhatsApp dédié au bot. Baileys est non officiel et le compte peut être restreint. Réserver ce numéro à cet usage, car les outils de lecture peuvent consulter ses conversations.
2. Sur le compte ChatGPT concerné, vérifier que les événements MCP sont disponibles, connecter PUBLIC_URL suivi de /mcp avec OAuth et vérifier la présence de whatsapp.message_received.
3. Depuis le téléphone de la propriétaire, envoyer un message unique au bot. Vérifier avec elle son contenu et son heure. Retrouver le message via whatsapp_list_chats et whatsapp_get_messages. Vérifier fromMe=false et chatId identique à senderId au format chiffres@lid. Ne jamais déduire cet identifiant du numéro de téléphone.
4. Si cet identifiant figure déjà parmi les utilisateurs de la console, retirer d’abord ce profil de la liste des non-propriétaires. Un conflit bloque le démarrage pour éviter une politique invalide. Mettre cet identifiant dans OWNER_LID et redémarrer le service. Limiter l’abonnement whatsapp.message_received à ce seul chatId dans chatIds. Suivre uniquement la [règle 1](docs/dot-prompts.en.md#rule-1-verified-owner-direct-messages) et fixer la date de début à l’instant de l’activation pour éviter le traitement de l’historique. Demander à Dot de ne répondre que si fromMe=false, senderRole=owner et replyAllowed=true, dans le chat d’origine. Conserver les demandes de confirmation de la plateforme.
5. Avec son accord, vérifier un texte, une image et un document sans données sensibles, puis vérifier que le bot ne répond pas à un autre compte. Aucun appel n’est prévu.

Pour arrêter le service, le stopper dans Coolify. Pour révoquer les accès, déconnecter l’appareil dans WhatsApp et retirer le connecteur dans ChatGPT. Ne pas supprimer le volume lors d’une mise à jour.
