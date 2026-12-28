const { app, BrowserWindow, shell } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const QRCode = require('qrcode');

const POS_PORT = Number(process.env.PORT) || 3000;
const APP_ROOT = __dirname;
let mainWindow = null;
let posProcess = null;
let serverState = 'stopped';
let controlServer = null;

function getDataDir() {
  return path.join(app.getPath('userData'), 'pgdata');
}

function getLanIps() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(nets)) {
    const lowerName = name.toLowerCase();
    if (/vethernet|wsl|docker|virtualbox|vmware|loopback|tailscale|zerotier/.test(lowerName)) continue;
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        const isPreferred = /^192\.168\./.test(net.address) || /^10\./.test(net.address);
        const isEthernet = /ethernet|lan|local/.test(lowerName);
        candidates.push({
          name,
          address: net.address,
          priority: (isPreferred ? 10 : 0) + (isEthernet ? 5 : 0)
        });
      }
    }
  }
  candidates.sort((a, b) => b.priority - a.priority);
  return candidates;
}

function checkPosLocalStatus() {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port: POS_PORT, path: '/api/local-status', timeout: 1200 }, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function startPosServer() {
  if (posProcess && serverState !== 'stopped') return { ok: true };
  serverState = 'starting';
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  posProcess = spawn(process.execPath, [path.join(APP_ROOT, 'server.js')], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      LOCAL_DB: '1',
      LOCAL_DB_PATH: dataDir,
      PORT: String(POS_PORT)
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  posProcess.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('Servidor Activo en puerto')) {
      serverState = 'running';
    }
  });

  posProcess.on('exit', () => {
    posProcess = null;
    serverState = 'stopped';
  });

  return { ok: true };
}

function stopPosServer() {
  if (posProcess) {
    try { posProcess.kill('SIGTERM'); } catch (_) {}
    posProcess = null;
  }
  serverState = 'stopped';
  return { ok: true };
}

function startControlServer() {
  return new Promise((resolve) => {
    controlServer = http.createServer(async (req, res) => {
      if (req.url === '/' || req.url === '/index.html') {
        const html = fs.readFileSync(path.join(APP_ROOT, 'public', 'launcher.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.url === '/cas-logo.png') {
        const logoPath = path.join(APP_ROOT, 'public', 'cas-logo.png');
        if (fs.existsSync(logoPath)) {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          return fs.createReadStream(logoPath).pipe(res);
        }
      }

      if (req.url.startsWith('/vendor/')) {
        const filePath = path.join(APP_ROOT, 'public', req.url.replace(/^\/+/, ''));
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const mime = ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : ext === '.woff2' ? 'font/woff2' : 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': mime });
          return fs.createReadStream(filePath).pipe(res);
        }
        res.writeHead(404);
        return res.end('Not found');
      }

      if (req.url === '/api/launcher/status' && req.method === 'GET') {
        const ips = getLanIps();
        const primaryIp = ips.length > 0 ? ips[0].address : '127.0.0.1';
        const lanUrl = `http://${primaryIp}:${POS_PORT}`;
        const localUrl = `http://localhost:${POS_PORT}`;
        const liveStatus = (serverState === 'running' || serverState === 'starting') ? await checkPosLocalStatus() : null;
        if (liveStatus && liveStatus.online && serverState === 'starting') {
          serverState = 'running';
        }
        let qrSvg = '';
        try {
          qrSvg = await QRCode.toString(lanUrl, { type: 'svg', margin: 1, width: 220 });
        } catch (_) {}

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          state: serverState,
          lanUrl,
          localUrl,
          wsClients: liveStatus ? liveStatus.wsClients : 0,
          qrSvg
        }));
      }

      if (req.url === '/api/launcher/start' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(startPosServer()));
      }

      if (req.url === '/api/launcher/stop' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(stopPosServer()));
      }

      if (req.url === '/api/launcher/open-pos' && req.method === 'POST') {
        shell.openExternal(`http://localhost:${POS_PORT}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }

      res.writeHead(404);
      res.end('Not found');
    });

    controlServer.listen(0, '127.0.0.1', () => {
      resolve(controlServer.address().port);
    });
  });
}

app.whenReady().then(async () => {
  const port = await startControlServer();
  mainWindow = new BrowserWindow({
    width: 500,
    height: 690,
    resizable: true,
    autoHideMenuBar: true,
    title: 'Sarmiento POS',
    icon: path.join(APP_ROOT, 'build', 'icon.ico'),
    backgroundColor: '#0f172a',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  mainWindow.loadURL(`http://127.0.0.1:${port}/`);
});

app.on('before-quit', () => {
  stopPosServer();
  if (controlServer) controlServer.close();
});

app.on('window-all-closed', () => {
  stopPosServer();
  app.quit();
});
