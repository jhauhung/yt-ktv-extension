(() => {
  'use strict';

  const ALLOWED_TYPE = 'YT_KTV_EXT_AUTH';

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) {
      return;
    }
    const data = event.data;
    if (!data || typeof data !== 'object' || data.type !== ALLOWED_TYPE) {
      return;
    }

    const nonce = typeof data.nonce === 'string' && data.nonce.trim() ? data.nonce.trim() : null;
    if (!nonce) {
      return;
    }

    try {
      const maybePromise = chrome.runtime.sendMessage({
        target: 'sidepanel',
        type: ALLOWED_TYPE,
        nonce,
        idToken: typeof data.idToken === 'string' && data.idToken ? data.idToken : null,
        accessToken:
          typeof data.accessToken === 'string' && data.accessToken ? data.accessToken : null,
        error: typeof data.error === 'string' && data.error ? data.error : null,
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // Ignore if extension context was reloaded or side panel is closed.
    }
  });
})();
