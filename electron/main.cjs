const { app, BrowserWindow } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

let mainWindow = null;
let serverProc = null;
const DESKTOP_PORT = process.env.DANMUBOX_PORT || '38123';

function startEmbeddedServer() {
  const serverEntry = path.join(__dirname, '..', 'server.ts');
  serverProc = spawn(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['tsx', serverEntry],
    {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: DESKTOP_PORT,
      },
      stdio: 'ignore',
    }
  );
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'DanmuBox',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const targetUrl = `http://127.0.0.1:${DESKTOP_PORT}`;
  const loadWithRetry = (attempts = 0) => {
    mainWindow.loadURL(targetUrl).catch(() => {
      if (attempts < 20) {
        setTimeout(() => loadWithRetry(attempts + 1), 350);
      }
    });
  };
  loadWithRetry();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  startEmbeddedServer();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (serverProc) {
    serverProc.kill();
    serverProc = null;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
