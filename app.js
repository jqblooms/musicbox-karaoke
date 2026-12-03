/* musicbox karaoke - the karaoke page (the host): YouTube's embedded player with our lyrics, notes
 * and word map on top (draw.js, the same as the browser extension), search, queue, autoplay and
 * recommendations, and the songbook: phones add songs through the live database (common.js). */
"use strict";

const TV = new URLSearchParams(location.search).get("tv") === "1"; /* TV mode (the TV app) */
/* the Windows app (?client=1, remembered): the page is all there is, so no links out of it */
if (new URLSearchParams(location.search).get("client") === "1") store("mbxClient", true);
const CLIENT = store("mbxClient") === true;
/* the Android app on a phone or tablet (?app=android): pop-up windows don't open there */
if (new URLSearchParams(location.search).get("app") === "android") store("mbxAndroid", true);
const ANDROID_APP = store("mbxAndroid") === true;

/* "Download app": Windows or Android - not inside the apps themselves */
$("dlBtn").hidden = TV || CLIENT;
$("dlBtn").addEventListener("click", () => ($("dlSheet").hidden = false));
$("dlClose").addEventListener("click", () => ($("dlSheet").hidden = true));
$("dlSheet").addEventListener("click", (e) => e.target === $("dlSheet") && ($("dlSheet").hidden = true));
for (const a of document.querySelectorAll(".dl-opt")) a.addEventListener("click", () => setTimeout(() => ($("dlSheet").hidden = true), 300));
if (CLIENT) for (const a of document.querySelectorAll(".lock-credit a")) a.replaceWith(a.textContent);

/* "Sign in with Google": Google's own sign-in page for YouTube. The browser (or app) is then signed
 * in to YouTube, which age-restricted videos need even in the embedded player (an OAuth sign-in to
 * this page wouldn't do: the player only knows the browser's own YouTube sign-in). In a window of
 * its own, closed with Done; in the Android app (TV mode) this page goes there itself and the app
 * brings it back when Google is done. Afterwards, videos skipped here as "not allowed" get another go. */
const SIGNIN = "https://accounts.google.com/ServiceLogin?service=youtube&continue=" +
  encodeURIComponent("https://www.youtube.com/signin?action_handle_signin=true&next=%2F");
let gWin = null;
function signIn() {
  if (TV || ANDROID_APP) return void (location.href = SIGNIN); /* the app brings this page back */
  gWin = window.open(SIGNIN, "mbxGoogle", "width=520,height=720");
  if (!gWin) return toast("Allow pop-ups for this page, then try again");
  $("gSheet").hidden = false;
}
function signedIn(done) {
  $("gSheet").hidden = true;
  try { gWin?.close(); } catch {}
  gWin = null;
  if (!done) return;
  for (const yt of Object.keys(blockedHere)) broken.delete(yt), delete blockedHere[yt];
  store("mbxBlocked", blockedHere);
  toast("Signed in - age-restricted songs can play now");
}
$("gBtn").addEventListener("click", signIn);
$("gDone").addEventListener("click", () => signedIn(true));
$("gCancel").addEventListener("click", () => signedIn(false));
$("tvSignin").addEventListener("click", signIn);
if ((TV || ANDROID_APP) && document.referrer.includes("youtube.com")) toast("Signed in - age-restricted songs can play now");

/* ------------------------------------------------------------------ state: queue, history, taste */
const st = store("mbxWeb") || {};
const mode = { queue: st.queue || [], history: st.history || [], exclude: [], upnext: [], upnextFor: -1 };
const taste = store("mbxTaste") || { artists: {} };
const settings = Object.assign({ notes: true, lyrics: true, sponsors: true }, store("mbxSettings") || {});
const save = () => store("mbxWeb", { queue: mode.queue, history: mode.history.slice(-300) });

let toastTimer = 0;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2500);
}

/* ------------------------------------------------------------------ the player */
let player = null, playerReady = null;
let cur = null; /* {rec, song (parsed chart), yt, offset, played, ended} */
const clock = { raw: -1, val: 0, at: 0, playing: false, out: 0 };

function loadYouTube() {
  if (playerReady) return playerReady;
  playerReady = new Promise((resolve) => {
    window.onYouTubeIframeAPIReady = resolve;
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(s);
  });
  return playerReady;
}

/* the loading card: from the moment a song is chosen until it's really playing */
let loadingSince = 0;
function showLoading(rec, state) {
  $("loadTitle").textContent = rec.title;
  $("loadArtist").textContent = rec.artist;
  $("loadState").textContent = state;
  $("loadCard").hidden = false;
  if (!loadingSince) loadingSince = performance.now();
}
function hideLoading() {
  $("loadCard").hidden = true;
  loadingSince = 0;
}

async function playSong(rec) {
  showLoading(rec, "Loading…");
  if (kids && rec.x) {
    toast(`"${rec.title}" isn't child-friendly - skipping it`);
    if (rec.remoteKey) takeRemote(rec.remoteKey);
    mode.exclude.push(rec.id);
    return next();
  }
  if (broken.has(ytOf(rec))) { /* another screen found this video won't play */
    hideLoading();
    toast(`"${rec.title}" won't play - skipping it`);
    if (rec.remoteKey) takeRemote(rec.remoteKey);
    mode.exclude.push(rec.id);
    return next();
  }
  leaveSong();
  const text = await chartText(rec.id);
  const song = text && MbxChart.parse(text);
  if (!song) {
    hideLoading();
    toast("That chart can't be read - skipping it");
    mode.exclude.push(rec.id);
    return next();
  }
  const yt = ytOf(rec);
  if (rec.remoteKey) takeRemote(rec.remoteKey);
  showLoading(rec, "Starting the video…");
  /* auto: an algorithm's suggestion nobody chose - a phone's pick may jump in over it */
  cur = { rec, song, yt, by: rec.by || "", auto: !!rec.auto, offset: yt === rec.v ? song.videogap : 0, nudge: 0, played: 0, ended: false, st: { alpha: 0, alphaTarget: 0 } };
  Object.assign(cur, songWindow(song, cur.offset), { startTry: 0, startTries: 0 });
  sponsorUse(yt);
  listenNudge(cur);
  publishNow();
  publishPlay();
  if (hosted) hosted.fb.db.remove(hosted.fb.db.ref(hosted.fb.database, hosted.path + "/singers")).catch(() => {});
  singers.clear();
  paintChips();
  if (mode.history[mode.history.length - 1] !== rec.id) mode.history.push(rec.id);
  mode.queue = mode.queue.filter((id) => id !== rec.id);
  save();
  $("welcome").hidden = true;
  document.body.classList.remove("idle-screen");
  $("nowTitle").textContent = rec.title;
  $("nowArtist").textContent = $("fsArtist").textContent = rec.artist + (rec.v ? "" : " · audio only");
  $("fsTitle").textContent = rec.title;
  document.title = `${rec.title} · musicbox karaoke`;
  Object.assign(clock, { raw: -1, val: 0, at: performance.now(), playing: false, out: 0 });
  await loadYouTube();
  if (!player) {
    player = new YT.Player("yt", {
      videoId: yt,
      playerVars: { autoplay: 1, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, rel: 0, playsinline: 1, cc_load_policy: 0, origin: location.origin, mute: MUTED ? 1 : 0 },
      events: { onReady: () => (applyVolume(), sendCap()), onStateChange, onError },
    });
  } else player.loadVideoById(yt);
  renderUpNext();
}

function onStateChange(e) {
  const s = e.data;
  clock.playing = s === YT.PlayerState.PLAYING;
  if (clock.playing) /* our lyrics replace YouTube's captions */
    for (const m of ["captions", "cc"])
      try {
        player.unloadModule(m);
      } catch {}
  clock.at = performance.now();
  $("playBtn").innerHTML = $("fsPlay").innerHTML = clock.playing ? "&#10074;&#10074;" : "&#9654;";
  $("pauseScreen").hidden = s !== YT.PlayerState.PAUSED || !cur;
  if (clock.playing) hideLoading(), sendCap();
  publishPlay();
  if (clock.playing) startSeek();
  if (s === YT.PlayerState.ENDED) endSong();
}

/* #START / #END: where the chart says the song begins and ends (song time, seconds; chart.js keeps
 * both in seconds). Nonsense is ignored: a start after the first sung note (some charts wrote
 * milliseconds), an end before the last sung note or before the start. In video time (+ offset). */
