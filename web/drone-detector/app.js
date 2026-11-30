/* Drone Dinleyici: user interface (microphone, file analysis, drawing, training). */
(function () {
  'use strict';
  const D = window.DroneDetector;
  const $ = (id) => document.getElementById(id);

  const FILE_RATE = 22050;
  const MAX_SECONDS = 15 * 60;
  const WINDOW_SEC = 2;
  const T_DRONE = 0.65;
  const T_MAYBE = 0.4;
  const ROWS = 256;
  const F_LO = 60;
  const STORE_KEY = 'droneDinleyici.examples.v1';

  const CUES = [
    ['rotors', 'Rotor yayılımı', 'Üst harmonikler birden çok rotor yüzünden kalın bant oluşturuyor mu'],
    ['persistence', 'Harmonik süreklilik', 'Çerçevelerin ne kadarında güçlü bir harmonik tarak var'],
    ['continuity', 'Frekans kararlılığı', 'Temel frekans ardışık çerçevelerde ne kadar sabit kalıyor'],
    ['harmonics', 'Harmonik zenginliği', 'Belirgin harmonik sayısı; drone\'larda 8–16 arası olur'],
    ['steadiness', 'Genlik düzgünlüğü', 'Ses seviyesi ne kadar sabit; konuşma ve darbeli sesler düşük puan alır'],
    ['tonality', 'Tonalite', 'Enerjinin gürültü yerine keskin tepelerde toplanma oranı'],
    ['band', 'Bant dağılımı', 'Enerjinin 150 Hz–6 kHz arasında olma oranı; rüzgâr ve araç uğultusu düşük kalır'],
    ['pitch', 'Frekans aralığı', 'Temel frekans tipik drone aralığında (90–650 Hz) mı'],
  ];

  // ---------- helpers ----------
  function fmtTime(s) {
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return m + ':' + (r < 10 ? '0' : '') + r.toFixed(1);
  }
  function stateFor(agg, p) {
    if (!agg || agg.silent) return 'idle';
    return p >= T_DRONE ? 'drone' : p >= T_MAYBE ? 'maybe' : 'clear';
  }
  const STATE_TEXT = {
    drone: ['Drone var', 'Drone sesi algılandı'],
    maybe: ['Olası drone', 'Drone benzeri ses'],
    clear: ['Drone yok', 'Drone imzası yok'],
    idle: ['Sinyal zayıf', 'Ses çok sessiz'],
  };

  // ---------- training examples ----------
  let examples = [];
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) examples = JSON.parse(raw).filter((e) => Array.isArray(e.v) && (e.y === 0 || e.y === 1));
  } catch (e) {
    examples = [];
  }
  function saveExamples() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(examples));
    } catch (e) {
      /* storage unavailable: examples last for this visit only */
    }
  }
  function combined(agg) {
    if (!agg || agg.silent) return 0;
    const k = D.knnProb(agg.vec, examples);
    return k == null ? agg.prob : 0.4 * agg.prob + 0.6 * k;
  }
  function renderCounts() {
    const pos = examples.filter((e) => e.y === 1).length;
    const neg = examples.length - pos;
    const ready = pos && neg ? ' · karar örnekleri kullanıyor' : pos || neg ? ' · iki tür de gerekli' : '';
    $('counts').textContent = pos + ' drone · ' + neg + ' diğer örnek' + ready;
  }

  // ---------- verdict panel ----------
  const cueList = $('cueList');
  const cueEls = {};
  for (const [key, name, desc] of CUES) {
    const li = document.createElement('li');
    li.className = 'cue';
    li.innerHTML = '<span class="name"></span><span class="val">–</span><span class="bar"><b></b></span><p></p>';
    li.querySelector('.name').textContent = name;
    li.querySelector('p').textContent = desc;
    cueList.appendChild(li);
    cueEls[key] = { val: li.querySelector('.val'), bar: li.querySelector('b') };
  }

  function showVerdict(o) {
    const st = o.state;
    $('verdict').dataset.state = st;
    $('big').textContent = o.big || STATE_TEXT[st][0];
    $('chipText').textContent = o.chip || STATE_TEXT[st][1];
    $('chip').classList.toggle('live', !!o.live);
    if (o.sub != null) $('sub').textContent = o.sub;
    const p = o.prob == null ? null : o.prob;
    $('meterBar').style.width = p == null ? '0' : Math.round(p * 100) + '%';
    $('rProb').textContent = p == null ? '–' : '%' + Math.round(p * 100);
    const agg = o.agg;
    const hasF0 = agg && !agg.silent && agg.f0 && agg.cues.persistence > 0.2;
    $('rF0').innerHTML = hasF0 ? Math.round(agg.f0) + ' <small>Hz</small>' : '–';
    $('rHits').textContent = agg && !agg.silent ? agg.hits.toFixed(1) : '–';
    $('rDb').innerHTML = agg ? Math.round(agg.db) + ' <small>dBFS</small>' : '–';
    for (const [key] of CUES) {
      const v = agg && !agg.silent ? agg.cues[key] : null;
      cueEls[key].val.textContent = v == null ? '–' : '%' + Math.round(v * 100);
      cueEls[key].bar.style.width = v == null ? '0' : Math.round(v * 100) + '%';
    }
  }

  function showError(msg) {
    const el = $('error');
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  // ---------- drawing ----------
  const spec = $('spec');
  const probc = $('probc');
  const sctx = spec.getContext('2d');
  const pctx = probc.getContext('2d');
  const LUT = (() => {
    const stops = [
      [0, [7, 12, 16]],
      [0.3, [18, 50, 71]],
      [0.55, [31, 122, 122]],
      [0.78, [224, 160, 48]],
      [1, [255, 243, 208]],
    ];
    const lut = new Uint8ClampedArray(256 * 3);
    for (let i = 0; i < 256; i++) {
      const v = i / 255;
      let j = 0;
      while (j < stops.length - 2 && v > stops[j + 1][0]) j++;
      const [a, ca] = stops[j], [b, cb] = stops[j + 1];
      const t = (v - a) / (b - a);
      for (let c = 0; c < 3; c++) lut[i * 3 + c] = ca[c] + (cb[c] - ca[c]) * t;
    }
    return lut;
  })();

  function sizeCanvases() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const c of [spec, probc]) {
      const w = Math.max(1, Math.round(c.clientWidth * dpr));
      const h = Math.max(1, Math.round(c.clientHeight * dpr));
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
    }
  }

  let fHi = 8000;
  function rowMap(fa) {
    fHi = fa.nb * fa.binHz;
    const map = new Int32Array((ROWS + 1) * 1);
    for (let r = 0; r <= ROWS; r++) {
      const f = F_LO * Math.pow(fHi / F_LO, 1 - r / ROWS);
      map[r] = Math.min(fa.nb - 1, Math.max(1, Math.round(f / fa.binHz)));
    }
    return map;
  }
  function toRows(spectrum, map) {
    const out = new Float32Array(ROWS);
    for (let r = 0; r < ROWS; r++) {
      const hi = map[r], lo = map[r + 1];
      let m = -200;
      for (let k = lo; k <= hi; k++) if (spectrum[k] > m) m = spectrum[k];
      out[r] = m;
    }
    return out;
  }
  const yOfFreq = (f, H) => (1 - Math.log(f / F_LO) / Math.log(fHi / F_LO)) * H;

  function drawAxes() {
    const axes = $('axes');
    axes.textContent = '';
    const H = spec.clientHeight;
    for (const f of [100, 250, 500, 1000, 2000, 4000, 8000]) {
      if (f > fHi) continue;
      const y = yOfFreq(f, H);
      if (y < 6 || y > H - 8) continue;
      const s = document.createElement('span');
      s.className = 'axis';
      s.style.top = y - 7 + 'px';
      s.textContent = f >= 1000 ? f / 1000 + ' kHz' : f + ' Hz';
      axes.appendChild(s);
    }
  }

  function columnImage(rows, ref) {
    const img = sctx.createImageData(1, ROWS);
    for (let r = 0; r < ROWS; r++) {
      const v = Math.max(0, Math.min(255, Math.round(((rows[r] - (ref - 70)) / 70) * 255)));
      img.data[r * 4] = LUT[v * 3];
      img.data[r * 4 + 1] = LUT[v * 3 + 1];
      img.data[r * 4 + 2] = LUT[v * 3 + 2];
      img.data[r * 4 + 3] = 255;
    }
    return img;
  }

  function drawProb(probs, xOf, count) {
    const W = probc.width, H = probc.height;
    pctx.fillStyle = '#070c10';
    pctx.fillRect(0, 0, W, H);
    const pad = 4 * (W / probc.clientWidth || 1);
    const y = (p) => H - pad - p * (H - 2 * pad);
    pctx.setLineDash([4, 4]);
    pctx.lineWidth = 1;
    pctx.strokeStyle = 'rgba(255,107,94,0.85)';
    pctx.beginPath();
    pctx.moveTo(0, y(T_DRONE));
    pctx.lineTo(W, y(T_DRONE));
    pctx.stroke();
    pctx.strokeStyle = 'rgba(240,165,49,0.35)';
    pctx.beginPath();
    pctx.moveTo(0, y(T_MAYBE));
    pctx.lineTo(W, y(T_MAYBE));
    pctx.stroke();
    pctx.setLineDash([]);
    if (!count) return;
    pctx.beginPath();
    pctx.moveTo(xOf(0), H);
    for (let i = 0; i < count; i++) pctx.lineTo(xOf(i), y(probs[i]));
    pctx.lineTo(xOf(count - 1), H);
    pctx.closePath();
    pctx.fillStyle = 'rgba(255,210,122,0.22)';
    pctx.fill();
    pctx.beginPath();
    for (let i = 0; i < count; i++) (i ? pctx.lineTo : pctx.moveTo).call(pctx, xOf(i), y(probs[i]));
    pctx.strokeStyle = '#ffd27a';
    pctx.lineWidth = 2 * (W / probc.clientWidth || 1);
    pctx.stroke();
  }

  // ---------- file analysis ----------
  let fileResult = null; // {samples, sr, fa, frames, aggs, probs, name, duration}
  let job = 0;

  async function decodeToMono(arrayBuffer) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('Bu tarayıcı Web Audio desteklemiyor.');
    const ctx = new AC();
    let decoded;
    try {
      decoded = await new Promise((res, rej) => {
        const p = ctx.decodeAudioData(arrayBuffer, res, rej);
        if (p && p.then) p.then(res, rej);
      });
    } finally {
      if (ctx.close) ctx.close().catch(() => {});
    }
    const seconds = Math.min(decoded.duration, MAX_SECONDS);
    const length = Math.max(1, Math.ceil(seconds * FILE_RATE));
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const off = new OAC(1, length, FILE_RATE);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    return { samples: rendered.getChannelData(0).slice(), truncated: decoded.duration > MAX_SECONDS, full: decoded.duration };
  }

  async function analyzeSamples(samples, sr, name, note) {
    const my = ++job;
    stopPlayback();
    const fa = D.createFrameAnalyzer(sr);
    const map = rowMap(fa);
    const frames = [];
    const rows = [];
    $('progress').hidden = false;
    $('playBtn').hidden = true;
    showVerdict({ state: 'idle', big: 'Analiz ediliyor', chip: 'Çalışıyor', sub: name, prob: null, agg: null, live: true });
    const total = Math.max(1, Math.floor((samples.length - fa.N) / fa.hop) + 1);
    for (let o = 0, i = 0; i < total; o += fa.hop, i++) {
      const f = fa.analyze(samples, o);
      rows.push(toRows(f.spectrum, map));
      f.spectrum = null;
      frames.push(f);
      if (i % 40 === 39) {
        $('progressBar').style.width = Math.round((i / total) * 100) + '%';
        await new Promise((r) => setTimeout(r, 0));
        if (my !== job) return;
      }
    }
    $('progress').hidden = true;
    const M = Math.max(4, Math.round((WINDOW_SEC * sr) / fa.hop));
    const aggs = frames.map((_, i) => {
      const a = Math.max(0, i - (M >> 1));
      return D.aggregate(frames.slice(a, Math.min(frames.length, a + M)));
    });
    fileResult = { samples, sr, fa, frames, rows, aggs, probs: null, name, note, duration: samples.length / sr };
    lastMic = null;
    scoreFile();
    $('playBtn').hidden = false;
    $('playBtn').textContent = 'Oynat';
    $('scopeTitle').textContent = 'Spektrogram · ' + name;
  }

  function scoreFile() {
    const r = fileResult;
    if (!r) return;
    r.probs = r.aggs.map(combined);
    const t = (i) => (i * r.fa.hop + r.fa.N / 2) / r.sr;
    // Longest stretch above the drone threshold.
    let best = null, start = -1, total = 0;
    for (let i = 0; i <= r.probs.length; i++) {
      const on = i < r.probs.length && r.probs[i] >= T_DRONE;
      if (on && start < 0) start = i;
      if (!on && start >= 0) {
        const seg = [t(start), t(i - 1)];
        total += seg[1] - seg[0];
        if (!best || seg[1] - seg[0] > best[1] - best[0]) best = seg;
        start = -1;
      }
    }
    let peak = 0, peakI = 0;
    r.probs.forEach((p, i) => {
      if (p > peak) {
        peak = p;
        peakI = i;
      }
    });
    const allSilent = r.aggs.every((a) => a.silent);
    let state, sub;
    const dur = r.duration.toFixed(1) + ' sn';
    if (allSilent) {
      state = 'idle';
      sub = r.name + ' · ' + dur + ' · ses seviyesi analiz için çok düşük.';
    } else if (best && best[1] - best[0] >= 0.8) {
      state = 'drone';
      sub = r.name + ' · ' + dur + ' · drone imzası ' + fmtTime(best[0]) + ' – ' + fmtTime(best[1]) + ' arasında.';
    } else if (peak >= T_MAYBE) {
      state = 'maybe';
      sub = r.name + ' · ' + dur + ' · en güçlü drone benzeri bölüm ' + fmtTime(t(peakI)) + ' civarında.';
    } else {
      state = 'clear';
      sub = r.name + ' · ' + dur + ' · hiçbir bölümde drone imzası bulunmadı.';
    }
    if (r.note) sub += ' ' + r.note;
    r.summary = { state, sub, prob: peak, agg: r.aggs[peakI] };
    showVerdict(r.summary);
    $('fileSummary').textContent =
      total > 0 ? 'Eşiği aşan toplam süre: ' + total.toFixed(1) + ' sn (dosyanın %' + Math.round((total / r.duration) * 100) + "'i)" : '';
    $('timeLabel').textContent = fmtTime(0) + ' / ' + fmtTime(r.duration);
    drawFile();
  }

  function drawFile() {
    const r = fileResult;
    if (!r || mic) return;
    sizeCanvases();
    drawAxes();
    const F = r.rows.length;
    const W = spec.width, H = spec.height;
    const cols = Math.min(F, 2400);
    let ref = -200;
    for (const row of r.rows) for (let k = 0; k < ROWS; k++) if (row[k] > ref) ref = row[k];
    const img = sctx.createImageData(cols, ROWS);
    for (let x = 0; x < cols; x++) {
      const a = Math.floor((x * F) / cols), b = Math.max(a + 1, Math.floor(((x + 1) * F) / cols));
      for (let row = 0; row < ROWS; row++) {
        let m = -200;
        for (let f = a; f < b; f++) if (r.rows[f][row] > m) m = r.rows[f][row];
        const v = Math.max(0, Math.min(255, Math.round(((m - (ref - 70)) / 70) * 255)));
        const o = (row * cols + x) * 4;
        img.data[o] = LUT[v * 3];
        img.data[o + 1] = LUT[v * 3 + 1];
        img.data[o + 2] = LUT[v * 3 + 2];
        img.data[o + 3] = 255;
      }
    }
    const off = document.createElement('canvas');
    off.width = cols;
    off.height = ROWS;
    off.getContext('2d').putImageData(img, 0, 0);
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(off, 0, 0, W, H);
    // Detected blade passing frequency.
    sctx.fillStyle = '#6fd3c1';
    const dot = Math.max(1.5, W / 700);
    for (let i = 0; i < F; i++) {
      const f = r.frames[i];
      if (f.hits < 4 || f.db < -62) continue;
      sctx.fillRect((i / F) * W, (yOfFreq(f.f0, spec.clientHeight) / spec.clientHeight) * H - dot / 2, dot, dot);
    }
    drawProb(r.probs, (i) => (i / Math.max(1, F - 1)) * probc.width, F);
  }

  // ---------- playback ----------
  let audioCtx = null, player = null, playStart = 0, playOffset = 0, raf = 0;
  function getCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  function stopPlayback(keepOffset) {
    if (player) {
      player.onended = null;
      try {
        player.stop();
      } catch (e) {
        /* already stopped */
      }
      if (keepOffset && audioCtx) playOffset += audioCtx.currentTime - playStart;
      player = null;
    }
    if (!keepOffset) playOffset = 0;
    cancelAnimationFrame(raf);
    $('playBtn').textContent = 'Oynat';
    $('playhead').hidden = !keepOffset;
    if (fileResult && !keepOffset && fileResult.summary) showVerdict(fileResult.summary);
  }
  function startPlayback() {
    const r = fileResult;
    if (!r) return;
    const ctx = getCtx();
    const buf = ctx.createBuffer(1, r.samples.length, r.sr);
    buf.getChannelData(0).set(r.samples);
    player = ctx.createBufferSource();
    player.buffer = buf;
    player.connect(ctx.destination);
    if (playOffset >= r.duration) playOffset = 0;
    player.start(0, playOffset);
    playStart = ctx.currentTime;
    player.onended = () => stopPlayback();
    $('playBtn').textContent = 'Durdur';
    $('playhead').hidden = false;
    const step = () => {
      if (!player) return;
      const t = Math.min(r.duration, playOffset + ctx.currentTime - playStart);
      showAt(t, true);
      raf = requestAnimationFrame(step);
    };
    step();
  }
  function showAt(t, live) {
    const r = fileResult;
    $('playhead').style.left = (t / r.duration) * 100 + '%';
    $('timeLabel').textContent = fmtTime(t) + ' / ' + fmtTime(r.duration);
    const i = Math.max(0, Math.min(r.aggs.length - 1, Math.round((t * r.sr - r.fa.N / 2) / r.fa.hop)));
    const agg = r.aggs[i], p = r.probs[i];
    showVerdict({ state: stateFor(agg, p), prob: agg.silent ? null : p, agg, live, sub: r.summary.sub });
  }
  $('playBtn').addEventListener('click', () => {
    if (player) stopPlayback(true);
    else startPlayback();
  });
  $('scopeFrame').addEventListener('click', (ev) => {
    if (!fileResult || mic) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    const t = ((ev.clientX - rect.left) / rect.width) * fileResult.duration;
    const playing = !!player;
    stopPlayback(true);
    playOffset = Math.max(0, Math.min(fileResult.duration, t));
    showAt(playOffset, false);
    if (playing) startPlayback();
  });

  // ---------- microphone ----------
  let mic = null; // {ctx, stream, analyser, fa, map, buf, frames, aggs, probs, timer, ref, smooth}
  async function startMic() {
    showError('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError('Bu sayfada mikrofona erişilemiyor. Sayfayı HTTPS üzerinden aç ya da ses dosyası yükle.');
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (e) {
      showError(
        e && e.name === 'NotAllowedError'
          ? 'Mikrofon izni verilmedi. Tarayıcının adres çubuğundan izni açıp tekrar dene ya da ses dosyası yükle.'
          : 'Mikrofon açılamadı (' + ((e && e.name) || 'bilinmeyen hata') + '). Ses dosyası yükleyerek de test edebilirsin.'
      );
      return;
    }
    job++;
    stopPlayback();
    fileResult = null;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const fa = D.createFrameAnalyzer(ctx.sampleRate);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = fa.N;
    analyser.smoothingTimeConstant = 0;
    ctx.createMediaStreamSource(stream).connect(analyser);
    mic = {
      ctx, stream, analyser, fa, map: rowMap(fa), buf: new Float32Array(fa.N),
      frames: [], aggs: [], probs: [], ref: -200, smooth: 0,
      M: Math.max(4, Math.round((WINDOW_SEC * ctx.sampleRate) / fa.hop)),
    };
    sizeCanvases();
    drawAxes();
    sctx.fillStyle = '#070c10';
    sctx.fillRect(0, 0, spec.width, spec.height);
    $('micBtn').classList.add('on');
    $('micLabel').textContent = 'Dinlemeyi durdur';
    $('playBtn').hidden = true;
    $('playhead').hidden = true;
    $('fileSummary').textContent = '';
    $('scopeTitle').textContent = 'Spektrogram · canlı mikrofon';
    $('timeLabel').textContent = 'Kanal: ' + Math.round(ctx.sampleRate / 1000) + ' kHz';
    mic.timer = setInterval(micTick, Math.round((fa.hop / ctx.sampleRate) * 1000));
  }
  function stopMic() {
    if (!mic) return;
    clearInterval(mic.timer);
    mic.stream.getTracks().forEach((t) => t.stop());
    mic.ctx.close().catch(() => {});
    lastMic = { aggs: mic.aggs.slice() };
    mic = null;
    $('micBtn').classList.remove('on');
    $('micLabel').textContent = 'Mikrofonu dinle';
    $('scopeTitle').textContent = 'Spektrogram';
    showVerdict({ state: 'idle', big: 'Durduruldu', chip: 'Mikrofon kapalı', sub: 'Tekrar dinlemek için mikrofonu başlat ya da dosya yükle.', prob: null, agg: null });
  }
  let lastMic = null;

  function micTick() {
    const m = mic;
    if (!m) return;
    m.analyser.getFloatTimeDomainData(m.buf);
    const f = m.fa.analyze(m.buf, 0);
    const rows = toRows(f.spectrum, m.map);
    f.spectrum = null;
    m.frames.push(f);
    if (m.frames.length > m.M) m.frames.shift();
    const agg = D.aggregate(m.frames);
    m.aggs.push(agg);
    if (m.aggs.length > 90) m.aggs.shift();
    const p = combined(agg);
    m.smooth = agg.silent ? 0 : 0.6 * m.smooth + 0.4 * p;
    m.probs.push(m.smooth);

    // Scroll the spectrogram and draw the newest column.
    sizeCanvases();
    const W = spec.width, H = spec.height;
    const colW = Math.max(2, Math.round(W / 300));
    let rmax = -200;
    for (let k = 0; k < ROWS; k++) if (rows[k] > rmax) rmax = rows[k];
    m.ref = Math.max(rmax, m.ref - 0.15);
    sctx.drawImage(spec, -colW, 0);
    const off = document.createElement('canvas');
    off.width = 1;
    off.height = ROWS;
    off.getContext('2d').putImageData(columnImage(rows, m.ref), 0, 0);
    sctx.imageSmoothingEnabled = false;
    sctx.drawImage(off, W - colW, 0, colW, H);
    if (f.hits >= 4 && f.db > -62) {
      sctx.fillStyle = '#6fd3c1';
      sctx.fillRect(W - colW, (yOfFreq(f.f0, spec.clientHeight) / spec.clientHeight) * H - colW / 2, colW, colW);
    }
    const n = Math.ceil(W / colW);
    if (m.probs.length > n) m.probs.splice(0, m.probs.length - n);
    const cnt = m.probs.length;
    drawProb(m.probs, (i) => W - (cnt - 1 - i) * colW - colW / 2, cnt);

    const state = stateFor(agg, m.smooth);
    showVerdict({
      state,
      prob: agg.silent ? null : m.smooth,
      agg,
      live: true,
      sub: agg.silent
        ? 'Ortam çok sessiz ya da mikrofon sesi almıyor.'
        : state === 'drone'
          ? 'Çok rotorlu pervane sesine benzeyen sürekli bir harmonik imza duyuluyor.'
          : state === 'maybe'
            ? 'Drone\'a benzer tonlu bir ses var; birkaç saniye daha dinleniyor.'
            : 'Dinleniyor. Drone imzası duyulmuyor.',
    });
  }

  $('micBtn').addEventListener('click', () => (mic ? stopMic() : startMic()));

  // ---------- file input ----------
  async function handleFile(file) {
    if (!file) return;
    showError('');
    if (mic) stopMic();
    showVerdict({ state: 'idle', big: 'Dosya okunuyor', chip: 'Çalışıyor', sub: file.name, prob: null, agg: null, live: true });
    try {
      const buf = await file.arrayBuffer();
      const res = await decodeToMono(buf);
      const note = res.truncated ? '(Yalnızca ilk 15 dakika analiz edildi.)' : '';
      await analyzeSamples(res.samples, FILE_RATE, file.name, note);
    } catch (e) {
      showVerdict({ state: 'idle', big: 'Okunamadı', chip: 'Hata', sub: file.name, prob: null, agg: null });
      showError('Bu dosya çözülemedi. WAV, MP3, OGG, M4A ya da FLAC biçiminde bir ses dosyası dene.');
    }
  }
  $('fileInput').addEventListener('change', (e) => {
    handleFile(e.target.files && e.target.files[0]);
    e.target.value = '';
  });
  const drop = $('drop');
  ['dragenter', 'dragover'].forEach((t) =>
    drop.addEventListener(t, (e) => {
      e.preventDefault();
      drop.classList.add('over');
    })
  );
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    handleFile(e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  function loadDemo() {
    if (mic) stopMic();
    showError('');
    const samples = D.synthDrone(FILE_RATE, 9, { start: 2.5, end: 8.4 });
    analyzeSamples(samples, FILE_RATE, 'Örnek: sentetik quadcopter (2,5 sn ortam + drone)', '');
  }
  $('demoBtn').addEventListener('click', loadDemo);

  // ---------- training ----------
  function teach(label) {
    let src = [];
    if (mic) src = mic.aggs.slice(-70);
    else if (lastMic) src = lastMic.aggs.slice(-70);
    else if (fileResult) src = fileResult.aggs.filter((_, i) => i % 3 === 0);
    src = src.filter((a) => !a.silent && a.vec);
    if (!src.length) {
      showError('Önce bir ses dosyası analiz et ya da mikrofonla birkaç saniye dinle.');
      return;
    }
    showError('');
    for (const a of src) examples.push({ v: a.vec.map((x) => +x.toFixed(4)), y: label });
    if (examples.length > 1500) examples = examples.slice(-1500);
    saveExamples();
    renderCounts();
    if (fileResult && !mic) scoreFile();
  }
  $('teachYes').addEventListener('click', () => teach(1));
  $('teachNo').addEventListener('click', () => teach(0));
  $('teachReset').addEventListener('click', () => {
    examples = [];
    saveExamples();
    renderCounts();
    if (fileResult && !mic) scoreFile();
  });

  let resizeT = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (!mic) drawFile();
      else {
        sizeCanvases();
        drawAxes();
      }
    }, 120);
  });

  renderCounts();
  showVerdict({ state: 'idle', big: 'Bekleniyor', chip: 'Hazır', sub: 'Mikrofonu başlat ya da bir ses dosyası yükle.', prob: null, agg: null });
  sizeCanvases();
  drawProb([], () => 0, 0);
  // Open with a worked example so the page shows what it does.
  setTimeout(loadDemo, 50);
})();
