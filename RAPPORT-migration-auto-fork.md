# Rapport — Configuration des auto-forks : plafond de descendants, contrôle global (arrêt d'urgence) et réglage individuel par bot (Cryptomelio)

Date : 17/11/2026 · Mise à jour : 19/11/2026 (re-vérification complète de la suite — **126 / 126 ✔** sur les 9 fichiers, stubs réseau confirmés) · Précédente : 19/11/2026 (migration robuste de `forkPolicy.enabled` face aux valeurs malformées — `bot.js`) · Fichiers modifiés : `bot.js`, `server.js`, `public/index.html` · Tests : `test/auto-fork-control.test.js` (44 tests), `test/live-default-fork-policy.test.js` (4 tests), `test/dashboard-xss.test.js` (8 tests, mis à jour)

## 1. Ce qui a été implémenté / corrigé

### 1.1 Plafond de descendants (`maxChildren`) — sémantique durée de vie
- `maxChildren` limite désormais le **nombre total de descendants sur la durée de vie** d'un bot : descendants vivants **et supprimés**, petits-enfants et générations suivantes inclus.
- Supprimer un enfant ne libère plus de place : le comptage utilise la fermeture transitive des liens de parenté (`BotPool.countDescendants`), pas seulement les bots actifs en mémoire.
- Message d'erreur du fork refusé : `descendance maximale atteinte (X/Y)`.

