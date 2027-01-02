# Experiment 22: does a push wake a sleeping phone?

**Question:** does an empty push message reach a phone whose screen has been off for an hour or two, and how fast? The app of another user could then be woken to renew or close a contract together.

**Answer: not known yet.** The tools work; the test on real phones is still to do.

## How it works

- `page/`: a small page for the phone. It asks for permission, makes a push key of its own (VAPID) and sends the subscription, encrypted over Nostr, to the test computer. `sw.js` shows a notification for each push and notes the time.
- `trial.mjs`: runs on the test computer. It sends each phone an empty push 15 seconds, 5, 20, 60 and 120 minutes after the start.
- `push.mjs`: the push request, signed with the phone's own key. It only calls the known push services.

It uses no money and no wallet, and changes nothing in the app.

## Running it

Needs `npm ci` in `mvp/web` once.

```
node trial.mjs key                          # public key for the page
cd page && TRIAL_PUBKEY=<key> ../../../mvp/web/node_modules/.bin/vite build
node trial.mjs run                          # leave it running, the computer must stay awake
node trial.mjs report
```

Put `dist/` on an https address: phones refuse notifications otherwise. Then, on each phone:

1. Open the page. On an iPhone: add it to the home screen first and open it from there.
2. Give the phone a name and tap the button. The first notification comes within half a minute.
3. Lock the phone and leave it for two hours, unplugged.
4. Open the page again. It passes on what arrived.

The private key and the results are in `~/.p2pfiat-push-trial`, outside the repository.

## Reading the result

- Good enough: at least 9 of 10 pushes arrive, and those after 60 and 120 minutes within a minute or so.
- A push is valid for one hour here, longer than the 10 minutes of the design, so that late ones show too.
- An empty push cannot say which one it is. An arrival is matched to the last push sent before it, so one that is more than an interval late counts for the next.

## Tested so far

- `node --test trial.test.mjs`: address check, signature, schedule, service worker.
- `LIVE=1 node --test trial.test.mjs`: also a real empty push through Mozilla's push service. Delivered in 0.3 s; another key is refused.
- The page in headless Edge with a simulated push, and the whole circle once over the public relays.
- Not tested: a real phone, Google's and Apple's push services.
