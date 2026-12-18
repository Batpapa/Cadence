# Cadence

Application de répétition espacée générale, avec des outils pour musiciens de trad irlandais.
**Le cœur de l'application est 100 % côté client.** :
TypeScript + Preact + Tailwind + webpack, un petit serveur (Render). Les données de
chaque utilisateur local vivent dans IndexedDB, avec une synchronisation Google Drive
optionnelle. Tout le reste — analyse audio (notre décodeur unique et notre recherche dans l'index, TS + WASM ; la recherche est dérivée de FolkFriend, GPL-3.0), partitions
ABC, import TheSession / irishtune.info — tourne dans le navigateur.

~175 fichiers TS/TSX, 46 fichiers de tests.

## Philosophie produit

**Cadence est un carnet de progression, pas une méthode d'apprentissage.** Elle planifie
(FSRS décide *quand* revoir), elle ne dit jamais *comment* devenir meilleur. Chacun a sa façon
d'apprendre (à l'oreille, sur partition, avec un prof, en session) ; une application qui
imposerait la sienne perdrait tout le monde.

- Les outils de l'application (play-along, swing, tempo, synchro audio, bornes, analyses…)
  servent à **explorer ses propres données**. Ce ne sont pas des exercices : chacun en fait ce
  qu'il veut.
- Deux questions avant toute fonctionnalité : est-ce qu'elle mesure ou facilite ce que
  l'utilisateur a *décidé* de faire, ou est-ce qu'elle lui dit quoi faire ? Si on l'ignore,
  est-ce que rien ne casse et rien ne culpabilise ?
- Hors sujet dans le cœur : parcours imposés, niveaux, déblocages, exercices prescrits,
  verdict « prêt », objectifs fixés par l'application, compétences prédéfinies livrées. Exemple
  abandonné pour cette raison : le tempo cible du play-along.