function songWindow(song, offset) {
  let first = Infinity, last = 0;
  for (const tr of song.tracks)
    for (const n of tr.notes) {
      first = Math.min(first, MbxChart.beatTime(song, n.start));
      last = Math.max(last, MbxChart.beatTime(song, n.start + n.len));
    }
  const s = +song.start || 0, e = +song.end || 0;
  const start = s > 0 && s < first ? s : 0;
  const end = e > 0 && e >= last && e > start ? e : 0;
  return { startTo: start ? start + offset : 0, endAt: end ? end + offset : 0 };
}

/* jump to #START once the video plays (an ad in the way: tried again once the song's time moves) */
function startSeek() {
  if (!cur || !cur.startTo || !player || !player.seekTo || !clock.playing) return;
  const raw = player.getCurrentTime() || 0, now = performance.now();
  if (raw >= cur.startTo - 1.5) return void (cur.startTo = 0); /* there (or they've moved on already) */
  if (stalledSince && now - stalledSince > 1500) return; /* an ad */
  const dur = player.getDuration?.() || 0;
  if ((dur > 0 && cur.startTo >= dur - 1) || cur.startTries >= 4) return void (cur.startTo = 0);
  if (now - cur.startTry < 1500) return;
  cur.startTry = now;
  cur.startTries++;
  seekVideo(cur.startTo);
}

/* every seek: the lyrics' clock follows at once, and the phones are told (a quick burst) */
function seekVideo(t) {
  if (!player || !player.seekTo) return;
  player.seekTo(t, true);
  /* YouTube reports the new time a moment later: run on from the target until it does */
  Object.assign(clock, { raw: player.getCurrentTime?.() || 0, val: t, at: performance.now(), out: t });
  publishBurst();
}

/* the song is over: the results if anyone sang, then the next one */
function endSong() {
  if (!cur || cur.ended) return;
  cur.ended = true;
  const rec = cur.rec;
  if (singersNow().length) {
    /* the results take a few seconds: get the next video ready meanwhile */
    const n = upNext()[0];
    try {
      if (n && ytOf(n)) player.cueVideoById(ytOf(n));
    } catch {}
    showResults(rec).finally(() => cur && cur.rec === rec && next());
  } else next();
}

/* Some videos never say they've ended (YouTube's spinner sits on the last frame), and some never
 * start: within a second of the end and not moving counts as the end, and a song that hasn't
 * started after 25 s is skipped. */
let stillAtEnd = 0;
setInterval(() => {
  if (!cur || !player || !player.getDuration) return;
  if (loadingSince && performance.now() - loadingSince > 25000 && !cur.ended) {
    hideLoading();
    toast(`"${cur.rec.title}" won't start - skipping it`);
    mode.exclude.push(cur.rec.id);
    cur.ended = true;
    return next();
  }
  const d = player.getDuration() || 0, t = player.getCurrentTime() || 0;
  /* 20 s before the end (#END's, if it has one): the next song's lyrics, ready (they load in the background) */
  if (d > 0 && Math.min(d, cur.endAt || d) - t < 20 && !cur.prefetched) {
    cur.prefetched = true;
    const n = upNext()[0];
    if (n) chartText(n.id).catch(() => {});
    if (n && ytOf(n)) sponsorFetch(ytOf(n));
  }
  stillAtEnd = d > 0 && d - t < 1.2 && !clock.playing ? stillAtEnd + 1 : 0;
  if (stillAtEnd >= 2) endSong();
}, 1000);

/* #START not reached yet (an ad, a slow seek): try again; #END reached: the song is over */
setInterval(() => {
  if (!cur || cur.ended || !player || !player.getCurrentTime || !clock.playing) return;
  if (cur.startTo) return startSeek();
  if (cur.endAt && videoTime() >= cur.endAt) {
    try {
      player.stopVideo(); /* as if the video had ended (stopped, not paused: no pause screen) */
    } catch {}
    endSong();
  }
}, 250);

function onError(e) {
  /* 2 bad id, 5 HTML5 problem, 100 removed/private, 101/150 embedding not allowed (age-restricted
   * videos too), 153 player configuration */
  if (!cur) return;
  hideLoading();
  mode.exclude.push(cur.rec.id);
  const blocked = e.data === 101 || e.data === 150;
  /* gone for everyone (bad id, removed): shared with every screen. Not allowed here (often
   * age-restricted): depends on who's signed in to YouTube on this screen, so only this one skips it */
  if (e.data === 2 || e.data === 100) reportBroken(cur.yt, e.data);
  else if (blocked) blockHere(cur.yt);
  toast(blocked ? `${cur.rec.title} needs a YouTube sign-in (age-restricted?) - skipping it. YouTube sign-in is at the top.` : `${cur.rec.title} won't play - skipping it`);
  cur.ended = true; /* not a skip of theirs */
  setTimeout(next, 1500);
}

/* YouTube reports the time a few times a second: in between, run it on from the last report */
function videoTime() {
  if (!player || !player.getCurrentTime) return 0;
  const now = performance.now(), raw = player.getCurrentTime() || 0;
  if (raw !== clock.raw) {
    clock.raw = raw;
    clock.val = raw;
    clock.at = now;
  }
  let t = clock.val + (clock.playing ? ((now - clock.at) / 1000) * (player.getPlaybackRate?.() || 1) : 0);
  t = Math.min(t, clock.val + 1);
  if (t < clock.out && clock.out - t < 0.25 && clock.playing) t = clock.out; /* no small steps back */
  if (clock.playing && cur) cur.played += Math.max(0, Math.min(0.1, t - clock.out));
  clock.out = t;
  return t;
}

/* ------------------------------------------------------------------ SponsorBlock
 * The community's SponsorBlock database says which parts of a video are not the song (sponsor
 * reads, self-promo, intros, outros, non-music). SponsorBlock's own extension cannot live in this
 * page, but its API is public, and skipping is just a seek - the lyrics follow. Segments are cached
 * on this device for a week. Data: sponsor.ajay.app, CC BY-NC-SA 4.0. */
const SB_CATEGORIES = ["sponsor", "selfpromo", "interaction", "intro", "outro", "preview", "filler", "music_offtopic"];
const SB_TTL = 7 * 864e5;
const sponsor = { id: "", segs: [], seen: new Set() };
const sbPending = new Map();

function sbRead(id) {
  const c = store("mbxSB:" + id);
  return c && Array.isArray(c.segs) && Date.now() - (c.at || 0) < SB_TTL ? c.segs : null;
}

/* fetch a video's segments (once), and keep them for later songs */
function sponsorFetch(id) {
  if (!id) return Promise.resolve([]);
  const hit = sbRead(id);
  if (hit) return Promise.resolve(hit);
  if (sbPending.has(id)) return sbPending.get(id);
  const q = `https://sponsor.ajay.app/api/skipSegments?categories=${encodeURIComponent(JSON.stringify(SB_CATEGORIES))}&videoID=${encodeURIComponent(id)}`;
  const p = fetch(q)
    .then((r) => (r.status === 404 ? [] : r.ok ? r.json() : Promise.reject(new Error("SponsorBlock " + r.status))))
    .then((list) => {
      if (!Array.isArray(list)) return [];
      const segs = list
        .filter((s) => Array.isArray(s.segment) && +s.segment[1] > +s.segment[0] && (!s.actionType || s.actionType === "skip"))
        .map((s) => ({ s: +s.segment[0], e: +s.segment[1], c: String(s.category || ""), u: String(s.UUID || s.segment[0] + "-" + s.segment[1]) }))
        .sort((a, b) => a.s - b.s);
      store("mbxSB:" + id, { at: Date.now(), segs });
      return segs;
    })
    .catch(() => [])
    .finally(() => sbPending.delete(id));
  sbPending.set(id, p);
  return p;
}

/* a new song: its segments, at once from the cache, else as soon as they arrive */
function sponsorUse(id) {
  sponsor.id = id;
  sponsor.seen = new Set();
  sponsor.segs = sbRead(id) || [];
  if (!sponsor.segs.length && id) sponsorFetch(id).then((segs) => sponsor.id === id && (sponsor.segs = segs));
}

