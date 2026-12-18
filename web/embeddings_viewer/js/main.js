/* main.js — visualiseur d'embeddings P8.

   Architecture en un coup d'œil
   ─────────────────────────────
   data-worker.js  parse embeddings.json hors thread → tableaux typés
   data.js         scènes, groupes, métriques (Spearman, ranking, stabilité)
   gl.js           points en WebGL2 (disque SDF + halo), 2 passes (fond / actifs)
   audio.js        Web Audio : voix de proximité, enveloppes, solo
   main.js         état, physique, caméra, overlay 2D, interactions, panneaux

   Mouvement : chaque point est un ressort (position), plus des ressorts d'apparition,
   de survol, d'estompage. Rien n'est « tweené » à durée fixe côté canvas : un changement de
   cible en plein vol repart de la vitesse courante — c'est ce qui rend les enchaînements
   rapides (touches [ ] maintenues) fluides au lieu de saccadés. */

import { PointGL } from './gl.js';
import { AudioEngine } from './audio.js';
import { FxRack, mountFxPanel } from './fx.js';
import * as D from './data.js';
import * as B from './bank.js';
import { vaColor, errColor, errRamp, catColor, CAT_MAX, hexToRgb, css } from './palette.js';

const $ = id => document.getElementById(id);
const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* navigation privée */
    }
  }
};
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const COARSE = matchMedia('(pointer:coarse)').matches; // téléphone / tablette (doigt) : moins de voix, voir audio.js

/* ── Constantes de mouvement ─────────────────────── */
const M = {
  POS_W: 9.5,
  POS_Z: 0.9, // position : ~0.5 s pour se poser, léger dépassement
  POP_W: 14,
  POP_Z: 0.62, // apparition : dépasse un peu, c'est voulu
  HL_W: 26,
  HL_Z: 0.8, // survol / sélection
  DIM_W: 14,
  DIM_Z: 1.0, // estompage par filtre
  CAM_W: 14,
  CAM_Z: 1.0, // caméra : critique, jamais de rebond
  COL_RATE: 9, // fondu de couleur (1/s)
  STAGGER: 0.3, // étalement du départ des points au changement de vue (s)
  PULSE_RATE: 18
};
const AUDIO_TICK = 0.07,
  VOICES_MAX = COARSE ? 8 : 16; // 16 voix au plus (demande de l'auteur, 2026-12-15 ; en octobre 32 faisaient ramer) ; réglé depuis la bande de Live
/* Réglages utilisateur (panneau « Réglages », persistés). Défauts = écoute de la version p5 d'origine :
   rayon 65 px ; entrée lente 0,8 s ; tête d'écoute qui traîne derrière le curseur (~1 s à l'origine). */
const PREF_DEFAULT = {
  size: 3.0,
  radius: 71,
  fade: 0.5,
  fadeout: 0.6,
  inertia: 0.4,
  mix: 39,
  voices: COARSE ? 6 : 11,
  sizeByA: 1,
  glow: 0.75,
  loop: 0,
  rank: 1,
  sync: window.max ? 2 : 0,
  nudge: window.max ? 57 : 14
}; // réglages de l'auteur, 2026-12-15, 2ᵉ capture (hors Live : nudge ne sert à rien)   // 57 = 35 + 22 ms : le tampon de jweb~ est à 2× son minimum dans le device   // sync : dans Live (jweb), la boucle reprend sur la mesure par défaut   // loop : le solo rejoue en boucle ; rank : classement déplié ; side : panneau de droite affiché
const PREF = { ...PREF_DEFAULT };

/* ── État ──────────────────────────────────────────────────────────────────── */
const S = {
  model: null,
  ds: window.max ? 'add_test' : 'emosoundscapes',
  nn: '15',
  md: '0.1', // l'ouverture d'un nouveau visiteur ; le device garde son jeu
  view: 'vap',
  color: 'va_true',
  theme: 'light',
  listen: false,
  anchors: true,
  sel: -1,
  hov: -1,
  brush: null,
  off: new Set() // off = id des catégories masquées (légende « Groups »)
};
let data,
  meta,
  anchorList = [],
  metrics,
  hull = [];
let bank = null; // banque « My sounds » (B.Bank) ou null
let T = {
  dark: false,
  bg: [201, 200, 194],
  fg: [20, 19, 14],
  accent: [216, 121, 168],
  line: [123, 121, 113],
  dim: [78, 75, 67]
};

let scene = null; // scène courante (labels, prédictions, UMAP, groupes…)
let A = null; // tableaux d'animation par point
let W = 800,
  H = 600,
  DPR = 1;
const cam = { x: 0, y: 0, z: 1, vx: 0, vy: 0, vz: 0, tx: 0, ty: 0, tz: 1 };
const fxs = { grid: 0, anch: 0, hull: 0, resid: 0 }; // alphas (ressorts scalaires)
const fxv = { grid: 0, anch: 0, hull: 0, resid: 0 };
let transitioning = false;

const rack = new FxRack();
const audio = new AudioEngine(rack);
let gl, fx, fctx;
let raf = 0,
  lastT = 0,
  selT0 = -9,
  audioAcc = 0;
let cursor = { x: 0, y: 0, in: false, sx: 0, sy: 0 }; // la TÊTE d'écoute : x, y = cible ; sx, sy = position (avec inertie)
const ptr = { x: 0, y: 0 }; // le POINTEUR (infobulle) : distinct de la tête, qui peut appartenir à X / Y ou à la bande
let down = null,
  exploring = false,
  radiusFlash = -1e9;
let viewHidden = false; // la fenêtre pop-up est fermée : on ne dessine pas (message `view 0|1` de Max)
let driveFlag = false; // « X/Y drive » est allumé dans le device (message `drive` de Max)
let lastPos = 0; // horodatage du dernier `pos` : tant que le battement de cœur du drive arrive, le drive est allumé — même si la page
// a été rechargée et a raté le message `drive`
let lastMouseRemote = 0; // dernier `listen` de l'aperçu : la souris (bande ou fenêtre) a la priorité sur `pos` pendant qu'on l'utilise
let wasDriving = false,
  xyAt = 0;
const drivingNow = () => driveFlag || performance.now() - lastPos < 400;
let headActive = false; // la tête d'écoute est en mouvement ce tick (fenêtre ou aperçu) : on l'envoie à la bande
let remoteListen = 0; // horodatage du dernier « listen » venu de Max (aperçu de la bande) ; 0 = pas d'écoute à distance
let miniXf = null; // repère du dernier envoi à l'aperçu : {x0, y0, x1, y1, k, ox, oy}

/* ── Thème ─────────────────────────────────────────────────────────────────── */
function readTheme() {
  const cs = getComputedStyle(document.documentElement);
  const g = n => hexToRgb(cs.getPropertyValue(n).trim() || '#888888');
  T = {
    dark: S.theme === 'dark',
    bg: g('--bg'),
    fg: g('--fg'),
    accent: g('--accent'),
    line: g('--line'),
    dim: g('--dim')
  };
}
function setTheme(t, persist = true) {
  S.theme = t;
  document.documentElement.setAttribute('data-theme', t);
  if (persist) store.set('p8.theme', t);
  $('btnTheme').setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  readTheme();
  if (scene) {
    recolor();
    drawBrush();
    drawMini();
  }
  kick();
}

/* ── Scène ─────────────────────────────────────────────────────────────────── */
const FOLDER = { add_test: 'ADD_DataBase', add_all: 'ADD_DataBase', emosoundscapes: 'EmoSoundscapes' };
/* undefined si le son n'existe (plus) : la banque peut avoir été vidée ou refaite pendant que la scène affiche encore l'ancienne */
/* en ligne (site/) : l'audio est en MP3, et certains jeux sont publiés sans leur audio (droits) */
const NOAUDIO = document.documentElement.dataset.noaudio || '';
function audioUrl(i) {
  if (scene.ds === 'bank') return bank?.items[i]?.url;
  const dir = FOLDER[scene.ds],
    name = scene.files[i];
  if (dir === NOAUDIO) return undefined;
  return `datasets/${dir}/resampled_48000/${encodeURIComponent(B.LOCAL ? name.replace(/\.wav$/i, '.mp3') : name)}`;
}

function umapKey() {
  return `${S.model}__${S.ds}__nn${S.nn}_md${S.md}`;
}

/* rang normalisé 0..1 : les distributions d'arousal diffèrent trop d'un jeu à l'autre (σ 0.10 → 0.58) pour une échelle linéaire */
function pct(x) {
  const r = D.ranks(x),
    n = x.length,
    o = new Float32Array(n);
  for (let i = 0; i < n; i++) o[i] = n > 1 ? (r[i] - 1) / (n - 1) : 0.5;
  return o;
}

/* scène de la banque : pas de labels humains (vt/at = prédits pour que le reste du code tienne), projection propre */
function bankScene() {
  const it = bank.items,
    n = it.length,
    vp = Float32Array.from(it, x => x.v),
    ap = Float32Array.from(it, x => x.a);
  const G = bank.groups(),
    groups = G.names.map((nm, k) => ({ id: nm, label: nm, count: G.group.filter(g => g === k).length }));
  return {
    ds: 'bank',
    n,
    ids: it.map(x => x.rel),
    files: it.map(x => x.name),
    vt: vp,
    at: ap,
    vp,
    ap,
    uw: D.umapWorld(bank.xy),
    errV: new Float32Array(n),
    errA: new Float32Array(n),
    noTruth: true,
    grp: { group: G.group, groups, colorIdx: groups.map((g, k) => (k < CAT_MAX ? k : -1)), note: 'No human labels' }, // 21 nuances (7 teintes × 3 paliers, voir palette.js), le reste en neutre
    pat: pct(ap),
    pap: pct(ap)
  };
}

/* sans jeux de référence et sans son ajouté : une scène vide, la page attend des fichiers */
function emptyScene() {
  const z = new Float32Array(0);
  return {
    ds: 'bank',
    n: 0,
    ids: [],
    files: [],
    vt: z,
    at: z,
    vp: z,
    ap: z,
    uw: z,
    errV: z,
    errA: z,
    noTruth: true,
    grp: { group: [], groups: [], colorIdx: [], note: '' },
    pat: z,
    pap: z
  };
}
const emptyBank = () => new B.Bank('affective-meter', ['affective-meter']);

function buildScene(keepUmapCache) {
  if (S.ds === 'bank') return bank && bank.xy ? bankScene() : data.none ? emptyScene() : null;
  const ds = S.ds,
    Dd = data.datasets[ds];
  const P = data.preds[S.model + '__' + ds],
    U = data.umap[umapKey()];
  if (!Dd || !P || !U) return null;
  const grp = scene && scene.ds === ds && scene.grp ? scene.grp : D.buildGroups(ds, Dd, meta);
  const E = D.rankErrors(Dd.vt, Dd.at, P.vp, P.ap);
  return {
    ds,
    n: Dd.n,
    ids: Dd.ids,
    files: Dd.files,
    vt: Dd.vt,
    at: Dd.at,
    vp: P.vp,
    ap: P.ap,
    uw: D.umapWorld(U),
    errV: E.v,
    errA: E.a,
    grp,
    pat: pct(Dd.at),
    pap: pct(P.ap) // arousal vrai / prédit en PERCENTILE du jeu (0..1) : pilote la taille des points
  };
}

function allocAnim(n, from) {
  const f = (k = 1) => new Float32Array(n * k);
  const a = {
    n,
    px: f(),
    py: f(),
    vx: f(),
    vy: f(),
    tx: f(),
    ty: f(),
    wait: f(),
    pop: f(),
    popV: f(),
    popT: f(),
    pwait: f(),
    hl: f(),
    hlV: f(),
    dim: f(),
    dimV: f(),
    dimT: f(),
    pulse: f(),
    col: f(4),
    colT: f(4),
    dyn: f(4),
    pos: f(2),
    sz: f(),
    szT: f(),
    order: f() // rang (0..1) du point dans l'étalement du départ
  };
  if (from) {
    a.px.set(from.px);
    a.py.set(from.py);
  }
  return a;
}

function targetPos(view, i) {
  if (view === 'va') return [scene.vt[i], scene.at[i]];
  if (view === 'vap') return [scene.vp[i], scene.ap[i]];
  return [scene.uw[2 * i], scene.uw[2 * i + 1]];
}

/* fixe les cibles de position ; `stagger` : du centre vers l'extérieur */
function setTargets(view, { snap = false, stagger = M.STAGGER } = {}) {
  const n = scene.n,
    tmp = new Float32Array(n);
  let cx = 0,
    cy = 0;
  for (let i = 0; i < n; i++) {
    const [x, y] = targetPos(view, i);
    A.tx[i] = x;
    A.ty[i] = y;
    cx += x;
    cy += y;
  }
  cx /= n;
  cy /= n;
  let mx = 1e-6;
  for (let i = 0; i < n; i++) {
    tmp[i] = Math.hypot(A.tx[i] - cx, A.ty[i] - cy);
    if (tmp[i] > mx) mx = tmp[i];
  }
  for (let i = 0; i < n; i++) {
    A.order[i] = tmp[i] / mx;
    A.wait[i] = snap || REDUCED ? 0 : A.order[i] * stagger;
    if (snap) {
      A.px[i] = A.tx[i];
      A.py[i] = A.ty[i];
      A.vx[i] = A.vy[i] = 0;
    }
  }
}

/* ── Couleurs ──────────────────────────────────────────────────────────────── */
/* Les couleurs sont posées sur un QUADRILATÈRE (idée de l'auteur, 2026-12-17) : ses quatre sommets sont les sons « extrêmes » (rang 98 %, pour qu'un son isolé ne déforme pas
   la roue) des valeurs qu'on colore, dans quatre directions à 90° les unes des autres, alignées sur l'axe principal du nuage (replié dans ±45° : un nuage penché comme
   valence ↔ arousal donne ainsi quatre sommets bien écartés ; sur les axes V et A, le plus haut et le plus à gauche étaient presque le même son et la zone bleu → violet → rose
   restait vide). Le 1er sommet (le plus à droite) est à 0° de la roue, puis 90°, 180°, 270°. L'angle de la teinte est étiré entre deux sommets voisins, la distance au centre
   est comptée jusqu'au bord. En « Rated » ce sont les valeurs NOTÉES, en « Predicted » les PRÉDITES. Même calcul dans la figure de Map (`aclap_plot.js`). */
