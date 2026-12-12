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
 * address https://jqblooms.github.io/musicbox-karaoke/?tv=1&cast=1). Empty: no Cast button at all.
 * Stream mode (below): instead of unlocking, a phone can send its own picture of the karaoke screen. */
"use strict";

const CAST_APP_ID = "5BFF5025"; /* registered 3 Dec 2026, unpublished: only on registered Chromecasts */
const CAST_NS = "urn:x-cast:uk.musicbox.karaoke";
const CAST_RECEIVER = new URLSearchParams(location.search).get("cast") === "1";

/* ------------------------------------------------------------------ the receiver (on the Chromecast) */
const CAST_WAITING = "Waiting for a phone or computer to cast to this screen…";
/* development only: ?tv=1&cast=1&streamtest=ws://127.0.0.1:41900 - the same messages over a test
 * relay's WebSocket instead of Cast (only to this computer or the local network) */
const STREAM_TEST = (() => {
  const u = new URLSearchParams(location.search).get("streamtest");
  if (!u) return null;
  try {
    const a = new URL(u);
    const h = a.hostname.replace(/^\[|\]$/g, "");
    const local = /^(localhost|127\.\d+\.\d+\.\d+|::1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(h);
    return /^wss?:$/.test(a.protocol) && local ? a.href : null;
  } catch {
    return null;
  }
})();
if (CAST_RECEIVER && STREAM_TEST) {
  $("lockForm").hidden = true;
  $("lockMsg").textContent = CAST_WAITING;
  setTimeout(streamTestConnect, 0); /* (after this file has run) */
} else if (CAST_RECEIVER) {
  $("lockForm").hidden = true;
  $("lockMsg").textContent = CAST_WAITING;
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
  if (m && /^(stream-offer|stream-stop|ice)$/.test(m.type)) return streamSignal(m, (o) => ctx.sendCustomMessage(CAST_NS, sender, o));
  if (m && m.type === "media-direct") return void castMedia((o) => ctx.sendCustomMessage(CAST_NS, sender, o));
  if (m && m.type === "m") return void (stream && stream.castDc && stream.castDc.deliver(m.d));
  if (!m || m.type !== "unlock" || stream) return; /* (streaming from a phone: this screen doesn't host) */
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

/* ------------------------------------------------------------------ stream mode (on the Chromecast)
 * A phone (the Android app) draws the karaoke TV view itself, off screen, with its ad blocker, and
 * sends it here as fragmented MP4 (H.264 + AAC) over a WebRTC data channel; this screen just plays
 * it (Media Source Extensions) - YouTube never runs on the Chromecast. Signaling on CAST_NS (or the
 * test relay's WebSocket), JSON:
 *   phone -> TV {type: "stream-offer", sdp}, TV -> phone {type: "stream-answer", sdp},
 *   both ways {type: "ice", candidate, sdpMid, sdpMLineIndex}, phone -> TV {type: "stream-stop"}.
 * Data channel "av", binary, first byte the kind:
 *   1 JSON {mime, width, height[, mode: "sequence"]} (first; again = the phone's encoder restarted)
 *   2 the init segment (ftyp + moov), whole      5 the init segment in parts (the kind-3 header)
 *   3 [u32 BE fragment seq][u16 BE part][u16 BE part count][<= 16 KB of moof + mdat]
 *   4 JSON {t: the phone's lyrics time} (not used here)
 * TV -> phone, text: {type: "stats", buffer: seconds buffered ahead of what's shown, dropped, total: the
 * video's dropped / total frames so far, seeks: jumps to catch up so far} every 2 s - a phone can lower
 * its bitrate or frame rate when this TV can't keep up
 * (and {type: "error", why} when this TV can't play the phone's format). */
const STREAM_ICE = [{ urls: "stun:stun.l.google.com:19302" }];
const STREAM_LEAD = 0.4; /* the aim: this far behind the newest video (0.3 - 0.6 s) */
const STREAM_JUMP = 2.0; /* further behind than this: jump up */
let stream = null;

async function streamSignal(m, reply) {
  if (m.type === "stream-stop") return streamStop();
  if (m.type === "ice") {
    const s = stream;
    if (!s || !m.candidate) return; /* ("" or none: the end of the phone's candidates) */
    const typ = (/ typ (\w+)/.exec(String(m.candidate)) || [])[1] || "?";
    s.diag.remote[typ] = (s.diag.remote[typ] || 0) + 1;
    const c = { candidate: String(m.candidate), sdpMid: m.sdpMid ?? null, sdpMLineIndex: m.sdpMLineIndex ?? null };
    if (c.sdpMid == null && c.sdpMLineIndex == null) c.sdpMLineIndex = 0;
    if (!s.remoteSet) return void s.iceQ.push(c);
    return s.pc.addIceCandidate(c).catch((e) => console.warn("[stream] ice", e));
  }
  /* an offer: a new stream (replacing any other) */
  streamStop();
  const s = streamStart(reply);
  await s.pc.setRemoteDescription({ type: "offer", sdp: String(m.sdp || "") });
  if (stream !== s) return;
  s.remoteSet = true;
  for (const c of s.iceQ.splice(0)) s.pc.addIceCandidate(c).catch((e) => console.warn("[stream] ice", e));
  await s.pc.setLocalDescription(await s.pc.createAnswer());
  if (stream !== s) return;
  reply({ type: "stream-answer", sdp: s.pc.localDescription.sdp });
  s.diag.answered = true;
  /* candidates that came inside the phone's offer (not trickled) count too */
  for (const typ of String(m.sdp || "").match(/a=candidate:[^\r\n]* typ (\w+)/g) || []) {
    const t = / typ (\w+)/.exec(typ)[1];
    s.diag.remote[t] = (s.diag.remote[t] || 0) + 1;
  }
}

function streamStart(reply, noPc) {
  const pc = noPc ? null : new RTCPeerConnection({ iceServers: STREAM_ICE });
  const layer = el("div", "stream-layer"), video = el("video"), msg = el("div", "stream-msg", "Connecting to the phone…");
  const tap = el("button", "btn blue stream-tap", "Tap to start");
  video.playsInline = true;
  video.disableRemotePlayback = true;
  tap.type = "button";
  tap.hidden = true;
  tap.addEventListener("click", () => streamPlay(s));
  layer.append(video, msg, tap);
  const s = {
    pc, reply, dc: null, iceQ: [], remoteSet: false, layer, video, msg, tap,
    ms: null, sb: null, ops: [], parts: new Map(), initParts: new Map(), ready: new Map(), next: null, gapAt: 0,
    started: false, lastT: -1, lastTAt: 0, timers: [], n: { frags: 0, bytes: 0, appends: 0, seeks: 0, dropped: 0 },
    diag: { local: {}, remote: {}, answered: false, channels: [] },
  };
  stream = s;
  window.mbxStream = s; /* (for tests) */
  if (pc) pc.onicecandidate = (e) => {
    const c = e.candidate;
    if (c && c.candidate) {
      const typ = (/ typ (\w+)/.exec(c.candidate) || [])[1] || "?";
      s.diag.local[typ] = (s.diag.local[typ] || 0) + 1;
      reply({ type: "ice", candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex });
    }
  };
  /* while connecting: what's happening, on the TV (so a failed connection says why) */
  const t0 = Date.now();
  s.timers.push(setInterval(() => {
    if (stream !== s || s.n.frags > 0 || s.media || !pc) return; /* the picture is coming (or the song): nothing to explain */
    const d = s.diag, list = (o) => Object.entries(o).map(([k, n]) => `${n} ${k}`).join(", ") || "none";
    const linked = /^(connected|completed)$/.test(pc.iceConnectionState);
    let text;
    if (linked) {
      /* the Wi-Fi link works: what about the picture channel? */
      text = `Connected to the phone, waiting for the picture (channels: ${d.channels.join(", ") || "none yet"}; ` +
        `channel state: ${s.dc ? s.dc.readyState : "-"}; sctp: ${pc.sctp ? pc.sctp.state : "?"}; received: ${s.n.bytes} bytes)`;
      if (Date.now() - t0 > 15000)
        text += !d.channels.length
          ? " - the phone hasn't opened its picture channel. Stop on the phone and cast again; if it keeps happening, tell musicbox's maker what this says."
          : " - the channel is open but nothing is arriving: the phone may not be able to encode video. Tell musicbox's maker what this says.";
    } else {
      text = `Connecting to the phone… (link: ${pc.iceConnectionState}; this TV: ${list(d.local)}; from the phone: ${list(d.remote)}${d.answered ? "" : "; no answer sent yet"})`;
      if (Date.now() - t0 > 15000)
        text += d.remote.host || d.remote.srflx
          ? " - the phone and this TV can't reach each other directly. Are they on the same Wi-Fi (not a guest network)? Some routers keep devices apart."
          : " - nothing has arrived from the phone. Try Stop on the phone and cast again.";
    }
    msg.textContent = text;
  }, 500));
  const gone = () => stream === s && /^(failed|closed)$/.test(pc.connectionState || pc.iceConnectionState) && streamStop();
  if (pc) pc.onconnectionstatechange = pc.oniceconnectionstatechange = gone;
  if (pc) pc.ondatachannel = (e) => {
    s.diag.channels.push(JSON.stringify(e.channel.label));
    if (e.channel.label === "av") streamChannel(s, e.channel);
    else if (e.channel.label === "media" && !s.media) mediaChannel(s, e.channel);
  };
  /* only one picture and one sound: the karaoke screen behind stops and hides */
  document.body.classList.add("streaming");
  streamQuiet();
  document.body.append(layer);
  s.timers.push(setInterval(() => streamTick(s), 250));
  return s;
}

/* the karaoke screen's own player (if this screen had been unlocked) stays paused while streaming */
function streamQuiet() {
  try {
    if (typeof player !== "undefined" && player?.getPlayerState?.() === 1) player.pauseVideo();
  } catch {}
}

function streamStop() {
  const s = stream;
  if (!s) return;
  stream = null;
  for (const t of s.timers) clearInterval(t);
  mediaStop(s);
  try {
    s.dc?.close();
  } catch {}
  try {
    s.pc?.close();
  } catch {}
  s.video.pause();
  s.video.removeAttribute("src");
  s.video.load();
  s.layer.remove();
  document.body.classList.remove("streaming");
  if (!keyBytes) {
    $("lockMsg").className = "lock-msg";
    $("lockMsg").textContent = CAST_WAITING;
  }
}

function streamChannel(s, dc) {
  s.dc = dc;
  dc.binaryType = "arraybuffer";
  dc.onmessage = (e) => {
    if (stream !== s || typeof e.data === "string") return;
    try {
      streamData(s, new Uint8Array(e.data));
    } catch (err) {
      console.warn("[stream]", err);
    }
  };
  dc.onclose = () => stream === s && streamStop();
  s.msg.textContent = "Starting…";
  s.timers.push(setInterval(() => {
    const q = s.video.getVideoPlaybackQuality ? s.video.getVideoPlaybackQuality() : null;
    streamSend(s, {
      type: "stats", buffer: Math.round(streamAhead(s) * 1000) / 1000,
      dropped: q ? q.droppedVideoFrames : 0, total: q ? q.totalVideoFrames : 0, seeks: s.n.seeks,
    });
  }, 2000));
}

/* Media mode over the Cast connection itself, for when WebRTC can't connect the phone and this TV: a
 * stand-in data channel that carries the same JSON messages as {type: "m", d: "<json>"} Cast messages.
 * Text only (no sprites, no song bytes): the song comes from the phone's own web server ("direct" in load). */
function castMedia(reply) {
  streamStop();
  const s = streamStart(reply, true);
  const dc = {
    label: "media", readyState: "open", binaryType: "arraybuffer", onmessage: null, onclose: null, cast: true,
    send(d) {
      if (typeof d !== "string") throw new Error("binary over the Cast connection");
      reply({ type: "m", d });
    },
    close() {
      if (dc.readyState === "closed") return;
      dc.readyState = "closed";
      if (dc.onclose) dc.onclose();
    },
    addEventListener() {},
    deliver(d) {
      if (dc.readyState === "open" && dc.onmessage) dc.onmessage({ data: String(d) });
    },
  };
  s.castDc = dc;
  s.diag.channels.push('"media" (over Cast)');
  mediaChannel(s, dc);
}

function streamSend(s, o) {
  try {
    if (s.dc && s.dc.readyState === "open") s.dc.send(JSON.stringify(o));
  } catch {}
}

/* [kind][u32 seq][u16 part][u16 count][bytes]: the whole thing once every part is in, else null */
function streamPart(map, u8) {
  const d = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const seq = d.getUint32(1), part = d.getUint16(5), count = d.getUint16(7);
  let f = map.get(seq);
  if (!f) map.set(seq, (f = { n: count, got: 0, parts: new Array(count), at: Date.now() }));
  if (part >= f.n || f.parts[part]) return null;
  f.parts[part] = u8.subarray(9);
  if (++f.got < f.n) return null;
  map.delete(seq);
  let len = 0;
  for (const p of f.parts) len += p.length;
  const out = new Uint8Array(len);
  for (let i = 0, o = 0; i < f.parts.length; o += f.parts[i].length, i++) out.set(f.parts[i], o);
  return { seq, bytes: out };
}

const isFtyp = (u8, at) => u8.length >= at + 8 && String.fromCharCode(u8[at + 4], u8[at + 5], u8[at + 6], u8[at + 7]) === "ftyp";

function streamData(s, u8) {
  const kind = u8[0];
  s.n.bytes += u8.length;
  if (kind === 1) return streamMedia(s, JSON.parse(new TextDecoder().decode(u8.subarray(1))));
  if (kind === 2 && (isFtyp(u8, 1) || !isFtyp(u8, 9))) return void s.ops.push(u8.slice(1));
  if (kind === 2 || kind === 5) {
    const f = streamPart(s.initParts, u8);
    if (f) s.ops.push(f.bytes);
    return void streamPump(s);
  }
  if (kind === 3) {
    const f = streamPart(s.parts, u8);
    if (!f) return;
    s.n.frags++;
    if (s.next === null) s.next = f.seq;
    if (f.seq < s.next) return void s.n.dropped++; /* too late: skipped */
    s.ready.set(f.seq, f.bytes);
    streamOrder(s);
  }
  /* kind 4 (the phone's lyrics time): not needed here */
}

/* fragments go in by sequence number; one that never completes (the phone dropped it) is given up
 * after a second, or when four later ones are waiting */
function streamOrder(s) {
  const take = () => {
    while (s.ready.has(s.next)) {
      s.ops.push(s.ready.get(s.next));
      s.ready.delete(s.next++);
      s.gapAt = 0;
    }
  };
  take();
  if (s.ready.size) {
    s.gapAt = s.gapAt || Date.now();
    if (s.ready.size >= 4 || Date.now() - s.gapAt > 1000) {
      const first = Math.min(...s.ready.keys());
      s.n.dropped += first - s.next;
      s.next = first;
      for (const k of s.parts.keys()) if (k < first) s.parts.delete(k);
      take();
    }
  }
  streamPump(s);
}

/* kind 1: (a new) MediaSource for the phone's format */
function streamMedia(s, info) {
  const mime = String(info.mime || "");
  const v = s.video;
  if (!window.MediaSource || !MediaSource.isTypeSupported(mime)) {
    s.msg.textContent = "This TV can't play the phone's video.";
    return streamSend(s, { type: "error", why: "unsupported: " + mime });
  }
  s.ops = [];
  s.sb = null;
  s.parts.clear();
  s.initParts.clear();
  s.ready.clear();
  s.next = null;
  s.started = false;
  const ms = new MediaSource();
  s.ms = ms;
  v.src = URL.createObjectURL(ms);
  ms.addEventListener("sourceopen", () => {
    if (s.ms !== ms || stream !== s) return;
    try {
      const sb = ms.addSourceBuffer(mime);
      sb.mode = info.mode === "sequence" ? "sequence" : "segments"; /* the phone's timestamps run on */
      sb.addEventListener("updateend", () => streamPump(s));
      sb.addEventListener("error", () => console.warn("[stream] SourceBuffer error"));
      s.sb = sb;
      streamPump(s);
    } catch (e) {
      s.msg.textContent = "This TV can't play the phone's video.";
      streamSend(s, { type: "error", why: String(e?.message || e) });
    }
  }, { once: true });
}

/* one append (or removal) at a time */
function streamPump(s) {
  const sb = s.sb;
  if (!sb || sb.updating || !s.ops.length || s.ms.readyState !== "open") return;
  const op = s.ops[0];
  try {
    if (op.remove) sb.remove(op.remove[0], op.remove[1]);
    else sb.appendBuffer(op);
    s.ops.shift();
    if (!op.remove) s.n.appends++;
  } catch (e) {
    if (e.name === "QuotaExceededError" && sb.buffered.length) {
      /* full: let the oldest go (keeping 10 s), then try again; nothing to let go - skip it */
      const from = sb.buffered.start(0), to = s.video.currentTime - 10;
      if (to > from + 0.5) return void sb.remove(from, to);
    }
    console.warn("[stream] append", e);
    s.ops.shift();
    s.n.dropped++;
  }
}

/* seconds buffered ahead of what's showing */
function streamAhead(s) {
  const b = s.video.buffered;
  return b.length ? Math.max(0, b.end(b.length - 1) - s.video.currentTime) : 0;
}

function streamPlay(s) {
  if (s.playing) return;
  const p = s.video.play();
  if (!p) return;
  s.playing = true;
  p.then(() => (s.tap.hidden = true)).catch(() => {
    /* a desktop test browser wants a click first; on the Chromecast it's simply tried again */
    if (STREAM_TEST) s.tap.hidden = false;
  }).then(() => (s.playing = false));
}

/* four times a second: keep close behind the newest video (the live edge) */
function streamTick(s) {
  streamQuiet();
  if (s.media) return; /* (media mode: the video follows the phone's clock instead) */
  if (s.ready.size) streamOrder(s);
  const v = s.video, b = v.buffered;
  if (!b.length) return;
  const start = b.start(b.length - 1), end = b.end(b.length - 1), now = Date.now();
  if (!s.started) {
    if (end - start < STREAM_LEAD) return;
    s.started = true;
    s.msg.textContent = "";
    v.currentTime = Math.max(start, end - STREAM_LEAD);
    return streamPlay(s);
  }
  if (v.paused && !s.tap.hidden) return; /* (waiting for "Tap to start": it jumps up after) */
  const ahead = end - v.currentTime;
  /* Behind (or in a gap): jump up - but only when well behind. A jump makes the TV decode again from
   * the last keyframe, which a slow TV can't afford often; and playing faster or slower to keep
   * close (time-stretching the sound) costs it too, so it always plays at normal speed. */
  if (v.currentTime < start - 0.05 || ahead > STREAM_JUMP) {
    v.currentTime = Math.max(start, end - STREAM_LEAD);
    s.n.seeks++;
  }
  if (v.playbackRate !== 1) v.playbackRate = 1;
  if (v.paused) {
    if (s.tap.hidden) streamPlay(s);
  } else if (v.currentTime !== s.lastT) (s.lastT = v.currentTime), (s.lastTAt = now);
  else if (now - s.lastTAt > 3000 && ahead > 0.3) {
    /* stuck with video to play: nudge */
    v.currentTime = Math.min(end - 0.1, v.currentTime + 0.1);
    s.lastTAt = now;
    s.n.seeks++;
  }
  /* only the last few seconds are kept (a Chromecast has little memory) */
  if (v.currentTime - b.start(0) > 15 && !s.ops.some((o) => o.remove)) s.ops.push({ remove: [b.start(0), v.currentTime - 10] }), streamPump(s);
}

/* ------------------------------------------------------------------ media mode (on the Chromecast)
 * The smoother way: instead of a picture, the phone (ChartDL) sends the song's FILE and this screen
 * plays it itself in a <video> (the TV's own decoder, normal buffering) and draws the lyrics over it
 * with draw.js, timed by its own video. The file's bytes come over the same WebRTC link, on a data
 * channel "media", and reach the <video> through castmedia-sw.js (a Service Worker answering the
 * video's Range requests; castmedia.js asks this page for the bytes). The phone stays in charge:
 * it sends its player's position and this video follows it.
 * Channel "media": text = JSON, binary = file bytes.
 *   TV -> phone {type: "hello", v: 2, sprites: 1} (on open; v: 1 / no sprites = a TV without
 *     castsprites.js), {type: "range", req, file, start, end} (end inclusive, <= 256 KiB), {type: "cancel", req},
 *     {type: "stats", file, t, buffered, dropped, total, playing, overlay: "sprites"|"canvas", level} every 2 s,
 *     {type: "error", file, why} (the phone falls back to the picture stream), {type: "ended", file},
 *     {type: "want", file, keys} (sprites this TV needs soon, most urgent first)
 *   phone -> TV {type: "load", file, size, mime, hasVideo, title, artist, cover, chart, offset, nudge,
 *     cuts, fileDur}, {type: "clock", file, pos, playing}, {type: "nudge", nudge}, {type: "volume", v},
 *     {type: "qr", src}, {type: "stop"}, {type: "range-error", req, why},
 *     {type: "plan", file, plan} (MbxDraw.spritePlan: the lyrics as sprites), {type: "img", file, key, id, mime}
 *     (a sprite image follows in kind-7 parts)
 *   binary phone -> TV: [u8 6][u32 BE req][u32 BE offset within the request][<= 16 KB] (file bytes),
 *     [u8 7][u32 BE img id][u16 BE part][u16 BE count][<= 16 KB] (a sprite image)
 * Lyrics: with a plan, castsprites.js places the phone's pre-rendered sprites and animates them on the
 * compositor (no per-frame work here); whenever what's on screen isn't there yet (or with no plan: an
 * older phone) a canvas draws them with draw.js, adapting its frame rate / detail to a slow TV. */
const MEDIA_RANGE = 256 * 1024; /* bytes per range request */
const MEDIA_INFLIGHT = 2; /* range requests at once (per read) */
const MEDIA_BLOB_MAX = 200 * 1024 * 1024; /* the whole-file fallback: songs up to this size */
const MEDIA_SEEK = 0.75; /* off the phone by more than this: jump */
const MEDIA_FPS = 30;
const MEDIA_W = 1280, MEDIA_H = 720;
/* the canvas fallback's levels: frames a second, and from L2 the lyrics bar only (no notes lane, no word map) */
const MEDIA_LEVELS = [{ fps: 30, full: true }, { fps: 20, full: true }, { fps: 15, full: false }, { fps: 10, full: false }];
const MEDIA_WANT_AGAIN = 2000; /* ms: a sprite asked for and not here asked for again */
let mediaReq = 0;

function mediaSpritesOk() {
  return typeof MbxCastSprites !== "undefined" && typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
}

function mediaBridge() {
  return typeof MbxCastMedia !== "undefined" ? MbxCastMedia : null;
}
/* the reader only: the Service Worker itself is registered when a "media" channel opens, never on page
 * load (a Chromecast that can't take Service Workers must still do the picture stream) */
if (CAST_RECEIVER && mediaBridge()) {
  try {
    MbxCastMedia.setReader(mediaRead);
  } catch (e) {
    console.warn("[media]", e);
  }
}

/* the phone opened a "media" channel */
function mediaChannel(s, dc) {
  s.dc = dc;
  dc.binaryType = "arraybuffer";
  const stage = el("div", "media-stage"), bg = el("canvas", "media-bg"), over = el("canvas", "media-over");
  /* the glass panels behind the canvas lyrics: drawn once (MbxDraw.render's bg), faded by CSS opacity */
  const glass = el("canvas", "media-glass");
  /* the sprites: a MEDIA_W x MEDIA_H box scaled to the stage */
  const sprites = el("div", "media-sprites");
  sprites.style.cssText = `width:${MEDIA_W}px;height:${MEDIA_H}px;transform-origin:0 0;opacity:0;pointer-events:none`;
  const qr = el("div", "media-qr"), qrImg = el("img");
  bg.width = over.width = glass.width = MEDIA_W;
  bg.height = over.height = glass.height = MEDIA_H;
  bg.hidden = true;
  glass.style.opacity = "0";
  qr.hidden = true;
  qrImg.alt = "";
  qr.append(qrImg, el("b", "", "Pick songs"));
  const v = s.video;
  v.preload = "auto";
  stage.append(bg, v, glass, sprites, over, qr);
  s.layer.insertBefore(stage, s.msg);
  const m = (s.media = {
    dc, stage, bg, over, ctx: over.getContext("2d"), glass, glassSt: { key: null }, qr, qrImg,
    file: null, url: null, info: null, song: null, st: { alpha: 0, alphaTarget: 0 },
    clock: null, lastSeek: 0, dirty: true, drawnT: -1, drawnAt: 0, nextV: 0, raf: 0, frameTimer: 0, cover: null,
    reqs: new Map(), reads: new Set(), failed: false,
    /* the overlay: "canvas" (draw.js every frame, at an adaptive level) or "sprites" (castsprites.js) */
    mode: "canvas", region: null,
    ad: { level: 0, secAt: 0, frames: 0, late: 0, bad: 0, good: 0 },
    sp: { holder: sprites, inst: null, plan: null, blobs: new Map(), parts: new Map(), asked: new Map(), cutTimer: 0, tick: 0 },
  });
  mediaRegion(s);
  const scale = () => {
    if (stream !== s) return;
    const k = stage.clientWidth / MEDIA_W;
    sprites.style.transform = `scale(${k > 0 ? k : 1})`;
  };
  scale();
  window.addEventListener("resize", scale);
  s.timers.push(setInterval(scale, 5000)); /* (a cheap check, should the stage change without a resize) */
  s.msg.textContent = "Starting…";
  const open = () => {
    if (stream !== s) return;
    mediaSend(s, mediaSpritesOk() && !dc.cast ? { type: "hello", v: 2, sprites: 1, direct: 1 } : { type: "hello", v: 1, direct: 1 });
    const b = mediaBridge();
    if (!b) return mediaFail(s, "this TV's page has no castmedia.js");
    b.ready().then(() => {}, () => {}); /* (no Service Worker: songs come whole instead, see mediaLoad) */
  };
  if (dc.readyState === "open") open();
  else dc.addEventListener("open", open, { once: true });
  dc.onmessage = (e) => {
    if (stream !== s) return;
    try {
      if (typeof e.data === "string") mediaMessage(s, JSON.parse(e.data));
      else mediaBytes(s, e.data);
    } catch (err) {
      console.warn("[media]", err);
    }
  };
  dc.onclose = () => stream === s && streamStop();
  v.addEventListener("loadedmetadata", () => stream === s && (mediaLook(s), mediaFollow(s, true)));
  v.addEventListener("playing", () => stream === s && ((s.msg.textContent = ""), (s.tap.hidden = true)));
  v.addEventListener("seeked", () => (m.dirty = true));
  /* the sprites' animations follow this video: re-set on every change of its clock */
  for (const ev of ["playing", "pause", "seeking", "seeked", "waiting", "ratechange", "ended"])
    v.addEventListener(ev, () => stream === s && s.media === m && mediaSync(s, ev === "seeked" || ev === "seeking"));
  v.addEventListener("error", () => {
    if (stream !== s || !m.url || v.getAttribute("src") !== m.url) return; /* (a src being taken away) */
    if (m.via === "direct") return mediaIndirect(s, "the TV's player refused the phone's address: " + (v.error ? v.error.code : "?"));
    const err = v.error;
    mediaFail(s, `the TV can't play it (${m.info?.mime || "?"}): ${err ? err.code + " " + (err.message || "") : "error"}`.trim());
  });
  v.addEventListener("ended", () => stream === s && m.file && mediaSend(s, { type: "ended", file: m.file }));
  s.timers.push(setInterval(() => {
    if (stream !== s || !m.file) return;
    mediaWatch(s);
    const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
    mediaSend(s, {
      type: "stats", file: m.file, t: Math.round(v.currentTime * 1000) / 1000,
      buffered: Math.round(mediaAhead(v) * 1000) / 1000,
      dropped: q ? q.droppedVideoFrames : 0, total: q ? q.totalVideoFrames : 0, playing: !v.paused,
      overlay: m.mode, level: m.mode === "sprites" ? 0 : m.ad.level,
      loading: v.readyState < 2, diag: m.diag || "",
    });
  }, 2000));
  s.timers.push(setInterval(() => stream === s && mediaFollow(s, false), 500));
  /* sprites: which overlay to show, what to ask for, and a resync every second */
  s.timers.push(setInterval(() => {
    if (stream !== s || s.media !== m || !m.sp.plan) return;
    mediaOverlay(s);
    mediaWant(s, false);
    if (++m.sp.tick % 4 === 0) mediaSync(s, false);
  }, 250));
  /* paced on the display's frame grid: frames at nextV, nextV + slot, ... (rAF times; 60 Hz assumed).
   * Below 30 fps a timer wakes half a display frame before the slot, then rAF - not a rAF every
   * display frame skipping most (each one is a main-thread frame and a commit even when nothing's
   * drawn). (A rAF asked for between display frames may get the last one's time: that one counts
   * too.) At 30 fps: rAF every display frame, every other one drawn (a timer there can't hold the
   * beat). */
  m.frame = (now) => {
    m.raf = 0;
    if (stream !== s || s.media !== m || m.mode !== "canvas") return;
    const lv = MEDIA_LEVELS[m.ad.level], slot = 1000 / lv.fps, fi = 1000 / 60, timed = slot > 2.5 * fi;
    if (now >= m.nextV - (timed ? fi : 0) - 4) {
      const prev = m.drawnAt, t0 = performance.now();
      if (mediaDraw(s, now)) mediaAdapt(s, now, prev, performance.now() - t0, slot);
      m.nextV = m.nextV + slot > now ? m.nextV + slot : now + slot; /* (after a stall: from now) */
    }
    const wait = timed ? m.nextV - fi / 2 - performance.now() : 0;
    if (wait > 1) m.frameTimer = setTimeout(() => ((m.frameTimer = 0), (m.raf = requestAnimationFrame(m.frame))), wait);
    else m.raf = requestAnimationFrame(m.frame);
  };
  m.raf = requestAnimationFrame(m.frame);
}

function mediaSend(s, o) {
  try {
    if (s.dc && s.dc.readyState === "open") s.dc.send(JSON.stringify(o));
  } catch {}
}

/* this TV can't do it: the phone goes back to the picture stream */
function mediaFail(s, why) {
  const m = s.media;
  if (!m || m.failed) return;
  m.failed = true;
  console.warn("[media]", why);
  s.msg.textContent = "Switching to the picture stream…";
  mediaSend(s, { type: "error", file: m.file, why });
}

function mediaMessage(s, o) {
  const m = s.media, v = s.video;
  if (!o || typeof o !== "object") return;
  switch (o.type) {
    case "load":
      return mediaLoad(s, o);
    case "clock": {
      if (o.file != null && o.file !== m.file) return;
      /* a jump / play / pause on the phone is followed at once; the regular ticks wait for a jump to load */
      const p = m.clock, now = performance.now(), pos = +o.pos || 0, playing = !!o.playing;
      const jump = !p || p.playing !== playing || Math.abs(p.pos + (p.playing ? (now - p.at) / 1000 : 0) - pos) > 1;
      m.clock = { pos, playing, at: now };
      return mediaFollow(s, jump);
    }
    case "nudge":
      if (m.info) m.info.nudge = +o.nudge || 0;
      m.dirty = true;
      /* (song times shift at once; a phone that sends sprites also sends a new plan for it) */
      return void mediaSync(s, false);
    case "plan":
      return mediaPlan(s, o);
    case "img":
      if (o.file !== m.file || !o.key || o.id == null) return;
      for (const [id, im] of m.sp.parts) if (im.key === String(o.key)) m.sp.parts.delete(id); /* (an unfinished one, sent again) */
      m.sp.parts.set(+o.id, { key: String(o.key), mime: String(o.mime || "image/png"), file: m.file, parts: [], got: 0 });
      return;
    case "volume":
      v.volume = Math.max(0, Math.min(1, +o.v || 0));
      return;
    case "qr":
      if (!o.src) return void (m.qr.hidden = true);
      m.qrImg.onload = () => stream === s && (m.qr.hidden = false);
      m.qrImg.onerror = () => (m.qr.hidden = true);
      m.qrImg.src = String(o.src);
      return;
    case "range-error": {
      const r = m.reqs.get(o.req);
      if (r) r.read.fail(new Error("phone: " + (o.why || "can't read the file")));
      return;
    }
    case "stop":
      return streamStop();
  }
}

/* a song: the file into the <video>, the chart for the lyrics */
function mediaLoad(s, o) {
  const m = s.media, v = s.video, b = mediaBridge();
  const file = String(o.file || "");
  m.info = {
    mime: String(o.mime || ""), size: +o.size || 0, hasVideo: o.hasVideo !== false,
    title: String(o.title || ""), artist: String(o.artist || ""), cover: o.cover ? String(o.cover) : null,
    offset: +o.offset || 0, nudge: +o.nudge || 0, fileDur: +o.fileDur || 0,
    cuts: Array.isArray(o.cuts) ? o.cuts.filter((c) => Array.isArray(c) && c.length >= 2).map((c) => [+c[0], +c[1]]).sort((a, b) => a[0] - b[0]) : [],
  };
  /* the phone's own web server for this song (newer phones): played straight from there */
  m.direct = typeof o.direct === "string" && /^https?:\/\//.test(o.direct) ? o.direct : null;
  m.via = "";
  try {
    m.song = o.chart ? MbxChart.parse(String(o.chart)) : null;
    if (m.song && !(m.song.tracks && m.song.tracks.length)) m.song = null;
  } catch (e) {
    console.warn("[media] chart", e);
    m.song = null;
  }
  m.st = { alpha: 0, alphaTarget: 0 };
  m.dirty = true;
  m.clock = null;
  m.file = file;
  /* the old song's sprites out: the canvas draws until this one's plan and sprites are here */
  const sp = m.sp;
  if (sp.inst) sp.inst.setPlan(null);
  sp.plan = null;
  sp.blobs.clear();
  sp.parts.clear();
  sp.asked.clear();
  clearTimeout(sp.cutTimer);
  mediaShow(s, "canvas");
  mediaRegion(s);
  m.failed = false;
  /* the old file out of the <video> first, so its failing reads aren't taken for this song's error */
  m.url = null;
  if (v.getAttribute("src")) {
    v.pause();
    v.removeAttribute("src");
    v.load();
  }
  for (const r of [...m.reads]) r.fail(new Error("another song")); /* (the old file's reads) */
  mediaBackground(s);
  if (!b && !m.direct) return mediaFail(s, "this TV's page has no castmedia.js");
  if (m.info.mime && v.canPlayType && v.canPlayType(m.info.mime.split(";")[0]) === "") return mediaFail(s, "this TV can't play " + m.info.mime);
  s.msg.textContent = "Loading the song…";
  if (m.blobUrl) URL.revokeObjectURL(m.blobUrl);
  m.blobUrl = null;
  m.blob = false;
  m.bytesIn = 0;
  m.rangesSent = 0;
  m.diag = "";
  m.rateAt = 0;
  m.loadAt = performance.now();
  if (m.direct) {
    /* straight from the phone's web server: the TV's player reads ahead and seeks by itself */
    m.via = "direct";
    m.url = m.direct;
    v.src = m.url;
    v.load();
    return;
  }
  m.via = "channel";
  b.ready().then((ok) => {
    if (stream !== s || m.file !== file) return;
    if (!ok) return mediaBlob(s); /* no Service Worker on this TV: the whole file, then play it */
    m.url = b.register(file, { size: m.info.size, mime: m.info.mime });
    v.src = m.url;
    v.load();
  }, () => stream === s && m.file === file && mediaBlob(s));
}

/* The TV's player couldn't use the phone's address itself (e.g. it won't load http media in this page).
 * If this page can still fetch it, the bytes come that way (Service Worker, or the whole file); if not,
 * over the WebRTC channel as before (when there is one). */
async function mediaIndirect(s, why) {
  const m = s.media, v = s.video, file = m.file, b = mediaBridge();
  if (!m || m.via !== "direct" || m.failed) return;
  console.warn("[media]", why);
  m.via = "probing";
  m.url = null;
  if (v.getAttribute("src")) {
    v.pause();
    v.removeAttribute("src");
    v.load();
  }
  let ok = false;
  try {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 5000);
    const r = await fetch(m.direct, { headers: { Range: "bytes=0-0" }, signal: ac.signal, cache: "no-store" });
    clearTimeout(t);
    ok = r.ok;
    r.body && r.body.cancel().catch(() => {});
  } catch {}
  if (stream !== s || s.media !== m || m.file !== file) return;
  if (!ok && !(s.dc && !s.dc.cast)) return mediaFail(s, why + "; this TV can't reach the phone's address either");
  m.via = ok ? "fetch" : "channel";
  m.diag = m.via === "fetch" ? "phone's address, fetched" : "phone's address unreachable: over WebRTC";
  m.loadAt = performance.now();
  if (!b) return mediaBlob(s);
  b.ready().then((ready) => {
    if (stream !== s || m.file !== file || m.failed) return;
    if (!ready) return mediaBlob(s);
    m.url = b.register(file, { size: m.info.size, mime: m.info.mime });
    v.src = m.url;
    v.load();
  }, () => stream === s && m.file === file && mediaBlob(s));
}

/* exactly end-start+1 bytes of the song from the phone's web server */
function mediaReadDirect(s, m, start, end) {
  const ac = new AbortController();
  let rd = null, skip = 0, left = end - start + 1;
  return new ReadableStream({
    async start(c) {
      try {
        const r = await fetch(m.direct, { headers: { Range: `bytes=${start}-${end}` }, signal: ac.signal, cache: "no-store" });
        if (!r.ok || !r.body) throw new Error("phone's server: HTTP " + r.status);
        skip = r.status === 206 ? 0 : start; /* (a server that ignored Range) */
        rd = r.body.getReader();
      } catch (e) {
        c.error(e);
      }
    },
    async pull(c) {
      if (!rd) return;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) return left > 0 ? c.error(new Error("the phone's file ended early")) : c.close();
        let u8 = value;
        if (skip) {
          const n = Math.min(skip, u8.length);
          skip -= n;
          u8 = u8.subarray(n);
        }
        if (u8.length > left) u8 = u8.subarray(0, left);
        if (!u8.length) continue;
        left -= u8.length;
        m.bytesIn = (m.bytesIn || 0) + u8.length;
        c.enqueue(u8);
        if (!left) {
          rd.cancel().catch(() => {});
          return c.close();
        }
        return;
      }
    },
    cancel() {
      ac.abort();
    },
  });
}

