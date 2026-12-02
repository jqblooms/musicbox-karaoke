/* musicbox lyrics - reading UltraStar charts (the same rules as the player's src/song.c).
 * A beat lasts 60 / (BPM * 4) seconds; beat 0 is at #GAP milliseconds into the audio. */
(function (root) {
  "use strict";

  const NOTE = { ":": "normal", "*": "golden", F: "freestyle", R: "rap", G: "rapgolden" };

  function num(v) {
    return parseFloat(String(v).trim().replace(",", ".")) || 0;
  }

  /* The YouTube ids in "#VIDEO:v=abc,a=def,co=..." (also a bare 11-character id). */
  function sources(videoTag) {
    const out = { v: "", a: "" };
    if (!videoTag) return out;
    for (const part of videoTag.split(",")) {
      const m = part.trim().match(/^([a-z]+)=(.*)$/i);
      if (m && (m[1] === "v" || m[1] === "a")) out[m[1]] = youtubeId(m[2]);
    }
    if (!out.v && !out.a && /^[A-Za-z0-9_-]{11}$/.test(videoTag.trim())) out.v = videoTag.trim();
    return out;
  }

  function youtubeId(s) {
    s = (s || "").trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    const m = s.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : "";
  }

  /* Only the headers (fast; for importing thousands). */
  function headers(text) {
    const h = {};
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    for (const raw of text.split(/\r\n|\r|\n/)) {
      if (raw[0] !== "#") {
        if (raw.trim() && raw[0] !== "#") break;
        continue;
      }
      const c = raw.indexOf(":");
      if (c < 1) continue;
      const k = raw.slice(1, c).trim().toUpperCase(), v = raw.slice(c + 1).trim();
      if (k && v) h[k] = v; /* an empty value counts as absent */
    }
    return h;
  }

  function parse(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const song = { artist: "", title: "", bpm: 0, gap: 0, videogap: 0, start: 0, end: 0, video: { v: "", a: "" }, tracks: [] };
    const build = [{ notes: [], lines: [], open: 0, base: 0 }, { notes: [], lines: [], open: 0, base: 0 }];
    let cur = [true, false], relative = false, duet = false;
    const names = ["", ""];

    function closeLine(b) {
      if (b.notes.length === b.open) return;
      b.lines.push({ first: b.open, count: b.notes.length - b.open }); /* finish() adds the rest */
      b.open = b.notes.length;
    }

    for (const line of text.split(/\r\n|\r|\n/)) {
      if (line[0] === "#") {
        const c = line.indexOf(":");
        if (c < 0) continue;
        const k = line.slice(1, c).trim().toUpperCase(), v = line.slice(c + 1).trim();
        if (!v) continue; /* an empty value counts as absent */
        if (k === "ARTIST") song.artist = v;
        else if (k === "TITLE") song.title = v;
        else if (k === "BPM") song.bpm = num(v);
        else if (k === "GAP") song.gap = num(v) / 1000;
        else if (k === "VIDEOGAP") song.videogap = num(v);
        else if (k === "START") song.start = num(v);
        else if (k === "END") song.end = num(v) / 1000;
        else if (k === "RELATIVE") relative = v.toLowerCase() === "yes";
        else if (k === "VIDEO") song.video = sources(v);
        else if (k === "P1" || k === "DUETSINGERP1") names[0] = v;
        else if (k === "P2" || k === "DUETSINGERP2") names[1] = v;
        continue;
      }
      const c = line[0];
      if (c === "E") break;
      if (c === "P") {
        const p = parseInt(line.slice(1).trim(), 10);
        build.forEach(closeLine);
        cur = [p === 1 || p === 3, p === 2 || p === 3];
        if (p >= 2) duet = true;
        continue;
      }
      if (c === "-") {
        const f = line.slice(1).trim().split(/\s+/).map((x) => parseInt(x, 10));
        build.forEach((b, i) => {
          if (!cur[i]) return;
          closeLine(b);
          if (relative) b.base += f.length > 1 && !isNaN(f[1]) ? f[1] : f[0] || 0;
        });
        continue;
      }
      let type = NOTE[c];
      if (!type) continue;
      let m = line.slice(1).match(/^\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)(?:[ \t](.*))?$/);
      if (!m) {
        /* ": start length text" without a pitch: shown as a freestyle note */
        const m2 = line.slice(1).match(/^\s*(-?\d+)\s+(-?\d+)(?:[ \t](.*))?$/);
        if (!m2) continue;
        m = [m2[0], m2[1], m2[2], "0", m2[3]];
        type = "freestyle";
      }
      /* "~" continues the previous syllable: never shown. Runs of blanks show as one space. */
      const t = (m[4] || "").replace(/~/g, "").replace(/[ \t]+/g, " ");
      build.forEach((b, i) => {
        if (cur[i]) b.notes.push({ type, start: +m[1] + b.base, len: +m[2], pitch: +m[3], text: t });
      });
    }
    build.forEach(closeLine);
    const n = duet && build[1].notes.length ? 2 : 1;
    for (let i = 0; i < n; i++) song.tracks.push(finish(names[i], build[i]));
    if (!(song.bpm > 0) || !song.tracks[0].notes.length) return null;
    return song;
  }

  /* Puts a track in time order: all notes sorted by start, the lines sorted by their earliest
   * note (a note belongs to the last line starting at or before it, so each line stays a
   * contiguous run of track.notes), exact copies of a note dropped (a line pasted twice),
   * overlapping notes cut at the next note's start, and the lines' text and span made.
   * Same as finish_track() in src/song.c. */
  function finish(name, b) {
    const keyed = [], starts = [];
    for (const l of b.lines) {
      let ls = Infinity;
      for (let i = l.first; i < l.first + l.count; i++) ls = Math.min(ls, b.notes[i].start);
      starts.push(ls);
      for (let i = l.first; i < l.first + l.count; i++) keyed.push({ n: b.notes[i], ls, i });
    }
    keyed.sort((a, c) => a.n.start - c.n.start || a.ls - c.ls || a.i - c.i);
    /* a line pasted twice: drop the exact copies, or every word would show twice */
    const notes = [];
    let runStart = 0;
    for (const { n } of keyed) {
      if (!notes.length || notes[notes.length - 1].start !== n.start) runStart = notes.length;
      let copy = false;
      for (let i = runStart; i < notes.length && !copy; i++) {
        const o = notes[i];
        copy = o.type === n.type && o.len === n.len && o.pitch === n.pitch && o.text === n.text;
      }
      if (!copy) notes.push(n);
    }
    starts.sort((a, c) => a - c);
    const bounds = starts.filter((v, i) => i === 0 || v !== starts[i - 1]);
    for (let i = 0; i + 1 < notes.length; i++) {
      const next = notes[i + 1].start;
      if (notes[i].start + notes[i].len > next) notes[i].len = Math.max(1, next - notes[i].start);
    }
    const lines = [];
    let j = 0;
    for (let k = 0; k < bounds.length; k++) {
      const first = j;
      while (j < notes.length && (k + 1 >= bounds.length || notes[j].start < bounds[k + 1])) j++;
      if (j === first) continue;
      let end = 0;
      for (let i = first; i < j; i++) end = Math.max(end, notes[i].start + notes[i].len);
      notes[first].text = notes[first].text.trimStart();
      let text = notes.slice(first, j).map((x) => x.text).join("").trim();
      if (!text) text = notes[first].text = "\u266a"; /* nothing to read, but notes to sing */
      lines.push({ first, count: j - first, start: notes[first].start, end, text });
    }
    return { name, notes, lines };
  }

  const beatTime = (s, beat) => s.gap + (beat * 60) / (s.bpm * 4);
  const timeBeat = (s, t) => ((t - s.gap) * s.bpm * 4) / 60;

  /* The line to show at time t: the one being sung, else the next one. -1 = none left.
   * A line is over once the next one starts, even if its last note runs on. */
  function lineAt(s, track, t) {
    const b = timeBeat(s, t), ls = track.lines;
    for (let i = 0; i < ls.length; i++) {
      const end = i + 1 < ls.length ? Math.min(ls[i].end, ls[i + 1].start) : ls[i].end;
      if (b < end) return i;
    }
    return -1;
  }

  root.MbxChart = { parse, headers, sources, youtubeId, beatTime, timeBeat, lineAt };
})(typeof globalThis !== "undefined" ? globalThis : this);
