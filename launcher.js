const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const QRCode = require('qrcode');

const LAUNCHER_PORT = Number(process.env.LAUNCHER_PORT) || 3099;
const POS_PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data', 'pgdata');
const BACKUPS_DIR = path.join(ROOT_DIR, 'backups');

let posProcess = null;
let serverState = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
let serverLogs = [];
let startedAt = null;

function appendLog(line) {
  const time = new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  serverLogs.push(`[${time}] ${String(line).trim()}`);
  if (serverLogs.length > 80) serverLogs = serverLogs.slice(-80);
}

function getLanIps() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(nets)) {
    const lowerName = name.toLowerCase();
    // Ignorar adaptadores virtuales comunes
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
        try {
          resolve(JSON.parse(raw));
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function startPosServer() {
  if (posProcess && serverState !== 'stopped') {
    return { ok: true, message: 'El servidor ya está encendido.' };
  }
  serverState = 'starting';
  startedAt = Date.now();
  appendLog('Iniciando servidor Sarmiento POS en modo RED LOCAL (Sin Internet)...');

  posProcess = spawn(process.execPath, [path.join(ROOT_DIR, 'server.js')], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      LOCAL_DB: '1',
      PORT: String(POS_PORT)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  posProcess.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    text.split(/\r?\n/).filter(Boolean).forEach(appendLog);
    if (text.includes('Servidor Activo en puerto')) {
      serverState = 'running';
    }
  });

  posProcess.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    text.split(/\r?\n/).filter(Boolean).forEach(line => appendLog(`ERR: ${line}`));
  });

  posProcess.on('exit', (code) => {
    appendLog(`Servidor detenido (código ${code ?? 0}).`);
    posProcess = null;
    serverState = 'stopped';
    startedAt = null;
  });

  return { ok: true, message: 'Encendiendo servidor...' };
}

function stopPosServer() {
  if (!posProcess) {
    serverState = 'stopped';
    return { ok: true, message: 'El servidor ya estaba apagado.' };
  }
  appendLog('Apagando servidor Sarmiento POS...');
  try {
    posProcess.kill('SIGTERM');
  } catch (_) {}
  posProcess = null;
  serverState = 'stopped';
  startedAt = null;
  return { ok: true, message: 'Servidor apagado.' };
}

function createLocalBackup() {
  if (!fs.existsSync(DATA_DIR)) {
    return { ok: false, error: 'Todavía no existe base de datos local para respaldar.' };
  }
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`;
  const destDir = path.join(BACKUPS_DIR, `backup-${stamp}`);
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  fs.cpSync(DATA_DIR, destDir, { recursive: true });
  appendLog(`Backup guardado en backups/backup-${stamp}`);
  return { ok: true, path: `backups/backup-${stamp}` };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.url === '/' || req.url === '/index.html') {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'public', 'launcher.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (req.url.startsWith('/vendor/')) {
    const filePath = path.join(ROOT_DIR, 'public', req.url.replace(/^\/+/, ''));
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
      allIps: ips,
      wsClients: liveStatus ? liveStatus.wsClients : 0,
      uptimeSec: liveStatus ? liveStatus.uptimeSec : 0,
      qrSvg,
      hasLocalData: fs.existsSync(DATA_DIR),
      logs: serverLogs
    }));
  }

  if (req.url === '/api/launcher/start' && req.method === 'POST') {
    const result = startPosServer();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(result));
  }

  if (req.url === '/api/launcher/stop' && req.method === 'POST') {
    const result = stopPosServer();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(result));
  }

  if (req.url === '/api/launcher/open-pos' && req.method === 'POST') {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', `http://localhost:${POS_PORT}`], { detached: true, stdio: 'ignore' }).unref();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.url === '/api/launcher/backup' && req.method === 'POST') {
    try {
      const result = createLocalBackup();
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  res.writeHead(404);
  res.end('Not found');
});

function openDesktopWindow(url) {
  if (process.platform !== 'win32') return;
  const edgePaths = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  ];
  const browser = edgePaths.find(p => fs.existsSync(p));
  if (browser) {
    spawn(browser, [`--app=${url}`, '--window-size=620,760'], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
}

server.listen(LAUNCHER_PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${LAUNCHER_PORT}`;
  console.log(`Panel de Control Sarmiento POS activo en ${url}`);
  if (process.env.NO_OPEN !== '1') {
    openDesktopWindow(url);
  }
});

process.on('SIGINT', () => {
  stopPosServer();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopPosServer();
  process.exit(0);
});
