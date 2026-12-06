import type { User } from '../types';
import { tIn, type Lang } from './i18nService';
import { generateId } from '../utils';

const SUPPORTED_LANGS: Lang[] = ['en', 'fr'];

export function detectLanguage(): Lang {
  const code = (navigator.language ?? 'en').split('-')[0]!.toLowerCase();
  return (SUPPORTED_LANGS.includes(code as Lang) ? code : 'en') as Lang;
}

/** The language of the screens that come before any user is open — the
 *  welcome screen and the recovery screen — as chosen there, else the
 *  browser's. A new user starts in it; once a user is open, theirs applies. */
const LS_WELCOME_LANG = 'cadence_welcome_lang';

export function welcomeLanguage(): Lang {
  const stored = localStorage.getItem(LS_WELCOME_LANG);
  return SUPPORTED_LANGS.includes(stored as Lang) ? stored as Lang : detectLanguage();
}

export function setWelcomeLanguage(lang: Lang): void {
  localStorage.setItem(LS_WELCOME_LANG, lang);
}

/** Ensure all required fields are present on the user. Mutates in place. */
export function ensureCurrentUser(user: User): void {
  if (!user.id)       user.id       = generateId();
  if (!user.name)     user.name     = 'Default';
  if (!user.language) user.language = detectLanguage();
  if (user.availabilityThreshold === undefined) user.availabilityThreshold = 0.9;
  if (user.weightByImportance    === undefined) user.weightByImportance    = true;
  if (user.forgettingRate        === undefined) user.forgettingRate        = 1;
  if (!user.profileIds)   user.profileIds   = [];
  if (!user.profiles)     user.profiles     = {};
  if (!user.cards)        user.cards        = {};
  if (!user.decks)        user.decks        = {};
  if (!user.cardWorks)    user.cardWorks    = {};
  if (!user.folders)      user.folders      = {};
  if (!user.rootFolderIds) user.rootFolderIds = [];
  if (!user.rootDeckIds)   user.rootDeckIds   = [];
}

/** Ensure the user has at least one profile and a valid currentProfileId. */
export function ensureCurrentProfile(user: User): void {
  if (!user.profiles)   user.profiles   = {};
  if (!user.profileIds) user.profileIds = [];

  if (user.profileIds.length === 0) {
    // Carries the id the user had when it was made — on a device whose user
    // was later renamed to its Drive identity (identityRename.ts), an OLD id.
    // Deliberately left so: it lives in the synced data, and a profile id is
    // a name, not a reference to the user.
    const profileId = `${user.id}-default`;
    // In the user's language, and only here, at creation (2026-09-17): a French
    // user used to see "Default" in the header from day one. A name is data —
    // it syncs and it can be edited — so profiles created before stay as they
    // are; renaming every "Default" found would also rename the ones a user
    // chose to call that.
    user.profiles[profileId] = { id: profileId, name: tIn(user.language ?? detectLanguage(), 'settings.profiles.defaultName') };
    user.profileIds          = [profileId];
    user.currentProfileId    = profileId;
  } else if (!user.currentProfileId || !user.profiles[user.currentProfileId]) {
    user.currentProfileId = user.profileIds[0]!;
  }
}

/** Whether the bottom bar names its icons, when the user has said nothing.
 *  Absence means YES — the labels are there for whoever does not know the
 *  icons yet — so the setting writes both values explicitly and every read
 *  comes through `navLabels`. */
export const NAV_LABELS_BY_DEFAULT = true;

export function navLabels(user: { navLabels?: boolean }): boolean {
  return user.navLabels ?? NAV_LABELS_BY_DEFAULT;
}

export function updateUser(user: User, patch: Partial<Omit<User, 'id'>>): void {
  Object.assign(user, patch);
}
