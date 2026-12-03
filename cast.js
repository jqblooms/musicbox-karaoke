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
  /* the Windows/Mac apps are Firefox (no Google Cast): their Cast helper does it - see below */
  if (CLIENT) return void helperSetup();
  if (!window.chrome) return;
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
    setTimeout(() => (castOpen(m.url)), 600);
  });
  toast("Connecting to the TV…");
  s.sendMessage(CAST_NS, { type: "unlock", k: b64url.enc(keyBytes), kids }).catch((e) => toast("Couldn't reach the TV: " + (e?.description || e)));
}

$("castBtn").addEventListener("click", () => {
  /* in the Android app: mirroring - the app switches to the full TV view (landscape) and opens
   * Android's Screen Cast; the TV shows what the phone draws, ads blocked (KaraokeActivity) */
  if (ANDROID_APP) return void (location.href = "musicbox://mirror");
  if (CLIENT) return void helperOpen();
  castChoice(() => {
    const ctx = cast.framework.CastContext.getInstance();
    const s = ctx.getCurrentSession();
    if (s) castConnected(s);
    else ctx.requestSession().catch(() => {});
  });
});

/* ------------------------------------------------------------------ mirroring or casting directly
 * Mirroring works best: this device draws everything (the video with its ad blocker, the lyrics, the QR
 * code) and the TV shows that picture. Casting directly runs YouTube on the Chromecast itself, where
 * ads can't be blocked. */
const MIRROR = new URLSearchParams(location.search).get("mirror") === "1";
function castChoice(direct) {
  const android = /Android/.test(navigator.userAgent);
  const back = el("div", "name-sheet"), card = el("div", "name-card dl-card");
  const opt = (cls, title, small, run) => {
    const b = el("button", "btn dl-opt " + cls);
    b.type = "button";
    b.append(el("b", "", title), el("small", "", small));
    b.addEventListener("click", run);
    return b;
  };
  const cancel = el("button", "btn", "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => back.remove());
  card.append(
    el("b", "", "Show it on a TV"),
    el("span", "", "Mirroring shows what this device draws: the video (ads blocked if this browser blocks them), the lyrics and the QR code."),
    opt("blue", android ? "Mirror this phone (best)" : "Mirror this tab (best)",
      android ? "The TV view opens; then swipe down and tap Screen Cast" : "The TV view opens; then Chrome's ⋮ menu → Cast…",
      () => (location.href = new URL("index.html?tv=1&mirror=1", location.href).href)),
    opt("", "Cast straight to the TV", "The TV plays YouTube itself, so its ads can't be blocked", () => (back.remove(), direct())),
    cancel,
  );
  back.append(card);
  back.addEventListener("click", (e) => e.target === back && back.remove());
  document.body.append(back);
}

/* the TV view opened for mirroring in a browser: how to start it, and the way back */
if (MIRROR && TV && !ANDROID_APP && !CAST_RECEIVER) {
  const android = /Android/.test(navigator.userAgent);
  const back = el("div", "name-sheet"), card = el("div", "name-card dl-card");
  const ok = el("button", "btn blue", "OK"), leave = el("button", "btn", "Back to the normal view");
  ok.type = leave.type = "button";
  ok.addEventListener("click", () => back.remove());
  leave.addEventListener("click", () => (location.href = new URL("index.html", location.href).href));
  card.append(
    el("b", "", "Now mirror this to the TV"),
    el("span", "", android
      ? "Swipe down from the top of the screen, tap Screen Cast (or Smart View, Cast), and pick your TV. Keep this phone on this page."
      : "Open Chrome's ⋮ menu, choose Cast…, pick your TV (Sources: Cast tab). Then press F11 here for full screen."),
    ok, leave,
  );
  back.append(card);
  document.body.append(back);
}

/* ------------------------------------------------------------------ the sender in the Windows/Mac apps
 * Their launcher starts a small Cast helper (desktop-client/casthelper) next to Firefox and opens this
 * page with &ch=<port>-<token>: the helper answers on http://127.0.0.1:<port> (only with the token).
 *   GET /ping, GET /devices -> [{id, name, model}], POST /cast {device, k, kids} -> the TV's answer,
 *   {type: "session", url} or {type: "error", why} - the same messages as above, carried by the helper. */
let helper = null; /* {base, tok} */
let helperBusy = false;

function helperFetch(path, opts = {}, ms = 5000) {
  return fetch(helper.base + path, {
    ...opts,
    cache: "no-store",
    headers: { "X-Musicbox-Token": helper.tok, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
    signal: AbortSignal.timeout(ms),
  }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`helper: ${r.status}`))));
}