/* four times a second is enough to catch a segment near its start */
setInterval(() => {
  if (!settings.sponsors || !cur || !player || !player.seekTo || !clock.playing || !sponsor.segs.length || sponsor.id !== cur.yt) return;
  if ($("adCard") && !$("adCard").hidden) return; /* an ad is in the way: its time is not the song's */
  const t = videoTime();
  for (const g of sponsor.segs) {
    if (t < g.s || t >= g.e - 0.2 || sponsor.seen.has(g.u)) continue;
    sponsor.seen.add(g.u);
    const dur = player.getDuration?.() || 0;
    const to = dur > 0 ? Math.min(g.e, dur - 0.05) : g.e;
    if (to > t + 0.05) seekVideo(to);
    break;
  }
}, 250);

/* leaving a song: did they stay with it? */
function leaveSong() {
  if (!cur) return;
  const dur = player?.getDuration?.() || 0, a = cur.rec.artist;
  if (cur.ended || (dur && cur.played > dur * 0.6)) taste.artists[a] = Math.min(3, (taste.artists[a] || 0) + 0.5);
  else if (cur.played < 30) taste.artists[a] = Math.max(-4, (taste.artists[a] || 0) - 0.75);
  store("mbxTaste", taste);
  cur = null;
}

function upNext() {
  /* phones' picks first (in the order they came), then this screen's queue, then recommendations */
  const picks = fairOrder([...remote.values()].map((r) => ({ ...r, by: r.uid })))
    .map((r) => songs.byId.get(r.id) && { ...MbxRecommend.info(songs, [r.id])[0], remoteKey: r.key, by: r.name })
    .filter(Boolean);
  const queued = MbxRecommend.info(songs, mode.queue).map((s) => ({ ...s, queued: true }));
  const curId = cur ? cur.rec.id : 0;
  if (mode.upnextFor !== curId || mode.upnext.length < 4) {
    mode.upnext = MbxRecommend.recommend(songs, {
      current: curId,
      history: mode.history,
      exclude: [...mode.exclude, ...mode.queue],
      taste: taste.artists,
      n: 12,
    }).map((s) => s.id);
    mode.upnextFor = curId;
  }
  const taken = new Set([...mode.queue, ...picks.map((p) => p.id)]);
  const recs = MbxRecommend.info(songs, mode.upnext.filter((id) => !taken.has(id))).filter((s) => !broken.has(ytOf(s)));
  return [...picks, ...queued, ...recs.map((s) => ({ ...s, auto: true }))];
}

function next() {
  const list = upNext();
  if (!list.length) return toast("Nothing left to play");
  playSong(list[0]);
}

/* playlists (this device's): play one through the queue, or save the song that's on */
function enqueueAll(list) {
  for (const s of list) if (!mode.queue.includes(s.id)) mode.queue.push(s.id);
  save();
  renderUpNext();
  toast(`Queued ${list.length} song${list.length === 1 ? "" : "s"}`);
  if (!cur && list.length) playSong(list[0]);
}
$("plBtn").addEventListener("click", () => openPlaylists({ queue: enqueue, queueAll: enqueueAll }));
$("saveBtn").addEventListener("click", () => (cur ? saveToPlaylist(cur.rec, toast) : toast("Nothing playing to save")));

function enqueue(s) {
  if (!mode.queue.includes(s.id)) mode.queue.push(s.id);
  save();
  renderUpNext();
  toast(`Queued: ${s.title}`);
  if (!cur) playSong(s);
}

/* ------------------------------------------------------------------ lists */
function row(s, { tag, onClick, button, save } = {}) {
  const r = el("div", "row");
  const img = el("img");
  img.loading = "lazy";
  img.alt = "";
  img.src = thumb(ytOf(s));
  const txt = el("div", "txt");
  const t = el("div", "t", s.title);
  if (tag) t.appendChild(el("span", "tag", tag));
  txt.append(t, el("div", "a", s.artist + (s.v ? "" : " · audio only")));
  r.append(img, txt);
  if (save) {
    const p = el("button", "mini", "☆");
    p.title = "Save to a playlist";
    p.addEventListener("click", (e) => (e.stopPropagation(), closeResults(), saveToPlaylist(s, toast)));
    r.appendChild(p);
  }
  if (button) {
    const b = el("button", "mini", button.label);
    b.title = button.title;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      button.run();
    });
    r.appendChild(b);
  }
  r.addEventListener("click", onClick);
  return r;
}

function renderUpNext() {
  const list = upNext();
  $("upnext").replaceChildren(
    ...list.map((s) =>
      row(s, {
        tag: s.remoteKey ? `\u{1F4F1} ${s.by || "Phone"}` : s.queued ? "Queued" : null,
        onClick: () => playSong(s),
        button: {
          label: "×",
          title: s.remoteKey || s.queued ? "Take it out of the queue" : "Not this one",
          run: () => {
            if (s.remoteKey) takeRemote(s.remoteKey);
            else if (s.queued) mode.queue = mode.queue.filter((id) => id !== s.id);
            else {
              mode.exclude.push(s.id);
              mode.upnext = mode.upnext.filter((id) => id !== s.id);
            }
            save();
            renderUpNext();
          },
        },
      })
    )
  );
  if (!list.length) $("upnext").appendChild(el("div", "empty", "Nothing to play next"));
}

function renderPicks() {
  if (TV) paintTvSettings();
  const picks = MbxRecommend.recommend(songs, { current: 0, history: mode.history, exclude: mode.exclude, taste: taste.artists, n: 16 }).filter((s) => !broken.has(ytOf(s))).slice(0, TV ? 8 : 12); /* a TV: two rows, so it fits the screen */
  $("picks").replaceChildren(
    ...picks.map((s) => {
      const p = el("div", "pick");
      const img = el("img");
      img.alt = "";
      img.src = thumb(ytOf(s));
      p.append(img, el("b", "", s.title), el("span", "", s.artist));
      p.addEventListener("click", () => playSong(s));
      return p;
    })
  );
}

/* ------------------------------------------------------------------ search */
let results = [], sel = 0;
function paintResults() {
  const box = $("results");
  box.hidden = !$("q").value.trim();
  box.replaceChildren(
    ...results.map((s, i) => {
      const r = row(s, {
        onClick: () => (closeResults(), playSong(s)),
        save: true,
        button: { label: "+", title: "Add to the queue", run: () => enqueue(s) },
      });
      if (i === sel) r.classList.add("sel");
      return r;
    })
  );
  if (!results.length && $("q").value.trim()) box.appendChild(el("div", "empty", "No karaoke songs match"));
}
function closeResults() {
  $("results").hidden = true;
  $("q").blur();
}
$("q").addEventListener("input", () => {
  results = MbxRecommend.search(songs, $("q").value).filter(ytOf);
  sel = 0;
  paintResults();
});
$("q").addEventListener("focus", () => $("q").value.trim() && paintResults());
$("q").addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeResults();
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    sel = Math.max(0, Math.min(results.length - 1, sel + (e.key === "ArrowDown" ? 1 : -1)));
    paintResults();
    $("results").children[sel]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && results[sel]) {
    e.preventDefault();
    const s = results[sel];
    closeResults();
    e.shiftKey ? enqueue(s) : playSong(s);
  }
});
document.addEventListener("mousedown", (e) => {
  if (!e.target.closest(".search")) $("results").hidden = true;
});

/* ------------------------------------------------------------------ controls */
function togglePlay() {
  if (!player || !cur) return;
  clock.playing ? player.pauseVideo() : player.playVideo();
}
$("playBtn").addEventListener("click", togglePlay);
$("nextBtn").addEventListener("click", () => cur && next());
$("shuffleBtn").addEventListener("click", () => {
  mode.upnextFor = -1;
  renderUpNext();
});
/* Full screen. iPhones can't make a page element full screen, so there (or if it's refused) the
 * stage just fills the window instead ("fake"); hiding the address bar is up to the phone. */
function setFakeFull(on) {
  $("stage").classList.toggle("fake", on);
  $("stage").classList.toggle("fs", on);
  document.body.classList.toggle("stage-full", on);
  wake();
}
function toggleFullscreen() {
  const st = $("stage");
  if (st.classList.contains("fake")) return setFakeFull(false);
  if (document.fullscreenElement || document.webkitFullscreenElement) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  const go = st.requestFullscreen || st.webkitRequestFullscreen;
  if (!go) return setFakeFull(true);
  Promise.resolve(go.call(st)).catch(() => setFakeFull(true));
}
$("fsBtn").addEventListener("click", toggleFullscreen);
$("fsExit").addEventListener("click", toggleFullscreen);
$("fsPlay").addEventListener("click", togglePlay);
$("fsNext").addEventListener("click", () => cur && next());
$("fsMute").addEventListener("click", () => $("muteBtn").click());
$("fsVol").addEventListener("input", (e) => {
  $("vol").value = e.target.value;
  $("vol").dispatchEvent(new Event("input"));
});
for (const id of ["fsBar"]) $(id).addEventListener("click", (e) => e.stopPropagation());
/* a tap (touch) in full screen shows or hides the control bar, like a phone's video player; the bar's
 * own button pauses. A mouse click still pauses. */
