/* musicbox karaoke - TV sprite compositor (cast receiver, "media" mode with sprites).
 *
 * The phone pre-renders the karaoke overlay as images with the same draw.js (MbxDraw.spritePlan /
 * spriteImage); here they're only placed in the DOM and animated with the Web Animations API,
 * transform and opacity only, so Chromium runs them on the compositor thread: no per-frame
 * JavaScript, no canvas, smooth on a weak TV even when the main thread is busy.
 *
 *   MbxCastSprites.create(container, {W, H}) -> inst   container: a W x H box (CSS-scaled to the screen)
 *   inst.setPlan(plan)          new song (clears the old one; plan = MbxDraw.spritePlan(...))
 *   inst.setImage(key, url)     a sprite arrived (Blob URL; the instance owns it and revokes it on
 *                               setPlan / destroy / replacement of that key)
 *   inst.wantKeys(songT)        -> [keys] missing sprites near songT, most urgent first
 *   inst.ready(songT)           -> true when everything on screen at songT is decoded and placed
 *   inst.sync(songT, playing, rate)  play/pause/seek/periodic resync: sets every animation's time
 *                               (re-seeks only when off by > 40 ms), plays or pauses them
 *   inst.destroy()
 *
 * Layout per the plan (draw.js spritePlan; all in the container's W x H pixels, times in song seconds;
 * keyframes linear, two keys at one time = a jump, first / last value held), bottom to top:
 *   word map (never faded): map:0, map:1 revealed by map.stops, cursor:map moved by map.cursor
 *   static (opacity <- plan.overlay)
 *   per track, per line in the window (current line -1 .. +2), each element's opacity <- line.alpha
 *   (overlay x the line's fade; on each element, not on a group: overlapping pieces must blend as
 *   render() draws them): cur:0, lead (0, 1 wipe, its cursor; only in lead.show), cues (likewise),
 *   cur:1 wipe, next, lane:0, lane:1 wipe, cursor:lane:<track>.
 * A wipe reveals the left revealPx of an image: an overflow:hidden box translated by (r - w) holding
 * the image counter-translated by (w - r) - two transforms, no clip/width animation. Reveal px and
 * cursor x are relative to their rect's left edge; a cursor image (rect.cbox) sits at
 * rect.x + x + cbox.x, rect.y + cbox.y (x = -10000: hidden).
 */
