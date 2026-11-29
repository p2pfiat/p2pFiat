// Offers and LP replies come from other people and end up in the page, next to the wallet's keys.
// None of their fields needs markup, so anything that contains some is refused where it enters.
// Pure and DOM-free so it can be unit-tested in Node.

const MARKUP = /[<>"`]/;

/** True when any string (keys included) anywhere in `value` could be read as HTML. */
export function containsMarkup(value, depth = 0) {
  if (typeof value === "string") return MARKUP.test(value);
  if (!value || typeof value !== "object") return false;
  if (depth > 12) return true; // deeper than anything we expect: refuse rather than not look
  return Object.entries(value).some(([k, v]) => MARKUP.test(k) || containsMarkup(v, depth + 1));
}

/** A message from elsewhere, safe to show. */
export function stripMarkup(text) {
  return String(text ?? "").replace(/[<>"`]/g, "");
}
