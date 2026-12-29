import { useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { AppContext, Route, SessionRating } from '../types';
import { showModal, renderModalBody, MODAL_W } from './modal';
import { t } from '../services/i18nService';
import { CARD_TYPE_TUNE, isTuneset } from '../services/cardTypeService';
import { cardScoreIndex } from '../services/abcService';
import { liveScreenActive, importScreenActive } from '../session/ui/sessionModule';
import { setDetectionOn } from '../session/detections';
import { EXTENSIONS, type ExtensionId, theSessionOffered, irishTuneInfoOffered, tuneAnalyserOffered, trendingOffered, transcriptionOffered } from '../services/extensions';
import { setup as transcriptionSetup } from '../transcription/ui/state';
import { offeredModules } from './pinnedModule';
import { MusicNoteIcon, CheckIcon, RatingIcon } from './icons';
import { ratingWord } from './ratingLabel';
import { Segmented } from './ui';
import { offeredScenarios, scenarioDone, anyScenarioPending, type Scenario } from '../walkthrough/scenarios';
import { isNative } from '../native/platform';

type SectionStyle = 'definition' | 'logic' | 'metrics';
/** The lines of a section that an extension brings: drawn apart, in a box
 *  named after it, under the section's own lines. */
type ExtensionLines = { ext: ExtensionId; items: string[] };
/** `extension`: one box, or several — the Music extension's and the Irish
 *  one's under the same section (the guide's "For musicians"). */
type HelpSection = { heading: string; items: string[]; extension?: ExtensionLines | ExtensionLines[]; style?: SectionStyle };

// ── Extensions ───────────────────────────────────────────────────────────────
// What an extension offers is only explained while it is offered (2026-10-26):
// a user who never switched on Irish music is not taught TheSession, and one
// who did sees those lines set apart, so the core of Cadence reads on its own.
// A line goes when its option is off; a box with no line left goes with it.
// What only shows on data the extension once made — an imported card's badge
// — stays plain: that help opens on the thing itself, which is still there.

function irish(...lines: (string | false)[]): ExtensionLines {
  return { ext: 'irishTrad', items: lines.filter((l): l is string => !!l) };
}

/** The Music extension's lines (2026-11-28: the Transcription module). */
function music(...lines: (string | false)[]): ExtensionLines {
  return { ext: 'music', items: lines.filter((l): l is string => !!l) };
}

/** A section's boxes, however it gave them. */
function boxesOf(section: HelpSection): ExtensionLines[] {
  return section.extension === undefined ? [] : Array.isArray(section.extension) ? section.extension : [section.extension];
}

/** The import sources the extension offers, in one line: TheSession always
 *  comes with it, irishtune.info only when ticked. */
function importLine(theSessionOnly: string, withIti: string): string | false {
  return theSessionOffered() && (irishTuneInfoOffered() ? withIti : theSessionOnly);
}

/** A section the extension emptied of every line has nothing left to say. */
function nonEmpty(sections: HelpSection[]): HelpSection[] {
  return sections.filter(s => s.items.length > 0 || boxesOf(s).some(b => b.items.length > 0));
}

// ── What each screen explains ────────────────────────────────────────────────
// Rewritten from the running app on 2026-09-15, for the public release: one
// help per screen a user can actually be looking at, and nothing about a
// screen they are not. That is why the analyser splits into four (its library,
// a live recording, a file import, a finished analysis all share one route)
// and why a card only explains tune sets, scores or imports when it IS one —
// a vocabulary card has no business teaching ABC notation.
//
// Every key is written out literally, never built: the i18n test can only check
// the keys it can read, and this file is almost nothing but keys.

/** How a recognised tune reads, wherever a list of them is shown — the live
 *  feed, a file import and a finished analysis all use the same card. */
function detectionSection(): HelpSection {
  return { style: 'metrics', heading: t('help.detection.heading'), items: [t('help.detection.1'), t('help.detection.2'), t('help.detection.3'), t('help.detection.4'), t('help.detection.5'), t('help.detection.6')] };
}

function cardSections(ctx: AppContext, cardId: string): HelpSection[] {
  const card = ctx.user.cards[cardId];
  const isSet = !!card && isTuneset(card);
  const isMusic = !!card && (card.type === CARD_TYPE_TUNE || isSet);
  const imported = !!card?.externalId;
  const hasScore = isMusic || (!!card && cardScoreIndex(card.content.attachments) !== -1);

  return [
    { style: 'definition', heading: t('help.card.what.heading'), items: [t('help.card.what.1'), t('help.card.what.2'), t('help.card.what.3')] },
    { style: 'metrics', heading: t('help.card.metrics.heading'), items: [t('help.card.metrics.1'), t('help.card.metrics.2'), t('help.card.metrics.3'), t('help.card.metrics.4'), t('help.card.metrics.5')] },
    ...(isSet ? [{ style: 'logic' as const, heading: t('help.card.set.heading'), items: [t('help.card.set.1'), t('help.card.set.2'), t('help.card.set.3'), t('help.card.set.4'), t('help.card.set.5')] }] : []),
    ...(imported ? [{ style: 'logic' as const, heading: t('help.card.imported.heading'), items: [t('help.card.imported.1'), t('help.card.imported.2'), t('help.card.imported.3'), t('help.card.imported.4')] }] : []),
    { style: 'logic', heading: t('help.card.content.heading'), items: [t('help.card.content.1'), t('help.card.content.2'), t('help.card.content.3'), t('help.card.content.4')] },
    { style: 'logic', heading: t('help.card.attach.heading'), items: [t('help.card.attach.1'), t('help.card.attach.2'), t('help.card.attach.3'), t('help.card.attach.4')] },
    ...(hasScore ? [{ style: 'logic' as const, heading: t('help.card.abc.heading'), items: [t('help.card.abc.1'), t('help.card.abc.2'), t('help.card.abc.3'), t('help.card.abc.4'), t('help.card.abc.6')], extension: irish(theSessionOffered() && t('help.card.abc.5')) }] : []),
    { style: 'logic', heading: t('help.card.links.heading'), items: [t('help.card.links.1'), ...(isMusic ? [t('help.card.links.2')] : [])],
      extension: irish(isMusic && tuneAnalyserOffered() && t('help.card.links.3'), isSet && setDetectionOn(ctx.user) && tuneAnalyserOffered() && t('help.card.links.4')) },
    { style: 'metrics', heading: t('help.card.history.heading'), items: [t('help.card.history.1'), t('help.card.history.2'), t('help.card.history.3')] },
  ];
}

function getInfoContent(ctx: AppContext): { title: string; sections: HelpSection[] } {
  const route: Route = ctx.route;
  switch (route.view) {

    case 'folder':
      return route.folderId ? {
        title: t('help.context.folder'),
        sections: [
          { style: 'definition', heading: t('help.folder.what.heading'),   items: [t('help.folder.what.1'), t('help.folder.what.2')] },
          { style: 'logic',      heading: t('help.folder.study.heading'),  items: [t('help.folder.study.1')] },
          { style: 'logic',      heading: t('help.folder.manage.heading'), items: [t('help.folder.manage.1'), t('help.folder.manage.2'), t('help.folder.manage.3'), t('help.folder.manage.4'), t('help.folder.manage.5'), t('help.folder.manage.6')] },
          { style: 'metrics',    heading: t('help.folder.list.heading'),   items: [t('help.folder.list.1')] },
        ],
      } : {
        title: t('help.context.home'),
        sections: [
          { style: 'definition', heading: t('help.home.start.heading'),    items: [t('help.home.start.1'), t('help.home.start.2'), t('help.home.start.3')] },
          { style: 'metrics',    heading: t('help.home.stats.heading'),    items: [t('help.home.stats.1'), t('help.home.stats.2'), t('help.home.stats.3'), t('help.home.stats.4')] },
          { style: 'logic',      heading: t('help.home.study.heading'),    items: [t('help.home.study.1'), t('help.home.study.2')] },
          { style: 'logic',      heading: t('help.home.organize.heading'), items: [t('help.home.organize.1'), t('help.home.organize.2'), t('help.home.organize.3'), t('help.home.organize.4')] },
          { style: 'logic',      heading: t('help.home.smartEdit.heading'), items: [t('help.home.smartEdit.1'), t('help.home.smartEdit.2'), t('help.home.smartEdit.3')], extension: irish(tuneAnalyserOffered() && t('help.home.smartEdit.analyses')) },
          { style: 'metrics',    heading: t('help.home.dots.heading'),     items: [t('help.home.dots.1'), t('help.home.dots.2'), t('help.home.dots.3')] },
        ],
      };

    case 'library':
      return {
        title: t('help.context.library'),
        sections: [
          { style: 'definition', heading: t('help.library.what.heading'),   items: [t('help.library.what.1'), t('help.library.what.2'), t('help.library.what.3'), t('help.library.what.4')],
            extension: irish(importLine(t('help.library.what.import'), t('help.library.what.importIti'))) },
          { style: 'logic',      heading: t('help.library.search.heading'), items: [t('help.library.search.1'), t('help.library.search.2'), t('help.library.search.3'), t('help.library.search.4'), t('help.library.search.5'), t('help.library.search.6'), t('help.library.search.7'), t('help.library.search.8')],
            extension: irish(importLine(t('help.library.search.number'), t('help.library.search.numberIti'))) },
          { style: 'logic',      heading: t('help.library.sort.heading'),   items: [t('help.library.sort.1'), t('help.library.sort.2'), t('help.library.sort.3')] },
          { style: 'logic',      heading: t('help.library.select.heading'), items: [t('help.library.select.1'), t('help.library.select.2')], extension: irish(theSessionOffered() && t('help.library.select.3')) },
        ],
      };

    case 'deck':
      return {
        title: t('help.context.deck'),
        sections: [
          { style: 'definition', heading: t('help.deck.what.heading'),       items: [t('help.deck.what.1'), t('help.deck.what.2'), t('help.deck.what.3'), t('help.deck.what.4'), t('help.deck.what.5')] },
          { style: 'metrics',    heading: t('help.deck.metrics.heading'),    items: [t('help.deck.metrics.1'), t('help.deck.metrics.2'), t('help.deck.metrics.3'), t('help.deck.metrics.4'), t('help.deck.metrics.5')] },
          { style: 'logic',      heading: t('help.deck.cards.heading'),      items: [t('help.deck.cards.1'), t('help.deck.cards.2'), t('help.deck.cards.3'), t('help.deck.cards.4'), t('help.deck.cards.5')] },
          { style: 'logic',      heading: t('help.deck.importance.heading'), items: [t('help.deck.importance.1'), t('help.deck.importance.2'), t('help.deck.importance.3')], extension: irish(theSessionOffered() && t('help.deck.importance.tunebooks')) },
        ],
      };

    case 'card':
      return { title: t('help.context.card'), sections: cardSections(ctx, route.cardId) };

    case 'study':
      return {
        title: t('help.context.study'),
        sections: [
          { style: 'definition', heading: t('help.study.how.heading'),     items: [t('help.study.how.1'), t('help.study.how.2'), t('help.study.how.3')] },
          { style: 'definition', heading: t('help.study.ratings.heading'), items: [t('help.study.ratings.1'), t('help.study.ratings.2'), t('help.study.ratings.3'), t('help.study.ratings.4'), t('help.study.ratings.5')] },
          { style: 'logic',      heading: t('help.study.during.heading'),  items: [t('help.study.during.1'), t('help.study.during.2'), t('help.study.during.3'), t('help.study.during.4')] },
          { style: 'logic',      heading: t('help.study.options.heading'), items: [t('help.study.options.1'), t('help.study.options.2'), t('help.study.options.3'), t('help.study.options.4'), t('help.study.options.5')] },
          { style: 'metrics',    heading: t('help.study.end.heading'),     items: [t('help.study.end.1'), t('help.study.end.2'), t('help.study.end.3')] },
        ],
      };

    case 'modules':
      return {
        title: t('help.context.modules'),
        sections: [
          // A picker: what each module is for, and a pointer to its own help.
          // The detail lives in the 'sessions' and 'trending' cases below.
          // Every module comes with an extension: with none switched on, only
          // what a module is and where to get one is left.
          { style: 'definition', heading: t('help.modules.what.heading'), items: [t('help.modules.what.1'), ...(offeredModules().length > 0 ? [t('help.modules.what.2')] : [])] },
          { style: 'logic',      heading: t('help.modules.list.heading'), items: [],
            extension: [
              irish(tuneAnalyserOffered() && t('help.modules.list.1'), trendingOffered() && t('help.modules.list.2'), tuneAnalyserOffered() && t('help.modules.list.3')),
              music(transcriptionOffered() && t('help.modules.list.transcription')),
            ] },
          ...(offeredModules().length > 0 ? [{ style: 'logic' as const, heading: t('help.modules.pin.heading'), items: [t('help.modules.pin.1'), t('help.modules.pin.2')] }] : []),
        ],
      };

    case 'sessions':
      // The same order sessions.tsx decides its screen in: an analysis named in
      // the route wins over a job running in the background.
      if (route.sessionId) {
        return {
          title: t('help.context.sessionSummary'),
          sections: [
            { style: 'definition', heading: t('help.sessionSummary.screen.heading'),    items: [t('help.sessionSummary.screen.1'), t('help.sessionSummary.screen.2'), t('help.sessionSummary.screen.3'), t('help.sessionSummary.screen.4')] },
            { style: 'logic',      heading: t('help.sessionSummary.views.heading'),     items: [t('help.sessionSummary.views.1'), t('help.sessionSummary.views.2')] },
            detectionSection(),
            // The sets only when they are on (an option, off by default).
            ...(setDetectionOn(ctx.user) ? [{ style: 'logic' as const, heading: t('help.sessionSummary.sets.heading'), items: [t('help.sessionSummary.sets.1'), t('help.sessionSummary.sets.2'), t('help.sessionSummary.sets.3')] }] : []),
            { style: 'logic',      heading: t('help.sessionSummary.recording.heading'), items: [t('help.sessionSummary.recording.1'), t('help.sessionSummary.recording.2'), t('help.sessionSummary.recording.3'), t('help.sessionSummary.recording.4')] },
            { style: 'logic',      heading: t('help.sessionSummary.edit.heading'),      items: [t('help.sessionSummary.edit.1')] },
            { style: 'logic',      heading: t('help.sessionSummary.share.heading'),     items: [t('help.sessionSummary.share.1')] },
          ],
        };
      }
      if (liveScreenActive()) {
        return {
          title: t('help.context.sessionsLive'),
          sections: [
            { style: 'definition', heading: t('help.sessionsLive.during.heading'), items: [t('help.sessionsLive.during.1'), t('help.sessionsLive.during.2'), t(isNative() ? 'help.sessionsLive.during.3app' : 'help.sessionsLive.during.3'), t('help.sessionsLive.during.4'), t('help.sessionsLive.during.5')] },
            detectionSection(),
          ],
        };
      }
      if (importScreenActive()) {
        return {
          title: t('help.context.sessionsImport'),
          sections: [
            { style: 'definition', heading: t('help.sessionsImport.during.heading'), items: [t('help.sessionsImport.during.1'), t('help.sessionsImport.during.2'), t('help.sessionsImport.during.3'), t('help.sessionsImport.during.4')] },
            detectionSection(),
          ],
        };
      }
      return {
        title: t('help.context.sessions'),
        sections: [
          { style: 'definition', heading: t('help.sessions.what.heading'),     items: [t('help.sessions.what.1'), t('help.sessions.what.2'), t('help.sessions.what.3')] },
          { style: 'logic',      heading: t('help.sessions.start.heading'),    items: [t('help.sessions.start.1'), t('help.sessions.start.2'), t('help.sessions.start.3'), t('help.sessions.start.4'), t('help.sessions.start.5')] },
          { style: 'logic',      heading: t('help.sessions.analyses.heading'), items: [t('help.sessions.analyses.1'), t('help.sessions.analyses.2'), t('help.sessions.analyses.3'), t('help.sessions.analyses.4'), t('help.sessions.analyses.5'), t('help.sessions.analyses.6')] },
          { style: 'logic',      heading: t('help.sessions.tunes.heading'),    items: [t('help.sessions.tunes.1'), t('help.sessions.tunes.2'), t('help.sessions.tunes.3'), t('help.sessions.tunes.4'), t('help.sessions.tunes.5'), ...(setDetectionOn(ctx.user) ? [t('help.sessions.tunes.6')] : [])] },
        ],
      };

    case 'trending':
      return {
        title: t('help.context.trending'),
        sections: [
          { style: 'definition', heading: t('help.trending.what.heading'),     items: [t('help.trending.what.1'), t('help.trending.what.2'), t('help.trending.what.3')] },
          { style: 'logic',      heading: t('help.trending.settings.heading'), items: [t('help.trending.settings.1'), t('help.trending.settings.2'), t('help.trending.settings.3'), t('help.trending.settings.4')] },
          { style: 'logic',      heading: t('help.trending.list.heading'),     items: [t('help.trending.list.1'), t('help.trending.list.2')] },
        ],
      };

    // The screen on show, as views/transcriptions.tsx decides it: a
    // transcription named in the route, else its setup while one is on, else
    // the list.
    case 'transcriptions':
      if (route.id) {
        return {
          title: t('help.context.transcriptionPage'),
          sections: [
            { style: 'definition', heading: t('help.transcription.score.heading'), items: [t('help.transcription.score.1'), t('help.transcription.score.2'), t('help.transcription.menu.4'), t('help.transcription.score.5'), t('help.transcription.score.4')] },
            { style: 'logic',      heading: t('help.transcription.menu.heading'),  items: [t('help.transcription.menu.2'), t('help.transcription.menu.3')] },
            { style: 'logic',      heading: t('help.transcription.cards.heading'), items: [t('help.transcription.score.3'), t('help.transcription.cards.3'), t('help.transcription.cards.2')] },
          ],
        };
      }
      if (transcriptionSetup.value) {
        return {
          title: t('help.context.transcriptionSetup'),
          sections: [
            { style: 'logic', heading: t('help.transcription.setup.heading'), items: [t('help.transcription.setup.1'), t('help.transcription.setup.2'), t('help.transcription.setup.3'), t('help.transcription.setup.4')] },
          ],
        };
      }
      return {
        title: t('help.context.transcription'),
        sections: [
          { style: 'definition', heading: t('help.transcription.what.heading'),  items: [t('help.transcription.what.1'), t('help.transcription.what.2')] },
          { style: 'logic',      heading: t('help.transcription.start.heading'), items: [t('help.transcription.start.1'), t('help.transcription.start.2'), t('help.transcription.start.4'), t('help.transcription.start.3')] },
          { style: 'logic',      heading: t('help.transcription.list.heading'),  items: [t('help.transcription.list.1'), t('help.transcription.list.2'), t('help.transcription.list.3'), t('help.transcription.list.4')] },
        ],
      };
  }
}

function getGuideSteps(): HelpSection[] {
  return [
    { heading: t('help.guide.s1.heading'),  items: [t('help.guide.s1.1'), t('help.guide.s1.2'), t('help.guide.s1.3'), t('help.guide.s1.4')] },
    { heading: t('help.guide.s2.heading'),  items: [t('help.guide.s2.1'), t('help.guide.s2.2'), t('help.guide.s2.tag'), t('help.guide.s2.3'), t('help.guide.s2.4'), t('help.guide.s2.5')] },
    { heading: t('help.guide.s3.heading'),  items: [t('help.guide.s3.1'), t('help.guide.s3.2'), t('help.guide.s3.3'), t('help.guide.s3.4')] },
    { heading: t('help.guide.s4.heading'),  items: [t('help.guide.s4.1'), t('help.guide.s4.2'), t('help.guide.s4.3'), t('help.guide.s4.4'), t('help.guide.s4.5')],
      extension: irish(importLine(t('help.guide.s4.import'), t('help.guide.s4.importIti'))) },
    { heading: t('help.guide.s5.heading'),  items: [t('help.guide.s5.1'), t('help.guide.s5.2'), t('help.guide.s5.3'), t('help.guide.s5.4')] },
    { heading: t('help.guide.s6.heading'),  items: [t('help.guide.s6.1'), t('help.guide.s6.2'), t('help.guide.s6.3'), t('help.guide.s6.4')] },
    { heading: t('help.guide.s7.heading'),  items: [t('help.guide.s7.1'), t('help.guide.s7.2'), t('help.guide.s7.3'), t('help.guide.s7.4')] },
    { heading: t('help.guide.s8.heading'),  items: [t('help.guide.s8.1'), t('help.guide.s8.2'), t('help.guide.s8.3'), t('help.guide.s8.4')] },
    { heading: t('help.guide.s9.heading'),  items: [t('help.guide.s9.1'), t('help.guide.s9.2'), t('help.guide.s9.3'), t('help.guide.s9.4'), t('help.guide.s9.5'), t('help.guide.s9.6')] },
    { heading: t('help.guide.s10.heading'), items: [t('help.guide.s10.1'), t('help.guide.s10.3'), t('help.guide.s10.4'), t('help.guide.s10.extensions')],
      extension: [
        music(transcriptionOffered() && t('help.guide.s10.transcription')),
        irish(
          theSessionOffered() && t('help.guide.s10.theSession'),
          irishTuneInfoOffered() && t('help.guide.s10.iti'),
          tuneAnalyserOffered() && t('help.guide.s10.analyser'),
          trendingOffered() && t('help.guide.s10.trending'),
        ),
      ] },
    { heading: t('help.guide.s11.heading'), items: [t('help.guide.s11.1'), t('help.guide.s11.2'), t('help.guide.s11.3')] },
  ];
}

// ── Rendering ────────────────────────────────────────────────────────────────

/** Help strings carry three marks and nothing else: `**bold**` for what a
 *  reader scans for — a button's label, the term being defined — a backtick
 *  span for something typed or pressed exactly as written, a key or a bit of
 *  markup, and `[[again]]` `[[hard]]` `[[good]]` `[[easy]]` for a rating's
 *  drawing — the very SVG its buttons show (RatingIcon), in its button's
 *  colour, where the help used to print ✗ △ ○ ✓ as text (2026-11-18, the
 *  user's call). Backtick spans are cut out first and never parsed further,
 *  which is what lets a line show `**gras**` literally. Built as nodes rather
 *  than HTML: these are translations, and nothing in them should be able to
 *  become markup. */
function Rich({ text }: { text: string }) {
  const out: ComponentChildren[] = [];
  text.split(/(`[^`]+`)/).forEach((part, i) => {
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      out.push(
        <code key={i} class="px-1 py-px rounded bg-elevated border border-border font-mono text-2xs text-primary whitespace-nowrap">
          {part.slice(1, -1)}
        </code>,
      );
      return;
    }
    part.split(/(\*\*[^*]+\*\*)/).forEach((seg, j) => {
      if (seg.length > 4 && seg.startsWith('**') && seg.endsWith('**')) {
        out.push(<strong key={`${i}-${j}`} class="font-semibold text-primary">{withRatings(seg.slice(2, -2))}</strong>);
      } else if (seg) {
        out.push(...withRatings(seg));
      }
    });
  });
  return <>{out}</>;
}

const RATING_MARK_COLOR: Record<SessionRating, string> = { again: 'text-danger', hard: 'text-warn', good: 'text-accent', easy: 'text-success' };

/** A run of text with its rating marks drawn. Inline-flex around the SVG — a
 *  block under the base stylesheet — set on the middle of the lower-case
 *  letters (vertical-align: middle). A fixed nudge (-0.15em) centred it on the
 *  capitals instead, and it read as sitting too high (2026-11-18, user's
 *  screenshot). */
function withRatings(text: string): ComponentChildren[] {
  return text.split(/(\[\[(?:again|hard|good|easy)\]\])/).filter(Boolean).map((seg, k) => {
    const m = /^\[\[(again|hard|good|easy)\]\]$/.exec(seg);
    if (!m) return seg;
    const rating = m[1] as SessionRating;
    return (
      <span key={`r${k}`} class={`inline-flex align-middle ${RATING_MARK_COLOR[rating]}`} role="img" aria-label={ratingWord(rating)}>
        <RatingIcon rating={rating} size={14} />
      </span>
    );
  });
}

/** One colour for every kind of section: the success green and the warning
 *  amber used to take turns here as decoration, and both mean something
 *  elsewhere (UI charter, 2026-11-11). The icon still tells the kinds apart. */
const STYLE_ACCENTS: Record<SectionStyle, string> = {
  definition: 'var(--color-accent)',
  logic:      'var(--color-accent)',
  metrics:    'var(--color-accent)',
};

const STYLE_ICONS: Record<SectionStyle, string> = {
  definition: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>`,
  logic:      `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
  metrics:    `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/></svg>`,
};

const FALLBACK_STYLES: SectionStyle[] = ['definition', 'logic', 'metrics'];


/** The extension's lines, boxed and labelled, so they read as an addition to
 *  the section rather than part of it. Bullets drawn by the caller, to match
 *  the section above. */
function ExtensionBox({ lines, bullet }: { lines?: ExtensionLines; bullet: () => ComponentChildren }) {
  if (!lines || lines.items.length === 0) return null;
  const ext = EXTENSIONS.find(e => e.id === lines.ext)!;
  return (
    <div class="mt-2.5 rounded-md border border-irish/35 bg-irish/5 px-2.5 pt-2 pb-2.5">
      <div class="flex items-center gap-1.5 mb-1.5 text-2xs font-semibold text-irish">
        <MusicNoteIcon size={12} />
        <span>{t(ext.labelKey)}</span>
      </div>
      <ul class="flex flex-col gap-1.5 list-none">
        {lines.items.map(item => (
          <li key={item} class="flex gap-2 text-xs leading-relaxed text-primary/75">
            {bullet()}
            <span><Rich text={item} /></span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function InfoBody({ sections }: { sections: HelpSection[] }) {
  return (
    <div class="flex flex-col gap-3">
      {sections.map((section, i) => {
        const sectionStyle = section.style ?? FALLBACK_STYLES[i % FALLBACK_STYLES.length]!;
        const accent = STYLE_ACCENTS[sectionStyle];
        return (
          <div key={section.heading} class="bg-bg border border-border rounded-lg p-3.5" style={{ borderLeft: `3px solid ${accent}` }}>
            <div class="flex items-center gap-2 mb-2">
              <span class="shrink-0 flex items-center" style={{ color: accent }} dangerouslySetInnerHTML={{ __html: STYLE_ICONS[sectionStyle] }} />
              <span class="text-sm font-semibold text-primary">{section.heading}</span>
            </div>
            {section.items.length > 0 && <ul class="flex flex-col gap-1.5 list-none">
              {section.items.map(item => (
                <li key={item} class="flex gap-2 text-xs leading-relaxed text-primary/75">
                  <span class="shrink-0 flex items-center mt-0.5 self-start pt-0.5" style={{ color: accent }}><CheckIcon size={12} /></span>
                  <span><Rich text={item} /></span>
                </li>
              ))}
            </ul>}
            {boxesOf(section).map(lines => <ExtensionBox key={lines.ext} lines={lines} bullet={() => <span class="shrink-0 flex items-center mt-0.5 self-start pt-0.5 text-irish"><CheckIcon size={12} /></span>} />)}
          </div>
        );
      })}
    </div>
  );
}

function GuideBody({ steps }: { steps: HelpSection[] }) {
  return (
    <div class="flex flex-col gap-3">
      {steps.map((step, i) => {
        return (
          <div key={step.heading} class="bg-bg border border-border rounded-lg p-3.5" style={{ borderLeft: '3px solid var(--color-accent)' }}>
            <div class="flex items-center gap-2 mb-2">
              <span class="shrink-0 w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold bg-accent text-white">{i + 1}</span>
              <span class="text-sm font-semibold text-primary">{step.heading}</span>
            </div>
            <ul class="flex flex-col gap-1.5 list-none">
              {step.items.map(item => (
                <li key={item} class="flex gap-2 text-xs leading-relaxed text-primary/75">
                  <span class="text-dim shrink-0 mt-0.5">·</span>
                  <span><Rich text={item} /></span>
                </li>
              ))}
            </ul>
            {boxesOf(step).map(lines => <ExtensionBox key={lines.ext} lines={lines} bullet={() => <span class="text-dim shrink-0 mt-0.5">·</span>} />)}
          </div>
        );
      })}
    </div>
  );
}

/** A tab's label, with the "not done yet" dot when it has one. */
function TabLabel({ label, dot }: { label: string; dot?: boolean }) {
  return <span class="inline-flex items-center gap-1.5">{label}{dot && <NewDot />}</span>;
}

/** "Not done yet" — the same dot as on the ? button. */
function NewDot() {
  return <span class="w-2 h-2 rounded-full bg-accent shrink-0" />;
}

/** The walkthroughs on offer, each started from here: the help closes and
 *  the walkthrough takes over (walkthrough/engine.ts, loaded on demand). */
function ScenarioRow({ s, n }: { s: Scenario; n: number }) {
  const done = scenarioDone(s.id);
  // Not yet possible: it says what it needs instead of what it does.
  const blocked = s.requires && !s.requires.met() ? s.requires.hintKey : null;
  return (
          <div class="bg-bg border border-border rounded-lg p-3.5 flex items-center gap-3">
            <span class={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold ${done ? 'bg-success/15 text-success' : 'bg-accent/15 text-accent'}`}>
              {done ? <CheckIcon size={14} /> : n}
            </span>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 text-sm font-semibold text-primary">
                {t(s.titleKey)}
                {!done && <NewDot />}
              </div>
              <div class="text-xs text-muted leading-relaxed mt-0.5">{t(s.descKey)}</div>
              {blocked && <div class="text-xs text-warn leading-relaxed mt-1">{t(blocked)}</div>}
            </div>
            <button
              class={`shrink-0 text-xs ${done ? 'btn-outline' : 'btn-primary'}`}
              disabled={!!blocked}
              onClick={() => { void import('../walkthrough/engine').then(m => m.startScenario(s.id)); }}
            >
              {t(done ? 'walkthrough.redo' : 'walkthrough.start')}
            </button>
          </div>
  );
}