async function helperSetup() {
  let ch = new URLSearchParams(location.search).get("ch");
  try {
    if (ch) sessionStorage.setItem("mbxCh", ch);
    else ch = sessionStorage.getItem("mbxCh");
  } catch {}
  const m = /^(\d{2,5})-([0-9a-f]{32})$/.exec(ch || "");
  if (!m) return;
  helper = { base: `http://127.0.0.1:${m[1]}`, tok: m[2] };
  for (let i = 0; i < 5; i++) {
    /* the helper starts alongside Firefox: give it a moment */
    try {
      if ((await helperFetch("/ping", {}, 2000)).ok) return void ($("castBtn").hidden = false);
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function helperList(devs, looking) {
  const list = $("castList");
  list.replaceChildren();
  if (!devs.length) {
    const p = document.createElement("div");
    p.className = "cast-empty";
    p.textContent = looking ? "Looking for TVs…" : "No Chromecasts found. Is the TV on, and on the same Wi-Fi?";
    if (!looking) {
      const again = document.createElement("button");
      again.type = "button";
      again.className = "btn small";
      again.textContent = "Look again";
      again.addEventListener("click", () => helperOpen());
      p.append(document.createElement("br"), again);
    }
    return void list.append(p);
  }
  for (const d of devs) {
    const row = document.createElement("div");
    row.className = "row cast-row";
    const b = document.createElement("b");
    b.textContent = d.name || "Chromecast";
    const s = document.createElement("small");
    s.textContent = d.model || "";
    row.append(b, s);
    row.addEventListener("click", () => helperCast(d));
    list.append(row);
  }
}

let helperLook = 0;
async function helperOpen() {
  if (!helper) return;
  if (!keyBytes) return toast("Unlock the songs first, then cast");
  if (helperBusy) return toast("Connecting to the TV…");
  const look = ++helperLook;
  $("castSheet").hidden = false;
  helperList([], true);
  for (let i = 0; i < 2; i++) {
    let devs = [];
    try {
      devs = await helperFetch("/devices", {}, 8000);
    } catch {}
    if (look !== helperLook || $("castSheet").hidden) return;
    if (devs.length || i === 1) return helperList(devs, false);
    await new Promise((r) => setTimeout(r, 3000)); /* none yet: once more */
    if (look !== helperLook || $("castSheet").hidden) return;
  }
}

async function helperCast(d) {
  if (helperBusy) return;
  helperBusy = true;
  $("castSheet").hidden = true;
  toast("Connecting to the TV…");
  const still = setInterval(() => toast("Connecting to the TV…"), 2400); /* the TV can take a while */
  let m;
  try {
    m = await helperFetch("/cast", { method: "POST", body: JSON.stringify({ device: d.id, k: b64url.enc(keyBytes), kids }) }, 120000);
  } catch (e) {
    m = { type: "error", why: "Couldn't reach the TV: " + (e?.message || e) };
  }
  clearInterval(still);
  helperBusy = false;
  if (m?.type === "session" && /^https:\/\/jqblooms\.github\.io\/musicbox-karaoke\/songbook\.html#s=/.test(m.url || "")) {
    /* the TV is the karaoke screen now: this page becomes its songbook */
    try {
      player?.stopVideo?.();
    } catch {}
    toast("Casting - opening the songbook for the TV");
    return void setTimeout(() => (castOpen(m.url)), 600);
  }
  toast(m?.why || "The TV didn't answer - try again");
}

$("castClose").addEventListener("click", () => ($("castSheet").hidden = true));
$("castSheet").addEventListener("click", (e) => e.target === $("castSheet") && ($("castSheet").hidden = true));
castSetup();

/* open the TV's songbook - a reload when only the #s= part changes (already on the songbook page) */
function castOpen(url) {
  const same = new URL(url).pathname === location.pathname;
  location.href = url;
  if (same) location.reload();
}
