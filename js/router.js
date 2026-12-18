(function () {
  var VIEWS = ['home', 'people', 'bags', 'signs', 'emotions', 'movement', 'objects', 'faces', 'lips'], current = null;
  function route() {
    var h = (location.hash || '').slice(1), v = VIEWS.indexOf(h) >= 0 ? h : 'home';
    if (current && current !== v) window.dispatchEvent(new CustomEvent('peguses:leave', { detail: current }));
    current = v;
    VIEWS.forEach(function (n) { document.getElementById('view-' + n).hidden = n !== v; });
    document.querySelectorAll('.nav a').forEach(function (a) { a.classList.toggle('active', a.getAttribute('href') === '#' + v); });
    document.getElementById('status').textContent = v === 'home' ? '' : 'Idle — start the camera';
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);
  var sheet = document.getElementById('sheet'), text = document.getElementById('sheetText');
  window.PegusesShare = { show: function (title, body) {
    document.getElementById('sheetTitle').textContent = title; text.value = body; sheet.hidden = false; text.focus(); text.select();
  } };
  document.getElementById('sheetClose').onclick = function () { sheet.hidden = true; };
  document.getElementById('sheetCopy').onclick = function () {
    text.select();
    (navigator.clipboard ? navigator.clipboard.writeText(text.value) : Promise.reject()).then(
      function () { document.getElementById('sheetCopy').textContent = 'Copied'; setTimeout(function () { document.getElementById('sheetCopy').textContent = 'Copy'; }, 1500); },
      function () { document.getElementById('sheetCopy').textContent = 'Press Ctrl+C'; });
  };
  route();
})();
