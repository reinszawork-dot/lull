/* Lull sound engine: generative, endless soundscapes made live with Web Audio. No audio files, works offline. */
window.Sound = (() => {
  let ctx = null, master = null;
  const buffers = {};
  const layers = {}; // id -> { gain, nodes, timers, vol }
  const listeners = new Set();
  // Sleep timer. The fade is scheduled on the audio clock so it lands on time even when the
  // phone slows the page's timers down; the timeout only tidies up afterwards.
  let timerEndsAt = 0, timerFade = 60, timerTimeout = null;
  // A silent looping <audio> element. While it plays, iPhones treat the page as media playback:
  // Web Audio then ignores the ring/silent switch and keeps going more reliably with the screen locked.
  let keepAlive = null, idleTimeout = null;

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 1;
      // Gentle limiter so stacked layers never clip.
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6; limiter.knee.value = 6; limiter.ratio.value = 6;
      limiter.attack.value = 0.005; limiter.release.value = 0.3;
      master.connect(limiter);
      limiter.connect(ctx.destination);
      ctx.onstatechange = () => {
        if (ctx.state === 'running') armFade();
        else if (active().length) wake();
      };
      armFade();
    }
    wake();
    unlockMedia();
    return ctx;
  }
  // iOS leaves the context 'interrupted' after a call, a lock or another app's audio; resume it.
  function wake() {
    if (!ctx || ctx.state === 'running' || ctx.state === 'closed') return;
    try { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); } catch {}
  }

  function silentWavUrl() {
    const rate = 8000, n = rate / 2, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }
  function unlockMedia() {
    clearTimeout(idleTimeout);
    try {
      if (!keepAlive) {
        keepAlive = document.createElement('audio');
        keepAlive.setAttribute('playsinline', '');
        keepAlive.setAttribute('x-webkit-airplay', 'deny');
        keepAlive.loop = true;
        keepAlive.src = silentWavUrl();
      }
      if (keepAlive.paused) { const p = keepAlive.play(); if (p && p.catch) p.catch(() => {}); }
    } catch {}
    if (!active().length) idleSoon();
  }
  function idleSoon() {
    clearTimeout(idleTimeout);
    idleTimeout = setTimeout(() => { if (!active().length && keepAlive) keepAlive.pause(); }, 10000);
  }

  // Seamless noise loop: render a little extra, then blend that tail over the start,
  // so the last sample of the loop runs straight on into the first (no click at the seam).
  function noise(type) {
    if (buffers[type]) return buffers[type];
    const sr = ctx.sampleRate, len = sr * 8, f = Math.floor(sr * 0.25);
    const buf = ctx.createBuffer(2, len, sr);
    const raw = new Float32Array(len + f);
    for (let ch = 0; ch < 2; ch++) {
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
      for (let i = 0; i < raw.length; i++) {
        const w = Math.random() * 2 - 1;
        if (type === 'white') raw[i] = w * 0.5;
        else if (type === 'pink') {
          b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
          b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
          raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11; b6 = w * 0.115926;
        } else { last = (last + 0.02 * w) / 1.02; raw[i] = last * 3.5; }
      }
      const d = buf.getChannelData(ch);
      d.set(raw.subarray(0, len));
      for (let i = 0; i < f; i++) {
        const t = (i / f) * Math.PI / 2;
        d[i] = raw[i] * Math.sin(t) + raw[len + i] * Math.cos(t);
      }
    }
    return (buffers[type] = buf);
  }
  function src(type) { const s = ctx.createBufferSource(); s.buffer = noise(type); s.loop = true; s.loopStart = 0; s.playbackRate.value = 0.97 + Math.random() * 0.06; return s; }
  function filt(type, freq, q = 0.7) { const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; return f; }
  function gainN(v) { const g = ctx.createGain(); g.gain.value = v; return g; }
  function lfo(freq, depth, param) { const o = ctx.createOscillator(); o.frequency.value = freq; const g = gainN(depth); o.connect(g); g.connect(param); o.start(); return o; }
  function chain(...n) { for (let i = 0; i < n.length - 1; i++) n[i].connect(n[i + 1]); return n[n.length - 1]; }
  function hold(param, t) {
    if (param.cancelAndHoldAtTime) param.cancelAndHoldAtTime(t);
    else { const v = param.value; param.cancelScheduledValues(t); param.setValueAtTime(v, t); }
  }

  // Short filtered noise burst (raindrop, crackle).
  function burst(out, { freq = 3000, q = 4, dur = 0.03, vol = 0.2, type = 'white' } = {}) {
    if (ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const s = ctx.createBufferSource(); s.buffer = noise(type);
    const f = filt('bandpass', freq, q);
    const g = gainN(0);
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    chain(s, f, g, out);
    s.start(t, Math.random() * 5); s.stop(t + dur + 0.05);
  }

  const builders = {
    rain(out) {
      const s = src('pink');
      chain(s, filt('highpass', 400), filt('lowpass', 7000), gainN(1.15), out);
      const s2 = src('white');
      const g2 = gainN(0.15);
      chain(s2, filt('bandpass', 5000, 0.5), g2, out);
      lfo(0.13, 0.05, g2.gain);
      s.start(); s2.start();
      const t = setInterval(() => { const n = 1 + Math.floor(Math.random() * 3); for (let i = 0; i < n; i++) burst(out, { freq: 1800 + Math.random() * 5000, q: 6, dur: 0.02 + Math.random() * 0.04, vol: 0.06 + Math.random() * 0.14 }); }, 70);
      return { nodes: [s, s2], timers: [t] };
    },
    ocean(out) {
      const s = src('brown');
      const lp = filt('lowpass', 500);
      const g = gainN(0.55);
      chain(s, lp, g, out);
      lfo(0.075, 0.42, g.gain);
      lfo(0.075, 380, lp.frequency);
      const s2 = src('pink');
      const g2 = gainN(0.08);
      chain(s2, filt('highpass', 1200), g2, out);
      lfo(0.075, 0.07, g2.gain);
      s.start(); s2.start();
      return { nodes: [s, s2], timers: [] };
    },
    wind(out) {
      const s = src('white');
      const bp = filt('bandpass', 450, 0.9);
      const g = gainN(1.0);
      chain(s, bp, g, out);
      lfo(0.045, 260, bp.frequency);
      lfo(0.031, 0.55, g.gain);
      const s2 = src('brown');
      chain(s2, filt('lowpass', 250), gainN(0.65), out);
      s.start(); s2.start();
      return { nodes: [s, s2], timers: [] };
    },
    fire(out) {
      const s = src('brown');
      const g = gainN(0.7);
      chain(s, filt('lowpass', 380), g, out);
      lfo(0.4, 0.15, g.gain);
      s.start();
      const t = setInterval(() => {
        if (Math.random() < 0.55) burst(out, { freq: 1200 + Math.random() * 3500, q: 2, dur: 0.008 + Math.random() * 0.02, vol: 0.1 + Math.random() * 0.4 });
        if (Math.random() < 0.04) for (let i = 0; i < 5; i++) setTimeout(() => burst(out, { freq: 2500, q: 1.5, dur: 0.01, vol: 0.25 }), i * 30 + Math.random() * 40);
      }, 90);
      return { nodes: [s], timers: [t] };
    },
    crickets(out) {
      const bed = src('pink');
      chain(bed, filt('lowpass', 900), gainN(0.3), out);
      bed.start();
      const chirp = (freq, pan) => {
        if (ctx.state !== 'running') return;
        const t0 = ctx.currentTime + 0.02;
        const o = ctx.createOscillator(); o.frequency.value = freq;
        const g = gainN(0);
        const p = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
        for (let i = 0; i < 3; i++) { const t = t0 + i * 0.06; g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.16, t + 0.01); g.gain.linearRampToValueAtTime(0, t + 0.04); }
        if (p) { p.pan.value = pan; chain(o, g, p, out); } else chain(o, g, out);
        o.start(t0); o.stop(t0 + 0.25);
      };
      const t1 = setInterval(() => chirp(4300 + Math.random() * 80, -0.6), 820);
      const t2 = setInterval(() => { if (Math.random() < 0.7) chirp(4700 + Math.random() * 80, 0.6); }, 1130);
      return { nodes: [bed], timers: [t1, t2] };
    },
    brown(out) {
      const s = src('brown');
      chain(s, filt('lowpass', 1200), gainN(0.9), out);
      s.start();
      return { nodes: [s], timers: [] };
    },
    drone(out) {
      const lp = filt('lowpass', 700);
      const g = gainN(0.12);
      chain(lp, g, out);
      lfo(0.05, 0.04, g.gain);
      const nodes = [110, 164.81, 220.5, 329.6].map((f, i) => {
        const o = ctx.createOscillator(); o.type = i % 2 ? 'triangle' : 'sine'; o.frequency.value = f;
        const og = gainN(i === 3 ? 0.25 : 0.6);
        lfo(0.03 + i * 0.011, 1.2, o.detune);
        chain(o, og, lp); o.start();
        return o;
      });
      return { nodes, timers: [] };
    },
  };

  function emit() { updateMediaSession(); listeners.forEach((fn) => fn(active())); }
  function active() { return Object.keys(layers); }

  function start(id, vol = 0.5) {
    ensure();
    if (layers[id]) return setVol(id, vol);
    // After a finished sleep timer the master is still faded down; bring it back up.
    if (!timerEndsAt && master.gain.value < 0.999) { hold(master.gain, ctx.currentTime); master.gain.setTargetAtTime(1, ctx.currentTime, 0.1); }
    const g = gainN(0);
    g.connect(master);
    const built = builders[id](g);
    g.gain.setTargetAtTime(vol, ctx.currentTime, 0.8);
    layers[id] = { gain: g, vol, ...built };
    emit();
  }
  function setVol(id, vol) { const l = layers[id]; if (!l) return; l.vol = vol; l.gain.gain.setTargetAtTime(vol, ctx.currentTime, 0.2); }
  function stop(id, fast) {
    const l = layers[id]; if (!l) return;
    delete layers[id];
    l.timers.forEach(clearInterval);
    l.gain.gain.setTargetAtTime(0, ctx.currentTime, fast ? 0.05 : 0.6);
    setTimeout(() => { l.nodes.forEach((n) => { try { n.stop(); } catch {} }); l.gain.disconnect(); }, fast ? 300 : 3000);
    // Nothing left playing: the timer goes too (the app clears its own timer at the same moment).
    if (!active().length) { clearTimeout(timerTimeout); timerTimeout = null; timerEndsAt = 0; idleSoon(); }
    emit();
  }
  function stopAll(fast) { active().forEach((id) => stop(id, fast)); }

  // Fade everything out over the last minute of the timer, then stop.
  function sleepTimer(mins) {
    clearTimeout(timerTimeout); timerTimeout = null;
    timerEndsAt = mins ? Date.now() + mins * 60000 : 0;
    timerFade = mins ? Math.min(60, mins * 30) : 60;
    armFade();
    if (mins) timerTimeout = setTimeout(timerDone, mins * 60000 + 300);
  }
  function armFade() {
    if (!ctx) return;
    const g = master.gain, now = ctx.currentTime;
    hold(g, now);
    if (!timerEndsAt) { g.setTargetAtTime(1, now, 0.1); return; }
    const left = (timerEndsAt - Date.now()) / 1000;
    if (left <= 0) { g.setTargetAtTime(0, now, 0.2); return; }
    const end = now + left, fadeStart = end - timerFade;
    if (fadeStart > now) { g.setTargetAtTime(1, now, 0.1); g.setValueAtTime(1, fadeStart); }
    else g.setValueAtTime(Math.min(1, left / timerFade), now);
    g.linearRampToValueAtTime(0, end);
  }
  function timerDone() {
    timerTimeout = null;
    if (!timerEndsAt) return;
    const left = timerEndsAt - Date.now();
    if (left > 0) { timerTimeout = setTimeout(timerDone, left + 300); return; }
    timerEndsAt = 0;
    stopAll(true); // the master stays faded down until a sound is started again, so there is no blip
  }

  function set(mix) { // { rain: 0.5, ... }
    Object.keys(layers).forEach((id) => { if (!(id in mix)) stop(id); });
    Object.entries(mix).forEach(([id, v]) => start(id, v));
  }
  // Soft bell for breathing phase changes.
  function chime(freq = 528, vol = 0.12) {
    ensure();
    const t = ctx.currentTime;
    [1, 2.01, 3.02].forEach((m, i) => {
      const o = ctx.createOscillator(); o.frequency.value = freq * m;
      const g = gainN(0);
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol / (i + 1), t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 2.2 - i * 0.4);
      chain(o, g, ctx.destination); o.start(t); o.stop(t + 2.5);
    });
  }

  // Lock-screen title and pause button, where the phone supports them.
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      const names = active().map((id) => (window.LULL?.sounds?.find((s) => s.id === id)?.name) || id);
      navigator.mediaSession.metadata = names.length ? new MediaMetadata({ title: names.join(' + '), artist: 'Lull' }) : null;
      navigator.mediaSession.playbackState = names.length ? 'playing' : 'none';
    } catch {}
  }
  try {
    navigator.mediaSession.setActionHandler('pause', () => stopAll());
    navigator.mediaSession.setActionHandler('stop', () => stopAll());
  } catch {}

  // Coming back to the app, or the next tap, restarts audio the phone paused in the meantime.
  function revive() {
    if (!ctx) return;
    if (timerEndsAt && Date.now() >= timerEndsAt) timerDone();
    if (active().length) { wake(); unlockMedia(); }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') revive(); });
  addEventListener('pageshow', revive);
  ['touchend', 'click', 'keydown'].forEach((ev) => addEventListener(ev, revive, { capture: true, passive: true }));

  return { start, stop, stopAll, setVol, set, sleepTimer, chime, active, vol: (id) => layers[id]?.vol, onChange: (fn) => listeners.add(fn), ensure };
})();
