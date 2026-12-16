(function () {
  var $ = function (i) { return document.getElementById(i); };
  var feed = $('feed'), lower = $('lower');
  feed.appendChild(document.querySelector('#view-people .panel > .stats'));
  var ev = $('log').closest('.card'); ev.classList.add('feed-events'); feed.appendChild(ev);
  lower.insertBefore($('floorMap').closest('.card'), lower.firstChild);
  function pad(n) { return n < 10 ? '0' + n : n; }
  function tick() {
    var d = new Date(), t = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    var s = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + t;
    $('feedClock').textContent = t; $('camStamp').textContent = s; $('i-time').textContent = s;
  }
  setInterval(tick, 1000); tick();
  function sync() {
    var f = $('log').querySelector('li:not(.empty)');
    if (f) {
      $('evtTitle').textContent = f.classList.contains('in') ? 'Person entered the room' : 'Person left the room';
      $('evtTitle').parentNode.className = 'evt-head ' + f.className;
      $('i-event').textContent = f.querySelector('b').textContent + ' · ' + f.children[1].textContent;
    }
    $('i-count').textContent = $('countIn').textContent + ' in / ' + $('countOut').textContent + ' out / ' + $('countRoom').textContent + ' in room';
    $('i-status').textContent = $('status').textContent || '—';
  }
  [['log', 1], ['countIn'], ['countOut'], ['countRoom'], ['status']].forEach(function (a) {
    new MutationObserver(sync).observe($(a[0]), { childList: true, subtree: !!a[1] });
  });
  sync();
  $('actExport').onclick = function () { $('exportCsv').click(); };
  $('actReset').onclick = function () { $('resetCounts').click(); };
})();
