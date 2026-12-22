const { app, BrowserWindow, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

let mainWindow = null;
let serverProc = null;
let activePort = Number(process.env.DANMUBOX_PORT || 38123);

const appRoot = path.resolve(__dirname, '..');

function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

async function pickAvailablePort(startPort) {
  for (let p = startPort; p < startPort + 40; p++) {
    if (await isPortFree(p)) return p;
  }
  return startPort + 41;
}

function waitForServerReady(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (Date.now() >= deadline) {
          resolve(false);
        } else {
          setTimeout(attempt, 300);
        }
      });
      req.setTimeout(1500, () => {
        req.destroy();
      });
    };
    attempt();
  });
}

function stopEmbeddedServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
}

async function startEmbeddedServer() {
  activePort = await pickAvailablePort(activePort);
  const userDataDir = path.join(app.getPath('userData'), 'data');
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
  } catch {
    // ignore
  }

  const compiledEntry = path.join(appRoot, 'server.mjs');
  const devEntry = path.join(appRoot, 'server.ts');

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(activePort),
    DANMUBOX_DATA_DIR: process.env.DANMUBOX_DATA_DIR || userDataDir,
  };

  if (fs.existsSync(compiledEntry)) {
    // Run compiled server.mjs directly inside Electron's built-in Node.js runtime
    // (zero external Node.js installation required on end-user Mac/Windows machines)
    serverProc = spawn(process.execPath, [compiledEntry], {
      cwd: appRoot,
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: '1',
      },
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    // Local development fallback before running build:server
    serverProc = spawn(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['tsx', devEntry],
      {
        cwd: appRoot,
        env,
        stdio: 'ignore',
        windowsHide: true,
      }
    );
  }

  serverProc.on('exit', () => {
    serverProc = null;
  });

  await waitForServerReady(activePort);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 980,
    minHeight: 640,
    title: 'DanmuBox',
    backgroundColor: '#0B0F17',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Open external http(s) links in the user's system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${activePort}`)) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  const targetUrl = `http://127.0.0.1:${activePort}`;
  const loadWithRetry = (attempts = 0) => {
    if (!mainWindow) return;
    mainWindow.loadURL(targetUrl).catch(() => {
      if (attempts < 40) {
        setTimeout(() => loadWithRetry(attempts + 1), 350);
      }
    });
  };
  loadWithRetry();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  await startEmbeddedServer();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  stopEmbeddedServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    stopEmbeddedServer();
    app.quit();
  }
});