let lastPointer = "mouse";
$("stage").addEventListener("pointerdown", (e) => (lastPointer = e.pointerType), true);
$("cover").addEventListener("click", () => {
  if (lastPointer === "touch" && $("stage").classList.contains("fs")) {
    if ($("stage").classList.contains("idle")) wake();
    else (clearTimeout(idleTimer), $("stage").classList.add("idle"));
    return;
  }
  togglePlay();
});
$("pauseScreen").addEventListener("click", togglePlay);
$("cover").addEventListener("dblclick", toggleFullscreen);

/* child-friendly: hides explicit songs everywhere, and stops one that's on */
$("kidsSw").addEventListener("change", (e) => {
  setKids(e.target.checked);
  mode.upnextFor = -1;
  renderPicks();
  renderUpNext();
  if ($("q").value.trim()) $("q").dispatchEvent(new Event("input"));
  publishKids();
  toast(kids ? "Child-friendly: on" : "Child-friendly: off");
  if (kids && cur && cur.rec.x) {
    toast(`"${cur.rec.title}" isn't child-friendly - skipping it`);
    next();
  }
});

/* volume: ours (kept between visits), applied to YouTube's player */
settings.volume ??= 80;
settings.muted ??= false;
function applyVolume() {
  $("vol").value = $("fsVol").value = settings.volume;
  $("muteBtn").innerHTML = $("fsMute").innerHTML = settings.muted || settings.volume === 0 ? "&#128263;" : "&#128266;";
  store("mbxSettings", settings);
  if (cur) publishPlay(); /* the phones show the volume */
  if (!player || !player.setVolume) return;
  player.setVolume(settings.volume);
  if (settings.muted || MUTED) player.mute();
  else player.unMute();
}
$("vol").addEventListener("input", (e) => {
  settings.volume = +e.target.value;
  settings.muted = false;
  applyVolume();
});
$("muteBtn").addEventListener("click", () => {
  settings.muted = !settings.muted;
  applyVolume();
});
applyVolume();

/* full screen: the control bar hides after 3 s without the mouse moving */
let idleTimer = 0;
function wake() {
  $("stage").classList.remove("idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => !$("fsBar").matches(":hover") && $("stage").classList.add("idle"), 3000);
}
$("stage").addEventListener("mousemove", () => lastPointer !== "touch" && wake());
$("stage").addEventListener("mousedown", () => lastPointer !== "touch" && wake());
function onFullChange() {
  const fe = document.fullscreenElement || document.webkitFullscreenElement;
  $("stage").classList.toggle("fs", fe === $("stage") || $("stage").classList.contains("fake"));
  wake();
}
document.addEventListener("fullscreenchange", onFullChange);
document.addEventListener("webkitfullscreenchange", onFullChange);

/* ads: YouTube won't let a page press its Skip button, so the cover steps aside and they click it.
 * An ad is likely when the player says it's playing but the song's time doesn't move. */
let throughUntil = 0, stalledSince = 0, lastRaw = -1;
function letThrough(ms) {
  throughUntil = Math.max(throughUntil, performance.now() + ms);
}
function skipAd() {
  letThrough(20000);
  toast("Now click YouTube's Skip button");
}
$("skipAdBtn").addEventListener("click", skipAd);
$("fsSkipAd").addEventListener("click", skipAd);
setInterval(() => {
  let ad = false;
  if (player && player.getPlayerState && cur) {
    const raw = player.getCurrentTime() || 0, playing = player.getPlayerState() === YT.PlayerState.PLAYING;
    if (playing && raw === lastRaw) stalledSince ||= performance.now();
    else stalledSince = 0;
    lastRaw = raw;
    ad = stalledSince && performance.now() - stalledSince > 1500;
  }
  if (ad) letThrough(1200);
  const through = performance.now() < throughUntil;
  $("stage").classList.toggle("through", through);
  $("adPill").hidden = !ad;
}, 500);
/* lyrics off: nothing drawn over the video (on a slow TV, phones can show them instead) */
$("lyricsSw").checked = settings.lyrics;
$("lyricsSw").addEventListener("change", (e) => {
  settings.lyrics = e.target.checked;
  store("mbxSettings", settings);
});
$("notesSw").checked = settings.notes;
$("notesSw").addEventListener("change", (e) => {
  settings.notes = e.target.checked;
  store("mbxSettings", settings);
});
/* skipping SponsorBlock's marked parts (sponsors, intros, outros, non-music): on unless switched off */
$("sponsorSw").checked = settings.sponsors;
$("sponsorSw").addEventListener("change", (e) => {
  settings.sponsors = e.target.checked;
  store("mbxSettings", settings);
  toast(settings.sponsors ? "Skipping sponsors: on" : "Skipping sponsors: off");
});
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === " ") (e.preventDefault(), togglePlay());
  else if (e.key === "n" || e.key === "N") cur && next();
  else if (e.key === "f" || e.key === "F") toggleFullscreen();
  else if (e.key === "m" || e.key === "M") $("muteBtn").click();
  else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    settings.volume = Math.max(0, Math.min(100, settings.volume + (e.key === "ArrowUp" ? 10 : -10)));
    settings.muted = false;
    applyVolume();
    toast(`Volume ${settings.volume}%`);
  }
  else if (e.key === "/") (e.preventDefault(), $("q").focus());
  else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && player && cur) seekVideo(Math.max(0, videoTime() + (e.key === "ArrowLeft" ? -5 : 5)));
});
/* clicking the word map seeks (the strip along the bottom of the video) */
$("mapHit").addEventListener("click", (e) => {
  if (!player || !cur) return;
  const r = $("stage").getBoundingClientRect(), u = Math.max(r.height / 1080, 0.4);
  const x0 = r.left + 24 * u, w = r.width - 48 * u, dur = player.getDuration?.() || 0;
  if (dur > 0) seekVideo(Math.max(0, Math.min(1, (e.clientX - x0) / w)) * dur);
});

/* ------------------------------------------------------------------ drawing */
const canvas = $("lyrics"), ctx = canvas.getContext("2d");
/* the glass panels behind the lyrics, on their own canvas: drawn once, faded with CSS opacity */
const bgCanvas = $("lyricsBg"), bg = { ctx: bgCanvas.getContext("2d"), state: { key: "" } };
let bgAlpha = 0;
function setBgAlpha(a) {
  if (Math.abs(a - bgAlpha) < 0.004 && !(a === 0 && bgAlpha !== 0)) return;
  bgAlpha = a;
  bgCanvas.style.opacity = a.toFixed(3);
}
/* The lyrics are drawn at no more than 1280 x 720 on a TV (1920 wide elsewhere) and scaled up by the
 * screen: a 4K TV would otherwise redraw 8 million pixels a frame on a weak chip, over the video. */
let drawScale = 1, portrait = false;
/* Levels (the width the lyrics are drawn at, and how often): if the screen keeps missing frames,
 * the lyrics step down a level (on a TV: 60 a second, then 30, then 540p, then 360p); after a
 * couple of minutes running smoothly they try a level up again. The level that works is
 * remembered on this device. */
const LEVELS = TV
  ? [{ w: 1280, fps: 60 }, { w: 1280, fps: 30 }, { w: 960, fps: 30 }, { w: 640, fps: 30 }]
  : [1920, 1280, 960, 640].map((w) => ({ w, fps: 60 }));
let level = Math.min(LEVELS.length - 1, Math.max(0, +(store("mbxLyricsLevel3") ?? 0) || 0));
function sizeCanvas() {
  const dpr = window.devicePixelRatio || 1, r = $("stage").getBoundingClientRect();
  drawScale = Math.min(dpr, LEVELS[level].w / Math.max(1, r.width));
  canvas.width = bgCanvas.width = Math.max(1, Math.round(r.width * drawScale));
  canvas.height = bgCanvas.height = Math.max(1, Math.round(r.height * drawScale));
  bg.state.key = "";
  lastSig = "";
  /* taller than 4:3 (a phone held upright): the video at the top, the lyrics underneath */
  portrait = !TV && r.height > r.width * 0.8;
  $("stage").classList.toggle("portrait", portrait);
}
new ResizeObserver(sizeCanvas).observe($("stage"));

