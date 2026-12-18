/* data.js — chargement, scènes, métriques.  Aucun rendu ici. */

export const DS_LABEL = {
  add_test: 'AAD test',
  add_all: 'AAD full',
  emosoundscapes: 'EmoSoundscapes',
  bank: 'My sounds'
};
export const DS_ORDER = ['add_test', 'add_all', 'emosoundscapes'];
export const GENERALISATION_DS = ['emosoundscapes']; // hors-distribution

/* pas d'embeddings.json (dépôt GitHub : les jeux de référence n'y sont pas) : la page n'a que « My sounds » (glisser-déposer) */
export const NO_DATA = {
  models: ['affective-meter'],
  datasets: {},
  preds: {},
  umap: {},
  warnings: [],
  none: true,
  cfgs: ['nn5', 'nn15', 'nn30'].flatMap(n => ['md0.05', 'md0.1', 'md0.3'].map(m => `${n}_${m}`))
};

export function loadEmbeddings(url, onProgress) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./data-worker.js', import.meta.url)); // relatif au module : il hérite de l'URL versionnée
    w.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') onProgress && onProgress(m);
      else if (m.type === 'done') {
        w.terminate();
        resolve(m);
      } else if (m.type === 'error') {
        w.terminate();
        reject(new Error(m.message));
      }
    };
    w.onerror = e => reject(new Error(e.message || 'worker error'));
    w.postMessage({ url: new URL(url, location.href).href }); // le worker résout depuis js/, pas depuis la page
  });
}

export async function loadMeta() {
  try {
    const r = await fetch('meta.json');
    return r.ok ? await r.json() : {};
  } catch {
    return {};
  }
}
export async function loadAnchors() {
  try {
    const r = await fetch('anchors.json');
    return r.ok ? await r.json() : [];
  } catch {
    return [];
  }
}

/* ── Statistiques ─────────────────────────────────────────────────────────── */

/* rangs moyens (ex æquo traités comme scipy.stats.rankdata) */
export function ranks(x) {
  const n = x.length,
    idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  idx.sort((a, b) => x[a] - x[b]);
  const r = new Float64Array(n);
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && x[idx[j + 1]] === x[idx[i]]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k]] = avg;
    i = j + 1;
  }
  return r;
}
export function pearson(a, b) {
  const n = a.length;
  let ma = 0,
    mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0,
    da = 0,
    db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma,
      y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return num / Math.sqrt(da * db);
}
export const spearman = (x, y) => (x.length < 3 ? NaN : pearson(ranks(x), ranks(y)));

/* Erreur de rang PAR AXE, par point ∈ [0,1] : {v, a}. Pour chaque axe, écart entre le rang vrai et le rang prédit, puis RANG de cet
   écart parmi les sons du jeu (0 = le plus petit, 1 = le plus grand). La valence et l'arousal ne se mélangent plus : l'erreur de
   valence se lit en COULEUR et celle d'arousal en TAILLE, comme le codage principal (couleur = valence, taille = arousal).
   Les écarts ont une longue traîne (EmoSoundscapes : médiane 0,14, p90 0,32, max 0,78) : normalisés de p10 à p90, tous les gros écarts
   avaient la même couleur. Classés, chaque tranche de couleur (ou de taille) reçoit autant de sons. Contrepartie : « plus ou moins que
   les autres de ce jeu », pas une grandeur absolue — comme avant (la normalisation était déjà propre à chaque jeu et à chaque modèle). */
export function rankErrors(vt, at, vp, ap) {
  const n = vt.length,
    d = Math.max(1, n - 1);
  const axis = (t, p) => {
    const rt = ranks(t),
      rp = ranks(p),
      e = new Float32Array(n);
    for (let i = 0; i < n; i++) e[i] = Math.abs(rt[i] - rp[i]) / d;
    return Float32Array.from(ranks(e), r => (r - 1) / d);
  };
  return { v: axis(vt, vp), a: axis(at, ap) };
}

/* ── Groupes (couleur « Catégorie ») ──────────────────────────────────────── */
/* Dérivés des noms de fichiers et du split ADD ; rien n'est deviné. */

const EMOS_CATS = ['human', 'nature', 'mechanical', 'indicator', 'society', 'quiet'];
const EMOS_LABEL = {
  human: 'human',
  nature: 'nature',
  mechanical: 'mechanical',
  indicator: 'indicator',
  society: 'society',
  quiet: 'quiet'
};

