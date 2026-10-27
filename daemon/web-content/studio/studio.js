/* GoXLR Studio — talks to the GoXLR Utility daemon over /api/websocket and /api/streamdeck */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const DEMO = new URLSearchParams(location.search).has("demo") || location.protocol === "file:";

  // ------------------------------------------------------------------ Names
  const CHANNELS = ["Mic", "LineIn", "Console", "System", "Game", "Chat", "Sample", "Music", "Headphones", "MicMonitor", "LineOut"];
  const CHANNEL_LABEL = {
    Mic: "Mic", LineIn: "Line In", Console: "Console", System: "Sistema", Game: "Gioco", Chat: "Chat",
    Sample: "Sample", Music: "Musica", Headphones: "Cuffie", MicMonitor: "Monitor mic", LineOut: "Line Out",
  };
  const INPUTS = ["Microphone", "Chat", "Music", "Game", "Console", "LineIn", "System", "Samples"];
  const INPUT_LABEL = { Microphone: "Mic", Chat: "Chat", Music: "Musica", Game: "Gioco", Console: "Console", LineIn: "Line In", System: "Sistema", Samples: "Sample" };
  const OUTPUTS = ["Headphones", "BroadcastMix", "LineOut", "ChatMic", "Sampler", "StreamMix2"];
  const OUTPUT_LABEL = { Headphones: "Cuffie", BroadcastMix: "Stream", LineOut: "Line Out", ChatMic: "Chat Mic", Sampler: "Sampler", StreamMix2: "Stream 2" };
  const FADERS = ["A", "B", "C", "D"];

  // ------------------------------------------------------------------ State
  let status = null;
  let serial = null;
  let socket = null;
  let nextId = 1;
  const pending = new Map();
  let sdState = null;

  // ------------------------------------------------------------------ Utils
  const toast = (() => {
    let timer;
    return (text, isError = false) => {
      const el = $("#toast");
      el.textContent = text;
      el.classList.toggle("error", isError);
      el.classList.add("show");
      clearTimeout(timer);
      timer = setTimeout(() => el.classList.remove("show"), 3200);
    };
  })();

  const store = {
    get(key, fallback) { try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ } },
  };

  function throttle(fn, wait) {
    let last = 0, timer = null, lastArgs;
    return (...args) => {
      lastArgs = args;
      const now = Date.now();
      if (now - last >= wait) { last = now; fn(...args); }
      else { clearTimeout(timer); timer = setTimeout(() => { last = Date.now(); fn(...lastArgs); }, wait - (now - last)); }
    };
  }

  const hex = (c) => "#" + String(c || "000000").replace("#", "").slice(0, 6).padStart(6, "0").toLowerCase();
  const raw = (c) => c.replace("#", "").toUpperCase();
  const pct = (v) => Math.round((v / 255) * 100);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const mixer = () => (status && serial ? status.mixers[serial] : null);

  // ------------------------------------------------------------------ JSON patch (RFC 6902, the subset the daemon emits)
  function decodePointer(path) { return path.split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~")); }
  function applyPatch(doc, ops) {
    for (const op of ops) {
      const parts = decodePointer(op.path);
      const key = parts.pop();
      let parent = doc;
      for (const p of parts) { if (parent == null) break; parent = parent[p]; }
      if (parent == null) continue;
      if (op.op === "add" || op.op === "replace") {
        if (Array.isArray(parent)) {
          if (key === "-") parent.push(op.value);
          else if (op.op === "add") parent.splice(Number(key), 0, op.value);
          else parent[Number(key)] = op.value;
        } else parent[key] = op.value;
      } else if (op.op === "remove") {
        if (Array.isArray(parent)) parent.splice(Number(key), 1); else delete parent[key];
      } else if (op.op === "move" || op.op === "copy") {
        const fromParts = decodePointer(op.from);
        let src = doc; for (const p of fromParts) src = src?.[p];
        if (op.op === "move") applyPatch(doc, [{ op: "remove", path: op.from }]);
        applyPatch(doc, [{ op: "add", path: op.path, value: structuredClone(src) }]);
      }
    }
  }

  // ------------------------------------------------------------------ Daemon connection
  function connect() {
    if (DEMO) { status = demoStatus(); onStatus(); return; }
    socket = new WebSocket(`ws://${location.host}/api/websocket`);
    socket.addEventListener("open", () => request("GetStatus").then((res) => { status = res.Status; onStatus(); }));
    socket.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.data && msg.data.Patch) {
        if (status) { applyPatch(status, msg.data.Patch); scheduleRender(); }
        return;
      }
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg.data); }
    });
    socket.addEventListener("close", () => {
      setDevice(false, "Utility non raggiungibile", "Nuovo tentativo tra 2 secondi");
      setTimeout(connect, 2000);
    });
  }

  function request(data) {
    if (DEMO) return Promise.resolve("Ok");
    return new Promise((resolve, reject) => {
      if (!socket || socket.readyState !== 1) return reject(new Error("Non connesso"));
      const id = nextId++;
      pending.set(id, (res) => (res && res.Error ? reject(new Error(res.Error)) : resolve(res)));
      socket.send(JSON.stringify({ id, data }));
    });
  }

  function command(cmd) {
    if (!serial) return Promise.reject(new Error("Nessun GoXLR collegato"));
    if (DEMO) { demoApply(cmd); scheduleRender(); return Promise.resolve(); }
    return request({ Command: [serial, cmd] }).catch((e) => { toast(e.message, true); throw e; });
  }

  // ------------------------------------------------------------------ Render
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  function onStatus() {
    const serials = Object.keys(status.mixers || {}).sort();
    if (!serials.includes(serial)) serial = serials[0] || null;
    buildFaders();
    buildChannels();
    buildRouting();
    buildLights();
    render();
  }

  function setDevice(on, name, meta) {
    $("#deviceDot").classList.toggle("on", on);
    $("#deviceName").textContent = name;
    $("#deviceMeta").textContent = meta;
  }

  function render() {
    const m = mixer();
    if (!status) return;
    if (!m) {
      setDevice(false, "Nessun GoXLR collegato", "Collega il GoXLR via USB");
    } else {
      const type = m.hardware.device_type === "Mini" ? "GoXLR Mini" : "GoXLR";
      setDevice(true, type, `Profilo: ${m.profile_name} · Mic: ${m.mic_profile_name}`);
    }
    renderQuickProfile();
    renderFaders();
    renderChannels();
    renderRouting();
    renderProfiles();
    renderLights();
    renderSerials();
  }

  // ---- Quick profile select
  function renderQuickProfile() {
    const sel = $("#quickProfile");
    const m = mixer();
    const list = (status.files?.profiles || []).slice().sort((a, b) => a.localeCompare(b));
    const sig = list.join("|");
    if (sel.dataset.sig !== sig) {
      sel.innerHTML = list.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
      sel.dataset.sig = sig;
    }
    if (m) sel.value = m.profile_name;
    sel.disabled = !m;
  }
  $("#quickProfile").addEventListener("change", (e) => loadProfile(e.target.value));

  function loadProfile(name) {
    command({ LoadProfile: [name, true] }).then(() => toast(`Profilo "${name}" caricato`));
  }

  // ---- Faders
  function buildFaders() {
    $("#faders").innerHTML = FADERS.map((f) => `
      <div class="fader glass" data-fader="${f}">
        <div class="fader-top">
          <div class="fader-letter">Fader ${f}</div>
          <div class="fader-name" data-name>—</div>
          <div class="fader-value" data-value>0%</div>
        </div>
        <div class="vslider" tabindex="0" role="slider" aria-valuemin="0" aria-valuemax="255" aria-label="Volume fader ${f}">
          <div class="fill"></div>
        </div>
        <button class="mute" type="button" data-mute>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5a3.5 3.5 0 0 1 0 5M18.5 7a7 7 0 0 1 0 10" data-waves/></svg>
          <span data-mute-label>Attivo</span>
        </button>
      </div>`).join("");

    $$(".fader").forEach((el) => {
      const f = el.dataset.fader;
      const slider = $(".vslider", el);
      const setVol = throttle((v) => {
        const m = mixer(); if (!m) return;
        command({ SetVolume: [m.fader_status[f].channel, v] }).catch(() => {});
      }, 50);
      const fromPointer = (ev) => {
        const r = slider.getBoundingClientRect();
        const v = Math.round(Math.min(1, Math.max(0, (r.bottom - ev.clientY) / r.height)) * 255);
        const m = mixer(); if (!m) return;
        m.levels.volumes[m.fader_status[f].channel] = v;
        renderFaders();
        renderChannels();
        setVol(v);
      };
      slider.addEventListener("pointerdown", (ev) => { slider.setPointerCapture(ev.pointerId); fromPointer(ev); });
      slider.addEventListener("pointermove", (ev) => { if (slider.hasPointerCapture(ev.pointerId)) fromPointer(ev); });
      slider.addEventListener("keydown", (ev) => {
        const m = mixer(); if (!m) return;
        const ch = m.fader_status[f].channel;
        const step = ev.shiftKey ? 25 : 5;
        let v = m.levels.volumes[ch];
        if (ev.key === "ArrowUp" || ev.key === "ArrowRight") v += step;
        else if (ev.key === "ArrowDown" || ev.key === "ArrowLeft") v -= step;
        else return;
        ev.preventDefault();
        v = Math.max(0, Math.min(255, v));
        m.levels.volumes[ch] = v;
        renderFaders(); renderChannels(); setVol(v);
      });
      $("[data-mute]", el).addEventListener("click", () => {
        const m = mixer(); if (!m) return;
        const muted = m.fader_status[f].mute_state !== "Unmuted";
        command({ SetFaderMuteState: [f, muted ? "Unmuted" : "MutedToX"] }).catch(() => {});
      });
    });
  }

  function renderFaders() {
    const m = mixer();
    $$(".fader").forEach((el) => {
      const f = el.dataset.fader;
      if (!m) { $("[data-name]", el).textContent = "—"; return; }
      const fs = m.fader_status[f];
      const vol = m.levels.volumes[fs.channel] ?? 0;
      $("[data-name]", el).textContent = CHANNEL_LABEL[fs.channel] || fs.channel;
      $("[data-value]", el).textContent = `${pct(vol)}%`;
      const slider = $(".vslider", el);
      slider.setAttribute("aria-valuenow", vol);
      $(".fill", slider).style.height = `calc(${(vol / 255) * 100}% - 12px)`;
      const light = m.lighting?.faders?.[f]?.colours;
      if (light) {
        slider.style.setProperty("--c-top", hex(light.colour_one));
        slider.style.setProperty("--c-bot", hex(light.colour_two));
      }
      const muted = fs.mute_state !== "Unmuted";
      const btn = $("[data-mute]", el);
      btn.classList.toggle("is-muted", muted);
      btn.setAttribute("aria-pressed", muted);
      $("[data-mute-label]", el).textContent = muted ? "Silenziato" : "Attivo";
      $("[data-waves]", el).style.display = muted ? "none" : "";
    });
  }

  // ---- Channels
  function buildChannels() {
    const m = mixer();
    const available = m ? CHANNELS.filter((c) => c in m.levels.volumes) : CHANNELS;
    $("#channels").innerHTML = available.map((c) => `
      <label class="channel" data-channel="${c}">
        <span>${CHANNEL_LABEL[c]}</span>
        <input type="range" min="0" max="255" step="1" aria-label="Volume ${CHANNEL_LABEL[c]}">
        <output>0%</output>
      </label>`).join("");
    $$(".channel").forEach((el) => {
      const c = el.dataset.channel;
      const input = $("input", el);
      const send = throttle((v) => command({ SetVolume: [c, v] }).catch(() => {}), 50);
      input.addEventListener("input", () => {
        const m = mixer(); if (!m) return;
        const v = Number(input.value);
        m.levels.volumes[c] = v;
        renderChannels(); renderFaders(); send(v);
      });
    });
  }

  function renderChannels() {
    const m = mixer(); if (!m) return;
    $$(".channel").forEach((el) => {
      const c = el.dataset.channel;
      const v = m.levels.volumes[c] ?? 0;
      const input = $("input", el);
      if (document.activeElement !== input) input.value = v;
      input.style.setProperty("--p", `${(v / 255) * 100}%`);
      $("output", el).textContent = `${pct(v)}%`;
    });
  }

  // ---- Routing
  function buildRouting() {
    const m = mixer();
    const outputs = OUTPUTS.filter((o) => !m || o in m.router.Microphone);
    $("#routing").innerHTML = `
      <thead><tr><th>Sorgente</th>${outputs.map((o) => `<th>${OUTPUT_LABEL[o]}</th>`).join("")}</tr></thead>
      <tbody>${INPUTS.map((i) => `
        <tr><td>${INPUT_LABEL[i]}</td>${outputs.map((o) => {
          const blocked = (i === "Chat" && o === "ChatMic") || (i === "Samples" && o === "Sampler");
          return `<td><button class="route" type="button" data-in="${i}" data-out="${o}" ${blocked ? "disabled" : ""}
            aria-label="${INPUT_LABEL[i]} verso ${OUTPUT_LABEL[o]}"></button></td>`;
        }).join("")}</tr>`).join("")}
      </tbody>`;
    $$("#routing .route").forEach((b) => b.addEventListener("click", () => {
      const m = mixer(); if (!m) return;
      const on = !m.router[b.dataset.in][b.dataset.out];
      command({ SetRouter: [b.dataset.in, b.dataset.out, on] }).catch(() => {});
    }));
  }

  function renderRouting() {
    const m = mixer(); if (!m) return;
    $$("#routing .route").forEach((b) => {
      const on = !!m.router[b.dataset.in]?.[b.dataset.out];
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on);
    });
  }

  // ---- Profiles
  function renderList(el, items, current, kind) {
    const sig = items.join("|") + "#" + current;
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    if (!items.length) { el.innerHTML = `<li class="muted">Nessun profilo trovato.</li>`; return; }
    el.innerHTML = items.map((p) => `
      <li class="${p === current ? "current" : ""}">
        <span class="name">${esc(p)}</span>
        ${p === current ? `<span class="tag">In uso</span>` : `<button class="btn" type="button" data-load="${esc(p)}">Carica</button>`}
      </li>`).join("");
    $$("[data-load]", el).forEach((b) => b.addEventListener("click", () => {
      const name = b.dataset.load;
      if (kind === "mic") command({ LoadMicProfile: [name, true] }).then(() => toast(`Profilo mic "${name}" caricato`));
      else loadProfile(name);
    }));
  }

  function renderProfiles() {
    const m = mixer();
    const sort = (a) => (a || []).slice().sort((x, y) => x.localeCompare(y));
    renderList($("#profileList"), sort(status.files?.profiles), m?.profile_name, "profile");
    renderList($("#micProfileList"), sort(status.files?.mic_profiles), m?.mic_profile_name, "mic");
  }
  $("#saveProfile").addEventListener("click", () => command({ SaveProfile: [] }).then(() => toast("Profilo salvato")));
  $("#saveMicProfile").addEventListener("click", () => command({ SaveMicProfile: [] }).then(() => toast("Profilo microfono salvato")));

  // ------------------------------------------------------------------ Stream Deck
  async function sdFetch(path, body) {
    if (DEMO) return demoStreamDeck(path, body);
    const res = await fetch(path, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text() || `Errore ${res.status}`);
    return res.json();
  }

  function renderStreamDeck() {
    const s = sdState; if (!s) return;
    const connected = s.status === "Connected";
    const searching = s.status === "Searching";
    $("#sdChipDot").className = "sd-dot" + (connected ? " on" : searching ? " wait" : "");
    $("#sdChipText").textContent = connected ? "Stream Deck collegato" : searching ? "Cerco Stream Deck…" : "Stream Deck spento";
    $("#sdVisual").className = "sd-visual" + (connected ? " connected" : searching ? " searching" : "");
    $("#sdTitle").textContent = connected ? "Stream Deck collegato" : searching ? "In attesa del plugin" : "Non collegato";
    $("#sdText").textContent = connected
      ? "I tasti GoXLR dello Stream Deck ora comandano questa Utility. Lo stato dei tasti si aggiorna da solo."
      : searching
        ? "Provo a collegarmi al plugin GoXLR. Apri il software Stream Deck se non è già aperto."
        : (s.last_error ? s.last_error : "Premi Cerca Stream Deck per collegarti al plugin ufficiale GoXLR.");
    $("#sdDisconnect").disabled = !connected;
    $("#sdProfileCount").textContent = s.profile_buttons;
    $("#sdRoutingCount").textContent = s.routing_buttons;
    $("#sdSince").textContent = s.connected_since || "—";
    $("#orbSearch").classList.toggle("is-searching", searching && !connected);

    const form = $("#sdForm");
    if (!form.contains(document.activeElement)) {
      $("#sdAuto").checked = s.settings.auto_connect;
      $("#sdHost").value = s.settings.host;
      $("#sdPort").value = s.settings.port;
    }
    const log = $("#sdLog");
    log.innerHTML = s.log.length
      ? s.log.map((line) => { const [t, ...rest] = line.split(" "); return `<li><time>${esc(t)}</time>${esc(rest.join(" "))}</li>`; }).join("")
      : `<li class="muted">Nessuna attività per ora.</li>`;
    renderSerials();
  }

  function renderSerials() {
    const sel = $("#sdSerial");
    const serials = Object.keys(status?.mixers || {}).sort();
    const sig = serials.join("|");
    if (sel.dataset.sig !== sig) {
      sel.innerHTML = `<option value="">Il primo GoXLR collegato</option>` +
        serials.map((s) => `<option value="${esc(s)}">${esc(status.mixers[s].hardware.device_type)} · ${esc(s)}</option>`).join("");
      sel.dataset.sig = sig;
    }
    if (sdState && document.activeElement !== sel) sel.value = sdState.settings.serial || "";
  }

  async function pollStreamDeck() {
    try { sdState = await sdFetch("/api/streamdeck"); renderStreamDeck(); }
    catch { $("#sdChipText").textContent = "Stream Deck non disponibile"; }
  }

  async function searchStreamDeck() {
    const buttons = [$("#sdSearch"), $("#orbSearch")];
    buttons.forEach((b) => (b.disabled = true));
    $("#orbSearch").classList.add("is-searching");
    $("#sdVisual").className = "sd-visual searching";
    $("#sdTitle").textContent = "Ricerca in corso…";
    try {
      const res = await sdFetch("/api/streamdeck/search", {});
      sdState = res.state;
      renderStreamDeck();
      toast(res.result.message, !res.result.found);
    } catch (e) {
      toast(e.message, true);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  $("#sdSearch").addEventListener("click", searchStreamDeck);
  $("#orbSearch").addEventListener("click", () => { showTab("streamdeck"); searchStreamDeck(); });
  $("#sdDisconnect").addEventListener("click", async () => {
    try { sdState = await sdFetch("/api/streamdeck/disconnect", {}); renderStreamDeck(); toast("Stream Deck disconnesso"); }
    catch (e) { toast(e.message, true); }
  });
  $("#sdForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const body = {
      host: $("#sdHost").value.trim() || "127.0.0.1",
      port: Number($("#sdPort").value) || 6805,
      auto_connect: $("#sdAuto").checked,
      serial: $("#sdSerial").value || null,
    };
    try { sdState = await sdFetch("/api/streamdeck/settings", body); renderStreamDeck(); toast("Impostazioni Stream Deck salvate"); }
    catch (e) { toast(e.message, true); }
  });

  // ------------------------------------------------------------------ Theme (this UI)
  const THEME_DEFAULT = { accent: "#ff4fa3", accent2: "#2f9fbf", bg: "#050608", text: "#eef1f4", glass: 7, blur: 28, glow: 70 };
  const PRESETS = [
    { name: "Magenta", accent: "#ff4fa3", accent2: "#2f9fbf", bg: "#050608", text: "#eef1f4" },
    { name: "Laguna", accent: "#3cc8e6", accent2: "#0f5d74", bg: "#03080b", text: "#e9f6f9" },
    { name: "Grafite", accent: "#d9dde3", accent2: "#5b6470", bg: "#060606", text: "#f2f2f2" },
    { name: "Ambra", accent: "#ffab3d", accent2: "#a3341f", bg: "#0a0604", text: "#fbf1e6" },
    { name: "Viola", accent: "#9b7bff", accent2: "#ff4fa3", bg: "#07050c", text: "#efeaff" },
    { name: "Menta", accent: "#3ee0a1", accent2: "#2a62d6", bg: "#040907", text: "#e8f8f1" },
  ];
  let theme = { ...THEME_DEFAULT, ...store.get("studio-theme", {}) };

  function applyTheme() {
    const r = document.documentElement.style;
    r.setProperty("--accent", theme.accent);
    r.setProperty("--accent-2", theme.accent2);
    r.setProperty("--bg", theme.bg);
    r.setProperty("--text", theme.text);
    r.setProperty("--glass-alpha", (theme.glass / 100).toFixed(3));
    r.setProperty("--blur", `${theme.blur}px`);
    r.setProperty("--glow", (theme.glow / 100).toFixed(2));
    $("#tAccent").value = theme.accent; $("#tAccent2").value = theme.accent2;
    $("#tBg").value = theme.bg; $("#tText").value = theme.text;
    $("#tGlass").value = theme.glass; $("#tBlur").value = theme.blur; $("#tGlow").value = theme.glow;
    $("#tGlassOut").textContent = `${theme.glass}%`;
    $("#tBlurOut").textContent = `${theme.blur}px`;
    $("#tGlowOut").textContent = `${theme.glow}%`;
    for (const id of ["tGlass", "tBlur", "tGlow"]) {
      const el = $("#" + id);
      el.style.setProperty("--p", `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
    }
    $$(".preset").forEach((p) => p.classList.toggle("is-active", p.dataset.accent === theme.accent && p.dataset.bg === theme.bg));
    store.set("studio-theme", theme);
  }

  $("#themePresets").innerHTML = PRESETS.map((p) => `
    <button class="preset" type="button" data-accent="${p.accent}" data-bg="${p.bg}">
      <i style="background: radial-gradient(circle at 30% 30%, ${p.accent}, ${p.accent2})"></i>${p.name}
    </button>`).join("");
  $$(".preset").forEach((b, i) => b.addEventListener("click", () => { theme = { ...theme, ...PRESETS[i] }; delete theme.name; applyTheme(); }));
  const bindTheme = (id, key, num = false) => $("#" + id).addEventListener("input", (e) => { theme[key] = num ? Number(e.target.value) : e.target.value; applyTheme(); });
  bindTheme("tAccent", "accent"); bindTheme("tAccent2", "accent2"); bindTheme("tBg", "bg"); bindTheme("tText", "text");
  bindTheme("tGlass", "glass", true); bindTheme("tBlur", "blur", true); bindTheme("tGlow", "glow", true);
  $("#themeReset").addEventListener("click", () => { theme = { ...THEME_DEFAULT }; applyTheme(); toast("Tema ripristinato"); });

  // ------------------------------------------------------------------ GoXLR lights
  function buildLights() {
    $("#faderLights").innerHTML = FADERS.map((f) => `
      <div class="fader-light" data-fader="${f}">
        <div class="bar"></div>
        <div class="pair">
          <input type="color" data-part="top" aria-label="Fader ${f} colore alto">
          <input type="color" data-part="bottom" aria-label="Fader ${f} colore basso">
        </div>
        <small>Fader ${f}</small>
      </div>`).join("");

    const sendFader = {};
    FADERS.forEach((f) => {
      sendFader[f] = throttle((top, bottom) => command({ SetFaderColours: [f, raw(top), raw(bottom)] }).catch(() => {}), 120);
    });
    const sendAll = throttle((top, bottom) => command({ SetAllFaderColours: [raw(top), raw(bottom)] }).catch(() => {}), 120);

    $$(".fader-light").forEach((el) => {
      const f = el.dataset.fader;
      $$("input", el).forEach((input) => input.addEventListener("input", () => {
        const top = $("[data-part=top]", el).value;
        const bottom = $("[data-part=bottom]", el).value;
        const m = mixer(); if (!m) return;
        const targets = $("#lLinkFaders").checked ? FADERS : [f];
        targets.forEach((t) => {
          const c = m.lighting.faders[t].colours;
          c.colour_one = raw(top); c.colour_two = raw(bottom);
        });
        renderLights(); renderFaders();
        if ($("#lLinkFaders").checked) sendAll(top, bottom); else sendFader[f](top, bottom);
      }));
    });
  }

  const sendGlobal = throttle((c) => command({ SetGlobalColour: [raw(c)] }).catch(() => {}), 150);
  const sendAccent = throttle((c) => command({ SetSimpleColour: ["Accent", raw(c)] }).catch(() => {}), 150);
  $("#lGlobal").addEventListener("input", (e) => sendGlobal(e.target.value));
  $("#lAccent").addEventListener("input", (e) => sendAccent(e.target.value));
  $("#lightsSync").addEventListener("click", () => {
    command({ SetAllFaderColours: [raw(theme.accent), raw(theme.accent2)] })
      .then(() => command({ SetSimpleColour: ["Accent", raw(theme.accent)] }))
      .then(() => toast("Colori del tema applicati al GoXLR")).catch(() => {});
  });

  function renderLights() {
    const m = mixer(); if (!m || !m.lighting) return;
    const active = document.activeElement;
    const g = m.lighting.simple?.Global?.colour_one;
    const a = m.lighting.simple?.Accent?.colour_one;
    if (g && active !== $("#lGlobal")) $("#lGlobal").value = hex(g);
    if (a && active !== $("#lAccent")) $("#lAccent").value = hex(a);
    $$(".fader-light").forEach((el) => {
      const c = m.lighting.faders?.[el.dataset.fader]?.colours; if (!c) return;
      const top = $("[data-part=top]", el), bottom = $("[data-part=bottom]", el);
      if (active !== top) top.value = hex(c.colour_one);
      if (active !== bottom) bottom.value = hex(c.colour_two);
      $(".bar", el).style.setProperty("--c-top", hex(c.colour_one));
      $(".bar", el).style.setProperty("--c-bot", hex(c.colour_two));
    });
  }

  // ------------------------------------------------------------------ Tabs
  function showTab(name) {
    $$(".rail-btn[data-tab]").forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on);
    });
    $$(".view").forEach((v) => v.classList.toggle("is-active", v.id === `view-${name}`));
    store.set("studio-tab", name);
    if (name === "streamdeck") pollStreamDeck();
  }
  $$(".rail-btn[data-tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $$("[data-tab-jump]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tabJump)));

  // ------------------------------------------------------------------ Demo data (preview without the daemon)
  function demoStatus() {
    const volumes = { Mic: 190, LineIn: 120, Console: 90, System: 160, Game: 200, Chat: 170, Sample: 140, Music: 110, Headphones: 210, MicMonitor: 60, LineOut: 230 };
    const router = {};
    INPUTS.forEach((i) => { router[i] = {}; OUTPUTS.slice(0, 5).forEach((o) => { router[i][o] = Math.random() > 0.45; }); });
    const fader = (channel, mute_state = "Unmuted") => ({ channel, mute_type: "All", scribble: null, mute_state });
    const colours = (a, b) => ({ style: "Gradient", colours: { colour_one: a, colour_two: b } });
    return {
      config: {},
      files: { profiles: ["Default", "Streaming", "Gaming notte", "Podcast", "Solo musica"], mic_profiles: ["DEFAULT", "SM7B Broadcast", "Voce calda"] },
      mixers: {
        S220202153DI7: {
          hardware: { device_type: "Full", serial_number: "S220202153DI7" },
          profile_name: "Streaming", mic_profile_name: "SM7B Broadcast",
          fader_status: { A: fader("Mic"), B: fader("Game"), C: fader("Chat", "MutedToX"), D: fader("Music") },
          levels: { volumes },
          router,
          lighting: {
            simple: { Global: { colour_one: "FF4FA3" }, Accent: { colour_one: "2F9FBF" } },
            faders: { A: colours("FF4FA3", "6A1B9A"), B: colours("2F9FBF", "0B3D4F"), C: colours("FFAB3D", "A3341F"), D: colours("3EE0A1", "2A62D6") },
          },
        },
      },
    };
  }
  function demoApply(cmd) {
    const m = mixer(); const [name, args] = Object.entries(cmd)[0];
    if (name === "LoadProfile") m.profile_name = args[0];
    if (name === "LoadMicProfile") m.mic_profile_name = args[0];
    if (name === "SetVolume") m.levels.volumes[args[0]] = args[1];
    if (name === "SetRouter") m.router[args[0]][args[1]] = args[2];
    if (name === "SetFaderMuteState") m.fader_status[args[0]].mute_state = args[1];
    if (name === "SetGlobalColour") m.lighting.simple.Global.colour_one = args[0];
    if (name === "SetSimpleColour") m.lighting.simple[args[0]].colour_one = args[1];
  }
  let demoSd = {
    status: "Searching", url: "ws://127.0.0.1:6805/?GOXLRApp", last_error: null, connected_since: null,
    profile_buttons: 0, routing_buttons: 0, active_serial: null,
    settings: { host: "127.0.0.1", port: 6805, auto_connect: true, serial: null }, log: [],
  };
  async function demoStreamDeck(path, body) {
    if (path.endsWith("/search")) {
      await new Promise((r) => setTimeout(r, 1200));
      demoSd = { ...demoSd, status: "Connected", connected_since: "14:32:08", profile_buttons: 4, routing_buttons: 6,
        log: ["14:32:09 Profilo caricato: Streaming", "14:32:08 Connesso al plugin GoXLR dello Stream Deck", "14:32:07 Ricerca Stream Deck su ws://127.0.0.1:6805/?GOXLRApp"] };
      return { result: { found: true, message: "Stream Deck trovato e collegato" }, state: demoSd };
    }
    if (path.endsWith("/disconnect")) { demoSd = { ...demoSd, status: "Disabled", profile_buttons: 0, routing_buttons: 0, connected_since: null }; return demoSd; }
    if (path.endsWith("/settings")) { demoSd = { ...demoSd, settings: body }; return demoSd; }
    return demoSd;
  }

  // ------------------------------------------------------------------ Classic UI
  // Open the classic interface in the default browser, so the app window keeps showing Studio.
  $(".rail-foot").addEventListener("click", async (ev) => {
    if (DEMO) return;
    ev.preventDefault();
    try {
      const res = await fetch("/api/studio/open-classic", { method: "POST" });
      if (!res.ok) throw new Error();
      toast("Interfaccia classica aperta nel browser");
    } catch {
      location.href = "/";
    }
  });

  // ------------------------------------------------------------------ Boot
  applyTheme();
  const params = new URLSearchParams(location.search);
  showTab(params.get("tab") || store.get("studio-tab", "mixer"));
  connect();
  pollStreamDeck();
  setInterval(pollStreamDeck, 2500);
})();