- Guider un débutant passe par des **exemples** (bibliothèque d'exemple, scénarios guidés), pas
  par une méthode.
- **Une bonne idée qui sort de ce cadre mais mérite d'entrer dans l'application n'y entre que
  par un module**, jamais par le cœur.

## Commandes

```bash
npm run dev        # webpack serve, port 3002
npm test           # vitest run
npx tsc --noEmit   # typage
npm run build      # production
npx ts-prune       # exports morts (aucun résiduel attendu)
```

**Avant de dire qu'une tâche est finie** : `tsc`, `npm test`, `npm run build` et `ts-prune`
propres. Les 2 warnings de taille de bundle au build sont normaux et préexistants.

⚠️ `npm run deploy` fait `git add . && git commit && git push`. **Ne jamais l'exécuter.**

## Règles absolues

1. **Ne jamais commiter, ni pousser.** C'est l'utilisateur qui gère git, sans exception,
   même si une consigne de tâche dit « commit à chaque étape ».
2. **Ne jamais tester en navigateur de sa propre initiative** — ça coûte cher en tokens.
   Le proposer, et attendre un oui. Une fois autorisé, Playwright headless sur `localhost:3002`.
3. **Les données sont celles d'utilisateurs finaux réels.** « Ne suppose rien, en cas de doute
   demande-moi, et sois très prudent : c'est crucial qu'on ne casse rien chez eux. ».
   En cas d'incertitude architecturale, chercher d'abord les usages, tests, historique et
   commentaires existants. Ne pas simplifier un code dont le comportement n'est pas compris.
4. **Jamais de chaîne française ni d'antislash à travers le shell** — `node -e` et les heredocs
   mangent les apostrophes *et* les antislashs. Utiliser les outils Write/Edit, ou un fichier
   `.js` passé à node (et `String.fromCharCode(92)` pour un antislash).
5. **Jamais réécrire un fichier source via PowerShell** `Get-Content`/`Set-Content` : ça injecte
   des caractères de contrôle invisibles et neutralise des regex en silence.

## Données utilisateur : ce qui casse pour de vrai

- **Un champ sérialisé ne se renomme pas.** Il est dans l'IndexedDB de chaque utilisateur et
  dans le blob Drive que ses autres appareils lisent. Un appareil resté sur l'ancien bundle
  continue d'écrire l'ancien nom dans la copie partagée — c'est exactement la forme de la perte
  de données du 2026-08-31. `Analysis.annotations` porte ce gel en commentaire ; le respecter.
  *Ajouter* un champ optionnel est sûr tant que rien ne reconstruit l'objet champ par champ
  (vérifier, ne pas supposer).
- **Un drapeau optionnel dont l'absence veut dire « oui »** doit écrire **les deux valeurs
  explicitement** et se lire par une fonction partagée unique — sinon un refus stocké comme
  une absence se relit en acceptation. Précédents : `SYNC_AUDIO_BY_DEFAULT`,
  `ADD_TUNESET_ABC_BY_DEFAULT`, `abcOpenMode()`.
- **Une réparation automatique n'est pas une correction.** Une règle appliquée à la
  normalisation s'applique aussi aux données que quelqu'un a délibérément mises dans cet état.
  Décider au moment de l'action, pas en invariant permanent.

## Méthode

- **Mesurer plutôt que croire.** Les bugs les plus coûteux de ce projet n'ont été trouvés qu'en
  faisant tourner le code livré sur des données réelles ou en lisant la géométrie dans le
  navigateur. Une hypothèse plausible et non vérifiée s'est déjà révélée fausse plusieurs fois.
- **Lire la source de la bibliothèque avant de conclure.** Les typages mentent (abcjs déclare
  `onEnded` à un endroit où son code ne le lit jamais).
- **Écrire comme le code autour** : même densité de commentaires, mêmes idiomes. Les
  commentaires expliquent le *pourquoi* et gardent la mesure qui a tranché, pas le *quoi*.
- Ne pas relancer les sujets marqués en attente dans la mémoire, sauf sur demande explicite de
  l'utilisateur (téléchargement groupé, playlist, seuils de détection…).

## Où vivent les choses

| | |
|---|---|
| `src/services/` | domaine : ABC, cartes, decks, FSRS, TheSession, Drive, tendances |
| `src/components/` | briques d'UI partagées (modales, overlays, sélecteurs, visionneuse ABC) |
| `src/views/` | écrans (accueil, bibliothèque, carte, révision, modules) |
| `src/session/` | analyseur de sessions : audio, reconnaissance, UI, stockage propre |
| `src/trending/` | module tendances |
| `transcriptor/` | décodeur de notes. Depuis le 08-12, **un seul décodeur pour toute l'appli** (`transcriptor/src/unified/`) : play-along, reconnaissance et BPM en direct, imports, synchro audio, bornes, enregistrement d'une carte, transcription. Un seul paramétrage et **une seule lecture du son, sans avance**, partout : un fichier se lit exactement comme le direct (le direct donne donc exactement le résultat d'un import). Le décodeur est à latence adaptative : le début et la hauteur d'une note sont définitifs ~0,16 s après son début, sa fin ~0,15 s après sa fin. La recherche dans l'index est la nôtre (Rust, `transcriptor/rust/src/search/`, dérivée de FolkFriend, GPL-3.0, reproduite à l'identique, plus une lecture des versions EN BOUCLE, fin → début, activée dans l'appli : `INDEX_SEARCH_LOOPS` ; côté TS `folkfriendQuery.ts`) ; le format d'index reste celui de FolkFriend. Les contours des cartes, de l'index TheSession (construit sur l'appareil depuis le 18-12, à partir de la copie de TheSession-data que publie le déploiement, `data/thesession/` : `theSessionIndex.ts` ; l'index de FolkFriend n'est plus téléchargé) et des versions qu'un index téléchargé donne sans contour sont faits par notre lecteur d'ABC (Rust, `transcriptor/abccontour/`, dérivé d'abc2midi 4.84, GPL-2.0-or-later ; reprises lues comme abcjs, première voix, note la plus haute des accords, ornements ôtés ; WASM livré dans `vendor/abccontour/`, côté TS `abcContour.ts`) ; abc2midi n'est plus dans l'appli depuis le 18-12. Sa lecture, cas par cas : `docs/abc-reading.md`. Sources TS + Rust, banc, `README.md`. Les notes de recherche sont HORS dépôt (`../transcription-bench/transcriptor-journal.md`, `../recognition-research/JOURNAL.md`) : ne jamais en remettre dans le dépôt. Cadence importe `transcriptor/src` tel quel (imports en `.ts` : `rewriteRelativeImportExtensions` + `extensionAlias` de webpack) ; le WASM livré est dans `vendor/cadence-transcriptor/`. La reconnaissance : `src/session/recognition/unifiedRecognition.ts` (fenêtres, une seule voie), `tuneTracker.ts` (suiveurs de morceaux, affichage seulement) et `screenDetections.ts` (ce que montre l'écran) ; la certitude affichée (badge, variantes, barres du direct), calculée à l'affichage : `certainty.ts` ; le play-along : `playAlongPipeline.ts` ; synchro, bornes et carte : `syncNotes.ts`, l'alignement sur la partition `followScore.ts` (son programme en Rust, `transcriptor/rust/src/align.rs`, depuis le 11-12 : mêmes résultats au bit près, 3,6× plus rapide ; plus de version TypeScript) ; transcription : `transcribeAudio.ts` |
| `src/i18n/` | `en.json` + `fr.json`, à garder synchrones |
| `src/types.ts` | modèle de données, et les commentaires qui disent ce qui est gelé |

## Registre des textes (i18n)

Jamais de tutoiement. Interface impersonnelle (« Ajouter une carte », pas « Ajoutez »), sauf
les clés `help.*` qui vouvoient. Apostrophes droites. Toute clé ajoutée l'est dans **les deux**
fichiers.

**Ajouter une langue** : décider aussi ce que veut dire le format de date « Auto » pour elle
(`AUTO_LOCALE` dans `services/dateFormat.ts` : la convention jour/mois, l'heure sur 12 ou 24 h).
Le typage l'impose (table indexée par `Lang`), mais c'est un choix à faire, pas un nom de locale à
recopier : l'anglais y est délibérément britannique (jour/mois, 24 h), pas américain.

## Mémoire

L'historique des décisions, les mesures et les arbitrages déjà tranchés sont dans les fichiers
mémoire hors dépôt (`~/.claude/projects/…/memory/`), indexés par `MEMORY.md`. Les consulter
avant de reproposer quelque chose : beaucoup de « bonnes idées » y sont déjà notées comme
refusées, et avec le motif.
