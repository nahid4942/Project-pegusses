/* People registry: gives every newly detected person an ID and records when (time + frames) they were seen. */
(function () {
  var $ = function (i) { return document.getElementById(i); };
  var people = [], idx = {}, seq = 0, camsSeen = {};
  var tc = document.createElement('canvas'); tc.width = 56; tc.height = 72;
  var tx = tc.getContext('2d');
  function thumb(src, b) {
    try {
      var sw = src.videoWidth || src.width, sh = src.videoHeight || src.height, k = sw / 160, pad = 0.15;
      var x = b[0] * k, y = b[1] * k, w = b[2] * k, h = b[3] * k;
      x -= w * pad; y -= h * pad; w *= 1 + 2 * pad; h *= 1 + 2 * pad;
      x = Math.max(0, x); y = Math.max(0, y); w = Math.min(w, sw - x); h = Math.min(h, sh - y);
      if (w < 4 || h < 4) return '';
      tx.fillStyle = '#000'; tx.fillRect(0, 0, 56, 72);
      var s = Math.min(56 / w, 72 / h), dw = w * s, dh = h * s;
      tx.drawImage(src, x, y, w, h, (56 - dw) / 2, (72 - dh) / 2, dw, dh);
      return tc.toDataURL('image/jpeg', 0.6);
    } catch (e) { return ''; }
  }
  // clothing colours, so someone who drops out of view and comes back keeps their P number
  var KEEP_MS = 20000;   // shortcut: fixed 20 s like the Movement monitor default, add a setting if people ask
  function update(cam, tracks, frame, src, time) {
    var now = performance.now(), R = window.PegusesReid;
    var sw = src.videoWidth || src.width, H = sw ? 160 * (src.videoHeight || src.height) / sw : 90;
    function centre(t) { return [(t.box[0] + t.box[2] / 2) / 160, (t.box[1] + t.box[3] / 2) / H]; }
    function lookOf(t) {   // track boxes are in 160-wide processing pixels
      return R ? R.lookIn(src, [t.box[0] / 160, t.box[1] / H, t.box[2] / 160, t.box[3] / H]) : null;
    }
    tracks.forEach(function (t) {
      if (t.hits < 3) return;
      var key = cam + ':' + t.id, e = idx[key];
      if (!e || (t.hits <= 3 && frame - e.lf > 20)) {
        var v = lookOf(t);
        var cands = !v ? [] : people.filter(function (p) { return p.cam === cam && p.look && now - p.seen > 300 && now - p.seen < KEEP_MS; })
          .map(function (p) { return { e: p, look: p.look, pos: p.pos, t: p.seen / 1000 }; });
        // stricter than the Movement monitor: motion boxes are rough and include some background
        var i = cands.length ? R.best(cands, v, centre(t), now / 1000, { minSim: 0.8, margin: 0.08, reach: 0.1, speed: 0.08 }) : -1;
        if (i >= 0) {
          e = cands[i].e; e.id = t.id; e.returns = (e.returns || 0) + 1; e.look = R.blend(e.look, v);
          e.lt = time; e.lf = frame; e.cnt++; e.seen = now;
        } else {
          e = { n: ++seq, cam: cam, id: t.id, ft: time, lt: time, ff: frame, lf: frame, cnt: 1, thumb: thumb(src, t.box), born: now, seen: now, look: v };
          people.push(e);
          if (!camsSeen[cam]) { camsSeen[cam] = 1; syncCams(); }
        }
        idx[key] = e;
      } else {
        e.lt = time; e.lf = frame; e.cnt++; e.seen = now;
        if (e.cnt % 10 === 0) { var v2 = lookOf(t); if (v2) e.look = R.blend(e.look, v2); }
      }
      e.pos = centre(t);
    });
  }
  function label(cam, id) { var e = idx[cam + ':' + id]; return e ? 'P' + e.n : '#' + id; }

  var feedEl = $('feed'), evCard = $('log').closest('.card');
  var tabs = document.createElement('div'); tabs.className = 'tabs';
  tabs.innerHTML = '<button class="on" data-t="ev">Events</button><button data-t="pp">People <b id="ppCount">0</b></button>';
  feedEl.insertBefore(tabs, evCard);
  var pp = document.createElement('div'); pp.hidden = true;
  pp.innerHTML = '<div class="pp-sum"><span id="ppActive">0 active</span><select id="ppCam"><option value="all">All cameras</option></select><button id="ppCsv" class="small">CSV</button></div><ul id="ppList" class="pplist"></ul>';
  feedEl.appendChild(pp);
  tabs.onclick = function (e) {
    var t = e.target.closest('button'); if (!t) return;
    Array.prototype.forEach.call(tabs.children, function (b) { b.classList.toggle('on', b === t); });
    evCard.hidden = t.dataset.t === 'pp'; pp.hidden = t.dataset.t !== 'pp'; render();
  };
  function syncCams() {
    var sel = $('ppCam'), cur = sel.value;
    sel.innerHTML = '<option value="all">All cameras</option>' + Object.keys(camsSeen).map(function (c) { return '<option value="' + c + '">Cam ' + c + '</option>'; }).join('');
    sel.value = cur;
  }
  $('ppCam').onchange = render;
  $('ppCsv').onclick = function () {
    var rows = ['person,camera,track_id,first_time,last_time,first_frame,last_frame,frames_seen'];
    people.forEach(function (e) { rows.push('P' + e.n + ',Cam ' + e.cam + ',' + e.id + ',' + e.ft + ',' + e.lt + ',' + e.ff + ',' + e.lf + ',' + e.cnt); });
    window.PegusesShare.show('Detected people (CSV)', rows.join('\n'));
  };
  function render() {
    var now = performance.now(), act = 0;
    people.forEach(function (e) { if (now - e.seen < 1500) act++; });
    $('ppCount').textContent = people.length; $('ppActive').textContent = act + ' active';
    if (pp.hidden) return;
    var f = $('ppCam').value;
    var list = people.filter(function (e) { return f === 'all' || String(e.cam) === f; }).slice(-100).reverse();
    $('ppList').innerHTML = list.map(function (e) {
      var a = now - e.seen < 1500, isNew = now - e.born < 3000;
      return '<li class="' + (a ? 'act ' : '') + (isNew ? 'new' : '') + '">' + (e.thumb ? '<img alt="" src="' + e.thumb + '">' : '<span></span>') +
        '<div><div class="hd"><b>P' + e.n + '</b><em>Cam ' + e.cam + ' \u00b7 track #' + e.id + (e.returns ? ' \u00b7 back ' + e.returns + '\u00d7' : '') + '</em><span class="st">' + (a ? 'Active' : 'Left') + '</span></div>' +
        '<div class="tf">' + e.ft + ' \u2192 ' + e.lt + '</div><div class="tf">frames ' + e.ff + '\u2013' + e.lf + ' (' + e.cnt + ' seen)</div></div></li>';
    }).join('') || '<li class="empty">No people detected yet</li>';
  }
  setInterval(render, 500);
  var origReset = window.PegusesMerge.reset;
  window.PegusesMerge.reset = function () { origReset(); people = []; idx = {}; seq = 0; camsSeen = {}; syncCams(); render(); };
  window.PegusesPeople = { update: update, label: label };
})();
