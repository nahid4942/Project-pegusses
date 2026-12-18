/* peguses movement monitor: session analysis panel. Draws the report from MovementAnalytics.analyze()
 * for the live session or for CSV files saved earlier.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const A = window.MovementAnalytics, MM = window.MovementMonitor;
  const COLORS = Object.assign({}, MM.colors);
  const ORDER = ['walking', 'working', 'writing', 'idle'];
  let report = null, name = '', last = null;

  const css = v => getComputedStyle(document.body).getPropertyValue(v).trim();
  const fmt = s => (s < 60 ? Math.round(s) + 's' : s < 3600 ? Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's' : Math.floor(s / 3600) + 'h ' + Math.round((s % 3600) / 60) + 'm');
  const pct = v => (v === null || v === undefined ? '—' : Math.round(v * 100) + '%');
  const status = (m, err) => { const el = $('status'); el.textContent = m; el.classList.toggle('error', !!err); };

  function run(samples, label, background) {
    last = [samples, label, background];
    report = A.analyze(samples, { sitLimit: +$('an-sit').value * 60, idleLimit: +$('an-idle').value * 60 });
    if (!report) { status('Nothing to analyse yet: no one has been tracked.', true); return; }
    name = label;
    $('an-out').hidden = false; $('an-export').disabled = $('an-pdf').disabled = $('an-xlsx').disabled = false;
    $('an-dur').textContent = fmt(report.duration);
    $('an-people').textContent = report.people.length;
    $('an-peak').textContent = report.peak;
    $('an-avg').textContent = report.meanCount.toFixed(1);
    const seen = report.people.reduce((a, p) => a + p.seen, 0);
    $('an-active').textContent = pct(seen ? report.people.reduce((a, p) => a + p.active * p.seen, 0) / seen : null);
    $('an-speech').textContent = pct(report.speechShare);
    const ul = $('an-alerts'); ul.innerHTML = '';
    report.alerts.forEach(a => { const li = document.createElement('li'); li.textContent = `${a.id} was ${a.kind} for ${fmt(a.seconds)} without a break`; ul.appendChild(li); });
    timeline(); mix(); heat(background); table();
    status(`Analysed ${label}`);
  }

  function axis(ctx, w, h, left, bottom) {
    ctx.fillStyle = css('--ink-soft'); ctx.font = '12px system-ui, sans-serif'; ctx.textAlign = 'center';
    for (let i = 0; i <= 4; i++) {
      const x = left + (w - left - 10) * i / 4;
      ctx.fillText(fmt(report.duration * i / 4), x, h - bottom + 16);
      ctx.fillRect(x, h - bottom, 1, 4);
    }
    ctx.textAlign = 'left';
  }

  function timeline() {
    const cv = $('an-timeline'), rowH = 22, left = 90, bottom = 24, ps = report.people.slice(0, 40);
    cv.height = ps.length * rowH + bottom + 8;
    const ctx = cv.getContext('2d'), w = cv.width, span = w - left - 10;
    ctx.clearRect(0, 0, w, cv.height);
    const X = t => left + (t - report.start) / report.duration * span;
    ps.forEach((p, i) => {
      const y = 6 + i * rowH;
      ctx.fillStyle = css('--ink'); ctx.font = '13px system-ui, sans-serif'; ctx.fillText(p.id.slice(-12), 6, y + 14);
      ctx.fillStyle = css('--rule'); ctx.fillRect(left, y + 9, span, 1);
      p.segments.forEach(([a, b, act]) => { ctx.fillStyle = COLORS[act] || '#888'; ctx.fillRect(X(a), y + 2, Math.max(1, X(b) - X(a)), rowH - 6); });
    });
    axis(ctx, w, cv.height, left, bottom);
  }

  function mix() {
    const cv = $('an-mix'), ctx = cv.getContext('2d'), w = cv.width, h = cv.height, left = 40, bottom = 24, top = 8;
    ctx.clearRect(0, 0, w, h);
    const bw = report.bucketSeconds, n = report.mix.length, span = w - left - 10, ph = h - bottom - top;
    const maxN = Math.max(1, report.peak);
    ctx.fillStyle = css('--ink-soft'); ctx.font = '12px system-ui, sans-serif';
    for (let k = 0; k <= maxN; k += Math.max(1, Math.ceil(maxN / 4))) {
      const y = top + ph - ph * k / maxN;
      ctx.fillText(k, 8, y + 4); ctx.fillStyle = css('--rule'); ctx.fillRect(left, y, span, 1); ctx.fillStyle = css('--ink-soft');
    }
    report.mix.forEach((m, i) => {
      let y = top + ph;
      ORDER.forEach(a => {
        const v = (m[a] || 0) / bw, bh = ph * v / maxN;   // average number of people doing a in this bucket
        if (!bh) return;
        ctx.fillStyle = COLORS[a]; ctx.fillRect(left + span * i / n + 1, y - bh, span / n - 2, bh); y -= bh;
      });
    });
    axis(ctx, w, h, left, bottom);
    $('an-legend').innerHTML = ORDER.map(a => `<span><i style="background:${COLORS[a]}"></i>${a} ${fmt(report.totals[a] || 0)}</span>`).join('');
  }

  function heat(background) {
    const cv = $('an-heat'), ctx = cv.getContext('2d'), { heat: g, gridW, gridH } = report;
    if (background) { cv.width = background.width; cv.height = background.height; ctx.drawImage(background, 0, 0); ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.fillRect(0, 0, cv.width, cv.height); }
    else { cv.width = 960; cv.height = 540; ctx.fillStyle = css('--footage'); ctx.fillRect(0, 0, cv.width, cv.height); }
    const mirror = background && MM.mirrored(), cw = cv.width / gridW, ch = cv.height / gridH, max = Math.max(...g, 1);
    g.forEach((v, i) => {
      if (!v) return;
      const gx = i % gridW, gy = Math.floor(i / gridW), a = Math.sqrt(v / max);
      ctx.fillStyle = `hsla(${(1 - a) * 220}, 90%, 55%, ${0.25 + a * 0.6})`;
      ctx.fillRect((mirror ? gridW - 1 - gx : gx) * cw, gy * ch, cw, ch);
    });
  }

  const COLS = [['Person', p => p.id], ['Seen', p => fmt(p.seen)], ['Active', p => pct(p.active)],
    ...ORDER.map(a => [a[0].toUpperCase() + a.slice(1), p => fmt(p.time[a] || 0)]),
    ['Sitting', p => fmt(p.time.sitting || 0)], ['Standing', p => fmt(p.time.standing || 0)],
    ['Sit → stand', p => p.sitStand], ['Longest sit', p => fmt(p.longestSit)], ['Longest idle', p => fmt(p.longestIdle)],
    ['Moved (frame widths)', p => p.path.toFixed(2)]];
  function table() {
    const t = $('an-table'); t.innerHTML = '';
    const tr = t.createTHead().insertRow();
    COLS.forEach(([h]) => { const th = document.createElement('th'); th.textContent = h; tr.appendChild(th); });
    const body = t.createTBody();
    report.people.forEach(p => { const r = body.insertRow(); COLS.forEach(([, f]) => { r.insertCell().textContent = f(p); }); });
  }

  // ---- reports (js/report-export.js)
  function reportParts() {
    const live = name === 'this session';                // falls and bags exist only for the live session
    const falls = live ? MM.falls() : [], bags = live ? MM.bags() : [];
    const kv = [['Source', name], ['Duration', fmt(report.duration)], ['People seen', report.people.length], ['Peak in view', report.peak],
      ['Average in view', report.meanCount.toFixed(1)], ['Active time', $('an-active').textContent], ['Speech', pct(report.speechShare)],
      ...(live ? [['Falls', falls.filter(f => f.type === 'fall').length], ['Bag alerts', bags.filter(b => b.type === 'unattended').length]] : [])];
    const alerts = [['Time', 'Who', 'Alert'],
      ...report.alerts.map(a => ['', a.id, `${a.kind} for ${fmt(a.seconds)} without a break`]),
      ...falls.map(f => [f.time, f.id, f.type === 'fall' ? 'Fall' : 'Got up']),
      ...bags.map(b => [b.time, b.id, { unattended: 'Bag left alone', attended: 'Someone back at bag', removed: 'Bag taken away', fine: 'Bag marked fine' }[b.type]])];
    return { kv, alerts };
  }
  $('an-pdf').onclick = async () => {
    if (!report) return;
    const { kv, alerts } = reportParts(), img = id => $(id).toDataURL('image/png');
    try {
      const where = await window.PegusesReport.pdf('peguses-movement-report', 'Movement report', [
        { heading: 'Summary', kv }, { heading: 'Alerts', table: alerts },
        { heading: 'Activity timeline per person', image: img('an-timeline') },
        { heading: 'People in view by activity over time', image: img('an-mix'), note: 'Time per activity: ' + ORDER.map(a => `${a} ${fmt(report.totals[a] || 0)}`).join(' · ') },
        { heading: 'Per person', table: [COLS.map(c => c[0]), ...report.people.map(p => COLS.map(([, f]) => f(p)))] },
        { heading: 'Where people were', image: img('an-heat') }]);
      status(where ? 'Report saved to ' + where : 'Choose “Save as PDF” in the print window.');
    } catch (e) { status('Could not make the PDF: ' + e.message, true); }
  };
  $('an-xlsx').onclick = () => {
    if (!report) return;
    const { kv, alerts } = reportParts();
    const file = window.PegusesReport.excel('peguses-movement-report', [{ name: 'Summary', rows: [['Measure', 'Value'], ...kv] },
      { name: 'People', rows: summaryRows() }, { name: 'Alerts', rows: alerts }]);
    status('Excel report downloaded: ' + file);
  };

  function summaryRows() {
    const head = ['person_id', 'first_s', 'last_s', 'seen_s', 'active_share', ...ORDER.map(a => a + '_s'), 'sitting_s', 'standing_s',
      'sit_to_stand', 'stand_to_sit', 'longest_sit_s', 'longest_idle_s', 'moved_frame_widths'];
    const r1 = v => Math.round(v * 10) / 10;
    return [head, ...report.people.map(p => [p.id, r1(p.first - report.start), r1(p.last - report.start), r1(p.seen), Math.round(p.active * 1000) / 1000,
      ...ORDER.map(a => r1(p.time[a] || 0)), r1(p.time.sitting || 0), r1(p.time.standing || 0), p.sitStand, p.standSit,
      r1(p.longestSit), r1(p.longestIdle), Math.round(p.path * 1000) / 1000])];
  }
  function exportCsv() {
    if (!report) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([summaryRows().map(r => r.join(',')).join('\n') + '\n'], { type: 'text/csv' }));
    a.download = `movement_summary_${name.replace(/[^\w.-]+/g, '_')}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  $('an-run').onclick = () => run(MM.samples(), 'this session', MM.exportView());
  $('an-file').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    if (!files.length) return;
    try { run(A.fromCsv(await Promise.all(files.map(f => f.text()))), files.length === 1 ? files[0].name : `${files.length} files`, null); }
    catch (err) { status('Could not read the CSV: ' + err.message, true); }
  };
  $('an-export').onclick = exportCsv;
  ['an-sit', 'an-idle'].forEach(id => { $(id).onchange = () => { if (last) run(...last); }; });
  window.addEventListener('peguses:movement-ended', () => { if (MM.samples().length) run(MM.samples(), 'this session', MM.exportView()); });
})();
