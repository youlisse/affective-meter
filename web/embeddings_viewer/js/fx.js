/* fx.js — effets d'ÉCOUTE partagés par les deux pages : passe-bas, passe-haut, delay, reverb.

   Ils ne changent que ce qu'on ENTEND. Les prédictions et les positions restent calculées sur le son original (décision de l'auteur :
   repasser le son traité dans le modèle coûterait trop de calcul). Les effets s'enchaînent dans l'ordre où on les ajoute, sur un bus
   unique (pas un par voix : 32 voix coûtent autant qu'une). La config vit dans localStorage (`p8.fx`) : elle suit d'une page à l'autre. */

const KEY = 'p8.fx';
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

/* paramètres : étiquette, unité d'affichage, bornes, échelle log (fréquences), valeur par défaut */
export const SPEC = {
  lowpass: {
    label: 'Low-pass',
    p: {
      freq: { label: 'Cutoff', unit: 'Hz', min: 40, max: 20000, log: 1, def: 4000 },
      q: { label: 'Resonance', unit: '', min: 0.3, max: 8, def: 0.7 }
    }
  },
  highpass: {
    label: 'High-pass',
    p: {
      freq: { label: 'Cutoff', unit: 'Hz', min: 20, max: 8000, log: 1, def: 200 },
      q: { label: 'Resonance', unit: '', min: 0.3, max: 8, def: 0.7 }
    }
  },
  delay: {
    label: 'Delay',
    p: {
      time: { label: 'Time', unit: 'ms', min: 20, max: 1000, def: 320 },
      feedback: { label: 'Feedback', unit: '%', min: 0, max: 0.85, def: 0.35 },
      mix: { label: 'Mix', unit: '%', min: 0, max: 1, def: 0.35 }
    }
  },
  reverb: {
    label: 'Reverb',
    p: {
      size: { label: 'Size', unit: 's', min: 0.4, max: 6, def: 2.2 },
      mix: { label: 'Mix', unit: '%', min: 0, max: 1, def: 0.3 }
    }
  }
};
const defaults = type => Object.fromEntries(Object.entries(SPEC[type].p).map(([k, p]) => [k, p.def]));

/* réponse impulsionnelle de la reverb : bruit blanc adouci par un passe-bas fixe (un pôle, ≈ 3 kHz), à décroissance cubique (1 − t/T)³ — soit
   −60 dB à 0,9 T —, décorrélé gauche / droite, à ÉNERGIE UNITAIRE. Pas de réflexions précoces ni de pré-délai, et l'amortissement ne dépend pas de la
   fréquence (les aigus ne s'éteignent pas plus vite que les graves) : une salle générique, pas le modèle d'une vraie. Tirée au hasard à chaque taille :
   le niveau du « mix » ne dépend alors pas de la taille (la normalisation automatique de ConvolverNode rendait les grandes salles muettes) */
function makeIR(ctx, sec) {
  const n = Math.max(1, Math.floor(ctx.sampleRate * sec)),
    ir = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    let lp = 0;
    let e = 0;
    for (let i = 0; i < n; i++) {
      lp += 0.35 * (Math.random() * 2 - 1 - lp);
      d[i] = lp * Math.pow(1 - i / n, 3);
      e += d[i] * d[i];
    }
    e = Math.sqrt(e) || 1;
    for (let i = 0; i < n; i++) d[i] /= e;
  }
  return ir;
}

/* un effet = {in, out, set(clé, valeur, instant)} ; `instant` à l'attache, sinon une rampe de 30 ms (pas de craquement) */
function build(ctx, type) {
  const ramp = (param, v, instant) => (instant ? (param.value = v) : param.setTargetAtTime(v, ctx.currentTime, 0.03));
  if (type === 'lowpass' || type === 'highpass') {
    const f = ctx.createBiquadFilter();
    f.type = type;
    return { in: f, out: f, set: (k, v, i) => ramp(k === 'freq' ? f.frequency : f.Q, v, i) };
  }
  const inn = ctx.createGain(),
    out = ctx.createGain(),
    dry = ctx.createGain(),
    wet = ctx.createGain();
  inn.connect(dry);
  dry.connect(out);
  wet.connect(out);
  if (type === 'delay') {
    const d = ctx.createDelay(1.2),
      fb = ctx.createGain();
    inn.connect(d);
    d.connect(wet);
    d.connect(fb);
    fb.connect(d); // la répétition rebouclée, plafonnée à 0,85 : au-delà elle s'emballe
    return {
      in: inn,
      out,
      set: (k, v, i) =>
        k === 'time' ? ramp(d.delayTime, v / 1000, i) : k === 'feedback' ? ramp(fb.gain, v, i) : ramp(wet.gain, v, i)
    };
  }
  const conv = ctx.createConvolver();
  conv.normalize = false;
  inn.connect(conv);
  conv.connect(wet);
  let timer = 0;
  return {
    in: inn,
    out,
    set: (k, v, i) => {
      if (k !== 'size') return ramp(wet.gain, v, i);
      clearTimeout(timer);
      const make = () => {
        conv.buffer = makeIR(ctx, v);
      };
      i ? make() : (timer = setTimeout(make, 120)); // on ne régénère pas l'IR à chaque cran du curseur
    }
  };
}