function cbox() {
  const s = scene,
    rated = S.color !== 'va_pred' && !s.noTruth,
    key = rated ? 'true' : 'pred';
  s.cb = s.cb || {};
  if (s.cb[key]) return s.cb[key];
  const vv = rated ? s.vt : s.vp,
    aa = rated ? s.at : s.ap,
    n = s.n,
    q = Math.PI / 2,
    hi = Math.ceil(0.98 * (n - 1));
  let mv = 0,
    ma = 0,
    cvv = 0,
    caa = 0,
    cva = 0;
  for (let i = 0; i < n; i++) {
    mv += vv[i] / n;
    ma += aa[i] / n;
  }
  for (let i = 0; i < n; i++) {
    const x = vv[i] - mv,
      y = aa[i] - ma;
    cvv += x * x;
    caa += y * y;
    cva += x * y;
  }
  const p0 = ((((0.5 * Math.atan2(2 * cva, cvv - caa) + q / 2) % q) + q) % q) - q / 2; // axe principal du nuage, replié dans [-45°, 45°)
  const P = [0, 1, 2, 3].map(k => {
    const ux = Math.cos(p0 + k * q),
      uy = Math.sin(p0 + k * q);
    if (!n) return [ux, uy];
    const i = Array.from({ length: n }, (_, j) => j).sort((a, b) => (vv[a] - vv[b]) * ux + (aa[a] - aa[b]) * uy)[hi];
    return [vv[i], aa[i]];
  });
  const c = [0, 1].map(j => (P[0][j] + P[1][j] + P[2][j] + P[3][j]) / 4);
  P.forEach((p, k) => {
    // ponytail : sommet à 0,15 au moins du centre, sinon quelques sons presque identiques prendraient toutes les teintes
    const dx = p[0] - c[0],
      dy = p[1] - c[1],
      d = Math.hypot(dx, dy);
    if (d < 0.15)
      P[k] = [c[0] + (d ? dx / d : Math.cos(p0 + k * q)) * 0.15, c[1] + (d ? dy / d : Math.sin(p0 + k * q)) * 0.15];
  });
  const th = P.map(p => Math.atan2(p[1] - c[1], p[0] - c[0]));
  return (s.cb[key] = { P, c, t0: th[0], ps: th.map(t => (t - th[0] + 4 * Math.PI) % (2 * Math.PI)) });
}
function vaCol(v, a) {
  const b = cbox(),
    dx = v - b.c[0],
    dy = a - b.c[1],
    d = Math.hypot(dx, dy) || 1e-9,
    f = (Math.atan2(dy, dx) - b.t0 + 4 * Math.PI) % (2 * Math.PI);
  let k = 0;
  while (k < 3 && f >= b.ps[k + 1]) k++; // secteur entre deux sommets voisins
  const P = b.P[k],
    Q = b.P[(k + 1) % 4],
    ex = Q[0] - P[0],
    ey = Q[1] - P[1],
    f0 = b.ps[k],
    f1 = b.ps[k + 1] ?? 2 * Math.PI;
  const rho = Math.abs(((P[0] - b.c[0]) * ey - (P[1] - b.c[1]) * ex) / ((dx * ey - dy * ex) / d || 1e-9)); // centre → bord, dans cette direction
  const ang = ((k + clamp((f - f0) / (f1 - f0 || 1e-9), 0, 1)) * Math.PI) / 2,
    r = d / rho;
  return vaColor(r * Math.cos(ang), r * Math.sin(ang), T.dark ? 'dark' : 'light');
}
function pointColor(i) {
  const s = scene;
  switch (S.color) {
    case 'va_pred':
      return vaCol(s.vp[i], s.ap[i]);
    case 'error':
      return errColor(s.errV[i], T.dark ? 'dark' : 'light'); // couleur = erreur de VALENCE ; la taille = erreur d'AROUSAL (resize_sizes)
    case 'group':
      return catColor(s.grp.colorIdx[s.grp.group[i]] ?? -1, T.dark ? 'dark' : 'light');
    default:
      return vaCol(s.vt[i], s.at[i]);
  }
}
function recolor(snap = false) {
  for (let i = 0; i < scene.n; i++) {
    const c = pointColor(i);
    A.colT[4 * i] = c[0] / 255;
    A.colT[4 * i + 1] = c[1] / 255;
    A.colT[4 * i + 2] = c[2] / 255;
    A.colT[4 * i + 3] = c[3] / 255;
    if (snap) for (let k = 0; k < 4; k++) A.col[4 * i + k] = A.colT[4 * i + k];
  }
  resize_sizes(snap);
  kick();
}
/* taille = arousal (vrai ; prédit si la couleur est « V·A predicted »), de 0.55× à 1.70× la taille de base */
function resize_sizes(snap) {
  const src = S.color === 'error' ? scene.errA : S.color === 'va_pred' ? scene.pap : scene.pat;
  for (let i = 0; i < scene.n; i++) {
    A.szT[i] = PREF.sizeByA ? 0.55 + 1.15 * src[i] : 1;
    if (snap) A.sz[i] = A.szT[i];
  }
}

/* ── Filtre (rectangle dans le plan V·A) et isolation d'un groupe ─────────── */
function vaSource() {
  return [scene.vp, scene.ap];
} // la carte « Valence and arousal » suit toujours la distribution PRÉDITE, quelle que soit la couleur
function inBrush(i) {
  const b = S.brush;
  if (!b) return true;
  const [v, a] = vaSource();
  return v[i] >= b.v0 && v[i] <= b.v1 && a[i] >= b.a0 && a[i] <= b.a1;
}
const gKey = g => g.id ?? g.label;
function groupOn(i) {
  return !S.off.size || !S.off.has(gKey(scene.grp.groups[scene.grp.group[i]]));
}
function applyDim() {
  let kept = 0;
  for (let i = 0; i < scene.n; i++) {
    const ok = inBrush(i) && groupOn(i);
    A.dimT[i] = ok ? 0 : 1;
    if (ok) kept++;
  }
  scene.kept = kept;
  renderLegend();
  drawBrush();
  kick();
}

/* ── Boucle d'animation ────────────────────────────────────────────────────── */
/* requestAnimationFrame ne tourne pas toujours dans un jweb (page jugée cachée, fenêtre fermée) — or tout ce qui alimente la bande de
   Live (physique, écoute, messages vers l'aperçu) est dans cette boucle. On double d'une minuterie : la première des deux gagne. */
function nextFrame(fn) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    fn(performance.now());
  };
  requestAnimationFrame(run);
  return setTimeout(run, 64); // ≥ 15 i/s même si rAF est suspendu
}
function kick() {
  if (!raf) {
    lastT = performance.now();
    raf = nextFrame(frame);
  }
}

function sp(x, v, t, w, z, h) {
  // un pas de ressort amorti, Euler semi-implicite
  v += (w * w * (t - x) - 2 * z * w * v) * h;
  return [x + v * h, v];
}

function frame(now) {
  raf = 0;
  const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
  lastT = now;
  let busy = false;
  if (scene && A) busy = step(dt, now);
  render(now);
  if (busy) raf = nextFrame(frame);
}

function step(dt, now) {
  const n = A.n;
  const sub = Math.max(1, Math.ceil(dt / (1 / 90))),
    h = dt / sub;
  let moving = false;

  // positions : chaque point attend son tour (wait) puis suit son ressort
  for (let i = 0; i < n; i++) {
    if (A.wait[i] > 0) {
      A.wait[i] -= dt;
      moving = true;
      continue;
    }
    let x = A.px[i],
      y = A.py[i],
      vx = A.vx[i],
      vy = A.vy[i];
    const tx = A.tx[i],
      ty = A.ty[i];
    if (REDUCED) {
      x = tx;
      y = ty;
      vx = vy = 0;
    } else
      for (let s = 0; s < sub; s++) {
        vx += (M.POS_W * M.POS_W * (tx - x) - 2 * M.POS_Z * M.POS_W * vx) * h;
        x += vx * h;
        vy += (M.POS_W * M.POS_W * (ty - y) - 2 * M.POS_Z * M.POS_W * vy) * h;
        y += vy * h;
      }
    A.px[i] = x;
    A.py[i] = y;
    A.vx[i] = vx;
    A.vy[i] = vy;
    if (Math.abs(tx - x) > 4e-4 || Math.abs(ty - y) > 4e-4 || Math.abs(vx) > 2e-3 || Math.abs(vy) > 2e-3) moving = true;
  }

  // voix : énergie → pulsation des points
  const keys = audio.ctx ? audio.voiceKeys : [];
  const pulseT = new Map();
  for (const k of keys) pulseT.set(k, audio.level(k));
  if (audio.solo && audio.solo.playing && A && S.sel >= 0)
    pulseT.set(S.sel, Math.max(pulseT.get(S.sel) || 0, audio.soloLevel()));
  const kp = 1 - Math.exp(-dt * M.PULSE_RATE);

  const kc = 1 - Math.exp(-dt * M.COL_RATE);
  for (let i = 0; i < n; i++) {
    // apparition
    if (A.pwait[i] > 0) {
      A.pwait[i] -= dt;
      moving = true;
    } else {
      let p = A.pop[i],
        v = A.popV[i];
      for (let s = 0; s < sub; s++) [p, v] = sp(p, v, A.popT[i], M.POP_W, M.POP_Z, h);
      A.pop[i] = Math.max(0, p);
      A.popV[i] = v;
      if (Math.abs(A.popT[i] - p) > 2e-3 || Math.abs(v) > 2e-2) moving = true;
    }
    // surbrillance
    const ht = i === S.hov || i === S.sel ? 1 : 0;
    let hl = A.hl[i],
      hv = A.hlV[i];
    for (let s = 0; s < sub; s++) [hl, hv] = sp(hl, hv, ht, M.HL_W, M.HL_Z, h);
    A.hl[i] = hl;
    A.hlV[i] = hv;
    if (Math.abs(ht - hl) > 2e-3 || Math.abs(hv) > 2e-2) moving = true;
    // estompage
    let d = A.dim[i],
      dv = A.dimV[i];
    for (let s = 0; s < sub; s++) [d, dv] = sp(d, dv, A.dimT[i], M.DIM_W, M.DIM_Z, h);
    A.dim[i] = d;
    A.dimV[i] = dv;
    if (Math.abs(A.dimT[i] - d) > 2e-3 || Math.abs(dv) > 2e-2) moving = true;
    // pulsation
    const pt = pulseT.get(i) || 0;
    A.pulse[i] += (pt - A.pulse[i]) * kp;
    if (A.pulse[i] > 0.01 || pt > 0) moving = true;
    // couleur
    A.sz[i] += (A.szT[i] - A.sz[i]) * kc;
    if (Math.abs(A.szT[i] - A.sz[i]) > 1e-3) moving = true;
    for (let k = 0; k < 4; k++) {
      const c = A.col[4 * i + k],
        t = A.colT[4 * i + k];
      A.col[4 * i + k] = c + (t - c) * kc;
      if (Math.abs(t - c) > 1.5e-3) moving = true;
    }
    A.dyn[4 * i] = A.pop[i];
    A.dyn[4 * i + 1] = clamp(A.hl[i], 0, 1.2);
    A.dyn[4 * i + 2] = clamp(A.pulse[i], 0, 1);
    A.dyn[4 * i + 3] = clamp(A.dim[i], 0, 1);
    A.pos[2 * i] = A.px[i];
    A.pos[2 * i + 1] = A.py[i];
  }

  // caméra : ressort critique, sans rebond
  {
    const k = M.CAM_W,
      h2 = Math.min(dt, 1 / 30);
    const adv = (p, v, t) => {
      v += (k * k * (t - p) - 2 * M.CAM_Z * k * v) * h2;
      return [p + v * h2, v];
    };
    if (REDUCED) {
      cam.x = cam.tx;
      cam.y = cam.ty;
      cam.z = cam.tz;
      cam.vx = cam.vy = cam.vz = 0;
    } else {
      [cam.x, cam.vx] = adv(cam.x, cam.vx, cam.tx);
      [cam.y, cam.vy] = adv(cam.y, cam.vy, cam.ty);
      const lz = Math.log(cam.z),
        ltz = Math.log(cam.tz);
      const [nz, nv] = adv(lz, cam.vz, ltz);
      cam.z = Math.exp(nz);
      cam.vz = nv;
    }
    if (
      Math.abs(cam.tx - cam.x) > 1e-4 ||
      Math.abs(cam.ty - cam.y) > 1e-4 ||
      Math.abs(Math.log(cam.tz / cam.z)) > 1e-3 ||
      Math.abs(cam.vx) + Math.abs(cam.vz) > 1e-3
    )
      moving = true;
  }

  // alphas de l'overlay
  const fxT = {
    grid: S.view === 'umap' ? 0 : 1,
    anch: S.view !== 'umap' && S.anchors ? 1 : 0,
    hull: S.view === 'vap' ? 1 : 0,
    resid: S.view === 'umap' ? 0 : 1
  };
  for (const k of Object.keys(fxs)) {
    let x = fxs[k],
      v = fxv[k];
    for (let s = 0; s < sub; s++) [x, v] = sp(x, v, fxT[k], 10, 1, h);
    fxs[k] = REDUCED ? fxT[k] : x;
    fxv[k] = v;
    if (Math.abs(fxT[k] - x) > 2e-3 || Math.abs(v) > 2e-2) moving = true;
  }

  // son de proximité (cadence propre, indépendante du framerate)
  const rOn = remoteListen > 0 && performance.now() - remoteListen < 600; // garde-fou : sans nouvelles de Max, on s'arrête
  if (remoteListen > 0 && !rOn) {
    remoteListen = 0;
    if (!exploring && !S.listen) audio.stopVoices();
  }
  const drv = drivingNow();
  if (drv && !wasDriving && !exploring) audio.stopVoices(); // le drive prend la main : pas de voix du survol qui tournent dans le vide
  wasDriving = drv;
  // « Listen » (écouter sans cliquer) est coupé pendant le drive ; bouton enfoncé, la souris agit toujours (et X / Y la suivent)
  const active = exploring || (S.listen && cursor.in && !drv) || rOn;
  if (exploring && drv && performance.now() - xyAt > 30) {
    xyAt = performance.now();
    emitXYScreen(cursor.x, cursor.y);
  }
  headActive = false;
  if (active) {
    const k = 1 - Math.exp(-dt / Math.max(0.02, PREF.inertia)); // tête d'écoute inertielle — la même dans la fenêtre et dans la bande
    headActive = true;
    cursor.sx += (cursor.x - cursor.sx) * k;
    cursor.sy += (cursor.y - cursor.sy) * k;
    audioAcc += dt;
    if (audioAcc >= AUDIO_TICK) {
      audioAcc = 0;
      proximityAudio();
    }
    moving = true;
  }
  if (audio.solo && audio.solo.playing) {
    moving = true;
  }
  if (now / 1000 - selT0 < 0.9) moving = true;
  if (performance.now() - radiusFlash < 950) moving = true;
  if (audio.ctx && audio.voiceKeys.length) moving = true;
  return moving;
}

/* ── Projection ────────────────────────────────────────────────────────────── */
const scaleNow = () => (W < 560 ? Math.min(Math.min(W, H) / 2.35, W / 2 - 66) : Math.min(W, H) / 2.35) * cam.z; // téléphone : de la place de chaque côté pour « displeasure » / « pleasure »
const w2sx = x => W / 2 + (x - cam.x) * scaleNow();
const w2sy = y => H / 2 - (y - cam.y) * scaleNow();

/* ── Rendu ─────────────────────────────────────────────────────────────────── */
function render(now) {
  // Fenêtre fermée (Max le dit : `view 0`) : personne ne regarde. On ne dessine rien — ni WebGL, ni calque 2D, ni onde — ; la physique,
  // le son et les messages vers la bande continuent. Évite aussi que le `jweb~` repeigne et recopie une image de 1 000 000 px 60×/s.
  if (viewHidden) {
    emitMini(now);
    emitSoloUi(now);
    emitHead(now);
    return;
  }
  if (!scene || !A) {
    gl.draw({ x: 0, y: 0, scale: 1 }, 5, { dark: T.dark, glow: [1, 1, 1] });
    return;
  }
  const sc = scaleNow();
  gl.upload(A.pos, A.col, A.dyn, A.sz);
  const size = PREF.size * (1 + 0.22 * Math.log2(Math.max(1, cam.z)));
  gl.draw({ x: cam.x, y: cam.y, scale: sc }, size, {
    dark: T.dark,
    glow: [T.accent[0] / 255, T.accent[1] / 255, T.accent[2] / 255],
    glowK: PREF.glow
  });
  drawFx(now / 1000, sc);
  if (now / 1000 - selT0 < 0.9) drawMini();
  if (audio.solo) drawWave();
  emitMini(now);
  emitSoloUi(now);
  emitHead(now);
}

const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

