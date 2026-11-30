// Reading a QR code with the camera, for the recipient field of Send. The decoder (`qr`) is loaded
// only when a scan starts, and the camera frames never leave the browser.

const FRAME_MS = 150;

/** QR codes are often all capitals (they pack better): such an address or invoice is lowercased. */
export function scannedText(raw) {
  const s = String(raw || "").trim();
  return /[a-z]/.test(s) ? s : s.toLowerCase();
}

/** What to tell the user when the camera did not start. */
export function cameraErrorText(err) {
  switch (err?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Camera access was refused. Allow the camera for this site in your browser settings.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No camera found on this device.";
    case "NotReadableError":
      return "The camera is in use by another app.";
    default:
      return `The camera did not start${err?.message ? ` (${err.message})` : ""}.`;
  }
}

/**
 * Show the rear camera in `video` and call `onText` with the first QR code read. Returns a function
 * that stops the camera. It also stops by itself once the video is off screen (panel closed, tab
 * hidden). `onStop` is called once, however it stopped.
 */
export function startQrScan(video, { onText, onError, onStop, load = () => import("qr/dom.js") } = {}) {
  let camera = null;
  let timer = null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    camera?.stop();
    video.srcObject = null;
    onStop?.();
  };
  const start = async () => {
    const { QRCanvas, rearCamera } = await load();
    const opened = await rearCamera(video);
    if (stopped) return opened.stop(); // cancelled while the browser asked for permission
    camera = opened;
    video.play?.()?.catch(() => {});
    const canvas = new QRCanvas();
    let busy = false;
    timer = setInterval(async () => {
      // not the camera's own frame callback: that one stops firing for a hidden video
      if (globalThis.document?.hidden || !video.offsetParent) return stop();
      if (busy) return;
      busy = true;
      try {
        const text = await camera.readFrame(canvas, true);
        if (!stopped && typeof text === "string" && text) {
          stop();
          onText?.(scannedText(text));
        }
      } catch {
        // a frame that cannot be read
      } finally {
        busy = false;
      }
    }, FRAME_MS);
  };
  start().catch((err) => {
    if (stopped) return;
    stop();
    onError?.(err);
  });
  return stop;
}
