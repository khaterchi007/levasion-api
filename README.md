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
| Accès tablette | Google Sign-In → l'API vérifie l'ID token (signature, audience `GOOGLE_CLIENT_IDS`, email vérifié) et que l'email est dans la table `users`, puis délivre une session de 12 h. |
| Rôles | `staff` (serveur) : commandes + disponibilités. `admin` : en plus le back-office (carte, prix, équipe). Rôle relu en base à chaque requête : promotion / retrait effectifs immédiatement. Les emails de `ADMIN_EMAILS` sont admins à chaque démarrage et ne peuvent être ni rétrogradés ni supprimés. |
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
| GET | `/api/admin/orders?status=new,accepted,served` | staff | Commandes |
| PATCH | `/api/admin/orders/:id` | staff | `{ status: new \| accepted \| served \| paid \| cancelled }` |
| GET | `/api/admin/me` | staff | Utilisateur connecté + rôle |
| GET | `/api/admin/menu` | staff | Menu complet (y compris indisponible) |
| PATCH | `/api/admin/menu/items/:id` | staff : `available` seulement · admin : tout | `{ available?, name?, description?, priceCents? }` |
| POST | `/api/admin/menu/items` | admin | `{ categoryId, name, description?, priceCents }` |
| DELETE | `/api/admin/menu/items/:id` | admin | Supprimer un article (les commandes passées gardent nom et prix) |
| POST | `/api/admin/menu/categories` | admin | `{ name }` |
| PATCH | `/api/admin/menu/categories/:id` | admin | `{ name }` |
| DELETE | `/api/admin/menu/categories/:id` | admin | Refusé (409) si la catégorie contient des articles |
| GET | `/api/admin/users` | admin | Équipe (`locked: true` = admin principal ADMIN_EMAILS) |
| POST | `/api/admin/users` | admin | `{ email, role: admin \| staff }` |
| PATCH | `/api/admin/users/:email` | admin | `{ role }` |
| DELETE | `/api/admin/users/:email` | admin | Retirer l'accès (session invalidée immédiatement) |

Socket.IO (`/socket.io`, `auth: { token }`) : événements `order:new`, `order:updated`, `menu:updated`.

Le menu initial est chargé depuis `data/menu.seed.json` **uniquement si la base est vide**.

## Purge automatique des commandes

Un planificateur intégré (`src/scheduler.js`, pas de crontab à installer) supprime chaque jour,
à l'heure de Paris :

| Heure | Variable | Supprime |
|---|---|---|
| 00:30 | `PURGE_PAID_AT` | les commandes **payées** |
| 06:00 | `PURGE_ALL_AT` | **toutes** les commandes restantes (nouvelles, acceptées, servies, annulées) |

Les tablettes connectées rechargent leur liste (événement Socket.IO `orders:purged`) ; côté client,
les commandes supprimées disparaissent de « Mes commandes ». Une tâche s'exécute pendant la minute
prévue : si l'API est arrêtée à ce moment-là, elle est simplement sautée jusqu'au lendemain
(un redémarrage en plein service n'efface donc jamais les commandes en cours).

## Variables d'environnement

Voir [`.env.example`](.env.example).