function drawFx(t, sc) {
  const c = fctx;
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  c.clearRect(0, 0, W, H);
  c.font = '10.5px Helv, "Helvetica Neue", Helvetica, Arial, sans-serif';

  // 1 — repère V·A : cercles, axes, ancres, enveloppe
  if (fxs.grid > 0.01) {
    const g = fxs.grid,
      X = w2sx,
      Y = w2sy;
    const th = T.dark ? 'dark' : 'light',
      GK = clamp(PREF.glow / 1.2, 0, 1.6) * (T.dark ? 1.3 : 1);
    const ring = c.createConicGradient?.(0, X(0), Y(0)) ?? c.createLinearGradient(X(-1), 0, X(1), 0); // l'anneau suit les deux axes : couleur de (cos, sin) ; ponytail : vieux Safari = dégradé droit
    for (let k = 0; k <= 24; k++) {
      const ang = (k / 24) * 2 * Math.PI;
      ring.addColorStop(k / 24, rgba(vaCol(Math.cos(ang), -Math.sin(ang)), 1));
    }
    c.strokeStyle = ring;
    c.beginPath();
    c.arc(X(0), Y(0), sc, 0, 7);
    c.globalAlpha = (0.2 / 12) * g * GK; // lueur : 12 couches de 2 à 24 px de large qui s'additionnent → alpha 0,2 (l'ancien pic) sur le trait, puis rampe jusqu'à 0 à 12 px
    for (let k = 1; k <= 12; k++) {
      c.lineWidth = 2 * k;
      c.stroke();
    }
    c.lineWidth = 1.6;
    c.globalAlpha = 0.9 * g;
    c.stroke();
    c.globalAlpha = 1;
    c.lineWidth = 1;
    c.strokeStyle = rgba(T.line, 0.28 * g);
    c.beginPath();
    c.arc(X(0), Y(0), sc * 0.5, 0, 7);
    c.stroke();
    c.strokeStyle = rgba(T.line, 0.5 * g);
    c.beginPath();
    c.moveTo(X(-1.14), Y(0));
    c.lineTo(X(1.14), Y(0));
    c.moveTo(X(0), Y(-1.14));
    c.lineTo(X(0), Y(1.14));
    c.stroke();
    // libellés des pôles : au-delà des ancres cardinales (qui portent leur propre mot à l'extérieur du cercle)
    c.fillStyle = rgba(T.dim, 0.95 * g);
    c.textBaseline = 'middle';
    c.textAlign = 'center';
    c.fillText('high arousal', X(0), Y(1.23));
    c.fillText('low arousal', X(0), Y(-1.23));
    if (W >= 560) {
      c.textAlign = 'right';
      c.fillText('negative valence', X(-1.33), Y(0));
      c.textAlign = 'left';
      c.fillText('positive valence', X(1.33), Y(0));
    }
  }
  if (fxs.hull > 0.01 && hull.length) {
    c.beginPath();
    hull.forEach((p, i) => (i ? c.lineTo(w2sx(p.v), w2sy(p.a)) : c.moveTo(w2sx(p.v), w2sy(p.a))));
    c.closePath();
    c.fillStyle = rgba(T.accent, 0.06 * fxs.hull);
    c.fill();
    c.setLineDash([5, 5]);
    c.strokeStyle = rgba(T.fg, 0.55 * fxs.hull);
    c.lineWidth = 1.1;
    c.stroke();
    c.setLineDash([]);
  }
  if (fxs.anch > 0.01) {
    const a = fxs.anch;
    for (const p of anchorList) {
      const x = w2sx(p.v),
        y = w2sy(p.a);
      c.fillStyle = rgba(T.fg, 0.5 * a);
      c.beginPath();
      c.arc(x, y, p.cardinal ? 2.8 : 1.9, 0, 7);
      c.fill();
      let la = p.cardinal ? 0.9 : 0;
      if (!p.cardinal && cursor.in) la = clamp(1 - Math.hypot(x - ptr.x, y - ptr.y) / 80, 0, 1) * 0.95;
      if (la < 0.03) continue;
      const len = Math.hypot(p.v, p.a) || 1,
        ox = p.cardinal ? (p.v / len) * 9 : 6,
        oy = p.cardinal ? -(p.a / len) * 9 : 0;
      c.textAlign = p.cardinal ? (p.v > 0.3 ? 'left' : p.v < -0.3 ? 'right' : 'center') : 'left';
      c.lineWidth = 3;
      c.strokeStyle = rgba(T.bg, 0.85 * la * a);
      c.strokeText(p.label, x + ox, y + oy);
      c.fillStyle = rgba(T.fg, la * a);
      c.fillText(p.label, x + ox, y + oy);
    }
  }

  // 2 — résidus : un trait du label réel jusqu'au point (nul tant que le point est sur le label réel)
  if (fxs.resid > 0.01 && A) {
    c.strokeStyle = rgba(T.fg, clamp(1.2 / Math.sqrt(A.n), 0.02, 0.14) * fxs.resid);
    c.lineWidth = 1;
    c.beginPath();
    for (let i = 0; i < A.n; i++) {
      if (A.dim[i] > 0.5 || A.pop[i] < 0.5) continue;
      const x0 = w2sx(scene.vt[i]),
        y0 = w2sy(scene.at[i]),
        x1 = w2sx(A.px[i]),
        y1 = w2sy(A.py[i]);
      if (Math.abs(x1 - x0) + Math.abs(y1 - y0) < 3) continue;
      c.moveTo(x0, y0);
      c.lineTo(x1, y1);
    }
    c.stroke();
  }

  // 3 — sélection : anneau, onde, fantôme de l'autre position
  if (S.sel >= 0 && A && S.sel < A.n) {
    const i = S.sel,
      x = w2sx(A.px[i]),
      y = w2sy(A.py[i]);
    const age = t - selT0,
      hc = T.dark ? null : pointColor(i); // mode clair : tout ce qui entoure le point prend SA couleur (celle de la roue), jamais du noir
    if (age < 0.8 && !REDUCED) {
      const k = 1 - Math.pow(1 - age / 0.8, 3);
      c.strokeStyle = rgba(hc || T.accent, (1 - k) * 0.9);
      c.lineWidth = 2.4;
      c.beginPath();
      c.arc(x, y, 8 + 34 * k, 0, 7);
      c.stroke();
    }
    c.shadowColor = rgba(hc || T.accent, 0.95);
    c.shadowBlur = 14 * PREF.glow; // lueur de l'anneau de sélection
    c.strokeStyle = rgba(hc || T.fg, 0.95);
    c.lineWidth = 1.6;
    c.beginPath();
    c.arc(x, y, 8.5 + A.pulse[i] * 5, 0, 7);
    c.stroke();
    c.shadowBlur = 0;
    if ((S.view === 'va' || S.view === 'vap') && !scene.noTruth) {
      // « true » n'existe que s'il y a un label humain : pas pour « My sounds »
      const gx = w2sx(S.view === 'va' ? scene.vp[i] : scene.vt[i]),
        gy = w2sy(S.view === 'va' ? scene.ap[i] : scene.at[i]);
      c.setLineDash([3, 4]);
      c.strokeStyle = rgba(hc || T.fg, 0.8);
      c.lineWidth = 1.2;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(gx, gy);
      c.stroke();
      c.setLineDash([]);
      c.strokeStyle = rgba(hc || T.fg, 0.9);
      c.lineWidth = 1.4;
      c.beginPath();
      c.arc(gx, gy, 5.2, 0, 7);
      c.stroke();
      c.fillStyle = rgba(T.fg, 0.9);
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.lineWidth = 3;
      c.strokeStyle = rgba(T.bg, 0.85);
      const lab = S.view === 'va' ? 'predicted' : 'true';
      c.strokeText(lab, gx + 9, gy);
      c.fillText(lab, gx + 9, gy);
    }
  }

  // 4 — écoute : anneau par voix, disque d'écoute autour du curseur
  if (audio.ctx)
    for (const k of audio.voiceKeys) {
      if (k >= A.n) continue;
      const lv = audio.level(k),
        hc = T.dark ? null : pointColor(k);
      c.shadowColor = rgba(hc || T.accent, 0.9);
      c.shadowBlur = (6 + 14 * lv) * PREF.glow; // les voix qui jouent rayonnent
      c.strokeStyle = rgba(hc || T.fg, 0.28 + 0.4 * lv);
      c.lineWidth = 1.1;
      c.beginPath();
      c.arc(w2sx(A.px[k]), w2sy(A.py[k]), 9 + lv * 12, 0, 7);
      c.stroke();
      c.shadowBlur = 0;
    }
  if (
    exploring ||
    (S.listen && cursor.in && !drivingNow()) ||
    remoteListen > 0 ||
    performance.now() - radiusFlash < 900
  ) {
    const R = PREF.radius,
      aura = c.createRadialGradient(cursor.sx, cursor.sy, 0, cursor.sx, cursor.sy, R);
    const sc2 = scaleNow(),
      wc =
        S.view === 'va' || S.view === 'vap'
          ? vaCol((cursor.sx - W / 2) / sc2 + cam.x, cam.y - (cursor.sy - H / 2) / sc2)
          : S.hov >= 0
            ? pointColor(S.hov)
            : T.dim;
    const lc = T.dark ? T.accent : wc; // mode clair : blanc estompé au centre, contour et point de la couleur du plan (jamais de noir)
    if (T.dark) {
      aura.addColorStop(0, rgba(T.accent, 0.2));
      aura.addColorStop(0.6, rgba(T.accent, 0.07));
      aura.addColorStop(1, rgba(T.accent, 0));
    } else {
      aura.addColorStop(0, 'rgba(255,255,255,0.06)');
      aura.addColorStop(0.7, 'rgba(255,255,255,0.32)');
      aura.addColorStop(1, 'rgba(255,255,255,0.5)');
    }
    c.fillStyle = aura;
    c.beginPath();
    c.arc(cursor.sx, cursor.sy, R, 0, 7);
    c.fill();
    c.strokeStyle = rgba(lc, T.dark ? 0.4 : 0.9);
    c.lineWidth = T.dark ? 1 : 1.4;
    c.beginPath();
    c.arc(cursor.sx, cursor.sy, R, 0, 7);
    c.stroke();
    c.fillStyle = rgba(T.dark ? T.fg : lc, 0.85);
    c.beginPath();
    c.arc(cursor.sx, cursor.sy, 2.2, 0, 7);
    c.fill();
    if (performance.now() - radiusFlash < 900) {
      c.fillStyle = rgba(T.dark ? T.fg : T.dim, 0.75);
      c.textAlign = 'center';
      c.fillText(Math.round(PREF.radius) + ' px', cursor.sx, cursor.sy - PREF.radius - 9);
    }
  }
}

/* ── Aperçu pour Max : les points en petit, dans la bande du device Live ───────────────────────
   Dans un `jweb`, window.max.outlet(…) sort par la sortie du jweb. Un seul liste : n, sel, puis 5 entiers par point
   (x, y dans 0..1000 — y vers le bas —, couleur 0xRRGGBB, taille ×100, visibilité 0..100). Hors Max : rien. */
/* Max → page : le jweb d'aperçu (bande du device) envoie « select <indice> » ; même ordre de sons que la scène. */
function maxInlets() {
  const mx = window.max;
  if (!mx || typeof mx.bindInlet !== 'function') return;
  // un `bindInlet` qui échoue ne doit pas empêcher les suivants, ni faire tomber main() : on le dit à la bande et on continue
  const say = (...a) => {
    try {
      mx.outlet('ui', 'error', ...a.join(' ').split(/\s+/).filter(Boolean).slice(0, 10));
    } catch {
      /* */
    }
  };
  const bind = (name, fn) => {
    try {
      mx.bindInlet(name, fn);
    } catch (e) {
      say('bind', name, String((e && e.message) || e));
    }
  };
  addEventListener('error', e =>
    say(
      e.message || 'script error',
      '@' +
        String(e.filename || '')
          .split('/')
          .pop() +
        ':' +
        e.lineno
    )
  );
  addEventListener('unhandledrejection', e =>
    say('rejection', String((e.reason && e.reason.message) || e.reason || ''))
  );
  // « la page tourne-t-elle, et que fait-elle ? » : une fois par seconde, indépendamment de rAF et de la scène (la bande l'affiche)
  setInterval(() => {
    try {
      const L = $('loader'),
        loading = L && !L.classList.contains('done') ? String($('loadMsg') ? $('loadMsg').textContent : '') : '';
      mx.outlet('ui', 'alive', scene ? scene.n : 0, ...loading.split(/\s+/).filter(Boolean).slice(0, 8));
    } catch {
      /* */
    }
  }, 1000);
  bind('select', i => {
    i = Math.round(+i);
    if (scene && i >= 0 && i < scene.n) select(i);
  });
  bind('seek', f => {
    if (isFinite(+f)) {
      audio.seekSolo(+f);
      kick();
    }
  });
  bind('region', (a, b) => {
    audio.setRegion(+a / 1000, +b / 1000);
    kick();
  }); // bornes, en millièmes du son
  bind('toggle', () => {
    audio.toggleSolo();
    kick();
  });
  bind('loop', () => toggleLoop());
  bind('view', v => {
    // la fenêtre s'ouvre / se ferme : `visibility` coupe aussi les repeints du DOM (HUD, infobulle)
    viewHidden = !+v; // render() ne dessine plus rien ; la physique, l'écoute et les messages continuent
    kick();
  });
  bind('drive', v => {
    driveFlag = !!+v;
    miniHash = null;
    emitMini(performance.now(), true);
    uiSync = uiClock = uiNudge = uiMode = uiData = uiUrl = uiPlaying = uiLoop = uiPend = uiRegion = null; // l'aperçu vient de se (re)charger : tout redire
    kick();
  }); // `drive` revient à chaque rechargement de l'aperçu : on renvoie les points
  bind('pos', (u, v) => listenAtUnit(+u, +v));
  bind('bankdir', (...p) => loadFolderFromMax(p.join(' ')));
  bind('mode', m => {
    if (['umap', 'va', 'vap'].includes(m)) changeView(m);
  }); // vue : UMAP · humain · prédit
  bind('datacycle', () => {
    // jeu de sons suivant (boucle) ; « My sounds » s'il existe
    const l = [...D.DS_ORDER, ...(bank ? ['bank'] : [])];
    changeDataset(l[(l.indexOf(S.ds) + 1) % l.length]);
  });
  bind('umapcycle', which => {
    // nn ou md : valeur suivante (boucle)
    const k = which === 'md' ? 'md' : 'nn',
      opts = [...$(k + 'Select').options].map(o => o.value);
    if (opts.length < 2) return;
    S[k] = opts[(opts.indexOf(S[k]) + 1) % opts.length];
    $(k + 'Select').value = S[k];
    changeUmap();
  });
  // réglages d'écoute posés dans la bande (paramètres Live) : un seul réglage, donc on masque son curseur dans les Settings
  const setPref = (k, v, lo, hi) => {
    const x = +v;
    if (!isFinite(x)) return;
    PREF[k] = clamp(x, lo, hi);
    store.set('p8.pref', JSON.stringify(PREF));
    prefApply();
  };
  bind('inertia', v => setPref('inertia', v, 0.02, 1.5));
  bind('fadein', v => setPref('fade', v, 0.05, 1.6));
  bind('fadeout', v => setPref('fadeout', v, 0.05, 1.6));
  bind('mix', v => setPref('mix', v, 0, 100));
  bind('radius', v => {
    setPref('radius', v, 30, 160);
    radiusFlash = performance.now();
    kick();
  }); // rayon d'écoute ; l'aura s'affiche un instant
  bind('voices', n => {
    // le paramètre « Voices » de la bande (automatisable ; son bouton Live va jusqu'à 10)
    PREF.voices = clamp(Math.round(+n) || 1, 1, VOICES_MAX);
    store.set('p8.pref', JSON.stringify(PREF));
    prefApply();
  });
  for (const id of ['pref_voices', 'pref_inertia', 'pref_fade', 'pref_fadeout', 'pref_mix', 'pref_radius']) {
    try {
      const lab = $(id) && $(id).closest('label');
      if (lab) lab.hidden = true;
    } catch {
      /* */
    }
  }
  try {
    mx.outlet('ui', 'hello');
  } catch {
    /* */
  } // page prête : Max renvoie `drive` et `voices`
  bind('beat', onBeat);
  bind('sync', n => setSync(n));
  bind('nudge', d => {
    // ± delta en ms, depuis les boutons de la bande
    PREF.nudge = Math.max(0, Math.min(120, Math.round(PREF.nudge + (+d || 0))));
    store.set('p8.pref', JSON.stringify(PREF));
    prefApply();
  });
  bind('listen', (x, y) => {
    if (x === 'off') stopRemoteListen();
    else listenFromMini(+x, +y);
  });
}
/* Glisser dans l'aperçu = « glisser pour écouter » : on place la tête d'écoute au point du plan qui correspond à la position
   dans l'aperçu (repère inverse du dernier envoi) et on réutilise le même chemin que la souris (inertie, rayon, voix). */
/* La tête d'écoute (avec son inertie) pour la bande : position et rayon dans le repère de l'aperçu, ~30 Hz ; « ui head off » à l'arrêt. */
let headAt = 0,
  headSent = false;