/* watching for lag: of the screen's frames over 5 s (while a song plays), how many came late - over
 * twice the screen's normal frame time, learnt as it goes (TVs can run at 60, 50, 30 or 24 Hz) */
const lag = { last: 0, n: 0, late: 0, since: 0, calm: 0, triedUpAt: 0, noUp: false, base: 1000, gaps: [] };
function watchLag(now) {
  const playing = cur && clock.playing && document.visibilityState === "visible";
  const gap = now - lag.last;
  lag.last = now;
  if (!playing || gap > 1000) return void ((lag.n = lag.late = 0), (lag.since = now));
  lag.n++;
  lag.gaps.push(gap);
  if (gap > Math.max(lag.base * 1.9, 20)) lag.late++;
  if (now - lag.since < 5000) return;
  /* the screen's normal frame time: the quickest typical (median) seen so far */
  const sorted = lag.gaps.sort((a, b) => a - b), median = sorted[sorted.length >> 1] || lag.base;
  const first = lag.base === 1000;
  lag.base = Math.max(8, Math.min(lag.base, median));
  lag.gaps = [];
  const share = first ? 0 : lag.late / Math.max(1, lag.n); /* the first window only learns the rhythm */
  lag.n = lag.late = 0;
  lag.since = now;
  if (share > 0.2 && level === LEVELS.length - 1) struggling();
  if (share > 0.2 && level < LEVELS.length - 1) {
    if (now - lag.triedUpAt < 30000) lag.noUp = true; /* the sharper level didn't hold: stay put */
    level++;
    lag.calm = 0;
    store("mbxLyricsLevel3", level);
    sizeCanvas();
    console.debug(`[musicbox] lag (${Math.round(share * 100)}% late frames): lyrics now drawn ${canvas.width}x${canvas.height}`);
  } else if (share < 0.03) {
    lag.calm += 5;
    if (lag.calm >= 300 && level === 0 && videoCap < 1080) setCap(1080); /* five smooth minutes at the top: sharper video again */
    if (lag.calm >= 120 && level > 0 && !lag.noUp) { /* two smooth minutes: try a level sharper */
      level--;
      lag.calm = 0;
      lag.triedUpAt = now;
      store("mbxLyricsLevel3", level);
      sizeCanvas();
    }
  } else lag.calm = 0;
}

/* drawn every frame on a computer, 30 times a second on a TV, and not at all when nothing changed */
let lastDraw = 0, lastSig = "";
function frame(now) {
  requestAnimationFrame(frame);
  watchLag(now);
  /* at 30 a second: every other screen frame (a little early is fine - waiting for a whole 33 ms
   * would sometimes skip two frames, which shows as a stutter) */
  if (LEVELS[level].fps < 60 && now - lastDraw < 1000 / LEVELS[level].fps - 8) return;
  const W = canvas.width, H = canvas.height;
  if (!cur || !player || !player.getDuration || !settings.lyrics) {
    if (lastSig !== "empty") ctx.clearRect(0, 0, W, H), (lastSig = "empty");
    setBgAlpha(0);
    return;
  }
  const vt = videoTime();
  const sig = [vt.toFixed(3), W, H, settings.notes, cur.rec.id, cur.nudge, cur.st.alpha.toFixed(3)].join("|");
  if (sig === lastSig) return;
  lastSig = sig;
  lastDraw = now;
  const t0 = performance.now();
  ctx.clearRect(0, 0, W, H);
  if (portrait) {
    /* a phone held upright: the video along the top, the lyrics big in the space below it */
    const vh = Math.round((W * 9) / 16);
    MbxDraw.renderPhone(ctx, { song: cur.song, t: vt - cur.offset + cur.nudge, x: 0, y: vh, w: W, h: H - vh, notes: settings.notes });
    setBgAlpha(0);
    frameStat(performance.now() - t0);
    return;
  }
  MbxDraw.render(ctx, {
    song: cur.song,
    offset: cur.offset,
    t: vt - cur.offset + cur.nudge,
    dur: player.getDuration() || 0,
    W,
    H,
    u: Math.max(H / 1080, 0.4 * drawScale),
    lift: 0,
    notes: settings.notes,
    map: true,
    st: cur.st,
    bg,
  });
  setBgAlpha(cur.st.alpha);
  frameStat(performance.now() - t0);
}

/* timing, for "why does it lag?": a line in the console every 10 s (Verbose level) */
const fstat = { n: 0, ms: 0, worst: 0, since: performance.now() };
function frameStat(ms) {
  fstat.n++;
  fstat.ms += Math.max(0, ms);
  fstat.worst = Math.max(fstat.worst, ms);
  if (performance.now() - fstat.since > 10000) {
    console.debug(`[musicbox] ${fstat.n} lyric frames in 10 s, avg ${(fstat.ms / fstat.n).toFixed(1)} ms, worst ${fstat.worst.toFixed(1)} ms, canvas ${canvas.width}x${canvas.height}`);
    Object.assign(fstat, { n: 0, ms: 0, worst: 0, since: performance.now() });
  }
}

/* ------------------------------------------------------------------ the songbook
 * This screen is a session in the live database; phones open songbook.html#s=<session> (the QR
 * code) and add songs to its queue. Picks from phones play before anything else. */
const remote = new Map(); /* queue key -> {key, id, name, at} */
let session = store("mbxSession") || newSessionId();
store("mbxSession", session);
let hosted = null; /* {fb, path} once connected */
/* everything a phone needs, in the QR code: this screen's session and the key to the songs */
const songbookUrl = () => new URL(`songbook.html#s=${session}&k=${b64url.enc(keyBytes)}`, location.href).href;

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error("couldn't load " + src));
    document.head.appendChild(s);
  });
}

async function showQr() {
  if (TV) $("tvQr").hidden = false;
  /* our own copy (an ad blocker may refuse outside script hosts), the public one if that fails */
  await loadScript("qrcode.js").catch(() => loadScript("https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js"));
  const q = qrcode(0, "M");
  q.addData(songbookUrl());
  q.make();
  const src = q.createDataURL(6, 2);
  $("qr").src = $("fsQr").src = $("tvQrImg").src = src;
  if (!CLIENT) $("qrLink").href = songbookUrl(); /* in the Windows app the QR code is for phones only */
}

async function hostSongbook() {
  try {
    const fb = await liveConnect();
    const { db, database } = fb;
    let path = `${fb.base}/${session}`;
    try {
      await db.set(db.ref(database, path + "/host"), fb.uid);
    } catch {
      /* this browser lost its sign-in, so the old session isn't ours any more: start a new one */
      session = newSessionId();
      store("mbxSession", session);
      path = `${fb.base}/${session}`;
      await db.set(db.ref(database, path + "/host"), fb.uid);
    }
    hosted = { fb, path };
    const beat = () => db.set(db.ref(database, path + "/seen"), db.serverTimestamp()).catch(() => {});
    beat();
    setInterval(beat, 20000);
    const queue = db.ref(database, path + "/queue");
    db.onChildAdded(queue, (snap) => {
      const v = snap.val();
      if (!v || !songs.byId.has(v.id)) {
        if (v && kids && songsAll.byId.get(v.id)?.x) toast(`${v.name || "Someone"} picked "${v.title}" - not child-friendly, left out`);
        return void db.remove(snap.ref).catch(() => {});
      }
      remote.set(snap.key, { key: snap.key, id: v.id, name: v.name || "", uid: v.by || "", at: v.at || 0 });
      renderUpNext();
      if (!cur) next();
      else if (v.jump && cur.auto && !cur.ended) { /* they chose to skip the suggestion that's on */
        toast(`${v.name || "Someone"} skipped the suggestion: ${songs.byId.get(v.id).title}`);
        cur.ended = true;
        next();
      } else toast(`${v.name || "Someone"} added ${songs.byId.get(v.id).title}`);
    });
    db.onChildRemoved(queue, (snap) => {
      remote.delete(snap.key);
      renderUpNext();
    });
    listenShared(fb);
    listenCommands(fb, path);
    listenScores(fb, path);
    await showQr();
    $("sbStatus").textContent = "Scan to pick songs on your phone";
    publishKids();
    publishNow();
    publishPlay();
    listenSingers(fb, path);
  } catch (e) {
    $("sbStatus").textContent = "Songbook offline: " + e.message;
  }
}