/** Everyone's walkthroughs, then each extension's in its box — the same box
 *  as its lines in the help, numbered on from the others. */
function WalkthroughBody() {
  const scenarios = offeredScenarios();
  const core = scenarios.filter(s => !s.extension);
  const byExtension = EXTENSIONS
    .map(ext => ({ ext, list: scenarios.filter(s => s.extension === ext.id) }))
    .filter(g => g.list.length > 0);
  let n = core.length;
  return (
    <div class="flex flex-col gap-3">
      <p class="text-xs text-muted leading-relaxed">{t('walkthrough.intro')}</p>
      {core.map((s, i) => <ScenarioRow key={s.id} s={s} n={i + 1} />)}
      {byExtension.map(({ ext, list }) => (
        <div key={ext.id} class="rounded-lg border border-irish/35 bg-irish/5 p-2.5 flex flex-col gap-2.5">
          <div class="flex items-center gap-1.5 px-1 text-2xs font-semibold text-irish">
            <MusicNoteIcon size={12} />
            <span>{t(ext.labelKey)}</span>
          </div>
          {list.map(s => <ScenarioRow key={s.id} s={s} n={++n} />)}
        </div>
      ))}
    </div>
  );
}

type HelpTabId = 'info' | 'guide' | 'walkthrough';