/* video or not: a file with no picture gets the cover background */
function mediaLook(s) {
  const m = s.media, v = s.video;
  const pic = m.info ? m.info.hasVideo && !(v.readyState >= 1 && !v.videoWidth) : true;
  m.bg.hidden = pic;
  v.style.visibility = pic ? "" : "hidden";
}

/* the background for a song with no picture: drawn once (no per-frame filters - a Chromecast is slow) */
function mediaBackground(s) {
  const m = s.media, info = m.info, g = m.bg.getContext("2d"), W = MEDIA_W, H = MEDIA_H;
  mediaLook(s);
  const paint = (img) => {
    if (stream !== s || m.info !== info) return;
    g.globalAlpha = 1;
    g.filter = "none";
    g.fillStyle = "#000";
    g.fillRect(0, 0, W, H);
    const iw = img ? img.naturalWidth : 0, ih = img ? img.naturalHeight : 0;
    if (iw && ih) {
      /* blurred by drawing it tiny and scaling it back up */
      const t = document.createElement("canvas");
      t.width = 32;
      t.height = 18;
      const tg = t.getContext("2d"), k = Math.max(32 / iw, 18 / ih);
      tg.drawImage(img, (32 - iw * k) / 2, (18 - ih * k) / 2, iw * k, ih * k);
      g.imageSmoothingEnabled = true;
      g.drawImage(t, -40, -40, W + 80, H + 80);
      g.fillStyle = "rgba(0,0,0,0.55)";
      g.fillRect(0, 0, W, H);
      const c = Math.min(260 / iw, 260 / ih);
      g.drawImage(img, 80 + (260 - iw * c) / 2, 250 + (260 - ih * c) / 2, iw * c, ih * c);
    } else {
      const gr = g.createLinearGradient(0, 0, W, H);
      gr.addColorStop(0, "#1a1033");
      gr.addColorStop(1, "#08303a");
      g.fillStyle = gr;
      g.fillRect(0, 0, W, H);
    }
    const x = iw ? 380 : 80;
    g.fillStyle = "#fff";
    g.font = 'bold 44px "Helvetica Neue", Helvetica, Arial, sans-serif';
    g.fillText(info.title, x, 360, W - 600);
    g.font = '32px "Helvetica Neue", Helvetica, Arial, sans-serif';
    g.fillStyle = "rgba(255,255,255,0.8)";
    g.fillText(info.artist, x, 410, W - 600);
  };
  if (!info) return;
  paint(null);
  if (info.cover && /^(https:|data:image\/)/.test(info.cover)) {
    const img = new Image();
    img.onload = () => paint(img);
    img.src = info.cover;
  }
}

