/* AutoPrompt Agent v2 - content script (one instance per tab)
 * Detects "AI is responding" -> "AI finished", then types + sends your next prompt.
 * Detection layers: (1) known selectors  (2) generic "Stop" button search  (3) streaming-activity
 * fallback  (4) user-taught selectors. Every send is verified and retried.
 */
(() => {
  if (window.__apLoaded) return;
  window.__apLoaded = true;

  const HOST = location.hostname;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const now = () => Date.now();

  // ------------------------------------------------------------------ site adapters
  const ADAPTERS = [
    {
      id: "chatgpt", name: "ChatGPT", match: /(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$/,
      stop: ['#composer-submit-button[data-testid="stop-button"]', 'button[data-testid="stop-button"]', 'button[aria-label="Stop streaming"]', 'button[aria-label="Stop generating"]'],
      input: ["#prompt-textarea", 'div.ProseMirror[contenteditable="true"]', 'textarea[name="prompt-textarea"]'],
      send: ['#composer-submit-button[data-testid="send-button"]', 'button[data-testid="send-button"]', 'button[aria-label="Send prompt"]'],
      assistant: ['[data-message-author-role="assistant"]']
    },
    {
      id: "claude", name: "Claude", match: /(^|\.)claude\.ai$/,
      stop: ['button[aria-label="Stop response"]', 'button[aria-label="Stop Response"]'],
      input: ['div[contenteditable="true"].ProseMirror', 'div[contenteditable="true"][role="textbox"]'],
      send: ['button[aria-label="Send message"]', 'button[aria-label="Send Message"]'],
      assistant: [".font-claude-response", ".font-claude-message"]
    },
    {
      id: "gemini", name: "Gemini", match: /(^|\.)gemini\.google\.com$/,
      stop: ['button[aria-label*="Stop"]', "button.stop"],
      input: ["rich-textarea .ql-editor", 'div.ql-editor[contenteditable="true"]'],
      send: ['button[aria-label*="Send"]', "button.send-button"],
      assistant: ["message-content", ".model-response-text"]
    }
  ];
  const BASE = ADAPTERS.find((a) => a.match.test(HOST)) || { id: "generic", name: HOST, stop: [], input: [], send: [], assistant: [] };
  let learned = { stop: [], send: [], input: [] };
  const sels = (kind) => [].concat(learned[kind] || [], BASE[kind]);

  // ------------------------------------------------------------------ state
  const DEFAULT_CFG = { prompts: "@work", mode: "cycle", maxRounds: 10, delaySec: 5, kickstart: false, stopOnError: true, stopPhrase: "" };
  let cfg = Object.assign({}, DEFAULT_CFG);
  let run = { enabled: false, rounds: 0, index: 0, lastError: "" };
  let tabId = null, alive = true;
  let phase = "idle";            // idle | busy | countdown | sending
  let busySeen = false, idleSince = 0, sending = false, lastSendAt = 0, statusText = "off", stopSeen = false;
  let countdownJitter = 0, activeUntil = 0, lastBurstAt = 0, sig = "none", tickerKind = "none", stopReason = "", lastTyped = "", heldSince = 0;
  const LOG = [];
  const muts = [];
  const net = { streams: {}, seen: false, lastEnd: 0, lastUrl: "", ws: 0, started: 0 };
  const NET_STALE = 60000;

  const log = (m) => {
    const d = new Date(), t = d.toTimeString().slice(0, 8);
    LOG.push(t + "  " + m); if (LOG.length > 80) LOG.shift();
    try { console.debug("[AutoPrompt]", m); } catch (e) {}
  };

  // ------------------------------------------------------------------ chrome helpers
  function extOk() { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } }
  const store = {
    get: (keys) => new Promise((res) => { try { chrome.storage.local.get(keys, (d) => res(d || {})); } catch (e) { res({}); } }),
    set: (o) => new Promise((res) => { try { chrome.storage.local.set(o, () => res()); } catch (e) { res(); } })
  };
  const k = (p) => p + "_" + tabId;
  const saveRun = () => store.set({ [k("run")]: run });

  // ------------------------------------------------------------------ DOM finders
  const isOurs = (el) => !!(el && el.closest && el.closest("[data-ap-ui]"));
  const visible = (el) => !!(el && el.getClientRects && el.getClientRects().length);
  function qAll(list, needVisible) {
    for (const s of list) {
      let nodes; try { nodes = document.querySelectorAll(s); } catch (e) { continue; }
      for (const el of nodes) if (!isOurs(el) && (!needVisible || visible(el))) return { el, sel: s };
    }
    return null;
  }

  // label-free stop detection: the composer's compact button whose icon is a plain square (<rect> only, no arrow/mic paths)
  function composerRegion() {
    const inp = getInput(); if (!inp) return null;
    let n = inp.parentElement, best = null;
    for (let i = 0; i < 8 && n && n !== document.body; i++, n = n.parentElement) {
      const r = n.getBoundingClientRect(); if (r.height > 320) break;
      if (n.querySelectorAll("button,[role='button']").length) best = n;
    }
    return best;
  }
  function iconStop() {
    const reg = composerRegion(); if (!reg) return null;
    for (const b of reg.querySelectorAll("button,[role='button']")) {
      if (isOurs(b) || !visible(b)) continue;
      const r = b.getBoundingClientRect();
      if (r.width < 22 || r.width > 64 || Math.abs(r.width - r.height) > 8) continue;
      const svg = b.querySelector("svg"); if (!svg) continue;
      if (svg.querySelector("rect") && !svg.querySelector("path,polygon,polyline,line,circle,ellipse")) return b;
    }
    return null;
  }
  const STOP_BAD = /(voice|record|dictat|listen|share|camera|speak|read aloud|audio|screen|present)/i;
  function stopInfo() {
    for (const s of learned.stop) { const r = qAll([s], false); if (r) return { el: r.el, by: "learned" }; }
    const r = qAll(BASE.stop, false); if (r) return { el: r.el, by: "selector" };
    // generic: any button whose label says "stop"
    const nodes = document.querySelectorAll('button, [role="button"]');
    const lim = Math.min(nodes.length, 600);
    for (let i = 0; i < lim; i++) {
      const el = nodes[i]; if (isOurs(el)) continue;
      const label = (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "") + " " + (el.getAttribute("data-testid") || "");
      const txt = (el.textContent || "").trim();
      const hay = label + " " + (txt.length < 30 ? txt : "");
      if (/\bstop\b/i.test(hay) && !STOP_BAD.test(hay) && visible(el)) return { el, by: "heuristic" };
    }
    const ic = iconStop(); if (ic) return { el: ic, by: "icon" };
    return null;
  }
  const getInput = () => {
    const r = qAll(sels("input"), true); if (r) return r.el;
    const c = Array.from(document.querySelectorAll('div.ProseMirror[contenteditable="true"], [contenteditable="true"], [role="textbox"], textarea')).filter((e) => !isOurs(e) && visible(e) && e.getBoundingClientRect().width > 100);
    c.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return c[0] || null;
  };
  function getSend(input) {
    const r = qAll(sels("send"), true); if (r && !isStopBtn(r.el)) return r.el;
    const form = input && input.closest && input.closest("form");
    if (form) { const b = form.querySelector('button[type="submit"]'); if (b && !isStopBtn(b)) return b; }
    const all = document.querySelectorAll("button[aria-label], button[data-testid]");
    for (const b of all) {
      if (isOurs(b) || !visible(b)) continue;
      const l = (b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-testid") || "");
      if (/send|submit/i.test(l) && !/stop/i.test(l)) return b;
    }
    return null;
  }
  const isStopBtn = (b) => /stop/i.test((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-testid") || ""));
  const btnEnabled = (b) => b && !b.disabled && b.getAttribute("aria-disabled") !== "true";
  function composerText(el) {
    if (!el) return "";
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return (el.value || "").trim();
    return (el.innerText || el.textContent || "").replace(/\u200b/g, "").trim();
  }
  function lastReplyText() {
    const list = BASE.assistant.length ? BASE.assistant : [];
    for (const s of list) {
      const all = document.querySelectorAll(s);
      if (all.length) return (all[all.length - 1].innerText || "");
    }
    const m = document.querySelector("main") || document.body;
    return (m.innerText || "").slice(-4000);
  }


  // ------------------------------------------------------------------ network layer (from inject.js, label-independent)
  document.addEventListener("__ap_net", (e) => {
    let d; try { d = JSON.parse(e.detail); } catch (_) { return; }
    const t = now();
    if (d.phase === "start") { net.streams[d.id] = { url: d.url, start: t, last: t }; net.seen = true; net.started++; net.lastUrl = d.url; log("network: reply stream started " + (d.url || "").slice(0, 60)); }
    else if (d.phase === "chunk") { const s = net.streams[d.id]; if (s) s.last = t; }
    else if (d.phase === "end") { if (net.streams[d.id]) log("network: reply stream ended"); delete net.streams[d.id]; net.lastEnd = t; }
    else if (d.phase === "ws") { net.ws++; }
    if (tabId !== null && run.enabled) scheduleStep();
  });
  const netActive = () => Object.keys(net.streams).filter((id) => now() - net.streams[id].last < NET_STALE);

  // ------------------------------------------------------------------ "is the AI responding?"
  function isGenerating() {
    const s = stopInfo();
    if (s) { stopSeen = true; sig = "stop-button (" + s.by + ")"; return true; }
    if (netActive().length) { sig = "network stream"; return true; }
    if (!stopSeen && !net.seen && now() < activeUntil) { sig = "streaming activity"; return true; }
    sig = (stopSeen || net.seen) ? "idle" : "idle (no signal yet)";
    return false;
  }
  // streaming activity: >=4 text/DOM changes in 1.5s outside composer/sidebar
  const mo = new MutationObserver((list) => {
    let n = 0;
    for (let i = 0; i < list.length && i < 25; i++) {
      const m = list[i]; const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!el || (el.closest && el.closest('[data-ap-ui],nav,aside,[contenteditable="true"],textarea,header'))) continue;
      n++;
    }
    if (n) {
      const t = now(); for (let i = 0; i < n; i++) muts.push(t);
      while (muts.length && t - muts[0] > 1500) muts.shift();
      if (muts.length >= 4) { activeUntil = t + 3000; lastBurstAt = t; }
    }
    if (cfgReady() && run.enabled) scheduleStep();
  });
  let stepQueued = false;
  function scheduleStep() { if (stepQueued) return; stepQueued = true; setTimeout(() => { stepQueued = false; step(); }, 250); }
  const cfgReady = () => tabId !== null;

  // ------------------------------------------------------------------ typing + sending
  function setText(el, text) {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set;
      setter.call(el, text); el.dispatchEvent(new Event("input", { bubbles: true })); return;
    }
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, text);
  }
  const typed = (el, text) => composerText(el).includes(text.split("\n")[0].trim().slice(0, 20));
  async function ensureTyped(el, text) {
    setText(el, text); await sleep(250);
    if (typed(el, text)) return true;
    const dt = new DataTransfer(); dt.setData("text/plain", text);
    el.focus(); el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); await sleep(250);
    if (typed(el, text)) return true;
    el.focus(); document.execCommand("selectAll", false, null); document.execCommand("delete", false, null);
    el.textContent = text; el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text })); await sleep(250);
    return typed(el, text);
  }
  async function waitFor(fn, ms, step) { const end = now() + ms; while (now() < end) { if (fn()) return true; await sleep(step || 150); } return fn(); }

  async function typeAndSend(text) {
    const input = getInput();
    if (!input) { run.lastError = "composer not found"; log("ERROR composer (text box) not found. Use Teach > Input box"); return false; }
    if (!(await ensureTyped(input, text))) { run.lastError = "could not type into composer"; log("ERROR could not type into the composer"); return false; }
    log("typed " + text.length + " chars");
    for (let attempt = 1; attempt <= 3; attempt++) {
      let btn = null;
      const okBtn = await waitFor(() => { btn = getSend(input); return btnEnabled(btn); }, 12000, 250);
      if (okBtn) { btn.click(); log("clicked send (attempt " + attempt + ")"); }
      else {
        const ev = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
        input.focus(); input.dispatchEvent(new KeyboardEvent("keydown", ev)); input.dispatchEvent(new KeyboardEvent("keypress", ev)); input.dispatchEvent(new KeyboardEvent("keyup", ev));
        log("send button not clickable, pressed Enter (attempt " + attempt + ")");
      }
      const clickAt = now();
      // only evidence that happened AFTER the click counts (the previous reply's tail must not fake a success)
      const gone = await waitFor(() => composerText(getInput()) === "" || !!stopInfo() || lastBurstAt > clickAt, 5000, 150);
      if (gone) { lastSendAt = now(); return true; }
      log("send not confirmed, retrying");
    }
    run.lastError = "send could not be confirmed"; log("ERROR send could not be confirmed after 3 tries");
    return false;
  }

  // ------------------------------------------------------------------ prompts
  const promptList = () => String(cfg.prompts || "").split(/^\s*---\s*$/m).map((s) => s.trim()).filter(Boolean);
  function pickPrompt() {
    const l = promptList(); if (!l.length) return null;
    if (cfg.mode === "sequence") return run.index < l.length ? l[run.index] : null;
    if (cfg.mode === "repeatlast") return l[Math.min(run.index, l.length - 1)];
    return l[run.index % l.length];
  }

  // ------------------------------------------------------------------ guards
  const ERR_RE = /(usage limit|rate limit|too many requests|reached (your|the|our) (message |usage |daily )?limit|try again later|something went wrong|network error|unusual activity|you.?ve hit)/i;
  function errorBanner() {
    for (const el of document.querySelectorAll('[role="alert"], [data-testid*="toast" i], [class*="toast" i]')) {
      if (isOurs(el)) continue; const t = (el.innerText || "").slice(0, 300); if (ERR_RE.test(t)) return t.trim().slice(0, 120);
    }
    const r = lastReplyText(); if (r.length < 350 && ERR_RE.test(r)) return r.trim().slice(0, 120);
    return "";
  }
  
  function stopRun(reason, isError) {
    run.enabled = false; run.lastError = isError ? reason : ""; saveRun(); phase = "idle"; stopReason = reason;
    log("STOPPED: " + reason); setStatus(reason); badge();
  }

  // ------------------------------------------------------------------ main state machine
  function step() {
    if (!alive || tabId === null) return;
    if (!extOk()) { shutdown(); return; }
    const busy = isGenerating();
    if (!run.enabled) { phase = "idle"; setStatus(stopReason || "paused"); return; }
    if (sending) return;
    if (busy) {
      if (phase !== "busy") log("AI is responding via " + sig);
      phase = "busy"; busySeen = true; idleSince = 0; setStatus("AI is responding…"); return;
    }
    if (phase === "busy") { phase = "countdown"; idleSince = now(); countdownJitter = Math.random() * 1200; log("AI finished, waiting " + cfg.delaySec + "s"); }
    if (!busySeen) {
      setStatus(lastSendAt && now() - lastSendAt > 45000 ? "no reply detected 45s after send (see log)" : "armed, waiting for the AI to reply");
      return;
    }
    if (phase !== "countdown") { phase = "countdown"; idleSince = now(); countdownJitter = Math.random() * 1200; }
    const left = cfg.delaySec * 1000 + countdownJitter - (now() - idleSince);
    if (left > 0) { setStatus(heldSince ? "your draft is in the message box, waiting (send or clear it)" : "reply done, sending in " + Math.ceil(left / 1000) + "s"); return; }
    fire(false);
  }

  async function fire(manual) {
    if (sending) return; sending = true; phase = "sending";
    try {
      if (!manual) {
        if (run.rounds >= cfg.maxRounds) { stopRun("max rounds reached (" + cfg.maxRounds + ")"); return; }
        if (cfg.stopPhrase && lastReplyText().toLowerCase().includes(cfg.stopPhrase.toLowerCase())) { stopRun('stop phrase "' + cfg.stopPhrase + '" found'); return; }
        if (cfg.stopOnError) { const e = errorBanner(); if (e) { stopRun("site error/limit: " + e, true); return; } }
      }
      // Protect user-entered drafts for both automatic and manual sends. Never overwrite text
      // that was not typed by this extension; ask the user to send or clear it first.
      const inp = getInput(), cur = inp ? composerText(inp) : "";
      const foreign = cur && !(lastTyped && cur.includes(lastTyped.split("\n")[0].trim().slice(0, 20)));
      if (foreign) {
        if (!heldSince) { heldSince = now(); log("your draft is in the message box, holding off"); }
        setStatus("your draft is in the message box, waiting (send or clear it)");
        phase = "countdown";
        idleSince = now() - cfg.delaySec * 1000 - countdownJitter;
        return;
      }
      heldSince = 0;
      const text = pickPrompt();
      if (!text) { stopRun(promptList().length ? "sequence finished" : "no prompt set", !promptList().length); return; }
      if (isGenerating()) { phase = "busy"; return; }
      setStatus("sending…");
      lastTyped = text;
      const ok = await typeAndSend(text);
      if (!ok) { stopRun(run.lastError || "send failed", true); return; }
      if (!manual) { run.rounds++; run.index++; run.lastError = ""; saveRun(); }
      busySeen = false; phase = "idle"; log("sent round " + run.rounds + "/" + cfg.maxRounds + ": " + text.slice(0, 40));
      setStatus("sent, waiting for the AI to reply"); badge();
    } catch (e) { log("EXCEPTION " + (e && e.message)); stopRun("internal error: " + (e && e.message), true); }
    finally { sending = false; if (phase === "sending") phase = "idle"; }
  }

  // ------------------------------------------------------------------ pill + badge
  const pill = document.createElement("div");
  pill.setAttribute("data-ap-ui", "1");
  pill.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:2147483647;font:12px/1.3 system-ui,sans-serif;background:#111;color:#eee;border:1px solid #444;border-radius:999px;padding:6px 12px;display:none;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.4);max-width:70vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
  pill.title = "AutoPrompt: click to pause/resume";
  pill.onclick = () => toggle();
  document.documentElement.appendChild(pill);
  function setStatus(t) { statusText = t; renderPill(); }
  function renderPill() {
    if (!run.enabled && !run.rounds && !run.lastError) { pill.style.display = "none"; return; }
    pill.style.display = "block";
    pill.textContent = (run.enabled ? "🟢 " : run.lastError ? "🔴 " : "⏸ ") + "AutoPrompt " + run.rounds + "/" + cfg.maxRounds + " · " + statusText;
  }
  function badge() {
    if (!extOk()) return;
    const text = run.enabled ? String(run.rounds) : (run.lastError ? "!" : "");
    try { chrome.runtime.sendMessage({ type: "badge", running: run.enabled, text, color: run.lastError ? "#a04040" : "#1f7a4d" }, () => void chrome.runtime.lastError); } catch (e) {}
  }

  // ------------------------------------------------------------------ control
  function start(kick) {
    run.enabled = true; run.lastError = ""; stopReason = ""; heldSince = 0; busySeen = isGenerating(); phase = busySeen ? "busy" : "idle"; saveRun();
    log("STARTED" + (busySeen ? " (AI is mid-reply)" : ""));
    if (kick && !busySeen) { busySeen = true; phase = "countdown"; idleSince = now() - cfg.delaySec * 1000 - 5000; countdownJitter = 0; log("kickstart: sending first prompt now"); }
    setStatus(busySeen ? "armed" : "armed, waiting for the AI to reply"); badge(); step();
  }
  function pause() { run.enabled = false; stopReason = ""; saveRun(); phase = "idle"; log("PAUSED"); setStatus("paused"); badge(); }
  function toggle() { run.enabled ? pause() : start(false); }
  function shutdown() { alive = false; pill.style.display = "block"; pill.textContent = "AutoPrompt: extension was reloaded, refresh this tab"; log("extension context lost"); }

  // ------------------------------------------------------------------ teach mode
  function cssFor(el) {
    const attrs = ["data-testid", "aria-label", "name", "title", "data-test-id"];
    let base = el.id ? "#" + CSS.escape(el.id) : el.tagName.toLowerCase();
    let s = base;
    for (const a of attrs) { const v = el.getAttribute(a); if (v) s += "[" + a + '="' + v.replace(/"/g, '\\"') + '"]'; }
    try { if (document.querySelectorAll(s).length === 1) return s; } catch (e) {}
    const parts = []; let n = el;
    while (n && n.nodeType === 1 && parts.length < 5) {
      if (n.id) { parts.unshift("#" + CSS.escape(n.id)); break; }
      const sib = n.parentElement ? Array.from(n.parentElement.children).filter((c) => c.tagName === n.tagName) : [n];
      parts.unshift(n.tagName.toLowerCase() + (sib.length > 1 ? ":nth-of-type(" + (sib.indexOf(n) + 1) + ")" : ""));
      n = n.parentElement;
    }
    return parts.join(" > ");
  }
  let picking = null;
  function startPick(kind) {
    if (picking) return;
    const box = document.createElement("div"); box.setAttribute("data-ap-ui", "1");
    box.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #ff9800;background:#ff980033;border-radius:4px;display:none";
    const tip = document.createElement("div"); tip.setAttribute("data-ap-ui", "1");
    tip.style.cssText = "position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#ff9800;color:#000;font:13px system-ui;padding:8px 14px;border-radius:8px";
    tip.textContent = "Teach mode: click the " + ({ stop: "STOP button (while the AI is replying)", send: "SEND button", input: "message INPUT box" }[kind]) + ". Esc = cancel";
    document.documentElement.append(box, tip);
    const target = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY); return el && !isOurs(el) ? (el.closest('button,[role="button"],a,textarea,[contenteditable="true"]') || el) : null; };
    const move = (e) => { const el = target(e); if (!el) return; const r = el.getBoundingClientRect(); Object.assign(box.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" }); };
    const block = (e) => { if (e.type === "click") { const el = target(e); if (el) done(el); } e.preventDefault(); e.stopImmediatePropagation(); };
    const key = (e) => { if (e.key === "Escape") cleanup(); };
    const evs = ["mousedown", "mouseup", "pointerdown", "pointerup", "click"];
    function cleanup() { evs.forEach((n) => window.removeEventListener(n, block, true)); window.removeEventListener("mousemove", move, true); window.removeEventListener("keydown", key, true); box.remove(); tip.remove(); picking = null; }
    async function done(el) {
      const sel = cssFor(el); cleanup();
      learned[kind] = [sel].concat((learned[kind] || []).filter((x) => x !== sel));
      await store.set({ ["learned_" + HOST]: learned });
      log("TAUGHT " + kind + " = " + sel); setStatus("learned " + kind + " selector");
    }
    evs.forEach((n) => window.addEventListener(n, block, true)); window.addEventListener("mousemove", move, true); window.addEventListener("keydown", key, true);
    picking = cleanup; log("teach mode for " + kind);
  }


  // ------------------------------------------------------------------ debug report (copy/paste to developer)
  const ds = (el) => {
    if (!el) return "(none)";
    const a = (n) => el.getAttribute(n);
    return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".") : "") +
      " | aria-label=" + JSON.stringify(a("aria-label")) + " | testid=" + JSON.stringify(a("data-testid")) + " | title=" + JSON.stringify(a("title")) +
      " | text=" + JSON.stringify((el.textContent || "").trim().slice(0, 30)) + (el.disabled ? " | DISABLED" : "");
  };
  function debugReport() {
    const L = []; const inp = getInput(), snd = getSend(inp), st = stopInfo();
    L.push("AutoPrompt debug report v2.1 | " + new Date().toISOString());
    L.push("host=" + HOST + " adapter=" + BASE.id + " ticker=" + tickerKind + " ua=" + navigator.userAgent.slice(0, 90));
    L.push("state: enabled=" + run.enabled + " phase=" + phase + " rounds=" + run.rounds + " status=" + statusText + " error=" + run.lastError);
    L.push("generating=" + isGenerating() + " by=" + sig + " stopSeen=" + stopSeen + " activityNow=" + (now() < activeUntil));
    L.push("network: seen=" + net.seen + " started=" + net.started + " activeStreams=" + netActive().length + " ws=" + net.ws + " lastUrl=" + net.lastUrl);
    L.push("composer: " + ds(inp) + " | textLen=" + composerText(inp).length);
    L.push("send: " + ds(snd) + (snd ? " enabled=" + btnEnabled(snd) : ""));
    L.push("stop: " + (st ? st.by + " -> " + ds(st.el) : "(none)"));
    const seen = new Set(); const rows = [];
    const add = (el) => { if (el && !seen.has(el) && !isOurs(el) && rows.length < 22) { seen.add(el); rows.push("  " + ds(el)); } };
    if (inp) { let n = inp; for (let i = 0; i < 7 && n; i++, n = n.parentElement) { if (n.querySelectorAll && n.querySelectorAll("button").length >= 2) { n.querySelectorAll("button,[role=button]").forEach(add); break; } } }
    document.querySelectorAll("button,[role=button]").forEach((b) => { if (visible(b) && b.getBoundingClientRect().top > innerHeight * 0.65) add(b); });
    L.push("buttons near composer / bottom of page:"); L.push(rows.join("\n") || "  (none)");
    const sus = []; document.querySelectorAll("button,[role=button],[aria-label]").forEach((b) => { if (!isOurs(b) && /stop|cancel|interrupt|pause/i.test((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("data-testid") || "") + " " + (b.getAttribute("title") || ""))) sus.push("  " + ds(b)); });
    L.push("elements labelled stop/cancel/interrupt/pause: " + (sus.length ? "\n" + sus.slice(0, 10).join("\n") : "none"));
    const reg = composerRegion();
    L.push("composer region markup: " + (reg ? reg.outerHTML.replace(/\s+/g, " ").slice(0, 3500) : "(not found)"));
    const sp = []; document.querySelectorAll("nav [class*='spin' i], nav [role='progressbar'], nav [aria-busy='true'], aside [class*='spin' i]").forEach((e) => { if (sp.length < 3) sp.push("  " + e.outerHTML.replace(/\s+/g, " ").slice(0, 260)); });
    L.push("sidebar spinners: " + (sp.length ? "\n" + sp.join("\n") : "none"));
    L.push("--- log ---"); L.push(LOG.slice(-40).join("\n"));
    return L.join("\n");
  }

  // ------------------------------------------------------------------ messages from popup/background
  function info() {
    const s = stopInfo(), inp = getInput(), snd = getSend(inp);
    return {
      site: BASE.name, adapter: BASE.id, enabled: run.enabled, rounds: run.rounds, maxRounds: cfg.maxRounds, status: statusText, phase,
      error: run.lastError, ticker: tickerKind, learned,
      signals: { net: { seen: net.seen, active: netActive().length, started: net.started, ws: net.ws, lastUrl: net.lastUrl }, stopButton: s ? s.by : "none", stopEverSeen: stopSeen, activity: now() < activeUntil, composer: !!inp, sendButton: snd ? (btnEnabled(snd) ? "found, enabled" : "found, disabled") : "none", generating: isGenerating(), by: sig },
      log: LOG.slice(-40)
    };
  }
  try {
    chrome.runtime.onMessage.addListener((m, _s, reply) => {
      if (!m) return;
      if (m.type === "info") { reply(info()); return; }
      if (m.type === "report") { reply({ text: debugReport() }); return; }
      if (m.type === "start") { start(!!m.kick); reply({ ok: true }); return; }
      if (m.type === "pause") { pause(); reply({ ok: true }); return; }
      if (m.type === "toggle") { toggle(); reply({ ok: true }); return; }
      if (m.type === "tick") { step(); return; }
      if (m.type === "reset") { run.rounds = 0; run.index = 0; run.lastError = ""; saveRun(); renderPill(); badge(); reply({ ok: true }); return; }
      if (m.type === "sendNow") { fire(true); reply({ ok: true }); return; }
      if (m.type === "teach") { startPick(m.kind); reply({ ok: true }); return; }
      if (m.type === "forget") { learned = { stop: [], send: [], input: [] }; store.set({ ["learned_" + HOST]: learned }); log("cleared taught selectors"); reply({ ok: true }); return; }
    });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== "local" || tabId === null) return;
      if (ch[k("cfg")]) { cfg = Object.assign({}, DEFAULT_CFG, ch[k("cfg")].newValue || {}); renderPill(); }
      if (ch["learned_" + HOST] && ch["learned_" + HOST].newValue) learned = Object.assign({ stop: [], send: [], input: [] }, ch["learned_" + HOST].newValue);
    });
  } catch (e) {}

  // ------------------------------------------------------------------ tickers (resist background-tab throttling)
  function startTickers() {
    try {
      const blob = new Blob(["setInterval(function(){postMessage(1)},1000)"], { type: "text/javascript" });
      const w = new Worker(URL.createObjectURL(blob));
      w.onmessage = () => step(); w.onerror = () => { tickerKind = "interval"; };
      tickerKind = "worker";
    } catch (e) { tickerKind = "interval"; }
    setInterval(step, 1000);                                   // always on as a second source
    document.addEventListener("visibilitychange", step);
    window.addEventListener("focus", step);
    mo.observe(document.body, { childList: true, characterData: true, subtree: true });
  }

  // ------------------------------------------------------------------ boot
  (function boot() {
    try {
      chrome.runtime.sendMessage({ type: "getTabId" }, async (res) => {
        void chrome.runtime.lastError;
        if (!res || res.tabId == null) return;
        tabId = res.tabId;
        const d = await store.get([k("cfg"), k("run"), "learned_" + HOST, "lastCfg"]);
        cfg = Object.assign({}, DEFAULT_CFG, d.lastCfg || {}, d[k("cfg")] || {});
        if (d[k("run")]) run = Object.assign(run, d[k("run")]);
        if (d["learned_" + HOST]) learned = Object.assign({ stop: [], send: [], input: [] }, d["learned_" + HOST]);
        if (run.enabled) { busySeen = isGenerating(); phase = busySeen ? "busy" : "idle"; log("resumed after page load"); }
        startTickers(); renderPill(); badge();
        log("ready on " + BASE.name + ", ticker=" + tickerKind);
      });
    } catch (e) {}
  })();
})();
