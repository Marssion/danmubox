export interface SniffedMediaStream {
  id: string;
  url: string;
  kind: 'hls' | 'dash' | 'audio' | 'mp4' | 'flv' | 'video';
  label: string;
  score: number;
  contentType: string;
  referer: string;
  origin: string;
  cookie: string;
  userAgent: string;
  pageUrl: string;
  pageTitle: string;
  contentLength?: number;
  detectedAt: number;
}

export interface BuiltinWebPlayerStatus {
  open: boolean;
  found: boolean;
  currentTime: number;
  duration: number;
  paused: boolean;
  readyState?: number;
  muted?: boolean;
  volume?: number;
  pageUrl: string;
  pageTitle: string;
}

export interface DanmuBoxElectronBridge {
  isElectron: boolean;
  platform: string;
  openWebSniffer: (opts?: {
    url?: string;
    title?: string;
  }) => Promise<{ ok: boolean; pageUrl?: string; pageTitle?: string; error?: string }>;
  closeWebSniffer: () => Promise<{ ok: boolean }>;
  getSniffedStreams: () => Promise<SniffedMediaStream[]>;
  clearSniffedStreams: () => Promise<{ ok: boolean }>;
  getWebPlayerStatus: () => Promise<BuiltinWebPlayerStatus>;
  controlWebPlayer: (action: {
    type: 'seek' | 'play' | 'pause';
    timeSec?: number;
  }) => Promise<{
    ok: boolean;
    currentTime?: number;
    duration?: number;
    paused?: boolean;
    error?: string;
  }>;
  prepareAutoAudioCapture: () => Promise<{
    ok: boolean;
    sourceName?: string;
    error?: string;
  }>;
  onSniffedStreamsUpdated: (cb: (streams: SniffedMediaStream[]) => void) => () => void;
  onSnifferStateChanged: (
    cb: (state: { open: boolean; pageUrl: string; pageTitle: string }) => void
  ) => () => void;
}

declare global {
  interface Window {
    danmuboxElectron?: DanmuBoxElectronBridge;
  }
}
