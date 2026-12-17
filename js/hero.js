/* Home page hero: dots walk across a door line on a perspective floor and are counted in or out.
 * Runs only while the home page is showing; draws one still frame when reduced motion is set. */
(function () {
  'use strict';
  const cv = document.getElementById('heroScene');
  if (!cv) return;
  const ctx = cv.getContext('2d'), home = document.getElementById('view-home');
  const W = cv.width, H = cv.height, MARK = '#c8166e', IN = '#2fb36f', OUT = '#e2574a';
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const LINE_V = 0.45;
  // floor point (u across, v far→near, both 0..1) to screen
  const P = (u, v) => [W / 2 + (u - 0.5) * (330 + 330 * v), 56 + 330 * v];
  let people = [], next = 0, id = 1, nIn = 0, nOut = 0, flash = 0, last = 0, spawnAt = 0;

  function spawn(t, v0) {
    const goingIn = Math.random() < 0.6;
    people.push({ id: id++, u: 0.2 + Math.random() * 0.6, v: v0 !== undefined ? v0 : goingIn ? 1.08 : -0.08,
      dir: goingIn ? -1 : 1, sp: 0.1 + Math.random() * 0.06, ph: Math.random() * 6, trail: [], counted: false });
  }
  function floor() {
    ctx.fillStyle = '#11181d'; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(232,236,230,0.09)'; ctx.lineWidth = 1;
    for (let i = 0; i <= 10; i++) {
      let a = P(i / 10, 0), b = P(i / 10, 1.1);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      a = P(0, i / 9); b = P(1, i / 9);
      ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    }
    // door line with its "inside" side
    const a = P(0.12, LINE_V), b = P(0.88, LINE_V);
    ctx.strokeStyle = MARK; ctx.lineWidth = 3 + flash * 4;
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    ctx.fillStyle = MARK; [a, b].forEach(p => { ctx.beginPath(); ctx.arc(p[0], p[1], 5, 0, 7); ctx.fill(); });
    ctx.font = '700 13px Atkinson, sans-serif'; ctx.fillText('inside', b[0] - 44, b[1] - 14);
  }
  function person(p) {
    const [x, y] = P(p.u, p.v), s = 1 + 0.8 * p.v;
    const col = p.counted ? (p.dir < 0 ? IN : OUT) : '#e8ece6';
    ctx.strokeStyle = 'rgba(232,236,230,0.25)'; ctx.lineWidth = 2; ctx.beginPath();
    p.trail.forEach((q, i) => { const r = P(q[0], q[1]); i ? ctx.lineTo(r[0], r[1]) : ctx.moveTo(r[0], r[1]); }); ctx.stroke();
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.beginPath(); ctx.ellipse(x, y, 13 * s, 5 * s, 0, 0, 7); ctx.fill();
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y - 16 * s, 9 * s, 0, 7); ctx.fill();
    ctx.fillRect(x - 7 * s, y - 6 * s, 14 * s, 6 * s);
    const t = 'P' + p.id; ctx.font = '700 12px Atkinson, sans-serif';
    const tw = ctx.measureText(t).width + 10, ty = y - 38 * s - 16;
    ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(x - tw / 2, ty, tw, 17);
    ctx.fillStyle = col; ctx.fillText(t, x - tw / 2 + 5, ty + 13);
  }
  function frame(t) {
    floor();
    people.slice().sort((a, b) => a.v - b.v).forEach(person);
  }
  function step(t) {
    requestAnimationFrame(step);
    if (home.hidden) { last = 0; return; }
    const dt = last ? Math.min((t - last) / 1000, 0.1) : 0; last = t;
    if (t > spawnAt) { spawn(t); spawnAt = t + 800 + Math.random() * 1200; }
    people.forEach(p => {
      const before = p.v;
      p.v += p.dir * p.sp * dt; p.ph += dt * 2; p.u += Math.sin(p.ph) * 0.02 * dt;
      p.trail.push([p.u, p.v]); if (p.trail.length > 26) p.trail.shift();
      if (!p.counted && (before - LINE_V) * (p.v - LINE_V) <= 0 && p.u > 0.12 && p.u < 0.88) {
        p.counted = true; flash = 1;
        if (p.dir < 0) document.getElementById('heroIn').textContent = ++nIn;
        else document.getElementById('heroOut').textContent = ++nOut;
      }
    });
    people = people.filter(p => p.v > -0.12 && p.v < 1.12);
    flash = Math.max(0, flash - dt * 3);
    frame(t);
  }
  if (still) {
    [0.3, 0.62, 0.85].forEach(v => spawn(0, v));
    people.forEach((p, i) => { p.counted = p.v < LINE_V; for (let k = 8; k > 0; k--) p.trail.push([p.u, p.v - p.dir * k * 0.02]); });
    document.getElementById('heroIn').textContent = 12; document.getElementById('heroOut').textContent = 9;
    if (document.fonts) document.fonts.ready.then(frame); else frame();
  } else { [0.2, 0.55, 0.9].forEach(v => spawn(0, v)); requestAnimationFrame(step); }
})();
