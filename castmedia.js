/* musicbox karaoke - cast media bridge (page side of castmedia-sw.js).
 *
 *   MbxCastMedia.ready()               -> Promise<boolean>: SW registered and this page controlled (5 s max)
 *   MbxCastMedia.register(file, {size, mime}) -> URL for <video>.src
 *   MbxCastMedia.setReader(fn)         fn(file, start, end) -> ReadableStream<Uint8Array> of exactly
 *                                      end-start+1 bytes (end inclusive); cancel()ed when the SW request aborts.
 */
(function () {
  'use strict';
  var readyP = null;
  var reader = null;
  var counter = 0;
  var listening = false;
  var active = 0; // reads in progress (debugging)

  function sw() { return typeof navigator !== 'undefined' && navigator.serviceWorker; }

  function toBuffer(v) {
    var u = v instanceof Uint8Array ? v : new Uint8Array(v);
    if (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength) return u.buffer;
    return u.slice().buffer; // copy so the transfer can't detach someone else's buffer
  }

  function onRead(e) {
    var d = e.data || {};
    var port = e.ports && e.ports[0];
    if (!port) return;
    var cancelled = false, rd = null;
    active++;
    function end() { active--; port.onmessage = null; try { port.close(); } catch (x) {} }
    port.onmessage = function (m) {
      if (m.data && m.data.type === 'cancel' && !cancelled) {
        cancelled = true;
        if (rd) rd.cancel('aborted').catch(function () {});
      }
    };
    var stream;
    try {
      if (!reader) throw new Error('no reader');
      stream = reader(d.file, d.start, d.end);
      rd = stream.getReader();
    } catch (err) {
      port.postMessage({ type: 'error', why: String(err && err.message || err) });
      end();
      return;
    }
    (function pump() {
      rd.read().then(function (r) {
        if (cancelled) { end(); return; }
        if (r.done) { port.postMessage({ type: 'done' }); end(); return; }
        if (r.value && r.value.byteLength) {
          var buf = toBuffer(r.value);
          port.postMessage({ type: 'chunk', data: buf }, [buf]);
        }
        pump();
      }, function (err) {
        if (!cancelled) port.postMessage({ type: 'error', why: String(err && err.message || err) });
        end();
      });
    })();
  }

  function listen() {
    if (listening) return;
    listening = true;
    sw().addEventListener('message', function (e) {
      if (e.data && e.data.type === 'castmedia-read') onRead(e);
    });
    sw().startMessages();
  }

  function ready() {
    if (readyP) return readyP;
    readyP = new Promise(function (resolve) {
      var s = sw();
      if (!s || typeof ReadableStream === 'undefined' || typeof MessageChannel === 'undefined') { resolve(false); return; }
      if (/[?&]nosw=1/.test(location.search)) { // kill switch: drop any registration, use the picture stream
        s.getRegistrations().then(function (l) { l.forEach(function (r) { r.unregister(); }); }).catch(function () {});
        resolve(false); return;
      }
      listen();
      var done = false;
      function finish(ok) { if (!done) { done = true; resolve(ok); } }
      setTimeout(function () { finish(!!s.controller); }, 5000);
      if (s.controller) { finish(true); }
      s.addEventListener('controllerchange', function () { if (s.controller) finish(true); });
      s.register('castmedia-sw.js', { scope: './', updateViaCache: 'none' }).then(function () {
        return s.ready;
      }).then(function (reg) {
        if (s.controller) { finish(true); return; }
        // Loaded uncontrolled (first visit races activation, or a hard reload): ask the SW to claim us.
        if (reg.active) reg.active.postMessage({ type: 'castmedia-claim' });
      }).catch(function () { finish(false); });
    });
    readyP.then(function (ok) { if (!ok) readyP = null; }); // allow a later retry
    return readyP;
  }

  function register(file, o) {
    o = o || {};
    counter++;
    return 'castmedia/' + encodeURIComponent(file) + '?n=' + counter +
      '&size=' + Math.max(0, Math.floor(o.size || 0)) +
      '&mime=' + encodeURIComponent(o.mime || 'application/octet-stream');
  }

  function setReader(fn) { reader = fn; }

  // Listen from the start: a controlled page (e.g. after a reload) may get read requests before ready().
  if (sw()) listen();

  window.MbxCastMedia = {
    ready: ready, register: register, setReader: setReader,
    active: function () { return active; }
  };
})();