/* the canvas lyrics over the video, at the level's frame rate and only when something changed;
 * true when it drew */
function mediaDraw(s, now) {
  const m = s.media, v = s.video, g = m.ctx, info = m.info, r = m.region;
  const t = v.currentTime || 0;
  const moving = !!m.song && (t !== m.drawnT || m.st.alpha !== m.st.alphaTarget);
  if (!m.dirty && !moving) return false;
  m.dirty = false;
  m.drawnT = t;
  m.drawnAt = now;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, m.over.width, m.over.height);
  if (!m.song || !info) {
    m.glass.style.opacity = "0";
    return false;
  }
  const full = r.full, vt = mediaVideoTime(info.cuts, t);
  g.setTransform(1, 0, 0, 1, 0, -r.y);
  try {
    MbxDraw.render(g, {
      song: m.song, offset: info.offset - info.nudge, t: vt - info.offset + info.nudge,
      dur: info.fileDur > 0 ? mediaVideoTime(info.cuts, info.fileDur) : 0,
      W: MEDIA_W, H: MEDIA_H, u: Math.max(MEDIA_H / 1080, 0.4), lift: 0, notes: full, map: full, st: m.st,
      bg: { ctx: m.glass.getContext("2d"), state: m.glassSt },
    });
  } catch (e) {
    console.warn("[media] draw", e);
  }
  g.setTransform(1, 0, 0, 1, 0, 0);
  const a = String(Math.round(m.st.alpha * 1000) / 1000);
  if (m.glass.style.opacity !== a) m.glass.style.opacity = a;
  return moving;
}

