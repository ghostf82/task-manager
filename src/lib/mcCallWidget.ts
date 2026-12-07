/* Voice call widget shared by the platform programs. Talks to the program's own /api/mc endpoint. */
type Headers = Record<string, string>;
type GetHeaders = () => Promise<Headers | null> | Headers | null;
type Contact = { user_id: string; display_name: string; username?: string; online?: boolean };
type Incoming = { call_id: string; caller_id: string; caller_name: string | null };
type Sig = { id: number | string; sender_id: string; kind: string; payload: unknown };

const RTC: RTCConfiguration = { iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }] };

/* TURN relay config comes from the server (env-managed); STUN-only is the fallback. */
let iceCache: RTCConfiguration | null = null;
let rtcConfigFn: (() => Promise<RTCConfiguration>) | null = null;
export function setRtcConfigLoader(fn: () => Promise<RTCConfiguration>): void {
  rtcConfigFn = fn;
}
let started = false;

export function startCallWidget(getHeaders: GetHeaders, endpoint = "/api/mc"): void {
  if (started || typeof document === "undefined") return;
  started = true;
  const w = window as unknown as { AudioContext: typeof AudioContext; webkitAudioContext?: typeof AudioContext };

  async function api<T>(op: string, extra: Record<string, unknown> = {}): Promise<T> {
    const h = await getHeaders();
    if (!h) throw Object.assign(new Error("mc 401"), { status: 401 });
    const res = await fetch(endpoint, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", ...h },
      body: JSON.stringify({ op, ...extra }),
    });
    if (!res.ok) throw Object.assign(new Error("mc " + res.status), { status: res.status });
    return (await res.json()) as T;
  }

  const css = document.createElement("style");
  css.textContent = `
  .mcw-fab{position:fixed;bottom:16px;inset-inline-start:16px;z-index:2147483000;width:48px;height:48px;border-radius:50%;border:0;background:#12803f;color:#fff;font-size:22px;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.3)}
  .mcw-panel{position:fixed;bottom:72px;inset-inline-start:16px;z-index:2147483000;width:min(320px,calc(100vw - 32px));max-height:60vh;display:flex;flex-direction:column;gap:8px;background:#fff;color:#222;border:1px solid #ddd;border-radius:14px;padding:12px;box-shadow:0 12px 30px rgba(0,0,0,.25);font:14px/1.5 system-ui,sans-serif;direction:rtl}
  .mcw-panel input[type=text]{border:1px solid #ccc;border-radius:8px;padding:6px 8px;font:inherit}
  .mcw-list{overflow:auto;display:flex;flex-direction:column;gap:4px}
  .mcw-row{display:flex;align-items:center;gap:8px;border:1px solid #eee;border-radius:10px;padding:6px 8px;background:#fafafa}
  .mcw-row b{flex:1;font-weight:600}
  .mcw-row button{border:1px solid #12803f;background:#eaf6ef;color:#12603a;border-radius:8px;padding:4px 10px;font:inherit;cursor:pointer}
  .mcw-ov{position:fixed;inset:0;z-index:2147483001;background:rgba(20,20,20,.55);display:flex;align-items:center;justify-content:center;padding:16px;direction:rtl;font-family:system-ui,sans-serif}
  .mcw-card{background:#fff;color:#222;border-radius:18px;padding:24px;width:min(320px,100%);text-align:center}
  .mcw-ico{width:64px;height:64px;border-radius:50%;background:#dff3e8;color:#12603a;font-size:30px;display:flex;align-items:center;justify-content:center;margin:0 auto 10px}
  .mcw-name{font-size:20px;font-weight:700}
  .mcw-sub{color:#666;margin:4px 0 16px}
  .mcw-act{display:flex;gap:14px;justify-content:center}
  .mcw-btn{border:0;border-radius:999px;padding:12px 24px;font:inherit;font-weight:700;color:#fff;cursor:pointer}
  .mcw-ok{background:#12803f}.mcw-no{background:#c62828}
  .mcw-toast{position:fixed;bottom:80px;left:50%;transform:translateX(-50%);z-index:2147483002;background:#c62828;color:#fff;padding:8px 16px;border-radius:999px;font:14px system-ui,sans-serif}
  .mcw-diag{color:#999;font-size:11px;margin-top:8px;direction:ltr}
  .mcw-hint{color:#b26a00;font-size:12px;margin-top:6px}
  .mcw-tap{border:0;border-radius:999px;padding:8px 18px;font:inherit;font-weight:700;color:#fff;background:#12803f;cursor:pointer;margin-top:8px}
  `;
  document.head.appendChild(css);

  const root = document.createElement("div");
  root.setAttribute("data-testid", "mcw-root");
  document.body.appendChild(root);
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.setAttribute("playsinline", "");
  audio.style.display = "none";
  document.body.appendChild(audio);

  type State =
    | { p: "idle" }
    | { p: "out"; id: string; name: string }
    | { p: "in"; call: Incoming }
    | { p: "act"; id: string; name: string; at: number };
  let st: State = { p: "idle" };
  let enabled = false;
  let panelOpen = false;
  let contacts: Contact[] = [];
  let callers: Record<string, string> = {};
  let onlyCallers = false;
  let query = "";
  let toast = "";
  let me = "";
  let pc: RTCPeerConnection | null = null;
  let stream: MediaStream | null = null;
  let lastSig = 0;
  let pending: RTCIceCandidateInit[] = [];
  let ring = { stopped: true };
  let ringback = { stopped: true };
  let signalTimer = 0;
  let iceState = "";
  let actx: AudioContext | null = null;
  let iceRestarted = false;
  let answerTimer = 0;
  let statsTimer = 0;
  let silentSince = 0;
  let diagLine = "";

  /* Serialize signals explicitly: old Safari turns raw RTCSessionDescription /
     RTCIceCandidate objects into {} on JSON.stringify. */
  function sigDesc(d: RTCSessionDescriptionInit): { type: string; sdp: string } {
    return { type: String(d.type || ""), sdp: String(d.sdp || "") };
  }
  function sigCand(c: RTCIceCandidate): RTCIceCandidateInit {
    return { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment };
  }
  function parseDesc(p: unknown): RTCSessionDescriptionInit | null {
    const d = p as RTCSessionDescriptionInit | null;
    return d && typeof d.type === "string" && typeof d.sdp === "string" && d.sdp ? d : null;
  }
  function parseCand(p: unknown): RTCIceCandidateInit | null {
    const c = p as RTCIceCandidateInit | null;
    return c && typeof c.candidate === "string" ? c : null;
  }

  /* One shared AudioContext. Browsers start it suspended until a user gesture;
     the first tap anywhere resumes it so rings become audible. */
  function ringCtx(): AudioContext | null {
    if (!actx) {
      const Ctx = w.AudioContext || w.webkitAudioContext;
      actx = Ctx ? new Ctx() : null;
    }
    if (actx && actx.state === "suspended") void actx.resume().catch(() => undefined);
    return actx;
  }
  document.addEventListener("pointerdown", () => {
    void ringCtx();
    /* Remote audio can be blocked by autoplay rules; retry on the first tap. */
    if (audio.srcObject) void audio.play().catch(() => undefined);
  }, { capture: true });

  function tone(ctx: AudioContext, f: number, s: number, d: number, peak = 0.06): void {
    const o = ctx.createOscillator();
    const v = ctx.createGain();
    o.frequency.value = f;
    v.gain.setValueAtTime(0.0001, ctx.currentTime + s);
    v.gain.exponentialRampToValueAtTime(peak, ctx.currentTime + s + 0.02);
    v.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + s + d);
    o.connect(v);
    v.connect(ctx.destination);
    o.start(ctx.currentTime + s);
    o.stop(ctx.currentTime + s + d + 0.05);
  }

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  function render() {
    root.textContent = "";
    if (!enabled) return;
    const fab = el("button", "mcw-fab", "☎");
    fab.type = "button";
    fab.setAttribute("aria-label", "مكالمة صوتية");
    fab.setAttribute("data-testid", "mcw-fab");
    fab.onclick = () => {
      panelOpen = !panelOpen;
      if (panelOpen) void loadContacts();
      render();
    };
    root.appendChild(fab);
    if (panelOpen && st.p === "idle") {
      const panel = el("div", "mcw-panel");
      panel.setAttribute("role", "dialog");
      panel.appendChild(el("strong", "", "مكالمة صوتية مع الزملاء"));
      const q = el("input");
      q.type = "text";
      q.placeholder = "بحث عن زميل";
      q.value = query;
      q.oninput = () => {
        query = q.value;
        renderList();
      };
      panel.appendChild(q);
      const lab = el("label");
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = onlyCallers;
      cb.onchange = () => {
        onlyCallers = cb.checked;
        renderList();
      };
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(" المتصلون بي فقط"));
      panel.appendChild(lab);
      const list = el("div", "mcw-list");
      list.setAttribute("data-testid", "mcw-list");
      panel.appendChild(list);
      root.appendChild(panel);
      renderList();
    }
    if (st.p !== "idle") {
      const ov = el("div", "mcw-ov");
      ov.setAttribute("role", "dialog");
      ov.setAttribute("data-testid", "mcw-call");
      const card = el("div", "mcw-card");
      card.appendChild(el("div", "mcw-ico", "☎"));
      card.appendChild(el("div", "mcw-name", st.p === "in" ? st.call.caller_name || "عضو" : st.name));
      const sub = el("div", "mcw-sub");
      sub.id = "mcw-sub";
      sub.textContent = st.p === "out" ? "جارٍ الاتصال…" : st.p === "in" ? "مكالمة واردة" : iceConnected() ? fmt() : "جارٍ توصيل الصوت…";
      card.appendChild(sub);
      const act = el("div", "mcw-act");
      if (st.p === "in") {
        const ok = el("button", "mcw-btn mcw-ok", "قبول");
        ok.type = "button";
        ok.onclick = () => void accept();
        act.appendChild(ok);
      }
      const no = el("button", "mcw-btn mcw-no", st.p === "in" ? "رفض" : "إنهاء");
      no.type = "button";
      no.onclick = () => void hang(st.p === "in" ? "reject" : st.p === "out" ? "cancel" : "end");
      act.appendChild(no);
      card.appendChild(act);
      if (st.p === "act") {
        card.appendChild(el("div", "mcw-diag", diagLine));
        const tap = el("button", "mcw-tap", "اضغط لتشغيل الصوت");
        tap.type = "button";
        tap.id = "mcw-tap";
        tap.style.display = "none";
        tap.onclick = () => {
          void ringCtx();
          void audio.play().catch(() => undefined);
          tap.style.display = "none";
        };
        card.appendChild(tap);
        const hint = el("div", "mcw-hint", "الاتصال متصل لكن لا يصل صوت من الطرف الآخر");
        hint.id = "mcw-hint";
        hint.style.display = "none";
        card.appendChild(hint);
      }
      ov.appendChild(card);
      root.appendChild(ov);
    }
    if (toast && st.p === "idle") {
      const t = el("div", "mcw-toast", toast);
      t.onclick = () => {
        toast = "";
        render();
      };
      root.appendChild(t);
    }
  }

  function iceConnected() {
    return iceState === "connected" || iceState === "completed";
  }

  function fmt() {
    if (st.p !== "act") return "";
    const s = Math.floor((Date.now() - st.at) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function renderList() {
    const list = root.querySelector(".mcw-list");
    if (!list) return;
    list.textContent = "";
    const shown = contacts
      .filter((c) => !query.trim() || c.display_name.includes(query.trim()))
      .filter((c) => !onlyCallers || callers[c.user_id])
      .map((c, i) => ({ c, i }))
      .sort((a, b) => {
        const x = callers[a.c.user_id] || "";
        const y = callers[b.c.user_id] || "";
        return x !== y ? (x < y ? 1 : -1) : a.i - b.i;
      });
    if (!shown.length) list.appendChild(el("small", "", "لا يوجد زملاء متاحون."));
    for (const { c } of shown) {
      const row = el("div", "mcw-row");
      row.appendChild(el("b", "", c.display_name));
      if (callers[c.user_id]) row.appendChild(el("small", "", "☎ اتصل بك"));
      row.appendChild(el("small", "", c.online ? "● متصل" : "○ غير متصل"));
      const b = el("button", "", "اتصال");
      b.type = "button";
      b.setAttribute("data-testid", "mcw-call-btn");
      b.onclick = () => void call(c.user_id, c.display_name);
      row.appendChild(b);
      list.appendChild(row);
    }
  }

  async function loadContacts() {
    try {
      const [c, k] = await Promise.all([api<Contact[]>("contacts"), api<{ user_id: string; last_call_at: string }[]>("callers")]);
      contacts = c;
      callers = Object.fromEntries(k.map((r) => [r.user_id, r.last_call_at]));
      renderList();
    } catch {
      /* retry on next open */
    }
  }

  function ringLoop(stop: { stopped: boolean }) {
    if (stop.stopped) return;
    try {
      navigator.vibrate?.([400, 120, 400]);
      const ctx = ringCtx();
      if (ctx) {
        tone(ctx, 880, 0, 0.2);
        tone(ctx, 660, 0.25, 0.3);
      }
    } catch {
      /* audio unavailable */
    }
    setTimeout(() => ringLoop(stop), 2500);
  }

  /* Caller side: classic ringback, one second of dual tone every four seconds. */
  function ringbackLoop(stop: { stopped: boolean }) {
    if (stop.stopped) return;
    try {
      const ctx = ringCtx();
      if (ctx) {
        tone(ctx, 440, 0, 1.0, 0.045);
        tone(ctx, 480, 0, 1.0, 0.045);
      }
    } catch {
      /* audio unavailable */
    }
    setTimeout(() => ringbackLoop(stop), 4000);
  }

  function cleanup() {
    ring.stopped = true;
    ringback.stopped = true;
    window.clearInterval(signalTimer);
    signalTimer = 0;
    window.clearTimeout(answerTimer);
    answerTimer = 0;
    window.clearInterval(statsTimer);
    statsTimer = 0;
    silentSince = 0;
    diagLine = "";
    iceRestarted = false;
    pc?.close();
    pc = null;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    lastSig = 0;
    pending = [];
    iceState = "";
  }

  function idle(msg = "") {
    cleanup();
    st = { p: "idle" };
    toast = msg;
    render();
  }

  async function hang(kind: "end" | "reject" | "cancel") {
    const s = st;
    if (s.p !== "idle") {
      const id = s.p === "in" ? s.call.call_id : s.id;
      await api("signal", { call_id: id, kind }).catch(() => undefined);
    }
    idle();
  }

  async function rtcConfig(): Promise<RTCConfiguration> {
    if (iceCache) return iceCache;
    try {
      const r = rtcConfigFn ? await rtcConfigFn() : await api<{ iceServers?: RTCIceServer[] }>("ice");
      if (r && Array.isArray(r.iceServers) && r.iceServers.length) {
        iceCache = { iceServers: r.iceServers };
        return iceCache;
      }
    } catch {
      /* keep fallback */
    }
    /* Do not cache the STUN-only fallback: the next call asks the server again. */
    return RTC;
  }

  /* Send a signal with retries so one network hiccup never drops a route silently. */
  async function sendSig(id: string, kind: string, payload?: unknown) {
    let lastErr: unknown;
    for (let i = 0; i < 4; i++) {
      try {
        await api("signal", payload === undefined ? { call_id: id, kind } : { call_id: id, kind, payload });
        return;
      } catch (e) {
        lastErr = e;
        if ((e as { status?: number }).status === 401) break;
        await new Promise((r) => window.setTimeout(r, 400 * (i + 1)));
      }
    }
    throw lastErr;
  }

  /* Wait (max ms) until this side finished collecting its routes, so they travel inside the offer/answer too. */
  function gathered(p: RTCPeerConnection, ms: number): Promise<void> {
    if (p.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((res) => {
      const t = window.setTimeout(done, ms);
      function done() {
        window.clearTimeout(t);
        p.removeEventListener("icegatheringstatechange", chk);
        res();
      }
      function chk() {
        if (p.iceGatheringState === "complete") done();
      }
      p.addEventListener("icegatheringstatechange", chk);
    });
  }

  function startStats(id: string) {
    window.clearInterval(statsTimer);
    statsTimer = window.setInterval(async () => {
      const p = pc;
      if (!p || st.p !== "act") return;
      try {
        let inBytes = 0;
        let outBytes = 0;
        let mic = 0;
        let path = "";
        const stats = await p.getStats();
        stats.forEach((r) => {
          const row = r as unknown as Record<string, unknown>;
          if (row.type === "inbound-rtp" && row.kind === "audio") inBytes += Number(row.bytesReceived) || 0;
          if (row.type === "outbound-rtp" && row.kind === "audio") {
            outBytes += Number(row.bytesSent) || 0;
            mic = Math.round((Number(row.audioLevel) || 0) * 100);
          }
          if (row.type === "candidate-pair" && row.nominated && row.state === "succeeded") {
            const loc = stats.get(String(row.localCandidateId)) as unknown as Record<string, unknown> | undefined;
            if (loc && typeof loc.candidateType === "string") path = loc.candidateType;
          }
        });
        diagLine = `ice:${p.iceConnectionState} path:${path || "-"} mic:${mic}% in:${Math.round(inBytes / 1024)}KB out:${Math.round(outBytes / 1024)}KB spk:${audio.paused ? "off" : "on"}`;
        const d = root.querySelector("#mcw-diag");
        if (d) d.textContent = diagLine;
        const tap = root.querySelector<HTMLElement>("#mcw-tap");
        if (tap) tap.style.display = audio.paused && audio.srcObject ? "" : "none";
        if (iceConnected() && inBytes === 0) {
          if (!silentSince) silentSince = Date.now();
        } else {
          silentSince = 0;
        }
        const hint = root.querySelector<HTMLElement>("#mcw-hint");
        if (hint) hint.style.display = silentSince && Date.now() - silentSince > 6000 ? "" : "none";
      } catch {
        /* stats unsupported */
      }
      void id;
    }, 3000);
  }

  function mkPeer(id: string, cfg: RTCConfiguration) {
    const p = new RTCPeerConnection(cfg);
    p.onicecandidate = (e) => {
      if (e.candidate) void sendSig(id, "candidate", sigCand(e.candidate)).catch(() => undefined);
    };
    p.ontrack = (e) => {
      if (e.streams[0]) {
        audio.srcObject = e.streams[0];
        void audio.play().catch(() => undefined);
      }
    };
    p.oniceconnectionstatechange = () => {
      iceState = p.iceConnectionState;
      if (iceConnected()) {
        void audio.play().catch(() => undefined);
      } else if (iceState === "failed") {
        /* One ICE restart on a new path; after that, fail clearly. */
        if (!iceRestarted) {
          iceRestarted = true;
          try {
            /* Second chance: force the relay (TURN over TCP/TLS 443 also works on strict office networks). */
            const conf = p.getConfiguration();
            p.setConfiguration({ ...conf, iceTransportPolicy: "relay" });
            p.restartIce();
          } catch {
            /* unsupported */
          }
          window.setTimeout(() => {
            const cid = st.p === "in" ? st.call.call_id : st.p === "idle" ? null : st.id;
            if (cid && p.iceConnectionState === "failed") {
              void api("signal", { call_id: cid, kind: "end" }).catch(() => undefined);
              idle("تعذّر توصيل الصوت، تحقق من الشبكة");
            }
          }, 8000);
        } else {
          const cid = st.p === "in" ? st.call.call_id : st.p === "idle" ? null : st.id;
          if (cid) void api("signal", { call_id: cid, kind: "end" }).catch(() => undefined);
          idle("تعذّر توصيل الصوت، تحقق من الشبكة");
        }
      }
      render();
    };
    pc = p;
    return p;
  }

  async function flush() {
    if (!pc || !pc.remoteDescription) return;
    for (const c of pending) await pc.addIceCandidate(c).catch(() => undefined);
    pending = [];
  }

  async function apply(kind: string, payload: unknown) {
    if (kind === "end" || kind === "reject" || kind === "cancel") {
      idle(kind === "reject" ? "تم رفض المكالمة" : "انتهت المكالمة");
      return;
    }
    if (!pc) return;
    if (kind === "offer") {
      const desc = parseDesc(payload);
      if (!desc || pc.remoteDescription) return;
      await pc.setRemoteDescription(desc);
      await flush();
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      await gathered(pc, 3000);
      const s = st;
      if (s.p === "in") {
        await api("signal", { call_id: s.call.call_id, kind: "answer", payload: sigDesc(pc.localDescription || ans) });
        await api("signal", { call_id: s.call.call_id, kind: "accept" });
        st = { p: "act", id: s.call.call_id, name: s.call.caller_name || "عضو", at: Date.now() };
        startStats(s.call.call_id);
        render();
      }
    } else if (kind === "answer") {
      const desc = parseDesc(payload);
      if (!desc || pc.remoteDescription) return;
      await pc.setRemoteDescription(desc);
      await flush();
      const s = st;
      if (s.p === "out") {
        ringback.stopped = true;
        st = { p: "act", id: s.id, name: s.name, at: Date.now() };
        startStats(s.id);
        render();
      }
    } else if (kind === "candidate") {
      const cand = parseCand(payload);
      if (!cand) return;
      if (pc.remoteDescription) await pc.addIceCandidate(cand).catch(() => undefined);
      else pending.push(cand);
    }
  }

  function startSignalPoll() {
    window.clearInterval(signalTimer);
    signalTimer = window.setInterval(async () => {
      const s = st;
      if (s.p === "idle") return;
      try {
        const id = s.p === "in" ? s.call.call_id : s.id;
        const rows = await api<Sig[]>("poll", { call_id: id, after: lastSig });
        for (const r of rows) {
          lastSig = Math.max(lastSig, Number(r.id));
          if (r.sender_id === me) continue;
          await apply(r.kind, r.payload);
        }
      } catch {
        /* retry */
      }
    }, 1500);
  }

  async function call(peer: string, name: string) {
    if (st.p !== "idle") return;
    toast = "";
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = await api<{ call_id: string; me: string }>("start", { callee: peer });
      me = r.me || me;
      const p = mkPeer(r.call_id, await rtcConfig());
      stream.getTracks().forEach((t) => p.addTrack(t, stream as MediaStream));
      const offer = await p.createOffer();
      await p.setLocalDescription(offer);
      await gathered(p, 3000);
      await api("signal", { call_id: r.call_id, kind: "offer", payload: sigDesc(p.localDescription || offer) });
      panelOpen = false;
      st = { p: "out", id: r.call_id, name };
      ringback = { stopped: false };
      ringbackLoop(ringback);
      startSignalPoll();
      /* No answer within 45s: cancel and reset. */
      answerTimer = window.setTimeout(() => {
        if (st.p === "out") {
          void api("signal", { call_id: r.call_id, kind: "cancel" }).catch(() => undefined);
          idle("لم يتم الرد");
        }
      }, 45000);
      render();
    } catch (e) {
      cleanup();
      toast = e instanceof DOMException && e.name === "NotAllowedError" ? "الميكروفون غير مسموح" : "تعذّر بدء المكالمة";
      render();
    }
  }

  async function accept() {
    const s = st;
    if (s.p !== "in") return;
    ring.stopped = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const p = mkPeer(s.call.call_id, await rtcConfig());
      stream.getTracks().forEach((t) => p.addTrack(t, stream as MediaStream));
      startSignalPoll();
      const rows = await api<Sig[]>("poll", { call_id: s.call.call_id, after: 0 });
      for (const r of rows) {
        lastSig = Math.max(lastSig, Number(r.id));
        if (r.sender_id === me) continue;
        if (st.p !== "in") break;
        await apply(r.kind, r.payload);
      }
    } catch (e) {
      idle(e instanceof DOMException && e.name === "NotAllowedError" ? "الميكروفون غير مسموح" : "تعذّر قبول المكالمة");
    }
  }

  async function tickIncoming() {
    if (st.p !== "idle" || document.visibilityState !== "visible") return;
    try {
      const r = await api<{ me: string; incoming: Incoming | null }>("incoming");
      me = r.me || me;
      if (!enabled) {
        enabled = true;
        render();
      }
      if (r.incoming && st.p === "idle") {
        ring = { stopped: false };
        ringLoop(ring);
        st = { p: "in", call: r.incoming };
        render();
      }
    } catch (e) {
      const status = (e as { status?: number }).status;
      if ((status === 401 || status === 403 || status === 404) && enabled) {
        enabled = false;
        render();
      }
    }
  }

  window.setInterval(() => {
    if (st.p === "act") {
      const sub = document.getElementById("mcw-sub");
      if (sub) sub.textContent = iceConnected() ? fmt() : "جارٍ توصيل الصوت…";
    }
  }, 1000);
  void tickIncoming();
  window.setInterval(() => void tickIncoming(), 5000);
}