function emitHead(now) {
  const mx = window.max;
  if (!mx || typeof mx.outlet !== 'function') return;
  try {
    if (!headActive || !miniXf) {
      if (headSent) {
        headSent = false;
        mx.outlet('ui', 'head', 'off');
      }
      return;
    }
    if (now - headAt < 50) return;
    headAt = now;
    headSent = true;
    const sc = scaleNow(),
      wx = cam.x + (cursor.sx - W / 2) / sc,
      wy = cam.y - (cursor.sy - H / 2) / sc; // inverse de w2sx / w2sy
    const X = miniXf.ox + (wx - miniXf.x0) * miniXf.k,
      Y = 1000 - (miniXf.oy + (wy - miniXf.y0) * miniXf.k);
    mx.outlet('ui', 'head', Math.round(X), Math.round(Y), Math.round((PREF.radius / sc) * miniXf.k));
  } catch {
    /* Max occupé */
  }
}
function listenFromMini(X, Y) {
  if (!miniXf || !A || !isFinite(X) || !isFinite(Y)) return;
  lastMouseRemote = performance.now();
  const wx = miniXf.x0 + (X - miniXf.ox) / miniXf.k,
    wy = miniXf.y0 + (1000 - Y - miniXf.oy) / miniXf.k;
  placeHead(wx, wy);
  // les paramètres Live X / Y : position DANS L'ÉTENDUE du nuage, 0..1 sur chaque axe (Y vers le haut). Sur le carré de l'aperçu,
  // un nuage qui n'en occupe que 57 % en hauteur (vues V·A) laissait plus d'un tiers de la course de Y hors des points.
  emitXYWorld(wx, wy);
}
function emitXYWorld(wx, wy) {
  // écho vers les dials X / Y de Live : position dans l'étendue du nuage
  if (!miniXf) return;
  const w = miniXf.x1 - miniXf.x0,
    h = miniXf.y1 - miniXf.y0;
  try {
    window.max.outlet(
      'ui',
      'xy',
      clamp(w > 0 ? (wx - miniXf.x0) / w : 0.5, 0, 1),
      clamp(h > 0 ? (wy - miniXf.y0) / h : 0.5, 0, 1)
    );
  } catch {
    /* */
  }
}
function emitXYScreen(sx, sy) {
  // la souris de la FENÊTRE pendant le drive : X / Y la suivent (sinon `pos` la ramènerait en arrière)
  emitXYWorld(cam.x + (sx - W / 2) / scaleNow(), cam.y - (sy - H / 2) / scaleNow());
}
/* « Add folder… » de la bande : le dossier est choisi par Max (le glisser-déposer ne marche pas dans un jweb). On l'enregistre sur le
   serveur, qui liste et sert ses sons ; on les passe à la banque « My sounds » comme s'ils avaient été déposés. */
async function loadFolderFromMax(path) {
  const say = (...a) => {
    try {
      window.max.outlet('ui', 'bank', ...a);
    } catch {
      /* */
    }
  };
  say('loading', 0, 0);
  let info;
  try {
    const r = await fetch('/bank_dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path })
    });
    info = await r.json();
    if (!r.ok) {
      say(
        'error',
        0,
        0,
        ...String(info.error || 'error')
          .split(/\s+/)
          .slice(0, 8)
      );
      toast(info.error || 'Could not read this folder');
      return;
    }
  } catch {
    say('error', 0, 0, 'server', 'not', 'reachable');
    toast('The server is not running — start it with ./lancer.sh');
    return;
  }
  const entries = [];
  for (let i = 0; i < info.files.length; i += 6) {
    // six à la fois : le dossier est en local
    const chunk = await Promise.all(
      info.files.slice(i, i + 6).map(async (rel, j) => {
        const blob = await (await fetch('/bank_file?i=' + (i + j))).blob();
        return { file: new File([blob], rel.split('/').pop(), { type: blob.type }), rel: info.dir + '/' + rel }; // le dossier = le groupe
      })
    );
    entries.push(...chunk);
    say('loading', entries.length, info.n);
  }
  await addSounds(entries);
  say('ok', info.n, info.n, ...String(info.dir).split(/\s+/));
}
function placeHead(wx, wy) {
  cursor.x = w2sx(wx);
  cursor.y = w2sy(wy);
  if (!remoteListen && !exploring && !S.listen) {
    cursor.sx = cursor.x;
    cursor.sy = cursor.y;
    audio.ensure();
  }
  remoteListen = performance.now();
  kick();
}
function listenAtUnit(u, v) {
  // depuis les paramètres Live X / Y (LFO, automation, drive) : 0..1 dans l'étendue du nuage
  lastPos = performance.now(); // le battement de cœur du drive : preuve que le drive est allumé
  if (!miniXf || !A || !isFinite(u) || !isFinite(v)) return;
  if (exploring || performance.now() - lastMouseRemote < 300) return; // la souris a la priorité tant qu'on s'en sert
  placeHead(miniXf.x0 + clamp(u, 0, 1) * (miniXf.x1 - miniXf.x0), miniXf.y0 + clamp(v, 0, 1) * (miniXf.y1 - miniXf.y0));
}
function stopRemoteListen() {
  remoteListen = 0;
  if (!exploring && !S.listen) audio.stopVoices();
  kick();
}
/* Lecteur pour la bande du device : nom + forme d'onde (une fois par son), puis position / niveau à ~20 Hz.
   « ui none » quand plus aucun son n'est sélectionné. */
let uiRegion = null,
  uiAt = 0,
  uiUrl = null,
  uiPlaying = null,
  uiLoop = null,
  uiVAt = 0,
  uiVoices = 0,
  uiSync = null,
  uiClock = null,
  uiPend = null,
  uiNudge = null,
  uiMode = null,
  uiData = null;
function emitSoloUi(now) {
  const mx = window.max;
  if (!mx || typeof mx.outlet !== 'function') return;
  const s = audio.solo;
  try {
    if (scene) {
      const d = S.ds + '|' + scene.n;
      if (d !== uiData) {
        uiData = d;
        mx.outlet('ui', 'data', S.ds, scene.n);
      }
    }
    const mode = S.view + '|' + S.nn + '|' + S.md;
    if (mode !== uiMode) {
      uiMode = mode;
      mx.outlet('ui', 'mode', S.view, S.nn, S.md);
    }
    const clock = clockLive() ? 1 : 0;
    if (PREF.sync !== uiSync || clock !== uiClock || PREF.nudge !== uiNudge) {
      uiSync = PREF.sync;
      uiClock = clock;
      uiNudge = PREF.nudge;
      mx.outlet('ui', 'sync', PREF.sync, clock, PREF.nudge);
    }
    const vk = audio.ctx ? audio.voiceKeys : []; // les voix du nuage qui jouent : indice + niveau
    if ((vk.length || uiVoices) && now - uiVAt >= 60) {
      uiVAt = now;
      uiVoices = vk.length;
      const arr = [];
      for (const k of vk.slice(0, 32)) arr.push(k, Math.round(100 * audio.level(k)));
      mx.outlet('ui', 'voices', ...arr);
    }
    if (!s || !s.ent) {
      if (uiUrl !== null) {
        uiUrl = null;
        uiPlaying = null;
        mx.outlet('ui', 'none');
      }
      return;
    }
    if (s.url !== uiUrl) {
      uiUrl = s.url;
      uiPlaying = null;
      const nm = scene && S.sel >= 0 ? String(scene.files[S.sel]) : '';
      mx.outlet('ui', 'name', ...nm.split(/\s+/).filter(Boolean));
      const pk = s.ent.peaks;
      let pm = 0;
      for (let i = 0; i < pk.length; i++) pm = Math.max(pm, Math.abs(pk[i]));
      const k = 100 / Math.max(pm, 0.04),
        w = new Array(pk.length); // normalisée comme la forme d'onde de la page
      for (let i = 0; i < pk.length; i++) w[i] = Math.round(pk[i] * k);
      mx.outlet('ui', 'wave', ...w);
    }
    const rg = audio.region(),
      rk = Math.round(rg[0] * 1000) + ' ' + Math.round(rg[1] * 1000);
    if (rk !== uiRegion) {
      uiRegion = rk;
      mx.outlet('ui', 'region', ...rk.split(' ').map(Number));
    }
    const playing = s.playing ? 1 : 0,
      loop = audio.soloLoop ? 1 : 0,
      pend = audio.soloPending() ? 1 : 0;
    if (playing === uiPlaying && loop === uiLoop && pend === uiPend && now - uiAt < 50) return;
    uiAt = now;
    uiPlaying = playing;
    uiLoop = loop;
    uiPend = pend;
    mx.outlet(
      'ui',
      'play',
      +audio.soloTime().toFixed(3),
      +s.ent.dur.toFixed(3),
      playing,
      loop,
      Math.round(100 * audio.soloLevel()),
      pend
    );
  } catch {
    /* Max occupé : au prochain cycle */
  }
}
let miniAt = 0,
  miniTO = 0,
  miniHash = null;
let wDrag = null; // poignée de la forme d'onde en cours de glissement : { k, a, b } (fractions)
function emitMini(now, trailing = false) {
  const mx = window.max;
  if (!mx || typeof mx.outlet !== 'function' || !scene || !A || !scene.n) return;
  if (!trailing) {
    clearTimeout(miniTO);
    miniTO = setTimeout(() => emitMini(performance.now(), true), 220); // dernière image, quand l'animation s'arrête
    if (now - miniAt < 150) return;
  }
  miniAt = now;
  const n = scene.n;
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = A.px[i],
      y = A.py[i];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const k = 1000 / Math.max(x1 - x0, y1 - y0, 1e-6),
    ox = (1000 - (x1 - x0) * k) / 2,
    oy = (1000 - (y1 - y0) * k) / 2;
  miniXf = { x0, y0, x1, y1, k, ox, oy }; // x0..y1 : l'ÉTENDUE réelle du nuage (monde) — les dials X / Y de Live la parcourent
  const out = new Array(2 + 5 * n);
  out[0] = n;
  out[1] = S.sel;
  for (let i = 0; i < n; i++) {
    const o = 2 + 5 * i,
      c = 4 * i;
    out[o] = Math.round(ox + (A.px[i] - x0) * k);
    out[o + 1] = Math.round(1000 - (oy + (A.py[i] - y0) * k));
    out[o + 2] =
      (Math.round(A.col[c] * 255) << 16) | (Math.round(A.col[c + 1] * 255) << 8) | Math.round(A.col[c + 2] * 255);
    out[o + 3] = Math.round(100 * A.sz[i]);
    out[o + 4] = Math.round(100 * (1 - A.dim[i]));
  }
  let h = 0;
  for (let i = 0; i < out.length; i++) h = (Math.imul(h, 31) + out[i]) | 0; // identique au dernier envoi : on ne dérange pas Max
  if (h === miniHash) return;
  miniHash = h;
  try {
    mx.outlet('pts', ...out);
  } catch {
    /* Max absent ou occupé : on réessaiera au prochain cycle */
  }
}

/* ── Écoute par proximité ──────────────────────────────────────────────────── */
function proximityAudio() {
  if (!A || !audio.ctx) return;
  const near = [];
  for (let i = 0; i < A.n; i++) {
    if (A.dim[i] > 0.5 || A.pop[i] < 0.6) continue;
    const dx = w2sx(A.px[i]) - cursor.sx,
      dy = w2sy(A.py[i]) - cursor.sy,
      d = Math.hypot(dx, dy);
    if (d < PREF.radius) near.push({ i, d, dx });
  }
  near.sort((a, b) => a.d - b.d);
  const N = clamp(Math.round(PREF.voices), 1, VOICES_MAX),
    top = near.slice(0, N);
  // N sources non corrélées s'additionnent en puissance (≈ √N) : on baisse chaque voix quand elles sont nombreuses,
  // pour que 24 sons ne soient pas 4× plus forts que 6. Jusqu'à 4 voix : volume plein (comme l'original).
  const comp = top.length <= 4 ? 1 : 2 / Math.sqrt(top.length);
  const list = top
    .map(({ i, d, dx }) => {
      const t = 1 - d / PREF.radius;
      return {
        key: i,
        url: audioUrl(i),
        vol: 0.9 * comp * t * t * (3 - 2 * t),
        pan: clamp(dx / PREF.radius, -1, 1) * 0.7
      };
    })
    .filter(w => w.url);
  audio.update(list);
  // on précharge la couronne suivante pour que le glissé ne bute pas sur un décodage
  audio.prefetch(
    near
      .slice(N, N + 8)
      .map(x => audioUrl(x.i))
      .filter(Boolean)
  );
}

/* ── Sélection & panneau « son sélectionné » ───────────────────────────────── */
function updateSelUI(i) {
  const s = scene;
  $('selName').textContent = s.files[i];
  const chips = [D.DS_LABEL[s.ds]];
  const g = s.grp.groups[s.grp.group[i]];
  if (g && s.grp.groups.length > 1) chips.push(g.label);
  if (s.ids[i] !== s.files[i]) chips.push(s.ids[i]);
  $('selChips').innerHTML = chips.map(x => `<span>${x}</span>`).join('');
  const f = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2);
  const dV = s.vp[i] - s.vt[i],
    dA = s.ap[i] - s.at[i];
  $('mpVA').textContent = `V ${f(s.vp[i])}  A ${f(s.ap[i])}`;
  $('selTable').classList.toggle('nt', !!s.noTruth); // sans label humain : pas de colonnes « true » ni « Δ »
  if (s.noTruth) {
    $('tVt').textContent = $('tAt').textContent = $('tVd').textContent = $('tAd').textContent = '—';
    $('tVp').textContent = f(s.vp[i]);
    $('tAp').textContent = f(s.ap[i]);
    $('tVd').className = $('tAd').className = '';
  } else {
    $('tVt').textContent = f(s.vt[i]);
    $('tVp').textContent = f(s.vp[i]);
    $('tVd').textContent = f(dV);
    $('tAt').textContent = f(s.at[i]);
    $('tAp').textContent = f(s.ap[i]);
    $('tAd').textContent = f(dA);
    $('tVd').className = Math.abs(dV) > 0.3 ? 'bad' : '';
    $('tAd').className = Math.abs(dA) > 0.3 ? 'bad' : '';
  }
  if (S.ds === 'bank') markBankRow();
  drawMini();
}

async function select(i) {
  S.sel = i;
  selT0 = performance.now() / 1000;
  armDeselect();
  if (i < 0) {
    audio.stopSolo();
    $('selBody').hidden = true;
    $('selEmpty').hidden = false;
    setMini(false);
    kick();
    return;
  }
  $('selEmpty').hidden = true;
  $('selBody').hidden = false;
  updateSelUI(i);
  $('mpName').textContent = $('selName').textContent;
  setMini(true);
  $('btnPlay').textContent = 'Pause';
  $('playTime').textContent = '…';
  $('btnPlay').hidden = $('btnLoop').hidden = false;
  kick();
  try {
    const url = audioUrl(i);
    if (!url) {
      $('btnPlay').hidden = $('btnLoop').hidden = true;
      $('playTime').textContent = FOLDER[scene.ds] === NOAUDIO ? 'No audio online (BBC sounds)' : 'sound unavailable';
      return;
    }
    const h = await audio.playSolo(url, i);
    if (h && S.sel === i) {
      drawWave();
      kick();
    }
  } catch (e) {
    $('playTime').textContent = 'sound unavailable';
    console.warn(e);
  }
}