/* the canvas for the level: the whole screen, or (from L2, lyrics bar only) just the bar's strip, so
 * there's less to clear, paint and composite every frame */
function mediaRegion(s) {
  const m = s.media, full = MEDIA_LEVELS[m.ad.level].full;
  let y = 0, h = MEDIA_H;
  if (!full) {
    /* as MbxDraw.render places the bar with no word map and no lift: along the bottom */
    const u = Math.max(MEDIA_H / 1080, 0.4), duet = !!(m.song && m.song.tracks && m.song.tracks.length === 2);
    const barH = (duet ? 330 : 220) * u;
    y = Math.max(0, Math.floor(MEDIA_H - barH) - 8);
    h = MEDIA_H - y;
  }
  const r = m.region;
  if (r && r.y === y && r.h === h && r.full === full) return;
  m.region = { y, h, full };
  m.over.width = MEDIA_W;
  m.over.height = h;
  m.over.style.top = (y / MEDIA_H) * 100 + "%";
  m.over.style.height = (h / MEDIA_H) * 100 + "%";
  m.dirty = true;
}

/* the canvas's frame timing: a frame is late when it came well after its slot (or took most of it to
 * draw). Down a level after ~3 s with > 25% late frames, up one after ~60 s smooth (seconds that
 * drew next to nothing - paused, between lines - don't count) */
