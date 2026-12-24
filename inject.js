/* AutoPrompt - page-world network watcher (runs in the page's own JS world at document_start).
 * Detects "the AI is streaming a reply" from the network itself, so it does NOT depend on any button label or CSS selector.
 * It only observes: it clones response streams to see when they end and never alters requests/responses. */
(() => {
  if (window.__apNetInstalled) return;
  window.__apNetInstalled = true;
  let seq = 0;
  const emit = (phase, id, extra) => {
    try { document.dispatchEvent(new CustomEvent("__ap_net", { detail: JSON.stringify(Object.assign({ phase, id }, extra || {})) })); } catch (e) {}
  };
  const STREAM_CT = /event-stream|ndjson|x-ndjson/i;
  const STREAM_URL = /streamgenerate|:streamgeneratecontent|\/completion|\/conversation|\/chat\/completions|\/messages/i;
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function () {
      const args = arguments;
      const p = origFetch.apply(this, args);
      let url = "", method = "GET";
      try {
        const a0 = args[0], a1 = args[1];
        url = typeof a0 === "string" ? a0 : (a0 && a0.url) || String(a0 || "");
        method = String((a1 && a1.method) || (a0 && a0.method) || "GET").toUpperCase();
      } catch (e) {}
      if (method !== "POST") return p;                  // reply generation is always a POST
      return p.then((res) => {
        try {
          const ct = (res.headers && res.headers.get("content-type")) || "";
          if (res.body && (STREAM_CT.test(ct) || STREAM_URL.test(url))) {
            const id = ++seq;
            emit("start", id, { url: String(url).slice(0, 140), ct: ct.slice(0, 60) });
            const clone = res.clone();
            (async () => {
              try {
                const reader = clone.body.getReader();
                for (;;) { const x = await reader.read(); if (x.done) break; emit("chunk", id); }
              } catch (e) {}
              emit("end", id);
            })();
          }
        } catch (e) {}
        return res;
      });
    };
  }
  // WebSocket traffic is only counted for the debug report (it is not used as a busy signal: keep-alives would look like replies)
  try {
    const OrigWS = window.WebSocket;
    window.WebSocket = new Proxy(OrigWS, {
      construct(target, a) { const ws = new target(...a); try { ws.addEventListener("message", () => emit("ws", 0)); } catch (e) {} return ws; }
    });
  } catch (e) {}
})();