export function buildGroups(ds, D, meta) {
  const n = D.n,
    group = new Int16Array(n).fill(-1);
  let groups = [],
    note = '';
  if (ds === 'add_all' || ds === 'add_test') {
    const split = (meta && meta.add_split) || null;
    const names = ['train', 'val', 'test'];
    groups = [
      { id: 'train', label: 'training', count: 0 },
      { id: 'val', label: 'validation', count: 0 },
      { id: 'test', label: 'test', count: 0 }
    ];
    for (let i = 0; i < n; i++) {
      const s = split ? split[D.ids[i]] : ds === 'add_test' ? 'test' : 'train';
      const gi = Math.max(0, names.indexOf(s));
      group[i] = gi;
      groups[gi].count++;
    }
    groups = groups.filter(g => g.count > 0);
    if (ds === 'add_all') note = 'Includes training data';
  } else if (ds === 'emosoundscapes') {
    groups = EMOS_CATS.map(c => ({ id: c, label: EMOS_LABEL[c], count: 0 }));
    groups.push({ id: 'mix', label: 'mixes', count: 0, neutral: true }); // = 613 mélanges artificiels (détaillé dans la note du HUD)
    for (let i = 0; i < n; i++) {
      const f = D.files[i];
      let gi = groups.length - 1; // mix par défaut
      if (f.startsWith('r_')) {
        const m = /^r_\d*([a-z]+)/.exec(f);
        const k = m ? EMOS_CATS.indexOf(m[1]) : -1;
        if (k >= 0) gi = k;
      }
      group[i] = gi;
      groups[gi].count++;
    }
    note = 'Real plus mixes';
  }
  // indices de couleur : les groupes « neutres » reçoivent -1
  const colorIdx = groups.map((g, i) => (g.neutral ? -1 : i));
  return { group, groups, colorIdx, note };
}

/* UMAP → coordonnées monde : même échelle sur x et y (un étirement inégal fausserait les
   distances, or c'est la proximité à l'écran qui pilote l'écoute), centré, ±0.92 */
export function umapWorld(u) {
  const n = u.length / 2;
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = u[2 * i],
      y = u[2 * i + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const cx = (x0 + x1) / 2,
    cy = (y0 + y1) / 2,
    half = Math.max(x1 - x0, y1 - y0) / 2 || 1,
    k = 0.92 / half;
  const out = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) {
    out[2 * i] = (u[2 * i] - cx) * k;
    out[2 * i + 1] = (u[2 * i + 1] - cy) * k;
  }
  return out;
}

/* ── Table de ranking ─────────────────────────────────────────────────────── */

export class Metrics {
  constructor(data) {
    this.data = data;
    this.cache = new Map(); // model__ds → {spV, spA}
    this.stab = null;
  }
  get(model, ds) {
    const k = model + '__' + ds;
    let m = this.cache.get(k);
    if (!m) {
      const D = this.data.datasets[ds],
        P = this.data.preds[k];
      m = D && P ? { spV: spearman(D.vt, P.vp), spA: spearman(D.at, P.ap), n: D.n } : { spV: NaN, spA: NaN, n: 0 };
      this.cache.set(k, m);
    }
    return m;
  }
  /* rang moyen sur les jeux hors-distribution de Sp(V)+Sp(A) — plus petit = généralise mieux.
     CLAP_zeroshot est exclu du classement (c'est la référence, pas un concurrent). */
  stability() {
    if (this.stab) return this.stab;
    const models = this.data.models.filter(m => m !== 'CLAP_zeroshot');
    const rankBy = {};
    for (const ds of GENERALISATION_DS) {
      const sc = models.map(m => {
        const x = this.get(m, ds);
        return [m, (isNaN(x.spV) ? 0 : x.spV) + (isNaN(x.spA) ? 0 : x.spA)];
      });
      sc.sort((a, b) => b[1] - a[1]);
      sc.forEach(([m], i) => {
        (rankBy[m] ||= {})[ds] = i + 1;
      });
    }
    this.stab = {};
    for (const m of models) {
      const r = GENERALISATION_DS.map(ds => rankBy[m]?.[ds]).filter(x => x !== undefined);
      this.stab[m] = r.length ? r.reduce((s, v) => s + v, 0) / r.length : NaN;
    }
    return this.stab;
  }
  rows(ds) {
    const st = this.stability();
    return this.data.models.map(model => ({ model, ...this.get(model, ds), stab: st[model] ?? NaN }));
  }
}

export function shortModel(m) {
  return m
    .replace('V3_', '')
    .replace('_P2prime', '')
    .replace('_P2Prime', '')
    .replace('p15v2__', 'p15:')
    .replace(/_/g, ' ');
}