function mediaAdapt(s, now, prev, cost, slot) {
  const ad = s.media.ad, gap = now - prev;
  if (!prev || gap > 1000) return; /* (the first frame, or after a pause / a hidden page) */
  ad.frames++;
  if (gap > slot * 1.45 || cost > slot * 0.75) ad.late++;
  if (!ad.secAt) ad.secAt = now;
  if (now - ad.secAt < 1000) return;
  const fr = ad.frames, late = ad.late;
  ad.secAt = now;
  ad.frames = ad.late = 0;
  if (fr < 5) return;
  if (late / fr > 0.25) {
    ad.bad++;
    ad.good = 0;
  } else {
    ad.bad = 0;
    if (late / fr < 0.1) ad.good++;
  }
  let lv = ad.level;
  if (ad.bad >= 3 && lv < MEDIA_LEVELS.length - 1) lv++;
  else if (ad.good >= 60 && lv > 0) lv--;
  if (lv === ad.level) return;
  console.log("[media] overlay level", ad.level, "->", lv);
  ad.level = lv;
  ad.bad = ad.good = 0;
  mediaRegion(s);
}

/* ------------------------------------------------------------------ sprites (castsprites.js) */
/* the song time now: the file's time -> the video's (cuts added back) -> the chart's */
function mediaSongT(s) {
  const info = s.media.info;
  return info ? mediaVideoTime(info.cuts, s.video.currentTime || 0) - info.offset + info.nudge : 0;
}

