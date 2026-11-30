// Sanity checks for detector.js with synthetic signals: node test/detector.test.js
const D = require('../detector.js');
const sr = 22050;
let seed = 7;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
const gen = (sec, fn) => { const o = new Float32Array(sr * sec); for (let i = 0; i < o.length; i++) o[i] = fn(i / sr); return o; };

function meanProb(x) {
  const fa = D.createFrameAnalyzer(sr);
  const M = Math.round((2 * sr) / fa.hop);
  const fr = [];
  for (let o = 0; o + fa.N <= x.length; o += fa.hop) fr.push(fa.analyze(x, o));
  let s = 0, n = 0;
  for (let i = M; i <= fr.length; i += 2) { s += D.aggregate(fr.slice(i - M, i)).prob; n++; }
  return s / n;
}

const cases = [
  ['sentetik drone', D.synthDrone(sr, 8, { start: 0.2, end: 7.9 }), (p) => p > 0.65],
  ['beyaz gürültü', gen(6, () => 0.1 * rnd()), (p) => p < 0.2],
  ['pembe gürültü', (() => { let p = 0; return gen(6, () => (p = 0.98 * p + 0.02 * rnd()) * 2); })(), (p) => p < 0.2],
  ['piyano notaları', (() => { const nt = [262, 330, 392, 523, 440, 349, 294, 247]; return gen(6, (t) => { const k = Math.floor(t / 0.5), tt = t - k * 0.5; let s = 0; for (let h = 1; h < 12; h++) s += Math.sin(2 * Math.PI * nt[k % 8] * h * tt) / h ** 1.3; return 0.1 * s * Math.exp(-3 * tt) + 0.002 * rnd(); }); })(), (p) => p < 0.4],
  ['araç motoru', (() => { let p = 0; return gen(6, (t) => { let s = 0; for (let h = 1; h < 10; h++) s += Math.sin(2 * Math.PI * 35 * h * t) / h; p = 0.9 * p + 0.1 * rnd(); return 0.1 * s + 0.2 * p; }); })(), (p) => p < 0.2],
  ['sessizlik', gen(4, () => 0.0001 * rnd()), (p) => p === 0],
];

let failed = 0;
for (const [name, x, ok] of cases) {
  const p = meanProb(x);
  const pass = ok(p);
  if (!pass) failed++;
  console.log((pass ? 'OK   ' : 'FAIL ') + name.padEnd(18) + ' olasılık ' + p.toFixed(2));
}
process.exit(failed ? 1 : 0);
