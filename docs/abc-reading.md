# Comment Cadence lit l'ABC d'un air (pour la reconnaissance)

Document de référence pour répondre à « pourquoi mon air est-il lu comme ça ? ». Il décrit la lecture faite par le
lecteur d'ABC de Cadence (Rust, `transcriptor/abccontour/`, appelé par `src/session/recognition/abcContour.ts`), qui
fabrique les contours de reconnaissance des cartes, de l'index TheSession (construit sur l'appareil depuis le
18-12-2026 ; un appareil qui ne l'a pas encore refait garde la copie de FolkFriend, faite avec abc2midi) et des versions
d'un index téléchargé dont le fichier ne donne pas de contour, et tout ce en quoi elle s'écarte :
- d'**abc2midi 4.84** (la lecture de FolkFriend, celle de l'index de reconnaissance jusqu'au 18-12-2026 : abc2midi puis
  midi.py) ;
- d'**abcjs** (la partition et l'accompagnement de Cadence, l'outil de TheSession lui-même), dans sa version patchée
  par Cadence (`patches/abcjs+6.7.3.patch`).

Les chiffres portent sur les données TheSession du 13-12-2026 (55 958 versions) : nombre de versions dont les notes
lues changent, ou où le cas se présente. Les numéros sont des `setting_id` de TheSession
(https://thesession.org/tunes/<tune>#setting<id>).

## La règle générale

1. **Notre lecteur n'est pas responsable des erreurs écrites dans l'ABC : il ne répare que ce qui n'a qu'UNE
   interprétation possible.** Quand plusieurs lectures sont possibles, il lit ce qui est écrit, tel quel.
2. **abcjs et notre lecteur doivent être d'accord** (on doit entendre et voir la même chose que ce que la
   reconnaissance a appris). En cas de désaccord on arbitre ; abcjs étant celui de TheSession, il a souvent raison.
   Quand c'est abcjs qui se trompe, le patch abcjs de Cadence sera corrigé (partie B).
3. La reconnaissance compare des **notes entendues** : les ornements ne sont pas des notes à part (décision du 16-12 :
   `~`, grâces `{…}` et `!…!` sont ôtés avant la lecture, voir `without_ornaments` dans
   `transcriptor/abccontour/src/text.rs`). Les ornements qu'abcjs joue en notes (`R`, `T`, `M`, `P` et leurs formes
   `!…!`) sont un paramètre des deux lecteurs : la note simple pour l'index, joués pour l'accompagnement (A7, 18-12).

**La lecture finale (17-12)** : reprises et notes comme abcjs (parties A3 à A7), corrections des bogues d'abcjs
(partie B), et le contour ne garde que **la mélodie** : la première voix, la note la plus haute de chaque accord (A8).

---

## A. Ce qui change par rapport à abc2midi 4.84 (lecture de FolkFriend)

### A1. Durées à dénominateur quelconque
- **L'ABC** : `A/3`, `c4/3`, `A7/9` sont des durées valides (n'importe quelle fraction).
- **abc2midi** : n'accepte que des puissances de 2 ; un autre dénominateur devient −1, les durées deviennent négatives
  et le programme s'arrête net à la première note : contour vide ou coupé.
- **Nous** : la fraction telle qu'écrite. (Les champs `L:` et `M:` gardent la vérification d'abc2midi.)
- **Pourquoi** : une seule interprétation, c'est de l'ABC valide.
- **Versions** : 12, dont 5 qui n'avaient AUCUN contour — 19860 `A/3c/4e/ c/4A/3c/`, 22302, 28906, 41139, 52330.

### A2. Lignes vides au début du corps
- **L'ABC** : une ligne vide termine un air.
- **abc2midi / FolkFriend** : le builder colle l'en-tête fabriqué (`X: T: M: L: K:`) au-dessus du corps ; si le corps
  de TheSession commence par une ligne vide, l'air se termine avant sa première note : contour vide.
- **Nous** : les lignes vides AVANT la première ligne écrite du corps sont sautées (elles viennent de notre assemblage,
  pas de l'ABC). Une ligne vide plus bas garde son sens (fin de l'air), voir C4.