/* a plan from the phone: the sprites' layout and timing for this song (a new one after a nudge: the
 * images are the same, so the ones here are kept) */
function mediaPlan(s, o) {
  const m = s.media, sp = m.sp;
  if (o.file !== m.file || !o.plan || typeof o.plan !== "object" || !mediaSpritesOk()) return;
  try {
    if (!sp.inst) sp.inst = MbxCastSprites.create(sp.holder, { W: MEDIA_W, H: MEDIA_H });
    sp.plan = o.plan;
    sp.inst.setPlan(o.plan);
    for (const [key, blob] of sp.blobs) sp.inst.setImage(key, URL.createObjectURL(blob));
  } catch (e) {
    console.warn("[media] plan", e);
    sp.plan = null;
    return mediaShow(s, "canvas");
  }
  mediaSync(s, true);
  mediaOverlay(s);
}

/* binary [7][u32 id][u16 part][u16 count][bytes]: a piece of a sprite announced by {type: "img"} */
function mediaImgPart(s, d, buf) {
  const m = s.media, sp = m.sp;
  if (buf.byteLength < 9) return;
  const id = d.getUint32(1), part = d.getUint16(5), count = d.getUint16(7), im = sp.parts.get(id);
  if (!im || im.file !== m.file || !count || part >= count) return;
  if (!im.parts.length) im.parts = new Array(count);
  if (im.parts.length !== count || im.parts[part]) return;
  im.parts[part] = buf.slice(9);
  if (++im.got < count) return;
  sp.parts.delete(id);
  const blob = new Blob(im.parts, { type: im.mime });
  sp.blobs.set(im.key, blob);
  sp.asked.delete(im.key);
  if (sp.inst && sp.plan) {
    sp.inst.setImage(im.key, URL.createObjectURL(blob));
    /* (decoding is async: the overlay switches over on a later check once it's in) */
    setTimeout(() => stream === s && s.media === m && sp.plan && mediaOverlay(s), 60);
  }
}

