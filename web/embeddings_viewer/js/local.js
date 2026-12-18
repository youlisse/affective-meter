/* local.js — la version en ligne (GitHub Pages), sans serveur : le modèle tourne ICI, dans le navigateur, et les sons du visiteur
   ne quittent pas sa machine. N'est chargé que dans site/ (branche gh-pages).
   Mêmes étapes que affective_prediction/predict.py : mono, 48 kHz, 10 premières secondes, sonie en LUFS ; le reste
   (spectrogramme, CLAP, KRR) est dans model/part*.bin (converti en ONNX), et la banque de légendes (81 862 plongements
   float16 + leurs notes) dans model/bank*.bin : empiler(), mappe() et corriger() refont predict.py, à changer ensemble. */
const SR = 48000,
  N = 480000;
const root = new URL('../', import.meta.url); // la racine du site (ce module est dans js/)

let ort = null,
  session = null,
  corr = null,
  bank = null,
  lufs = -23,
  loading = null;

/* télécharge le modèle (en morceaux : GitHub refuse les fichiers de plus de 100 Mo), le garde en cache, ouvre la session */
export function load(onProgress) {
  return (loading ||= (async () => {
    const info = await (await fetch(new URL('model/model.json', root), { cache: 'no-cache' })).json();
    lufs = info.lufs;
    corr = await (await fetch(new URL('model/correction.json', root), { cache: 'no-cache' })).json();
    const name = 'affective-meter-' + info.version + '-' + info.bank.version;
    const cache = await window.caches?.open(name).catch(() => null);
    window.caches
      ?.keys()
      .then(ks => ks.filter(k => k.startsWith('affective-meter-') && k !== name).forEach(k => caches.delete(k)));
    const total = info.bytes + info.bank.bytes;
    let done = 0;
    const grab = async (parts, version, buf) => {
      // morceaux bout à bout dans buf (cache du navigateur d'abord)
      let off = 0;
      for (const part of parts) {
        const url = new URL('model/' + part + '?v=' + version, root).href;
        const hit = await cache?.match(url);
        const res = hit || (await fetch(url));
        if (!res.ok) throw new Error('download failed (HTTP ' + res.status + ')');
        if (!hit) cache?.put(url, res.clone()).catch(() => {}); // pas de place : on retéléchargera la prochaine fois
        for (const reader = res.body.getReader(); ;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          buf.set(value, off);
          off += value.length;
          done += value.length;
          onProgress?.(done / total);
        }
      }
      return buf;
    };
    const buf = await grab(info.parts, info.version, new Uint8Array(info.bytes));
    const T = await grab(info.bank.parts, info.bank.version, new Uint8Array(info.bank.bytes));
    const notes = new Float32Array(
      await (await fetch(new URL('model/bank_notes.bin?v=' + info.bank.version, root))).arrayBuffer()
    );
    bank = { T: new Uint16Array(T.buffer), notes, d: info.bank.d, half: halfTable() };
    ort = await import('../lib/ort/ort.wasm.min.mjs');
    ort.env.wasm.wasmPaths = new URL('lib/ort/', root).href;
    ort.env.wasm.proxy = true; // le calcul dans un Worker : la page ne fige pas
    ort.env.wasm.numThreads = 1; // GitHub Pages ne permet pas les threads (pas d'en-têtes COOP / COEP)
    session = await ort.InferenceSession.create(buf);
  })().catch(e => {
    loading = null;
    throw e;
  }));
}

