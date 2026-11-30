/*
 * Drone Dinleyici: acoustic drone detection core.
 *
 * Multirotor drones have a recognisable acoustic signature: the blades produce
 * a tonal "blade passing frequency" (roughly 70-700 Hz) with a long, evenly
 * spaced harmonic comb, the motors add a high-pitched whine, and the sound is
 * continuous with a steady envelope. This file turns audio frames into those
 * cues and combines them into a probability. Pure JS, no DOM, so it also runs
 * under Node for tests.
 */
(function (root) {
  'use strict';

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k, b = a + half;
          const tr = re[b] * cr - im[b] * ci;
          const ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

  /** Per-frame spectral analysis for a given sample rate (~170 ms frames). */
  function createFrameAnalyzer(sampleRate) {
    let N = 1024;
    while (N < sampleRate * 0.17) N <<= 1;
    const binHz = sampleRate / N;
    const fMax = Math.min(8000, (sampleRate / 2) * 0.95);
    const nb = Math.floor(fMax / binHz);
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
    const re = new Float64Array(N), im = new Float64Array(N);
    const pw = new Float64Array(nb), avg = new Float64Array(nb), logp = new Float64Array(nb), white = new Float64Array(nb);
    const half = Math.max(4, Math.round(60 / binHz));
    const tmp = new Float64Array(2 * half + 1);
    const bin = (hz) => Math.max(1, Math.min(nb - 1, Math.round(hz / binHz)));
    const scale = 1 / (N * N);

    let primed = false;
    function reset() {
      primed = false;
    }

    function analyze(x, offset) {
      offset = offset || 0;
      let sum2 = 0;
      for (let i = 0; i < N; i++) {
        const idx = offset + i;
        const v = idx < x.length ? x[idx] : 0;
        sum2 += v * v;
        re[i] = v * win[i];
        im[i] = 0;
      }
      const rms = Math.sqrt(sum2 / N);
      fft(re, im);
      for (let k = 0; k < nb; k++) {
        const raw = (re[k] * re[k] + im[k] * im[k]) * scale + 1e-14;
        avg[k] = raw;
        const p = avg[k];
        pw[k] = p;
        logp[k] = 10 * Math.log10(p);
      }
      primed = true;
      // Spectral whitening: level above the local median (dB). Peaks stand out,
      // broadband noise sits around 0.
      for (let k = 0; k < nb; k++) {
        const lo = Math.max(0, k - half), hi = Math.min(nb - 1, k + half);
        const m = hi - lo + 1;
        for (let j = 0; j < m; j++) tmp[j] = logp[lo + j];
        const s = tmp.subarray(0, m).sort();
        white[k] = logp[k] - s[m >> 1];
      }

      // Band energy, flatness, centroid.
      const b20 = bin(20), b150 = bin(150), b6k = bin(6000);
      let eAll = 0, eMid = 0, lnSum = 0, cnt = 0, cNum = 0, cDen = 0;
      for (let k = b20; k < nb; k++) {
        eAll += pw[k];
        cNum += pw[k] * k * binHz;
        cDen += pw[k];
      }
      let ePeak = 0;
      for (let k = b150; k <= b6k; k++) {
        eMid += pw[k];
        if (white[k] > 10) ePeak += pw[k];
        lnSum += Math.log(pw[k]);
        cnt++;
      }
      const flatness = cnt ? Math.exp(lnSum / cnt) / (eMid / cnt) : 1;
      const peakRatio = eMid > 0 ? ePeak / eMid : 0;
      const bandRatio = eAll > 0 ? eMid / eAll : 0;
      const centroid = cDen > 0 ? cNum / cDen : 0;

      // Harmonic comb search for the blade passing frequency.
      const harmTop = Math.min(5000, fMax);
      function comb(f0) {
        const K = Math.min(16, Math.floor(harmTop / f0));
        let sc = 0, hits = 0;
        for (let k = 1; k <= K; k++) {
          const tol = 1 + Math.floor((k * f0 * 0.006) / binHz);
          const i0 = Math.round((k * f0) / binHz);
          let v = -99;
          for (let i = i0 - tol; i <= i0 + tol; i++) {
            if (i > 0 && i < nb && white[i] > v) v = white[i];
          }
          if (v > 10) hits++;
          sc += Math.min(v, 25) - 6;
        }
        return { score: sc, f0, hits, K };
      }
      // Coarse pass, then refine around the three best candidates.
      const coarse = [];
      for (let f0 = 70; f0 <= 700; f0 += binHz / 2) {
        if (Math.floor(harmTop / f0) < 3) break;
        coarse.push(comb(f0));
      }
      coarse.sort((p, q) => q.score - p.score);
      let best = coarse[0] || { score: -1e9, f0: 0, hits: 0, K: 0 };
      for (const cand of coarse.slice(0, 3)) {
        for (let d = -binHz / 2; d <= binHz / 2; d += binHz / 8) {
          const r = comb(cand.f0 + d);
          if (r.score > best.score) best = r;
        }
      }

      // Rotor spread: several rotors at slightly different speeds smear the upper
      // harmonics into wide bands; a single instrument gives thin lines.
      let spread = 0;
      if (best.hits >= 4) {
        let occ = 0, tot = 0;
        for (let k = 3; k * best.f0 < harmTop; k++) {
          const c = (k * best.f0) / binHz;
          const w = Math.max(3, Math.round(c * 0.05));
          const lo = Math.max(1, Math.round(c) - w), hi = Math.min(nb - 1, Math.round(c) + w);
          let top = -99;
          for (let i = lo; i <= hi; i++) if (white[i] > top) top = white[i];
          if (top > 10) {
            // Bins within 12 dB of the strongest one: a lone tone fills only its
            // window main lobe (~3 bins), a rotor cluster fills much more.
            const floor = Math.max(6, top - 12);
            let o = 0;
            for (let i = lo; i <= hi; i++) if (white[i] > floor) o++;
            const t = hi - lo + 1;
            occ += o;
            tot += t;
          }
        }
        spread = tot ? occ / tot : 0;
      }

      return {
        spread,
        rms,
        db: 20 * Math.log10(rms + 1e-9),
        f0: best.f0,
        hits: best.hits,
        hscore: best.score,
        flatness,
        peakRatio,
        bandRatio,
        centroid,
        spectrum: logp,
      };
    }

    return { N, hop: N >> 1, binHz, nb, sampleRate, analyze, reset };
  }

  const FEATURE_NAMES = ['persistence', 'continuity', 'harmonics', 'steadiness', 'band', 'tonality', 'pitch', 'rotors'];

  /** Combine ~2 s of frame features into drone cues and a probability. */
  function aggregate(frames) {
    const active = frames.filter((f) => f.db > -62);
    const out = { silent: false, prob: 0, f0: 0, hits: 0, db: -120, cues: {}, vec: null };
    if (frames.length) out.db = frames[frames.length - 1].db;
    if (!frames.length || active.length < Math.max(3, frames.length * 0.5)) {
      out.silent = true;
      return out;
    }
    const harmonic = active.filter((f) => f.hits >= 4);
    const a = harmonic.length / active.length;

    let good = 0, pairs = 0;
    for (let i = 1; i < active.length; i++) {
      const p = active[i - 1], q = active[i];
      pairs++;
      if (p.hits >= 4 && q.hits >= 4) {
        const r = Math.abs(Math.log(q.f0 / p.f0));
        if (r < 0.05 || Math.abs(r - Math.LN2) < 0.05) good++;
      }
    }
    const b = pairs ? good / pairs : 0;

    let hitSum = 0, peak = 0, band = 0, lin = 0, spr = 0;
    for (const f of active) {
      hitSum += f.hits;
      peak += f.peakRatio;
      band += f.bandRatio;
      lin += f.rms;
    }
    for (const f of harmonic) spr += f.spread;
    const n = active.length;
    const meanHits = hitSum / n;
    const meanRms = lin / n;
    let v = 0;
    for (const f of active) v += (f.rms - meanRms) ** 2;
    const cv = Math.sqrt(v / n) / (meanRms + 1e-12);

    const c = clamp01((meanHits - 2) / 8);
    const d = clamp01(1 - cv / 0.6);
    const e = clamp01((band / n - 0.3) / 0.5);
    const t = clamp01(peak / n / 0.5);

    const f0s = harmonic.map((f) => f.f0).sort((x, y) => x - y);
    const f0 = f0s.length ? f0s[f0s.length >> 1] : 0;
    const g = f0 >= 90 && f0 <= 650 ? 1 : 0.3;

    const r = clamp01((spr / (harmonic.length || 1) - 0.08) / 0.1);

    const z = -8.5 + 2.0 * a + 1.6 * b + 1.6 * c + 1.2 * d + 0.6 * e + 0.8 * t + 0.5 * g + 3.5 * r;
    out.prob = 1 / (1 + Math.exp(-z));
    out.f0 = f0;
    out.hits = meanHits;
    out.cues = { persistence: a, continuity: b, harmonics: c, steadiness: d, band: e, tonality: t, pitch: g, rotors: r };
    out.vec = [a, b, c, d, e, t, r, f0 ? clamp01(Math.log(f0 / 60) / Math.log(12)) : 0];
    return out;
  }

  /** k-nearest-neighbour vote over user-labelled cue vectors. */
  function knnProb(vec, examples, k) {
    k = k || 7;
    if (!vec || !examples) return null;
    const pos = examples.filter((e) => e.y === 1).length;
    if (!pos || pos === examples.length) return null;
    const d = examples
      .map((e) => {
        let s = 0;
        for (let i = 0; i < vec.length; i++) s += (vec[i] - e.v[i]) ** 2;
        return { s, y: e.y };
      })
      .sort((p, q) => p.s - q.s)
      .slice(0, k);
    let wSum = 0, ySum = 0;
    for (const x of d) {
      const w = 1 / (Math.sqrt(x.s) + 0.05);
      wSum += w;
      ySum += w * x.y;
    }
    return ySum / wSum;
  }

  /** A synthetic quadcopter clip (marked as synthetic in the UI) for demos and tests. */
  function synthDrone(sampleRate, seconds, opts) {
    opts = opts || {};
    const n = Math.floor(sampleRate * seconds);
    const out = new Float32Array(n);
    let seed = opts.seed || 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    const rotors = [188, 195, 203, 211];
    const phases = rotors.map(() => new Float64Array(18));
    const start = opts.start ?? 2, end = opts.end ?? seconds - 1;
    let pink = 0, low = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      // Background: wind-like rumble plus soft hiss.
      low = 0.995 * low + 0.005 * rnd();
      pink = 0.97 * pink + 0.03 * rnd();
      let s = 0.5 * low + 0.06 * pink + 0.004 * rnd();
      let env = 0;
      if (t > start && t < end) {
        env = Math.min(1, (t - start) / 1.5) * Math.min(1, (end - t) / 0.6);
      }
      if (env > 0) {
        let d = 0;
        for (let r = 0; r < rotors.length; r++) {
          const f = rotors[r] * (1 + 0.025 * Math.sin(2 * Math.PI * (0.31 + r * 0.07) * t + r));
          for (let h = 1; h <= 18; h++) {
            phases[r][h - 1] += (2 * Math.PI * f * h) / sampleRate;
            d += Math.sin(phases[r][h - 1]) / Math.pow(h, 0.8);
          }
        }
        d += 0.4 * Math.sin(2 * Math.PI * 4120 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t));
        s += env * 0.025 * d + env * 0.01 * pink;
      }
      out[i] = s;
    }
    return out;
  }

  const api = { fft, createFrameAnalyzer, aggregate, knnProb, synthDrone, FEATURE_NAMES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DroneDetector = api;
})(typeof self !== 'undefined' ? self : this);
