// Service worker: tab id lookup, toolbar badge, heartbeat for background tabs, cleanup.
const running = new Set();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "getTabId") { sendResponse({ tabId: sender.tab ? sender.tab.id : null }); return; }
  if (msg.type === "badge" && sender.tab) {
    const id = sender.tab.id;
    if (msg.running) running.add(id); else running.delete(id);
    chrome.action.setBadgeText({ tabId: id, text: msg.text || "" });
    chrome.action.setBadgeBackgroundColor({ tabId: id, color: msg.color || "#1f7a4d" });
  }
});

// Chrome throttles timers in hidden tabs. The content script is event-driven too, but this
// heartbeat gives every running tab a nudge every 30s as an extra safety net.
chrome.alarms.create("heartbeat", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "heartbeat") return;
  for (const id of running) chrome.tabs.sendMessage(id, { type: "tick" }, () => void chrome.runtime.lastError);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  running.delete(tabId);
  chrome.storage.local.remove(["cfg_" + tabId, "run_" + tabId]);
});

// Tab ids reset when the browser restarts, so drop stale per-tab state.
chrome.runtime.onStartup.addListener(async () => {
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith("cfg_") || k.startsWith("run_"));
  if (stale.length) chrome.storage.local.remove(stale);
});

chrome.commands.onCommand.addListener((cmd) => {
  if (cmd !== "toggle-tab") return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) chrome.tabs.sendMessage(tabs[0].id, { type: "toggle" }, () => void chrome.runtime.lastError);
  });
});
