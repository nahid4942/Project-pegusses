// peguses desktop: runs the same pages in a window, offline, with camera access and CSVs saved
// straight to Documents\peguses. MediaPipe code and models are bundled and served locally.
const { app, BrowserWindow, protocol, net, session, shell, Menu, dialog } = require('electron');
const path = require('path'), fs = require('fs');

const ROOT = path.join(__dirname, '..');
// online addresses the pages use -> bundled copies
const LOCAL = [
  ['https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/', path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision')],
  ['https://storage.googleapis.com/mediapipe-models/', path.join(__dirname, 'vendor', 'models')],
];
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

// app:// is a secure origin, so camera, microphone and module imports work as on https
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);

function serve(file, extra = {}) {
  try {
    const body = fs.readFileSync(file);
    return new Response(body, { headers: { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', ...extra } });
  } catch { return new Response('Not found', { status: 404 }); }
}
function inside(base, rel) {
  const file = path.join(base, decodeURIComponent(rel));
  return file.startsWith(base + path.sep) ? file : null;   // no ../ out of the folder
}

app.whenReady().then(() => {
  protocol.handle('app', req => {
    const file = inside(ROOT, new URL(req.url).pathname);
    return file ? serve(file) : new Response('Forbidden', { status: 403 });
  });
  protocol.handle('https', req => {
    for (const [prefix, dir] of LOCAL) {
      if (!req.url.startsWith(prefix)) continue;
      const file = inside(dir, req.url.slice(prefix.length).split(/[?#]/)[0]);
      if (file && fs.existsSync(file)) return serve(file, { 'access-control-allow-origin': '*' });
    }
    return net.fetch(req, { bypassCustomProtocolHandlers: true });   // anything not bundled goes online as usual
  });

  // CSV downloads go straight to Documents\peguses, no save dialog (auto-save runs every few minutes)
  session.defaultSession.on('will-download', (_e, item) => {
    const dir = path.join(app.getPath('documents'), 'peguses');
    fs.mkdirSync(dir, { recursive: true });
    item.setSavePath(path.join(dir, item.getFilename()));
  });

  const win = new BrowserWindow({ width: 1440, height: 900, minWidth: 900, minHeight: 600, title: 'peguses', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); shell.openExternal(url); } });
  // the page asks before closing with rows not yet saved; Electron needs the question asked here
  win.webContents.on('will-prevent-unload', e => {
    const leave = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Close anyway', 'Stay'], defaultId: 1, cancelId: 1,
      message: 'Some recorded rows are not saved yet.', detail: 'Press Download CSV first to keep them.' }) === 0;
    if (leave) e.preventDefault();
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'File', submenu: [{ label: 'Open saved CSVs folder', click: () => { const d = path.join(app.getPath('documents'), 'peguses'); fs.mkdirSync(d, { recursive: true }); shell.openPath(d); } }, { type: 'separator' }, { role: 'quit' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'toggleDevTools' }] },
  ]));
  win.loadURL('app://peguses/index.html#home');
});
app.on('window-all-closed', () => app.quit());