- **Versions** : 3 — 41422, 44727, 45798.

### A3. Les reprises : la lecture d'abcjs
abc2midi a sa propre machine à reprises (et ses réparations, `fixreps`, qui ne marchent plus dès la 2e partie). Nous
lisons les reprises comme abcjs (algorithme de `repeats.js` + patch Cadence, porté en Rust :
`transcriptor/abccontour/src/repeats.rs`), avec les corrections de ses bogues (partie B). **2 115 versions** changent
par rapport à abc2midi. Cas par cas :

#### A3.1 Partie B avec ses fins mais sans `|:`
- **L'ABC** : `|: A … |1 … :|2 … || B … |1 … :|2 … ||` — la partie B oublie son `|:`.
- **abc2midi** : veut la réparer (`|:` posé au dernier `||`), mais un compteur jamais remis à zéro (`nplays`) l'en
  empêche dès qu'une partie précédente avait des fins : la B est jouée UNE fois et mal (ses deux fins à la suite).
- **Nous (et abcjs patché)** : la partie commence au dernier `||` (ou `|]`, `[|`) depuis le `:|` précédent, ou sinon
  juste après ce `:|` ; elle est reprise avec ses fins.
- **Pourquoi** : des fins `|1 … :|2` n'ont de sens qu'avec une reprise, et son début n'a qu'une place possible.
- **Versions** : début pris à un `||` dans 1 087 versions, juste après un `:|` dans 713 ; des 576 versions où abc2midi
  et abcjs différaient de longueur pour ce motif, 565 sont réglées. Exemple 28808 :
  `|:dBAF ~A3 f|… |1 BAAB ~d3 e:|2 BAAB ~d3 A||` puis `d2 ef ~d3 e|… |1 …:|2 …||` ; aussi 10011, 10116.

#### A3.2 Fins `|1 … |2 …` sans `:|` entre elles
- **L'ABC** : `|1 BGAF DGBd|2 BGAF G4||` (3584 Whistler Of Rosslea, partie B).
- **abc2midi** : ne reprend pas : joue la 1re fin puis la 2e à la suite.
- **Nous (et abcjs)** : une 1re fin implique la reprise : partie, 1re fin, partie, 2e fin.
- **Pourquoi** : une seule interprétation (la 1re fin n'existe que s'il y a un 2e passage).
- **Versions** : 218 (cas rencontré) ; ex. 3584, 10102 `|1 d/e/e/d/ c>B A2|2 d/e/e/d/ c>B AG/A/:|`.

#### A3.3 `|:` jamais fermé — RÉPARÉ quand sa fin est unique (décision du 17-12)
- **L'ABC** : un `|:` sans `:|`. Un `|:` n'a de sens que s'il reprend.
- **abc2midi** : suppose une reprise jusqu'au `|:` suivant (« Assuming repeat ») ; jusqu'à la fin de l'air, rien.
- **abcjs** : joue une fois, sans reprise.
- **Nous** : la section est reprise quand elle n'a qu'une fin possible :
  - (a) un autre `|:` arrive avant tout `:|` : la section va jusqu'à ce `|:` (`|: A |: B :|` → A A B B) ;
  - (b) l'air finit sans `:|` : la section va jusqu'à la fin de l'air.
  Un `||` (`|]`, `[|`) placé JUSTE avant ce `|:` ou tout à la fin est cette même fin. **Pas de réparation** si un `||`
  suivi de notes s'intercale : la fin est alors ambiguë (le `||` ou plus loin) → lu tel qu'écrit, une fois (C1).
  Les fins (`[1`, `|2`) ou un `::` après le `|:` le ferment déjà (A3.1, A3.2).
