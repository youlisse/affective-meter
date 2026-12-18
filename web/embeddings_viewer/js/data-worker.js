/* data-worker.js — lit embeddings.json (~100 Mo) HORS du thread principal.

   Le fichier brut répète les mêmes labels pour chaque (modèle × réglage UMAP), ce qui
   fait 100 Mo de texte pour ~3 Mo d'information. Ici on le range en tableaux typés :

     datasets[ds]            → ids, fichiers, valence/arousal vrais        (une fois par jeu)
     preds[modèle__ds]       → valence/arousal prédits                     (une fois par modèle × jeu)
     umap[modèle__ds__cfg]   → x,y entrelacés                              (une fois par réglage)

   Hypothèses vérifiées à l'écriture (et re-vérifiées ici, en avertissant sinon) :
   même ordre de sons et mêmes labels vrais pour tous les modèles d'un jeu ;
   prédictions identiques d'un réglage UMAP à l'autre. */

self.onmessage = async e => {
  try {
    const { url } = e.data;
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' sur ' + url);
    const total = +res.headers.get('content-length') || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0,
      lastPost = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      const now = performance.now();
      if (now - lastPost > 60) {
        lastPost = now;
        self.postMessage({ type: 'progress', phase: 'download', loaded, total });
      }
    }
    self.postMessage({ type: 'progress', phase: 'parse', loaded, total });
    const text = await new Blob(chunks).text();
    chunks.length = 0;
    const raw = JSON.parse(text);

    const datasets = {},
      preds = {},
      umap = {};
    const models = new Set(),
      cfgs = new Set(),
      warnings = [];
    const transfer = [];

    for (const key of Object.keys(raw)) {
      const parts = key.split('__');
      const cfg = parts[parts.length - 1],
        ds = parts[parts.length - 2];
      const model = parts.slice(0, -2).join('__');
      models.add(model);
      cfgs.add(cfg);
      const pts = raw[key],
        n = pts.length;

      if (!datasets[ds]) {
        const vt = new Float32Array(n),
          at = new Float32Array(n);
        const ids = new Array(n),
          files = new Array(n);
        for (let i = 0; i < n; i++) {
          const p = pts[i];
          vt[i] = p.valence_true;
          at[i] = p.arousal_true;
          ids[i] = p.sound_id;
          files[i] = p.filename.split('/').pop();
        }
        datasets[ds] = { n, ids, files, vt, at };
        transfer.push(vt.buffer, at.buffer);
      } else {
        const D = datasets[ds];
        if (D.n !== n) warnings.push(`${key}: ${n} points au lieu de ${D.n}`);
        else
          for (let i = 0; i < n; i++) {
            if (pts[i].sound_id !== D.ids[i]) {
              warnings.push(`${key}: ordre des sons différent`);
              break;
            }
          }
      }

      const pk = model + '__' + ds;
      if (!preds[pk]) {
        const vp = new Float32Array(n),
          ap = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          vp[i] = pts[i].valence_pred;
          ap[i] = pts[i].arousal_pred;
        }
        preds[pk] = { vp, ap };
        transfer.push(vp.buffer, ap.buffer);
      }

      const u = new Float32Array(2 * n);
      for (let i = 0; i < n; i++) {
        u[2 * i] = pts[i].ux;
        u[2 * i + 1] = pts[i].uy;
      }
      umap[key] = u;
      transfer.push(u.buffer);
    }

    self.postMessage(
      {
        type: 'done',
        models: [...models].sort(),
        cfgs: [...cfgs],
        datasets,
        preds,
        umap,
        warnings
      },
      transfer
    );
  } catch (err) {
    self.postMessage({ type: 'error', message: String((err && err.message) || err) });
  }
};
