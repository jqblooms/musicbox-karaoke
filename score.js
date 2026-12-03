/* musicbox karaoke - scoring a singer on their own phone.
 *
 * Latency doesn't matter: the phone knows the song (the chart), knows where the TV is in it (the
 * screen announces its position through the live database), hears the singer itself, and finds
 * the leftover delay (mic, Wi-Fi, the TV's own) by trying shifts and keeping the one that fits the
 * notes best - like UltraStar's mic delay setting, but automatic, and per phone.
 *
 * Points as in UltraStar: 9,000 for the notes (golden notes count double, rap notes need only a
 * voice, freestyle notes don't count) and 1,000 for the lines, in proportion to how well each
 * went. A frame fully hits a note within 0.85 semitones of it (any octave), half at 1.35, none from
 * 1.85 (UltraStar's medium level, give or take). Each line is scored when it's over (plus the
 * longest delay we look for), so the delay found by then applies to the whole line.
 *
 *   MbxScore.pitch(samples, sampleRate) -> {midi, confidence} | null        (YIN)
 *   new MbxScore.Singer(song, part, from)  .add(t, midi|null, voice) per frame (song time t; ~20 ms)
 *                                    .update(t) -> lines newly scored [{line, ratio, rating}]
 *                                    .setEnd(t) (the song stops early), .lastNote, .score, .delay */
