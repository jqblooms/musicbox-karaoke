/* musicbox karaoke - Chromecast (Google Cast). Loaded after app.js.
 *
 * Two halves:
 *  - The receiver: the Chromecast loads this page as "index.html?tv=1&cast=1" (the address registered
 *    for our Cast app id). It's the TV-mode karaoke screen, waiting until a sender hands it the key to
 *    the songs over the Cast connection (never a password typed on the TV), then it tells the sender
 *    its songbook address (this screen's session, with the key - what its QR code holds).
 *  - The sender: in Chrome and Edge (the only browsers with Cast), a "Cast" button in the top bar. On
 *    connecting it sends the key, and when the TV answers, this page turns into the TV's songbook
 *    (pick songs, sing on the phone), exactly as if its QR code had been scanned.
 * Messages: namespace NS, JSON - {type: "unlock", k: base64url key, kids: bool} to the TV,
 * {type: "session", url} back.
 * CAST_APP_ID: the app id from the Google Cast SDK Developer Console (a "Custom Receiver" with the
 * address https://jqblooms.github.io/musicbox-karaoke/?tv=1&cast=1). Empty: no Cast button at all. */
"use strict";

const CAST_APP_ID = "5BFF5025"; /* registered 3 Dec 2026, unpublished: only on registered Chromecasts */
const CAST_NS = "urn:x-cast:uk.musicbox.karaoke";
const CAST_RECEIVER = new URLSearchParams(location.search).get("cast") === "1";

/* ------------------------------------------------------------------ the receiver (on the Chromecast) */
if (CAST_RECEIVER) {
  $("lockForm").hidden = true;
  $("lockMsg").textContent = "Waiting for a phone or computer to cast to this screen…";
  loadScript("https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js")
    .then(() => {
      const c = cast.framework, ctx = c.CastReceiverContext.getInstance();
      ctx.addCustomMessageListener(CAST_NS, (ev) => castReceived(ctx, ev.senderId, ev.data).catch((e) => console.warn("[cast]", e)));
      const opts = new c.CastReceiverOptions();
      opts.disableIdleTimeout = true; /* karaoke isn't "media" to Cast: stay up between songs */
      opts.skipPlayersLoad = true;
      opts.customNamespaces = { [CAST_NS]: c.system.MessageType.JSON };
      ctx.start(opts);
    })
    .catch((e) => ($("lockMsg").textContent = "Couldn't start Cast: " + e.message));
}

/* waits (up to 30 s) for this screen's songbook session to be live */
function castWhenHosted() {
  return new Promise((res) => {
    const t0 = Date.now();
    const tick = () => (hosted || Date.now() - t0 > 30000 ? res() : setTimeout(tick, 250));
    tick();
  });
}

async function castReceived(ctx, sender, m) {
  if (typeof m === "string") m = JSON.parse(m);
  if (!m || m.type !== "unlock") return;
  if (!keyBytes) {
    const raw = b64url.dec(String(m.k || ""));
    meta = meta || (await metaReady);
    try {
      await unlock(raw);
    } catch {
      ctx.sendCustomMessage(CAST_NS, sender, { type: "error", why: "That key doesn't open these songs - reload the karaoke page and cast again." });
      return;
    }
    store("mbxKey", { salt: meta.salt, key: b64.enc(raw) });
    setKids(m.kids !== false);
    window.onUnlocked();
  }
  await castWhenHosted();
  ctx.sendCustomMessage(CAST_NS, sender, { type: "session", url: songbookUrl() });
}

/* ------------------------------------------------------------------ the sender (Chrome, Edge) */
let castSession = null;
function castSetup() {
  if (!CAST_APP_ID || TV || CAST_RECEIVER) return;
  /* the Android app on a phone: Cast is done by the app itself (Cast.kt) - see the click handler */
  if (ANDROID_APP) return void ($("castBtn").hidden = false);
  if (CLIENT || !window.chrome) return; /* the Windows/Mac apps are Firefox: no Cast there */
  window.__onGCastApiAvailable = (ok) => {
    if (!ok) return;
    const ctx = cast.framework.CastContext.getInstance();
    ctx.setOptions({ receiverApplicationId: CAST_APP_ID, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
    $("castBtn").hidden = false;
    ctx.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
      const S = cast.framework.SessionState;
      if (e.sessionState === S.SESSION_STARTED || e.sessionState === S.SESSION_RESUMED) castConnected(ctx.getCurrentSession());
    });
  };
  loadScript("https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1").catch(() => {});
}

function castConnected(s) {
  if (!s || s === castSession) return;
  castSession = s;
  s.addMessageListener(CAST_NS, (ns, msg) => {
    let m;
    try {
      m = JSON.parse(msg);
    } catch {
      return;
    }
    if (m.type === "error") return toast(m.why);
    if (m.type !== "session" || !/^https:\/\/jqblooms\.github\.io\/musicbox-karaoke\/songbook\.html#s=/.test(m.url || "")) return;
    /* the TV is the karaoke screen now: this page becomes its songbook */
    try {
      player?.stopVideo?.();
    } catch {}
    toast("Casting - opening the songbook for the TV");
    setTimeout(() => (location.href = m.url), 600);
  });
  toast("Connecting to the TV…");
  s.sendMessage(CAST_NS, { type: "unlock", k: b64url.enc(keyBytes), kids }).catch((e) => toast("Couldn't reach the TV: " + (e?.description || e)));
}

$("castBtn").addEventListener("click", () => {
  /* in the Android app: the app catches this address (it never leaves the phone), lists the
   * Chromecasts, sends the key to the TV and opens the TV's songbook here */
  if (ANDROID_APP) return void (location.href = `musicbox://cast?k=${b64url.enc(keyBytes)}&kids=${kids ? 1 : 0}`);
  const ctx = cast.framework.CastContext.getInstance();
  const s = ctx.getCurrentSession();
  if (s) castConnected(s);
  else ctx.requestSession().catch(() => {});
});
castSetup();
