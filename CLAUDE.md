# Cadence

Application de répétition espacée générale, avec des outils pour musiciens de trad irlandais.
**Le cœur de l'application est 100 % côté client.** :
TypeScript + Preact + Tailwind + webpack, un petit serveur (Render). Les données de
chaque utilisateur local vivent dans IndexedDB, avec une synchronisation Google Drive
optionnelle. Tout le reste — analyse audio (notre décodeur unique et notre recherche dans l'index, TS + WASM ; la recherche est dérivée de FolkFriend, GPL-3.0), partitions
ABC, import TheSession / irishtune.info — tourne dans le navigateur.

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

ts-prune compte comme utilisés tous les exports d'un module chargé quelque part par `import()`
(`session/db.ts`, par exemple) : pour ceux-là, chercher les appels du nom.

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
| `src/session/` | analyseur de sessions : modèle et calculs à la racine, `audio/`, `recognition/`, stockage propre (`db.ts`), écrans dans `ui/` |
| `src/transcription/` | module transcription : modèle, actions, sons (`audioDb.ts`), écrans dans `ui/` |
| `src/trending/` | module tendances |
| `src/standalone/` | pages autonomes `TuneAnalyser/`, `Transcription/`, `Trending/` : les écrans des modules pour un utilisateur gardé en mémoire seulement |
| `src/thesessionEmbed/` | widget de reconnaissance pour TheSession.org : style et textes à lui |
| `src/native/` | appli Android (Capacitor) : son de l'appareil, notification du direct, fichiers, mises à jour |
| `src/walkthrough/` | visites guidées |
| `transcriptor/` | décodeur de notes (un seul pour toute l'appli, le direct lu exactement comme un fichier), recherche dans l'index (Rust, dérivée de FolkFriend) et lecteur d'ABC (`abccontour/`, Rust, dérivé d'abc2midi). **Lire son `README.md` avant d'y toucher** ; la lecture de l'ABC, cas par cas : `docs/abc-reading.md`. Importé tel quel (imports en `.ts`) ; les WASM livrés sont dans `vendor/`. Ses usages sont dans `src/session/recognition/` : reconnaissance `unifiedRecognition.ts`, index TheSession construit sur l'appareil `theSessionIndex.ts`, ce que montre l'écran `screenDetections.ts`, certitude `certainty.ts`, play-along `playAlongPipeline.ts`, synchro audio et bornes `syncNotes.ts` et `followScore.ts`, transcription `transcribeAudio.ts`. Les notes de recherche sont HORS dépôt (`../transcription-bench/transcriptor-journal.md`, `../recognition-research/JOURNAL.md`) : ne jamais en remettre dans le dépôt |
| `src/i18n/` | `en.json` + `fr.json`, à garder synchrones |
| `src/types.ts` | modèle de données, et les commentaires qui disent ce qui est gelé |

**Cinq entrées webpack** : l'appli (`src/main.ts`), le widget et les trois pages autonomes. Un module
partagé modifié l'est pour les cinq ; le widget, lui, n'a ni l'état de l'appli ni Drive.

**Couches** : `services/` n'importe aucun écran, les calculs de `session/` non plus, et aucun import ne
tourne en rond (`src/layers.test.ts`).

## Où vit l'état

- Tout ce qui se synchronise est dans `appState` (`src/store.ts`) et ne change que par
  `mutate(user => …)` : copie, normalisation, écriture sur l'appareil, puis envoi vers Drive.
- Drive remplace l'état **entier** (`applyFromDrive`) et remonte les vues (`stateEpoch`) : un écran
  ne garde pas de copie de l'état, sauf un brouillon en cours de saisie.
- Une modification calculée à partir d'une lecture faite avant un `await` se relit dans `mutate` :
  l'état a pu changer entre-temps.
- Hors de l'état, sur cet appareil seulement (IndexedDB) : par utilisateur, les fichiers joints
  (`attachmentDb.ts`), les sons et fenêtres des analyses (`session/db.ts`), les sons des transcriptions
  (`transcription/audioDb.ts`) et les copies de sécurité (`snapshotService.ts`) ; pour tous, l'index de
  reconnaissance, les données de TheSession et celles des tendances, qui se retéléchargent.
- Les réglages propres à l'appareil sont dans `localStorage` (`userLocalKeys.ts` pour ceux d'un
  utilisateur).

## Registre des textes (i18n)

Jamais de tutoiement. Interface impersonnelle (« Ajouter une carte », pas « Ajoutez »), sauf
les clés `help.*` et `walkthrough.*` qui vouvoient. Apostrophes droites. Toute clé ajoutée l'est dans **les deux**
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