(function (root) {
  "use strict";
  const C = root.MbxChart;

  /* ------------------------------------------------------------------ pitch (YIN) */
  function pitch(buf, sr, minF = 75, maxF = 1100, thr = 0.15) {
    /* halve the rate first (a quarter of the work; voices are well below 6 kHz) */
    const half = new Float32Array(buf.length >> 1);
    for (let i = 0; i < half.length; i++) half[i] = (buf[2 * i] + buf[2 * i + 1]) * 0.5;
    const rate = sr / 2, x = half;
    const maxTau = Math.min(Math.floor(rate / minF), (x.length >> 1) - 1), minTau = Math.max(2, Math.floor(rate / maxF));
    const n = x.length - maxTau;
    const d = new Float32Array(maxTau + 1);
    for (let tau = 1; tau <= maxTau; tau++) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        const v = x[i] - x[i + tau];
        s += v * v;
      }
      d[tau] = s;
    }
    /* cumulative mean normalised difference: the first dip under the threshold is the period */
    let run = 0, best = -1;
    const cm = new Float32Array(maxTau + 1);
    cm[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      run += d[tau];
      cm[tau] = run > 0 ? (d[tau] * tau) / run : 1;
    }
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cm[tau] < thr) {
        while (tau + 1 <= maxTau && cm[tau + 1] < cm[tau]) tau++;
        best = tau;
        break;
      }
    }
    if (best < 0) return null;
    /* between samples: a parabola through the dip */
    const a = cm[best - 1] ?? cm[best], b = cm[best], c = cm[best + 1] ?? cm[best];
    const shift = a + c - 2 * b ? (a - c) / (2 * (a + c - 2 * b)) : 0;
    const f = rate / (best + shift);
    return { midi: 69 + 12 * Math.log2(f / 440), confidence: 1 - b };
  }

  /* ------------------------------------------------------------------ one singer */
  const STEP = 0.02; /* seconds per pitch frame (phones may be slower: notes are judged by the frames that came) */
  const EDGE = 0.04; /* a note counts this much before and after it too: timing never lines up to the frame */
  const DELAY_MIN = -0.2, DELAY_MAX = 2.0; /* the delays looked for (Bluetooth speakers, slow TVs and streaming to a TV are late) */
  const WAIT = DELAY_MAX + EDGE + STEP; /* a line is scored this long after it ends, when even the latest voice is in */
  const NEAR = 0.85, FAR = 1.85; /* full credit this close (semitones), none from this far, gradually between: tuned against UltraStar medium (its +-1 on rounded pitches is about +-1.5) */
  const FOLLOW = 0.4; /* the delay is only looked for when at least this share of the heard frames can fit the notes */
  const JUMP = 1.5, BACK = 1.0; /* the song's time jumping this far forward / back between frames is a seek */
  const RATINGS = [[0.9, "Perfect!"], [0.75, "Great!"], [0.55, "Good"], [0.3, "OK"], [0, "Keep going"]];

  class Singer {
    /* from: the song time the singer joined at - lines already under way don't count, so joining
     * late can still score full marks for the rest. Seeks work the same way: lines skipped over
     * don't count, and lines rewound to are sung (and scored) again. */
    constructor(song, part = 0, from = -Infinity) {
      this.song = song;
      this.track = song.tracks[Math.min(part, song.tracks.length - 1)];
      this.delay = 0.15; /* a typical start; it's found while singing */
      this.frames = []; /* [t, midi|null, voice] */
      this.last = null; /* the song time of the latest frame */
      this.end = Infinity; /* where the song really ends (setEnd): notes after it don't count */
      this.points = 0;
      this.linePoints = 0;
      this.notes = this.track.notes.map((n) => {
        const w = n.type === "freestyle" ? 0 : n.len * (n.type === "golden" || n.type === "rapgolden" ? 2 : 1);
        return { n, t0: C.beatTime(song, n.start), t1: C.beatTime(song, n.start + n.len), w, w0: w, rap: n.type === "rap" || n.type === "rapgolden" };
      });
      /* state: null = still to come, "out" = doesn't count, {got, bonus} = scored */
      this.lines = this.track.lines.map((l) => ({ t0: C.beatTime(song, l.start), t1: C.beatTime(song, l.end), notes: this.notes.slice(l.first, l.first + l.count), state: null }));
      for (const L of this.lines) if (L.t0 < from + 0.3) L.state = "out";
      this.recount();
    }

    /* what a perfect run is worth */
    recount() {
      let total = 0, lines = 0;
      for (const L of this.lines) {
        if (L.state === "out") continue;
        const w = L.notes.reduce((a, x) => a + x.w, 0);
        if (w > 0) (total += w), lines++;
      }
      this.total = total || 1;
      this.scoredLines = lines || 1;
    }

    get score() {
      return Math.round((9000 * this.points) / this.total + (1000 * this.linePoints) / this.scoredLines);
    }

    /* the end of the last note that counts: the final score can be given then */
    get lastNote() {
      let t = -Infinity;
      for (const x of this.notes) if (x.w > 0 && x.t1 > t) t = x.t1;
      return t;
    }

    /* the song ends at t (song time), e.g. a video shorter than the chart: later notes don't count */
    setEnd(t) {
      if (!(t > 0) || t === this.end) return;
      if (!this.notes.some((x) => x.w0 > 0 && x.t0 < t)) return; /* nothing would be left: not believable */
      this.end = t;
      for (const L of this.lines) if (!L.state || L.state === "out") for (const x of L.notes) x.w = x.t0 < t ? x.w0 : 0;
      this.recount();
    }

    /* a frame: midi (or null when no pitch was found) and whether a voice is there at all (the mic's
     * gate open) - rap notes need only that */
    add(t, midi, voice = midi != null) {
      if (this.last != null) {
        if (t - this.last > JUMP) this.skipped(this.last, t);
        else if (this.last - t > BACK) this.rewound(t);
      }
      this.last = t;
      this.frames.push([t, midi, !!voice]);
      if (this.frames.length > 3000) this.frames.splice(0, 1000); /* the last minute is plenty */
    }

    /* the song jumped forward from a to b: lines skipped over don't count (as if joined late) */
    skipped(a, b) {
      const from = a - Math.max(0, this.delay);
      for (const L of this.lines) if (!L.state && L.t1 > from && L.t0 < b + 0.3) L.state = "out";
      this.recount();
    }

    /* the song went back to b: what was sung from there is forgotten, and those lines are open again */
    rewound(b) {
      this.frames = this.frames.filter((f) => f[0] < b);
      for (const L of this.lines) {
        if (L.t0 < b || !L.state) continue;
        if (L.state !== "out") (this.points -= L.state.got), (this.linePoints -= L.state.bonus);
        L.state = null;
        for (const x of L.notes) x.w = x.t0 < this.end ? x.w0 : 0;
      }
      this.recount();
    }

    /* how much a frame is worth for a note, 0..1 */
    hit(x, midi, voice) {
      if (x.rap) return voice || midi != null ? 1 : 0;
      if (midi == null) return 0;
      const d = (((midi - x.n.pitch) % 12) + 12) % 12, e = Math.min(d, 12 - d); /* any octave */
      return e <= NEAR ? 1 : e >= FAR ? 0 : (FAR - e) / (FAR - NEAR);
    }

    /* how well the recent singing fits the notes when shifted by d seconds */
    fit(d, since) {
      const ns = this.notes;
      let hits = 0, j = 0;
      for (const [t, midi, voice] of this.frames) {
        if (t < since || (midi == null && !voice)) continue;
        const ts = t - d;
        while (j < ns.length && ns[j].t1 + EDGE < ts) j++;
        while (j > 0 && ns[j - 1].t1 + EDGE >= ts) j--;
        let c = 0;
        for (let k = j; k < ns.length && ns[k].t0 - EDGE <= ts; k++) if (ns[k].w > 0 && ts <= ns[k].t1 + EDGE) c = Math.max(c, this.hit(ns[k], midi, voice));
        hits += c;
      }
      return hits;
    }

    /* move to the shift that fits best, if it's clearly better than the current one: the middle of
     * the shifts that fit about as well (the notes' slack makes a plateau around the true delay) */
    findDelay(now) {
      const since = now - 25, ds = [], hs = [];
      for (let i = 0, d = DELAY_MIN; d <= DELAY_MAX + 1e-4; i++, d = DELAY_MIN + i * 0.02) ds.push(d), hs.push(this.fit(d, since));
      let top = 0;
      for (let i = 1; i < hs.length; i++) if (hs[i] > hs[top]) top = i;
      const near = hs[top] * 0.97;
      /* singing that doesn't follow the tune (wrong song, chatter, noise) has no delay to find, and
       * picking the luckiest shift for it would only flatter it */
      const heard = this.frames.reduce((n, f) => n + (f[0] >= since && (f[1] != null || f[2]) ? 1 : 0), 0);
      if (hs[top] < 12 || hs[top] < heard * FOLLOW || this.fit(this.delay, since) >= near) return; /* (or the current one is on the plateau: stay) */
      let a = top, b = top;
      while (a > 0 && hs[a - 1] >= near) a--;
      while (b < hs.length - 1 && hs[b + 1] >= near) b++;
      this.delay = ds[(a + b) >> 1];
    }

    /* a note, 0..1: its hits (the edges being slack) against the frames that actually came during
     * it - so a phone that manages a frame every 30-40 ms scores the same as one at 20 ms */
    judge(x) {
      const a = x.t0 - EDGE, b = x.t1 + EDGE;
      const fs = this.frames;
      let got = 0, during = 0, lo = 0, hi = fs.length;
      while (lo < hi) { /* the frames are in time order (give or take the clock's small corrections) */
        const mid = (lo + hi) >> 1;
        if (fs[mid][0] - this.delay < a - 0.5) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < fs.length; i++) {
        const [t, midi, voice] = fs[i], ts = t - this.delay;
        if (ts >= b + 0.5) break;
        if (ts < a || ts >= b) continue;
        if (ts >= x.t0 && ts < x.t1) during++;
        got += this.hit(x, midi, voice);
      }
      return Math.min(1, got / Math.max(1, during));
    }

    /* score the lines that have ended (plus the longest delay we allow) */
    update(now) {
      const out = [];
      for (let li = 0; li < this.lines.length; li++) {
        const L = this.lines[li];
        if (L.state) continue;
        if (now < L.t1 + WAIT) break;
        if (!out.length) this.findDelay(now);
        let got = 0, worth = 0;
        for (const x of L.notes) {
          if (!x.w) continue;
          got += x.w * this.judge(x);
          worth += x.w;
        }
        const ratio = worth ? got / worth : 0, bonus = Math.max(0, Math.min(1, ratio)); /* as UltraStar: in proportion */
        L.state = { got, bonus };
        if (!worth) continue;
        this.points += got;
        this.linePoints += bonus;
        out.push({ line: li, ratio, rating: RATINGS.find(([r]) => ratio >= r)[1] });
      }
      return out;
    }

    /* the song is over: score whatever is left */
    finish() {
      return this.update(1e9);
    }
  }

  root.MbxScore = { pitch, Singer, STEP, WAIT };
})(typeof globalThis !== "undefined" ? globalThis : this);
