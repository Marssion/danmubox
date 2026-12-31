const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('danmuboxElectron', {
  isElectron: true,
  platform: process.platform,

  openWebSniffer: (opts) => ipcRenderer.invoke('danmubox:open-web-sniffer', opts || {}),
  closeWebSniffer: () => ipcRenderer.invoke('danmubox:close-web-sniffer'),
  getSniffedStreams: () => ipcRenderer.invoke('danmubox:get-sniffed-streams'),
  clearSniffedStreams: () => ipcRenderer.invoke('danmubox:clear-sniffed-streams'),
  getWebPlayerStatus: () => ipcRenderer.invoke('danmubox:get-web-player-status'),
  controlWebPlayer: (action) => ipcRenderer.invoke('danmubox:control-web-player', action || {}),
  prepareAutoAudioCapture: () => ipcRenderer.invoke('danmubox:prepare-auto-audio-capture'),
  captureWebVideoAudio: (opts) => ipcRenderer.invoke('danmubox:capture-web-video-audio', opts || {}),

  onSniffedStreamsUpdated: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, streams) => {
      try {
        callback(Array.isArray(streams) ? streams : []);
      } catch {
        // ignore listener errors
      }
    };
    ipcRenderer.on('danmubox:sniffed-streams', listener);
    return () => ipcRenderer.removeListener('danmubox:sniffed-streams', listener);
  },

  onSnifferStateChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, state) => {
      try {
        callback(state || { open: false, pageUrl: '', pageTitle: '' });
      } catch {
        // ignore listener errors
      }
    };
    ipcRenderer.on('danmubox:sniffer-state', listener);
    return () => ipcRenderer.removeListener('danmubox:sniffer-state', listener);
  },
});