export class FxRack {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.items = []; // coupés à chaque ouverture ; ajouter un effet les rallume
    this.subs = [];
    this.uid = 0;
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s) {
        this.items = (s.items || [])
          .filter(i => SPEC[i.type])
          .map(i => ({ id: ++this.uid, type: i.type, on: i.on !== false, p: { ...defaults(i.type), ...i.p } }));
      }
    } catch {
      /* config absente ou illisible : rack vide */
    }
  }
  get active() {
    return this.enabled && this.items.some(i => i.on);
  }
  subscribe(fn) {
    this.subs.push(fn);
  }
  save() {
    try {
      localStorage.setItem(
        KEY,
        JSON.stringify({ on: this.enabled, items: this.items.map(({ type, on, p }) => ({ type, on, p })) })
      );
    } catch {
      /* navigation privée */
    }
  }
  changed() {
    this.save();
    this.rebuild();
    this.subs.forEach(f => f(this));
  }

  /* branche le rack sur un AudioContext : entrée → effets → sortie. Les nœuds n'existent qu'à partir d'ici ; avant, ce n'est que de la config. */
  attach(ctx) {
    if (this.ctx) return;
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    for (const it of this.items) this.node(it);
    this.rebuild();
  }
  node(it) {
    it.node = build(this.ctx, it.type);
    for (const [k, v] of Object.entries(it.p)) it.node.set(k, v, true);
  }
  rebuild() {
    if (!this.ctx) return;
    this.input.disconnect();
    for (const it of this.items) it.node.out.disconnect();
    let prev = this.input;
    if (this.enabled)
      for (const it of this.items)
        if (it.on) {
          prev.connect(it.node.in);
          prev = it.node.out;
        }
    prev.connect(this.output);
  }
  add(type) {
    this.enabled = true;
    const it = { id: ++this.uid, type, on: true, p: defaults(type) };
    if (this.ctx) this.node(it);
    this.items.push(it);
    this.changed();
  }
  remove(id) {
    const it = this.items.find(x => x.id === id);
    if (it && it.node) it.node.out.disconnect();
    this.items = this.items.filter(x => x.id !== id);
    this.changed();
  }
  toggle(id) {
    const it = this.items.find(x => x.id === id);
    if (it) {
      it.on = !it.on;
      this.changed();
    }
  }
  move(id, to) {
    const i = this.items.findIndex(x => x.id === id);
    if (i < 0) return;
    const [it] = this.items.splice(i, 1);
    this.items.splice(clamp(to, 0, this.items.length), 0, it);
    this.changed();
  }
  setEnabled(on) {
    this.enabled = !!on;
    this.changed();
  }
  set(id, key, v) {
    const it = this.items.find(x => x.id === id);
    if (!it) return;
    it.p[key] = v;
    if (it.node) it.node.set(key, v);
    this.save();
  } // pas de re-rendu : on est en train de tirer un curseur
}

/* ── la boîte flottante ───────────────────────────────────────────────────── */
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e ? (e[k] = v) : e.setAttribute(k, v);
  e.append(...kids);
  return e;
};
const toT = (p, v) => (p.log ? Math.log(v / p.min) / Math.log(p.max / p.min) : (v - p.min) / (p.max - p.min));
const fromT = (p, t) => (p.log ? p.min * Math.pow(p.max / p.min, t) : p.min + t * (p.max - p.min));
function fmt(p, v) {
  if (p.unit === 'Hz') return v >= 1000 ? (v / 1000).toFixed(1) + ' kHz' : Math.round(v) + ' Hz';
  if (p.unit === 'ms') return Math.round(v) + ' ms';
  if (p.unit === 's') return v.toFixed(1) + ' s';
  if (p.unit === '%') return Math.round(v * 100) + ' %';
  return v.toFixed(1);
}

