// Short-range acoustic token modem using 16-FSK tones (1.8–5.2 kHz) and Goertzel decoding.
// Pure DSP core is DOM-free and Node-testable; browser Web Audio helpers stay cleanly separated.

export const PAYLOAD_BYTES = 5;
export const PREAMBLE_FREQS = [1800, 2000];
export const DATA_FREQS = Array.from({ length: 16 }, (_, i) => 2200 + i * 200);
export const ALL_FREQS = [...PREAMBLE_FREQS, ...DATA_FREQS];
export const SYMBOL_MS = 55;
export const TONE_MS = 45;
export const STEP_MS = 11;

const FRAME_NIBBLES = (PAYLOAD_BYTES + 2) * 2; // 5 payload bytes + 2 CRC bytes = 14 nibbles
const SYMBOL_STEPS = Math.round(SYMBOL_MS / STEP_MS); // 5 steps per symbol
const MIN_SNR_RATIO = 6;
const MIN_SIGNAL_POWER = 1e-8;

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF). */
export function crc16Ccitt(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** Encode a 5-byte token + CRC-16 into 14 nibbles (high nibble then low nibble per byte). */
export function packAcousticFrame(token5Bytes) {
  if (!(token5Bytes instanceof Uint8Array) || token5Bytes.length !== PAYLOAD_BYTES) {
    throw new Error(`Expected ${PAYLOAD_BYTES}-byte token`);
  }
  const crc = crc16Ccitt(token5Bytes);
  const frame = new Uint8Array(PAYLOAD_BYTES + 2);
  frame.set(token5Bytes, 0);
  frame[PAYLOAD_BYTES] = (crc >> 8) & 0xff;
  frame[PAYLOAD_BYTES + 1] = crc & 0xff;
  const nibbles = new Array(FRAME_NIBBLES);
  for (let i = 0; i < frame.length; i++) {
    nibbles[i * 2] = (frame[i] >> 4) & 0x0f;
    nibbles[i * 2 + 1] = frame[i] & 0x0f;
  }
  return nibbles;
}

/** Reconstruct 5 payload bytes from 14 nibbles and verify CRC-16; returns null on corruption. */
export function unpackAcousticFrame(nibbles14) {
  if (!Array.isArray(nibbles14) || nibbles14.length !== FRAME_NIBBLES) return null;
  const bytes = new Uint8Array(PAYLOAD_BYTES + 2);
  for (let i = 0; i < bytes.length; i++) {
    const hi = nibbles14[i * 2];
    const lo = nibbles14[i * 2 + 1];
    if (!Number.isInteger(hi) || !Number.isInteger(lo) || hi < 0 || hi > 15 || lo < 0 || lo > 15) {
      return null;
    }
    bytes[i] = (hi << 4) | lo;
  }
  const payload = bytes.slice(0, PAYLOAD_BYTES);
  const crc = (bytes[PAYLOAD_BYTES] << 8) | bytes[PAYLOAD_BYTES + 1];
  return crc16Ccitt(payload) === crc ? payload : null;
}

/** Synthesize Hann-windowed 16-FSK PCM samples (16 symbols * 55ms = 880ms). */
export function encodeAcousticPcm(token5Bytes, { sampleRate = 48_000, gain = 0.22 } = {}) {
  const nibbles = packAcousticFrame(token5Bytes);
  const freqs = [...PREAMBLE_FREQS, ...nibbles.map((n) => DATA_FREQS[n])];
  const symLen = Math.round((sampleRate * SYMBOL_MS) / 1000);
  const toneLen = Math.round((sampleRate * TONE_MS) / 1000);
  const out = new Float32Array(freqs.length * symLen);

  for (let s = 0; s < freqs.length; s++) {
    const freq = freqs[s];
    const base = s * symLen;
    const denom = Math.max(1, toneLen - 1);
    for (let i = 0; i < toneLen; i++) {
      const win = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
      out[base + i] = win * gain * Math.sin((2 * Math.PI * freq * i) / sampleRate);
    }
  }
  return out;
}

/** Single-bin normalized Goertzel power over `samples[offset..offset+len)`. */
export function goertzelPower(samples, offset, len, freq, sampleRate) {
  const k = (len * freq) / sampleRate;
  const omega = (2 * Math.PI * k) / len;
  const coeff = 2 * Math.cos(omega);
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < len; i++) {
    s0 = samples[offset + i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return power / (len * len);
}

function bytesHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * Streaming acoustic FSK decoder. Processes incoming Float32Array PCM chunks in 11ms steps,
 * aligns on the 1800 -> 2000 Hz preamble peak, decodes 14 data symbols, checks CRC-16, and
 * emits deduplicated 5-byte tokens.
 */
export function createAcousticDecoder({ sampleRate = 48_000, onToken, dedupeMs = 2_000, now = () => Date.now() } = {}) {
  const stepSamples = Math.max(1, Math.round((sampleRate * STEP_MS) / 1000));
  const toneSamples = Math.max(8, Math.round((sampleRate * TONE_MS) / 1000));
  const seenAt = new Map();

  let buf = new Float32Array(0);
  let stepIndex = 0;
  let lastP0Step = -999;
  let p1Sync = null; // { bestStep, bestPower, endStep }
  let collecting = null; // { nextStep, nibbles }

  const reset = () => {
    buf = new Float32Array(0);
    stepIndex = 0;
    lastP0Step = -999;
    p1Sync = null;
    collecting = null;
  };

  const evaluateWindow = (offset) => {
    const powers = new Float64Array(ALL_FREQS.length);
    let total = 0;
    let bestIdx = 0;
    let bestPower = -1;
    for (let i = 0; i < ALL_FREQS.length; i++) {
      const p = goertzelPower(buf, offset, toneSamples, ALL_FREQS[i], sampleRate);
      powers[i] = p;
      total += p;
      if (p > bestPower) {
        bestPower = p;
        bestIdx = i;
      }
    }
    const avgOther = Math.max(1e-18, (total - bestPower) / (ALL_FREQS.length - 1));
    const dominant = bestPower > MIN_SIGNAL_POWER && bestPower > MIN_SNR_RATIO * avgOther;

    let bestDataIdx = 0;
    let bestDataPower = -1;
    for (let i = 2; i < ALL_FREQS.length; i++) {
      if (powers[i] > bestDataPower) {
        bestDataPower = powers[i];
        bestDataIdx = i - 2;
      }
    }
    return { bestIdx, bestPower, dominant, powers, bestDataIdx };
  };

  const emitIfFresh = (payload) => {
    const key = bytesHex(payload);
    const ts = now();
    for (const [k, at] of seenAt) {
      if (ts - at > dedupeMs) seenAt.delete(k);
    }
    const prevAt = seenAt.get(key);
    if (prevAt !== undefined && ts - prevAt < dedupeMs) return;
    seenAt.set(key, ts);
    onToken?.(payload);
  };

  const pushSamples = (chunk) => {
    if (!chunk || chunk.length === 0) return;
    const merged = new Float32Array(buf.length + chunk.length);
    merged.set(buf, 0);
    merged.set(chunk, buf.length);
    buf = merged;

    let cursor = 0;
    while (cursor + toneSamples <= buf.length) {
      const w = evaluateWindow(cursor);

      if (collecting) {
        if (stepIndex === collecting.nextStep) {
          collecting.nibbles.push(w.bestDataIdx);
          if (collecting.nibbles.length === FRAME_NIBBLES) {
            const payload = unpackAcousticFrame(collecting.nibbles);
            collecting = null;
            if (payload) emitIfFresh(payload);
          } else {
            collecting.nextStep += SYMBOL_STEPS;
          }
        }
      } else if (p1Sync) {
        if (w.powers[1] > p1Sync.bestPower) {
          p1Sync.bestPower = w.powers[1];
          p1Sync.bestStep = stepIndex;
        }
        if (stepIndex >= p1Sync.endStep) {
          collecting = { nextStep: p1Sync.bestStep + SYMBOL_STEPS, nibbles: [] };
          p1Sync = null;
        }
      } else {
        if (w.dominant && w.bestIdx === 0) {
          lastP0Step = stepIndex;
        } else if (w.dominant && w.bestIdx === 1 && stepIndex - lastP0Step >= 3 && stepIndex - lastP0Step <= 7) {
          p1Sync = { bestStep: stepIndex, bestPower: w.powers[1], endStep: stepIndex + 2 };
          lastP0Step = -999;
        }
      }

      cursor += stepSamples;
      stepIndex++;
    }
    if (cursor > 0) buf = buf.slice(cursor);
  };

  return { pushSamples, reset };
}

/** Clear user-facing message when browser microphone capture cannot start. */
export function micErrorText(err) {
  switch (err?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Microphone permission denied — allow mic access or enter the short code below.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone found — enter the receiver's short code below instead.";
    case "NotReadableError":
      return "Microphone is busy in another app — enter the short code below instead.";
    default:
      return `Microphone unavailable${err?.message ? ` (${err.message})` : ""} — use the short code below.`;
  }
}

/** Play a 5-byte nearby token once on the given Web Audio `AudioContext`. */
export async function playAcousticToken(token5Bytes, audioCtx) {
  if (!audioCtx) throw new Error("AudioContext required");
  if (audioCtx.state === "suspended") await audioCtx.resume();
  const pcm = encodeAcousticPcm(token5Bytes, { sampleRate: audioCtx.sampleRate });
  const buffer = audioCtx.createBuffer(1, pcm.length, audioCtx.sampleRate);
  buffer.copyToChannel(pcm, 0);
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioCtx.destination);
  src.start();
  return buffer.duration;
}

/**
 * Open the device microphone and listen for acoustic Pay Nearby tokens.
 * Returns an idempotent `stop()` function that releases the mic and AudioContext.
 */
export function startAcousticListen({ onToken, onError, onStop } = {}) {
  let stream = null;
  let audioCtx = null;
  let source = null;
  let processor = null;
  let muteGain = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { processor?.disconnect(); } catch {}
    try { muteGain?.disconnect(); } catch {}
    try { source?.disconnect(); } catch {}
    try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
    try { audioCtx?.close(); } catch {}
    stream = null;
    audioCtx = null;
    source = null;
    processor = null;
    muteGain = null;
    onStop?.();
  };

  const start = async () => {
    if (!navigator?.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not supported in this browser");
    }
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) throw new Error("Web Audio is not supported in this browser");

    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    if (stopped) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    audioCtx = new AudioCtx();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    if (stopped) return;

    const decoder = createAcousticDecoder({ sampleRate: audioCtx.sampleRate, onToken });
    source = audioCtx.createMediaStreamSource(stream);
    processor = audioCtx.createScriptProcessor(2048, 1, 1);
    muteGain = audioCtx.createGain();
    muteGain.gain.value = 0;

    processor.onaudioprocess = (ev) => {
      if (stopped) return;
      decoder.pushSamples(ev.inputBuffer.getChannelData(0));
    };

    source.connect(processor);
    processor.connect(muteGain);
    muteGain.connect(audioCtx.destination);
  };

  start().catch((err) => {
    if (stopped) return;
    stop();
    onError?.(err);
  });

  return stop;
}
