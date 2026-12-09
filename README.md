# levasion-api

API du bar **L'Évasion** : menu, prise de commande depuis les tables (QR code), diffusion
temps réel vers les tablettes des serveurs, authentification des admins via Google (SSO).

- Node.js 24, Fastify 5, Socket.IO, SQLite (module natif `node:sqlite`, aucune dépendance native)
- Image Docker multi-arch (amd64/arm64) publiée sur `ghcr.io/<owner>/levasion-api` par GitHub Actions

## Démarrer en local

```bash
cp .env.example .env      # puis éditer (ALLOW_UNSIGNED_TABLES=1 pratique en dev)
npm install
npm run dev               # http://localhost:3000/api/menu
npm test
```

## Sécurité

| Sujet | Mécanisme |
|---|---|
| Un client ne peut pas commander pour une autre table | Chaque QR code contient `?k=<clé>` = HMAC(`TABLE_SIGNING_SECRET`, numéro de table). Sans la bonne clé → 403. |
| Prix falsifiés | Les prix sont recalculés côté serveur, le client n'envoie que des identifiants + quantités. |
| Spam de commandes | Limite de 10 commandes / minute / IP. |
| Accès tablette | Google Sign-In → l'API vérifie l'ID token (signature, audience `GOOGLE_CLIENT_IDS`, email vérifié) et que l'email est dans `ADMIN_EMAILS`, puis délivre une session de 12 h. |
| Suivi de commande client | Lien de suivi protégé par un jeton aléatoire propre à la commande. |

## Endpoints

| Méthode | Route | Accès | Rôle |
|---|---|---|---|
| GET | `/api/health` | public | Sonde de santé |
| GET | `/api/menu` | public | Menu (articles disponibles) |
| GET | `/api/tables/:table/check?k=` | public | Vérifie la validité d'un QR code |
| POST | `/api/orders` | public | `{ table, key, note?, lines: [{ itemId, qty, note? }] }` |
| GET | `/api/orders/:id?t=` | public (jeton) | Statut de la commande pour le client |
| POST | `/api/auth/google` | public | `{ idToken }` → `{ token, user }` |
| GET | `/api/admin/orders?status=new,preparing` | admin | Commandes |
| PATCH | `/api/admin/orders/:id` | admin | `{ status: new \| preparing \| served \| cancelled }` |
| GET | `/api/admin/menu` | admin | Menu complet (y compris indisponible) |
| POST | `/api/admin/menu/items` | admin | Ajouter un article |
| PATCH | `/api/admin/menu/items/:id` | admin | Modifier prix / nom / disponibilité |

Socket.IO (`/socket.io`, `auth: { token }`) : événements `order:new`, `order:updated`, `menu:updated`.

Le menu initial est chargé depuis `data/menu.seed.json` **uniquement si la base est vide**.

## Variables d'environnement

Voir [`.env.example`](.env.example).
