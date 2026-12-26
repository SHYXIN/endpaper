import type { EndpaperApi } from '../preload/index';

declare global {
  interface Window {
    endpaper: EndpaperApi;
  }
}

export {};