/* ask the phone for the sprites needed soon: at once on a new plan / a jump; otherwise what's newly
 * needed (a new line) and, every MEDIA_WANT_AGAIN, whatever still hasn't come */
function mediaWant(s, now) {
  const m = s.media, sp = m.sp;
  if (!sp.inst || !sp.plan || !m.file) return;
  let keys;
  try {
    keys = sp.inst.wantKeys(mediaSongT(s)) || [];
  } catch (e) {
    return console.warn("[media] want", e);
  }
  const at = performance.now();
  if (!now) keys = keys.filter((k) => !(at - (sp.asked.get(k) || -1e9) < MEDIA_WANT_AGAIN));
  if (!keys.length) return;
  for (const k of keys) sp.asked.set(k, at);
  mediaSend(s, { type: "want", file: m.file, keys });
}

/* the sprites' animations onto this video's clock (castsprites.js re-seeks only when off by > 40 ms);
 * also when the file reaches a SponsorBlock cut (the song time jumps there) */
function mediaSync(s, jump) {
  const m = s.media, sp = m.sp, v = s.video;
  if (!sp.inst || !sp.plan || !m.info) return;
  const playing = !v.paused && !v.ended && !v.seeking && v.readyState >= 3;
  try {
    sp.inst.sync(mediaSongT(s), playing, v.playbackRate || 1);
  } catch (e) {
    console.warn("[media] sync", e);
  }
  clearTimeout(sp.cutTimer);
  sp.cutTimer = 0;
  if (playing && m.info.cuts.length) {
    let removed = 0, next = Infinity;
    const f = v.currentTime;
    for (const [a, b] of m.info.cuts) {
      const at = a - removed; /* (where the cut is in the file) */
      removed += b - a;
      if (at > f + 0.001) {
        next = at;
        break;
      }
    }
    if (next < Infinity)
      sp.cutTimer = setTimeout(() => stream === s && s.media === m && mediaSync(s, true), ((next - f) / (v.playbackRate || 1)) * 1000 + 20);
  }
  if (jump) {
    mediaWant(s, true);
    mediaOverlay(s);
  }
}

/* sprites when everything on screen now is in, else the canvas for the moment */
function mediaOverlay(s) {
  const m = s.media, sp = m.sp;
  let ok = false;
  try {
    ok = !!(sp.inst && sp.plan && sp.inst.ready(mediaSongT(s)));
  } catch (e) {
    console.warn("[media] ready", e);
  }
  mediaShow(s, ok ? "sprites" : "canvas");
}

function mediaShow(s, mode) {
  const m = s.media;
  if (m.mode === mode) return;
  m.mode = mode;
  if (mode === "sprites") {
    m.sp.holder.style.opacity = "1";
    /* the canvas off: nothing drawn per frame any more */
    if (m.raf) cancelAnimationFrame(m.raf);
    clearTimeout(m.frameTimer);
    m.raf = m.frameTimer = 0;
    m.ctx.setTransform(1, 0, 0, 1, 0, 0);
    m.ctx.clearRect(0, 0, m.over.width, m.over.height);
    m.over.style.visibility = "hidden";
    m.glass.style.visibility = "hidden";
  } else {
    m.sp.holder.style.opacity = "0"; /* (not visibility: the sprites set their own) */
    m.over.style.visibility = "";
    m.glass.style.visibility = "";
    m.dirty = true;
    m.drawnAt = m.nextV = 0;
    if (!m.raf && !m.frameTimer && m.frame) m.raf = requestAnimationFrame(m.frame);
  }
}

/* the file's time -> the original video's time (SponsorBlock cuts added back), as studio.js does */
function mediaVideoTime(cuts, f) {
  let x = f;
  for (const [a, b] of cuts) if (a <= x) x += b - a; else break;
  return x;
}

/* follow the phone's player: play / pause with it, jump only when well off (never a different speed) */
function mediaFollow(s, fromPhone) {
  const m = s.media, v = s.video, c = m.clock;
  if (!c || !m.url || v.readyState < 1) return;
  const now = performance.now();
  let want = c.pos + (c.playing ? (now - c.at) / 1000 : 0);
  if (isFinite(v.duration) && v.duration > 0) want = Math.min(want, Math.max(0, v.duration - 0.05));
  /* (while a jump is loading the video stands still: give it time rather than jumping again and again) */
  const settle = fromPhone ? 600 : v.readyState >= 3 ? 1000 : 3000;
  if (Math.abs(v.currentTime - want) > MEDIA_SEEK && !v.seeking && now - m.lastSeek > settle) {
    v.currentTime = Math.max(0, want);
    m.lastSeek = now;
    m.dirty = true;
  }
  if (c.playing && v.paused && !v.ended) mediaPlay(s);
  else if (!c.playing && !v.paused) v.pause();
}

function mediaPlay(s) {
  const p = s.video.play();
  if (p) p.catch(() => {
    /* a desktop test browser wants a click first */
    if (STREAM_TEST && stream === s) s.tap.hidden = false;
  });
}

function mediaAhead(v) {
  const b = v.buffered, t = v.currentTime;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.1 && t <= b.end(i)) return Math.max(0, b.end(i) - t);
  return 0;
}

/* Every 2 s while a song is loading: what's happening (on the TV and to the phone's Cast dialog), and the
 * way out when it's stuck - the whole file instead of the Service Worker's pieces after 12 s, the picture
 * stream when nothing at all arrives from the phone in 15 s. */