function drawWave() {
  const cv = $('wave');
  if (!cv || $('miniPlayer').hidden) return;
  const r = cv.getBoundingClientRect(),
    w = Math.round(r.width),
    h = 64;
  if (!w) return;
  if (cv.width !== w * DPR || cv.height !== h * DPR) {
    cv.width = w * DPR;
    cv.height = h * DPR;
  }
  const c = cv.getContext('2d');
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  c.clearRect(0, 0, w, h);
  const s = audio.solo;
  const cs = getComputedStyle(document.documentElement);
  const fg = cs.getPropertyValue('--fg').trim(),
    mut = cs.getPropertyValue('--line').trim(),
    acc = cs.getPropertyValue('--accent').trim();
  if (!s || !s.ent) {
    c.fillStyle = mut;
    c.fillRect(0, h / 2 - 0.5, w, 1);
    return;
  }
  const pk = s.ent.peaks,
    N = pk.length / 2,
    frac = audio.soloTime() / s.ent.dur;
  const bw = w / N,
    [ra, rb] = wDrag ? [wDrag.a, wDrag.b] : audio.region(); // bornes de lecture (fractions)
  let pm = 0;
  for (let i = 0; i < pk.length; i++) pm = Math.max(pm, Math.abs(pk[i]));
  const gain = 1 / Math.max(pm, 0.04); // forme d'onde normalisée : un son faible reste lisible
  for (let i = 0; i < N; i++) {
    const x = i * bw,
      mn = pk[2 * i],
      mx = pk[2 * i + 1];
    const y0 = h / 2 - mx * gain * (h / 2 - 3),
      y1 = h / 2 - mn * gain * (h / 2 - 3);
    c.fillStyle = i / N < frac ? fg : mut;
    const inside = (i + 0.5) / N >= ra && (i + 0.5) / N <= rb;
    c.globalAlpha = inside ? 1 : 0.25; // hors des bornes : atténué, on voit ce qui jouera
    c.fillRect(x, y0, Math.max(1, bw - 1), Math.max(1.5, y1 - y0));
  }
  c.globalAlpha = 1;
  c.fillStyle = acc;
  c.fillRect(clamp(frac * w, 0, w - 2), 0, 2, h);
  for (const x0 of [ra * w, rb * w]) {
    // poignées : un trait et une encoche en haut et en bas
    const x = clamp(x0, 1.5, w - 1.5);
    c.fillStyle = fg;
    c.globalAlpha = 0.85;
    c.fillRect(x - 0.75, 0, 1.5, h);
    c.fillRect(x - 3, 0, 6, 5);
    c.fillRect(x - 3, h - 5, 6, 5);
    c.globalAlpha = 1;
  }
  $('playTime').textContent = `${audio.soloTime().toFixed(1)} / ${s.ent.dur.toFixed(1)} s`;
  $('btnPlay').textContent = s.playing ? 'Pause' : s.ended ? 'Replay' : 'Play';
}

function drawMini() {
  const cv = $('miniVA');
  if (!cv || S.sel < 0 || !scene) return;
  const S0 = 136,
    c = cv.getContext('2d');
  if (cv.width !== S0 * DPR) {
    cv.width = S0 * DPR;
    cv.height = S0 * DPR;
    cv.style.width = cv.style.height = S0 + 'px';
  }
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  c.clearRect(0, 0, S0, S0);
  const pad = 10,
    R = (S0 - 2 * pad) / 2,
    cx = S0 / 2,
    cy = S0 / 2,
    i = S.sel;
  const age = clamp(performance.now() / 1000 - selT0, 0, 1),
    e = 1 - Math.pow(1 - clamp(age / 0.6, 0, 1), 3);
  c.strokeStyle = rgba(T.line, 0.7);
  c.lineWidth = 1;
  c.beginPath();
  c.arc(cx, cy, R, 0, 7);
  c.stroke();
  c.strokeStyle = rgba(T.line, 0.35);
  c.beginPath();
  c.arc(cx, cy, R / 2, 0, 7);
  c.moveTo(cx - R, cy);
  c.lineTo(cx + R, cy);
  c.moveTo(cx, cy - R);
  c.lineTo(cx, cy + R);
  c.stroke();
  if (hull.length) {
    c.beginPath();
    hull.forEach((p, k) => (k ? c.lineTo(cx + p.v * R, cy - p.a * R) : c.moveTo(cx + p.v * R, cy - p.a * R)));
    c.closePath();
    c.setLineDash([3, 3]);
    c.strokeStyle = rgba(T.fg, 0.4);
    c.stroke();
    c.setLineDash([]);
  }
  const tx = cx + scene.vt[i] * R * e,
    ty = cy - scene.at[i] * R * e,
    px = cx + scene.vp[i] * R * e,
    py = cy - scene.ap[i] * R * e;
  c.strokeStyle = rgba(T.fg, 1);
  c.lineWidth = 1.4;
  if (!scene.noTruth) {
    c.setLineDash([3, 3]);
    c.strokeStyle = rgba(T.fg, 0.8);
    c.beginPath();
    c.moveTo(tx, ty);
    c.lineTo(px, py);
    c.stroke();
    c.setLineDash([]);
    c.fillStyle = rgba(T.dim, 1);
    c.strokeStyle = rgba(T.fg, 1);
    c.beginPath();
    c.arc(tx, ty, 5.2, 0, 7);
    c.fill();
    c.stroke(); // réel : disque gris (pas de couleur dans les cartes)
  }
  c.fillStyle = rgba(T.accent, 1);
  c.beginPath();
  c.arc(px, py, 4.4, 0, 7);
  c.fill();
  c.stroke(); // prédit : surligné
  c.font = '9.5px Helv, Helvetica, Arial, sans-serif';
  c.fillStyle = rgba(T.dim, 1);
  c.textAlign = 'center';
  c.fillText('+V', cx + R - 6, cy + 11);
  c.fillText('+A', cx + 10, cy - R + 8);
  c.textAlign = 'left';
  c.fillStyle = rgba(T.dim, 1);
  if (!scene.noTruth) c.fillText('● true   ', 2, S0 - 3);
  c.fillStyle = rgba(T.fg, 1);
  c.fillText('● predicted', scene.noTruth ? 2 : 42, S0 - 3);
}

/* Sans Loop, un son choisi est désélectionné 10 s après le clic (ou après le dernier Play / Replay) ; avec Loop, il reste. */
let selTimer = 0;
function armDeselect() {
  clearTimeout(selTimer);
  if (S.sel >= 0 && !PREF.loop)
    selTimer = setTimeout(() => {
      if (S.sel >= 0 && !PREF.loop) select(-1);
    }, 10000);
}
function toggleLoop() {
  PREF.loop = PREF.loop ? 0 : 1;
  store.set('p8.pref', JSON.stringify(PREF));
  prefApply();
  armDeselect();
  if (PREF.loop) {
    audio.restartIfEnded();
    kick();
  }
}

/* ── Légende & filtre ──────────────────────────────────────────────────────── */
function drawBrush() {
  const cv = $('brush'),
    S0 = cv.clientWidth || 170;
  if (!scene) return;
  if (cv.width !== S0 * DPR) {
    cv.width = S0 * DPR;
    cv.height = S0 * DPR;
  }
  const c = cv.getContext('2d');
  c.setTransform(DPR, 0, 0, DPR, 0, 0);
  c.clearRect(0, 0, S0, S0);
  const pad = 8,
    R = (S0 - 2 * pad) / 2,
    X = v => pad + ((v + 1) / 2) * (2 * R),
    Y = a => pad + (1 - (a + 1) / 2) * (2 * R);
  c.save();
  c.beginPath();
  c.roundRect(pad, pad, 2 * R, 2 * R, 6);
  c.clip();
  c.fillStyle = rgba(T.fg, 0.05);
  c.fillRect(pad, pad, 2 * R, 2 * R);
  c.restore();
  c.strokeStyle = rgba(T.line, 0.8);
  c.lineWidth = 1;
  c.beginPath();
  c.roundRect(pad, pad, 2 * R, 2 * R, 6);
  c.stroke();
  c.strokeStyle = rgba(T.line, 0.5);
  c.beginPath();
  c.moveTo(X(0), pad);
  c.lineTo(X(0), pad + 2 * R);
  c.moveTo(pad, Y(0));
  c.lineTo(pad + 2 * R, Y(0));
  c.stroke();
  c.beginPath();
  c.arc(X(0), Y(0), R, 0, 7);
  c.setLineDash([2, 3]);
  c.stroke();
  c.setLineDash([]);
  const [vs, as] = vaSource();
  for (let i = 0; i < scene.n; i++) {
    const out = S.brush && !inBrush(i);
    const col =
      S.color === 'error'
        ? errColor(scene.errV[i], T.dark ? 'dark' : 'light')
        : S.color === 'group'
          ? catColor(scene.grp.colorIdx[scene.grp.group[i]] ?? -1, T.dark ? 'dark' : 'light')
          : [T.fg[0], T.fg[1], T.fg[2], 200];
    c.fillStyle = rgba(col, out ? 0.12 : S.color === 'error' || S.color === 'group' ? 0.85 : 0.45); // sans couleur, des points plus clairs : sinon une masse noire
    const q = PREF.sizeByA
      ? 1.3 + 1.9 * (S.color === 'error' ? scene.errA[i] : S.color === 'va_pred' ? scene.pap[i] : scene.pat[i])
      : 2;
    c.fillRect(X(vs[i]) - q / 2, Y(as[i]) - q / 2, q, q);
  }
  const b = S.brush || (brushDrag && brushDrag.rect);
  if (b) {
    c.fillStyle = rgba(T.accent, 0.28);
    c.fillRect(X(b.v0), Y(b.a1), X(b.v1) - X(b.v0), Y(b.a0) - Y(b.a1));
    c.strokeStyle = rgba(T.fg, 0.95);
    c.lineWidth = 1.4;
    c.strokeRect(X(b.v0), Y(b.a1), X(b.v1) - X(b.v0), Y(b.a0) - Y(b.a1));
  }
  c.font = '9.5px Helv, Helvetica, Arial, sans-serif';
  c.fillStyle = rgba(T.dim, 1);
  c.textAlign = 'right';
  c.fillText('V', pad + 2 * R - 3, Y(0) - 3);
  c.textAlign = 'left';
  c.fillText('A', X(0) + 3, pad + 9);
}

let brushDrag = null;
function brushInit() {
  const cv = $('brush'),
    pad = 8;
  const toVA = e => {
    const r = cv.getBoundingClientRect(),
      R = (r.width - 2 * pad) / 2;
    return {
      v: clamp(((e.clientX - r.left - pad) / (2 * R)) * 2 - 1, -1, 1),
      a: clamp(1 - ((e.clientY - r.top - pad) / (2 * R)) * 2, -1, 1)
    };
  };
  cv.addEventListener('pointerdown', e => {
    cv.setPointerCapture(e.pointerId);
    const p = toVA(e);
    brushDrag = { p0: p, x0: e.clientX, y0: e.clientY, rect: null, moved: false };
  });
  cv.addEventListener('pointermove', e => {
    if (!brushDrag) return;
    if (Math.hypot(e.clientX - brushDrag.x0, e.clientY - brushDrag.y0) > 3) brushDrag.moved = true;
    if (!brushDrag.moved) return;
    const p = toVA(e),
      q = brushDrag.p0;
    S.brush = { v0: Math.min(p.v, q.v), v1: Math.max(p.v, q.v), a0: Math.min(p.a, q.a), a1: Math.max(p.a, q.a) };
    brushDrag.rect = S.brush;
    applyDim();
  });
  cv.addEventListener('pointerup', () => {
    if (brushDrag && !brushDrag.moved) {
      S.brush = null;
      applyDim();
    }
    brushDrag = null;
    drawBrush();
  });
}

function renderLegend() {
  if (!scene) return;
  const body = $('legBody'),
    n = scene.n,
    kept = scene.kept ?? n;
  const mode = S.color;
  $('legend').classList.toggle('wide', mode === 'group' && scene.grp.groups.length > 6); // beaucoup de catégories : légende plus large, noms moins tronqués
  $('legTitle').textContent = mode === 'error' ? 'Rank error' : mode === 'group' ? 'Groups' : 'Valence and arousal';
  let h = '';
  if (S.brush) {
    const b = S.brush;
    let sV = 0,
      sA = 0,
      m = 0;
    for (let i = 0; i < n; i++)
      if (inBrush(i) && groupOn(i)) {
        sV += Math.abs(scene.vp[i] - scene.vt[i]);
        sA += Math.abs(scene.ap[i] - scene.at[i]);
        m++;
      }
    const f = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2);
    h +=
      `<div><span class="num">${m}</span> sounds` +
      (m
        ? ` · |ΔV| <span class="num">${(sV / m).toFixed(2)}</span> · |ΔA| <span class="num">${(sA / m).toFixed(2)}</span>`
        : '') +
      `</div>`;
    h += `<div><button class="link" id="clearBrush">Clear filter</button></div>`;
  } else if (mode === 'va_true' || mode === 'va_pred') {
    h += `<div>Draw to filter</div>`;
  }
  if (mode === 'error') {
    // couleur = erreur de valence, taille = erreur d'arousal : deux échelles, deux légendes
    const ramp = errRamp(6, T.dark ? 'dark' : 'light')
      .map((c, k) => `${css(c, 1)} ${k * 20}%`)
      .join(',');
    h +=
      `<div>Color: <b>valence</b> error</div><div class="gradbar" style="background:linear-gradient(90deg,${ramp})"></div><div class="gradlab"><span>small</span><span>medium</span><span>large</span></div>` +
      (PREF.sizeByA
        ? `<div class="skey"><span>Size: <b>arousal</b> error</span><i style="--d:4px"></i><i style="--d:7px"></i><i style="--d:10px"></i><i style="--d:13px"></i></div>`
        : '') +
      `<div>Each compared with the other sounds of this set.</div>`;
  } else if (PREF.sizeByA)
    h += `<div class="skey"><span>calm</span><i style="--d:4px"></i><i style="--d:7px"></i><i style="--d:10px"></i><i style="--d:13px"></i><span>high arousal</span></div>`;
  if (mode === 'group') {
    h += S.off.size
      ? `<div>${S.off.size} of ${scene.grp.groups.length} hidden. <button class="link" id="showAll">Show all</button></div>`
      : `<div>Click a group to hide it. Shift-click keeps only that one.</div>`;
    h +=
      `<div class="chips${scene.grp.groups.length > 8 ? ' many' : ''}">` +
      scene.grp.groups
        .map((g, i) => {
          const col = css(catColor(scene.grp.colorIdx[i], T.dark ? 'dark' : 'light'), 1);
          const on = !S.off.has(gKey(g));
          return `<button class="chip${on ? '' : ' off'}" data-g="${i}" aria-pressed="${on}" title="${on ? 'Click to hide. Shift-click keeps only this one.' : 'Click to show again'}"><i style="background:${col}"></i><span class="t" title="${g.label} — ${g.count} sounds">${g.label}</span>${scene.grp.groups.length > 4 ? '' : `<span class="n">${g.count}</span>`}</button>`;
        })
        .join('') +
      '</div>';
  }
  body.innerHTML = h;
  const cb = $('clearBrush');
  if (cb)
    cb.onclick = () => {
      S.brush = null;
      applyDim();
    };
  const sa = $('showAll');
  if (sa)
    sa.onclick = () => {
      S.off.clear();
      applyDim();
    };
  body.querySelectorAll('.chip').forEach(
    b =>
      (b.onclick = e => {
        const gs = scene.grp.groups,
          k = gKey(gs[+b.dataset.g]);
        if (e.shiftKey || e.altKey) {
          // « seulement celui-ci » ; sur le seul groupe visible : tout remontrer
          const only = gs.every(g => (gKey(g) === k) === !S.off.has(gKey(g)));
          S.off.clear();
          if (!only) for (const g of gs) if (gKey(g) !== k) S.off.add(gKey(g));
        } else if (S.off.has(k)) S.off.delete(k);
        else S.off.add(k);
        applyDim();
      })
  );
}

/* ── Classement ────────────────────────────────────────────────────────────── */
let rankSort = 'spV';
/* banque : pas de métriques (pas de labels) — la liste des sons, cliquable */
function renderBankList() {
  const f = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2);
  $('rankTitle').textContent = 'Your sounds';
  $('rankN').textContent = `${bank.items.length}`;
  $('rankTable').innerHTML =
    `<div class="r h bk"><span>File</span><span style="text-align:right">V</span><span style="text-align:right">A</span><span></span></div>` +
    bank.items
      .map(
        (it, i) =>
          `<div class="r bk" data-i="${i}" title="${it.rel}"><div class="m"><em>${i + 1}</em><b>${it.name}</b></div><div class="v">${f(it.v)}</div><div class="v">${f(it.a)}</div><span></span></div>`
      )
      .join('');
  $('rankTable')
    .querySelectorAll('.r[data-i]')
    .forEach(el => (el.onclick = () => select(+el.dataset.i)));
  $('rankNote').textContent = 'Predictions, not human ratings';
}
function markBankRow() {
  $('rankTable')
    .querySelectorAll('.r.bk[data-i]')
    .forEach(el => el.classList.toggle('sel', +el.dataset.i === S.sel));
}