(function (root) {
  'use strict';
  var DRIFT_MS = 40;
  var BEHIND = 1, AHEAD = 2; /* lines kept in the DOM around the current one */
  var WANT_AHEAD = 3; /* lines requested ahead (and BEHIND behind) */
  /* values change at most FPS times a second, all on one grid (keys snapped to it, steps() between):
   * the compositor then has a new frame to draw only 30 times a second, as render() at 30 fps -
   * not every display frame (60) for a sub-pixel move of a cursor. 0: smooth (linear) */
  var FPS = 30;

  function el(tag, css, parent) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (parent) parent.appendChild(e);
    return e;
  }
  function box(x, y, w, h) {
    return 'position:absolute;left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px;';
  }
  /* keyframes k's value at t: just after t (right: after any jump at t) or just before (as draw.js) */
  function keyAt(k, t, right) {
    var i = -1;
    for (var j = 0; j < k.length; j++) if (k[j][0] < t || (right && k[j][0] === t)) i = j;
    if (i < 0) return k[0][1];
    if (i === k.length - 1) return k[i][1];
    var a = k[i], b = k[i + 1];
    return b[0] > a[0] ? a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]) : b[1];
  }
  /* opacity keys k shown only in [s0, s1) (0 outside) */
  function within(k, s0, s1) {
    if (!k || !k.length) k = [[s0, 1]];
    var out = [[s0, 0], [s0, keyAt(k, s0, true)]];
    k.forEach(function (x) { if (x[0] > s0 && x[0] < s1) out.push(x); });
    out.push([s1, keyAt(k, s1, false)], [s1, 0]);
    return out;
  }

  function create(container, opts) {
    opts = opts || {};
    var W = opts.W || 1280, H = opts.H || 720;
    var rootEl = el('div', 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px;overflow:hidden;pointer-events:none;contain:strict;', container);
    var plan = null, base = 0, durMs = 1, anims = [], master = null;
    var urls = {}, imgs = {}; /* key -> Blob URL; key -> [img] in the DOM (img._ok once decoded) */
    var lineEls = []; /* per track: {pos: {g, anims, parts: [{key, im, show}]}} */
    var fixed = []; /* parts of static and map */
    var win = []; /* per track: [lo, hi] line positions in the DOM */
    var layerEl = null;
    var playing = false, rate = 1, lastT = 0, lastAt = 0, timer = 0;

    function ms(t) { return (t - base) * 1000; }
    function off(t) {
      var x = ms(t);
      if (FPS) x = (Math.round((x * FPS) / 1000) * 1000) / FPS;
      return Math.max(0, Math.min(1, x / durMs));
    }
    function clampMs(t) { return Math.max(0, Math.min(durMs - 1, ms(t))); }
    function nowT() { return playing ? lastT + ((performance.now() - lastAt) / 1000) * rate : lastT; }

    /* keyframes over the whole animation from [[t, v]], v -> CSS props via fn; linear between keys,
     * held before the first and after the last (equal offsets = a jump) */
    function frames(keys, fn) {
      if (!keys || !keys.length) keys = [[base, null]];
      var out = [], last = 0, k;
      k = fn(keys[0][1]);
      k.offset = 0;
      out.push(k);
      for (var i = 0; i < keys.length; i++) {
        var o = Math.max(last, off(keys[i][0]));
        k = fn(keys[i][1]);
        k.offset = o;
        /* (to the next key: n steps of a grid frame each) */
        var n = FPS && i + 1 < keys.length && keys[i + 1][1] !== keys[i][1] ? Math.round(((off(keys[i + 1][0]) - o) * durMs * FPS) / 1000) : 0;
        if (n >= 1) k.easing = 'steps(' + n + ', end)';
        out.push(k);
        last = o;
      }
      k = fn(keys[keys.length - 1][1]);
      k.offset = 1;
      out.push(k);
      return out;
    }
    function animate(e, kf, list) {
      var a = e.animate(kf, { duration: durMs, fill: 'both', easing: 'linear', iterations: 1 });
      a.pause();
      a.currentTime = master && master.currentTime != null ? master.currentTime : clampMs(nowT());
      if (rate !== 1) a.playbackRate = rate;
      if (playing) {
        if (master && master.startTime != null && master.playState === 'running') a.startTime = master.startTime;
        else a.play();
      }
      anims.push(a);
      if (list) list.push(a);
      return a;
    }
    function opacityKf(v) { return { opacity: v == null ? 1 : Math.max(0, Math.min(1, v)) }; }
    function fade(e, keys, list) {
      if (keys) animate(e, frames(keys, opacityKf), list);
    }

    function image(key, w, h, parent, parts, show) {
      var im = el('img', 'position:absolute;left:0;top:0;width:' + w + 'px;height:' + h + 'px;visibility:hidden;', parent);
      im.decoding = 'async';
      im.alt = '';
      im.draggable = false;
      im._ok = false;
      (imgs[key] = imgs[key] || []).push(im);
      parts.push({ key: key, im: im, show: show || null });
      if (urls[key]) load(key, im);
      return im;
    }
    function load(key, im) {
      var url = urls[key];
      im._ok = false;
      im.src = url;
      var done = function () {
        if (urls[key] !== url || !im.isConnected) return;
        im.style.visibility = 'visible';
        im._ok = true;
      };
      if (im.decode) im.decode().then(done, function () { if (im.complete && im.naturalWidth) done(); });
      else im.onload = done;
    }
    /* a plain image at its rect (opacity keys op, or none) */
    function still(key, r, parent, op, list, parts, show) {
      var d = el('div', box(r.x, r.y, r.w, r.h), parent);
      image(key, r.w, r.h, d, parts, show);
      fade(d, op, list);
    }
    /* reveal the left part of an image: stops [[t, revealPx]] */
    function wipe(key, r, parent, stops, op, list, parts, show) {
      var outer = el('div', box(r.x, r.y, r.w, r.h) + 'overflow:hidden;will-change:transform;', parent);
      var inner = el('div', box(0, 0, r.w, r.h) + 'will-change:transform;', outer);
      image(key, r.w, r.h, inner, parts, show);
      var w = r.w;
      var rev = function (v) { return Math.max(0, Math.min(w, v == null ? 0 : v)); };
      animate(outer, frames(stops, function (v) { return { transform: 'translateX(' + (rev(v) - w) + 'px)' }; }), list);
      animate(inner, frames(stops, function (v) { return { transform: 'translateX(' + (w - rev(v)) + 'px)' }; }), list);
      fade(outer, op, list);
    }
    /* a cursor image (r.cbox) moved by translateX: keys [[t, x]] (-10000 = hidden) */
    function cursor(key, r, parent, keys, op, list, parts, show) {
      var cb = r.cbox;
      if (!cb || !keys || !keys.length) return;
      var c = el('div', box(r.x + cb.x, r.y + cb.y, cb.w, cb.h) + 'will-change:transform;', parent);
      image(key, cb.w, cb.h, c, parts, show);
      animate(c, frames(keys, function (v) { return { transform: 'translateX(' + (v == null ? -10000 : v) + 'px)' }; }), list);
      fade(c, op, list);
    }

    function lineKeys(k, pos) {
      var L = plan.tracks[k].lines[pos], ks = [];
      if (!L) return ks;
      var id = k + ':' + L.li;
      if (L.cur) ks.push('cur:' + id + ':0', 'cur:' + id + ':1');
      if (L.next) ks.push('next:' + id);
      if (L.lead) ks.push('lead:' + id + ':0', 'lead:' + id + ':1', 'cursor:lead:' + id);
      (L.cues || []).forEach(function (c) { ks.push('cue:' + id + ':' + c.c + ':0', 'cue:' + id + ':' + c.c + ':1', 'cursor:cue:' + id + ':' + c.c); });
      if (L.lane) ks.push('lane:' + id + ':0', 'lane:' + id + ':1', 'cursor:lane:' + k);
      return ks;
    }
    function buildLine(k, pos) {
      var L = plan.tracks[k].lines[pos], list = [], parts = [];
      var g = el('div', 'position:absolute;left:0;top:0;width:0;height:0;', layerEl);
      var id = k + ':' + L.li;
      /* the line's opacity (overlay x fade; 0 outside its show window) on each element */
      var a = L.alpha && L.alpha.length ? L.alpha : within(L.fade, L.show[0], L.show[1]);
      if (L.cur) still('cur:' + id + ':0', L.cur, g, a, list, parts);
      var bar = function (q, key, ckey) {
        var op = within(a, q.show[0], q.show[1]);
        still(key + ':0', q, g, op, list, parts, q.show);
        wipe(key + ':1', q, g, q.stops, op, list, parts, q.show);
        cursor(ckey, q, g, q.cursor, op, list, parts, q.show);
      };
      if (L.lead) bar(L.lead, 'lead:' + id, 'cursor:lead:' + id);
      (L.cues || []).forEach(function (c) { bar(c, 'cue:' + id + ':' + c.c, 'cursor:cue:' + id + ':' + c.c); });
      if (L.cur) wipe('cur:' + id + ':1', L.cur, g, L.cur.stops, a, list, parts);
      if (L.next) still('next:' + id, L.next, g, a, list, parts);
      if (L.lane) {
        still('lane:' + id + ':0', L.lane, g, a, list, parts);
        wipe('lane:' + id + ':1', L.lane, g, L.lane.stops, a, list, parts);
        cursor('cursor:lane:' + k, L.lane, g, L.lane.cursor, a, list, parts);
      }
      return { g: g, anims: list, parts: parts };
    }
    function forget(parts) {
      parts.forEach(function (p) {
        var l = imgs[p.key];
        if (!l) return;
        var i = l.indexOf(p.im);
        if (i >= 0) l.splice(i, 1);
        if (!l.length) delete imgs[p.key];
      });
    }
    function dropLine(k, pos) {
      var e = lineEls[k][pos];
      if (!e) return;
      e.anims.forEach(function (a) {
        a.cancel();
        var i = anims.indexOf(a);
        if (i >= 0) anims.splice(i, 1);
      });
      forget(e.parts);
      e.g.remove();
      delete lineEls[k][pos];
    }

    /* the line position shown at t: the one whose show window holds t, else the next one to come,
     * else the last */
    function currentPos(k, t) {
      var ls = plan.tracks[k].lines;
      for (var i = 0; i < ls.length; i++) if (t < ls[i].show[1]) return i;
      return ls.length - 1;
    }
    function onScreenPos(k, t) {
      var ls = plan.tracks[k].lines, i = currentPos(k, t);
      return i >= 0 && t >= ls[i].show[0] && t < ls[i].show[1] ? i : -1;
    }
    function updateWindow(t) {
      if (!plan) return;
      plan.tracks.forEach(function (tr, k) {
        if (!tr.lines.length) return;
        var c = currentPos(k, t);
        var lo = Math.max(0, c - BEHIND), hi = Math.min(tr.lines.length - 1, c + AHEAD);
        var w0 = win[k];
        if (w0 && w0[0] === lo && w0[1] === hi) return;
        Object.keys(lineEls[k]).forEach(function (p) { if (+p < lo || +p > hi) dropLine(k, +p); });
        for (var p = lo; p <= hi; p++) if (!lineEls[k][p]) lineEls[k][p] = buildLine(k, p);
        win[k] = [lo, hi];
      });
    }
    /* while playing, move the window when the current line changes (a few times a minute) */
    function schedule() {
      clearTimeout(timer);
      timer = 0;
      if (!plan || !playing) return;
      var now = nowT(), next = Infinity;
      plan.tracks.forEach(function (tr, k) {
        if (!tr.lines.length) return;
        var c = currentPos(k, now);
        if (tr.lines[c].show[1] > now) next = Math.min(next, tr.lines[c].show[1]);
      });
      if (next === Infinity) return;
      timer = setTimeout(function () {
        timer = 0;
        updateWindow(nowT());
        schedule();
      }, Math.max(50, ((next - now) / rate) * 1000 + 30));
    }

    function revokeAll() {
      Object.keys(urls).forEach(function (k) { try { URL.revokeObjectURL(urls[k]); } catch (e) { /* ignore */ } });
      urls = {};
    }
    function clear() {
      clearTimeout(timer);
      timer = 0;
      anims.forEach(function (a) { a.cancel(); });
      anims = [];
      master = null;
      rootEl.textContent = '';
      imgs = {};
      fixed = [];
      lineEls = [];
      win = [];
      layerEl = null;
    }

    function setPlan(p) {
      clear();
      revokeAll();
      plan = p && p.tracks ? p : null;
      if (!plan) return;
      /* the animations' time 0 is a little before the plan's span (song times can be negative) */
      var t0 = typeof p.t0 === 'number' ? p.t0 : 0, dur = p.dur > 0 ? p.dur : 3600;
      base = Math.floor(t0) - 10;
      durMs = (t0 + dur - base + 600) * 1000; /* plus 10 min, so a resync never lands past the end */
      /* the master: a no-op animation the others take their time from */
      master = animate(el('div', 'position:absolute;width:0;height:0;', rootEl), [{ opacity: 1 }, { opacity: 1 }]);
      if (p.map) {
        var mp = el('div', 'position:absolute;left:0;top:0;width:0;height:0;', rootEl);
        still('map:0', p.map, mp, null, null, fixed);
        wipe('map:1', p.map, mp, p.map.stops, null, null, fixed);
        cursor('cursor:map', p.map, mp, p.map.cursor, null, null, fixed);
      }
      if (p.static) still('static', p.static, rootEl, p.overlay && p.overlay.length ? p.overlay : null, null, fixed);
      layerEl = el('div', 'position:absolute;left:0;top:0;width:0;height:0;', rootEl);
      p.tracks.forEach(function (tr, k) { lineEls[k] = {}; });
      updateWindow(nowT());
    }

    function setImage(key, url) {
      if (urls[key] === url) return;
      if (urls[key]) try { URL.revokeObjectURL(urls[key]); } catch (e) { /* ignore */ }
      urls[key] = url;
      (imgs[key] || []).forEach(function (im) { load(key, im); });
    }

    function wantKeys(t) {
      if (!plan) return [];
      var out = [], seen = {};
      var add = function (key) { if (!urls[key] && !seen[key]) { seen[key] = 1; out.push(key); } };
      var cur = plan.tracks.map(function (tr, k) { return tr.lines.length ? currentPos(k, t) : -1; });
      cur.forEach(function (c, k) { if (c >= 0) lineKeys(k, c).forEach(add); });
      if (plan.static) add('static');
      if (plan.map) { add('map:0'); add('map:1'); if (plan.map.cbox) add('cursor:map'); }
      for (var d = 1; d <= WANT_AHEAD; d++) {
        cur.forEach(function (c, k) {
          if (c < 0) return;
          if (c + d < plan.tracks[k].lines.length) lineKeys(k, c + d).forEach(add);
          if (d <= BEHIND && c - d >= 0) lineKeys(k, c - d).forEach(add);
        });
      }
      return out;
    }

    function ready(t) {
      if (!plan) return false;
      updateWindow(t);
      var ok = function (p) { return p.im._ok || (p.show && !(t >= p.show[0] && t < p.show[1])); };
      if (!fixed.every(ok)) return false;
      for (var k = 0; k < plan.tracks.length; k++) {
        var pos = onScreenPos(k, t);
        if (pos < 0) continue;
        var e = lineEls[k][pos];
        if (!e || !e.parts.every(ok)) return false;
      }
      return true;
    }

    function sync(t, play, r) {
      play = !!play;
      if (r && r > 0 && r !== rate) {
        rate = r;
        anims.forEach(function (a) { a.playbackRate = rate; });
      }
      if (!plan || !master) {
        lastT = t;
        lastAt = performance.now();
        playing = play;
        return;
      }
      var target = clampMs(t);
      updateWindow(t);
      var cur = master.currentTime;
      var reseek = cur == null || Math.abs(cur - target) > DRIFT_MS || play !== playing;
      if (!play) {
        anims.forEach(function (a) {
          if (a.playState !== 'paused') a.pause();
          if (reseek) a.currentTime = target;
        });
      } else if (reseek) {
        /* all set in this one task: they start together on the next frame */
        anims.forEach(function (a) { a.currentTime = target; a.play(); });
      } else {
        anims.forEach(function (a) { if (a.playState !== 'running') a.play(); });
      }
      playing = play;
      lastT = t;
      lastAt = performance.now();
      schedule();
    }

    function destroy() {
      clear();
      revokeAll();
      plan = null;
      rootEl.remove();
    }

    return {
      setPlan: setPlan,
      setImage: setImage,
      wantKeys: wantKeys,
      ready: ready,
      sync: sync,
      destroy: destroy,
      el: rootEl,
      debug: function () {
        var dec = {};
        Object.keys(imgs).forEach(function (k) { if (imgs[k].some(function (im) { return im._ok; })) dec[k] = 1; });
        return { anims: anims.length, windows: win.slice(), decoded: Object.keys(dec) };
      },
    };
  }

  root.MbxCastSprites = { create: create };
})(typeof window !== 'undefined' ? window : this);
