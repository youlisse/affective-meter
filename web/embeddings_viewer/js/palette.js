/* ============================================================================
   P8 — palette des données (valence/arousal, erreur, catégories)

   Règles (skill dataviz) :
   · Valence = POLARITÉ  → divergent : deux teintes (violet ↔ vert) + milieu neutre.
   · Arousal = MAGNITUDE → la TAILLE du point (voir main.js, par percentile). Une teinte portant deux
                           informations (hue + intensité) se lisait mal : tout virait au gris.
   · Erreur  = MAGNITUDE → séquentiel, UNE teinte : blanc (peu d'erreur) → rouge (grosse erreur). La luminosité baisse à chaque cran,
                 donc lisible en CVD ; le vert→rouge reste exclu (c'est la luminosité, pas la teinte, qui porte l'ordre).
   · Catégories = IDENTITÉ → palette catégorielle de référence, ordre fixe, jamais cyclée.
   Ne recolore jamais selon le rang : la couleur suit l'entité.
   ========================================================================== */

/* palette catégorielle de référence (skill dataviz / palette.md), ordre FIXE */
export const CAT = {
  light: ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'],
  dark: ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767']
};
export const CAT_NEUTRAL = { light: '#9AA1B2', dark: '#7F889F' };

export function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const mix = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];

/* (valence, arousal) ∈ [-1,1]² → [r,g,b,a] 0..255 : une ROUE CHROMATIQUE (idée de l'auteur, 2026-12-15). L'ANGLE dans le plan V·A donne la teinte —
   cyan 358°–52°, bleu 52°–102°, violet 102°–167°, rose 167°–178°, rouge 178°–270°, orange 270°–295°, jaune 295°–325°, vert 325°–358° (angle trigonométrique, 0° = droite ; roue tournée de π/4 dans le sens des aiguilles, largeurs recalées le 2026-12-17 : violet plus large, rose étroit, rouge large, orange à partir de 270°) — et la distance au centre ne fait que renforcer
   la couleur (jamais de gris au centre). Teintes en OKLCH : à clarté constante, aucune teinte ne paraît plus claire qu'une autre.
   La taille du point porte aussi l'arousal. `bg` est conservé dans la signature des appelants mais ignoré. */
const HUES = [
  [0, 172.5],
  [52.5, 225],
  [102.5, 270],
  [167.5, 325],
  [178, 350],
  [200, 380],
  [250, 400],
  [270, 410],
  [295, 435],
  [325, 475],
  [357.5, 530],
  [360, 532.5]
]; // angle (°, depuis +valence, sens trigo) → teinte OKLCH (°, dépliée : 385 = 25, 445 = 85, 505 = 145)
const LCH = { light: [0.77, 0.12], dark: [0.78, 0.16] }; // clarté, chroma maximale
function oklch(L, C, h) {
  h *= Math.PI / 180;
  const a = C * Math.cos(h),
    b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3,
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3,
    s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ].map(x => 255 * clamp(x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055, 0, 1));
}
export function vaColor(v, a, theme, bg) {
  let ang = (Math.atan2(a, v) * 180) / Math.PI;
  if (ang < 0) ang += 360;
  let k = 1;
  while (k < HUES.length - 1 && ang > HUES[k][0]) k++;
  const [a0, h0] = HUES[k - 1],
    [a1, h1] = HUES[k],
    hue = h0 + ((h1 - h0) * (ang - a0)) / (a1 - a0);
  const [L, C] = LCH[theme],
    r = Math.min(1, Math.hypot(v, a));
  const c = oklch(L, C * (0.5 + 0.5 * Math.min(1, r / 0.5)), hue);
  return [c[0], c[1], c[2], 240];
}

/* erreur de rang, 0..1 (= rang de l'erreur parmi les sons du jeu, voir data.js) → rgba.
   Blanc, rose pâle, saumon, rouge franc, puis rouge profond. Les arrêts sont assez espacés en luminosité pour qu'une erreur MOYENNE
   (saumon) ne se confonde pas avec une GROSSE (rouge franc, puis profond). Même départ dans les deux thèmes ; la FIN diffère :
   sur fond clair le rouge se fonce (contraste ≥ 6:1), sur fond sombre il reste vif — un rouge foncé y tomberait à 2,6:1 et les
   pires erreurs seraient les moins visibles. */
const ERR = {
  light: [
    [0, [255, 255, 255]],
    [0.12, [255, 227, 221]],
    [0.35, [255, 180, 166]],
    [0.6, [255, 122, 102]],
    [0.82, [238, 59, 43]],
    [1, [183, 0, 13]]
  ],
  dark: [
    [0, [255, 255, 255]],
    [0.12, [255, 230, 224]],
    [0.35, [255, 184, 170]],
    [0.6, [255, 128, 108]],
    [0.82, [255, 62, 46]],
    [1, [235, 0, 18]]
  ]
};
export function errColor(e, theme) {
  const R = ERR[theme];
  e = clamp(e, 0, 1);
  let i = 1;
  while (i < R.length - 1 && e > R[i][0]) i++;
  const [e0, c0] = R[i - 1],
    [e1, c1] = R[i],
    c = mix(c0, c1, (e - e0) / (e1 - e0));
  return [c[0], c[1], c[2], 240];
}
/* la rampe entière, pour la légende : n couleurs régulièrement espacées */
export const errRamp = (n, theme) => Array.from({ length: n }, (_, k) => errColor(k / (n - 1), theme));

/* indice de catégorie → rgba ; -1 = « autre / neutre » */
/* 7 teintes de base. Au-delà — demande de l'auteur : « choisis des teintes un peu différentes des mêmes » — les MÊMES teintes, un peu plus claires
   (palier 2) puis un peu plus sombres (palier 3), avec la teinte décalée de ±9° : 3 paliers × 7 = 21 catégories ; ensuite, neutre. On ne génère
   donc pas de teinte nouvelle. Contrepartie assumée : plus une catégorie est loin dans la liste, moins elle se distingue de la teinte dont elle
   dérive (surtout en CVD) — cliquer une pastille de la légende isole le groupe. */
export const CAT_BASE = 7,
  CAT_MAX = 21;
function shade(rgb, dh, dl) {
  // décale la teinte de dh degrés et la clarté de dl, en HSL
  const [r, g, b] = rgb.map(x => x / 255),
    mx = Math.max(r, g, b),
    mn = Math.min(r, g, b),
    d = mx - mn;
  let h = 0,
    l = (mx + mn) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (d) h = 60 * (mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4);
  h = (h + dh + 360) % 360;
  l = clamp(l + dl, 0.22, 0.85);
  const f = n => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}
export function catColor(i, theme) {
  if (i < 0 || i >= CAT_MAX) {
    const n = hexToRgb(CAT_NEUTRAL[theme]);
    return [n[0], n[1], n[2], 235];
  }
  const tier = Math.floor(i / CAT_BASE),
    c = hexToRgb(CAT[theme][i % CAT_BASE]);
  const [dh, dl] = [
    [0, 0],
    [9, 0.13],
    [-9, -0.13]
  ][tier];
  return [...(tier ? shade(c, dh, dl) : c), 235];
}

export const css = (c, a) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a ?? c[3] / 255})`;
