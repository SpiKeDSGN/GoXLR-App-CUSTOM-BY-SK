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
  const OUTPUT_LABEL = { Headphones: "Cuffie", BroadcastMix: "Stream Mix", LineOut: "Line Out", ChatMic: "Chat Mic", Sampler: "Sampler", StreamMix2: "Stream Mix 2" };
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
        if (status) { applyPatch(status, msg.data.Patch); autoSave.onPatch(msg.data.Patch); scheduleRender(); }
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

  // Commands with a single value are 'newtype' variants for the daemon: { SetDeeser: 40 }, not
  // { SetDeeser: [40] }. Commands with 0 or 2+ values stay as arrays.
  function wire(cmd) {
    const [name, args] = Object.entries(cmd)[0];
    return Array.isArray(args) && args.length === 1 ? { [name]: args[0] } : cmd;
  }

  function command(cmd) {
    if (!serial) return Promise.reject(new Error("Nessun GoXLR collegato"));
    if (DEMO) { demoApply(cmd); scheduleRender(); return Promise.resolve(); }
    return request({ Command: [serial, wire(cmd)] }).catch((e) => { toast(e.message, true); throw e; });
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
    renderMic();
    renderSerials();
    renderCredits();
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
    autoSave.pause(3000);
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
  // Firmware that really has a second stream mix (Mini 1.3+, Full 1.5+). On older firmware the
  // daemon still reports a "StreamMix2" route, but it does nothing, so the column is hidden.
  function supportsMix2(m) {
    const v = m?.hardware?.versions?.firmware || [];
    const min = m?.hardware?.device_type === "Mini" ? [1, 3, 0, 0] : [1, 5, 0, 0];
    for (let i = 0; i < 4; i++) { const a = +v[i] || 0; if (a !== min[i]) return a > min[i]; }
    return true;
  }
  const INPUT_CHANNEL = { Microphone: "Mic", Samples: "Sample" };
  const STREAM_MUTES = { ToStream: ["BroadcastMix"], ToStream2: ["StreamMix2"], ToStreams: ["BroadcastMix", "StreamMix2"],
    ToVoiceChat: ["ChatMic"], ToPhones: ["Headphones"], ToLineOut: ["LineOut"] };
  // Which outputs a channel is currently cut from by a mute button (fader or cough), even though
  // the routing itself is still on — this is why "it is on but nothing reaches the stream".
  function mutedOutputs(m, input) {
    const ch = INPUT_CHANNEL[input] || input, out = new Set();
    const apply = (state, type) => {
      if (!state || state === "Unmuted") return;
      if (state === "MutedToAll" || type === "All") OUTPUTS.forEach((o) => out.add(o));
      else (STREAM_MUTES[type] || []).forEach((o) => out.add(o));
    };
    FADERS.forEach((f) => { const fs = m.fader_status?.[f]; if (fs && fs.channel === ch) apply(fs.mute_state, fs.mute_type); });
    if (ch === "Mic" && m.cough_button) apply(m.cough_button.state, m.cough_button.mute_type);
    return out;
  }
  const routePending = new Map();   // "in|out" -> wanted value, while the GoXLR confirms
  let routingSig = "";
  function buildRouting() {
    const m = mixer();
    const outputs = OUTPUTS.filter((o) => !m || (o in m.router.Microphone && (o !== "StreamMix2" || supportsMix2(m))));
    routingSig = outputs.join("|");
    $("#routing").innerHTML = `
      <thead><tr><th>Sorgente</th>${outputs.map((o) => `<th data-out="${o}">${OUTPUT_LABEL[o]}</th>`).join("")}<th class="all-col">Tutti</th></tr></thead>
      <tbody>${INPUTS.map((i) => `
        <tr><td>${INPUT_LABEL[i]}</td>${outputs.map((o) => {
          const blocked = (i === "Chat" && o === "ChatMic") || (i === "Samples" && o === "Sampler");
          return `<td><button class="route" type="button" data-in="${i}" data-out="${o}" ${blocked ? "disabled" : ""}
            aria-label="${INPUT_LABEL[i]} verso ${OUTPUT_LABEL[o]}"></button></td>`;
        }).join("")}<td class="all-col"><button class="route-all" type="button" data-in="${i}" title="Accendi o spegni ${INPUT_LABEL[i]} su tutte le uscite">⇄</button></td></tr>`).join("")}
      </tbody>
      <tfoot><tr><td></td>${outputs.map((o) => `<td><button class="col-all" type="button" data-out="${o}" title="Accendi o spegni tutte le sorgenti su ${OUTPUT_LABEL[o]}">tutte</button></td>`).join("")}<td></td></tr></tfoot>`;

    const setRoute = (i, o, on) => {
      const key = i + "|" + o;
      routePending.set(key, on);
      renderRouting();
      return command({ SetRouter: [i, o, on] })
        .catch(() => {})
        .finally(() => setTimeout(() => { routePending.delete(key); renderRouting(); }, 600));
    };
    const cellOn = (i, o) => { const k = i + "|" + o; return routePending.has(k) ? routePending.get(k) : !!mixer()?.router[i]?.[o]; };
    $$("#routing .route").forEach((b) => b.addEventListener("click", () => {
      if (!mixer()) return;
      setRoute(b.dataset.in, b.dataset.out, !cellOn(b.dataset.in, b.dataset.out));
    }));
    // Row / column shortcuts: if anything is off turn all on, otherwise turn all off
    const bulk = (cells) => {
      const usable = cells.filter((b) => !b.disabled);
      const target = usable.some((b) => !cellOn(b.dataset.in, b.dataset.out));
      usable.reduce((p, b) => p.then(() => cellOn(b.dataset.in, b.dataset.out) === target ? null : setRoute(b.dataset.in, b.dataset.out, target)), Promise.resolve());
    };
    $$("#routing .route-all").forEach((b) => b.addEventListener("click", () => bulk($$(`#routing .route[data-in="${b.dataset.in}"]`))));
    $$("#routing .col-all").forEach((b) => b.addEventListener("click", () => bulk($$(`#routing .route[data-out="${b.dataset.out}"]`))));
  }

  function renderRouting() {
    const m = mixer(); if (!m) return;
    const outputs = OUTPUTS.filter((o) => o in m.router.Microphone && (o !== "StreamMix2" || supportsMix2(m)));
    if (outputs.join("|") !== routingSig) buildRouting();
    const monitor = m.levels?.output_monitor || "Headphones";
    $$("#routing .route").forEach((b) => {
      const i = b.dataset.in, o = b.dataset.out, k = i + "|" + o;
      const on = routePending.has(k) ? routePending.get(k) : !!m.router[i]?.[o];
      const cut = on && mutedOutputs(m, i).has(o);
      const mirrored = o === "Headphones" && monitor !== "Headphones";
      b.classList.toggle("on", on);
      b.classList.toggle("pending", routePending.has(k));
      b.classList.toggle("cut", cut);
      b.classList.toggle("mirror", mirrored);
      b.setAttribute("aria-pressed", on);
      b.title = cut ? `${INPUT_LABEL[i]} è collegato a ${OUTPUT_LABEL[o]}, ma ora è mutato con il tasto mute: non si sente lì finché non lo riattivi`
        : mirrored ? `Le cuffie stanno ascoltando ${OUTPUT_LABEL[monitor] || monitor}: qui vedi e senti quel mix`
        : `${INPUT_LABEL[i]} → ${OUTPUT_LABEL[o]}: ${on ? "acceso" : "spento"}`;
    });
    const note = $("#routingNote");
    if (note) {
      const notes = [];
      if (monitor !== "Headphones") notes.push(`Le cuffie stanno ascoltando <b>${OUTPUT_LABEL[monitor] || monitor}</b>: la colonna Cuffie copia quella, per questo cliccarla non cambia ciò che senti.`);
      if (INPUTS.some((i) => [...mutedOutputs(m, i)].some((o) => m.router[i]?.[o]))) notes.push(`Le caselle a righe sono collegate ma mutate da un tasto mute in questo momento.`);
      note.innerHTML = notes.join("<br>");
      note.hidden = !notes.length;
    }
  }

  // ---- Profiles
  // kind: "profile" (device profile) or "mic" (mic profile)
  const PROF = {
    profile: { list: () => status.files?.profiles, current: (m) => m?.profile_name, path: "Profiles", label: "Profilo",
      load: (n) => ({ LoadProfile: [n, true] }), save: { SaveProfile: [] }, saveAs: (n) => ({ SaveProfileAs: [n] }),
      create: (n) => ({ NewProfile: [n] }), del: (n) => ({ DeleteProfile: [n] }) },
    mic: { list: () => status.files?.mic_profiles, current: (m) => m?.mic_profile_name, path: "MicProfiles", label: "Profilo microfono",
      load: (n) => ({ LoadMicProfile: [n, true] }), save: { SaveMicProfile: [] }, saveAs: (n) => ({ SaveMicProfileAs: [n] }),
      create: (n) => ({ NewMicProfile: [n] }), del: (n) => ({ DeleteMicProfile: [n] }) },
  };
  const sortNames = (a) => (a || []).slice().sort((x, y) => x.localeCompare(y));

  function renderList(el, items, current, kind) {
    const sig = items.join("|") + "#" + current;
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    if (!items.length) { el.innerHTML = `<li class="muted">Nessun profilo trovato.</li>`; return; }
    el.innerHTML = items.map((p) => `
      <li class="${p === current ? "current" : ""}">
        <span class="name">${esc(p)}</span>
        ${p === current ? `<span class="tag">In uso</span>`
          : `<button class="btn" type="button" data-load="${esc(p)}">Carica</button>
             <button class="btn ghost icon-del" type="button" data-del="${esc(p)}" title="Elimina" aria-label="Elimina ${esc(p)}">
               <svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg></button>`}
      </li>`).join("");
    $$("[data-load]", el).forEach((b) => b.addEventListener("click", () => {
      const name = b.dataset.load;
      if (kind === "mic") profCommand(PROF.mic.load(name)).then(() => toast(`Profilo mic "${name}" caricato`));
      else loadProfile(name);
    }));
    $$("[data-del]", el).forEach((b) => b.addEventListener("click", () => {
      const name = b.dataset.del;
      if (!b.classList.contains("armed")) {
        b.classList.add("armed"); b.title = "Premi di nuovo per eliminare";
        toast(`Premi di nuovo il cestino per eliminare "${name}"`);
        setTimeout(() => b.classList.remove("armed"), 3500);
        return;
      }
      command(PROF[kind].del(name)).then(() => toast(`"${name}" eliminato`)).catch(() => {});
    }));
  }

  function renderProfiles() {
    const m = mixer();
    renderList($("#profileList"), sortNames(status.files?.profiles), m?.profile_name, "profile");
    renderList($("#micProfileList"), sortNames(status.files?.mic_profiles), m?.mic_profile_name, "mic");
  }

  // Commands that switch or create a profile: the patches they cause must not trigger an auto-save
  function profCommand(cmd) { autoSave.pause(3000); return command(cmd); }

  $$("#view-profiles .panel[data-kind]").forEach((panel) => {
    const kind = panel.dataset.kind, P = PROF[kind];
    const form = $(".prof-name", panel), input = $("input", form);
    let pending = null;
    const ask = (mode, value, placeholder) => {
      pending = mode; form.hidden = false; input.value = value; input.placeholder = placeholder;
      input.focus(); input.select();
    };
    const close = () => { pending = null; form.hidden = true; };
    $$("[data-act]", panel).forEach((b) => b.addEventListener("click", () => {
      const m = mixer(); const cur = P.current(m) || "";
      switch (b.dataset.act) {
        case "save": autoSave.cancel(kind); command(P.save).then(() => { toast(`${P.label} "${cur}" salvato`); autoSave.saved(); }).catch(() => {}); break;
        case "new": ask("new", "", "Nome del nuovo profilo"); break;
        case "dup": ask("dup", `${cur} copia`, "Nome della copia"); break;
        case "rename": ask("rename", cur, "Nuovo nome"); break;
        case "cancel": close(); break;
        case "open": request({ Daemon: { OpenPath: P.path } }).catch((e) => toast(e.message, true)); break;
      }
    }));
    input.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = input.value.trim().replace(/[\\/:*?"<>|]/g, "");
      const cur = P.current(mixer()) || "";
      if (!name) return toast("Scrivi un nome", true);
      const exists = (P.list() || []).some((x) => x.toLowerCase() === name.toLowerCase());
      if (exists && !(pending === "rename" && name.toLowerCase() === cur.toLowerCase())) return toast(`Esiste già un profilo "${name}"`, true);
      try {
        if (pending === "new") { await profCommand(P.create(name)); toast(`${P.label} "${name}" creato e caricato`); }
        else if (pending === "dup") { await profCommand(P.saveAs(name)); toast(`Copia "${name}" creata (ora è quella in uso)`); }
        else if (pending === "rename") {
          if (name === cur) return close();
          await profCommand(P.saveAs(name));
          await command(P.del(cur)).catch(() => {});
          toast(`Rinominato in "${name}"`);
        }
        close();
      } catch (err) { /* command() already showed the error */ }
    });
  });

  // ---- Auto-save: the daemon only writes a profile to disk on "save", so without this every change
  // made here, on the GoXLR or from the Stream Deck was lost at the next profile load or restart.
  const autoSave = (() => {
    const IGNORE = /\/(hardware|profile_name|mic_profile_name|shutdown_commands|sleep_commands|wake_commands|settings|is_playing|is_recording|record_buffer|processing_state|playback_state|active_effects?_?state|firmware)/;
    const timers = {};
    let pausedUntil = 0;
    const box = () => $("#autoSave");
    const stateEl = () => $("#saveState");
    let enabled = store.get("studio-autosave", true) !== false;
    function setState(text, dirty) { const el = stateEl(); if (!el) return; el.textContent = text; el.classList.toggle("dirty", !!dirty); }
    function schedule(kind) {
      if (!enabled || !serial || Date.now() < pausedUntil) return;
      setState("Modifiche in salvataggio…", true);
      clearTimeout(timers[kind]);
      timers[kind] = setTimeout(() => {
        delete timers[kind];
        command(PROF[kind].save).then(() => saved()).catch(() => setState("Salvataggio non riuscito", true));
      }, 2000);
    }
    function saved() {
      if (Object.keys(timers).length) return;
      const t = new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
      setState(enabled ? `Tutto salvato · ${t}` : `Salvato alle ${t}`);
    }
    function onPatch(ops) {
      if (!serial) return;
      const base = `/mixers/${serial}/`;
      let prof = false, mic = false;
      for (const op of ops) {
        if (!op.path.startsWith(base) || IGNORE.test(op.path)) continue;
        if (op.path.startsWith(base + "mic_status")) mic = true; else prof = true;
      }
      if (prof) schedule("profile");
      if (mic) schedule("mic");
    }
    queueMicrotask(() => {
      const b = box(); if (!b) return;
      b.checked = enabled;
      setState(enabled ? "Tutto salvato" : "Salvataggio automatico spento: usa i pulsanti Salva");
      b.addEventListener("change", () => {
        enabled = b.checked; store.set("studio-autosave", enabled);
        setState(enabled ? "Salvataggio automatico attivo" : "Salvataggio automatico spento: usa i pulsanti Salva");
        toast(enabled ? "Salvataggio automatico attivo" : "Salvataggio automatico spento");
      });
    });
    return {
      onPatch, saved,
      pause(ms) { pausedUntil = Date.now() + ms; Object.keys(timers).forEach((k) => { clearTimeout(timers[k]); delete timers[k]; }); },
      cancel(kind) { clearTimeout(timers[kind]); delete timers[kind]; },
    };
  })();

  // ---- Credits
  function renderCredits() {
    const v = status?.config?.daemon_version;
    const el = $("#creditsVersion"); if (el && v) el.textContent = v;
  }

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
  const THEME_DEFAULT = { accent: "#9d10fd", accent2: "#fe890c", bg: "#0a060c", text: "#fbf3f6", glass: 7, blur: 28, glow: 75 };
  const PRESETS = [
    { name: "Leonida", accent: "#9d10fd", accent2: "#fe890c", bg: "#0a060c", text: "#fbf3f6" },
    { name: "Magenta", accent: "#ff4fa3", accent2: "#2f9fbf", bg: "#050608", text: "#eef1f4" },
    { name: "Laguna", accent: "#3cc8e6", accent2: "#0f5d74", bg: "#03080b", text: "#e9f6f9" },
    { name: "Grafite", accent: "#d9dde3", accent2: "#5b6470", bg: "#060606", text: "#f2f2f2" },
    { name: "Ambra", accent: "#ffab3d", accent2: "#a3341f", bg: "#0a0604", text: "#fbf1e6" },
    { name: "Viola", accent: "#9b7bff", accent2: "#ff4fa3", bg: "#07050c", text: "#efeaff" },
    { name: "Menta", accent: "#3ee0a1", accent2: "#2a62d6", bg: "#040907", text: "#e8f8f1" },
  ];
  let theme = { ...THEME_DEFAULT, ...store.get("studio-theme-v2", {}) };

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
    store.set("studio-theme-v2", theme);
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

  // ------------------------------------------------------------------ Microphone
  const MINI_EQ = [
    { key: "Equalizer90Hz", label: "90 Hz", min: 30, max: 90 },
    { key: "Equalizer250Hz", label: "250 Hz", min: 100, max: 300 },
    { key: "Equalizer500Hz", label: "500 Hz", min: 310, max: 800 },
    { key: "Equalizer1KHz", label: "1 kHz", min: 800, max: 2500 },
    { key: "Equalizer3KHz", label: "3 kHz", min: 2600, max: 5000 },
    { key: "Equalizer8KHz", label: "8 kHz", min: 5100, max: 18000 },
  ];
  const GATE_TIMES = [
    ...Array.from({ length: 20 }, (_, i) => (i + 1) * 10),
    ...Array.from({ length: 16 }, (_, i) => 250 + i * 50),
    ...Array.from({ length: 10 }, (_, i) => 1100 + i * 100),
  ];
  const COMP_RATIOS = ["1:1", "1.1:1", "1.2:1", "1.4:1", "1.6:1", "1.8:1", "2:1", "2.5:1", "3.2:1", "4:1", "5.6:1", "8:1", "16:1", "32:1", "64:1"];
  const COMP_ATTACK = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 20, 23, 26, 30, 35, 40];
  const COMP_RELEASE = [0, 15, 25, 35, 45, 55, 65, 75, 85, 100, 115, 140, 170, 230, 340, 680, 1000, 1500, 2000, 3000];
  const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} s` : `${ms} ms`);
  const fmtHz = (hz) => (hz >= 1000 ? `${(hz / 1000).toFixed(hz % 1000 ? 1 : 0)} kHz` : `${Math.round(hz)} Hz`);
  const signed = (v, unit = " dB") => `${v > 0 ? "+" : ""}${v}${unit}`;
  const micStatus = () => mixer()?.mic_status;

  // A control = range input bound to a status getter, a label formatter and a command builder
  const micControls = [
    { id: "micGain", get: (m) => m.mic_status.mic_gains[m.mic_status.mic_type], fmt: (v) => `${v} dB`,
      cmd: (v, m) => ({ SetMicrophoneGain: [m.mic_status.mic_type, v] }),
      set: (m, v) => { m.mic_status.mic_gains[m.mic_status.mic_type] = v; } },
    { id: "deess", get: (m) => m.levels.deess, fmt: (v) => `${v}%`, cmd: (v) => ({ SetDeeser: [v] }), set: (m, v) => { m.levels.deess = v; } },
    { id: "bleep", get: (m) => m.levels.bleep, fmt: (v) => `${v} dB`, cmd: (v) => ({ SetSwearButtonVolume: [v] }), set: (m, v) => { m.levels.bleep = v; } },
    { id: "gateThreshold", get: (m) => m.mic_status.noise_gate.threshold, fmt: (v) => `${v} dB`, cmd: (v) => ({ SetGateThreshold: [v] }), set: (m, v) => { m.mic_status.noise_gate.threshold = v; } },
    { id: "gateAtten", get: (m) => m.mic_status.noise_gate.attenuation, fmt: (v) => `${v}%`, cmd: (v) => ({ SetGateAttenuation: [v] }), set: (m, v) => { m.mic_status.noise_gate.attenuation = v; } },
    { id: "gateAttack", get: (m) => m.mic_status.noise_gate.attack, fmt: (v) => fmtMs(GATE_TIMES[v]), cmd: (v) => ({ SetGateAttack: [v] }), set: (m, v) => { m.mic_status.noise_gate.attack = v; } },
    { id: "gateRelease", get: (m) => m.mic_status.noise_gate.release, fmt: (v) => fmtMs(GATE_TIMES[v]), cmd: (v) => ({ SetGateRelease: [v] }), set: (m, v) => { m.mic_status.noise_gate.release = v; } },
    { id: "compThreshold", get: (m) => m.mic_status.compressor.threshold, fmt: (v) => `${v} dB`, cmd: (v) => ({ SetCompressorThreshold: [v] }), set: (m, v) => { m.mic_status.compressor.threshold = v; } },
    { id: "compRatio", get: (m) => m.mic_status.compressor.ratio, fmt: (v) => COMP_RATIOS[v], cmd: (v) => ({ SetCompressorRatio: [v] }), set: (m, v) => { m.mic_status.compressor.ratio = v; } },
    { id: "compAttack", get: (m) => m.mic_status.compressor.attack, fmt: (v) => fmtMs(COMP_ATTACK[v]), cmd: (v) => ({ SetCompressorAttack: [v] }), set: (m, v) => { m.mic_status.compressor.attack = v; } },
    { id: "compRelease", get: (m) => m.mic_status.compressor.release, fmt: (v) => fmtMs(COMP_RELEASE[v]), cmd: (v) => ({ SetCompressorReleaseTime: [v] }), set: (m, v) => { m.mic_status.compressor.release = v; } },
    { id: "compMakeup", get: (m) => m.mic_status.compressor.makeup_gain, fmt: (v) => signed(v), cmd: (v) => ({ SetCompressorMakeupGain: [v] }), set: (m, v) => { m.mic_status.compressor.makeup_gain = v; } },
  ];

  function setRangeFill(el) {
    el.style.setProperty("--p", `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
  }

  function bindMicControls() {
    for (const c of micControls) {
      const el = $("#" + c.id);
      const send = throttle((v) => { const m = mixer(); if (m) command(c.cmd(v, m)).catch(() => {}); }, 70);
      el.addEventListener("input", () => {
        const m = mixer(); if (!m) return;
        const v = Number(el.value);
        c.set(m, v);
        $("#" + c.id + "Out").textContent = c.fmt(v);
        setRangeFill(el);
        if (c.id === "gateThreshold") renderMeterGate();
        send(v);
      });
    }

    $$("#micType button").forEach((b) => b.addEventListener("click", () => {
      const m = mixer(); if (!m) return;
      m.mic_status.mic_type = b.dataset.type;
      renderMic();
      command({ SetMicrophoneType: [b.dataset.type] }).catch(() => {});
    }));

    $("#gateOn").addEventListener("change", (e) => {
      const m = mixer(); if (!m) return;
      m.mic_status.noise_gate.enabled = e.target.checked;
      command({ SetGateActive: [e.target.checked] }).catch(() => {});
    });

    // Mic profiles
    $("#micProfile").addEventListener("change", (e) => {
      const name = e.target.value;
      profCommand({ LoadMicProfile: [name, true] }).then(() => toast(`Profilo microfono "${name}" caricato`)).catch(() => {});
    });
    $("#micSave").addEventListener("click", () => {
      const m = mixer(); if (!m) return;
      command({ SaveMicProfile: [] }).then(() => toast(`Salvato nel profilo "${m.mic_profile_name}"`)).catch(() => {});
    });
    $("#micSaveAsToggle").addEventListener("click", () => {
      const form = $("#micSaveAs");
      form.hidden = !form.hidden;
      if (!form.hidden) $("#micSaveAsName").focus();
    });
    $("#micSaveAs").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const name = $("#micSaveAsName").value.trim();
      if (!name) { toast("Scrivi un nome per il nuovo profilo", true); return; }
      if (/[\\/:*?"<>|]/.test(name)) { toast("Il nome non può contenere \\ / : * ? \" < > |", true); return; }
      profCommand({ SaveMicProfileAs: [name] }).then(() => {
        toast(`Profilo microfono "${name}" creato`);
        $("#micSaveAs").hidden = true;
        $("#micSaveAsName").value = "";
        if (DEMO) { status.files.mic_profiles.push(name); mixer().mic_profile_name = name; renderMic(); }
      }).catch(() => {});
    });

    $("#eqReset").addEventListener("click", () => {
      const m = mixer(); if (!m) return;
      MINI_EQ.forEach((b) => { m.mic_status.equaliser_mini.gain[b.key] = 0; command({ SetEqMiniGain: [b.key, 0] }).catch(() => {}); });
      renderEq();
      toast("Guadagni dell'equalizzatore azzerati");
    });
  }

  function renderMic() {
    const m = mixer(); if (!m || !m.mic_status) return;
    const active = document.activeElement;
    for (const c of micControls) {
      const el = $("#" + c.id);
      const v = c.get(m);
      if (v === undefined) continue;
      if (active !== el) el.value = v;
      $("#" + c.id + "Out").textContent = c.fmt(Number(el.value));
      setRangeFill(el);
    }
    $$("#micType button").forEach((b) => {
      const on = b.dataset.type === m.mic_status.mic_type;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-checked", on);
    });
    $("#gateOn").checked = !!m.mic_status.noise_gate.enabled;

    const sel = $("#micProfile");
    const list = (status.files?.mic_profiles || []).slice().sort((a, b) => a.localeCompare(b));
    const sig = list.join("|");
    if (sel.dataset.sig !== sig) {
      sel.innerHTML = list.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
      sel.dataset.sig = sig;
    }
    if (active !== sel) sel.value = m.mic_profile_name;
    renderMeterGate();
    renderEq();
  }

  // ---- Equaliser (Mini, 6 bands) with a draggable response curve
  // The graph uses real pixel sizes (no stretching), updated from the element size on each render
  let EQ_W = 1000, EQ_H = 240;
  const EQ_PAD = 22, F_MIN = 20, F_MAX = 20000, G_MAX = 9;
  const fx = (f) => (Math.log10(f / F_MIN) / Math.log10(F_MAX / F_MIN)) * EQ_W;
  const xf = (x) => F_MIN * Math.pow(F_MAX / F_MIN, x / EQ_W);
  const gy = (g) => EQ_H / 2 - (g / (G_MAX + 1)) * (EQ_H / 2 - EQ_PAD);
  const yg = (y) => ((EQ_H / 2 - y) / (EQ_H / 2 - EQ_PAD)) * (G_MAX + 1);

  function buildEq() {
    $("#eqBands").innerHTML = MINI_EQ.map((b) => `
      <div class="eq-band" data-band="${b.key}">
        <strong>${b.label}</strong>
        <div class="eq-val"><span>Guadagno</span><output data-gain-out></output></div>
        <input type="range" min="-9" max="9" step="1" data-gain aria-label="Guadagno ${b.label}">
        <label class="eq-val"><span>Frequenza (Hz)</span></label>
        <input type="number" min="${b.min}" max="${b.max}" step="1" data-freq aria-label="Frequenza ${b.label}">
      </div>`).join("");

    const sendGain = {}, sendFreq = {};
    MINI_EQ.forEach((b) => {
      sendGain[b.key] = throttle((v) => command({ SetEqMiniGain: [b.key, v] }).catch(() => {}), 70);
      sendFreq[b.key] = throttle((v) => command({ SetEqMiniFreq: [b.key, v] }).catch(() => {}), 120);
    });

    $$(".eq-band").forEach((el) => {
      const band = MINI_EQ.find((b) => b.key === el.dataset.band);
      $("[data-gain]", el).addEventListener("input", (e) => {
        const m = mixer(); if (!m) return;
        const v = Number(e.target.value);
        m.mic_status.equaliser_mini.gain[band.key] = v;
        renderEq(); sendGain[band.key](v);
      });
      $("[data-freq]", el).addEventListener("change", (e) => {
        const m = mixer(); if (!m) return;
        const v = Math.min(band.max, Math.max(band.min, Number(e.target.value) || band.min));
        e.target.value = v;
        m.mic_status.equaliser_mini.frequency[band.key] = v;
        renderEq(); sendFreq[band.key](v);
      });
    });

    // Dragging the nodes on the graph: vertical = gain, horizontal = frequency (within the band range)
    const svg = $("#eqGraph");
    let dragging = null;
    const toSvg = (ev) => {
      const r = svg.getBoundingClientRect();
      return { x: ((ev.clientX - r.left) / r.width) * EQ_W, y: ((ev.clientY - r.top) / r.height) * EQ_H };
    };
    svg.addEventListener("pointerdown", (ev) => {
      const node = ev.target.closest("[data-node]");
      if (!node) return;
      dragging = MINI_EQ.find((b) => b.key === node.dataset.node);
      svg.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    });
    svg.addEventListener("pointermove", (ev) => {
      if (!dragging) return;
      const m = mixer(); if (!m) return;
      const p = toSvg(ev);
      const gain = Math.round(Math.max(-9, Math.min(9, yg(p.y))));
      const freq = Math.round(Math.max(dragging.min, Math.min(dragging.max, xf(p.x))));
      const eq = m.mic_status.equaliser_mini;
      if (eq.gain[dragging.key] !== gain) { eq.gain[dragging.key] = gain; sendGain[dragging.key](gain); }
      if (Math.round(eq.frequency[dragging.key]) !== freq) { eq.frequency[dragging.key] = freq; sendFreq[dragging.key](freq); }
      renderEq(dragging.key);
    });
    const stop = () => { dragging = null; renderEq(); };
    svg.addEventListener("pointerup", stop);
    svg.addEventListener("pointercancel", stop);
  }

  // Approximate response of a peaking filter, summed over the bands (good enough for a visual)
  function eqResponse(eq, f) {
    let total = 0;
    for (const b of MINI_EQ) {
      const g = eq.gain[b.key] || 0;
      if (!g) continue;
      const f0 = eq.frequency[b.key] || b.min;
      const octaves = Math.log2(f / f0);
      total += g * Math.exp(-(octaves * octaves) / (2 * 0.55 * 0.55));
    }
    return Math.max(-G_MAX - 1, Math.min(G_MAX + 1, total));
  }

  function renderEq(activeKey) {
    const m = mixer(); if (!m || !m.mic_status) return;
    const eq = m.mic_status.equaliser_mini;
    const svg = $("#eqGraph");
    const box = svg.getBoundingClientRect();
    if (box.width > 0) { EQ_W = Math.round(box.width); EQ_H = Math.round(box.height); }
    svg.setAttribute("viewBox", `0 0 ${EQ_W} ${EQ_H}`);

    const freqs = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
    let grid = `<g class="grid">`;
    for (const f of freqs) grid += `<line x1="${fx(f)}" y1="0" x2="${fx(f)}" y2="${EQ_H}"/><text x="${fx(f) + 4}" y="${EQ_H - 6}">${fmtHz(f)}</text>`;
    for (const g of [-9, -6, -3, 3, 6, 9]) grid += `<line x1="0" y1="${gy(g)}" x2="${EQ_W}" y2="${gy(g)}"/>`;
    grid += `<line class="zero" x1="0" y1="${gy(0)}" x2="${EQ_W}" y2="${gy(0)}"/>`;
    grid += `<text x="6" y="${gy(9) - 4}">+9 dB</text><text x="6" y="${gy(-9) + 14}">-9 dB</text></g>`;

    let path = "";
    for (let x = 0; x <= EQ_W; x += 4) path += `${x === 0 ? "M" : "L"}${x},${gy(eqResponse(eq, xf(x))).toFixed(1)}`;
    const area = `${path}L${EQ_W},${gy(0)}L0,${gy(0)}Z`;

    let nodes = "";
    for (const b of MINI_EQ) {
      const x = fx(eq.frequency[b.key] || b.min), y = gy(eq.gain[b.key] || 0);
      nodes += `<g data-node="${b.key}"><circle class="node-hit" cx="${x}" cy="${y}" r="26"/>` +
        `<circle class="node${activeKey === b.key ? " active" : ""}" cx="${x}" cy="${y}" r="9"/>` +
        `<text class="node-label" x="${x}" y="${y - 16}">${signed(eq.gain[b.key] || 0, "")}</text></g>`;
    }
    svg.innerHTML = `${grid}<path class="area" d="${area}"/><path class="curve" d="${path}"/>${nodes}`;

    const active = document.activeElement;
    $$(".eq-band").forEach((el) => {
      const key = el.dataset.band;
      const g = eq.gain[key] || 0;
      const gain = $("[data-gain]", el), freq = $("[data-freq]", el);
      if (active !== gain) gain.value = g;
      setRangeFill(gain);
      if (active !== freq) freq.value = Math.round(eq.frequency[key] || 0);
      $("[data-gain-out]", el).textContent = signed(g);
    });
  }

  window.addEventListener("resize", throttle(() => renderEq(), 100));

  // ---- Live mic level
  let meterTimer = null;
  let meterBusy = false;
  function renderMeterGate() {
    const m = mixer(); if (!m || !m.mic_status) return;
    const t = m.mic_status.noise_gate.threshold;
    $("#micMeterGate").style.left = `${((t + 72.2) / 72.2) * 100}%`;
  }
  async function pollMeter() {
    if (meterBusy || !serial) return;
    meterBusy = true;
    try {
      let db;
      if (DEMO) db = -38 + Math.sin(Date.now() / 300) * 14 + Math.random() * 6;
      else {
        const res = await request({ GetMicLevel: serial });
        db = res && res.MicLevel;
      }
      if (typeof db === "number") {
        $("#micMeter").style.width = `${Math.max(0, Math.min(100, ((db + 72.2) / 72.2) * 100))}%`;
        $("#micLevelOut").textContent = `${db.toFixed(1)} dB`;
      }
    } catch { /* device busy or disconnected */ }
    meterBusy = false;
  }
  function setMeter(on) {
    clearInterval(meterTimer);
    meterTimer = on ? setInterval(pollMeter, 100) : null;
  }

  // ------------------------------------------------------------------ Lighting
  const ANIM_MODES = [
    ["RetroRainbow", "Arcobaleno retrò"], ["RainbowDark", "Arcobaleno scuro"], ["RainbowBright", "Arcobaleno chiaro"],
    ["Simple", "Semplice"], ["Ripple", "Onda"], ["None", "Nessuna"],
  ];
  const WATERFALL = [["Down", "Cascata giù"], ["Up", "Cascata su"], ["Off", "Cascata spenta"]];
  const FADER_STYLES = [["TwoColour", "Due colori"], ["Gradient", "Sfumato"], ["Meter", "Livello"], ["GradientMeter", "Sfumato + livello"]];
  const OFF_STYLES = [["Dimmed", "Attenuato"], ["Colour2", "Colore spento"], ["DimmedColour2", "Colore spento attenuato"]];
  const MINI_BUTTONS = ["Fader1Mute", "Fader2Mute", "Fader3Mute", "Fader4Mute", "Bleep", "Cough"];
  const BUTTON_LABEL = {
    Fader1Mute: "Mute fader A", Fader2Mute: "Mute fader B", Fader3Mute: "Mute fader C", Fader4Mute: "Mute fader D",
    Bleep: "Bleep", Cough: "Mute microfono", EffectSelect1: "Preset 1", EffectSelect2: "Preset 2", EffectSelect3: "Preset 3",
    EffectSelect4: "Preset 4", EffectSelect5: "Preset 5", EffectSelect6: "Preset 6", EffectFx: "FX", EffectMegaphone: "Megafono",
    EffectRobot: "Robot", EffectHardTune: "HardTune", SamplerSelectA: "Sampler A", SamplerSelectB: "Sampler B",
    SamplerSelectC: "Sampler C", SamplerTopLeft: "Sample alto sx", SamplerTopRight: "Sample alto dx",
    SamplerBottomLeft: "Sample basso sx", SamplerBottomRight: "Sample basso dx", SamplerClear: "Cancella sample",
  };
  const options = (list) => list.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  let lightsSig = "";

  function buildLights() {
    const m = mixer(); if (!m || !m.lighting) return;
    const isMini = m.hardware.device_type === "Mini";
    const buttons = Object.keys(m.lighting.buttons || {}).filter((b) => !isMini || MINI_BUTTONS.includes(b));
    const rank = (x) => { const i = MINI_BUTTONS.indexOf(x); return i < 0 ? 100 : i; };
    buttons.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const sig = buttons.join("|") + m.lighting.animation?.supported;
    if (sig === lightsSig) return;
    lightsSig = sig;

    // Animation
    const anim = m.lighting.animation;
    $("#animationPanel").hidden = !anim?.supported;
    $("#animMode").innerHTML = ANIM_MODES.map(([v, l]) => `<button type="button" data-mode="${v}">${l}</button>`).join("");
    $("#animWaterfall").innerHTML = WATERFALL.map(([v, l]) => `<button type="button" data-dir="${v}">${l}</button>`).join("");
    $$("#animMode button").forEach((b) => b.addEventListener("click", () => {
      const m = mixer(); m.lighting.animation.mode = b.dataset.mode; renderLights();
      command({ SetAnimationMode: [b.dataset.mode] }).catch(() => {});
    }));
    $$("#animWaterfall button").forEach((b) => b.addEventListener("click", () => {
      const m = mixer(); m.lighting.animation.waterfall_direction = b.dataset.dir; renderLights();
      command({ SetAnimationWaterfall: [b.dataset.dir] }).catch(() => {});
    }));

    // Faders
    $("#faderLights").innerHTML = FADERS.map((f) => `
      <div class="fader-light" data-fader="${f}">
        <div class="bar"></div>
        <div class="pair">
          <input type="color" data-part="top" aria-label="Fader ${f} colore alto">
          <input type="color" data-part="bottom" aria-label="Fader ${f} colore basso">
        </div>
        <select data-style aria-label="Stile fader ${f}">${options(FADER_STYLES)}</select>
        <small>Fader ${f}</small>
      </div>`).join("");
    const sendFader = {};
    FADERS.forEach((f) => { sendFader[f] = throttle((t, b) => command({ SetFaderColours: [f, raw(t), raw(b)] }).catch(() => {}), 120); });
    const sendAll = throttle((t, b) => command({ SetAllFaderColours: [raw(t), raw(b)] }).catch(() => {}), 120);
    $$(".fader-light").forEach((el) => {
      const f = el.dataset.fader;
      $$("input", el).forEach((input) => input.addEventListener("input", () => {
        const m = mixer(); if (!m) return;
        const top = $("[data-part=top]", el).value, bottom = $("[data-part=bottom]", el).value;
        const linked = $("#lLinkFaders").checked;
        (linked ? FADERS : [f]).forEach((t) => { const c = m.lighting.faders[t].colours; c.colour_one = raw(top); c.colour_two = raw(bottom); });
        renderLights(); renderFaders();
        if (linked) sendAll(top, bottom); else sendFader[f](top, bottom);
      }));
      $("[data-style]", el).addEventListener("change", (e) => {
        const m = mixer(); if (!m) return;
        const linked = $("#lLinkFaders").checked;
        (linked ? FADERS : [f]).forEach((t) => { m.lighting.faders[t].style = e.target.value; });
        renderLights();
        command(linked ? { SetAllFaderDisplayStyle: [e.target.value] } : { SetFaderDisplayStyle: [f, e.target.value] }).catch(() => {});
      });
    });

    // Buttons
    $("#buttonLights").innerHTML = buttons.map((b) => `
      <div class="button-light" data-button="${b}">
        <div class="keys"><span class="key" title="Acceso"></span><span class="key off" title="Spento"></span></div>
        <small>${BUTTON_LABEL[b] || b}</small>
        <div class="pair">
          <label><input type="color" data-part="on">Acceso</label>
          <label><input type="color" data-part="off">Spento</label>
        </div>
        <select data-off aria-label="Stile spento ${BUTTON_LABEL[b] || b}">${options(OFF_STYLES)}</select>
      </div>`).join("");
    $$(".button-light").forEach((el) => {
      const b = el.dataset.button;
      const send = throttle((on, off) => command({ SetButtonColours: [b, raw(on), raw(off)] }).catch(() => {}), 120);
      $$("input", el).forEach((input) => input.addEventListener("input", () => {
        const m = mixer(); if (!m) return;
        const on = $("[data-part=on]", el).value, off = $("[data-part=off]", el).value;
        const c = m.lighting.buttons[b].colours; c.colour_one = raw(on); c.colour_two = raw(off);
        renderLights(); send(on, off);
      }));
      $("[data-off]", el).addEventListener("change", (e) => {
        const m = mixer(); if (!m) return;
        m.lighting.buttons[b].off_style = e.target.value;
        renderLights();
        command({ SetButtonOffStyle: [b, e.target.value] }).catch(() => {});
      });
    });
  }

  const sendAnimMod = {
    1: throttle((v) => command({ SetAnimationMod1: [v] }).catch(() => {}), 100),
    2: throttle((v) => command({ SetAnimationMod2: [v] }).catch(() => {}), 100),
  };
  [1, 2].forEach((n) => $(`#animMod${n}`).addEventListener("input", (e) => {
    const m = mixer(); if (!m) return;
    const v = Number(e.target.value);
    m.lighting.animation[`mod${n}`] = v;
    $(`#animMod${n}Out`).textContent = `${v}%`;
    setRangeFill(e.target);
    sendAnimMod[n](v);
  }));

  const sendGlobal = throttle((c) => command({ SetGlobalColour: [raw(c)] }).catch(() => {}), 150);
  const sendAccent = throttle((c) => command({ SetSimpleColour: ["Accent", raw(c)] }).catch(() => {}), 150);
  $("#lGlobal").addEventListener("input", (e) => sendGlobal(e.target.value));
  $("#lAccent").addEventListener("input", (e) => sendAccent(e.target.value));
  $("#lightsSync").addEventListener("click", () => {
    command({ SetAllFaderColours: [raw(theme.accent), raw(theme.accent2)] })
      .then(() => command({ SetSimpleColour: ["Accent", raw(theme.accent)] }))
      .then(() => toast("Colori del tema applicati al GoXLR")).catch(() => {});
  });
  $("#lightsSave").addEventListener("click", () => {
    const m = mixer(); if (!m) return;
    command({ SaveProfile: [] }).then(() => toast(`Luci salvate nel profilo "${m.profile_name}"`)).catch(() => {});
  });

  function renderLights() {
    const m = mixer(); if (!m || !m.lighting) return;
    buildLights();
    const active = document.activeElement;
    const g = m.lighting.simple?.Global?.colour_one;
    const a = m.lighting.simple?.Accent?.colour_one;
    if (g && active !== $("#lGlobal")) $("#lGlobal").value = hex(g);
    if (a && active !== $("#lAccent")) $("#lAccent").value = hex(a);

    const anim = m.lighting.animation;
    if (anim?.supported) {
      $$("#animMode button").forEach((b) => b.classList.toggle("is-active", b.dataset.mode === anim.mode));
      $$("#animWaterfall button").forEach((b) => b.classList.toggle("is-active", b.dataset.dir === anim.waterfall_direction));
      [1, 2].forEach((n) => {
        const el = $(`#animMod${n}`);
        if (active !== el) el.value = anim[`mod${n}`];
        $(`#animMod${n}Out`).textContent = `${el.value}%`;
        setRangeFill(el);
      });
    }

    $$(".fader-light").forEach((el) => {
      const fl = m.lighting.faders?.[el.dataset.fader]; if (!fl) return;
      const c = fl.colours;
      const top = $("[data-part=top]", el), bottom = $("[data-part=bottom]", el), style = $("[data-style]", el);
      if (active !== top) top.value = hex(c.colour_one);
      if (active !== bottom) bottom.value = hex(c.colour_two);
      if (active !== style) style.value = fl.style;
      $(".bar", el).style.setProperty("--c-top", hex(c.colour_one));
      $(".bar", el).style.setProperty("--c-bot", hex(c.colour_two));
    });

    $$(".button-light").forEach((el) => {
      const bl = m.lighting.buttons?.[el.dataset.button]; if (!bl) return;
      const on = $("[data-part=on]", el), off = $("[data-part=off]", el), st = $("[data-off]", el);
      if (active !== on) on.value = hex(bl.colours.colour_one);
      if (active !== off) off.value = hex(bl.colours.colour_two);
      if (active !== st) st.value = bl.off_style;
      el.style.setProperty("--c-on", hex(bl.colours.colour_one));
      // What the 'off' state looks like, depending on the style
      const offColour = bl.off_style === "Dimmed" ? `color-mix(in srgb, ${hex(bl.colours.colour_one)} 25%, #000)`
        : bl.off_style === "DimmedColour2" ? `color-mix(in srgb, ${hex(bl.colours.colour_two)} 30%, #000)`
          : hex(bl.colours.colour_two);
      el.style.setProperty("--c-off", offColour);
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
    setMeter(name === "mic");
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
          hardware: { device_type: "Mini", serial_number: "S220202153DI7" },
          profile_name: "Streaming", mic_profile_name: "SM7B Broadcast",
          fader_status: { A: fader("Mic"), B: fader("Game"), C: fader("Chat", "MutedToX"), D: fader("Music") },
          levels: { volumes, deess: 35, bleep: -20 },
          router,
          mic_status: {
            mic_type: "Dynamic",
            mic_gains: { Dynamic: 52, Condenser: 30, Jack: 20 },
            equaliser_mini: {
              gain: { Equalizer90Hz: -3, Equalizer250Hz: -1, Equalizer500Hz: 0, Equalizer1KHz: 1, Equalizer3KHz: 4, Equalizer8KHz: 2 },
              frequency: { Equalizer90Hz: 90, Equalizer250Hz: 250, Equalizer500Hz: 500, Equalizer1KHz: 1000, Equalizer3KHz: 3000, Equalizer8KHz: 8000 },
            },
            noise_gate: { threshold: -42, attack: 1, release: 21, enabled: true, attenuation: 80 },
            compressor: { threshold: -18, ratio: 9, attack: 4, release: 13, makeup_gain: 6 },
          },
          lighting: {
            animation: { supported: true, mode: "None", mod1: 40, mod2: 60, waterfall_direction: "Down" },
            simple: { Global: { colour_one: "FF4FA3" }, Accent: { colour_one: "2F9FBF" } },
            faders: { A: colours("FF4FA3", "6A1B9A"), B: colours("2F9FBF", "0B3D4F"), C: colours("FFAB3D", "A3341F"), D: colours("3EE0A1", "2A62D6") },
            buttons: Object.fromEntries([["Fader1Mute", "FF4FA3", "3A0D24"], ["Fader2Mute", "2F9FBF", "0B2A33"], ["Fader3Mute", "FFAB3D", "3A2108"],
              ["Fader4Mute", "3EE0A1", "0A3324"], ["Bleep", "FFFFFF", "333333"], ["Cough", "FF3B3B", "3A0B0B"]]
              .map(([k, a, b], i) => [k, { off_style: ["Dimmed", "Colour2", "DimmedColour2"][i % 3], colours: { colour_one: a, colour_two: b } }])),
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
    if (name === "SetMicrophoneType") m.mic_status.mic_type = args[0];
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
  bindMicControls();
  buildEq();
  applyTheme();
  const params = new URLSearchParams(location.search);
  showTab(params.get("tab") || store.get("studio-tab", "mixer"));
  connect();
  pollStreamDeck();
  setInterval(pollStreamDeck, 2500);
})();
