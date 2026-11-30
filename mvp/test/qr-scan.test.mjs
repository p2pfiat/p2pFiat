/** Scanning a QR code for Send (`web/src/qr-scan.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import QRCode from "../web/node_modules/qrcode/lib/index.js";
import { decodeQR } from "../web/node_modules/qr/decode.js";
import { cameraErrorText, scannedText, startQrScan } from "../web/src/qr-scan.js";

/** The QR code the app itself would draw, as camera-like RGBA pixels. */
function picture(text, scale = 4, quiet = 4) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: "M" });
  const side = (modules.size + 2 * quiet) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const mx = Math.floor(x / scale) - quiet;
      const my = Math.floor(y / scale) - quiet;
      if (mx < 0 || my < 0 || mx >= modules.size || my >= modules.size || !modules.get(my, mx)) continue;
      data.set([0, 0, 0, 255], (y * side + x) * 4);
    }
  }
  return { data, width: side, height: side };
}

test("the decoder reads what the app puts in its own QR codes", () => {
  const texts = [
    `bitcoin:tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v?ark=tark1${"q".repeat(110)}&amount=0.00012`,
    `lntbs20u1${"p".repeat(300)}`,
    "TB1QZ5ZGUSTRXZZTLJHFR5PM8S4M0A4V0PZQZCT90V",
  ];
  for (const t of texts) assert.equal(decodeQR(picture(t)), t);
});

test("capitals are lowercased, mixed case is left alone", () => {
  assert.equal(scannedText(" LIGHTNING:LNTBS20U1PXYZ \n"), "lightning:lntbs20u1pxyz");
  assert.equal(scannedText("BITCOIN:TB1QABC?AMOUNT=0.001&LIGHTNING=LNTBS1"), "bitcoin:tb1qabc?amount=0.001&lightning=lntbs1");
  assert.equal(scannedText("mzBc4XEFSdzCDcTxAgf6EZXgsZWpztRhef"), "mzBc4XEFSdzCDcTxAgf6EZXgsZWpztRhef");
  assert.equal(scannedText(null), "");
});

test("camera errors are explained", () => {
  assert.match(cameraErrorText({ name: "NotAllowedError" }), /refused/);
  assert.match(cameraErrorText({ name: "NotFoundError" }), /No camera/);
  assert.match(cameraErrorText({ name: "NotReadableError" }), /in use/);
  assert.match(cameraErrorText(new Error("boom")), /did not start \(boom\)/);
});

function fakes({ reads = [], error, delay = 0 } = {}) {
  const log = { stops: 0, onStop: 0, texts: [], errors: [] };
  const video = { offsetParent: {}, srcObject: "stream" };
  const load = async () => ({
    QRCanvas: class {},
    rearCamera: async () => {
      if (delay) await sleep(delay);
      if (error) throw error;
      return { stop: () => log.stops++, readFrame: async () => reads.shift() };
    },
  });
  const stop = startQrScan(video, {
    load,
    onText: (t) => log.texts.push(t),
    onError: (e) => log.errors.push(e),
    onStop: () => log.onStop++,
  });
  return { log, video, stop };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("the first code read stops the camera", async () => {
  const { log, video } = fakes({ reads: [undefined, "TB1QABC", "second"] });
  await sleep(600);
  assert.deepEqual(log.texts, ["tb1qabc"]);
  assert.deepEqual([log.stops, log.onStop, video.srcObject], [1, 1, null]);
});

test("the camera stops when the video leaves the screen", async () => {
  const { log, video } = fakes();
  await sleep(50);
  video.offsetParent = null;
  await sleep(300);
  assert.deepEqual([log.stops, log.onStop, log.texts.length], [1, 1, 0]);
});

test("cancelling while the browser still asks for permission leaves no camera on", async () => {
  const { log, stop } = fakes({ delay: 100 });
  stop();
  stop();
  await sleep(250);
  assert.deepEqual([log.stops, log.onStop, log.errors.length], [1, 1, 0]);
});

test("a refused camera is reported once", async () => {
  const error = Object.assign(new Error("no"), { name: "NotAllowedError" });
  const { log } = fakes({ error });
  await sleep(50);
  assert.deepEqual([log.errors, log.onStop], [[error], 1]);
});