function takeRemote(key) {
  remote.delete(key);
  if (hosted) hosted.fb.db.remove(hosted.fb.db.ref(hosted.fb.database, `${hosted.path}/queue/${key}`)).catch(() => {});
}

/* where the song is (in song time), for the phones that score their singers */
function publishPlay() {
  if (!hosted || !cur || !player || !player.getCurrentTime) return;
  const { db, database } = hosted.fb;
  const ref = db.ref(database, hosted.path + "/play");
  /* the database stamps `at` when the write arrives, so pos is sent a little ahead (the upload
   * delay, measured below) - while playing; paused, the song's time doesn't move */
  const sent = Date.now() + skewHost, playing = !!clock.playing;
  const pos = Math.max(0, videoTime() - cur.offset + cur.nudge) + (playing ? upDelay() / 1000 : 0);
  const v = {
    id: cur.rec.id,
    pos, /* lyrics time, with the song's timing nudge */
    playing,
    at: db.serverTimestamp(),
  };
  /* the volume and nudge for the phones' remotes - unless the database's rules are older and refuse them */
  const extra = playPlain ? {} : { vol: settings.muted ? 0 : settings.volume, nudge: cur.nudge };
  db.set(ref, { ...v, ...extra })
    .then(() => measureDelay(db, ref, pos, sent))
    .catch(() => {
      if (playPlain) return;
      playPlain = true;
      db.set(ref, v).catch(() => {});
    });
}
let playPlain = false;
setInterval(() => clock.playing && publishPlay(), 3000);

/* after a seek, a skip or the jump to #START: now, and again as YouTube settles, so the phones
 * re-anchor at once (as UltraStar Play does) */
let burstTimers = [];
function publishBurst() {
  for (const t of burstTimers) clearTimeout(t);
  publishPlay();
  burstTimers = [setTimeout(publishPlay, 250), setTimeout(publishPlay, 1000)];
}

/* The upload delay: our server-clock time when pos was read (Date.now() + Firebase's
 * .info/serverTimeOffset) against the `at` the database stored. One read-back at a time; the
 * median of the last few, 0..1.5 s. */
const delays = [];
let measuring = false;
function measureDelay(db, ref, pos, sent) {
  if (measuring || !skewKnown) return;
  measuring = true;
  db.get(ref)
    .then((snap) => {
      const v = snap.val();
      if (!v || v.pos !== pos || typeof v.at !== "number") return; /* written over since */
      delays.push(Math.max(0, Math.min(1500, v.at - sent)));
      if (delays.length > 9) delays.shift();
    })
    .catch(() => {})
    .finally(() => (measuring = false));
}
function upDelay() {
  if (!delays.length) return 0;
  const s = [...delays].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/* ------------------------------------------------------------------ singers (phones scoring themselves) */
const singers = new Map(); /* uid -> {name, part, score, rating, song, final} */
function singersNow() {
  return cur ? [...singers.values()].filter((s) => s.song === cur.rec.id) : [];
}
function paintChips() {
  const list = singersNow().sort((a, b) => (a.part || 1) - (b.part || 1) || b.score - a.score);
  $("chips").replaceChildren(
    ...list.map((s) => {
      const c = el("div", "chip" + (s.part === 2 ? " p2" : ""));
      const who = el("div", "who");
      who.append(el("span", "", s.name), el("small", "", (cur.song.tracks.length > 1 ? `Part ${s.part || 1} · ` : "") + (s.rating || "singing")));
      c.append(el("span", "dot"), who, el("span", "pts", (s.score || 0).toLocaleString()));
      return c;
    })
  );
}
function listenSingers(fb, path) {
  fb.db.onValue(fb.db.ref(fb.database, path + "/singers"), (snap) => {
    singers.clear();
    snap.forEach((c) => void singers.set(c.key, c.val() || {}));
    paintChips();
  });
}

const stars = (score) => "★".repeat(Math.round(score / 2000)) + "☆".repeat(5 - Math.round(score / 2000));

/* after a song with singers: their scores, and the song's best three (kept for good: names of up to
 * eight letters), for a few seconds before the next song */
async function showResults(rec) {
  await new Promise((r) => setTimeout(r, 2500)); /* the phones send their last lines */
  const done = [...singers.values()].filter((s) => s.song === rec.id && s.score > 0).sort((a, b) => b.score - a.score);
  if (!done.length) return;
  if (hosted) { /* tonight's scores, for the top singers screen (here and on phones) */
    const { db, database } = hosted.fb;
    for (const s of done)
      db.push(db.ref(database, hosted.path + "/scores"), { name: String(s.name).slice(0, 8), score: Math.min(10000, Math.round(s.score)), song: rec.id, title: rec.title.slice(0, 200), at: db.serverTimestamp() }).catch(() => {});
  }
  $("resTitle").textContent = rec.title;
  $("resSingers").replaceChildren(
    ...done.map((s) => {
      const r = el("div", "res-row");
      r.append(el("span", "name", s.name), el("span", "stars", stars(s.score)), el("span", "num", s.score.toLocaleString()));
      return r;
    })
  );
  let board = [];
  const fresh = new Set();
  if (hosted) {
    const { db, database } = hosted.fb;
    const ref = db.ref(database, `groups/${config.group}/board/${rec.id}`);
    try {
      const res = await db.runTransaction(ref, (cur0) => {
        const all = [...Object.values(cur0 || {})];
        for (const s of done) all.push({ name: String(s.name).slice(0, 8), score: Math.min(10000, Math.max(0, Math.round(s.score))), at: Date.now() });
        all.sort((a, b) => b.score - a.score || a.at - b.at);
        return Object.fromEntries(all.slice(0, 3).map((e, i) => [String(i), e]));
      });
      board = Object.values(res.snapshot.val() || {});
      const now = Date.now();
      board.forEach((e, i) => now - e.at < 60000 && fresh.add(i));
    } catch {
      board = [];
    }
  }
  $("resBoard").replaceChildren(
    ...(board.length
      ? board.map((e, i) => {
          const r = el("div", "res-row");
          r.append(el("span", "name", `${i + 1}. ${e.name}`));
          if (fresh.has(i)) r.append(el("span", "new", "New!"));
          r.append(el("span", "stars", stars(e.score)), el("span", "num", e.score.toLocaleString()));
          return r;
        })
      : [Object.assign(el("div", "res-row empty"), { textContent: "No scores kept yet" })])
  );
  $("scoreScreen").hidden = false;
  await new Promise((r) => setTimeout(r, 9000));
  $("scoreScreen").hidden = true;
}

function publishKids() {
  if (!hosted) return;
  const { db, database } = hosted.fb;
  db.set(db.ref(database, hosted.path + "/kids"), kids).catch(() => {});
}

function publishNow() {
  if (!hosted || !cur) return;
  const { db, database } = hosted.fb;
  db.set(db.ref(database, hosted.path + "/now"), { id: cur.rec.id, title: cur.rec.title, artist: cur.rec.artist, name: cur.by || (cur.auto ? "" : "Chosen on the screen").slice(0, 40), at: db.serverTimestamp() }).catch(() => {});
}

/* ------------------------------------------------------------------ shared by every screen
 * Videos that won't play (removed, private, not allowed outside YouTube): one screen finds out and
 * no screen picks them again. And each song's timing nudge, set from phones ("lyrics sooner /
 * later"), fixed once for everyone. */
const broken = new Set();
/* videos YouTube won't play on this screen (101/150: not allowed outside YouTube, often
 * age-restricted - fine once someone signs in to YouTube here): skipped on this device for a day */
const BLOCK_MS = 864e5;
const blockedHere = store("mbxBlocked") || {};
for (const [yt, at] of Object.entries(blockedHere)) Date.now() - at < BLOCK_MS ? broken.add(yt) : delete blockedHere[yt];
function blockHere(yt) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(yt || "")) return;
  broken.add(yt);
  blockedHere[yt] = Date.now();
  store("mbxBlocked", blockedHere);
}
function listenShared(fb) {
  const { db, database } = fb;
  db.onValue(db.ref(database, `groups/${config.group}/broken`), (snap) => {
    /* only videos gone for everyone; older marks for "not allowed here" (101/150) are ignored */
    snap.forEach((c) => void ([101, 150].includes(c.val()?.code) || broken.add(c.key)));
  });
}
function reportBroken(yt, code) {
  if (!hosted || !/^[A-Za-z0-9_-]{11}$/.test(yt || "")) return;
  broken.add(yt);
  const { db, database } = hosted.fb;
  db.set(db.ref(database, `groups/${config.group}/broken/${yt}`), { code, at: db.serverTimestamp() }).catch(() => {});
}
let nudgeOff = null;
function listenNudge(c) {
  nudgeOff?.();
  nudgeOff = null;
  if (!hosted) return;
  const { db, database } = hosted.fb;
  nudgeOff = db.onValue(db.ref(database, `groups/${config.group}/nudge/${c.rec.id}`), (snap) => {
    const ms = snap.val()?.ms || 0;
    if (c.nudge === ms / 1000) return;
    c.nudge = ms / 1000;
    if (cur === c) publishPlay();
  });
}