function mediaWatch(s) {
  const m = s.media, v = s.video;
  if (!m.file || !m.info || m.failed || v.readyState >= 2) return void (m.diag = "");
  const secs = (performance.now() - (m.loadAt || 0)) / 1000;
  const sw = navigator.serviceWorker && navigator.serviceWorker.controller ? "on" : "off";
  const pct = m.blob && m.info.size ? Math.round(((m.blobGot || 0) * 100) / m.info.size) : null;
  /* how fast the song is coming (over the last 2 s) */
  const now = performance.now(), rate = m.rateAt ? ((m.bytesIn || 0) - (m.rateBytes || 0)) / ((now - m.rateAt) / 1000) : 0;
  m.rateAt = now;
  m.rateBytes = m.bytesIn || 0;
  if (m.via === "direct" || m.via === "probing") {
    m.diag = `straight from the phone · video ${v.readyState}/${v.networkState}${v.error ? " error " + v.error.code : ""}`;
    if (secs > 5) s.msg.textContent = "Loading the song… (" + m.diag + ")";
    /* nothing playable from the phone's address in 6 s: the other ways */
    if (m.via === "direct" && secs > 6 && v.readyState < 1) mediaIndirect(s, "the phone's address gave nothing in 6 s");
    return;
  }
  m.diag = `${m.blob ? `whole file ${pct}%` : "in pieces"} · service worker ${sw} · ${m.rangesSent || 0} asked · ` +
    `${Math.round((m.bytesIn || 0) / 1024)} KB in at ${Math.round(rate / 1024)} KB/s · video ${v.readyState}/${v.networkState}${v.error ? " error " + v.error.code : ""}`;
  if (secs > 5) s.msg.textContent = (m.blob ? `Loading the song… ${pct}%` : "Loading the song…") + " (" + m.diag + ")";
  if (m.blob) return;
  if (secs > 15 && !m.bytesIn) return mediaFail(s, "no song data from the phone (" + m.diag + ")");
  if (secs > 12) mediaBlob(s);
}

/* the whole file over the channel into a Blob, then played from memory (no Service Worker needed) */
async function mediaBlob(s) {
  const m = s.media, v = s.video, file = m.file, size = m.info ? m.info.size : 0;
  if (m.blob || m.failed) return;
  if (!size || size > MEDIA_BLOB_MAX) return mediaFail(s, "the song didn't load (" + (m.diag || "no Service Worker") + ")");
  m.blob = true;
  m.blobGot = 0;
  m.loadAt = performance.now();
  m.url = null; /* (the Service Worker's attempt out: its errors aren't this song's) */
  if (v.getAttribute("src")) {
    v.pause();
    v.removeAttribute("src");
    v.load();
  }
  for (const r of [...m.reads]) r.fail(new Error("whole file instead"));
  const chunks = [];
  try {
    const rd = mediaRead(file, 0, size - 1).getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (stream !== s || m.file !== file) return void rd.cancel().catch(() => {});
      if (done) break;
      chunks.push(value);
      m.blobGot += value.length;
    }
  } catch (e) {
    if (stream === s && m.file === file) mediaFail(s, "the song didn't arrive: " + (e && e.message));
    return;
  }
  if (stream !== s || m.file !== file) return;
  m.blobUrl = URL.createObjectURL(new Blob(chunks, { type: (m.info.mime || "video/mp4").split(";")[0] }));
  m.url = m.blobUrl;
  v.src = m.url;
  v.load();
}

/* castmedia.js asks for a piece of a file (for the video's Range request): exactly end-start+1 bytes,
 * fetched from the phone in <= 256 KiB range requests, two at a time, handed on in order */
function mediaRead(file, start, end) {
  const s = stream, m = s && s.media;
  if (m && m.direct && m.via === "fetch" && file === m.file) return mediaReadDirect(s, m, start, end);
  if (!m || !s.dc || s.dc.readyState !== "open") return new ReadableStream({ start: (c) => c.error(new Error("not connected to the phone")) });
  let ctl = null, next = start, done = false;
  const active = [];
  const read = {
    fail(err) {
      if (done) return;
      finish();
      try {
        ctl.error(err);
      } catch {}
    },
    data(r, off, u8) {
      if (done || stream !== s) return;
      if (off !== r.got) {
        if (off < r.got) return; /* (again) */
        return read.fail(new Error("bytes missing from the phone"));
      }
      r.got += u8.length;
      if (r.got > r.end - r.start + 1) return read.fail(new Error("too many bytes from the phone"));
      if (active[0] === r) ctl.enqueue(u8);
      else r.parts.push(u8);
      /* the first request done: the next one's waiting bytes go on, and more are asked for */
      while (active.length && active[0].got === active[0].end - active[0].start + 1) {
        m.reqs.delete(active.shift().req);
        if (active[0]) for (const p of active[0].parts.splice(0)) ctl.enqueue(p);
      }
      if (!active.length && next > end) {
        finish();
        try {
          ctl.close();
        } catch {}
        return;
      }
      issue();
    },
  };
  const finish = () => {
    done = true;
    m.reads.delete(read);
    for (const r of active.splice(0)) {
      m.reqs.delete(r.req);
      mediaSend(s, { type: "cancel", req: r.req });
    }
  };
  const issue = () => {
    while (!done && stream === s && active.length < MEDIA_INFLIGHT && next <= end && (!active.length || ctl.desiredSize > 0)) {
      const a = next, b = Math.min(end, a + MEDIA_RANGE - 1);
      next = b + 1;
      const r = { req: (mediaReq = (mediaReq % 0xffffffff) + 1), start: a, end: b, got: 0, parts: [], read };
      active.push(r);
      m.reqs.set(r.req, r);
      m.rangesSent = (m.rangesSent || 0) + 1;
      mediaSend(s, { type: "range", req: r.req, file, start: a, end: b });
    }
  };
  m.reads.add(read);
  return new ReadableStream({
    start(c) {
      ctl = c;
      if (!(end >= start)) {
        done = true;
        m.reads.delete(read);
        return c.close();
      }
      issue();
    },
    pull() {
      issue();
    },
    cancel() {
      if (!done) finish();
    },
  }, { highWaterMark: 2 * MEDIA_RANGE, size: (c) => c.byteLength });
}

/* binary from the phone: [6][u32 req][u32 offset][bytes] */
function mediaBytes(s, buf) {
  const m = s.media;
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 9) return;
  const d = new DataView(buf);
  if (d.getUint8(0) === 7) return mediaImgPart(s, d, buf);
  if (d.getUint8(0) !== 6) return;
  m.bytesIn = (m.bytesIn || 0) + buf.byteLength - 9;
  const r = m.reqs.get(d.getUint32(1));
  if (!r) return; /* (cancelled) */
  r.read.data(r, d.getUint32(5), new Uint8Array(buf.slice(9)));
}

/* the end: every read still waiting fails (so the Service Worker's answers end too) */
function mediaStop(s) {
  const m = s.media;
  if (m && m.blobUrl) URL.revokeObjectURL(m.blobUrl), (m.blobUrl = null);
  if (!m) return;
  s.media = null;
  cancelAnimationFrame(m.raf);
  clearTimeout(m.frameTimer);
  m.raf = m.frameTimer = 0;
  clearTimeout(m.sp.cutTimer);
  try {
    m.sp.inst?.destroy();
  } catch {}
  m.sp.inst = null;
  m.sp.blobs.clear();
  m.sp.parts.clear();
  for (const r of [...m.reads]) r.fail(new Error("stopped"));
  m.reqs.clear();
}

/* the test relay (development): the same messages as Cast, over a WebSocket */
function streamTestConnect() {
  const ws = new WebSocket(STREAM_TEST);
  const ctx = { sendCustomMessage: (ns, sender, o) => ws.readyState === 1 && ws.send(JSON.stringify(o)) };
  ws.onmessage = (e) => typeof e.data === "string" && castReceived(ctx, "test", e.data).catch((err) => console.warn("[cast]", err));
  ws.onclose = () => setTimeout(streamTestConnect, 2000);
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
  if (ANDROID_APP) {
    /* streaming: the app draws this device's own TV screen off screen (it hosts the session kept in
     * mbxSession) and sends it to the Chromecast; this view becomes that screen's songbook. The app
     * also offers mirroring instead. Never leaves the phone: the app catches musicbox:// itself. */
    let s = store("mbxSession");
    if (!s) store("mbxSession", (s = newSessionId()));
    return void (location.href = `musicbox://stream?s=${encodeURIComponent(s)}&k=${b64url.enc(keyBytes)}`);
  }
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