function renderRank() {
  $('rankCard').hidden = S.ds !== 'bank' || (data.none && !scene.n); // un seul modèle montré : pas de classement ; la carte ne liste que « My sounds »
  if (S.ds === 'bank') return renderBankList();
  const ds = S.ds,
    rows = metrics.rows(ds),
    asc = rankSort === 'stab';
  rows.sort((a, b) => {
    const x = a[rankSort],
      y = b[rankSort];
    if (isNaN(x)) return 1;
    if (isNaN(y)) return -1;
    return asc ? x - y : y - x;
  });
  $('rankTitle').textContent = `Models ranked on ${D.DS_LABEL[ds]}`;
  $('rankN').textContent = `${data.datasets[ds].n.toLocaleString('en')} sounds`;
  const bar = v => `<i style="width:${Math.round(clamp(Math.abs(v), 0, 1) * 100)}%"></i>`;
  const cell = v =>
    isNaN(v)
      ? '<div class="v">—</div>'
      : `<div class="v ${v < 0 ? 'neg' : ''}">${v < 0 ? '−' : ''}${Math.abs(v).toFixed(3)}${bar(v)}</div>`;
  const hd = (k, label, title) =>
    `<span data-s="${k}" class="${rankSort === k ? 'on' : ''}" title="${title}">${label}${rankSort === k ? ' ▾' : ''}</span>`;
  $('rankTable').innerHTML =
    `<div class="r h"><span>Model</span>${hd('spV', 'Sp V', 'Spearman, valence')}${hd('spA', 'Sp A', 'Spearman, arousal')}${hd('stab', 'Gen. ↓', 'Mean rank over EmoSoundscapes (lower = better)')}</div>` +
    rows
      .map((r, i) => {
        const g = r.stab,
          gc = isNaN(g) ? '' : g < 4 ? 'good' : g < 8 ? 'mid' : 'bad';
        return `<div class="r${r.model === S.model ? ' cur' : ''}" data-m="${r.model}" title="${r.model}">
        <div class="m"><em>${i + 1}</em><b>${D.shortModel(r.model)}</b></div>${cell(r.spV)}${cell(r.spA)}<div class="g ${gc}">${isNaN(g) ? '—' : g.toFixed(1)}</div></div>`;
      })
      .join('');
  $('rankTable')
    .querySelectorAll('.r[data-m]')
    .forEach(el => (el.onclick = () => changeModel(el.dataset.m)));
  $('rankTable')
    .querySelectorAll('.h span[data-s]')
    .forEach(
      el =>
        (el.onclick = () => {
          rankSort = el.dataset.s;
          renderRank();
        })
    );
  const small = data.datasets[ds].n < 100;
  $('rankNote').innerHTML =
    `<b>Gen.</b> = mean rank on held-out sets.` +
    (small ? ` Small n: gaps unreliable.` : '') +
    (ds === 'add_all' ? ` Includes training sounds.` : '');
}
function markCurrentRow() {
  $('rankTable')
    .querySelectorAll('.r[data-m]')
    .forEach(el => {
      const on = el.dataset.m === S.model;
      el.classList.toggle('cur', on);
      if (on) {
        // pas scrollIntoView : il peut aussi faire défiler des ancêtres en overflow:hidden
        const t = $('rankTable'),
          top = el.offsetTop - t.clientHeight / 2 + el.offsetHeight / 2;
        t.scrollTo({ top: Math.max(0, top), behavior: REDUCED ? 'auto' : 'smooth' });
      }
    });
}

/* ── HUD ───────────────────────────────────────────────────────────────────── */
const VIEW_PHRASE = {
  umap: 'arranged by similarity',
  va: 'placed where listeners rated them',
  vap: 'placed where the model predicts them'
};
const VIEW_NOTE = {
  umap: 'Only neighbourhoods mean something here: the axes do not.',
  va: 'Position is the human rating.',
  vap: 'Position is what the model predicts from the sound.'
};
function renderHud(animate) {
  if (!scene.n && data.none) {
    $('hudEyebrow').textContent = 'No sounds yet';
    $('hudNote').innerHTML =
      (window.max
        ? 'Press <b>Add folder…</b> in the device to load your sounds'
        : 'Drop audio files or folders anywhere on the page, or press <b>Add sounds</b>') + // dans Live, le glisser-déposer ne marche pas
      ': each one is placed on a map by its predicted valence and arousal.';
    return;
  }
  const isB = S.ds === 'bank',
    linear = isB && S.view === 'umap' && bank.method === 'pca';
  const what = isB ? `${scene.n} of your sounds` : `${scene.n.toLocaleString('en')} sounds from ${D.DS_LABEL[S.ds]}`;
  $('hudEyebrow').textContent = `${what}, ${linear ? 'projected linearly' : VIEW_PHRASE[S.view]}`;
  const t = $('hudTitle'),
    next = D.shortModel(isB ? bank.model : S.model);
  if (t.dataset.m !== next) {
    t.dataset.m = next;
    const olds = [...t.children];
    if (animate && !REDUCED && olds.length) {
      olds.forEach(o => {
        o.className = 'out';
        setTimeout(() => o.remove(), 260);
      }); // en rafale, tous les anciens sortent
      const n = document.createElement('span');
      n.className = 'in';
      n.textContent = next;
      t.appendChild(n);
    } else t.innerHTML = `<span>${next}</span>`;
  }
  let note = linear ? 'A linear projection (PCA): too few sounds for UMAP.' : VIEW_NOTE[S.view];
  if (scene.grp.note) note += ` ${scene.grp.note}.`;
  $('hudNote').innerHTML = note;
}

/* écran compact : les réglages (jeu, vue, couleur, UMAP) s'ouvrent à la demande — voir viewer.css */
function setCtl(open) {
  $('hud').classList.toggle('open', open);
  $('btnCtl').setAttribute('aria-expanded', open);
  $('btnCtl').textContent = open ? 'Done' : 'Change view or sounds';
  if (open) segRefresh(); // les onglets étaient en display:none : leurs traits lumineux n'avaient pas de largeur
}

/* ── Changements d'état ────────────────────────────────────────────────────── */
function changeModel(m) {
  if (S.ds === 'bank' || m === S.model || transitioning) return; // un seul modèle : rien à changer dans la banque
  S.model = m;
  $('modelSelect').value = m;
  const ns = buildScene();
  if (!ns) return;
  scene = ns;
  setTargets(S.view);
  recolor();
  applyDim();
  markCurrentRow();
  renderHud(true);
  drawBrush();
  if (S.sel >= 0) {
    updateSelUI(S.sel);
    selT0 = performance.now() / 1000;
  } // valeurs du nouveau modèle, sans relancer le son
  syncHash();
  kick();
}

async function changeUmap() {
  if (S.ds === 'bank' && bank) {
    // la banque projette à la demande (UMAP côté serveur, mis en cache par (nn, md))
    if (bankJob) return;
    if (!bank.cache.has(`${S.nn}_${S.md}`)) setProg('Projecting…', 1, true);
    try {
      await bank.projectAll(+S.nn, +S.md);
    } catch {
      /* repli déjà fait */
    }
    hideProg();
    if (S.ds !== 'bank') return;
    const nb = buildScene();
    if (!nb) return;
    scene = nb;
    setTargets(S.view);
    renderHud(false);
    kick();
    return;
  }
  const ns = buildScene();
  if (!ns) return;
  scene = ns;
  setTargets(S.view);
  syncHash();
  kick();
}

async function changeDataset(ds, force = false) {
  if ((ds === S.ds && !force) || transitioning || (ds === 'bank' ? !bank : !data.datasets[ds])) return; // pas de banque de référence : rien à changer
  transitioning = true;
  try {
    // sans finally, une exception ici laissait `transitioning` à true : plus aucun changement possible
    audio.stopVoices();
    audio.stopSolo();
    S.sel = -1;
    S.hov = -1;
    S.brush = null;
    if (ds !== S.ds) S.off.clear(); // les mêmes dossiers rajoutés à la banque gardent leur filtre
    $('selBody').hidden = true;
    $('selEmpty').hidden = false;
    setMini(false);
    $('tip').style.display = 'none';
    if (A && !REDUCED) {
      for (let i = 0; i < A.n; i++) {
        A.popT[i] = 0;
        A.pwait[i] = Math.random() * 0.1;
      }
      kick();
      await new Promise(r => setTimeout(r, 300));
    }
    S.ds = ds;
    segSet('dsSeg', ds);
    syncModeUI();
    scene = null;
    scene = buildScene();
    A = allocAnim(scene.n);
    setTargets(S.view, { snap: true });
    for (let i = 0; i < scene.n; i++) {
      A.pop[i] = 0;
      A.popT[i] = 1;
      A.pwait[i] = REDUCED ? 0 : A.order[i] * 0.34;
      A.dim[i] = 0;
    }
    if (REDUCED) A.pop.fill(1);
    gl.setCount(scene.n);
    recolor(true);
    renderHud(false);
    renderRank();
    renderLegend();
    drawBrush();
    fitCamera(true);
    syncHash();
    warmAll();
  } finally {
    transitioning = false;
    kick();
  }
}

function changeView(v) {
  if (v === S.view) return;
  S.view = v;
  setTargets(v);
  $('umapParams').classList.toggle('off', v !== 'umap');
  segSet('viewSeg', v);
  renderHud(false);
  fitCamera();
  syncHash();
  kick();
}

function changeColor(c) {
  if (c === S.color) return;
  S.color = c;
  if (c !== 'group') S.off.clear();
  if (c === 'group' && !scene.grp.groups.length) return;
  segSet('colorSeg', c);
  recolor();
  applyDim();
  syncHash();
}

/* cadrage par vue : l'UMAP remplit l'écran ; le cercle V·A laisse de la place aux libellés
   d'axes. Les deux se décalent vers la droite : le coin haut-gauche appartient au titre et aux réglages */
const FIT = { umap: { x: -0.2, y: 0, z: 1.14 }, va: { x: -0.16, y: 0, z: 0.84 }, vap: { x: -0.16, y: 0, z: 0.84 } };
function fitCamera(snap) {
  const f = FIT[S.view];
  cam.tx = f.x;
  cam.ty = f.y;
  cam.tz = f.z;
  if (snap) {
    cam.x = f.x;
    cam.y = f.y;
    cam.z = f.z;
    cam.vx = cam.vy = cam.vz = 0;
  }
  kick();
}

/* ── Segments à pastille glissante ─────────────────────────────────────────── */
function segInit(id, onPick) {
  const el = $(id);
  const ind = document.createElement('span');
  ind.className = 'ind';
  el.prepend(ind);
  el.querySelectorAll('button').forEach(b => {
    b.onclick = () => onPick(b.dataset.v);
  });
}
function segSet(id, v, instant) {
  const el = $(id),
    ind = el.querySelector('.ind');
  let on = null;
  if (!ind) return;
  el.querySelectorAll('button').forEach(b => {
    const p = b.dataset.v === v;
    b.setAttribute('aria-pressed', p);
    if (p) on = b;
  });
  if (!on) return;
  if (instant) el.classList.add('noanim');
  ind.style.width = on.offsetWidth + 'px';
  ind.style.transform = `translateX(${on.offsetLeft}px)`;
  if (instant) requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('noanim')));
}
function segRefresh() {
  segSet('dsSeg', S.ds, true);
  segSet('viewSeg', S.view, true);
  segSet('colorSeg', S.color, true);
}

