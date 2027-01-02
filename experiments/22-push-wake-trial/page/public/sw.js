// Shows a notification for an empty push and notes when it came. It keeps no files and has no fetch
// handler, so it can never serve an old page.
const DB = "push-trial";

function note(kind) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("log", { autoIncrement: true });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("log", "readwrite");
      tx.objectStore("log").add({ kind, at: Date.now() });
      tx.oncomplete = () => (open.result.close(), resolve());
      tx.onerror = () => reject(tx.error);
    };
  });
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  const time = new Date().toLocaleTimeString();
  // the notification does not wait for the note: an iPhone withdraws the subscription of a push that shows nothing
  e.waitUntil(
    Promise.allSettled([
      self.registration.showNotification("p2pFiat push test", { body: `Arrived at ${time}. Tap to open.`, icon: "./icon.jpg", tag: `push-${Date.now()}` }),
      note("push"),
    ])
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    (async () => {
      await note("tap").catch(() => {});
      const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      return open ? open.focus() : self.clients.openWindow("./");
    })()
  );
});
