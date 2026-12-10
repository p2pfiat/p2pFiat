// Where the app links a Nostr profile. njump.me is a read-only profile viewer: no login, no
// signing, nothing to run in the user's browser. Change it here, in one place.
export const NOSTR_PROFILE_BASE = "https://njump.me/";

/** The web page of a Nostr profile by its npub (`npub1…`). */
export function nostrProfileUrl(npub) {
  return `${NOSTR_PROFILE_BASE}${String(npub || "").trim()}`;
}