/* ── Interactions ──────────────────────────────────────────────────────────── */
function pick(mx, my, maxd = 12) {
  if (!A) return -1;
  let best = -1,
    bd = maxd * maxd;
  for (let i = 0; i < A.n; i++) {
    if (A.dim[i] > 0.6 || A.pop[i] < 0.5) continue;
    const dx = w2sx(A.px[i]) - mx,
      dy = w2sy(A.py[i]) - my,
      d = dx * dx + dy * dy;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

function setHover(i, ev) {
  if (i !== S.hov) {
    S.hov = i;
    kick();
  }
  const tip = $('tip');
  if (i < 0 || !scene) {
    tip.style.display = 'none';
    return;
  }
  const s = scene,
    f = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(3);
  const g = s.grp.groups[s.grp.group[i]];
  tip.innerHTML = `<b>${s.ids[i].length > 24 ? s.files[i] : s.ids[i]}</b>${g && s.grp.groups.length > 1 ? ` · ${g.label}` : ''}
    ${
      s.noTruth
        ? `<div class="row"><span>Valence</span><span>${f(s.vp[i])}</span></div><div class="row"><span>Arousal</span><span>${f(s.ap[i])}</span></div>`
        : `<div class="row"><span>Valence true / pred.</span><span>${f(s.vt[i])} / ${f(s.vp[i])}</span></div>
    <div class="row"><span>Arousal true / pred.</span><span>${f(s.at[i])} / ${f(s.ap[i])}</span></div>
    <div class="row"><span>Valence rank error</span><span>larger than ${Math.round(s.errV[i] * 100)} %</span></div>
    <div class="row"><span>Arousal rank error</span><span>larger than ${Math.round(s.errA[i] * 100)} %</span></div>`
    }`;
  tip.style.display = 'block';
  const flip = ptr.x > W - 290,
    below = ptr.y > H - 140;
  tip.style.left = ptr.x + 'px';
  tip.style.top = ptr.y + 'px';
  tip.style.transform = `translate(${flip ? 'calc(-100% - 14px)' : '14px'}, ${below ? 'calc(-100% - 14px)' : '14px'})`;
}

/* Vue libre, toujours active, mais pilotée UNIQUEMENT par les boutons + / − / ⌂ (en bas à droite) et le clavier (+ − flèches, 0).
   Ni la molette (rayon d'écoute) ni le glisser (écoute) ne bougent la vue : on ne la déplace jamais par accident. */
const zoomBy = k => {
  cam.tz = clamp(cam.tz * k, 0.6, 40);
  kick();
};
const panBy = (dx, dy) => {
  const s = scaleNow();
  cam.tx = clamp(cam.tx + dx / s, -3, 3);
  cam.ty = clamp(cam.ty - dy / s, -3, 3);
  kick();
}; // px écran → monde (y vers le haut)

function stageInit() {
  fx = $('fx');
  fctx = fx.getContext('2d');
  const local = e => {
    const r = fx.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  /* tactile : un doigt = écouter (glisser) ou choisir (toucher) ; deux doigts = pincer pour zoomer, glisser pour déplacer la vue */
  const fingers = new Map();
  let pinch = null;
  const pinchNow = () => {
    const [a, b] = [...fingers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  fx.addEventListener('pointerdown', e => {
    fx.setPointerCapture(e.pointerId);
    const p = local(e);
    if (e.pointerType === 'touch') {
      fingers.set(e.pointerId, p);
      if (fingers.size === 2) {
        pinch = pinchNow();
        down = null;
        if (exploring) {
          exploring = false;
          audio.stopVoices();
        }
        return;
      }
    }
    down = { x: p.x, y: p.y, moved: false };
    audio.ensure();
    hideHint();
    kick();
  });
  fx.addEventListener('pointermove', e => {
    const p = local(e);
    if (fingers.has(e.pointerId)) {
      fingers.set(e.pointerId, p);
      if (pinch && fingers.size === 2) {
        const n = pinchNow();
        zoomBy(n.d / pinch.d);
        panBy(pinch.x - n.x, pinch.y - n.y);
        pinch = n;
        kick();
        return;
      }
    }
    ptr.x = p.x;
    ptr.y = p.y;
    cursor.in = true;
    if (down && !down.moved && Math.hypot(p.x - down.x, p.y - down.y) > 4) {
      down.moved = true;
      exploring = true;
      cursor.sx = p.x;
      cursor.sy = p.y;
    }
    // Pendant le drive, ou quand la bande écoute, la tête appartient à X / Y (ou à la bande) : un simple survol — bouton relâché — ne
    // la déplace pas (c'était le défaut : « quand je hover la fenêtre, même sans clic, ça change où les sons jouent »).
    if (exploring || !(drivingNow() || remoteListen > 0)) {
      cursor.x = p.x;
      cursor.y = p.y;
      if (!exploring && !S.listen) {
        cursor.sx = p.x;
        cursor.sy = p.y;
      }
    }
    setHover(transitioning ? -1 : pick(p.x, p.y), e);
    warmUp(p.x, p.y);
    kick();
  });
  const end = e => {
    if (e && fingers.delete(e.pointerId) && pinch) {
      if (fingers.size < 2) pinch = null;
      down = null;
      kick();
      return;
    }
    if (down && !down.moved && !transitioning) {
      const i = pick(down.x, down.y);
      if (i >= 0) select(i);
    }
    if (exploring) {
      exploring = false;
      if (!S.listen && !drivingNow()) audio.stopVoices();
    } // en drive, la tête reste où la souris l'a laissée
    down = null;
    kick();
  };
  fx.addEventListener('pointerup', end);
  fx.addEventListener('pointercancel', end);
  fx.addEventListener('pointerleave', () => {
    cursor.in = false;
    setHover(-1);
    if (S.listen && !exploring) audio.stopVoices();
    kick();
  });
  fx.addEventListener(
    'wheel',
    e => {
      e.preventDefault();
      hideHint(); // la molette règle le RAYON d'écoute, jamais la vue
      PREF.radius = clamp(PREF.radius * Math.exp(-e.deltaY * 0.0011), PREF_SPEC.radius[0], PREF_SPEC.radius[1]);
      store.set('p8.pref', JSON.stringify(PREF));
      prefApply();
      radiusFlash = performance.now();
      kick();
      try {
        if (window.max) window.max.outlet('ui', 'radius', Math.round(PREF.radius));
      } catch {
        /* */
      } // le bouton de Live suit la molette
    },
    { passive: false }
  );

  $('zIn').onclick = () => zoomBy(1.6);
  $('zOut').onclick = () => zoomBy(1 / 1.6);
  $('zReset').onclick = () => fitCamera();

  ['pointerup', 'touchend', 'click', 'keydown'].forEach(ev =>
    addEventListener(ev, () => audio.ensure(), { capture: true, passive: true })
  ); // téléphone : le son ne démarre que dans un geste fini (touchend / click)
  addEventListener('contextmenu', e => {
    if (matchMedia('(pointer:coarse)').matches && !e.target.closest('input, textarea')) e.preventDefault();
  }); // appui long : pas de menu (copier, enregistrer l'image…)
  new ResizeObserver(() => resize()).observe($('stage'));
}

/* Décoder un son prend 50–300 ms : sans préchargement, le premier glisser dans une zone démarre en retard.
   On décode donc, en tâche de fond et sans jouer, les ~10 sons les plus proches du curseur. */
let warmT = 0;
function warmUp(mx, my) {
  const now = performance.now();
  if (now - warmT < 160 || !A || transitioning) return;
  warmT = now;
  const R2 = (PREF.radius * 1.6) ** 2,
    near = [];
  for (let i = 0; i < A.n; i++) {
    if (A.dim[i] > 0.5) continue;
    const dx = w2sx(A.px[i]) - mx,
      dy = w2sy(A.py[i]) - my,
      d = dx * dx + dy * dy;
    if (d < R2) near.push([d, i]);
  }
  near.sort((a, b) => a[0] - b[0]);
  audio.prefetch(
    near
      .slice(0, Math.max(10, Math.round(PREF.voices) + 6))
      .map(([, i]) => audioUrl(i))
      .filter(Boolean)
  );
}

function resize() {
  const st = $('stage');
  W = Math.max(200, st.clientWidth);
  H = Math.max(200, st.clientHeight);
  DPR = Math.min(2, window.devicePixelRatio || 1);
  gl.resize(W, H, DPR);
  fx.width = Math.round(W * DPR);
  fx.height = Math.round(H * DPR);
  fx.style.width = W + 'px';
  fx.style.height = H + 'px';
  segRefresh();
  drawBrush();
  drawWave();
  kick();
}
addEventListener('resize', () => requestAnimationFrame(() => drawBrush()));

let hintGone = false;
function hideHint() {
  if (hintGone) return;
  hintGone = true;
  $('hint').classList.add('gone');
  store.set('p8.hint', '1');
}

/* ── Réglages ──────────────────────────────────────────────────────────────── */
const PREF_SPEC = {
  // clé : [min, max, pas, unité affichée]
  size: [1.2, 6, 0.1, 'px'],
  radius: [30, 160, 1, 'px'],
  fade: [0.05, 1.6, 0.05, 's'],
  fadeout: [0.05, 1.6, 0.05, 's'],
  mix: [0, 100, 1, ''],
  inertia: [0.02, 1.5, 0.02, 's'],
  voices: [1, VOICES_MAX, 1, ''],
  glow: [0, 2.5, 0.05, ''],
  nudge: [0, 120, 1, 'ms'] // compensation de latence du calage (Max → page → jweb~)
};
function prefApply() {
  audio.fade = PREF.fade;
  audio.fadeOut = PREF.fadeout;
  audio.setMix(PREF.mix);
  audio.setSoloLoop(!!PREF.loop);
  audio.setSync(!!PREF.sync);
  if ($('selSync')) {
    $('selSync').value = String(PREF.sync);
    $('selSync').hidden = !window.max;
  } // sans Max, pas d'horloge de Live : on ne propose rien
  if ($('btnLoop')) $('btnLoop').setAttribute('aria-pressed', PREF.loop ? 'true' : 'false');
  if ($('rankCard')) {
    $('rankCard').classList.toggle('collapsed', !PREF.rank);
    $('rankToggle').textContent = PREF.rank ? 'Hide' : 'Show';
    $('rankToggle').setAttribute('aria-expanded', PREF.rank ? 'true' : 'false');
  }
  if ($('pref_sizeByA')) $('pref_sizeByA').checked = !!PREF.sizeByA;
  for (const k of Object.keys(PREF_SPEC)) {
    const inp = $('pref_' + k),
      out = $('prefv_' + k);
    if (inp) inp.value = PREF[k];
    if (out)
      out.textContent =
        (k === 'size'
          ? (+PREF[k]).toFixed(1)
          : k === 'radius' || k === 'voices' || k === 'nudge' || k === 'mix'
            ? (+PREF[k]).toFixed(0)
            : (+PREF[k]).toFixed(2)) + (PREF_SPEC[k][3] ? ' ' + PREF_SPEC[k][3] : '');
  }
  kick();
}

function setMini(on) {
  // le lecteur n'existe que quand un son est sélectionné
  $('miniPlayer').hidden = !on;
  document.querySelector('main').classList.toggle('has-mini', on);
}
function toggleRank() {
  PREF.rank = PREF.rank ? 0 : 1;
  store.set('p8.pref', JSON.stringify(PREF));
  prefApply();
  if (PREF.rank) renderRank(); // le tableau était masqué (hauteur 0) : on recentre la ligne courante
}
/* Les réglages prennent la place du classement et du son choisi dans la colonne de droite ; la croix (ou Échap) les referme. */
function setSettings(open) {
  $('settings').hidden = !open;
  $('btnSet').setAttribute('aria-pressed', open);
  $('side').classList.toggle('settings-open', open);
  if (!open && PREF.rank) renderRank();
}
function prefInit() {
  try {
    Object.assign(PREF, JSON.parse(store.get('p8.pref') || '{}'));
  } catch {
    /* valeurs par défaut */
  }
  PREF.loop = PREF_DEFAULT.loop; // Loop coupé à chaque ouverture, comme les effets (même si un ancien réglage enregistré le laissait actif)
  for (const k of Object.keys(PREF)) if (!(k in PREF_DEFAULT) || !isFinite(PREF[k])) PREF[k] = PREF_DEFAULT[k];
  for (const k of Object.keys(PREF_SPEC)) {
    const inp = $('pref_' + k);
    if (!inp) continue;
    inp.oninput = () => {
      PREF[k] = +inp.value;
      store.set('p8.pref', JSON.stringify(PREF));
      prefApply();
    };
  }
  const cb = $('pref_sizeByA');
  cb.onchange = () => {
    PREF.sizeByA = cb.checked ? 1 : 0;
    store.set('p8.pref', JSON.stringify(PREF));
    prefApply();
    if (scene) recolor();
  };
  $('prefReset').onclick = () => {
    Object.assign(PREF, PREF_DEFAULT);
    store.set('p8.pref', JSON.stringify(PREF));
    prefApply();
    if (scene) recolor();
  };
  $('btnSet').onclick = () => setSettings($('settings').hidden);
  $('setClose').onclick = () => setSettings(false);
  prefApply();
}
/* ── Calage sur les temps forts de Live (device Max for Live) ──────────────────────────────────────
   Max envoie « beat bars beats units res tempo num den state » à chaque noire (metro 4n → transport, qui suit Live). On garde la
   dernière position et on prolonge au tempo : le prochain trait de grille (temps / mesure / 2 mesures) est une extrapolation, pas
   un message attendu. `nudge` compense le retard constant message → page → jweb~ : on démarre un peu AVANT le trait. */
const beatClock = { perf: 0, qpos: 0, tempo: 120, num: 4, den: 4, playing: false };
function onBeat(bars, beats, units, res, tempo, num, den, state) {
  [bars, beats, units, res, tempo, num, den] = [bars, beats, units, res, tempo, num, den].map(Number);
  if (!(tempo > 0) || !(num > 0) || !(den > 0) || !(res > 0) || !isFinite(bars + beats + units)) return;
  const c = beatClock;
  c.perf = performance.now();
  c.tempo = tempo;
  c.num = num;
  c.den = den;
  c.playing = !!+state;
  c.qpos = ((bars - 1) * num + (beats - 1)) * (4 / den) + units / res; // position en noires depuis le début du morceau
}
function clockLive() {
  const c = beatClock;
  return !!(c.playing && c.perf && performance.now() - c.perf < Math.max(1500, (3 * 60000) / c.tempo));
}
function syncGridQ() {
  // taille de la grille, en noires
  const bq = 4 / beatClock.den;
  return [0, bq, beatClock.num * bq, 2 * beatClock.num * bq][PREF.sync] || 0;
}
audio.gridAfter = tCtx => {
  // prochain trait ≥ tCtx, en temps AudioContext ; null sans horloge
  const gq = syncGridQ();
  if (!gq || !clockLive() || !audio.ctx) return null;
  const c = beatClock,
    qMs = 60000 / c.tempo,
    now = performance.now(),
    nudge = PREF.nudge;
  const tPerf = now + (tCtx - audio.ctx.currentTime) * 1000 + nudge; // on cherche le trait après tCtx + nudge…
  const q = c.qpos + (tPerf - c.perf) / qMs;
  const nextQ = Math.ceil(q / gq - 1e-6) * gq;
  const outPerf = c.perf + (nextQ - c.qpos) * qMs - nudge; // …puis on démarre `nudge` plus tôt
  return audio.ctx.currentTime + (outPerf - now) / 1000;
};
function setSync(n) {
  PREF.sync = Math.max(0, Math.min(3, Math.round(+n) || 0));
  store.set('p8.pref', JSON.stringify(PREF));
  prefApply();
  kick();
}
/* Dans Max, pas de survol de la souris pour préchauffer le décodage : un clic ou un glissé dans la bande attendrait le téléchargement
   et le décodage du son (50–300 ms). On décode donc tout le jeu en arrière-plan quand il tient dans le cache (≤ 150 sons). */
function warmAll() {
  if (!window.max || !scene || !A || scene.n > 150) return;
  const urls = [];
  for (let i = 0; i < scene.n; i++) {
    const u = audioUrl(i);
    if (u) urls.push(u);
  }
  audio.prefetch(urls);
}

/* ── Banque de sons « My sounds » ──────────────────────────────────────────── */
const BANK_MAX = 500; // ~0,5 s par son sur CPU (README) : 500 sons ≈ 4 min
let bankJob = null;

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  t.style.animation = 'none';
  void t.offsetWidth;
  t.style.animation = '';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    t.hidden = true;
  }, 5200);
}
function setProg(msg, frac, indet) {
  const p = $('bankProg');
  p.hidden = false;
  p.classList.toggle('indet', !!indet);
  $('bankMsg').textContent = msg;
  $('bankFill').style.width = (indet ? 35 : Math.round(frac * 100)) + '%';
}
const hideProg = () => {
  $('bankProg').hidden = true;
};

function setDis(segId, value, off) {
  const b = $(segId).querySelector(`[data-v="${value}"]`);
  if (b) b.disabled = off;
}
function fillModelSelect() {
  const sel = $('modelSelect'),
    isB = S.ds === 'bank',
    list = isB ? bank.serverModels : data.models,
    cur = isB ? bank.model : S.model;
  sel.innerHTML = '';
  list.forEach(m => {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = D.shortModel(m);
    sel.appendChild(o);
  });
  sel.value = cur;
}
/* sans labels humains : pas de vue « V·A true », pas de couleur « V·A true » ni « Rank error » */
function syncModeUI() {
  const isB = S.ds === 'bank';
  setDis('viewSeg', 'va', isB);
  setDis('colorSeg', 'va_true', isB);
  setDis('colorSeg', 'error', isB);
  $('viewSeg').querySelector('[data-v="umap"]').textContent = isB && bank.method === 'pca' ? 'PCA' : 'UMAP';
  if (isB) {
    if (S.view === 'va') S.view = 'vap';
    if (S.color === 'va_true' || S.color === 'error') S.color = 'va_pred';
  }
  $('umapParams').classList.toggle('off', S.view !== 'umap');
  fillModelSelect();
  segRefresh();
}

async function exportCsv() {
  if (B.LOCAL) {
    // pas de serveur : le navigateur télécharge le fichier
    const rows = bank.items.map(it => `"${it.name.replace(/"/g, '""')}",${it.v.toFixed(4)},${it.a.toFixed(4)}`);
    const url = URL.createObjectURL(
      new Blob(['\ufeffname,valence,arousal\n' + rows.join('\n') + '\n'], { type: 'text/csv' })
    );
    Object.assign(document.createElement('a'), { href: url, download: 'affective-meter.csv' }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Downloaded affective-meter.csv (${rows.length} sounds)`);
    return;
  }
  try {
    const r = await fetch('/export_csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows: bank.items.map(it => [it.name, it.v, it.a]) })
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    toast(`Saved ${j.n} sounds to ${j.path}`);
  } catch (e) {
    toast('Export failed: ' + e.message);
  }
}

/* embedding séquentiel (le serveur est derrière un verrou : un son à la fois) puis projection, puis affichage */
async function embedEntries(entries) {
  const target = bank,
    ac = new AbortController();
  bankJob = ac; // `bank` peut être vidé ou remplacé pendant l'attente : on garde SA banque
  let fail = 0;
  if (B.LOCAL) {
    setProg('Loading the model…', 0, true);
    try {
      await (await B.local()).load(p => setProg(`Downloading the model… ${Math.round(p * 100)} %`, p, p >= 1));
    } catch (e) {
      bankJob = null;
      hideProg();
      toast('Could not load the model: ' + e.message);
      if (!target.items.length) clearBank(false);
      return;
    }
  }
  for (let k = 0; k < entries.length && !ac.signal.aborted; k++) {
    setProg(`Embedding ${k + 1} / ${entries.length}`, k / entries.length);
    try {
      target.add(entries[k], await B.embedOne(entries[k].file, ac.signal));
    } catch (e) {
      if (e.name === 'AbortError') break;
      fail++;
      console.warn('embed', entries[k].rel, e.message);
    }
  }
  if (bankJob === ac) bankJob = null; // pas celle d'un travail plus récent
  if (bank !== target) {
    hideProg();
    return;
  } // « Clear » pendant l'embedding : il n'y a plus rien à projeter
  if (bank.items.length < 2) {
    hideProg();
    toast(bank.items.length ? 'Need at least 2 sounds' : 'No sound could be embedded');
    if (!bank.items.length) clearBank(false);
    return;
  }
  setProg('Projecting…', 1, true);
  await bank.projectAll(+S.nn, +S.md);
  hideProg();
  if (fail) toast(`${fail} file${fail > 1 ? 's' : ''} could not be read`);
  $('dsBank').hidden = false;
  $('bankClear').hidden = false;
  await changeDataset('bank', true);
}

async function addSounds(entries) {
  let info;
  try {
    info = await B.serverInfo();
  } catch {
    toast('The prediction server is not running — start it with ./lancer.sh');
    return;
  }
  const skipped = entries.filter(e => B.isUnsupportedAudio(e.file)).length;
  let list = entries.filter(e => B.isAudio(e.file));
  if (!list.length) {
    toast(skipped ? 'M4A and AAC cannot be decoded — convert to WAV, FLAC, MP3 or OGG' : 'No audio files found');
    return;
  }
  if (skipped) toast(`${skipped} M4A / AAC file${skipped > 1 ? 's' : ''} skipped — convert to WAV, FLAC, MP3 or OGG`);
  list = bank ? list.filter(e => !bank.has(e)) : list; // doublons : comparés à la banque ACTUELLE, avant tout remplacement
  let prior = [];
  if (bank && bank.model !== info.current) {
    prior = bank.items.map(it => ({ file: it.file, rel: it.rel }));
    bank.dispose();
    bank = null;
  } // le serveur a changé de modèle : on ré-embedde tout
  if (!bank) bank = new B.Bank(info.current, info.models);
  if (!list.length && !prior.length) {
    toast('Already added');
    return;
  }
  const room = BANK_MAX - bank.items.length - prior.length;
  if (list.length > room) {
    toast(`Limited to ${BANK_MAX} sounds — using the first ${Math.max(0, room)}`);
    list = list.slice(0, Math.max(0, room));
  }
  await embedEntries([...prior, ...list]);
}

function clearBank(goBack = true) {
  if (bankJob) bankJob.abort();
  if (bank) bank.dispose();
  bank = data.none ? emptyBank() : null;
  $('dsBank').hidden = true;
  $('bankClear').hidden = true;
  hideProg();
  if (data.none) changeDataset('bank', true);
  else if (goBack && S.ds === 'bank') changeDataset('add_test');
  else segRefresh();
}

function bankInit() {
  const closeAdd = () => {
    $('addPop').hidden = true;
    $('btnAdd').setAttribute('aria-pressed', false);
  };
  $('btnAdd').onclick = e => {
    e.stopPropagation();
    const o = $('addPop').hidden;
    setSettings(false);
    $('addPop').hidden = !o;
    $('btnAdd').setAttribute('aria-pressed', o);
  };
  $('btnSet').addEventListener('click', closeAdd);
  addEventListener('pointerdown', e => {
    if (!$('addPop').hidden && !e.target.closest('#addPop, #btnAdd')) closeAdd();
  });
  $('addFiles').onclick = () => $('fileIn').click();
  $('addDir').onclick = () => $('dirIn').click();
  for (const id of ['fileIn', 'dirIn'])
    $(id).onchange = e => {
      const ent = B.fromInput(e.target.files);
      e.target.value = '';
      closeAdd();
      addSounds(ent);
    };
  $('bankCancel').onclick = () => {
    if (bankJob) bankJob.abort();
  };
  $('rankCsv').onclick = exportCsv;
  $('bankClear').onclick = () => {
    clearBank();
    closeAdd();
  };
  // glisser-déposer de fichiers ou de dossiers, partout sur la page
  let depth = 0;
  const veil = $('dropveil');
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragenter', e => {
    if (hasFiles(e)) {
      depth++;
      veil.classList.add('on');
    }
  });
  addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) veil.classList.remove('on');
  });
  addEventListener('dragover', e => {
    if (hasFiles(e)) e.preventDefault();
  });
  addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    veil.classList.remove('on');
    B.fromDrop(e.dataTransfer).then(addSounds);
  });
}

/* ── Clavier ───────────────────────────────────────────────────────────────── */
function keysInit() {
  const order = D.DS_ORDER,
    cols = ['va_true', 'va_pred', 'error', 'group'];
  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target && /^(SELECT|INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
    const k = e.key;
    if (k === ' ' && e.target && e.target.tagName === 'BUTTON') return;
    if (k === '1') changeView('umap');
    else if (k === '2') changeView('va');
    else if (k === '3') changeView('vap');
    else if (k === 'c' || k === 'C') changeColor(cols[(cols.indexOf(S.color) + 1) % cols.length]);
    else if (k === 't' || k === 'T') setTheme(S.theme === 'dark' ? 'light' : 'dark');
    else if (k === 'l' || k === 'L') toggleListen();
    else if (k === 'a' || k === 'A') toggleAnchors();
    else if (k === 'r' || k === 'R') toggleRank();
    else if ((k === 'q' || k === 'Q') && window.max) setSync(((+PREF.sync || 0) + 1) % 4);
    else if (k === '0') fitCamera();
    else if (k === '+' || k === '=') zoomBy(1.25);
    else if (k === '-' || k === '_') zoomBy(1 / 1.25);
    else if (k.startsWith('Arrow') && !e.shiftKey) {
      e.preventDefault();
      panBy(k === 'ArrowLeft' ? -90 : k === 'ArrowRight' ? 90 : 0, k === 'ArrowUp' ? -90 : k === 'ArrowDown' ? 90 : 0);
    } else if (k === ' ') {
      e.preventDefault();
      audio.toggleSolo();
      kick();
    } else if (k === '?') $('help').hidden = !$('help').hidden;
    else if (k === 'Escape') {
      if ($('hud').classList.contains('open')) {
        setCtl(false);
        return;
      }
      if (!$('addPop').hidden) {
        $('addPop').hidden = true;
        $('btnAdd').setAttribute('aria-pressed', false);
        return;
      }
      if (!$('settings').hidden) {
        setSettings(false);
        return;
      }
      if (!$('help').hidden) {
        $('help').hidden = true;
        return;
      }
      S.brush = null;
      S.off.clear();
      select(-1);
      applyDim();
    } else if (k === 'ArrowRight' && e.shiftKey) changeDataset(order[(order.indexOf(S.ds) + 1) % order.length]);
  });
}
function stepModel(d) {
  const list = S.ds === 'bank' ? bank.serverModels : data.models,
    cur = S.ds === 'bank' ? bank.model : S.model,
    i = list.indexOf(cur);
  changeModel(list[(i + d + list.length) % list.length]);
}
function toggleListen() {
  S.listen = !S.listen;
  $('btnListen').setAttribute('aria-pressed', S.listen);
  if (S.listen) audio.ensure();
  else if (!exploring) audio.stopVoices();
  kick();
}
function toggleAnchors() {
  S.anchors = !S.anchors;
  $('btnAnchors').setAttribute('aria-pressed', S.anchors);
  kick();
}

/* ── URL ───────────────────────────────────────────────────────────────────── */
let hashT = 0;
function syncHash() {
  clearTimeout(hashT);
  hashT = setTimeout(() => {
    try {
      const h = `#m=${encodeURIComponent(S.model)}&d=${S.ds}&v=${S.view}&c=${S.color}&nn=${S.nn}&md=${S.md}`;
      history.replaceState(null, '', h);
      sessionStorage.setItem('p8.viz', h);
    } catch {
      /* file:// */
    }
  }, 250);
}
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  const o = {};
  for (const [k, v] of h) o[k] = v;
  return o;
}