/* ------------------------------------------------------------------ phones as remotes
 * Phones send next / previous / play-pause / volume; the strip along the top says who did what. */
let skewHost = 0, skewKnown = false, hostSince = 0;
function listenCommands(fb, path) {
  const { db, database } = fb;
  db.onValue(db.ref(database, ".info/serverTimeOffset"), (snap) => ((skewHost = snap.val() || 0), (skewKnown = true)));
  hostSince = Date.now();
  db.onChildAdded(db.ref(database, path + "/cmd"), (snap) => {
    const v = snap.val();
    db.remove(snap.ref).catch(() => {});
    if (!v || (v.at || 0) < hostSince + skewHost - 10000) return; /* left over from before */
    runCommand(v);
  });
}
function runCommand(v) {
  const who = v.name || "Someone";
  if (v.do === "volup" || v.do === "voldown") {
    settings.volume = Math.max(0, Math.min(100, settings.volume + (v.do === "volup" ? 10 : -10)));
    settings.muted = false;
    applyVolume();
    return act(`${who} turned it ${v.do === "volup" ? "up" : "down"} to ${settings.volume}%`);
  }
  if (!cur || !player) return;
  if (v.do === "toggle") {
    act(clock.playing ? `${who} paused "${cur.rec.title}"` : `${who} carried on`);
    togglePlay();
  } else if (v.do === "next") {
    act(`${who} skipped "${cur.rec.title}"`);
    next();
  } else if (v.do === "prev") {
    /* into the song: back to its start; at its start: the song before */
    const prevId = mode.history[mode.history.length - 2], prev = prevId && MbxRecommend.info(songs, [prevId])[0];
    if (videoTime() - cur.offset > 10 || !prev) {
      act(`${who} restarted "${cur.rec.title}"`);
      seekVideo(songWindow(cur.song, cur.offset).startTo); /* the song's start (#START, if it has one) */
    } else {
      act(`${who} went back to "${prev.title}"`);
      mode.history.pop();
      playSong(prev);
    }
  }
}
/* the strip along the top: the last few things phones did, for 8 s */
const acts = [];
let actTimer = 0;
function act(text) {
  acts.push(text);
  while (acts.length > 3) acts.shift();
  $("actBar").replaceChildren(...acts.map((a) => el("div", "act", a)));
  $("actBar").hidden = false;
  clearTimeout(actTimer);
  actTimer = setTimeout(() => {
    $("actBar").hidden = true;
    acts.length = 0;
  }, 8000);
}

/* ------------------------------------------------------------------ tonight's top singers */
let tonight = [];
function listenScores(fb, path) {
  const { db, database } = fb;
  const ref = db.ref(database, path + "/scores");
  db.get(ref)
    .then((snap) => {
      /* a new night: the last score over 8 hours ago */
      const all = Object.values(snap.val() || {});
      if (all.length && Math.max(...all.map((s) => s.at || 0)) < Date.now() + skewHost - 8 * 3600e3) return db.remove(ref);
    })
    .catch(() => {})
    .finally(() =>
      db.onValue(ref, (snap) => {
        tonight = Object.values(snap.val() || {}).sort((a, b) => b.score - a.score);
        if (!$("tonightCard").hidden) paintTonight();
      })
    );
}
function paintTonight() {
  const top = tonight.slice(0, 10);
  $("tonightPodium").replaceChildren(
    ...[1, 0, 2].filter((i) => top[i]).map((i) => {
      const p = el("div", `podium p${i + 1}`);
      p.append(el("b", "", top[i].name), el("span", "pts", top[i].score.toLocaleString()), el("small", "", top[i].title), el("div", "step", String(i + 1)));
      return p;
    })
  );
  $("tonightList").replaceChildren(
    ...top.slice(3).map((s, i) => {
      const r = el("div", "res-row");
      r.append(el("span", "name", `${i + 4}. ${s.name}`), el("span", "song", s.title), el("span", "num", s.score.toLocaleString()));
      return r;
    })
  );
  if (!top.length) $("tonightList").replaceChildren(Object.assign(el("div", "res-row empty"), { textContent: "Nobody's been scored yet tonight - sing along on a phone!" }));
}
let tonightTimer = 0;
function showTonight() {
  paintTonight();
  $("tonightCard").hidden = false;
  clearTimeout(tonightTimer);
  tonightTimer = setTimeout(() => ($("tonightCard").hidden = true), 20000);
}
$("tonightBtn").addEventListener("click", showTonight);
$("tonightCard").addEventListener("click", () => ($("tonightCard").hidden = true));

/* ------------------------------------------------------------------ a struggling screen
 * At the lowest lyric level and still missing frames: the video steps down to 720p (from the next
 * song; the TV app's helper picks it up), and the screen offers to leave the lyrics to the phones. */
let videoCap = +(store("mbxVideoCap") || 1080), struggleAsked = false;
function sendCap() {
  try {
    player?.getIframe?.()?.contentWindow?.postMessage({ musicboxCap: videoCap }, "*");
  } catch {}
}
function setCap(h) {
  videoCap = h;
  store("mbxVideoCap", h);
  sendCap();
  console.debug(`[musicbox] video now at most ${h}p (from the next song)`);
}
function struggling() {
  if (videoCap > 720) setCap(720);
  if (struggleAsked || !settings.lyrics) return;
  struggleAsked = true;
  $("struggleCard").hidden = false;
  if (TV) {
    const b = [...document.querySelectorAll("#struggleCard button")];
    b.forEach((x) => (x.tabIndex = 0));
    b[0]?.focus();
  }
  setTimeout(() => ($("struggleCard").hidden = true), 30000);
}
$("struggleOff").addEventListener("click", () => {
  $("struggleCard").hidden = true;
  $("lyricsSw").checked = false;
  $("lyricsSw").dispatchEvent(new Event("change"));
  if (TV) paintTvMenu();
  toast("Lyrics off here - tap Show lyrics in the songbook to see them on your phone");
});
$("struggleKeep").addEventListener("click", () => ($("struggleCard").hidden = true));

/* ------------------------------------------------------------------ TV mode (?tv=1)
 * The page in the TV app: the video fills the screen, the QR code stays up, and the remote drives
 * it: OK pauses, Left / Right jump 10 s, Down opens Up next, Up opens the menu, Back closes what's
 * open (the app sends Escape for Back). Media keys work too. */
