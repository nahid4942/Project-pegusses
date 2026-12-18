/* Event clips: keeps a rolling recording of a canvas and saves a short video around each alert.
 * A webm file can only start where a recorder started, so a new recorder starts every `pre`
 * seconds and old unused ones are dropped. An alert claims the oldest running recorder
 * (pre..2*pre seconds of lead-in) and stops it `post` seconds later.
 * ClipCore is the pure scheduling part (tested in Node); attach() wires it to a page.
 */
(function (root) {
  class ClipCore {
    // make(): returns a recorder with start() and stop(done(blob)). t is in seconds.
    constructor({ pre = 5, post = 5, maxLen = 60, make, onClip } = {}) {
      this.pre = pre; this.post = post; this.maxLen = maxLen; this.make = make; this.onClip = onClip;
      this.segs = [];
    }
    tick(t) {
      if (!this.segs.some(s => !s.claim && t - s.t0 < this.pre)) {
        const rec = this.make(); rec.start(); this.segs.push({ rec, t0: t, claim: null });
      }
      this.segs = this.segs.filter(s => {
        if (!s.claim) {
          if (t - s.t0 < 2 * this.pre + 0.5) return true;
          s.rec.stop(null); return false;                  // too old to be a lead-in: drop it
        }
        if (t < s.claim.until) return true;
        this._finish(s, t); return false;
      });
    }
    trigger(t, label) {
      const open = this.segs.find(s => s.claim && t <= s.claim.until);
      if (open) {                                          // alerts close together share one clip
        if (!open.claim.labels.includes(label)) open.claim.labels.push(label);
        open.claim.until = Math.min(Math.max(open.claim.until, t + this.post), open.t0 + this.maxLen);
        return;
      }
      const free = this.segs.filter(s => !s.claim).sort((a, b) => a.t0 - b.t0)[0];
      if (free) free.claim = { labels: [label], at: t, until: t + this.post };
    }
    stop(t) {                                              // source stopped: save claimed clips, drop the rest
      this.segs.forEach(s => (s.claim ? this._finish(s, t) : s.rec.stop(null)));
      this.segs = [];
    }
    _finish(s, t) {
      const info = { labels: s.claim.labels, lead: s.claim.at - s.t0, duration: t - s.t0 };
      s.rec.stop(blob => { if (blob && this.onClip) this.onClip(blob, info); });
    }
  }

  // ---- browser side
  const TYPES = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
  function mediaRecorder(stream, type) {
    return {
      start() {
        this.chunks = []; this.r = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2500000 });
        this.r.ondataavailable = e => { if (e.data.size) this.chunks.push(e.data); };
        this.r.start();
      },
      stop(done) {
        if (this.r.state === 'inactive') { if (done) done(null); return; }
        this.r.onstop = () => { if (done) done(new Blob(this.chunks, { type: type.split(';')[0] })); this.chunks = []; };
        this.r.stop();
      },
    };
  }

  // Face blur for exports: a copy of the view with each head box ([x, y, w, h] in canvas pixels)
  // pixelated to 8x8 blocks inside an ellipse. The live view is left as it is.
  function blurredCopy(canvas, blur, heads) {
    const out = document.createElement('canvas'), octx = out.getContext('2d');
    const tiny = document.createElement('canvas'); tiny.width = tiny.height = 8;
    const tctx = tiny.getContext('2d');
    return () => {
      if (!blur || !blur.checked) return canvas;
      if (out.width !== canvas.width || out.height !== canvas.height) { out.width = canvas.width; out.height = canvas.height; }
      octx.drawImage(canvas, 0, 0);
      for (const [x, y, w, h] of heads()) {
        if (!(w > 1 && h > 1)) continue;
        tctx.clearRect(0, 0, 8, 8); tctx.drawImage(canvas, x, y, w, h, 0, 0, 8, 8);
        octx.save(); octx.beginPath(); octx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, 2 * Math.PI); octx.clip();
        octx.imageSmoothingEnabled = false; octx.drawImage(tiny, x, y, w, h); octx.restore();
      }
      return out;
    };
  }

  // canvas: the annotated view; ul: clip list; player: <video>; auto: checkbox to save each clip;
  // on: checkbox to record at all; name: prefix for file names; blur + heads(): face blur for exports
  function attach({ canvas, ul, player, auto, on, name, blur, heads }) {
    const frame = blurredCopy(canvas, blur, heads || (() => []));
    const type = root.MediaRecorder && canvas.captureStream && TYPES.find(x => MediaRecorder.isTypeSupported(x));
    const clips = [];
    let core = null, stream = null;
    const now = () => performance.now() / 1000;
    const ext = () => (type && type.startsWith('video/mp4') ? 'mp4' : 'webm');
    function render() {
      ul.innerHTML = clips.length ? clips.slice().reverse().map(c =>
        `<li class="out"><b>${c.label}</b><span>${c.time} · ${Math.round(c.duration)} s</span>` +
        `<button class="small" data-clip="${c.n}">Play</button><button class="small" data-save="${c.n}">Save</button></li>`).join('')
        : `<li class="empty">${type ? 'No clips yet' : 'This browser can’t record clips'}</li>`;
    }
    function save(c) { const a = document.createElement('a'); a.href = c.url; a.download = c.file; document.body.appendChild(a); a.click(); a.remove(); }
    let n = 0;
    function onClip(blob, info) {
      const d = new Date(), pad = x => String(x).padStart(2, '0');
      const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
      const label = info.labels.join(', ');
      const c = { n: ++n, label, time: d.toLocaleTimeString(), duration: info.duration, url: URL.createObjectURL(blob),
        file: `peguses-${name}-clip_${stamp}_${label.replace(/[^\w-]+/g, '-').slice(0, 40)}.${ext()}` };
      clips.push(c);
      if (clips.length > 20) URL.revokeObjectURL(clips.shift().url);   // keep memory bounded
      if (auto && auto.checked) save(c);
      render();
    }
    ul.addEventListener('click', e => {
      const d = e.target.dataset || {}, c = clips.find(x => String(x.n) === (d.clip || d.save));
      if (!c) return;
      if (d.save) { save(c); return; }
      player.src = c.url; player.hidden = false; player.play().catch(() => {});
    });
    if (auto && location.protocol === 'app:') auto.checked = true;   // desktop app: saves to Documents\peguses
    render();
    return {
      supported: !!type,
      /** The view as exports should show it (faces blurred when that is on). */
      snapshot: () => frame(),
      tick() {
        if (!type || !on.checked) { this.stop(); return; }
        const src = frame();                               // draws the blurred copy for this frame
        if (core && core.src !== src) this.stop();         // blur switched on or off: restart on the other canvas
        if (!core) {
          stream = src.captureStream(15);
          core = new ClipCore({ make: () => mediaRecorder(stream, type), onClip }); core.src = src;
        }
        core.tick(now());
      },
      trigger(label) { if (core) core.trigger(now(), label); },
      stop() {
        if (core) { core.stop(now()); core = null; }
        if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
      },
    };
  }

  const api = { ClipCore, attach };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PegusesClips = api;
})(typeof window !== 'undefined' ? window : globalThis);
