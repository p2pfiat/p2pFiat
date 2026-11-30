// How the operator talks to a running LP: small request and reply files in the LP's data folder,
// so only someone with access to that folder can. The LP does the work itself; a second program
// writing the LP's own records could lose changes.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const POLL_MS = 500;
/** A request nobody picked up in time is dropped, never carried out later. */
export const REQUEST_MAX_AGE_MS = 60_000;
const ID = /^[0-9a-f]{24}$/;

const write = (file, data) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};
const remove = (file) => fs.rmSync(file, { force: true });

/** The LP's side: carry out `commands[name](params)` for each request, one after another. */
export function serveAdmin(dir, commands, { pollMs = POLL_MS, now = () => Date.now() } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let busy = false;
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const name of fs.readdirSync(dir)) {
        const id = name.replace(/\.request$/, "");
        if (name.endsWith(".reply") && now() - fs.statSync(path.join(dir, name)).mtimeMs > 3_600_000) remove(path.join(dir, name));
        if (!name.endsWith(".request") || !ID.test(id)) continue;
        const file = path.join(dir, name);
        let reply;
        try {
          const req = JSON.parse(fs.readFileSync(file, "utf8"));
          remove(file); // before it runs: a restart must not repeat it
          if (!(now() - Number(req.at) <= REQUEST_MAX_AGE_MS)) throw new Error("the request is too old");
          if (!Object.hasOwn(commands, req.command)) throw new Error(`unknown command: ${req.command}`);
          reply = { ok: true, result: await commands[req.command](req.params || {}) };
        } catch (err) {
          remove(file);
          reply = { ok: false, error: err?.message || String(err) };
        }
        write(path.join(dir, `${id}.reply`), reply);
      }
    } catch (err) {
      console.warn(`  LP admin       : ${err?.message || err}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(poll, pollMs);
  timer.unref?.();
  return { close: () => clearInterval(timer) };
}

/** The operator's side: ask, and wait for the reply. */
export async function askLp(dir, command, params = {}, { timeoutMs = 300_000, pollMs = 200 } = {}) {
  if (!fs.existsSync(dir)) throw new Error(`no running LP found (${dir} does not exist)`);
  const id = crypto.randomBytes(12).toString("hex");
  const request = path.join(dir, `${id}.request`);
  const reply = path.join(dir, `${id}.reply`);
  write(request, { command, params, at: Date.now() });
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (fs.existsSync(reply)) {
      const r = JSON.parse(fs.readFileSync(reply, "utf8"));
      remove(reply);
      if (!r.ok) throw new Error(r.error);
      return r.result;
    }
    await new Promise((res) => setTimeout(res, pollMs));
  }
  const unread = fs.existsSync(request);
  remove(request);
  throw new Error(unread ? "the LP does not answer; is it running?" : "the LP is taking too long; see status");
}
