import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useEditorStore } from '../store/useEditorStore';
import { loadImage } from '../utils/backendPayload';

/**
 * RapidRAW Web: after a restart of the server its editor has no photo open while this tab still shows one, so every
 * preview failed ("No original image loaded") until the page was reloaded. The web transport announces the restart
 * (rrweb/shim/transport.ts); the photo is then opened again on the server and rendered with the edit in this tab.
 * Never fires in the desktop app.
 */
export function useBackendRestart() {
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const reopen = async () => {
      const open = useEditorStore.getState().selectedImage;
      if (!open?.path || !open.isReady) return;
      try {
        await loadImage(open.path);
        if (!active || useEditorStore.getState().selectedImage?.path !== open.path) return;
        useEditorStore.getState().setEditor((state) => ({ adjustments: { ...state.adjustments } }));
      } catch (err) {
        console.error('Failed to open the photo again after a server restart:', err);
      }
    };
    listen('__rr_backend_restarted', reopen)
      .then((stop) => {
        if (active) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);
}
