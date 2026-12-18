// peguses desktop: runs the same pages in a window, offline, with camera access and CSVs saved
// straight to Documents\peguses. MediaPipe code and models are bundled and served locally.
const { app, BrowserWindow, protocol, net, session, shell, Menu, dialog } = require('electron');
const path = require('path'), fs = require('fs'), { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
// online addresses the pages use -> bundled copies
const LOCAL = [
  ['https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/', path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision')],
  ['https://storage.googleapis.com/mediapipe-models/', path.join(__dirname, 'vendor', 'models')],
  ['https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.15/', path.join(ROOT, 'node_modules', '@vladmandic', 'face-api')],
  ['https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/', path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist')],
];
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.json': 'application/json', '.png': 'image/png', '.bin': 'application/octet-stream', '.svg': 'image/svg+xml' };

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

// Network cameras: app://peguses/cam?u=<address>. Served from the app's own origin so the page can
// read the pixels (most cameras send no CORS headers). http(s) MJPEG is passed through; rtsp:// is
// turned into MJPEG by the bundled ffmpeg, which stops when the page drops the stream.
function camera(u) {
  let src;
  try { src = new URL(u); } catch { return new Response('Bad camera address', { status: 400 }); }
  if (src.protocol === 'http:' || src.protocol === 'https:') {
    const headers = {};
    if (src.username || src.password) {   // fetch refuses addresses with user:pass@, so send them as Basic auth
      headers.authorization = 'Basic ' + Buffer.from(decodeURIComponent(src.username) + ':' + decodeURIComponent(src.password)).toString('base64');
      src.username = ''; src.password = '';
    }
    return net.fetch(src.href, { headers, bypassCustomProtocolHandlers: true })
      .then(r => new Response(r.body, { status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'image/jpeg' } }))
      .catch(e => new Response(String(e.message || e), { status: 502 }));
  }
  if (src.protocol !== 'rtsp:' && src.protocol !== 'rtsps:') return new Response('Unsupported camera address', { status: 400 });
  const bin = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
  const ff = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', u, '-an',
    '-vf', "fps=10,scale='min(960,iw)':-2", '-q:v', '6', '-f', 'mpjpeg', '-boundary_tag', 'ffmpeg', 'pipe:1'], { windowsHide: true });
  const body = new ReadableStream({
    start(ctl) {
      ff.stdout.on('data', d => { try { ctl.enqueue(new Uint8Array(d)); } catch { ff.kill(); } });
      ff.on('close', () => { try { ctl.close(); } catch { /* already closed */ } });
      ff.on('error', e => { try { ctl.error(e); } catch { /* already closed */ } });
    },
    cancel() { ff.kill(); },
  });
  return new Response(body, { headers: { 'content-type': 'multipart/x-mixed-replace;boundary=ffmpeg' } });
}

// Reports: the page posts a finished HTML page; it is printed to PDF in a hidden window with
// scripts off, saved to Documents\peguses and opened.
async function savePdf(html, name) {
  const dir = path.join(app.getPath('documents'), 'peguses');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(name || 'report.pdf').replace(/[^\w.-]+/g, '_'));
  const tmp = path.join(app.getPath('temp'), `peguses-report-${Date.now()}.html`);
  fs.writeFileSync(tmp, html);
  const w = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
  try {
    await w.loadFile(tmp);
    fs.writeFileSync(file, await w.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true }));
    shell.openPath(file);
    return Response.json({ path: file });
  } catch (e) {
    return new Response(String(e.message || e), { status: 500 });
  } finally {
    w.destroy(); fs.rmSync(tmp, { force: true });
  }
}

app.whenReady().then(() => {
  protocol.handle('app', async req => {
    const url = new URL(req.url);
    if (url.pathname === '/cam') return camera(url.searchParams.get('u'));
    if (url.pathname === '/pdf' && req.method === 'POST') return savePdf(await req.text(), url.searchParams.get('name'));
    const file = inside(ROOT, url.pathname);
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
    icon: path.join(ROOT, 'build', 'icon.png'),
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

  // Updates: the installed app checks GitHub Releases on start, downloads a newer version in the
  // background and installs it when the app closes. The portable exe can't update itself.
  if (app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR) {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.checkForUpdatesAndNotify().catch(() => { /* offline or no release yet */ });
  }
});
app.on('window-all-closed', () => app.quit());