/* ── Démarrage ─────────────────────────────────────────────────────────────── */
async function main() {
  const stored = store.get('p8.theme');
  setTheme(stored || 'dark', false);
  if (store.get('p8.hint')) {
    hintGone = true;
    $('hint').classList.add('gone');
  }

  try {
    gl = new PointGL($('gl'));
  } catch (e) {
    $('loadMsg').textContent = 'WebGL2 indisponible : ' + e.message;
    return;
  }
  stageInit();
  brushInit();
  keysInit();
  prefInit();
  bankInit();
  try {
    maxInlets();
  } catch (e) {
    console.error('maxInlets', e);
  }
  document.fonts &&
    document.fonts.ready.then(() => {
      segRefresh();
    });

  const bar = document.querySelector('.loadbar'),
    fill = $('loadFill'),
    msg = $('loadMsg');
  const t0 = performance.now();
  try {
    [data, meta, anchorList] = await Promise.all([
      D.loadEmbeddings('embeddings.json', m => {
        if (m.phase === 'download') {
          const mb = x => (x / 1048576).toFixed(0);
          if (m.total) {
            fill.style.width = (100 * m.loaded) / m.total + '%';
            msg.textContent = `Reading embeddings.json — ${mb(m.loaded)} / ${mb(m.total)} MB`;
          } else {
            bar.classList.add('indet');
            msg.textContent = `Reading embeddings.json — ${mb(m.loaded)} MB`;
          }
        } else {
          bar.classList.add('indet');
          msg.textContent = 'Preparing the 576 projections…';
        }
      }).catch(e => {
        if (/HTTP 404/.test(e.message)) return D.NO_DATA;
        throw e;
      }), // pas de fichier : pas de banque de référence
      D.loadMeta(),
      D.loadAnchors()
    ]);
  } catch (e) {
    bar.classList.remove('indet');
    msg.textContent =
      '⚠ ' + e.message + ' — embeddings.json (~103 MB) must be in embeddings_viewer/ and served over http, not file://';
    return;
  }
  if (data.warnings.length) console.warn('embeddings.json : hypothèses non vérifiées', data.warnings);
  metrics = new D.Metrics(data);

  // enveloppe convexe des ancres (chaîne monotone)
  {
    const pts = anchorList.map(a => ({ ...a })).sort((p, q) => p.v - q.v || p.a - q.a),
      cr = (o, a, b) => (a.v - o.v) * (b.a - o.a) - (a.a - o.a) * (b.v - o.v);
    const lo = [],
      up = [];
    for (const p of pts) {
      while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
      lo.push(p);
    }
    for (const p of [...pts].reverse()) {
      while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop();
      up.push(p);
    }
    hull = lo.slice(0, -1).concat(up.slice(0, -1));
  }

  // sélecteurs
  const msel = $('modelSelect');
  data.models.forEach(m => {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = D.shortModel(m);
    msel.appendChild(o);
  });
  const nns = [...new Set(data.cfgs.map(c => /nn(\d+)/.exec(c)[1]))].sort((a, b) => a - b),
    mds = [...new Set(data.cfgs.map(c => /md([\d.]+)/.exec(c)[1]))].sort((a, b) => a - b);
  $('nnSelect').innerHTML = nns.map(v => `<option>${v}</option>`).join('');
  $('mdSelect').innerHTML = mds.map(v => `<option>${v}</option>`).join('');

  const h = readHash();
  S.model = data.models.includes(h.m) ? h.m : data.models[0];
  if (D.DS_ORDER.includes(h.d) && !data.none) S.ds = h.d;
  if (['umap', 'va', 'vap'].includes(h.v)) S.view = h.v;
  if (['va_true', 'va_pred', 'error', 'group'].includes(h.c)) S.color = h.c;
  if (nns.includes(h.nn)) S.nn = h.nn;
  else if (nns.includes('15')) S.nn = '15';
  if (mds.includes(h.md)) S.md = h.md;
  else if (mds.includes('0.1')) S.md = '0.1';
  msel.value = S.model;
  $('nnSelect').value = S.nn;
  $('mdSelect').value = S.md;
  if (data.none) {
    // seulement « My sounds » : une banque vide, et pas de choix de jeu
    S.ds = 'bank';
    bank = emptyBank();
    $('dsSeg').parentElement.hidden = true;
    const p = $('addPop').querySelector('p');
    p.innerHTML = p.innerHTML.replace(/ Your sounds get.*$/, '');
  }
  if (B.LOCAL)
    document.querySelectorAll('.testnote').forEach(el => {
      el.hidden = false;
    });
  $('umapParams').classList.toggle('off', S.view !== 'umap');

  scene = buildScene();
  A = allocAnim(scene.n);
  gl.setCount(scene.n);
  setTargets(S.view, { snap: true });
  for (let i = 0; i < scene.n; i++) {
    A.pop[i] = 0;
    A.popT[i] = 1;
    A.pwait[i] = REDUCED ? 0 : A.order[i] * 0.5 + 0.15;
  }
  if (REDUCED) A.pop.fill(1);
  recolor(true);

  segInit('dsSeg', changeDataset);
  segInit('viewSeg', changeView);
  segInit('colorSeg', changeColor);
  if (data.none) syncModeUI();
  msel.onchange = () => changeModel(msel.value);
  $('prevModel').onclick = () => stepModel(-1);
  $('nextModel').onclick = () => stepModel(1);
  $('nnSelect').onchange = e => {
    S.nn = e.target.value;
    changeUmap();
  };
  $('mdSelect').onchange = e => {
    S.md = e.target.value;
    changeUmap();
  };
  $('btnTheme').onclick = () => setTheme(S.theme === 'dark' ? 'light' : 'dark');
  $('btnListen').onclick = toggleListen;
  $('btnAnchors').onclick = toggleAnchors;
  mountFxPanel(rack, $('btnFx'), $('side'));
  $('btnCtl').onclick = () => setCtl(!$('hud').classList.contains('open'));
  $('btnHelp').onclick = () => {
    $('help').hidden = false;
  };
  $('helpClose').onclick = () => {
    $('help').hidden = true;
  };
  $('help').onclick = e => {
    if (e.target === $('help')) $('help').hidden = true;
  };
  $('btnPlay').onclick = () => {
    audio.toggleSolo();
    armDeselect();
    kick();
  };
  $('btnLoop').onclick = toggleLoop;
  $('selSync').onchange = () => setSync($('selSync').value);
  $('rankToggle').onclick = toggleRank;
  const wv = $('wave');
  let wSkip = false;
  const wFrac = e => {
    const r = wv.getBoundingClientRect();
    return clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1);
  };
  const wNear = e => {
    // poignée à moins de 8 px : 0 = début, 1 = fin, -1 = aucune
    const r = wv.getBoundingClientRect(),
      x = e.clientX - r.left,
      [a, b] = audio.region();
    if (!audio.solo || !audio.solo.ent) return -1;
    const da = Math.abs(x - a * r.width),
      db = Math.abs(x - b * r.width);
    return Math.min(da, db) > 8 ? -1 : da <= db ? 0 : 1;
  };
  wv.addEventListener('pointerdown', e => {
    const k = wNear(e);
    if (k < 0) return;
    const [a, b] = audio.region();
    wDrag = { k, a, b };
    wv.setPointerCapture(e.pointerId);
    e.preventDefault();
    kick();
  });
  wv.addEventListener('pointermove', e => {
    if (!wDrag) {
      wv.style.cursor = wNear(e) >= 0 ? 'ew-resize' : 'pointer';
      return;
    }
    const f = wFrac(e),
      gap = Math.min(0.1, audio.solo.ent.dur / 2) / audio.solo.ent.dur;
    if (wDrag.k === 0) wDrag.a = Math.min(f, wDrag.b - gap);
    else wDrag.b = Math.max(f, wDrag.a + gap);
    drawWave();
  });
  const wEnd = () => {
    if (!wDrag) return;
    const { a, b } = wDrag;
    wDrag = null;
    wSkip = true;
    setTimeout(() => {
      wSkip = false;
    }, 0); // le « click » qui suit ne doit pas chercher
    audio.setRegion(a, b);
    kick();
  };
  wv.addEventListener('pointerup', wEnd);
  wv.addEventListener('pointercancel', wEnd);
  wv.addEventListener('click', e => {
    if (wSkip) return;
    audio.seekSolo(wFrac(e));
    armDeselect();
    kick();
  });
  wv.addEventListener('dblclick', () => {
    audio.setRegion(0, 1);
    kick();
  }); // tout le son

  resize();
  renderHud(false);
  renderRank();
  renderLegend();
  drawBrush();
  syncHash();
  warmAll();
  segRefresh();
  fitCamera(true);
  if (!hintGone && !window.max && !matchMedia('(max-width:760px)').matches) setCtl(true); // un nouveau visiteur voit tout de suite les réglages (jeu, vue, couleur) ; sur grand écran ils sont déjà visibles

  const dt = performance.now() - t0,
    wait = Math.max(0, 450 - dt);
  setTimeout(() => {
    $('loader').classList.add('done');
    kick();
  }, wait);
  kick();
  window.__p8 = {
    addSounds,
    clearBank,
    get driving() {
      return drivingNow();
    },
    get bank() {
      return bank;
    },
    S,
    get scene() {
      return scene;
    },
    get A() {
      return A;
    },
    cam,
    audio,
    rack,
    changeModel,
    changeView,
    changeColor,
    changeDataset,
    select,
    setTheme,
    w2sx,
    w2sy
  };
}

main();
