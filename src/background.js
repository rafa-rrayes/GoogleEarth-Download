// Toolbar button: opens Mapper. If the current tab is Google Maps or Google Earth, Mapper opens at the
// place that tab is showing.

import { parseMapUrl } from './core/urls.js';

chrome.action.onClicked.addListener(async (tab) => {
  const base = chrome.runtime.getURL('app.html');
  const loc = tab?.url && !tab.url.startsWith(base) ? parseMapUrl(tab.url) : null;
  const hash = loc ? `#ll=${loc.lat},${loc.lng}${loc.span ? `&span=${Math.round(loc.span)}` : ''}&t=${Date.now()}` : '';

  const { appTabId } = await chrome.storage.session.get('appTabId');
  if (appTabId !== undefined) {
    try {
      const existing = await chrome.tabs.get(appTabId);
      await chrome.tabs.update(existing.id, hash ? { active: true, url: base + hash } : { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
      return;
    } catch { /* the tab was closed */ }
  }
  const created = await chrome.tabs.create({ url: base + hash });
  await chrome.storage.session.set({ appTabId: created.id });
});
