# Politique de sécurité

## Signaler une vulnérabilité

Merci de ne pas ouvrir d'issue publique. Signalez toute vulnérabilité par
un message privé au mainteneur via GitHub (@6ksyktk4fg-debug). Délai de
réponse visé : 7 jours.

## Périmètre

- Authentification par cookie signé HMAC (clé statique) — ne pas exposer sans HTTPS.
- Aucune donnée vidéo ne quitte le navigateur ; seules des métriques JSON sont envoyées.
- Les secrets (`VISION_ACCESS_KEY`, `VISION_SESSION_SECRET`) ne doivent jamais être
  commités : utilisez `.env` (ignoré par git) et `.env.example` comme gabarit.