/* ── préparation du son ───────────────────────────────────────────────────── */
function biquad(x, [b0, b1, b2, a0, a1, a2]) {
  const y = new Float64Array(x.length);
  for (let i = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

/* sonie intégrée ITU-R BS.1770, comme pyloudnorm : filtre K (aigus +4 dB à 1500 Hz, passe-haut 38 Hz), blocs de 400 ms, deux seuils */
function loudness(x) {
  const A = 10 ** (4 / 40),
    s = (2 * Math.PI * 1500) / SR,
    c = Math.cos(s),
    r = (2 * Math.sqrt(A) * Math.sin(s)) / (2 * Math.SQRT1_2);
  const h = (2 * Math.PI * 38) / SR,
    c2 = Math.cos(h),
    al = Math.sin(h); // Q = 0,5 → alpha = sin(w0)
  const y = biquad(
    biquad(x, [
      A * (A + 1 + (A - 1) * c + r),
      -2 * A * (A - 1 + (A + 1) * c),
      A * (A + 1 + (A - 1) * c - r),
      A + 1 - (A - 1) * c + r,
      2 * (A - 1 - (A + 1) * c),
      A + 1 - (A - 1) * c - r
    ]),
    [(1 + c2) / 2, -(1 + c2), (1 + c2) / 2, 1 + al, -2 * c2, 1 - al]
  );
  const z = [],
    blocks = Math.round((y.length / SR - 0.4) / 0.1) + 1;
  for (let j = 0; j < blocks; j++) {
    let sum = 0;
    for (
      let i = Math.floor(0.4 * j * 0.25 * SR), up = Math.min(y.length, Math.floor(0.4 * (j * 0.25 + 1) * SR));
      i < up;
      i++
    )
      sum += y[i] * y[i];
    z.push(sum / (0.4 * SR));
  }
  const db = p => -0.691 + 10 * Math.log10(p),
    mean = a => a.reduce((t, v) => t + v, 0) / a.length;
  const loud = z.filter(p => db(p) >= -70);
  if (!loud.length) return -Infinity;
  const gate = db(mean(loud)) - 10,
    kept = z.filter(p => db(p) > gate && db(p) > -70);
  return kept.length ? db(mean(kept)) : -Infinity;
}

const tile = (w, times, size = w.length * times) => {
  const out = new Float32Array(size);
  for (let k = 0; k < times; k++) out.set(w, k * w.length);
  return out;
};

async function prepare(file) {
  let audio;
  try {
    audio = await new OfflineAudioContext(1, 1, SR).decodeAudioData(await file.arrayBuffer());
  } catch {
    // rééchantillonne à 48 kHz
    throw new Error('Cannot read this file');
  }
  const len = Math.min(audio.length, N),
    w = new Float32Array(len);
  if (!len) throw new Error('Empty file');
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const d = audio.getChannelData(c);
    for (let i = 0; i < len; i++) w[i] += d[i] / audio.numberOfChannels;
  }
  const l = loudness(len < SR / 2 ? tile(w, Math.ceil(SR / 2 / len)) : w); // la mesure veut au moins 0,4 s
  if (isFinite(l)) {
    const g = 10 ** ((lufs - l) / 20);
    for (let i = 0; i < len; i++) w[i] = Math.max(-1, Math.min(1, w[i] * g));
  }
  return tile(w, Math.floor(N / len), N); // comme CLAP : le son répété tant qu'il tient dans 10 s, puis du silence
}

/* float16 → float32 : une table de 65 536 valeurs (la banque reste en float16 en mémoire : 84 Mo au lieu de 168) */
function halfTable() {
  const h = new Float32Array(65536);
  for (let i = 0; i < 65536; i++) {
    const e = (i >> 10) & 31,
      f = i & 1023,
      sg = i & 0x8000 ? -1 : 1;
    h[i] = sg * (e === 0 ? f * 2 ** -24 : e === 31 ? (f ? NaN : Infinity) : (1 + f / 1024) * 2 ** (e - 15));
  }
  return h;
}

/* Banque de légendes : le même calcul que predict.empiler(). emb = embedding CLAP 512-D du son (déjà normé), p = (valence, arousal) du KRR.
   Note moyenne des corr.bk légendes les plus proches (produit scalaire), puis régression linéaire apprise hors pli. */
function empiler(p, emb) {
  const { T, notes, d, half } = bank,
    n = T.length / d,
    k = corr.bk,
    bv = new Float32Array(k).fill(-Infinity),
    bi = new Int32Array(k);
  for (let i = 0, o = 0; i < n; i++, o += d) {
    let s = 0;
    for (let c = 0; c < d; c++) s += half[T[o + c]] * emb[c];
    if (s > bv[k - 1]) {
      // insertion dans les k meilleurs (triés)
      let r = k - 1;
      while (r > 0 && bv[r - 1] < s) {
        bv[r] = bv[r - 1];
        bi[r] = bi[r - 1];
        r--;
      }
      bv[r] = s;
      bi[r] = i;
    }
  }
  return [0, 1].map(j => {
    let m = 0;
    for (let r = 0; r < k; r++) m += notes[2 * bi[r] + j] / k;
    return corr.W[j][0] * p[j] + corr.W[j][1] * m + corr.W[j][2];
  });
}

/* np.interp(p, tp, tn), prolongé linéairement hors de la table (pente des m points du bord : np.polyfit de degré 1), comme predict.mappe() */
function mappe(p, tp, tn) {
  const n = tp.length,
    m = Math.max(5, Math.floor(n / 20));
  const slope = (a, b) => {
    const ma = a.reduce((t, v) => t + v, 0) / a.length,
      mb = b.reduce((t, v) => t + v, 0) / b.length;
    let c = 0,
      v = 0;
    a.forEach((x, i) => {
      c += (x - ma) * (b[i] - mb);
      v += (x - ma) ** 2;
    });
    return c / v;
  };
  if (p > tp[n - 1]) return tn[n - 1] + slope(tp.slice(-m), tn.slice(-m)) * (p - tp[n - 1]);
  if (p < tp[0]) return tn[0] + slope(tp.slice(0, m), tn.slice(0, m)) * (p - tp[0]);
  let lo = 0,
    hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tp[mid] <= p) lo = mid;
    else hi = mid;
  }
  return tp[hi] === tp[lo] ? tn[lo] : tn[lo] + ((tn[hi] - tn[lo]) * (p - tp[lo])) / (tp[hi] - tp[lo]);
}