function HelpModalContent({ sections, initialTab }: { sections: HelpSection[]; initialTab: HelpTabId }) {
  const [activeTab, setActiveTab] = useState<HelpTabId>(initialTab);
  const rootRef = useRef<HTMLDivElement>(null);

  // The guide runs long. Switching tabs while scrolled down it would otherwise
  // land the other tab halfway through, with its top out of sight — so the
  // dialog's own scroller goes back to the top on every switch.
  //
  // Found by its overflow style, not by "taller inside than out": the tab row
  // itself overflowed by the 1 px its underlined buttons hung below it, and a
  // size test stopped there and scrolled nothing (measured in a browser).
  const switchTo = (tab: HelpTabId) => {
    setActiveTab(tab);
    let node = rootRef.current?.parentElement ?? null;
    while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
    node?.scrollTo({ top: 0 });
  };

  return (
    <div ref={rootRef} class="flex flex-col gap-4 -mx-5 -my-4">
      {/* The app's segmented control (UI charter, 2026-11-11): these were
          underlined tabs, a fourth way of drawing one. The dot only while the
          tab is not the one open: on the filled button it would not show, and
          the list itself carries one per walkthrough. */}
      <div class="px-5 pt-4">
        <Segmented
          value={activeTab}
          onChange={switchTo}
          options={[
            { value: 'info', label: t('help.tabInfo') },
            { value: 'guide', label: t('help.tabGuide') },
            { value: 'walkthrough', label: <TabLabel label={t('help.tabWalkthrough')} dot={activeTab !== 'walkthrough' && anyScenarioPending()} /> },
          ]}
        />
      </div>
      <div class="px-5 pb-4">
        {activeTab === 'info' ? <InfoBody sections={sections} />
          : activeTab === 'guide' ? <GuideBody steps={nonEmpty(getGuideSteps())} />
          : <WalkthroughBody />}
      </div>
    </div>
  );
}

/** `tab` opens on another tab than the page's own help, which is where the
 *  ? button opens it. */
export function showHelpModal(ctx: AppContext, opts: { tab?: HelpTabId } = {}): void {
  const { title, sections } = getInfoContent(ctx);
  const { el, cleanup } = renderModalBody(<HelpModalContent sections={nonEmpty(sections)} initialTab={opts.tab ?? 'info'} />);
  // Its tabs are gone back and forth between, and are not the same height.
  showModal(t('help.title', { context: title }), el, [], { maxWidth: MODAL_W.l, expandable: true, pinTop: true, onDismiss: cleanup });
}