/* `btn` ouvre / ferme la boîte ; il s'allume (point lumineux) tant qu'au moins un effet est actif */
export function mountFxPanel(rack, btn, host = document.body) {
  // `host` : le conteneur où la boîte se pose, fixe (colonne de droite de la page)
  const on = h('input', { type: 'checkbox', checked: rack.enabled, title: 'Bypass all effects' });
  on.setAttribute('aria-label', 'Effects on or off');
  const close = h('button', { className: 'fxx', textContent: '×', title: 'Close' });
  close.setAttribute('aria-label', 'Close effects');
  const head = h(
    'div',
    { className: 'fxhead' },
    h('h3', { textContent: 'Effects' }),
    h('label', { className: 'fxsw' }, on, 'on'),
    close
  );
  const list = h('div');
  const add = h(
    'select',
    {},
    h('option', { value: '', textContent: 'Add an effect…' }),
    ...Object.entries(SPEC).map(([k, s]) => h('option', { value: k, textContent: s.label }))
  );
  add.setAttribute('aria-label', 'Add an effect');
  const foot = h(
    'div',
    { className: 'fxadd' },
    add,
    h('p', {
      textContent: 'Effects change only what you hear. Predictions and positions are computed on the original sound.'
    })
  );
  const box = h('div', { className: 'fxbox', hidden: true, role: 'dialog' }, head, list, foot);
  box.setAttribute('aria-label', 'Effects');
  host.append(box);

  function render() {
    on.checked = rack.enabled;
    box.classList.toggle('bypassed', !rack.enabled);
    btn.setAttribute('aria-pressed', rack.active);
    list.replaceChildren(
      ...rack.items.map(it => {
        const s = SPEC[it.type];
        const rows = Object.entries(s.p).map(([k, p]) => {
          const out = h('output', { textContent: fmt(p, it.p[k]) });
          const r = h('input', { type: 'range', min: 0, max: 1, step: 0.001, value: toT(p, it.p[k]) });
          r.setAttribute('aria-label', `${s.label} ${p.label}`);
          r.oninput = () => {
            const v = fromT(p, +r.value);
            rack.set(it.id, k, v);
            out.textContent = fmt(p, v);
          };
          return h('div', { className: 'fxrow' }, h('span', { textContent: p.label }), r, out);
        });
        const sw = h('input', { type: 'checkbox', checked: it.on });
        sw.setAttribute('aria-label', `${s.label} on or off`);
        sw.onchange = () => rack.toggle(it.id);
        const rm = h('button', { className: 'fxx', textContent: '×', title: 'Remove' });
        rm.setAttribute('aria-label', `Remove ${s.label}`);
        rm.onclick = () => rack.remove(it.id);
        const grip = h('button', { className: 'fxgrip', title: 'Drag to reorder (or ↑ ↓ once focused)' });
        grip.setAttribute('aria-label', `Reorder ${s.label}: drag, or press up and down`);
        const card = h(
          'div',
          { className: 'fx' + (it.on ? '' : ' off'), 'data-id': it.id },
          h('div', { className: 'fxtitle' }, sw, h('b', { textContent: s.label }), grip, rm),
          ...rows
        );
        /* glisser : la carte change de place dans le DOM au fil du geste, la chaîne n'est modifiée qu'au lâcher. On écoute sur `window` : déplacer la carte
         dans le DOM fait perdre au bouton la capture du pointeur (le lâcher n'arrivait jamais — trouvé par check_fx.py) */
        grip.onpointerdown = e => {
          e.preventDefault();
          card.classList.add('drag');
          const move = m => {
            const others = [...list.children].filter(x => x !== card);
            const ref =
              others[
                others.filter(o => {
                  const r = o.getBoundingClientRect();
                  return r.top + r.height / 2 < m.clientY;
                }).length
              ] || null;
            if (ref !== card.nextElementSibling) list.insertBefore(card, ref);
          };
          const up = () => {
            for (const ev of ['pointermove', 'pointerup', 'pointercancel'])
              removeEventListener(ev, ev === 'pointermove' ? move : up);
            rack.move(it.id, [...list.children].indexOf(card));
          };
          addEventListener('pointermove', move);
          addEventListener('pointerup', up);
          addEventListener('pointercancel', up);
        };
        grip.onkeydown = e => {
          const d = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
          if (!d) return;
          e.preventDefault();
          e.stopPropagation(); // ni défilement, ni déplacement de la vue d'Explore derrière
          rack.move(it.id, rack.items.indexOf(it) + d);
          list.querySelector(`[data-id="${it.id}"] .fxgrip`).focus();
        };
        return card;
      })
    );
  }
  const setOpen = o => {
    box.hidden = !o;
    btn.setAttribute('aria-expanded', o);
  };
  btn.onclick = () => setOpen(box.hidden);
  close.onclick = () => setOpen(false);
  on.onchange = () => rack.setEnabled(on.checked);
  add.onchange = () => {
    if (add.value) rack.add(add.value);
    add.value = '';
  };
  rack.subscribe(render);
  render();

  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      setOpen(false);
      btn.focus();
    }
  });
  return { box, setOpen };
}