### 1.2 Liens de parenté persistés explicitement
- Chaque fork écrit désormais une entrée `lineage` explicite et auto-descriptive (`parent`, `generation`, `at`, `param/from/to/delta`, `mutated`, `history`) — **y compris quand l'évolution est désactivée** (valeurs `null`, `mutated: false`).
- Les enregistrements `deadBots` portent désormais un champ `parent` (dans `removeBot()` et dans le chemin de récupération après crash de `loadState()`).
- Résolution des ancêtres pour les états anciens : convention d'identifiant d'abord — regex `/^(.+)_fork_\d+$/` (avide, retire uniquement le dernier segment `_fork_<chiffres>`, inverse exacte de la génération d'id, donc les petits-enfants se résolvent correctement) ; repli sur le lien explicite `lineage.parent` / `deadBots[].parent` quand l'id ne suit pas la convention (ex. id tronqué à 80 caractères par `sanitizeId`).
- Les lineages des bots legacy **ne sont pas réécrits au chargement** : aucune mutation de données historiques.

### 1.3 Contrôle global = arrêt d'urgence + défaut des nouveaux bots
- Le commutateur global est un **arrêt d'urgence** : `OFF` bloque tous les nouveaux auto-forks ; `ON` les autorise à nouveau, mais **ne modifie jamais** le réglage individuel d'un bot — aucun chemin de code n'écrit `forkPolicy.enabled` lors d'une bascule globale.
- Tout nouveau bot créé sans choix explicite (`forkPolicy.enabled` absent) est **individuellement activé par défaut : toujours `true`, même si le contrôle global est OFF** au moment de la création (défaut posé dans `createBot()` avant normalisation). Il ne forke simplement pas tant que le global reste OFF — les deux contrôles sont cumulatifs. Les choix explicites (`true` comme `false`) ne sont jamais réécrits.
- Le **fork manuel** reste disponible même quand l'auto-fork global est désactivé : seul `opts.auto === true` déclenche la re-vérification du contrôle global dans `forkBot()`. Le manuel **ne contourne aucun critère d'éligibilité du parent** — mêmes vérifications que l'automatique, dans le même ordre : nombre de trades (`minTradesBeforeFork`), profit factor, expectancy positive, drawdown maximal, plafond de descendants.
- **Défaut du contrôle global au premier démarrage** (correction 19/11) : dépend désormais du mode d'exécution — activé en paper (comportement historique conservé), **désactivé en live** (`bot.js`, constructeur ~l.1606). Un choix explicite persisté (`true` comme `false`) est toujours restauré tel quel, dans les deux modes.

### 1.4 Réglage individuel par bot (nouveau)
- **Moteur** (`bot.js`, `setAutoForkEnabledForBot(botId, enabled)` ~l.1658) : validation booléenne (throw `'enabled : booléen requis'`), recherche via `sanitizeId` → `{ok:false,error:'bot introuvable ou dead'}` si absent/dead ; met à jour `forkPolicy.enabled`, persiste via `saveState()` avec **rollback mémoire** en cas d'échec de persistance (`{ok:false,error:'échec de sauvegarde — état non persisté, valeur précédente restaurée en mémoire'}`) ; succès → `{ok:true,id,enabled}`. Journalisé seulement après succès.
- **Condition cumulée** dans `manageOnce()` (bot.js:2001) : `this.autoForkEnabled && fp.enabled && bot.status === 'active' && bot.shouldFork()` — le global ET l'individuel doivent être actifs.
- **Serveur** (`server.js`, ~l.506-534, après la route globale) : deux routes protégées `requireAdmin` —
  - `GET /api/botpool/auto-fork/:botId` → `{ok:true, botId, autoForkEnabled}` ; 404 `'Bot non trouvé'` si absent/dead.
  - `POST /api/botpool/auto-fork/:botId` (corps `{enabled:boolean}`) : ordre des vérifications **bot d'abord (404), puis corps (400)** ; 503 si la persistance échoue ; réponse avec message explicite « réglage individuel — indépendant du contrôle global ».
- **Dashboard** (`public/index.html`) : bouton 🔀 par carte bot (avant le bouton wallet), état actif/inactif via les classes `af`/`on`, clic → `adminCall('/api/botpool/auto-fork/<id>', {enabled: !cur})` avec toast « réglage individuel — le contrôle global est inchangé ». Le badge du commutateur global précise qu'il s'agit d'un **arrêt d'urgence qui ne modifie pas les réglages individuels** ; ses toasts rappellent que les réglages individuels sont inchangés.
- **Persistance** : le réglage individuel vit dans `forkPolicy.enabled` de chaque bot, écrit atomiquement dans `data/pool_state.json` → il survit au redémarrage, à la migration et aux bascules globales (jamais réactivé silencieusement).

### 1.5 Migration robuste face aux valeurs malformées de `forkPolicy.enabled` (correction 19/11)
- L'inspection de l'état **brut** dans `loadState()` classe désormais chaque bot en trois formes :
  - **Booléen persisté (`true` OU `false`)** → choix explicite : conservé tel quel, jamais réécrit (inchangé).
  - **Clé `enabled` absente** → défaut individuel existant selon le mode — activé en paper (comportement historique), **non activé en live** (`forkPolicy.enabled = false` écrit explicitement) : plus aucun auto-fork implicite sur un pool à argent réel, même si l'ancien repli de normalisation aurait pu l'activer.
  - **Clé présente mais valeur non booléenne** (`null`, chaîne, nombre…) → donnée invalide, **pas** un choix explicite : défaut sûr du mode (activé paper / désactivé live) + journalisation `warn` mentionnant le bot et le **type seul** de la valeur — jamais son contenu, donc aucun secret exposé.
- La correction est persistée en fin de chargement (`saveState()` existant) → le disque porte un booléen explicite et le second redémarrage est idempotent (aucune nouvelle correction, aucun nouveau log).
- Le contrôle global, les critères d'éligibilité, `minTradesBeforeFork`, le fork manuel et le mode paper ne sont pas modifiés.

## 2. Comportement de migration — spécification exacte

La migration s'exécute dans `loadState()` et est **séparée en deux migrations indépendantes** — celle du contrôle global et celle des réglages individuels de chaque bot. Les deux détections se font **sur le JSON brut persisté, avant toute normalisation** : indispensable, car `normalizeStrategyConfig` matérialise `forkPolicy.enabled` comme booléen et rendrait « explicite false », « absent » et « valeur malformée » indiscernables sur l'objet construit.

### 2.a Migration du contrôle global (`autoForkEnabled`, racine)
- **Champ présent dans le JSON brut** → sa valeur (true OU false) est lue telle quelle et **JAMAIS modifiée par la migration**, quel que soit le mode : un choix explicite sauvegardé n'est jamais remplacé par un défaut. Un `false` persisté reste `false` : il continue de bloquer tous les auto-forks, même si des bots dont le réglage individuel était absent sont initialisés à `true`.
- **Champ absent** (état antérieur à la fonctionnalité) → le défaut dépend du mode d'exécution :
  - **Mode paper** → **activé** (`true`) — comportement historique conservé.
  - **Mode live** → **désactivé** (`false`) — on n'active jamais silencieusement l'auto-fork sur un pool à argent réel. S'applique aussi bien au premier démarrage (défaut du constructeur, `bot.js` ~l.1606) qu'au chargement d'un ancien état (bloc de migration dans `loadState()`, journalisé explicitement).
- Le champ est réécrit explicitement sur disque en fin de chargement (`saveState()`), l'état persisté devient auto-descriptif et la migration n'est pas répétée au redémarrage.

### 2.b Migration des réglages individuels (`forkPolicy.enabled` par bot)
- S'exécute **dans tous les modes, que le champ global soit présent ou absent** — c'est la séparation clé : la présence du contrôle global n'empêche pas la migration individuelle.
- Pour chaque bot, l'état **brut** est inspecté avant construction des bots (classification en trois formes) :
  - `forkPolicy` absent, ou présent mais sans clé `enabled` → défaut individuel existant selon le mode — **activé en paper** (`true`, comportement historique), **non activé en live** (`false` écrit explicitement). S'applique même si `autoForkEnabled` existe déjà dans l'état global.
  - Booléen explicitement persisté dans le JSON brut (**true OU false**) → **conservé tel quel**, jamais réécrit, dans les deux modes (détection par `hasOwnProperty` + `typeof === 'boolean'` sur l'objet brut).
  - Clé présente mais valeur non booléenne (`null`, chaîne, nombre…) → donnée invalide : défaut sûr du mode (activé paper / désactivé live) + log `warn` avec le type seul de la valeur (jamais son contenu — aucun secret exposé).

### 2.c Idempotence
Le résultat est persisté au disque (`saveState()` en fin de chargement, si des bots existent ou si la migration globale s'est appliquée). Au second chargement : tous les réglages sont désormais explicites dans le JSON brut et le champ global est présent → **aucun choix explicite n'est modifié et la migration n'est pas répétée** (les journaux de migration ne se déclenchent que si un changement a réellement eu lieu).

Journalisation — l'ancien message combiné unique a été scindé en messages distincts, un par migration :
- `[pool] migration auto-fork : champ global absent → contrôle activé par défaut (mode paper)`
- `[pool] migration auto-fork : champ global absent → contrôle désactivé par défaut (mode live)`
- `[pool] migration auto-fork : N bot(s) sans réglage explicite → fork automatique activé individuellement / auto-fork non activé par défaut (mode X) — contrôle global inchangé (ON/OFF)`
- `[pool] migration auto-fork : bot <id> — forkPolicy.enabled invalide dans l'état sauvegardé (valeur non booléenne : <type>) → défaut sûr appliqué (activé/désactivé, mode X)` — niveau `warn`, type seul de la valeur, jamais son contenu.

| Forme de l'ancien état (JSON brut, par bot) | Interprétation | Comportement de la migration individuelle |
|---|---|---|
| **A** — `forkPolicy` absent, ou présent mais sans clé `enabled` | Défaut historique implicite, non ambigu | Défaud sûr du mode : **activé en paper** (`true`), **non activé en live** (`false`) — même si le contrôle global existe déjà (ON comme OFF). |
| **B** — Booléen explicite dans le JSON brut (**true OU false**) | Choix volontaire persisté | **Conservé tel quel**, jamais réécrit, dans les deux modes. Jamais modifié silencieusement, quelle que soit la valeur du contrôle global (présent ou absent). Modification possible uniquement manuellement (API/écran). |
| **C** — Clé `enabled` présente mais valeur non booléenne (`null`, chaîne, nombre…) | Donnée invalide (corruption / édition manuelle / ancienne version) — **pas** un choix explicite | Défaud sûr du mode : activé en paper, désactivé en live + log `warn` (type seul de la valeur). Correction persistée → idempotent au redémarrage. |

### 2.1 Ambiguïté documentée — choix volontaire vs défaut matérialisé
Si une version intermédiaire antérieure à la fonctionnalité avait déjà **matérialisé les valeurs par défaut dans les sauvegardes** via la normalisation (c'est-à-dire écrit `forkPolicy.enabled: false` pour des bots qui n'avaient jamais fait de choix explicite), ces entrées sont **byte-identiques à la forme B** et ne peuvent pas être distinguées d'une désactivation volontaire.

Comportement retenu, conformément à l'instruction « ne devine pas » : ces bots **restent désactivés jusqu'à réactivation manuelle**. C'est le choix conservateur — aucun bot n'est activé sans preuve d'un défaut historique non ambigu (forme A).

**Vérification empirique impossible** : aucun dépôt git (`fatal: not a git repository`), donc pas d'historique de versions consultable. L'inspection en lecture seule du fichier réel `data/pool_state.json` ne montre que la forme actuelle (racine `autoForkEnabled: true`, 3 bots actifs avec chacun `forkPolicy.enabled: true` explicite, `deadBots` vide) — cet état **ne déclenche pas la migration** et son comportement est inchangé.

## 3. Tests ajoutés / modifiés (modes paper et live, répertoires temporaires isolés via `fs.mkdtempSync`)

### 3.1 Scénarios exigés → tests (`test/auto-fork-control.test.js`, 44 tests — modes paper et live)

| Scénario exigé | Test |
|---|---|
| Valeur par défaut des nouveaux bots (individuellement activé, même si global OFF) | `défaut : un nouveau bot sans choix explicite est individuellement activé, même si le global est OFF` |
| Bots créés pendant l'arrêt d'urgence : réglage individuel ON, fork bloqué tant que global OFF | `création pendant l'arrêt d'urgence : réglage individuel activé par défaut, fork bloqué tant que le global est OFF` |
| Activation/désactivation individuelles + persistance (redémarrage, migration, bascule globale) ; erreurs bot introuvable / corps non booléen | `bascule individuelle : persistée, survit au redémarrage / migration / bascule globale` |
| Commutateur global = arrêt d'urgence (aucun nouveau fork, bots existants et manuel intacts) | `désactivation : aucun nouveau fork automatique, bots existants et fork manuel intacts` |
| Persistance du réglage après redémarrage (false puis true) + rollback mémoire en cas d'échec de persistance | `persistance : le réglage survit au redémarrage (false puis true)` · `échec de persistance : état mémoire restauré à la valeur précédente, false retourné` |
| Combinaison global × individuel (individuel OFF bloque même si global ON ; manuel ratio 0.5 fonctionne) | `combinaison : réglage individuel OFF bloque l'auto-fork même si le contrôle global est actif` |
| Refus avant `minTradesBeforeFork`, **en automatique ET en manuel** (`trades insuffisants (5 < 30)`) | `refus avant minTradesBeforeFork : en automatique ET en manuel` |
| Seuils du parent copiés à l'identique sur l'enfant, aucun assouplissement (PF, expectancy, drawdown, `minBotBalance`, plafond descendants) | `seuils du parent copiés à l'identique sur l'enfant (aucun assouplissement)` · `seuils respectés : un bot qualifié se duplique quand le contrôle est actif` · `seuils respectés : un bot non qualifié ne se duplique pas` |
| Migration forme A (champ absent → activé) / forme B (`false` explicite conservé, vérifié sur disque) | `migration (A)…` · `migration (B)…` |
| **Défaut du contrôle global en mode live** : premier démarrage sans état → désactivé ; ancien état sans le champ → reste désactivé après chargement ET persistance (réécrit sur disque, réglages individuels non migrés) ; choix explicite sauvegardé (`true`/`false`) respecté tel quel — blocage/fork effectif vérifié via `manageOnce()` ; comportement paper inchangé (défaut activé au premier démarrage et à la migration d'un ancien état) | `live : premier démarrage sans état → auto-fork global désactivé` · `live : ancien état sans autoForkEnabled → reste désactivé après chargement ET persistance` · `live : choix explicite sauvegardé respecté — true ET false` · `paper : comportement inchangé — défaut activé (premier démarrage et ancien état)` |
| **Migration avec contrôle global déjà présent** : individuel absent → bot activé et persisté après redémarrage (idempotent) ; global `false` + individuel absent → bot ON individuellement mais aucun auto-fork tant que le global est OFF (fork après levée de l'arrêt d'urgence) ; `false` explicite conservé après migration ET redémarrage ; `true` explicite inchangé | `migration individuelle : global présent (true) + réglage individuel absent → bot activé et persisté après redémarrage` · `migration individuelle : global présent (false) + réglage individuel absent → bot activé individuellement, global toujours OFF, aucun auto-fork` · `migration individuelle : global présent + réglage individuel explicite false → désactivation conservée après migration et redémarrage` · `migration individuelle : réglage individuel explicite true → inchangé par la migration` |
| **Migration robuste face aux valeurs malformées** : matrice `enabled` absent / `true` / `false` / `null` / chaîne `"false"` / nombre — en paper ET live ; booléens conservés, absent → défaut du mode (paper activé / live désactivé), malformé → défaut sûr + log `warn` avec le type seul (jamais le contenu) ; correction persistée en booléen sur disque et idempotente au second redémarrage ; live : réglage absent + global explicite ON + parent qualifié → **aucun auto-fork** via `manageOnce()` | `migration robuste (paper) : …` (6 sous-tests) · `migration robuste (live) : booléen conservé, absent/malformé → désactivé + persisté + idempotent` (6 sous-tests) · `migration robuste (live) : réglage absent + global explicite ON → aucun auto-fork implicite` |
| Plafond de descendants non affaibli par le contrôle global ; rollback complet si l'enfant ne démarre pas ; course condition sans mutation | `plafond de descendants : le contrôle global n'affaiblit pas la limite` · `échec d'un fork automatique : solde parent restauré, aucun enfant` · `course en cours : un auto-fork déjà engagé est refusé sans mutation` |
| Routes serveur : protection admin (401), validation du corps (400), 404 bot inconnu, persistance sur disque, échec de persistance → 503 + état mémoire restauré — pour le global **et** les routes individuelles | `routes auto-fork : protégées par l'authentification admin et persistées` · `routes auto-fork : échec de persistance → erreur explicite, état mémoire restauré` · `routes auto-fork individuelles : admin requis, validation, persistance` |

### 3.2 Dashboard (`test/dashboard-xss.test.js`, mis à jour)
- Le test « id malveillant » compte désormais **5** boutons `data-id` par carte (le bouton auto-fork individuel est le 5ᵉ) et vérifie l'échappement de ses attributs `class="ibtn af"`, `data-act="autofork"` et `aria-label`.
- **Bug dashboard corrigé** : la ligne du nouveau bouton dans `public/index.html` manquait le guillemet fermant de `aria-label` (`…${esc(id)}>🔀</button>` au lieu de `…${esc(id)}">🔀</button>`). Dans un vrai navigateur, cet attribut malformé aurait avalé toute la suite de la carte jusqu'au prochain `"`. Le stub DOM du test ne parse pas le HTML — c'est l'assertion `aria-label` ajoutée qui a révélé le défaut. Corrigé ; les 8 tests passent.

### 3.3 Défaut du réglage individuel à la création en mode live (`test/live-default-fork-policy.test.js`, 4 tests)
- Incohérence corrigée : `BotPool.createBot()` activait **toujours** le fork automatique individuel (`forkPolicy.enabled = true`) quand aucun choix explicite n'était fourni, y compris en mode live — alors que la migration au chargement et le défaut global live désactivent l'auto-fork par sécurité. Désormais : création sans réglage explicite → **false en live**, **true en paper** ; un choix explicite (true OU false) est toujours conservé tel quel.
- Les 4 tests : création live sans réglage → individuel `false`, contrôle global ON conservé, **aucun auto-fork implicite** malgré un parent qualifié (`manageOnce()`) + fork manuel intact ; création paper sans réglage → `true` (comportement historique) ; création live avec `enabled:true` / `enabled:false` explicites → choix conservés ; redémarrage live → réglage persisté booléen et inchangé.
- Isolation : répertoires temporaires par moteur, `_startBot` stubbé sur chaque pool — aucun appel réseau Binance (voir §4, vérification des stubs).

## 4. Résultats d'exécution

### 19/11/2026 — Re-vérification complète de la suite et des stubs réseau (dernière)

| Exécution | Résultat |
|---|---|
| Suite complète : `node --test` | **126 / 126 ✔**, 0 échec, 0 ignoré/skip/todo/cancelled (~12,7 s), code de sortie 0 — les **9** fichiers de tests sont verts (`admin-security` 10 · `auto-fork-control` 44 · `bot-lifecycle` 31 · `dashboard-xss` 8 · `fork-aggregates` 2 · `live-default-fork-policy` 4 · `mutation-tracking` 11 · `paper-positions` 13 · `wallet-route` 3) |
| Ciblée : `node --test test/auto-fork-control.test.js` | **44 / 44 ✔**, 0 échec — le décompte « 43 » de l'entrée précédente était un sous-comptage (le fichier contient 32 tests de premier niveau + 12 sous-tests des matrices paper/live de migration robuste) |

**Vérification des stubs réseau (scénarios live)** — confirmée par inspection et exécution :
- Tous les pools des scénarios live passent par `makePool()` avec `_startBot` stubbé (`auto-fork-control`, `live-default-fork-policy`, `bot-lifecycle`, `mutation-tracking`, `fork-aggregates`) ; aucun test n'appelle `CryptoBot.init()`, `bot.start()` ni un endpoint Binance.
- Les pools construits sans stub sont strictement en lecture seule (rechargement d'état après « redémarrage ») — aucun `manageOnce()`/`forkBot()`/`addBot()` dessus, sauf les cas où le stub est posé explicitement avant l'appel.
- Tests de routes : `app.listen(0, '127.0.0.1')` uniquement (loopback, port éphémère) ; seules sont sollicitées les routes `/api/botpool/auto-fork*`, `/api/state`, `/api/config`, `/api/botpool/state`, `/api/botpool/wallet/:botId` et `POST /api/resume` (refusé 401 avant toute action) — **aucun appel à `/api/botpool/add` ni `/api/botpool/fork/:botId`** (les seules routes qui démarreraient des feeds).
- `server.js` : le require ne démarre rien — `startServer()` est gardé par `if (require.main === module)` ; `marketData.start()`, `refreshEurRate()` et `botEngine.init()` n'existent que dans `startServer()`.
- **Aucun ordre réel envoyé** : les tests ne quittent jamais la boucle locale ; `data/pool_state.json` et `data/wallets.json` intacts (tempdirs `fs.mkdtempSync`).

### 19/11/2026 — migration robuste de `forkPolicy.enabled` face aux valeurs malformées

| Exécution | Résultat |
|---|---|
| Ciblée : `node --test test/auto-fork-control.test.js` | **43 / 43 ✔** (28 tests existants + 15 nouveaux — 6 sous-tests paper, 6 sous-tests live, 1 scénario « aucun auto-fork implicite » en live), 0 échec (~1,9 s) |
| Suite complète : `node --test` | **121 / 121 ✔**, 0 échec (~12,7 s) — les 8 fichiers de tests sont verts (`admin-security`, `auto-fork-control`, `bot-lifecycle`, `dashboard-xss`, `fork-aggregates`, `mutation-tracking`, `paper-positions`, `wallet-route`) |

### 19/11/2026 — défaut du contrôle global en mode live (précédent)

| Exécution | Résultat |
|---|---|
| Ciblée : `node --test test/auto-fork-control.test.js` | **28 / 28 ✔** (24 tests existants + 4 nouveaux, ~790 ms), 0 échec |
| Suite complète : `node --test` | **106 / 106 ✔**, 0 échec (~12,3 s) — les 8 fichiers de tests sont verts (`admin-security`, `auto-fork-control`, `bot-lifecycle`, `dashboard-xss`, `fork-aggregates`, `mutation-tracking`, `paper-positions`, `wallet-route`) |

Exécutions précédentes :
- 18/11/2026 (correction de la migration) : ciblée **24 / 24 ✔**, suite complète **102 / 102 ✔**.
- 17/11/2026 (avant correction) : 96 / 96 ✔.

## 5. Contraintes respectées

- `.env` : ignoré (non lu, non modifié, non utilisé par les tests).
- `data/pool_state.json` et `data/wallets.json` : **non modifiés** — tous les moteurs de test utilisent des répertoires temporaires isolés (`fs.mkdtempSync`).
- Mode paper strict : aucun endpoint d'ordre Binance (couvert par le test dédié « mode : paper forcé et aucun endpoint d'ordre Binance dans bot.js »).
- Scénarios live : tous les démarrages réseau sont stubbés (`_startBot`) — aucun ordre réel, aucune connexion Binance ; vérification détaillée au §4 (re-vérification 19/11/2026).
- Commentaires du code ajoutés en français, conformément au style du dépôt ; écriture atomique JSON avec rollback mémoire si la persistance échoue.
