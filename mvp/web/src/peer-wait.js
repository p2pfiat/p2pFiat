// How long this app waits for the app of another user. An LP is a server that is always there; the other
// user's app may be a phone that has just been picked up, or that loses its connection for a moment. An
// answer within PEER_ANSWER_MS is soon enough at every step that Arkade does not put its own clock on.
// Pure, so it can be unit-tested in Node.
import { isTimeoutError } from "./close-recovery.js";

/** The other side may take this long to answer. */
export const PEER_ANSWER_MS = 30_000;

/**
 * Options of `callLp` for a step with another user. Asked again every few seconds: an app that comes back
 * hears only what is sent from then on.
 */
export const PEER_CALL = { timeoutMs: PEER_ANSWER_MS + 10_000, retryDelaysMs: [4_000, 8_000, 12_000, 17_000, 22_000, 27_000, 32_000] };
/** The same for the step at which the other app also waits for Arkade, usually 15 to 25 seconds. */
export const PEER_SUBMIT_CALL = { ...PEER_CALL, timeoutMs: PEER_ANSWER_MS + 30_000 };
/** Inside a batch Arkade waits for nobody: ask again sooner. */
export const PEER_BATCH_CALL = { timeoutMs: 25_000, retryDelaysMs: [3_000, 6_000, 9_000, 13_000, 18_000] };
/** Just before this app confirms a batch: is the other app there now? */
export const PEER_READY_CALL = { timeoutMs: 5_000, retryDelaysMs: [2_000] };

/** So many batches a renewal tries, when the other app was away at a moment that costs nothing. */
export const PEER_RENEW_TRIES = 3;

/** Whether `err` says that the other app was not heard, not that it refused. */
export const isPeerSilent = (err) => err?.code === "NIP17_NO_RELAY" || isTimeoutError(err);
