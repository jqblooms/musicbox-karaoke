/* musicbox lyrics - drawing karaoke on a canvas: the lyrics bar (sung part swept in colour,
 * lead-in bars), the note lane and the word map. Shared by the YouTube overlay (content.js) and the
 * karaoke web page. The look follows the musicbox player (iOS 6 style). */
(function (root) {
  "use strict";
  const C = root.MbxChart;
  /* Older browsers (a Chromecast's, older TVs and phones) have no canvas roundRect (Chrome 99+): without
   * it every lyrics frame failed, so the video played with no lyrics. The same shape from arcs. */
  const P2D = root.CanvasRenderingContext2D && root.CanvasRenderingContext2D.prototype;
  if (P2D && !P2D.roundRect)
    P2D.roundRect = function (x, y, w, h, r) {
      r = Math.max(0, Math.min(+r || 0, Math.abs(w) / 2, Math.abs(h) / 2));
      this.moveTo(x + r, y);
      this.arcTo(x + w, y, x + w, y + h, r);
      this.arcTo(x + w, y + h, x, y + h, r);
      this.arcTo(x, y + h, x, y, r);
      this.arcTo(x, y, x + w, y, r);
      this.closePath();
    };
  const FONT = '"Helvetica Neue", Helvetica, Arial, "Segoe UI", sans-serif';
  const BLUE = ["#76b2ff", "#1c62de"], PINK = ["#ffb4d2", "#dc4682"], GOLD = ["#ffe278", "#dea018"];
  const SUNG = ["#6eb2ff", "#ff96be"];

  function rr(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }

  function vgrad(ctx, y, h, top, bottom) {
    const g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, top);
    g.addColorStop(1, bottom);
    return g;
  }

  /* black glass: dark gradient, a faint gloss on the top half, a highlight line on top */
  function glass(ctx, x, y, w, h, r) {
    rr(ctx, x, y, w, h, r);
    ctx.fillStyle = vgrad(ctx, y, h, "rgba(46,48,54,0.84)", "rgba(8,9,11,0.9)");
    ctx.fill();
    rr(ctx, x, y, w, h / 2, r);
    ctx.fillStyle = vgrad(ctx, y, h / 2, "rgba(255,255,255,0.10)", "rgba(255,255,255,0.025)");
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.2)";
    ctx.fillRect(x + r, y, w - 2 * r, 1);
  }

  /* a glossy capsule (note bars) */
  function capsule(ctx, x, y, w, h, top, bottom) {
    w = Math.max(w, h);
    rr(ctx, x, y + 1.5, w, h, h / 2);
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fill();
    rr(ctx, x, y, w, h, h / 2);
    ctx.fillStyle = vgrad(ctx, y, h, top, bottom);
    ctx.fill();
    rr(ctx, x + h * 0.15, y + h * 0.08, w - h * 0.3, h * 0.45, h * 0.22);
    ctx.fillStyle = vgrad(ctx, y, h * 0.5, "rgba(255,255,255,0.47)", "rgba(255,255,255,0.08)");
    ctx.fill();
  }

  function setFont(ctx, px, bold, italic) {
    ctx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${px}px ${FONT}`;
  }

  /* How a syllable looks, as every karaoke program shows it: freestyle and rap in italics (freestyle
   * also dimmer), sung notes upright. "" = sung, "f" = freestyle, "r" = rap. */
  function styleOf(n) {
    return n.type === "freestyle" ? "f" : n.type === "rap" || n.type === "rapgolden" ? "r" : "";
  }
  const FREE_ALPHA = 0.75;

  /* A line (or row) as runs of same-styled syllables: [{text, st, x}] with .w (width, trailing space
   * trimmed) and .key (for the image cache). x comes from the syllables' own widths, so each run sits
   * exactly where the sung sweep reaches it. pieces: [{text, st, w}] in order. */
  function makeRuns(ctx, pieces, px) {
    const runs = [];
    let x = 0;
    for (const p of pieces) {
      const r = runs[runs.length - 1];
      if (r && r.st === p.st) r.text += p.text;
      else runs.push({ text: p.text, st: p.st, x });
      x += p.w;
    }
    while (runs.length > 1 && !runs[runs.length - 1].text.trim()) runs.pop();
    const last = runs[runs.length - 1] || { text: "", st: "", x: 0 };
    last.text = last.text.trimEnd();
    setFont(ctx, px, true, last.st !== "");
    runs.w = last.x + ctx.measureText(last.text).width;
    runs.key = runs.map((r) => r.st + r.x.toFixed(2) + "\u0001" + r.text).join("\u0002");
    return runs;
  }
  /* one plain run: the whole text upright (the usual case; the same pixels as before styles) */
  function plainRuns(text, w) {
    const runs = [{ text, st: "", x: 0 }];
    runs.w = w;
    runs.key = text;
    return runs;
  }

  /* one line of lyrics, centred; current: white with the sung part in colour (clipped) */
  /* the line's size and widths, measured once per line and size (measuring every frame is slow).
   * Kept with the line itself (one line object per line of each song and part), so another song's
   * or the other duet part's line can never borrow its widths - which put lines off-centre and
   * made the highlight run at the wrong pace. */
  const widthCache = new WeakMap();
  function measure(ctx, tr, li, px, maxw) {
    const l = tr.lines[li];
    let sizes = widthCache.get(l);
    if (!sizes) widthCache.set(l, (sizes = new Map()));
    const key = px + "|" + maxw;
    let m = sizes.get(key);
    if (m) return m;
    let plain = true;
    for (let i = l.first; i < l.first + l.count; i++) if (styleOf(tr.notes[i])) plain = false;
    const size = (px) => {
      if (plain) {
        setFont(ctx, px, true);
        const w = ctx.measureText(l.text).width, notes = [];
        for (let i = l.first; i < l.first + l.count; i++) notes.push(ctx.measureText(tr.notes[i].text).width);
        return { px, w, notes, runs: plainRuns(l.text, w) };
      }
      const pieces = [];
      let font = null;
      for (let i = l.first; i < l.first + l.count; i++) {
        const n = tr.notes[i], st = styleOf(n);
        if (font !== !!st) setFont(ctx, px, true, (font = !!st));
        pieces.push({ text: n.text, st, w: ctx.measureText(n.text).width });
      }
      const runs = makeRuns(ctx, pieces, px);
      return { px, w: runs.w, notes: pieces.map((p) => p.w), runs };
    };
    m = size(px);
    if (m.w > maxw) m = size(Math.floor((px * maxw) / m.w));
    if (sizes.size > 8) sizes.clear();
    sizes.set(key, m);
    return m;
  }

  /* A line's text as an image, made once and reused every frame: drawing text is the costliest thing
   * here, and a weak TV chip notices. Same pixels as drawing it directly: the shadow and the text
   * ("base"), or just the text in the sung colour. A few lines are kept.
   * The canvases are recycled (the oldest line's goes to the next new one) and the text is measured
   * on one shared canvas: a browser frees a canvas only when it next tidies its memory, and on a TV
   * a new canvas or two per line piled up fast. */
  const textCache = new Map();
  let probe = null;
  /* a canvas: a page's, else (in a worker) an OffscreenCanvas */
  function newCanvas(w, h) {
    const c = root.document ? root.document.createElement("canvas") : new OffscreenCanvas(1, 1);
    c.width = w;
    c.height = h;
    return c;
  }
  /* the size of a line's text image (textImage) */
  function textSize(runs, px) {
    const o = Math.max(1, px / 28), pad = 2;
    let tw = runs.w;
    if (runs.length === 1 && !runs[0].st) {
      probe = probe || newCanvas(1, 1).getContext("2d");
      setFont(probe, px, true);
      tw = probe.measureText(runs[0].text).width;
    } else if (runs.some((r) => r.st)) tw += px * 0.2; /* italics lean past their width */
    return { w: Math.max(1, Math.ceil(tw + o + pad * 2)), h: Math.max(1, Math.ceil(px * 1.35 + o + pad * 2)) };
  }
  function textImage(runs, px, kind, colour) {
    const key = kind + "|" + colour + "|" + px + "|" + runs.key;
    let img = textCache.get(key);
    if (img) return img;
    const o = Math.max(1, px / 28), pad = 2, size = textSize(runs, px);
    if (textCache.size > 24) {
      const oldest = textCache.keys().next().value;
      img = textCache.get(oldest);
      textCache.delete(oldest);
    } else img = newCanvas(1, 1);
    img.width = size.w; /* resizing also clears it */
    img.height = size.h;
    const g = img.getContext("2d");
    g.textBaseline = "top";
    /* the shadows first, then the text, so a run's shadow never lies over its neighbour */
    for (let pass = kind === "base" ? 0 : 1; pass < 2; pass++)
      for (const r of runs) {
        setFont(g, px, true, r.st !== "");
        g.globalAlpha = r.st === "f" ? FREE_ALPHA : 1;
        g.fillStyle = pass ? colour : "rgba(0,0,0,0.65)";
        g.fillText(r.text, pad + r.x + (pass ? 0 : o), pad + (pass ? 0 : o));
      }
    g.globalAlpha = 1;
    textCache.set(key, img);
    return img;
  }

  function drawLine(ctx, s, tr, li, t, cx, y, px, maxw, sung, current) {
    const l = tr.lines[li];
    const m = measure(ctx, tr, li, px, maxw);
    px = m.px;
    const w = m.w;
    setFont(ctx, px, true);
    const x = Math.round(cx - w / 2);
    y = Math.round(y);
    const base = textImage(m.runs, px, "base", current ? "#fff" : "rgba(205,208,214,0.85)");
    ctx.drawImage(base, x - 2, y - 2);
    if (!current) return;
    /* how far the singing has got: through the note being sung, in proportion */
    const b = C.timeBeat(s, t);
    let sx = x, done = false, cue = null;
    for (let i = l.first, nx = x; i < l.first + l.count; i++) {
      const n = tr.notes[i], nw = m.notes[i - l.first];
      /* a pause before this word (inside the line): a small bar under it fills up to its start */
      if (i > l.first && !cue && n.text.trim()) {
        const prev = tr.notes[i - 1];
        const fill = leadIn(C.beatTime(s, prev.start + prev.len), C.beatTime(s, n.start), t, WORD_MIN_S);
        if (fill != null) cue = { x: nx, w: Math.max(nw - px * 0.25, px * 0.8), fill };
      }
      if (!done) {
        if (b < n.start) done = true;
        else if (b < n.start + n.len) {
          sx += (nw * (b - n.start)) / n.len;
          done = true;
        } else sx += nw;
      }
      nx += nw;
    }
    /* before the line: the lead-in bar just left of the first word, reaching it as singing starts */
    const prevEnd = li > 0 ? C.beatTime(s, tr.lines[li - 1].end) : -Infinity;
    const lead = leadIn(prevEnd, C.beatTime(s, l.start), t, LEAD_MIN_S);
    if (lead != null) leadBar(ctx, x - px * 0.35 - px * 2.6, y + px * 0.38, px * 2.6, px * 0.34, lead, sung);
    if (cue) leadBar(ctx, cue.x, y + px * 1.12, cue.w, px * 0.16, cue.fill, sung, true);
    if (sx <= x) return;
    /* the sung part: the same line in the sung colour, up to where the singing has got */
    const lit = textImage(m.runs, px, "sung", sung);
    const sw = Math.min(lit.width, Math.ceil(sx - x) + 2);
    if (sw > 0) ctx.drawImage(lit, 0, 0, sw, lit.height, x - 2, y - 2, sw, lit.height);
  }

  /* Lead-ins (as in UltraStar and the old Stage): 0..1 as a bar fills over the rest before
   * something is sung, reaching 1 exactly as it starts; null when there is none to show. It runs
   * over the rest, at most LEAD_MAX_S, and only when the rest is long enough to see. */
  const LEAD_MAX_S = 3, LEAD_MIN_S = 0.6, WORD_MIN_S = 1.0;
  function leadIn(restStart, start, t, minRest) {
    const win = Math.min(LEAD_MAX_S, start - restStart);
    if (!(win >= minRest) || t >= start || t < start - win) return null;
    return (t - (start - win)) / win;
  }

  /* a dark groove with a glossy blue fill; the line's version has a marker at its end */
  function leadBar(ctx, x, y, w, h, fill, colour, thin, part) {
    /* part (sprites): 1 = the groove (and marker) only, 2 = the fill (and marker) only */
    if (part !== 2) {
      rr(ctx, x, y, w, h, h / 2);
      ctx.fillStyle = vgrad(ctx, y, h, "#08090a", "#26282c");
      ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.9)";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    if (fill > 0 && part !== 1) barFill(ctx, x, y, Math.max(h, w * fill), h);
    if (!thin) {
      const mw = h * 0.9, mh = h * 2.6;
      rr(ctx, x + w - mw / 2, y + h / 2 - mh / 2, mw, mh, mw * 0.3);
      ctx.fillStyle = colour;
      ctx.fill();
    }
  }

  function barFill(ctx, x, y, w, h) {
    rr(ctx, x, y, w, h, h / 2);
    const g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, "#a9d0ff");
    g.addColorStop(0.48, "#4f8fe8");
    g.addColorStop(0.52, "#2f6ad3");
    g.addColorStop(1, "#2457b8");
    ctx.fillStyle = g;
    ctx.fill();
  }

  /* The word map along the bottom: the whole song, every sung word a lighter block, the elapsed
   * part in blue, a playhead. Times are on the video's clock. */
  function mapLayer(s, offset, dur, w, h, sung) {
    const c = newCanvas(Math.max(1, Math.ceil(w)), Math.max(1, Math.ceil(h)));
    const g = c.getContext("2d");
    rr(g, 0.5, 0.5, w - 1, h - 1, h / 2);
    if (sung) {
      const fill = g.createLinearGradient(0, 0, 0, h);
      fill.addColorStop(0, "#a9d0ff");
      fill.addColorStop(0.48, "#4f8fe8");
      fill.addColorStop(0.52, "#2f6ad3");
      fill.addColorStop(1, "#2457b8");
      g.fillStyle = fill;
    } else g.fillStyle = vgrad(g, 0, h, "#08090a", "#26282c");
    g.fill();
    g.strokeStyle = "#000";
    g.lineWidth = 1;
    g.stroke();
    g.save();
    g.clip();
    g.fillStyle = sung ? "rgba(214,234,255,0.85)" : "rgba(150,156,170,0.75)";
    const spans = [];
    for (const tr of s.tracks)
      for (const n of tr.notes) spans.push([C.beatTime(s, n.start) + offset, C.beatTime(s, n.start + n.len) + offset]);
    spans.sort((a, b) => a[0] - b[0]);
    let a0 = null, a1 = 0;
    const flush = () => a0 != null && g.fillRect((a0 / dur) * w, 1, Math.max(1, ((a1 - a0) / dur) * w), h - 2);
    for (const [b0, b1] of spans) {
      if (a0 != null && b0 - a1 <= dur / w) a1 = Math.max(a1, b1);
      else {
        flush();
        a0 = b0;
        a1 = b1;
      }
    }
    flush();
    g.restore();
    return c;
  }

  /* The word map along the bottom: the whole song, every sung word a lighter block, the elapsed
   * part in blue, a playhead. Times are on the video's clock. */
  function wordMap(ctx, st, s, offset, t, dur, x, y, w, h) {
    const key = [Math.round(w), Math.round(h), dur].join("|");
    if (!st.map || st.map.key !== key)
      st.map = { key, todo: mapLayer(s, offset, dur, w, h, false), sung: mapLayer(s, offset, dur, w, h, true) };
    const head = Math.max(0, Math.min(1, (t + offset) / dur)) * w;
    ctx.drawImage(st.map.todo, x, y);
    if (head >= 1) ctx.drawImage(st.map.sung, 0, 0, head, st.map.sung.height, x, y, head, st.map.sung.height);
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.fillRect(x + head - 1, y - h * 0.25, 2, h * 1.5);
  }


  /* the current line's notes by pitch, the passed part lit, a playhead */
  function drawLane(ctx, s, tr, t, x, y, w, h, colours) {
    const li = shownLine(s, tr, t);
    if (li < 0) return;
    const alpha0 = ctx.globalAlpha, a = alpha0 * fadeOf(s, tr, li, t);
    const { barH, pad, iw, b0, b1, notes } = laneGeom(s, tr, li, x, y, w, h), b = C.timeBeat(s, t);
    for (const { n, nx, nw, ny, golden } of notes) {
      ctx.globalAlpha = a * (n.type === "freestyle" ? 0.45 : 1);
      capsule(ctx, nx, ny, nw, barH, golden ? GOLD[0] : "rgba(250,251,253,0.92)", golden ? GOLD[1] : "rgba(186,192,204,0.92)");
      if (b > n.start) {
        const lit = b >= n.start + n.len ? nw + barH : (nw * (b - n.start)) / n.len;
        ctx.save();
        ctx.beginPath();
        ctx.rect(nx - barH, ny - 4, lit + barH, barH + 8);
        ctx.clip();
        capsule(ctx, nx, ny, nw, barH, golden ? "#fff4be" : colours[0], golden ? "#f0be3c" : colours[1]);
        ctx.restore();
      }
    }
    ctx.globalAlpha = a;
    if (b >= b0 - 0.5 && b <= b1 + 0.5) {
      const px = x + pad + ((b - b0) / (b1 - b0)) * iw;
      ctx.fillStyle = "rgba(255,255,255,0.16)";
      ctx.fillRect(px - 3, y + 6, 6, h - 12);
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.fillRect(px - 1, y + 6, 2, h - 12);
    }
    ctx.globalAlpha = alpha0;
  }
  /* where line li's notes go in a lane at x, y, w, h */
  function laneGeom(s, tr, li, x, y, w, h) {
    const l = tr.lines[li];
    /* the lane spans the sung notes' pitches only: freestyle and rap pitches mean nothing (they
     * would squash the lane), so those notes run along the middle; no sung notes = all in the middle */
    let pmin = Infinity, pmax = -Infinity;
    for (let i = l.first; i < l.first + l.count; i++) {
      if (!pitched(tr.notes[i])) continue;
      pmin = Math.min(pmin, tr.notes[i].pitch);
      pmax = Math.max(pmax, tr.notes[i].pitch);
    }
    if (pmin > pmax) pmin = pmax = 0;
    let span = pmax - pmin;
    if (span < 12) {
      pmin -= Math.floor((12 - span) / 2);
      span = 12;
    }
    const barH = h / 9, pad = w * 0.04, iw = w - 2 * pad;
    const b0 = l.start, b1 = Math.max(l.end, l.start + 1), notes = [];
    for (let i = l.first; i < l.first + l.count; i++) {
      const n = tr.notes[i];
      const nx = x + pad + ((n.start - b0) / (b1 - b0)) * iw, nw = (n.len / (b1 - b0)) * iw;
      const ny = pitched(n) ? y + h - barH - ((n.pitch - pmin) / span) * (h - barH * 1.4) - barH * 0.2 : y + (h - barH) / 2;
      notes.push({ n, nx, nw, ny, golden: n.type === "golden" || n.type === "rapgolden" });
    }
    return { barH, pad, iw, b0, b1, notes };
  }
  const pitched = (n) => n.type === "normal" || n.type === "golden";

  /* The line to show for a part: the one being sung, else the next; after the part's last line,
   * that line stays for TAIL_S seconds, fading out (fadeOf: 1 .. 0), instead of vanishing the
   * instant its last note ends. -1 = nothing to show. */
  const TAIL_S = 2;
  function shownLine(s, tr, t) {
    const li = C.lineAt(s, tr, t);
    if (li >= 0 || !tr.lines.length) return li;
    const last = tr.lines.length - 1;
    return t - C.beatTime(s, tr.lines[last].end) < TAIL_S ? last : -1;
  }
  function fadeOf(s, tr, li, t) {
    const over = t - C.beatTime(s, tr.lines[li].end);
    return over > 0 ? Math.max(0, 1 - over / TAIL_S) : 1;
  }

  /* One frame. v: {song, offset (video time - song time), t (song time), dur (video length, 0 =
   * unknown), W, H (canvas pixels), u (scale: 1 at 1080 lines), lift (pixels kept clear at the
   * bottom), notes, map (what to show), st (state kept between frames: fade, cached layers),
   * bg (optional {ctx, state}: a canvas behind this one for the glass panels - they never change, so
   * they're drawn there once and faded with the canvas's CSS opacity (st.alpha) instead of being
   * repainted every frame)}. */
  function render(ctx, v) {
    const { song: s, offset, t, dur, W, H, u, lift, notes, map, st, bg } = v;
    const settings = { notes, map };
    /* show only near singing: from 6 s before a line until it ends (the last line: until it has
     * faded out, TAIL_S after its end) */
    let near = false;
    for (const tr of s.tracks) {
      const li = shownLine(s, tr, t);
      if (li >= 0 && C.beatTime(s, tr.lines[li].start) - t < 6) near = true;
    }
    st.alphaTarget = near ? 1 : 0;
    st.alpha += (st.alphaTarget - st.alpha) * 0.12;
    if (Math.abs(st.alpha - st.alphaTarget) < 0.005) st.alpha = st.alphaTarget;


    /* the word map: always there, along the bottom */
    const mapH = 16 * u, mapPad = 12 * u, mapY = H - lift - mapPad - mapH;
    if (settings.map && dur > 0) {
      ctx.globalAlpha = 1;
      glass(ctx, 0, mapY - mapPad, W, mapH + 2 * mapPad, 0);
      wordMap(ctx, st, s, offset, t, dur, 24 * u, mapY, W - 48 * u, mapH);
    }
    const bottom = settings.map && dur > 0 ? mapY - mapPad : H - lift;
    const duet = s.tracks.length === 2;
    /* a duet: each part's line and, under it, its next line (smaller, dim) */
    const barH = (duet ? 330 : 220) * u, barY = bottom - barH;
    const lx = 60 * u, ly = 40 * u, lw = W - 120 * u, lh = Math.min(280 * u, barY - ly - 24 * u);
    const notesOn = settings.notes && lh >= 120 * u;
    if (bg) {
      const key = [W, H, barY, barH, notesOn, lh].join("|");
      if (bg.state.key !== key) {
        bg.state.key = key;
        bg.ctx.clearRect(0, 0, W, H);
        bg.ctx.globalAlpha = 1;
        glass(bg.ctx, 0, barY, W, barH, 0);
        if (notesOn) {
          bg.ctx.globalAlpha = 0.7;
          glass(bg.ctx, lx, ly, lw, lh, 18 * u);
          bg.ctx.globalAlpha = 1;
        }
      }
    }
    if (st.alpha < 0.01) return;
    ctx.globalAlpha = 1;
    ctx.save();
    ctx.globalAlpha = st.alpha;
    ctx.globalCompositeOperation = "source-over";

    if (!bg) glass(ctx, 0, barY, W, barH, 0);
    ctx.globalAlpha = st.alpha;
    const big = 64 * u, small = 42 * u, maxw = W - 100 * u;
    s.tracks.forEach((tr, k) => {
      const y = duet ? barY + 24 * u + k * 156 * u : barY + 32 * u;
      const li = shownLine(s, tr, t);
      if (li < 0) return;
      ctx.globalAlpha = st.alpha * fadeOf(s, tr, li, t);
      const px = duet ? big * 0.85 : big;
      drawLine(ctx, s, tr, li, t, W / 2, y, px, maxw, SUNG[k], true);
      if (li + 1 < tr.lines.length) drawLine(ctx, s, tr, li + 1, t, W / 2, y + px * 1.35, duet ? small * 0.8 : small, maxw, SUNG[k], false);
    });
    ctx.globalAlpha = st.alpha;

    /* the note panel fits above the lyrics bar; skipped when the player is too small for it */
    if (notesOn) {
      if (!bg) {
        ctx.globalAlpha = st.alpha * 0.7;
        glass(ctx, lx, ly, lw, lh, 18 * u);
        ctx.globalAlpha = st.alpha;
      }
      if (duet) {
        drawLane(ctx, s, s.tracks[0], t, lx, ly, lw, lh / 2, BLUE);
        ctx.fillStyle = "rgba(255,255,255,0.15)";
        ctx.fillRect(lx + 20 * u, ly + lh / 2, lw - 40 * u, 1);
        drawLane(ctx, s, s.tracks[1], t, lx, ly + lh / 2, lw, lh / 2, PINK);
      } else drawLane(ctx, s, s.tracks[0], t, lx, ly, lw, lh, BLUE);
    }
    ctx.restore();
  }

  /* ---------------------------------------------------------------- phones: lines that wrap
   * On a narrow screen a whole line on one row gets tiny, so here a line wraps between words onto
   * up to three rows, as big as the area allows; the next line follows, smaller and dimmer. */
  const wrapCache = new WeakMap();
  function wrapLine(ctx, tr, li, px, maxw) {
    const l = tr.lines[li];
    let sizes = wrapCache.get(l);
    if (!sizes) wrapCache.set(l, (sizes = new Map()));
    const key = px + "|" + maxw;
    let rows = sizes.get(key);
    if (rows) return rows;
    let plain = true;
    for (let i = l.first; i < l.first + l.count; i++) if (styleOf(tr.notes[i])) plain = false;
    setFont(ctx, px, true);
    rows = [];
    let row = null;
    for (let i = l.first; i < l.first + l.count; i++) {
      const raw = tr.notes[i].text, st = styleOf(tr.notes[i]);
      const startsWord = i === l.first || /^\s/.test(raw) || /\s$/.test(tr.notes[i - 1].text);
      if (!plain) setFont(ctx, px, true);
      if (startsWord && row && row.w + ctx.measureText(wordFrom(tr, i, l)).width > maxw && row.notes.length) row = null;
      if (!row) rows.push((row = { text: "", w: 0, notes: [], pieces: [] }));
      const text = row.notes.length ? raw : raw.replace(/^\s+/, "");
      if (!plain) setFont(ctx, px, true, st !== "");
      const nw = ctx.measureText(text).width;
      row.notes.push({ i, w: nw });
      row.pieces.push({ text, st, w: nw });
      row.text += text;
      row.w += nw;
    }
    for (const r of rows) {
      r.text = r.text.replace(/\s+$/, "");
      r.runs = plain ? plainRuns(r.text, r.w) : makeRuns(ctx, r.pieces, px);
      r.pieces = null;
    }
    if (sizes.size > 8) sizes.clear();
    sizes.set(key, rows);
    return rows;
  }
  /* the word that starts at note i (up to the next space), for deciding where a row breaks */
  function wordFrom(tr, i, l) {
    let w = tr.notes[i].text.replace(/^\s+/, "");
    for (let j = i + 1; j < l.first + l.count && !/\s$/.test(w) && !/^\s/.test(tr.notes[j].text); j++) w += tr.notes[j].text;
    return w.trimEnd();
  }

  /* the rows of one line, centred on cx from y; current: white, swept in the sung colour */
  function drawRows(ctx, s, tr, li, t, rows, cx, y, px, sung, current) {
    const b = C.timeBeat(s, t), lh = px * 1.28;
    rows.forEach((r, k) => {
      const x = Math.round(cx - r.w / 2), ry = Math.round(y + k * lh);
      ctx.drawImage(textImage(r.runs, px, "base", current ? "#fff" : "rgba(205,208,214,0.8)"), x - 2, ry - 2);
      if (!current) return;
      let sx = x;
      for (const n of r.notes) {
        const note = tr.notes[n.i];
        if (b < note.start) break;
        if (b < note.start + note.len) {
          sx += (n.w * (b - note.start)) / note.len;
          break;
        }
        sx += n.w;
      }
      if (sx <= x) return;
      const lit = textImage(r.runs, px, "sung", sung);
      const sw = Math.min(lit.width, Math.ceil(sx - x) + 2);
      if (sw > 0) ctx.drawImage(lit, 0, 0, sw, lit.height, x - 2, ry - 2, sw, lit.height);
    });
    /* before the line: a lead-in bar centred above it, full as singing starts */
    const prevEnd = li > 0 ? C.beatTime(s, tr.lines[li - 1].end) : -Infinity;
    const lead = current ? leadIn(prevEnd, C.beatTime(s, tr.lines[li].start), t, LEAD_MIN_S) : null;
    if (lead != null) leadBar(ctx, cx - px * 1.4, y - px * 0.62, px * 2.8, px * 0.3, lead, sung);
  }

  /* One frame, phone layout, in the area x, y, w, h of the canvas. v: {song, t, x, y, w, h, scale
   * (the reader's text size, 1 = normal), notes (the note lane above the lyrics, when there's room),
   * back (fill the area with black glass first)}. */
  function renderPhone(ctx, v) {
    const { song: s, t, x, y, w, h } = v;
    if (v.back) glass(ctx, x, y, w, h, 0);
    const duet = s.tracks.length === 2, parts = duet ? 2 : 1, ph = h / parts, alpha0 = ctx.globalAlpha;
    s.tracks.forEach((tr, k) => {
      const py = y + k * ph, li = shownLine(s, tr, t);
      if (li < 0) return;
      ctx.globalAlpha = alpha0 * fadeOf(s, tr, li, t); /* the last line fades out */
      /* the note lane: the top third, when the area is tall enough for it */
      let ty = py, th = ph;
      if (v.notes && !duet && h > w * 0.75) {
        const lh = Math.min(ph * 0.34, w * 0.42);
        glass(ctx, x + w * 0.03, py + ph * 0.03, w * 0.94, lh, Math.min(18, lh * 0.1));
        drawLane(ctx, s, tr, t, x + w * 0.03, py + ph * 0.03, w * 0.94, lh, BLUE);
        ty = py + ph * 0.03 + lh;
        th = ph - (ty - py);
      }
      const scale = v.scale || 1, next = li + 1 < tr.lines.length ? li + 1 : -1;
      let f = fitRows(ctx, tr, li, next, w, th, scale);
      /* a duet part has half the area: its next line only when that leaves the line big enough */
      if (duet && next >= 0) {
        const alone = fitRows(ctx, tr, li, -1, w, th, scale);
        if (f.px < alone.px * 0.75) f = alone;
      }
      const { px, rows, npx, nrows } = f;
      const top = ty + Math.max(px * 0.7, (th - f.need) / 2);
      drawRows(ctx, s, tr, li, t, rows, x + w / 2, top, px, SUNG[k], true);
      if (nrows.length) drawRows(ctx, s, tr, li + 1, t, nrows, x + w / 2, top + rows.length * px * 1.28 + px * 0.55, npx, SUNG[k], false);
    });
    ctx.globalAlpha = alpha0;
  }

  /* As big as fits: the line in at most 3 rows and the next (nextLi, -1 = none) in at most 2, within
   * the area's height th. Worked out once per line and area (it measures text). */
  const fitCache = new WeakMap();
  function fitRows(ctx, tr, li, nextLi, w, th, scale) {
    const l = tr.lines[li], maxw = w * 0.92;
    let fits = fitCache.get(l);
    if (!fits) fitCache.set(l, (fits = new Map()));
    const key = nextLi + "|" + w + "|" + th + "|" + scale;
    let f = fits.get(key);
    if (f) return f;
    let px = Math.min(w * 0.12, th * 0.2) * scale, rpx = 0, rows, nrows = [], npx = 0, need = 0;
    for (let tries = 0; tries < 14; tries++) {
      rpx = Math.round(px);
      rows = wrapLine(ctx, tr, li, rpx, maxw);
      npx = Math.round(px * 0.72);
      nrows = nextLi >= 0 ? wrapLine(ctx, tr, nextLi, npx, maxw) : [];
      need = rows.length * px * 1.28 + (nrows.length ? px * 0.55 + nrows.length * npx * 1.28 : 0);
      const wide = rows.concat(nrows).some((r) => r.w > maxw); /* one long word */
      if (rows.length <= 3 && nrows.length <= 2 && need <= th * 0.86 && !wide) break;
      px *= 0.9;
    }
    need = rows.length * rpx * 1.28 + (nrows.length ? rpx * 0.55 + nrows.length * npx * 1.28 : 0);
    if (fits.size > 8) fits.clear();
    fits.set(key, (f = { px: rpx, rows, npx, nrows, need }));
    return f;
  }


  /* ---------------------------------------------------------------- sprites: a weak TV
   * A Chromecast is too slow to draw the overlay every frame, so the phone draws it in pieces
   * (images: "sprites") with this same code, and the TV only places them and moves them with CSS
   * transforms and opacity (castsprites.js). spritePlan says where each piece goes and how it moves
   * (keyframes on the song's clock), spriteImage draws one piece. Composed as the plan says, the
   * pieces give the same picture as render() (to within anti-aliasing).
   * Keyframes are [[t, value], ...] in song seconds, linear between keys, two keys at one time = a
   * jump, the first/last value held before/after; all clipped to the plan's span [t0, t0 + dur]. */
  const HIDE = -10000; /* a cursor's x while it isn't drawn */
  let mprobe = null;
  const mctx = () => mprobe || (mprobe = newCanvas(1, 1).getContext("2d"));
  function box(x0, y0, x1, y1) {
    const x = Math.floor(x0), y = Math.floor(y0);
    return { x, y, w: Math.max(1, Math.ceil(x1) - x), h: Math.max(1, Math.ceil(y1) - y) };
  }
  /* render()'s layout */
  function spriteLayout(s, o) {
    const W = o.W, H = o.H, u = o.u, lift = o.lift || 0, hasMap = !!o.map && o.dur > 0;
    const mapH = 16 * u, mapPad = 12 * u, mapY = H - lift - mapPad - mapH;
    const bottom = hasMap ? mapY - mapPad : H - lift, duet = s.tracks.length === 2;
    const barH = (duet ? 330 : 220) * u, barY = bottom - barH;
    const lx = 60 * u, ly = 40 * u, lw = W - 120 * u, lh = Math.min(280 * u, barY - ly - 24 * u);
    return { W, H, u, hasMap, mapH, mapPad, mapY, duet, barH, barY, lx, ly, lw, lh,
      notesOn: !!o.notes && lh >= 120 * u, big: 64 * u, small: 42 * u, maxw: W - 100 * u };
  }
  /* line li's text as part k's current line, or (next) as the next line under line li - 1 */
  function textSprite(s, L, k, li, next) {
    const px0 = L.duet ? L.big * 0.85 : L.big;
    const y0 = L.duet ? L.barY + 24 * L.u + k * 156 * L.u : L.barY + 32 * L.u;
    const m = measure(mctx(), s.tracks[k], li, next ? (L.duet ? L.small * 0.8 : L.small) : px0, L.maxw);
    const x = Math.round(L.W / 2 - m.w / 2), y = Math.round(next ? y0 + px0 * 1.35 : y0), sz = textSize(m.runs, m.px);
    return { m, px: m.px, x, y, rect: { x: x - 2, y: y - 2, w: sz.w, h: sz.h } };
  }
  /* the current line's lead-in bar and its word cues (bars under words after a pause) */
  function lineBars(s, k, li, sp) {
    const tr = s.tracks[k], l = tr.lines[li], px = sp.px, bt = (b) => C.beatTime(s, b), out = { lead: null, cues: [] };
    const prevEnd = li > 0 ? bt(tr.lines[li - 1].end) : -Infinity, start = bt(l.start);
    const win = Math.min(LEAD_MAX_S, start - prevEnd);
    if (win >= LEAD_MIN_S)
      out.lead = { x: sp.x - px * 0.35 - px * 2.6, y: sp.y + px * 0.38, w: px * 2.6, h: px * 0.34, t0: start - win, t1: start, thin: false };
    let nx = sp.x;
    for (let i = l.first; i < l.first + l.count; i++) {
      const n = tr.notes[i], nw = sp.m.notes[i - l.first];
      if (i > l.first && n.text.trim()) {
        const prev = tr.notes[i - 1], st = bt(n.start), w = Math.min(LEAD_MAX_S, st - bt(prev.start + prev.len));
        if (w >= WORD_MIN_S)
          out.cues.push({ c: out.cues.length, x: nx, y: sp.y + px * 1.12, w: Math.max(nw - px * 0.25, px * 0.8), h: px * 0.16, t0: st - w, t1: st, thin: true });
      }
      nx += nw;
    }
    return out;
  }
  function barRect(b) {
    if (b.thin) return box(b.x - 1, b.y - 1, b.x + b.w + 1, b.y + b.h + 1);
    const mw = b.h * 0.9, mh = b.h * 2.6;
    return box(b.x - 1, Math.min(b.y, b.y + b.h / 2 - mh / 2) - 1, b.x + b.w + mw / 2 + 1, Math.max(b.y + b.h, b.y + b.h / 2 + mh / 2) + 1);
  }
  const ms = (t) => Math.round(t * 1000) / 1000;
  const capWidth = (q) => Math.ceil(q.h / 2) + 2;
  function laneRect(L, k) {
    const h = L.duet ? L.lh / 2 : L.lh, y = L.ly + (L.duet ? (k * L.lh) / 2 : 0);
    return { x: L.lx, y, w: L.lw, h, r: box(L.lx, y, L.lx + L.lw, y + h) };
  }
  function laneCbox(lane) {
    const top = lane.y + 6 - lane.r.y, y = Math.floor(top);
    return { x: -3, y, w: 6, h: Math.ceil(top + lane.h - 12) - y };
  }
  /* keyframes: to = a key (time never goes back), step = jump at t */
  function Keys() {
    const k = [];
    k.to = (t, v) => {
      if (k.length && t < k[k.length - 1][0]) t = k[k.length - 1][0];
      k.push([t, v]);
    };
    k.step = (t, v) => {
      if (k.length) k.to(t, k[k.length - 1][1]);
      k.to(t, v);
    };
    return k;
  }
  /* keyframes cut to [a, b] (the values there kept), rounded: ms, 1/100 px */
  /* keyframes k's value at t: just after t (right) or just before */
  function keyAt(k, t, right) {
    let i = -1;
    for (let j = 0; j < k.length; j++) if (k[j][0] < t || (right && k[j][0] === t)) i = j;
    if (i < 0) return k[0][1];
    if (i === k.length - 1) return k[i][1];
    const [t0, v0] = k[i], [t1, v1] = k[i + 1];
    return t1 > t0 ? v0 + ((v1 - v0) * (t - t0)) / (t1 - t0) : v1;
  }
  function clipKeys(k, a, b, digits) {
    if (!k.length) return [];
    const out = [[a, keyAt(k, a, true)]], f = Math.pow(10, digits == null ? 2 : digits);
    for (const [t, v] of k) if (t > a && t < b) out.push([t, v]);
    out.push([b, keyAt(k, b, false)]);
    /* rounded, without repeats and the middle of three equal values */
    const r = [];
    for (const [t, v] of out) {
      const x = [Math.round(t * 1000) / 1000, Math.round(v * f) / f], p = r[r.length - 1], q = r[r.length - 2];
      if (p && p[0] === x[0] && p[1] === x[1]) continue;
      if (p && q && q[1] === p[1] && p[1] === x[1]) r.pop();
      r.push(x);
    }
    return r;
  }
  /* the product of two opacities' keyframes, on [a, b] */
  function mulKeys(p, q, a, b) {
    const ts = [...new Set(p.concat(q).map((x) => x[0]).filter((t) => t > a && t < b))].sort((x, y) => x - y);
    const k = [[a, keyAt(p, a, true) * keyAt(q, a, true)]];
    for (const t of ts) {
      const l = keyAt(p, t, false) * keyAt(q, t, false), r = keyAt(p, t, true) * keyAt(q, t, true);
      k.push([t, l]);
      if (r !== l) k.push([t, r]);
    }
    k.push([b, keyAt(p, b, false) * keyAt(q, b, false)]);
    return k;
  }
  /* render()'s whole-overlay fade: st.alpha eases 12% of the way per frame (at 30 frames/s) to 1
   * while near singing (iv: those times), else to 0, and snaps within 0.005 */
  function overlayKeys(iv, t0, t1) {
    iv.sort((a, b) => a[0] - b[0]);
    const m = [];
    for (const [a, b] of iv) {
      if (m.length && a <= m[m.length - 1][1]) m[m.length - 1][1] = Math.max(m[m.length - 1][1], b);
      else m.push([a, b]);
    }
    const k = Keys(), ev = [];
    for (const [a, b] of m) ev.push([a, 1], [b, 0]);
    let al = 0, t = t0, g = 0;
    k.to(t0, 0);
    /* (render eases once more as it draws: d s after the change, 30 d + 1 steps on average) */
    const run = (until) => {
      if (al !== g) {
        const snap = (Math.log(0.005 / Math.abs(al - g)) / Math.log(0.88) - 1) / 30;
        for (const d of [0, 0.08, 0.16, 0.25, 0.35, 0.47, 0.6, 0.75, 0.92, 1.1, 1.25])
          if (d < snap && t + d < until) k.to(t + d, g + (al - g) * Math.pow(0.88, 30 * d + 1));
        if (t + snap <= until) {
          k.to(t + Math.max(0, snap), g);
          al = g;
        } else {
          al = g + (al - g) * Math.pow(0.88, 30 * (until - t) + 1);
          k.to(until, al);
        }
      }
      t = until;
      k.to(t, al);
    };
    for (const [te, gt] of ev) {
      if (te > t) run(Math.min(te, t1));
      g = gt;
    }
    if (t < t1) run(t1);
    return k;
  }

  /* The plan: o = {W, H, u, lift, notes, map, dur (video length, 0 = unknown), offset (video time -
   * song time)} as for render(). Plain JSON. */
  function spritePlan(s, o) {
    const L = spriteLayout(s, o), bt = (b) => C.beatTime(s, b), offset = o.offset || 0, t0 = -offset;
    let lastEnd = 0;
    for (const tr of s.tracks) if (tr.lines.length) lastEnd = Math.max(lastEnd, bt(tr.lines[tr.lines.length - 1].end));
    const dur = o.dur > 0 ? o.dur : Math.max(1, lastEnd + TAIL_S + 5 - t0), t1 = t0 + dur;
    const clip = (k) => clipKeys(k, t0, t1);
    const plan = {
      v: 1, W: L.W, H: L.H, t0, dur,
      o: { u: L.u, lift: o.lift || 0, notes: !!o.notes, map: !!o.map, dur: o.dur > 0 ? o.dur : 0, offset },
      overlay: null, static: box(0, L.notesOn ? L.ly : L.barY, L.W, L.barY + L.barH), tracks: [], map: null,
    };
    const near = [];
    s.tracks.forEach((tr, k) => {
      const lines = [], lane = L.notesOn ? laneRect(L, k) : null;
      let prevB = -Infinity;
      tr.lines.forEach((l, li) => {
        const last = li === tr.lines.length - 1;
        const s0 = prevB, s1 = last ? bt(l.end) + TAIL_S : bt(Math.min(l.end, tr.lines[li + 1].start));
        prevB = Math.max(prevB, s1);
        if (!(s1 > s0)) return;
        near.push([Math.max(s0, bt(l.start) - 6), s1]);
        const a = Math.max(s0, t0), b = Math.min(s1, t1);
        if (!(b > a)) return;
        const fade = Keys();
        fade.to(a, 0);
        fade.to(a, 1);
        if (last) fade.to(bt(l.end), 1);
        else fade.to(s1, 1);
        fade.to(s1, 0);
        /* the line: its sung copy revealed up to where the singing has got (drawLine) */
        const sp = textSprite(s, L, k, li, false), st = Keys();
        let cum = 0;
        for (let i = l.first; i < l.first + l.count; i++) {
          const n = tr.notes[i], nw = sp.m.notes[i - l.first];
          if (i === l.first) st.to(bt(n.start), 0);
          st.step(bt(n.start), cum ? cum + 2.5 : 0);
          st.to(bt(n.start + n.len), cum + nw + 2.5);
          cum += nw;
        }
        const line = {
          li, show: [ms(a), ms(b)], fade: clip(fade), alpha: null, cur: Object.assign({}, sp.rect, { stops: clip(st) }),
          next: li + 1 < tr.lines.length ? textSprite(s, L, k, li + 1, true).rect : null, lane: null, lead: null, cues: [],
        };
        /* lead-in bar and word cues: the groove, and the fill revealed over the wait */
        const bars = lineBars(s, k, li, sp);
        /* the fill's front end E grows from x + h to x + w: the fill is revealed up to just
         * before E and its round end (a "cursor": capImage) moves with E; the lead-in's fill
         * goes under its marker, so there the whole fill is shown and the round end hidden */
        const bar = (q) => {
          const r = barRect(q), sh = [ms(Math.max(q.t0, a)), ms(Math.min(q.t1, b))], cw = capWidth(q);
          if (!(sh[1] > sh[0])) return null;
          const end = q.thin ? q.x + q.w : q.x + q.w - q.h * 0.45, at = (x) => q.t0 + ((q.t1 - q.t0) * (x - q.x)) / q.w;
          const cu = Keys(), ks = Keys();
          for (const [t, e] of [[q.t0, q.x + q.h], [at(q.x + q.h), q.x + q.h], [at(end), end]]) {
            cu.to(t, e - r.x);
            ks.to(t, e - r.x - cw + 2);
          }
          if (!q.thin) {
            cu.step(at(end), HIDE);
            ks.step(at(end), r.w);
          }
          return Object.assign(r, { show: sh, stops: clip(ks), cursor: clip(cu), cbox: { x: 1 - cw, y: 0, w: cw, h: r.h } });
        };
        if (bars.lead) line.lead = bar(bars.lead);
        for (const q of bars.cues) {
          const c = bar(q);
          if (c) line.cues.push(Object.assign({ c: q.c }, c));
        }
        /* the note lane: the lit notes revealed as they're sung, a cursor */
        if (lane) {
          const g = laneGeom(s, tr, li, lane.x, lane.y, lane.w, lane.h), rx = lane.r.x, ks = Keys(), cu = Keys();
          g.notes.forEach((q, j) => {
            const nxt = g.notes[j + 1], te = bt(q.n.start + q.n.len);
            ks.step(bt(q.n.start), q.nx - rx);
            ks.to(te, q.nx + q.nw - rx);
            let full = q.nx + Math.max(q.nw, g.barH) + 1;
            if (nxt) full = Math.max(q.nx + q.nw, Math.min(full, nxt.nx));
            ks.step(te, full - rx);
          });
          const pos = (b) => lane.x + g.pad + ((b - g.b0) / (g.b1 - g.b0)) * g.iw - rx;
          const ca = bt(g.b0 - 0.5), cb = bt(g.b1 + 0.5);
          cu.to(ca, HIDE);
          cu.to(ca, pos(g.b0 - 0.5));
          cu.to(cb, pos(g.b1 + 0.5));
          cu.to(cb, HIDE);
          line.lane = Object.assign({}, lane.r, { stops: clip(ks), cursor: clip(cu), cbox: laneCbox(lane) });
        }
        lines.push(line);
      });
      plan.tracks.push({ lines });
    });
    plan.overlay = clipKeys(overlayKeys(near, t0, t1), t0, t1, 3);
    /* each line's opacity: the overlay's times its own fade (render() fades each thing it draws,
     * not the group: an opacity on each element, not on a container, matches it) */
    for (const tr of plan.tracks) for (const l of tr.lines) l.alpha = clipKeys(mulKeys(plan.overlay, l.fade, t0, t1), t0, t1, 3);
    if (L.hasMap) {
      const r = box(0, L.mapY - L.mapPad, L.W, L.mapY + L.mapH + L.mapPad), mx = 24 * L.u - r.x, mw = L.W - 48 * L.u;
      const head = clip([[t0, mx], [t0 + o.dur, mx + mw]]), top = L.mapY - L.mapH * 0.25 - r.y;
      plan.map = Object.assign(r, { stops: head, cursor: head, cbox: { x: -1, y: Math.floor(top), w: 2, h: Math.ceil(top + L.mapH * 1.5) - Math.floor(top) } });
    }
    return plan;
  }

  function planLine(plan, ref) {
    const tr = plan.tracks[ref.track];
    return (tr && tr.lines.find((l) => l.li === ref.line)) || null;
  }
  /* where a sprite goes ({x, y, w, h}: its image's size); cursors: {x, y} relative to the cursor */
  function spriteRect(plan, ref) {
    const l = ref.track != null ? planLine(plan, ref) : null;
    switch (ref.kind) {
      case "static": return plan.static;
      case "map": return plan.map;
      case "cur": case "next": case "lane": case "lead": return l && l[ref.kind];
      case "cue": return (l && l.cues.find((c) => c.c === ref.cue)) || null;
      case "cursor":
        if (ref.of === "map") return plan.map && plan.map.cbox;
        if (ref.of === "lead" || ref.of === "cue") {
          const b = spriteRect(plan, { kind: ref.of, track: ref.track, line: ref.line, cue: ref.cue });
          return b && b.cbox;
        }
        for (const x of (plan.tracks[ref.track || 0] || { lines: [] }).lines) if (x.lane) return x.lane.cbox;
    }
    return null;
  }

  /* Draws sprite ref into ctx, a transparent canvas of the sprite's size (spriteRect). */
  function spriteImage(ctx, s, plan, ref) {
    const o = Object.assign({ W: plan.W, H: plan.H }, plan.o), L = spriteLayout(s, o);
    ctx.save();
    ctx.globalAlpha = 1;
    switch (ref.kind) {
      case "static": {
        ctx.translate(-plan.static.x, -plan.static.y);
        glass(ctx, 0, L.barY, L.W, L.barH, 0);
        if (L.notesOn) {
          ctx.globalAlpha = 0.7;
          glass(ctx, L.lx, L.ly, L.lw, L.lh, 18 * L.u);
          ctx.globalAlpha = 1;
          if (L.duet) {
            ctx.fillStyle = "rgba(255,255,255,0.15)";
            ctx.fillRect(L.lx + 20 * L.u, L.ly + L.lh / 2, L.lw - 40 * L.u, 1);
          }
        }
        break;
      }
      case "cur": case "next": {
        const next = ref.kind === "next", sung = !next && !!ref.sung;
        const sp = textSprite(s, L, ref.track, next ? ref.line + 1 : ref.line, next);
        ctx.drawImage(textImage(sp.m.runs, sp.px, sung ? "sung" : "base", next ? "rgba(205,208,214,0.85)" : sung ? SUNG[ref.track] : "#fff"), 0, 0);
        break;
      }
      case "lead": case "cue": {
        const bars = lineBars(s, ref.track, ref.line, textSprite(s, L, ref.track, ref.line, false));
        const b = ref.kind === "lead" ? bars.lead : bars.cues[ref.cue];
        if (!b) break;
        const r = barRect(b);
        ctx.translate(-r.x, -r.y);
        leadBar(ctx, b.x, b.y, b.w, b.h, 1, SUNG[ref.track], b.thin, ref.sung ? 2 : 1);
        break;
      }
      case "lane": {
        const lane = laneRect(L, ref.track), g = laneGeom(s, s.tracks[ref.track], ref.line, lane.x, lane.y, lane.w, lane.h);
        const cols = L.duet && ref.track ? PINK : BLUE;
        ctx.translate(-lane.r.x, -lane.r.y);
        for (const { n, nx, nw, ny, golden } of g.notes) {
          ctx.globalAlpha = n.type === "freestyle" ? 0.45 : 1;
          if (ref.sung) capsule(ctx, nx, ny, nw, g.barH, golden ? "#fff4be" : cols[0], golden ? "#f0be3c" : cols[1]);
          else capsule(ctx, nx, ny, nw, g.barH, golden ? GOLD[0] : "rgba(250,251,253,0.92)", golden ? GOLD[1] : "rgba(186,192,204,0.92)");
        }
        break;
      }
      case "map": {
        const m = plan.map, w = L.W - 48 * L.u;
        if (!m) break;
        ctx.translate(-m.x, -m.y);
        if (!ref.sung) glass(ctx, 0, L.mapY - L.mapPad, L.W, L.mapH + 2 * L.mapPad, 0);
        ctx.drawImage(mapLayer(s, o.offset, o.dur, w, L.mapH, !!ref.sung), 24 * L.u, L.mapY);
        break;
      }
      case "cursor": {
        if (ref.of === "lead" || ref.of === "cue") {
          /* the fill's round end, its front at the image's right (less 1 px) */
          const bars = lineBars(s, ref.track, ref.line, textSprite(s, L, ref.track, ref.line, false));
          const b = ref.of === "lead" ? bars.lead : bars.cues[ref.cue];
          if (b) barFill(ctx, capWidth(b) - 1 - b.w, b.y - barRect(b).y, b.w, b.h);
        } else if (ref.of === "map") {
          if (!plan.map) break;
          ctx.fillStyle = "rgba(255,255,255,0.9)";
          ctx.fillRect(0, L.mapY - L.mapH * 0.25 - plan.map.y - plan.map.cbox.y, 2, L.mapH * 1.5);
        } else {
          const lane = laneRect(L, ref.track || 0), cb = laneCbox(lane), fy = lane.y + 6 - lane.r.y - cb.y;
          ctx.fillStyle = "rgba(255,255,255,0.16)";
          ctx.fillRect(0, fy, 6, lane.h - 12);
          ctx.fillStyle = "rgba(255,255,255,0.8)";
          ctx.fillRect(2, fy, 2, lane.h - 12);
        }
        break;
      }
    }
    ctx.restore();
  }

  /* a sprite's name, and back: "static", "cur:<track>:<line>:<0|1>", "next:<track>:<line>" (line
   * li+1's text, shown under line li), "lane:<track>:<line>:<0|1>", "lead:<track>:<line>:<0|1>",
   * "cue:<track>:<line>:<cue>:<0|1>", "map:<0|1>", "cursor:lane:<track>", "cursor:map", "cursor:lead:<track>:<line>",
   * "cursor:cue:<track>:<line>:<cue>" (1 = sung/fill) */
  function spriteKey(r) {
    const sg = r.sung ? 1 : 0;
    switch (r.kind) {
      case "static": return "static";
      case "cur": case "lane": case "lead": return r.kind + ":" + r.track + ":" + r.line + ":" + sg;
      case "next": return "next:" + r.track + ":" + r.line;
      case "cue": return "cue:" + r.track + ":" + r.line + ":" + r.cue + ":" + sg;
      case "map": return "map:" + sg;
      case "cursor":
        if (r.of === "lead") return "cursor:lead:" + r.track + ":" + r.line;
        if (r.of === "cue") return "cursor:cue:" + r.track + ":" + r.line + ":" + r.cue;
        if (r.of === "lane") return "cursor:lane:" + (r.track || 0);
        return "cursor:" + r.of;
    }
    return "";
  }
  function spriteRef(key) {
    const p = String(key).split(":"), kind = p[0], n = (i) => +p[i];
    switch (kind) {
      case "static": return { kind };
      case "cur": case "lane": case "lead": return { kind, track: n(1), line: n(2), sung: p[3] === "1" };
      case "next": return { kind, track: n(1), line: n(2) };
      case "cue": return { kind, track: n(1), line: n(2), cue: n(3), sung: p[4] === "1" };
      case "map": return { kind, sung: p[1] === "1" };
      case "cursor":
        if (p[1] === "lead") return { kind, of: p[1], track: n(2), line: n(3) };
        if (p[1] === "cue") return { kind, of: p[1], track: n(2), line: n(3), cue: n(4) };
        if (p[1] === "lane") return { kind, of: p[1], track: n(2) };
        return { kind, of: p[1] };
    }
    return null;
  }

  root.MbxDraw = { render, renderPhone, leadIn, spritePlan, spriteImage, spriteKey, spriteRef, spriteRect };
})(typeof globalThis !== "undefined" ? globalThis : this);