let hintTimer = 0;
function tvHint() {
  if (!TV) return;
  $("tvHint").hidden = false;
  $("tvHint").style.opacity = "1";
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => ($("tvHint").style.opacity = "0"), 4000);
}
function tvPanel() {
  if (!$("struggleCard").hidden) return "struggle";
  if (!$("tonightCard").hidden) return "tonight";
  if (!$("tvMenu").hidden) return "menu";
  if (document.querySelector(".side").classList.contains("open")) return "side";
  return null;
}
function tvClose() {
  $("tvMenu").hidden = true;
  $("struggleCard").hidden = true;
  $("tonightCard").hidden = true;
  document.querySelector(".side").classList.remove("open");
  document.activeElement?.blur();
}
function tvFocusables(panel) {
  if (panel === "menu") return [...document.querySelectorAll("#tvMenu .tv-item")];
  if (panel === "struggle") return [...document.querySelectorAll("#struggleCard button")];
  if (panel === "tonight") return [];
  return [...document.querySelectorAll("#upnext .row")];
}
function tvOpen(panel) {
  tvClose();
  if (panel === "menu") {
    paintTvMenu();
    $("tvMenu").hidden = false;
  } else {
    renderUpNext();
    document.querySelector(".side").classList.add("open");
  }
  const items = tvFocusables(panel);
  items.forEach((el) => (el.tabIndex = 0));
  items[0]?.focus();
}
function paintTvMenu() {
  $("tvKids").textContent = `Child-friendly: ${kids ? "On" : "Off"}`;
  $("tvLyrics").textContent = `Lyrics: ${settings.lyrics ? "On" : "Off (on phones)"}`;
  $("tvNotes").textContent = `Note bars: ${settings.notes ? "On" : "Off"}`;
}
function moveFocus(items, step) {
  const i = items.indexOf(document.activeElement);
  const n = Math.max(0, Math.min(items.length - 1, (i < 0 ? 0 : i + step)));
  items[n]?.focus();
  items[n]?.scrollIntoView({ block: "nearest" });
}
/* the welcome screen's picks: a grid, moved through by the arrows */
function moveGrid(key) {
  const picks = [...document.querySelectorAll(".pick")], chips = [...document.querySelectorAll(".tv-chip")];
  [...picks, ...chips].forEach((p) => (p.tabIndex = 0));
  /* the settings row above the songs */
  const c = chips.indexOf(document.activeElement);
  if (c >= 0) {
    if (key === "ArrowLeft" || key === "ArrowRight") chips[Math.max(0, Math.min(chips.length - 1, c + (key === "ArrowRight" ? 1 : -1)))].focus();
    else if (key === "ArrowDown") picks[0]?.focus();
    return;
  }
  let i = picks.indexOf(document.activeElement);
  if (i < 0) return picks[0]?.focus();
  const cols = Math.max(1, picks.filter((p) => p.offsetTop === picks[0].offsetTop).length);
  if (key === "ArrowUp" && i < cols) return chips[0]?.focus(); /* up from the top row: the settings */
  i += key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : key === "ArrowDown" ? cols : -cols;
  if (picks[i]) picks[i].focus();
}
function paintTvSettings() {
  $("tvSetKids").textContent = `Child-friendly: ${kids ? "On" : "Off"}`;
  $("tvSetLyrics").textContent = `Lyrics: ${settings.lyrics ? "On" : "Off"}`;
  $("tvSetNotes").textContent = `Note bars: ${settings.notes ? "On" : "Off"}`;
}
if (TV) {
  document.body.classList.add("tv");
  document.querySelector(".welcome p").textContent = "Choose one with the remote, or scan the code with your phone to pick any song:";
  document.querySelector(".pause-card span").textContent = "Press OK to carry on";
  $("tvSettings").hidden = false;
  $("tvSetKids").addEventListener("click", () => {
    $("kidsSw").click();
    paintTvSettings();
    $("tvSetKids").focus(); /* stay on the switch after the songs are refreshed */
  });
  $("tvSetLyrics").addEventListener("click", () => {
    $("lyricsSw").click();
    paintTvSettings();
    $("tvSetLyrics").focus();
  });
  $("tvSetNotes").addEventListener("click", () => {
    $("notesSw").click();
    paintTvSettings();
    $("tvSetNotes").focus(); /* stay on the switch after the songs are refreshed */
  });
  $("tvKids").addEventListener("click", () => {
    $("kidsSw").click();
    paintTvMenu();
  });
  $("tvLyrics").addEventListener("click", () => {
    $("lyricsSw").click();
    paintTvMenu();
  });
  $("tvNotes").addEventListener("click", () => {
    $("notesSw").click();
    paintTvMenu();
  });
  $("tvNext").addEventListener("click", () => {
    tvClose();
    next();
  });
  $("tvUpnext").addEventListener("click", () => tvOpen("side"));
  $("tvTonight").addEventListener("click", () => {
    tvClose();
    showTonight();
  });
  document.addEventListener(
    "keydown",
    (e) => {
      const k = e.key, panel = tvPanel();
      const handled = () => (e.preventDefault(), e.stopImmediatePropagation());
      tvHint();
      if (k === "Escape" || k === "GoBack" || k === "BrowserBack" || k === "Backspace") {
        if (panel) tvClose();
        return handled();
      }
      if (k === "MediaPlayPause" || k === "MediaPlay" || k === "MediaPause") return handled(), togglePlay();
      if (k === "MediaTrackNext" || k === "MediaFastForward") return handled(), cur && next();
      if (panel) {
        if (k === "ArrowDown" || k === "ArrowUp") moveFocus(tvFocusables(panel), k === "ArrowDown" ? 1 : -1);
        else if (k === "ArrowLeft" && panel === "side") tvClose();
        else if (k === "Enter" || k === " ") {
          const el = document.activeElement;
          if (el && el !== document.body) el.click();
          if (panel === "side") tvClose();
        }
        return handled();
      }
      if (k === "ContextMenu" || k === "Menu" || k === "Settings" || k === "m" || k === "M") return handled(), tvOpen("menu");
      if (!cur) { /* the welcome screen: pick a song, or change a setting */
        if (k.startsWith("Arrow")) moveGrid(k);
        else if (k === "Enter" && document.activeElement?.classList.contains("tv-chip")) document.activeElement.click();
        else if (k === "Enter" && document.activeElement?.classList.contains("pick")) document.activeElement.click();
        else if (k === "Enter") moveGrid("ArrowRight");
        return handled();
      }
      if (k === "Enter" || k === " ") togglePlay();
      else if (k === "ArrowDown") tvOpen("side");
      else if (k === "ArrowUp") tvOpen("menu");
      else if ((k === "ArrowLeft" || k === "ArrowRight") && player) seekVideo(Math.max(0, videoTime() + (k === "ArrowLeft" ? -10 : 10)));
      else return;
      handled();
    },
    true
  );
}

/* the TV app's helper (inside YouTube's player) says when an ad is on: it gets it out of the way
 * (skips it, or plays it muted and fast) while this card covers it */
window.addEventListener("message", (e) => {
  if (!/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(e.origin) || !e.data || typeof e.data.musicboxAd !== "boolean") return;
  $("adCard").hidden = !e.data.musicboxAd;
});

/* ------------------------------------------------------------------ in */
/* Once, on the website (not in the apps or on a TV): ads can interrupt songs, so a tip - the right
 * uBlock for this browser, or the app instead (not offered on iPhones and iPads: there's no app). */
function adTip() {
  if (TV || CLIENT || store("mbxAdTip") || !$("dlSheet").hidden || !$("gSheet").hidden) return;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua), firefox = /Firefox\//.test(ua), safari = /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
  const pick = firefox
    ? ["uBlock Origin", android ? "for Firefox on Android" : "for Firefox", "https://addons.mozilla.org/firefox/addon/ublock-origin/"]
    : android
      ? ["Firefox, then uBlock Origin", "Chrome on Android can't block ads; Firefox can", "https://play.google.com/store/apps/details?id=org.mozilla.firefox"]
      : ios || safari
        ? ["uBlock Origin Lite", "for Safari", "https://github.com/uBlockOrigin/uBOL-home#readme"]
        : ["uBlock Origin Lite", /Edg\//.test(ua) ? "for Edge (from the Chrome Web Store)" : "for Chrome and similar browsers", "https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh"];
  $("tipName").textContent = pick[0];
  $("tipFor").textContent = pick[1];
  $("tipBlock").href = pick[2];
  $("tipApp").hidden = ios;
  $("tipSheet").hidden = false;
}
function tipDone() {
  store("mbxAdTip", true);
  $("tipSheet").hidden = true;
}
$("tipOk").addEventListener("click", tipDone);
$("tipBlock").addEventListener("click", () => setTimeout(tipDone, 300));
$("tipAppBtn").addEventListener("click", () => (tipDone(), ($("dlSheet").hidden = false)));
window.onUnlocked = (...a) => {
  const r = enter(...a);
  setTimeout(adTip, 4000);
  return r;
};
function enter() {
  $("lock").hidden = true;
  $("app").hidden = false;
  renderPicks();
  renderUpNext();
  requestAnimationFrame(frame);
  loadYouTube();
  hostSongbook();
  if (TV) {
    document.body.classList.toggle("idle-screen", !cur);
    tvHint();
    setTimeout(() => !cur && moveGrid("ArrowRight"), 300);
  }
}
window.addEventListener("pagehide", leaveSong);
start().catch((e) => {
  $("lockMsg").className = "lock-msg bad";
  $("lockMsg").textContent = "Couldn't load the songs: " + e.message;
});
