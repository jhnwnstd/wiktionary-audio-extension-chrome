// Minimal ambient declarations for the Chrome extension APIs this codebase
// actually calls, keeping zero build step and avoiding @types/chrome.
// Update this file if a new chrome.* method is added in src/.

interface ChromeEvent<Listener extends (...args: any[]) => any> {
  addListener(callback: Listener): void;
}

interface ChromeMessageSender {
  id?: string;
  url?: string;
  tab?: { url?: string };
}

interface ChromePort {
  readonly name: string;
  readonly sender?: ChromeMessageSender;
  postMessage(message: unknown): void;
  disconnect(): void;
  readonly onMessage: ChromeEvent<(message: any) => void>;
  readonly onDisconnect: ChromeEvent<(port: ChromePort) => void>;
}

interface ChromeDownloadDelta {
  id: number;
  state?: { previous?: string; current?: string };
}

interface ChromeDownloadItem {
  id: number;
  state: string;
}

interface ChromeStorageChange {
  oldValue?: unknown;
  newValue?: unknown;
}

// Shape returned to the content script after a download attempt. Used by
// safeSendMessage's @returns annotation; declared ambient so every file
// shares one definition.
declare interface DownloadResponse {
  ok: boolean;
  error?: string;
}

declare const chrome: {
  readonly runtime: {
    readonly id: string;
    readonly lastError?: { message?: string };
    getURL(path: string): string;
    connect(connectInfo?: { name?: string }): ChromePort;
    sendMessage(message: unknown): void;
    sendMessage(message: unknown, responseCallback: (response: DownloadResponse | undefined) => void): void;
    readonly onConnect: ChromeEvent<(port: ChromePort) => void>;
    readonly onMessage: ChromeEvent<
      (
        message: any,
        sender: ChromeMessageSender,
        sendResponse: (response: DownloadResponse) => void,
      ) => boolean | void
    >;
  };
  readonly storage: {
    readonly sync: {
      get<T extends Record<string, unknown>>(defaults: T): Promise<T>;
      set(items: Record<string, unknown>): Promise<void>;
    };
    readonly onChanged: ChromeEvent<
      (changes: Record<string, ChromeStorageChange>, areaName: string) => void
    >;
  };
  readonly offscreen: {
    readonly Reason: {
      readonly WORKERS: string;
      readonly BLOBS: string;
    };
    createDocument(parameters: {
      url: string;
      reasons: string[];
      justification: string;
    }): Promise<void>;
  };
  readonly downloads: {
    download(options: {
      url: string;
      filename?: string;
      saveAs?: boolean;
    }): Promise<number>;
    search(
      query: { id: number },
      callback: (results: ChromeDownloadItem[]) => void,
    ): void;
    readonly onChanged: ChromeEvent<(delta: ChromeDownloadDelta) => void>;
  };
};
