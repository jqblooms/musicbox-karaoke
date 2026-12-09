/* musicbox karaoke - cast media Service Worker.
 *
 * Serves "castmedia/<file>?n=..&size=..&mime=.." URLs (created by MbxCastMedia.register in castmedia.js)
 * to the page's <video> element. The bytes come from the controlling page (which reads them from the
 * phone over WebRTC): the SW asks it through a MessageChannel and streams the chunks into a 206 response.
 * Only that path is intercepted; everything else goes to the network untouched.
 */
'use strict';

var CAP = 4 * 1024 * 1024; // max bytes in one response
var IDLE_MS = 30000;       // give up on a response when no chunk arrived for this long

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('message', function (e) {
  // A page that was loaded uncontrolled (hard reload) asks to be claimed.
  if (e.data && e.data.type === 'castmedia-claim') e.waitUntil(self.clients.claim());
});

function prefix() { return self.registration.scope + 'castmedia/'; }

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.url.indexOf(prefix()) !== 0) return;
  if (req.method !== 'GET' && req.method !== 'HEAD') return;
  e.respondWith(serve(e));
});

function textResponse(status, msg, headers) {
  var h = new Headers(headers || {});
  h.set('Content-Type', 'text/plain');
  return new Response(msg, { status: status, headers: h });
}

// "bytes=a-b" / "bytes=a-" / "bytes=-n" -> {start, end} (end inclusive, unclamped), null = no/unsupported range
function parseRange(header, size) {
  if (!header) return null;
  var m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*$/.exec(header.split(',')[0].trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') { // suffix
    var n = parseInt(m[2], 10);
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  var s = parseInt(m[1], 10);
  var en = m[2] === '' ? size - 1 : parseInt(m[2], 10);
  return { start: s, end: en };
}

function findClient(e) {
  var id = e.clientId || e.resultingClientId;
  return (id ? self.clients.get(id) : Promise.resolve(null)).then(function (c) {
    if (c) return c;
    return self.clients.matchAll({ type: 'window' }).then(function (list) { return list[0] || null; });
  });
}

function serve(e) {
  var req = e.request;
  var url = new URL(req.url);
  var file = decodeURIComponent(url.pathname.slice(new URL(prefix()).pathname.length));
  var size = parseInt(url.searchParams.get('size'), 10);
  var mime = url.searchParams.get('mime') || 'application/octet-stream';
  if (!file || !(size >= 0)) return Promise.resolve(textResponse(404, 'unknown cast media'));

  var range = parseRange(req.headers.get('Range'), size);
  var status = 206;
  var start, end;
  if (range) {
    start = range.start; end = Math.min(range.end, size - 1);
    if (start >= size || start > end) {
      return Promise.resolve(textResponse(416, 'range not satisfiable', { 'Content-Range': 'bytes */' + size }));
    }
  } else {
    start = 0; end = size - 1;
    if (size <= CAP) status = 200; // whole file fits: plain 200, else a capped 206
  }
  if (end - start + 1 > CAP) end = start + CAP - 1;
  var len = size === 0 ? 0 : end - start + 1;

  var headers = new Headers({
    'Content-Type': mime,
    'Content-Length': String(len),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  });
  if (status === 206) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  if (req.method === 'HEAD' || len === 0) return Promise.resolve(new Response(null, { status: status, headers: headers }));

  return findClient(e).then(function (client) {
    if (!client) return textResponse(503, 'no page to read from');
    var ch = new MessageChannel();
    var port = ch.port1;
    var got = 0, finished = false, timer = 0;
    var settle;
    // keep the SW alive while the body streams (it may outlive respondWith's promise)
    try { e.waitUntil(new Promise(function (r) { settle = r; })); } catch (x) {}
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      port.onmessage = null;
      try { port.close(); } catch (x) {}
      if (settle) settle();
    }
    var body = new ReadableStream({
      start: function (ctrl) {
        function fail(why) {
          if (finished) return;
          try { port.postMessage({ type: 'cancel' }); } catch (x) {}
          finish();
          try { ctrl.error(new Error(why)); } catch (x) {}
        }
        function arm() {
          clearTimeout(timer);
          timer = setTimeout(function () { fail('cast media read timed out'); }, IDLE_MS);
        }
        port.onmessage = function (m) {
          var d = m.data || {};
          if (finished) return;
          if (d.type === 'chunk') {
            var u = new Uint8Array(d.data);
            if (got + u.byteLength > len) u = u.subarray(0, len - got);
            got += u.byteLength;
            if (u.byteLength) ctrl.enqueue(u);
            if (got >= len) { finish(); ctrl.close(); } else arm();
          } else if (d.type === 'done') {
            if (got < len) fail('short read ' + got + '/' + len);
            else { finish(); ctrl.close(); }
          } else if (d.type === 'error') {
            fail(d.why || 'read failed');
          }
        };
        arm();
        client.postMessage({ type: 'castmedia-read', file: file, start: start, end: end }, [ch.port2]);
      },
      cancel: function () {
        // The <video> aborted the request (seek, teardown): stop the page's reader.
        if (finished) return;
        try { port.postMessage({ type: 'cancel' }); } catch (x) {}
        finish();
      }
    });
    return new Response(body, { status: status, headers: headers });
  });
}
