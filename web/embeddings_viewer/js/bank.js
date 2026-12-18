/* bank.js — « My sounds » : une banque de sons ajoutée par l'utilisateur.

   Pourquoi un serveur : le visualiseur est statique, il n'a pas de modèle, et embeddings.json ne contient que des
   coordonnées 2-D déjà calculées (pas les vecteurs 512-D) — on ne peut donc PAS glisser de nouveaux sons dans les
   nuages existants. En revanche le serveur local a le modèle chargé :
     1. chaque son est envoyé à  POST /embed    → embedding audio 512-D + V/A prédits par le modèle COURANT
     2. les embeddings sont envoyés à POST /project → coordonnées 2-D par UMAP (nn, md comme les autres jeux ; PCA en repli)
   La banque a donc SA PROPRE projection : ses points ne sont pas comparables à ceux d'AAD / EmoSoundscapes. */

/* Le serveur est la page qui nous sert (même origine) : toutes les URLs sont relatives. */
const AUDIO_EXT = /\.(wav|mp3|flac|ogg|oga|opus|aif|aiff)$/i; // ce que libsndfile (côté serveur) sait décoder — M4A / AAC : non

export const isAudio = f => AUDIO_EXT.test(f.name);
/* ressemble à du son mais le serveur ne le décodera pas : on le dit au lieu de le laisser échouer fichier par fichier */
export const isUnsupportedAudio = f =>
  !isAudio(f) && (/\.(m4a|aac|wma)$/i.test(f.name) || (f.type || '').startsWith('audio/'));

/* La version en ligne (GitHub Pages) n'a pas de serveur : le modèle tourne dans le navigateur (local.js). */
export const LOCAL = document.documentElement.dataset.backend === 'browser';
export const local = () => import('./local.js');

/* modèles disponibles côté serveur + modèle courant (sert aussi de test « le serveur répond ? ») */
export async function serverInfo() {
  if (LOCAL) return { models: ['affective-meter'], current: 'affective-meter' };
  const r = await fetch('/models', { cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

/* ── collecte des fichiers : sélecteur ou glisser-déposer, dossiers compris ── */
export const fromInput = fileList => [...fileList].map(file => ({ file, rel: file.webkitRelativePath || file.name }));

export async function fromDrop(dt) {
  const entries = [...(dt.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return fromInput(dt.files);
  const out = [];
  async function walk(entry, path) {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, rel: path + entry.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        // readEntries rend les éléments par paquets de ~100
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e, path + entry.name + '/');
      }
    }
  }
  for (const e of entries) await walk(e, '');
  return out;
}

/* ── embedding d'un son ───────────────────────────────────────────────────── */
export async function embedOne(file, signal) {
  if (LOCAL) return (await local()).embed(file);
  const fd = new FormData();
  fd.append('audio', file, file.name);
  const r = await fetch('/embed', { method: 'POST', body: fd, signal });
  const j = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
  if (j.error) throw new Error(j.error);
  return j; // {valence, arousal, z:[512], model}
}

/* ── projection : serveur (UMAP) avec repli PCA local ─────────────────────── */
export async function project(Z, signal, nn = 15, md = 0.1) {
  try {
    const j = LOCAL
      ? await (await local()).project(Z, nn, md)
      : await (
          await fetch('/project', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ z: Z.map(z => Array.from(z)), nn, md }),
            signal
          })
        ).json();
    if (j.error) throw new Error(j.error);
    return { xy: Float32Array.from(j.xy.flat()), method: j.method };
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    return { xy: pca2(Z), method: 'pca' }; // le serveur n'a pas répondu : une PCA ne coûte rien
  }
}

/* PCA à deux composantes par itération de puissance (pas de dépendance) */
export function pca2(Z) {
  const n = Z.length,
    d = Z[0].length,
    mean = new Float64Array(d);
  for (const z of Z) for (let k = 0; k < d; k++) mean[k] += z[k] / n;
  const X = Z.map(z => {
    const r = new Float64Array(d);
    for (let k = 0; k < d; k++) r[k] = z[k] - mean[k];
    return r;
  });
  const comps = [];
  for (let c = 0; c < 2; c++) {
    let v = new Float64Array(d).map((_, k) => Math.sin(k * 12.9898 + c * 78.233)); // départ déterministe
    for (let it = 0; it < 60; it++) {
      const w = new Float64Array(d);
      for (const x of X) {
        let dot = 0;
        for (let k = 0; k < d; k++) dot += x[k] * v[k];
        for (let k = 0; k < d; k++) w[k] += dot * x[k];
      }
      for (const u of comps) {
        let dot = 0;
        for (let k = 0; k < d; k++) dot += w[k] * u[k];
        for (let k = 0; k < d; k++) w[k] -= dot * u[k];
      } // orthogonal au premier axe
      let nrm = 0;
      for (let k = 0; k < d; k++) nrm += w[k] * w[k];
      nrm = Math.sqrt(nrm) || 1;
      v = w.map(x => x / nrm);
    }
    comps.push(v);
  }
  const out = new Float32Array(2 * n);
  X.forEach((x, i) => {
    for (let c = 0; c < 2; c++) {
      let dot = 0;
      for (let k = 0; k < d; k++) dot += x[k] * comps[c][k];
      out[2 * i + c] = dot;
    }
  });
  return out;
}

/* ── la banque ────────────────────────────────────────────────────────────── */
export class Bank {
  constructor(model, serverModels) {
    this.model = model;
    this.serverModels = serverModels;
    this.items = []; // {name, rel, size, file, url, v, a, z}
    this.xy = null;
    this.method = 'umap';
    this.cache = new Map(); // (nn, md) → projection : changer de réglage revient instantanément
  }
  key(e) {
    return e.rel + '|' + e.file.size;
  }
  has(e) {
    return this.items.some(it => it.rel + '|' + it.size === this.key(e));
  }
  add(e, r) {
    this.cache.clear(); // les projections en cache ne contiennent pas ce son
    this.items.push({
      name: e.file.name,
      rel: e.rel,
      size: e.file.size,
      file: e.file,
      url: URL.createObjectURL(e.file),
      v: r.valence,
      a: r.arousal,
      z: Float32Array.from(r.z)
    });
  }
  async projectAll(nn, md, signal) {
    const k = `${nn}_${md}`;
    if (!this.cache.has(k))
      this.cache.set(
        k,
        await project(
          this.items.map(it => it.z),
          signal,
          nn,
          md
        )
      );
    const p = this.cache.get(k);
    this.xy = p.xy;
    this.method = p.method;
  }
  /* groupes = dossier parent (si on a ajouté un dossier à sous-dossiers), sinon un seul groupe */
  groups() {
    const dirOf = rel => {
      const p = rel.split('/');
      return p.length > 1 ? p[p.length - 2] : 'files';
    };
    const names = [...new Set(this.items.map(it => dirOf(it.rel)))];
    const group = Int16Array.from(this.items.map(it => names.indexOf(dirOf(it.rel))));
    return { names, group };
  }
  dispose() {
    for (const it of this.items) URL.revokeObjectURL(it.url);
    this.items = [];
  }
}