/* Correction des bords : le même calcul que predict.corriger() (Python). p = (valence, arousal) après la banque, cs = cosinus aux 702 sons appris. */
function corriger(p, cs) {
  const q = [0, 1].map(j => mappe(p[j], corr.tp[j], corr.tn[j])),
    out = [0, 0]; // note de même rang
  const o = Array.from(cs.keys())
    .sort((a, b) => cs[b] - cs[a])
    .slice(0, corr.vn); // les voisins les plus proches
  const kv = o.map(i => Math.exp(corr.vg * (cs[i] - 1))),
    tot = kv.reduce((a, b) => a + b, 0);
  for (let j = 0; j < 2; j++) {
    let m = 0,
      v = 0;
    o.forEach((i, r) => {
      m += (kv[r] / tot) * corr.notes[i][j];
    });
    o.forEach((i, r) => {
      v += (kv[r] / tot) * (corr.notes[i][j] - m) ** 2;
    });
    const s = Math.min(1, Math.max(0, corr.ab[j][0] + (corr.ab[j][1] * (-Math.sqrt(v) - corr.z[j][0])) / corr.z[j][1]));
    out[j] = p[j] + s * (q[j] - p[j]);
  }
  return out;
}

export async function embed(file) {
  await load();
  const x = await prepare(file);
  const r = await session.run({ wav: new ort.Tensor('float32', x, [1, N]) });
  const [valence, arousal] = corriger(empiler(r.va.data, r.embedding.data), r.cos.data);
  return { valence, arousal, z: Array.from(r.embedding.data), model: 'affective-meter' };
}

/* ── carte UMAP des sons du visiteur ──────────────────────────────────────── */
export async function project(Z, nn, md) {
  if (Z.length < 8) throw new Error('too few sounds for UMAP'); // bank.js retombe sur sa PCA
  if (!window.UMAP) {
    await new Promise((ok, ko) =>
      document.head.appendChild(
        Object.assign(document.createElement('script'), {
          src: new URL('lib/umap-js.min.js', root).href,
          onload: ok,
          onerror: ko
        })
      )
    );
  }
  let seed = 42;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const cosine = (a, b) => {
    let d = 0,
      na = 0,
      nb = 0;
    for (let k = 0; k < a.length; k++) {
      d += a[k] * b[k];
      na += a[k] * a[k];
      nb += b[k] * b[k];
    }
    return 1 - d / Math.sqrt(na * nb);
  };
  const umap = new window.UMAP.UMAP({
    nNeighbors: Math.max(2, Math.min(nn, Z.length - 1)),
    minDist: md,
    distanceFn: cosine,
    random
  });
  return { xy: umap.fit(Z.map(z => Array.from(z))), method: 'umap' };
}