- **Versions** : (a) 322, (b) 369, laissés tels quels (ambigus) 32. Des 219 versions « `|:` puis `|:` sans `:|` »
  (désaccord de longueur avec abcjs, 17-12) : 143 (a), 31 (b), 12 ambiguës, 69 sans `|:` ouvert en réalité (voix
  V:1/V:2 entrelacées, ou fins qui ferment déjà). Exemples : 31057 Reel Des Deux Lisas (partie A `…|dfec de fd||` puis
  `|:a3f defd|…` : jouée deux fois — AABB, comme abc2midi) ; 545 (`|:Adde fdec|…|GEcE EDD2|` jusqu'à la fin : reprise) ;
  ambigu : 16871.
- **abcjs** : à aligner (B6).

#### A3.4 `:|` avant tout `|:`
- **L'ABC** : la norme dit qu'un `:|` sans `|:` reprend depuis le début (ou depuis le dernier `||` / `:|`).
- **abc2midi** : pose un `|:` au début de l'air (une fois par voix) puis au dernier `||`/`:|` — sauf quand le compteur
  de A3.1 l'en empêche.
- **Nous (et abcjs)** : depuis le début de l'air pour le premier, puis comme A3.1.
- **Versions** : 380 (cas rencontré) ; ex. 10153 `[M:4/4]d3c BABc|… G3e fdec BAcA:|`.

#### A3.5 `||1` : double barre suivie d'une fin
- **abc2midi** : le chiffre collé à `||` est perdu (la fin n'existe pas, la reprise est fausse).
- **Nous (et abcjs)** : `||1` = double barre + 1re fin.
- **Versions** : 86 ; ex. 2184 `e2 fe/f/||1 g2 de/f/:|2 g3 f/g/||`.

#### A3.6 La musique écrite après le dernier signe de reprise est toujours jouée
- Rappel : abcjs ne joue une seule note écrite après le dernier `:|` (B2) ; nous si. abc2midi la jouait.

### A4. Les liaisons sont faites dans l'ordre joué
- **L'ABC** : `A2-|:AGEC…` (313) : la note liée au début d'une reprise ne l'est qu'au premier passage.
- **abc2midi** : fait les liaisons une fois pour toutes dans le texte écrit : la note d'arrivée devient un silence…
  rejoué tel quel au 2e passage (une note manque).
- **Nous (et abcjs)** : les liaisons sont faites sur la suite des notes telle qu'elle est jouée (reprises dépliées).
- **Versions** : 234 ; ex. 313, 4699 `|1 B2-:|2 G2||` (le `B2-` se lie au `B` qui recommence la reprise).
- **Liaison sur une barre de reprise ou de fin** (`A2-:|`, `B2-:|2`, DÉCIDÉ le 18-12 : notre lecture) : la note liée
  l'est à la note que la reprise rejoue, si elle est de même hauteur. abcjs ne liait que si l'analyseur avait marqué
  la note suivante ÉCRITE (celle d'après la barre) : il suit maintenant notre lecture (B10). 70 versions ; ex. 5828
  `cAA A-:|`, 4699, 5970.

### A5. Les altérations valent dans la même octave
- **L'ABC** (norme 2.1) : une altération vaut pour la même note **à la même octave** jusqu'à la barre.
- **abc2midi** : par défaut, pour toutes les octaves (`propagate-accidentals pitch`).
- **Nous (et abcjs)** : même octave seulement.
- **Versions** : 337 ; ex. 212 `A^GAB cdeg|` (abc2midi diésait aussi le `g` aigu, abcjs et nous non) ; 315.

### A6. Rythme pointé entre deux notes de longueurs différentes
- **L'ABC** : `a>b` = la première pointée (×3/2), la seconde divisée (×1/2), quelles que soient leurs longueurs.
- **abc2midi** : n'applique `>` / `<` que si les deux notes ont la même longueur ; sinon rien.
- **Nous (et abcjs)** : appliqué toujours.
- **Versions** : 271 ; ex. 512, 316 `F>E D>||` puis `A/|…` (le `>` touche le `D` et la levée `A/` de la partie
  suivante — c'est ce qui est écrit).
- Restant : un `>` tout à la fin de l'air, sans note après : nous ne pointons rien ; abcjs pointe la dernière note (C7).

### A7. Staccato, point d'orgue, ornements : la note garde sa longueur (DÉCIDÉ le 17-12 ; ornements en paramètre le 18-12)
Décision de l'utilisateur : la lecture d'abcjs pour le staccato et le point d'orgue, et la note simple pour `R` / `T`,
pour l'accord avec abcjs et pour la mélodie telle qu'on l'entend.
- **Staccato `.`** (et `'` isolé, que abc2midi lit comme « respiration ») : abc2midi = moitié note + moitié silence ;
  abcjs = la note garde sa place (le son est raccourci de 40 % à l'écoute, pas la durée) ; nous = longueur entière.
  1 143 versions ; ex. 282 `E2 .B2 E2 .B2|`, 573 `(3.A.B.A`.
- **Point d'orgue `H`** : abc2midi double la note ; abcjs non ; nous non. 226 versions ; ex. 3769 `Hc'b`, 4426.
- **`R` (roulé) et `T` (trille)** : abc2midi : roulé = 5 notes (note, voisine haute, note, voisine basse, note), trille
  = notes alternées d'au plus 1/10 s ; abcjs : roulé = la note répétée 4 fois brève, trille = alternance rapide ; nous :
  la note simple, comme `~` (décision du 16-12 sur les ornements). 504 versions ; ex. 2075 `ABde Tf2 ed`, 2318.
- **Mordants `M` et `P`** (et `!mordent!`, `!lowermordent!`, `!uppermordent!`, `!pralltriller!`, `!turn!`, et `t`, le
  `trillh` d'abcjs) : abcjs en fait des notes brèves (note, voisine, note) ; nous : la note simple (18-12).
- **Les ornements sont un PARAMÈTRE (décision du 18-12)**, des deux côtés, pour pouvoir changer d'avis plus tard :
  `plain` = la note simple, de sa longueur ; `played` = joués comme abcjs les joue (notes de 1/32 : roulé = la note
  répétée, trille = alternance avec le ton au-dessus, mordants, `turn`). **L'index de reconnaissance lit `plain`**
  (ses contours n'ont pas changé d'un octet), **le lecteur abcjs de l'appli joue `played`** (on entend les ornements
  écrits). Pourquoi : la reconnaissance compare des notes entendues sans ornements (on ne joue pas tous les mêmes),
  alors que l'accompagnement doit faire entendre ce qui est écrit. Où : notre lecteur `contour(…, unit, ornaments)` et
  `contourOfAbc(abc, ornaments)` (`"played"`, sinon `plain` par défaut) ; abcjs `setUpAudio({ ornaments: 'plain' })`
  (sinon `played` par défaut). Avec le même réglage, les deux lecteurs sont d'accord (compare-orn.mjs, 18-12) :
  55 526 / 55 958 versions en `plain`, 55 480 en `played`.

### A8. Le contour garde la mélodie : première voix, note la plus haute des accords (DÉCIDÉ le 17-12)
- **midi.py** (FolkFriend) lisait les pistes MIDI l'une APRÈS l'autre : la voix 2 était ajoutée à la suite de la
  voix 1 (une 2e voix, une basse ou une harmonie devenaient une 2e « mélodie » collée au bout). Et il jouait toutes les
  notes d'un accord l'une après l'autre (une noire à 3 sons = 3 noires de suite).
- **Nous** : le contour ne tient que **la première voix** (la première écrite : `V:1`, ou la voix sans `V:`), et pour
  un accord `[…]` **sa note la plus haute**, une fois, de la longueur de l'accord. C'est la mélodie qu'on joue et
  qu'on entend en séance.
- **Pourquoi** : l'accord avec la mélodie (et avec abcjs, comparé de la même façon).
- **Versions** : 222 à plusieurs voix, 1 785 avec des accords ; ce choix change 2 051 contours. Ex. 10573 (deux voix
  entrelacées `V:1` / `V:2` : seule la voix 1 compte), 166 (`[EA,2]F` : le `E` seul).

### A9. `R: hornpipe` ne change plus les notes (29-12)
- **abc2midi** : sous un `R: hornpipe`, joue chaque paire de croches égales comme si un `>` était écrit (4/3 puis 2/3
  de croche), en 4/4 comme en 2/4 (en doubles). Le contour ne comptant que des croches entières, la 1re note en prenait
  deux et la 2e disparaissait : `CDEF GABc` lu `C C E E G G B B`.
- **Nous (et abcjs)** : les notes telles qu'écrites ; `R:` n'a aucun effet.
- **Portée** : les cartes seulement (l'en-tête fabriqué pour une version d'index n'a pas de `R:`). Sur 7 vrais
  enregistrements de hornpipes, la carte n'était jamais reconnue ; elle l'est maintenant à chaque fois.

### A10. Une décoration en fin de ligne, un silence ou un ordre de parties démesuré (29-12)
- **Décoration en fin de ligne** (`CDEF T`, `CDEF|u% commentaire`) : abc2midi lisait au-delà de la fin de la ligne (le
  reste d'une ligne précédente plus longue, ou le commentaire) et le prenait pour de la musique. La fin de la ligne
  arrête la lecture.
- **`Z10000000`, `P:(A9999)9999`** : 1 000 mesures de silence et 1 000 parties au plus (une faute de frappe prenait
  jusqu'à 1,5 Go de mémoire). Ni l'un ni l'autre n'est dans le contour.

### A11. Un en-tête incomplet (cartes seulement, 29-12)
- **L'ABC** : tapé à la main ou collé d'un message, sans `X:`, sans `K:`, ou avec une clé illisible (`K:g`).
- **abc2midi** : ne lit rien sans `X:` ni `K:` valide ; la carte n'était jamais reconnue.
- **Nous (et abcjs)** : la lecture d'abcjs — sans `X:`, un seul air ; sans `K:` ou avec une clé illisible, aucune
  altération (`g` peut vouloir dire sol majeur ou sol mineur : on ne choisit pas). Sans `K:`, il faut que la
  première ligne qui n'est pas un champ soit une ligne de musique. Fait avant la lecture, dans
  `src/session/recognition/abcHeader.ts` ; un en-tête que le lecteur sait lire n'est jamais touché.

### A12. Une paire pointée (`G>F`) compte pour deux croches dans le contour (29-12)
- **L'ABC** : `C>D E>F` (ou `C3/2D/`, `C>>D`) : une note plus longue qu'une croche, puis la courte qui la complète à
  deux croches.
- **midi.py (FolkFriend)** : un symbole par croche ; la longue en prenait deux et la courte disparaissait :
  `C C E E`. Un air noté ainsi n'était jamais retrouvé à partir d'un enregistrement où les deux notes s'entendent.
- **Nous** : une croche chacune, `C D E F`. Seul le contour est concerné : les notes lues gardent leurs longueurs
  (accord avec abcjs inchangé). Une brève AVANT sa longue (`G<F`) reste lue comme avant : la lire aussi en deux
  croches ne changeait rien aux airs trouvés.
- **Versions** : 9 405 (surtout polkas, strathspeys, valses, hornpipes) ; ex. 14639, 44068.
- **Mesuré** (18 séances annotées, 703 airs ; 171 solos) : 693 airs trouvés au lieu de 691 en séance, 171 solos au
  lieu de 169, 7 faux noms au lieu de 8, aucun air perdu. Fenêtres où l'air est premier :
  86 de plus, 38 de moins ; pour les hornpipes 44 de plus, 1 de moins. Les séances n'ont que 2 strathspeys (trouvés
  avant comme après) et les solos aucun.
- **En direct** (les 703 premières demi-minutes d'air du banc à froid) : 678 noms justes affichés au lieu de 676, 10
  extraits avec un nom faux au lieu de 11, délai médian inchangé (9,2 s) ; 16 noms plus tôt, 23 plus tard, 540 en
  10 s au plus au lieu de 546 (écart qui peut être dû au hasard).
- **Une carte seule** (les 171 solos, leur air retiré de l'index et remis comme carte avec son ABC) : 168 reconnues au
  lieu de 166, les 9 hornpipes au lieu de 7 (aucun avant A9).
- Garder TOUTES les notes brèves (doubles croches, triolets) avait été mesuré le 17-12 et refusé : il nuit aux séances.

---

## B. Ce qui différait d'abcjs, et ce que le patch abcjs de Cadence a changé (FAIT le 18-12)

Fichiers : `node_modules/abcjs/src/synth/repeats.js` (déjà patché par Cadence), `abc_midi_sequencer.js`,
`abc_midi_flattener.js`. Les quatre premiers sont des **bogues d'abcjs** (accord de l'utilisateur, 17-12).

Tout est fait dans `patches/abcjs+6.7.3.patch` (son ET curseur, `data/abc_tune.js` setupEvents, qui suivent la même
règle), gardé par `src/services/abcjsReading.test.ts`. Accord mesuré (compare.mjs, première voix, note la plus haute) :
54 332 / 55 958 versions avant, **55 526** après (ornements `plain` des deux côtés).

### B1. La 1re fin prend la 1re note de la 2e
- **Cas** : fins `|1 … |2 …` sans `:|` en fin d'air. abcjs joue la 1re note de la 2e fin à la fin de la 1re (puis la
  rejoue). 92 versions ; ex. 3584 (fin de la partie B), 2982 ; petit cas : `C D |1 E F |2 G A ||` → abcjs
  `C D E F G C D G A` au lieu de `C D E F C D G A`.
- **Cause** : `Repeats.resolveRepeats`, au début : « There may be one last set of events after the last interesting
  bar » ajoute `{type: "startRepeat", index: lastSection.index+1}`. Quand la dernière section est un `startEnding`,
  l'indice `index+1` est la 1re NOTE de la 2e fin ; or la fin ouverte qui précède est fermée à `section.index` BORNE
  INCLUSE (`duplicateSpan` va jusqu'à `end` compris) : elle emporte cette note.
- **Correctif** : quand `lastSection.type === 'startEnding'`, pousser le `startRepeat` final à `lastSection.index` (la
  barre) au lieu de `index+1` (la 2e fin devient vide, son contenu est joué par la section finale) — c'est ce que fait
  `repeats.rs` (notre indice +1 tombe sur la marque de fin, pas sur une note).

### B2. Une seule note après le dernier `:|` n'est jamais jouée
- **Cas** : `|: C D :| E` → abcjs `C D C D` (le `E` manque) ; avec deux éléments après (`E F`, ou un `[K:]` puis `E`)
  c'est joué.
- **Cause** : même endroit : `else if (lastSection.index+1 < lastElement)` exige DEUX éléments après la dernière section.
- **Correctif** : `lastSection.index < lastElement` (un élément suffit). (`repeats.rs` : « une note jouable après ».)

### B3. `|:` en début de ligne après une ligne sans barre finale : la dernière note est reprise
- **Cas** : `C D E F` (pas de barre en fin de ligne) puis ligne `|: G A :|` → abcjs `C D E F F G A F G A`.
  60 versions ; ex. 2535 `…|CDEC EDCE` puis `|:G,A,DE FEDC|…`, 2948.
- **Cause** : `abc_midi_sequencer.js`, cas `"bar"` : la barre n'est ajoutée à la voix que si `noteEventsInBar > 0`
  (« don't add two bars in a row »), or `noteEventsInBar` est remis à 0 à chaque nouvelle ligne de portée
  (`var noteEventsInBar = 0;` dans la boucle des voix d'une ligne). La barre `|:` n'est pas ajoutée, et
  `Repeats.addBar` prend `voice.length - 1` = l'indice de la DERNIÈRE NOTE comme début de reprise.
- **Correctif** : ajouter la barre quand le dernier élément de la voix n'est pas déjà une barre (tester
  `voices[voiceNumber][voices[voiceNumber].length-1].el_type !== 'bar'` au lieu de `noteEventsInBar > 0`), ou ne pas
  remettre `noteEventsInBar` à 0 en changeant de ligne.

### B4. Une liaison sans note d'arrivée s'accroche à une note bien plus loin
- **Cas** : `-` entre deux hauteurs différentes (une liaison de phrasé écrite comme une liaison : `(3d-e-f`, `D2- E2`).
  Seul, abcjs l'ignore bien ; mais la liaison reste « en attente » et se colle à la prochaine note de la même hauteur,
  plus loin, dont la durée est ajoutée à la première. 136 versions ; ex. 601 `G2 z2 (3d-e-f|`, 1292 `AD- D2 E2`.
  Nous (comme abc2midi) : pas de liaison, les deux notes jouées.
- **Cause** : `abc_midi_flattener.js`, résolution des liaisons (vers les lignes 290-330) : la table `ties[pitch.pitch]`
  garde un `startTie` non résolu jusqu'à la fin de la voix ; un `startTie` ou `endTie` ultérieur de la même hauteur
  s'y rattache (« We might have three notes tied together »).
- **Correctif** : une liaison ne vaut que vers l'élément NOTE suivant : avant de traiter les hauteurs d'un élément,
  retirer de `ties` (et effacer son `startTie`) toute entrée dont l'élément n'est pas l'élément note précédent.

### B5. L'indice 0 pris pour « non fixé »
- **Cause** : `resolveRepeats` teste `!currentRepeat.common.end` et `!currentRepeat.endings[e].end` : une section qui
  finit à l'élément 0 est prise pour non fermée. Rare.
- **Correctif** : tester `=== undefined`.

### B6. Le `|:` non fermé (choix du 17-12, pas un bogue)
- **Cas** : A3.3. abcjs joue une fois ; nous reprenons quand la fin est unique. 580 versions de désaccord voulu.
- **Correctif à écrire dans `repeats.js`** : noter dans `addBar` aussi les barres de fin de section (`||`, `|]`, `[|`)
  avec leur indice ; dans `resolveRepeats`, avant le reste, pour chaque `startRepeat` venu d'un `bar_left_repeat`, chercher
  la marque suivante : un `endRepeat`, un `bar_dbl_repeat` ou un `startEnding` → rien ; un autre `bar_left_repeat` (ou la
  fin de la voix) → ajouter un `endRepeat` à cet endroit (au `bar_left_repeat`, qui devient alors fin + début, ou au
  dernier élément) ; si une barre de fin de section se trouve avant et qu'AUCUNE note ne la sépare de cet endroit, mettre
  l'`endRepeat` sur cette barre ; si des notes la suivent → rien (ambigu). (Référence : `repair_open_repeats` dans
  `repeats.rs`.)

### B7. Ornements : un paramètre (17-12, puis 18-12, A7)
- abcjs les déplie (`abc_midi_flattener.js` : `noteModification` posé d'après les décorations). Fait : option
  `ornaments` de `setUpAudio` / du synthé ; `'plain'` = pas de `noteModification` (la note simple) ; sinon le jeu
  d'abcjs, inchangé (le défaut de l'appli). Le curseur n'en dépend pas (la note garde sa place).
- Staccato et point d'orgue : abcjs garde déjà la longueur — rien à changer.

### B9. Une partie rejouée l'est dans la tonalité écrite à son début (DÉCIDÉ le 18-12 : notre lecture)
- **Cas** : un `[K:]` (ou `[M:]`) dans une partie reprise : au 2e passage, abcjs gardait la tonalité laissée par la fin
  du 1er (`c2 d2 |: c2 [K:D] c2 :|` → le 1er `c` de la reprise devenait `c#`). 25 versions ; ex. 4646.
- **Fait** : `repeats.js` `duplicateSpan` : tout passage joué après un saut (reprise, fin) commence par la tonalité et
  la mesure écrites juste avant son début, si ce ne sont pas celles en cours (`restoreWritten`). Les correctifs de
  tonalité de la partition (`openingKey`, `lastInline`) ne sont pas touchés.

### B10. Liaison sur une barre de reprise (DÉCIDÉ le 18-12 : notre lecture, A4)
- **Fait** : `abc_midi_flattener.js` : la liaison va à la note JOUÉE juste après, si elle a la même hauteur, marquée ou
  non par l'analyseur (B4 garde : rien plus loin).

### B11. Le curseur avec trois fins
- **Cas** : `|:C D|1 E:|2 F:|3 G||` : son `C D E C D F C D G`, curseur `C D E C D F F G` (il repartait du `:|2`).
- **Fait** : `data/abc_tune.js` setupEvents : un `:|` qui ouvre la fin suivante repart du même début et revient à la
  même 1re fin ; un `:|` qui n'en ouvre pas après elles repasse une fois par le début si de la musique suit (comme le
  son : `|:C D|1 E:|2 F:| G A` → `C D E C D F C D G A`), et ne fait que fermer la dernière fin en fin d'air.

### B7 bis. Voix et accords : rien à changer dans abcjs
- La partition et l'accompagnement gardent toutes les voix et toutes les notes des accords : c'est la musique écrite.
  Seul le CONTOUR de reconnaissance ne garde que la mélodie (A8). Pour comparer les deux lecteurs, on prend côté abcjs
  sa première piste et la note la plus haute de chaque accord ; abcjs, lui, n'a rien à modifier.

### B8. Désaccords restants, non tranchés (classify2.mjs, 18-12 : 432 versions, ornements `plain`)
- divers non expliqués : 122 (245, 7411, 15084) ;
- `>` final sans note après (C7) : la plupart des 113 « rythme pointé » — 316, 1658 ;
- n-olets rares : `(5`, `(9` (le « dans le temps de » par défaut diffère), `(3:2:1` (abcjs étire plus de notes que les
  `r` écrites) : 93 versions — 3607, 4123, 4398 ;
- accords contenant du texte `["2x"dD]` et autres : 38 ; reprises : 22 (ABC malformé : `M:6/8` écrit au milieu d'une
  ligne, lu `M` = mordant, 13804 ; 18386) ; liaisons : 17 + 8 (dans des accords, altération portée par une liaison) ;
  une note de plus d'un côté ou de l'autre : 7 + 7 ; voix : 4 ; abcjs échoue : 1 (15377) ;
- une seule version moins bien qu'avant : 43839 (`A6|1 -A4` : la marque de liaison écrite après le `|1`, que abcjs
  attache au `A6`, donc aussi au 2e passage ; nous à la 1re fin seulement).
- En `played`, 46 versions de plus : surtout du texte pris pour de la musique (`(cut)` lu `c`, `u`, `t` = trille
  par abcjs), des notes d'ornement qui débordent sur la note suivante de même hauteur (trille sur un triolet), un
  ornement sur une note liée (abcjs l'étend à toute la liaison, nous le jouons simple).

---

## C. Ce qui n'est PAS réparé (lu tel qu'écrit), et pourquoi

### C1. `|:` non fermé dont la fin est ambiguë
- Un `||` suivi de notes avant le `|:` suivant (ou la fin) : la reprise finit-elle au `||` ou plus loin ? Plusieurs
  lectures → joué une fois. 32 versions ; ex. 16871.

### C2. Accord `[` jamais refermé
- Tout le reste de l'air devient « un accord » (abc2midi et nous : toutes ses notes empilées). Impossible de savoir où
  l'accord devait finir. 41 versions ; ex. 19840 `…:|[ 2 CBCA Bde||` (le `[ 2` voulait être une 2e fin).

### C3. Apostrophe isolée
- Un `'` qui n'est pas après une note (abc2midi : décoration « respiration »). Rien n'est réparé : la note suivante est
  jouée normalement (lecture A7 actuelle). 7 versions ; ex. 1300 `fad'e 'f'd'ag`.

### C4. Ligne vide au milieu
- Termine l'air (règle ABC) : ce qui suit peut être une variante, une 2e voix ou du texte, sens différent chaque fois.
  3 versions : 48928 (l'air puis, après la ligne vide, une variante complète), 53843, 58815.

### C5. Fragments faits seulement de fins
- `|2 AB/c/d …||` puis `[2 cBc …||` sans partie commune ni reprise (16425, 19452) : lu tel qu'écrit (joué une fois).

### C6. Un chiffre de fin sans barre devant
- `1 ~d3e dAeA|…` en début de ligne sans `|` (443 Rudolph's Fancy) : ni abc2midi ni abcjs n'y voient une fin ; nous
  non plus (le chiffre est ignoré).

### C7. `>` en fin d'air, sans note après
- Rien à pointer : la dernière note garde sa longueur (abcjs la pointe). Ex. 316, 1658.

### C8. Notes d'un accord de longueurs différentes
- `[C2E4]` : abc2midi, abcjs et nous donnent à toutes les notes de l'accord la longueur de la PREMIÈRE (ici 2 pour les
  deux) : la longueur écrite des autres est perdue. Ce n'est pas un écart, mais c'est la réponse à « pourquoi ma note
  longue dans l'accord est-elle courte ? » (écrire la longueur après le `]` : `[CE]2`).
