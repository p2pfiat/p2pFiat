// What a term that locks the long side means for each side, in words: who can close when, what happens
// when BTC falls, and how it ends. Pure and DOM-free so it can be unit-tested in Node.
import { RENEW_COVER_FALL_PCT } from "./renew-cover.js";
import { renewMomentText } from "./term-renewal.js";

/** At that fall a 2x long has half of its value left, and the short's app wants a new long (see renew-cover.js). */
const longAtFall = (currency) =>
  `If BTC falls ${RENEW_COVER_FALL_PCT}%, the other side normally closes, also when you want to stay. You then get back about half of the ${currency} value you put in.`;

/**
 * The rules under an order. `term`: in words; `renews`: whether the app renews the protection of new
 * positions by itself. `renewLeftPct`: with how much of the term of `termSecs` left it renews that, in %; 0 is never.
 */
export function lockedRules({ side, term, termSecs = 0, currency, renews, renewLeftPct = 0 }) {
  return side === "short"
    ? [
        `🔒 The other side cannot close for ${term}. You can close at any time, but you do not get the opening fee back.`,
        renews
          ? `If BTC falls ${RENEW_COVER_FALL_PCT}%, the app renews your protection by itself while it is open: you get a new position at the price of then, with its own yield, term and opening fee. Without a good offer, or when the other side does not sign along, you decide.`
          : `If BTC falls ${RENEW_COVER_FALL_PCT}%, half of your protection is used up. The app tells you, and you can renew it: you get a new position at the price of then, with its own yield, term and opening fee. Renewing by itself is switched off.`,
        "Without a renewal you are protected until BTC has fallen about 50%. Below that you get all the bitcoin in the position, which is then worth less than your amount.",
        renewLeftPct
          ? `The app renews the term by itself ${renewMomentText(renewLeftPct, termSecs)}, when it is open and the yield of a new offer pays its opening fee back. Otherwise the yield stops after ${term} and the other side can close.`
          : `After ${term} the yield stops and the other side can close. The app does not renew it: that is switched off.`,
      ]
    : [
        `🔒 You cannot close for ${term}, in rare cases up to a month longer. The other side can close at any time; you keep the opening fee.`,
        longAtFall(currency),
        "If BTC falls about 50% and nobody closed, your money is gone.",
        `After ${term} you pay nothing more and can close when you like.`,
      ];
}

/** The same for an order of an LP: nobody sits at its screen, so it stays in a position until the other side acts. */
export function lpRules({ side, term, currency }) {
  return side === "short"
    ? [
        `🔒 The other side cannot close for ${term}. The LP stays in the position, and does not get the opening fee back.`,
        `The LP does not renew the protection of its ${currency} value when BTC falls: below about 50% it gets all the bitcoin in the position, which is then worth less than the amount.`,
        `After ${term} the yield stops, and the other side can close when it likes.`,
      ]
    : [
        `🔒 The LP cannot close for ${term}, in rare cases up to a month longer. The other side can close at any time; the LP keeps the opening fee.`,
        `If BTC falls ${RENEW_COVER_FALL_PCT}%, the other side normally closes. The LP then gets back about half of the ${currency} value it put in.`,
        "If BTC falls about 50% and nobody closed, that money is gone.",
        `After ${term} the LP pays nothing more.`,
      ];
}

/** Asked before a long is locked for a term. `termSecs` from now. */
export function lockLongText(termSecs, currency, nowMs = Date.now()) {
  return `You will be long and locked until about ${new Date(nowMs + Number(termSecs) * 1000).toLocaleString()}: you cannot close before that. In rare cases it takes up to a month longer. The other side can close at any time.\n\n${longAtFall(currency)}\n\nGo on?`;
}
