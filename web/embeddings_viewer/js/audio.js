/* audio.js — moteur sonore du visualiseur (Web Audio, sans <audio>).

   Pourquoi pas des <audio> : python -m http.server ne gère pas les requêtes Range, donc
   chaque voix rechargeait tout le fichier à chaque démarrage, et la boucle d'un
   <audio> a un blanc audible. Ici : décodage une fois, cache LRU, boucle sans couture.

   · jusqu'à 16 voix simultanées (réglable), fondu ~90 ms, panoramique stéréo selon la position du son
     par rapport au curseur (le son « à gauche du curseur » sort à gauche) ;
   · chaque voix expose son enveloppe d'énergie → les points respirent avec leur son ;
   · un « solo » (le son sélectionné) avec forme d'onde, lecture/pause, position. */

const ENV_DT = 0.05; // résolution de l'enveloppe (s)
const PEAKS = 220;
const CLOUD_TRIM = 1.58; // mesuré (puissance médiane au master, 8 positions × 8 sons, 8 voix) : le nuage sort 4 dB sous le son seul → à « 50 » les deux au même niveau
const XF = 0.03; // fondu d'entrée / de sortie / enchaîné des tours du solo (s) : le même à l'entrée et à la sortie
const COARSE = matchMedia('(pointer:coarse)').matches; // téléphone / tablette : moins de nœuds audio en même temps, moins de sons gardés en mémoire, plus de marge dans le tampon
const CACHE_MAX = COARSE ? 40 : 160; // ≈ 160 × 6 s × 48 kHz × 4 o ≈ 180 Mo au pire (≈ 45 Mo sur téléphone)

export class AudioEngine {
  constructor(rack) {
    this.rack = rack; // effets d'écoute (fx.js) : master → rack → compresseur ; ni les prédictions ni les positions n'en dépendent
    this.ctx = null;
    this.master = null;
    this.cache = new Map(); // url → {buf, env, peaks, dur}
    this.pending = new Map(); // url → Promise
    this.voices = [];
    this.wanted = new Map();
    this.solo = null;
    this.soloLoop = false; // le solo ne boucle que si on l'active ; réglage « Loop » du lecteur (PREF.loop)
    this.syncOn = false;
    this.gridAfter = null; // calage sur les temps forts de Live (voir « solo ») ; gridAfter vient de la page
    this._syncTimer = 0;
    this.maxVoices = COARSE ? 14 : 32; // taille du POOL de nœuds (16 jouées + celles qui s'éteignent) ; le nombre de voix jouées est décidé par l'appelant (≤ 16) — les voix qui s'éteignent occupent encore un nœud 3 × « Fade-out » (2,4 s par défaut)
    this.queue = [];
    this.active = 0; // préchargement : 3 décodages de front
    // Valeurs de la version p5 d'origine : entrée lente (constante de temps 0,8 s), sortie 0,4 s en rampe
    // linéaire. C'est ce qui donne l'effet de nuage / synthèse granulaire — des sons qui se
    // fondent les uns dans les autres plutôt que des sons qui s'allument et s'éteignent.
    this.fade = 0.8;
    this.fadeOut = 0.8; // fondu de sortie : même échelle que l'entrée (constante de temps d'une exponentielle) ; réglage « Fade-out »
  }

  ensure() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') this.ctx.resume();
      return this.ctx;
    } // 'suspended', ou 'interrupted' (iOS)
    try {
      navigator.audioSession.type = 'playback';
    } catch {
      /* iOS 16.4+ : sinon le commutateur « silence » coupe Web Audio */
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = (this.ctx = new AC({ latencyHint: COARSE ? 'playback' : 'interactive' }));
    const master = (this.master = ctx.createGain());
    master.gain.value = 0.9;
    this.soloBus = ctx.createGain();
    this.cloudBus = ctx.createGain(); // l'équilibre « son seul ⇄ nuage » (PREF.mix) se règle ici
    this.soloBus.connect(master);
    this.cloudBus.connect(master);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 12;
    comp.ratio.value = 5;
    comp.attack.value = 0.004;
    comp.release.value = 0.2;
    this.rack.attach(ctx);
    master.connect(this.rack.input);
    this.rack.output.connect(comp);
    comp.connect(ctx.destination);
    for (let i = 0; i < this.maxVoices; i++) {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const pan = ctx.createStereoPanner();
      gain.connect(pan);
      pan.connect(this.cloudBus);
      this.voices.push({ gain, pan, src: null, key: null, releasing: false, t0: 0, ent: null });
    }
    this.setMix(this.mix ?? 50);
    const hush = ctx.createBufferSource();
    hush.buffer = ctx.createBuffer(1, 1, 22050);
    hush.connect(ctx.destination);
    hush.start(0); // iOS : un premier son (muet) dans le geste débloque la sortie
    return ctx;
  }

  /* ── décodage ─────────────────────────────────────────────────────────── */
  load(url) {
    const hit = this.cache.get(url);
    if (hit) {
      this.cache.delete(url);
      this.cache.set(url, hit);
      return Promise.resolve(hit);
    } // LRU
    if (this.pending.has(url)) return this.pending.get(url);
    this.ensure();
    const p = fetch(url)
      .then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      })
      .then(ab => this.ctx.decodeAudioData(ab))
      .then(buf => {
        const ent = { buf, ...analyse(buf), dur: buf.duration };
        this.cache.set(url, ent);
        while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
        this.pending.delete(url);
        return ent;
      })
      .catch(e => {
        this.pending.delete(url);
        throw e;
      });
    this.pending.set(url, p);
    return p;
  }

  prefetch(urls) {
    for (const u of urls) if (!this.cache.has(u) && !this.pending.has(u) && !this.queue.includes(u)) this.queue.push(u);
    this._pump();
  }
  _pump() {
    while (this.active < 3 && this.queue.length) {
      const u = this.queue.shift();
      this.active++;
      this.load(u)
        .catch(() => {})
        .finally(() => {
          this.active--;
          this._pump();
        });
    }
  }

  /* ── voix de proximité ────────────────────────────────────────────────── */
  /* list = [{key, url, vol, pan}] — l'ensemble DÉSIRÉ ; le moteur fait converger les voix */
  update(list) {
    if (!this.ctx) return;
    const ctx = this.ctx,
      now = ctx.currentTime;
    this.wanted = new Map(list.map(w => [w.key, w]));
    for (const v of this.voices) if (v.key !== null && !v.releasing && !this.wanted.has(v.key)) this._release(v);
    for (const w of list) {
      let v = this.voices.find(x => x.key === w.key && !x.releasing);
      if (v) {
        if (Math.abs(w.vol - v.lv) > 0.01) {
          v.gain.gain.setTargetAtTime(w.vol, now, Math.max(0.05, this.fade * 0.25));
          v.lv = w.vol;
        } // suivi du volume : plus vif que l'entrée
        if (Math.abs(w.pan - v.lp) > 0.02) {
          v.pan.pan.setTargetAtTime(w.pan, now, 0.15);
          v.lp = w.pan;
        } // …et rien si la cible n'a pas bougé
        continue;
      }
      const ent = this.cache.get(w.url);
      if (!ent) {
        this.load(w.url)
          .then(() => {
            if (this.wanted.has(w.key)) this.update([...this.wanted.values()]);
          })
          .catch(() => {});
        continue;
      }
      v = this.voices.find(x => x.key === null && !x.releasing);
      if (!v) continue;
      const src = ctx.createBufferSource();
      src.buffer = ent.buf;
      src.loop = true;
      src.loopStart = ent.loopStart || 0;
      src.loopEnd = ent.loopEnd || ent.buf.duration;
      src.connect(v.gain);
      v.gain.gain.cancelScheduledValues(now);
      v.gain.gain.setValueAtTime(0, now);
      v.pan.pan.cancelScheduledValues(now);
      v.pan.pan.setValueAtTime(w.pan, now);
      src.start(now);
      v.src = src;
      v.key = w.key;
      v.t0 = now;
      v.ent = ent;
      v.lv = w.vol;
      v.lp = w.pan;
      v.gain.gain.setTargetAtTime(w.vol, now, this.fade); // entrée lente
    }
  }

  _release(v) {
    // Fondu de sortie SYMÉTRIQUE du fondu d'entrée (qui est un setTargetAtTime de constante de temps `fade`) : décroissance exponentielle
    // de constante de temps `fadeOut`, ramenée à 0 exactement au bout de 3 × fadeOut (comme l'entrée atteint 95 % en 3 × fade).
    const now = this.ctx.currentTime,
      out = Math.max(0.06, Math.min(this.fadeOut * 3, COARSE ? 0.9 : 99)),
      g = v.gain.gain,
      v0 = Math.max(0, g.value);
    v.releasing = true;
    g.cancelScheduledValues(now);
    g.setValueAtTime(v0, now);
    const n = 48,
      k = 3,
      e = Math.exp(-k),
      curve = new Float32Array(n);
    for (let i = 0; i < n; i++) curve[i] = (v0 * (Math.exp((-k * i) / (n - 1)) - e)) / (1 - e);
    try {
      g.setValueCurveAtTime(curve, now + 0.001, out);
    } catch {
      g.linearRampToValueAtTime(0, now + out);
    }
    const src = v.src;
    setTimeout(
      () => {
        try {
          src.stop();
          src.disconnect();
        } catch {
          /* déjà arrêtée */
        }
        if (v.src === src) {
          v.src = null;
          v.key = null;
          v.ent = null;
          v.releasing = false;
        }
      },
      out * 1000 + 60
    );
  }

  stopVoices() {
    this.update([]);
  }

  /* énergie instantanée 0..1 de la voix qui joue `key` (0 si aucune) */
  level(key) {
    if (!this.ctx) return 0;
    const v = this.voices.find(x => x.key === key && !x.releasing);
    if (!v || !v.ent) return 0;
    const t = ((this.ctx.currentTime - v.t0) % v.ent.dur) / ENV_DT;
    return v.ent.env[Math.min(v.ent.env.length - 1, Math.floor(t))] * Math.min(1, v.gain.gain.value * 2.2);
  }
  get voiceKeys() {
    return this.voices.filter(v => v.key !== null && !v.releasing).map(v => v.key);
  }

  /* ── solo : le son sélectionné ────────────────────────────────────────── */
  /* Lecture par « tours » programmés à l'avance, jamais src.loop :
       · chaque tour a un fondu d'entrée et de sortie très courts (XF) : plus de clic à la coupure ni au raccord de la boucle ;
       · le tour suivant est posé dès que le courant démarre (un tour d'avance) : une page qui rame une seconde ne coupe plus la
         boucle, c'est le fil audio qui enchaîne ;
       · boucle libre : le tour suivant démarre XF avant la fin, en fondu enchaîné.
     Calage sur les temps forts de Live (device Max for Live) : `syncOn` + `gridAfter(t)` — fourni par la page, qui connaît l'horloge —
     donne le prochain trait de grille ≥ t en temps AudioContext, ou null (Live à l'arrêt : pas d'horloge).
       · départ calé : le son démarre sur le prochain trait ;
       · boucle calée : le tour suivant démarre sur le trait qui suit la fin du précédent (durée = nombre entier de grilles).
     Sans horloge, ou grille « Off » : départ immédiat, boucle libre. */
  async playSolo(url, key) {
    this.ensure();
    this.stopSolo();
    const token = (this.solo = {
      key,
      url,
      src: null,
      ent: null,
      t0: 0,
      off: 0,
      playing: false,
      ended: false,
      gain: null,
      startAt: 0,
      startOff: 0,
      queued: null,
      lo: 0,
      hi: 0,
      token: Symbol()
    });
    const ent = await this.load(url);
    if (this.solo !== token) return null; // une autre sélection est passée entre-temps
    token.ent = ent;
    token.lo = 0;
    token.hi = ent.dur; // bornes : tout le son ; elles appartiennent au son choisi
    this._startSolo(0);
    return token;
  }
  /* Équilibre son seul ⇄ nuage, 0..100. 0 = le son seul, 100 = le nuage, 50 = les DEUX au même niveau (le nuage est remonté de
     CLOUD_TRIM, mesuré). Chaque côté ne descend qu'au-delà de 50 : au centre rien n'est atténué. */
  setMix(m) {
    this.mix = Math.max(0, Math.min(100, +m));
    if (!isFinite(this.mix)) this.mix = 50;
    if (!this.ctx) return;
    const x = this.mix / 100,
      t = this.ctx.currentTime;
    this.soloBus.gain.setTargetAtTime(Math.min(1, 2 * (1 - x)), t, 0.03);
    this.cloudBus.gain.setTargetAtTime(Math.min(1, 2 * x) * CLOUD_TRIM, t, 0.03);
  }
  _gridStart(minT) {
    // temps AudioContext du départ voulu (≥ minT)
    if (this.syncOn && this.gridAfter) {
      const g = this.gridAfter(minT);
      if (g != null && isFinite(g)) return Math.max(minT, g);
    }
    return minT;
  }
  _makePass(when, off, fadeIn = 0.03) {
    const s = this.solo,
      ctx = this.ctx,
      src = ctx.createBufferSource(),
      g = ctx.createGain();
    src.buffer = s.ent.buf;
    src.loop = false;
    src.connect(g);
    g.connect(this.soloBus);
    const endT = when + (s.hi - off),
      xf = Math.min(XF, Math.max(0.002, (s.hi - off) / 4));
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(1, when + fadeIn);
    g.gain.setValueAtTime(1, Math.max(when + fadeIn, endT - xf));
    g.gain.linearRampToValueAtTime(0, endT); // fondu de sortie : jamais de coupure sèche
    src.start(when, off, s.hi - off);
    return { src, g, endT, off };
  }
  _endHandler(s, src) {
    return () => {
      if (s.src === src && s.playing && !s.queued) {
        s.playing = false;
        s.ended = true;
        s.off = s.lo;
      }
    };
  }
  _startSolo(off, quantize = true) {
    const s = this.solo;
    if (!s || !s.ent) return;
    off = Math.min(Math.max(off, s.lo), Math.max(s.lo, s.hi - 0.02)); // dans les bornes
    const ctx = this.ctx,
      when = quantize ? this._gridStart(ctx.currentTime + 0.005) : ctx.currentTime;
    const { src, g } = this._makePass(when, off);
    src.onended = this._endHandler(s, src);
    s.src = src;
    s.gain = g;
    s.t0 = when - off;
    s.startAt = when;
    s.startOff = off;
    s.off = off;
    s.playing = true;
    s.ended = false;
    s.queued = null;
    this._ensureSyncTimer();
  }
  _ensureSyncTimer() {
    if (this._syncTimer) return;
    this._syncTimer = setInterval(() => this._syncTick(), 30);
  }
  _syncTick() {
    const s = this.solo;
    if (!s || !s.ent || !this.ctx) {
      clearInterval(this._syncTimer);
      this._syncTimer = 0;
      return;
    }
    const now = this.ctx.currentTime;
    if (s.queued && now >= s.queued.at) {
      // le tour programmé a commencé : il devient le tour courant
      const q = s.queued;
      s.queued = null;
      s.src = q.src;
      s.gain = q.g;
      s.t0 = q.at - q.off;
      s.startAt = q.at;
      s.startOff = q.off;
      s.off = q.off;
      q.src.onended = this._endHandler(s, q.src);
    }
    if (s.playing && !s.queued && this.soloLoop) {
      // un tour d'avance : le fil audio enchaîne sans nous
      const endT = s.startAt + (s.hi - s.startOff);
      let at = this._gridStart(endT - XF); // sans grille : XF avant la fin → fondu enchaîné
      if (at < endT - XF) at = endT - XF;
      const { src, g, off } = this._makePass(at, s.lo, at <= endT ? XF : 0.03);
      s.queued = { src, g, at, off };
    }
  }
  _dropQueued() {
    const s = this.solo;
    if (!s || !s.queued) return;
    const q = s.queued;
    s.queued = null;
    try {
      q.src.onended = null;
      q.src.stop();
      q.src.disconnect();
    } catch {
      /* */
    }
  }
  _reconcile() {
    // boucle / grille ont changé en cours de lecture
    const s = this.solo;
    if (!s || !s.src || !s.ent || !s.playing) return;
    this._dropQueued(); // on recalcule le tour suivant avec les réglages d'aujourd'hui (au tick suivant)
    this._ensureSyncTimer();
  }
  soloTime() {
    const s = this.solo;
    if (!s || !s.ent) return 0;
    if (!s.playing) return s.off;
    const el = this.ctx.currentTime - s.t0;
    return Math.min(s.hi, Math.max(s.startOff || 0, el));
  }
  soloPending() {
    // le départ est programmé mais n'a pas encore eu lieu (ou on attend le trait du tour suivant)
    const s = this.solo;
    if (!s || !s.ent || !s.playing || !this.ctx) return false;
    const now = this.ctx.currentTime;
    return now < s.startAt - 0.001 || !!(s.queued && now >= s.startAt + s.hi - s.startOff && now < s.queued.at);
  }
  setSoloLoop(v) {
    this.soloLoop = !!v;
    this._reconcile();
  }
  setSync(on) {
    this.syncOn = !!on;
    this._reconcile();
  }
  soloLevel() {
    const s = this.solo;
    if (!s || !s.ent || !s.playing || this.soloPending()) return 0;
    return s.ent.env[Math.min(s.ent.env.length - 1, Math.floor(this.soloTime() / ENV_DT))];
  }
  toggleSolo() {
    const s = this.solo;
    if (!s || !s.ent) return;
    if (s.playing) {
      s.off = this.soloTime();
      if (s.off >= s.hi - 0.05) s.off = s.lo;
      this._killSolo();
      s.playing = false;
    } else this._startSolo(s.ended ? s.lo : s.off);
  }
  restartIfEnded() {
    // le son était allé au bout (« Replay ») : réactiver Loop le relance
    const s = this.solo;
    if (s && s.ent && !s.playing && s.ended) this._startSolo(s.lo);
  }
  /* Bornes de lecture du solo, en fractions 0..1 du son (poignées de la forme d'onde). Lecture et boucle restent entre `lo` et `hi` :
     chaque tour va de `lo` à `hi`, avec les mêmes fondus et le même calage sur la grille. En cours de lecture, on repart du point
     courant ramené dans les bornes (fondu de XF) ; à l'arrêt, seul le point de reprise est ramené. */
  setRegion(a, b) {
    const s = this.solo;
    if (!s || !s.ent) return;
    const d = s.ent.dur,
      MIN = Math.min(0.1, d / 2);
    let lo = Math.max(0, Math.min(1, +a)) * d,
      hi = Math.max(0, Math.min(1, +b)) * d;
    if (!isFinite(lo) || !isFinite(hi)) return;
    if (hi - lo < MIN) {
      if (lo + MIN <= d) hi = lo + MIN;
      else {
        hi = d;
        lo = d - MIN;
      }
    }
    if (Math.abs(lo - s.lo) < 1e-4 && Math.abs(hi - s.hi) < 1e-4) return;
    const was = s.playing,
      t = was ? this.soloTime() : s.off;
    s.lo = lo;
    s.hi = hi;
    if (was) {
      this._killSolo();
      this._startSolo(t, false);
    } else s.off = Math.min(Math.max(s.off, lo), hi);
  }
  region() {
    // [début, fin] en fractions du son ; [0, 1] sans son
    const s = this.solo;
    if (!s || !s.ent || !(s.ent.dur > 0)) return [0, 1];
    return [s.lo / s.ent.dur, s.hi / s.ent.dur];
  }
  seekSolo(frac) {
    const s = this.solo;
    if (!s || !s.ent) return;
    this._killSolo();
    this._startSolo(Math.max(0, Math.min(0.999, frac)) * s.ent.dur, false); // on déplace la lecture : tout de suite
  }
  _fadeStop(src, g) {
    // arrêt avec le même fondu que l'entrée (XF) : couper un son en pleine onde fait un clic
    const ctx = this.ctx,
      t = ctx.currentTime;
    try {
      src.onended = null;
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(g.gain.value, t);
      g.gain.linearRampToValueAtTime(0, t + XF);
      src.stop(t + XF + 0.005);
      setTimeout(
        () => {
          try {
            src.disconnect();
            g.disconnect();
          } catch {
            /* */
          }
        },
        (XF + 0.06) * 1000
      );
    } catch {
      try {
        src.stop();
        src.disconnect();
      } catch {
        /* */
      }
    }
  }
  _killSolo() {
    const s = this.solo;
    if (!s) return;
    const q = s.queued;
    s.queued = null;
    if (q) {
      try {
        q.src.onended = null;
        q.src.stop();
        q.src.disconnect();
        q.g.disconnect();
      } catch {
        /* */
      }
    }
    if (!s.src) return;
    const src = s.src,
      g = s.gain;
    s.src = null;
    this._fadeStop(src, g);
  }
  stopSolo() {
    if (!this.solo) return;
    this._killSolo();
    this.solo = null;
  }
}

/* enveloppe RMS (fenêtres de 50 ms, normalisée par un percentile pour ne pas dépendre d'un pic) + pics pour la forme d'onde */
function analyse(buf) {
  const d = buf.getChannelData(0),
    sr = buf.sampleRate;
  const w = Math.max(1, Math.round(ENV_DT * sr)),
    nEnv = Math.max(1, Math.ceil(d.length / w));
  const env = new Float32Array(nEnv);
  for (let i = 0; i < nEnv; i++) {
    let s = 0;
    const a = i * w,
      b = Math.min(d.length, a + w);
    for (let j = a; j < b; j += 4) s += d[j] * d[j]; // un échantillon sur 4 : 4× moins de fil principal par son décodé
    env[i] = Math.sqrt(s / Math.max(1, (b - a + 3) >> 2));
  }
  const sorted = Float32Array.from(env).sort();
  const ref = sorted[Math.floor(sorted.length * 0.95)] || 1e-6;
  for (let i = 0; i < nEnv; i++) env[i] = Math.min(1, env[i] / ref);
  const peaks = new Float32Array(PEAKS * 2),
    step = d.length / PEAKS;
  for (let i = 0; i < PEAKS; i++) {
    let mn = 0,
      mx = 0;
    const a = Math.floor(i * step),
      b = Math.min(d.length, Math.floor((i + 1) * step));
    for (let j = a; j < b; j += 4) {
      const x = d[j];
      if (x < mn) mn = x;
      if (x > mx) mx = x;
    }
    peaks[2 * i] = mn;
    peaks[2 * i + 1] = mx;
  }
  // points de boucle sur des passages à zéro montants (début / fin) : le raccord de la boucle native des voix du nuage ne fait plus
  // sauter la valeur (c'est ce saut, toutes les 6 s sur chaque voix, qui grésille quand plusieurs sons bouclent ensemble)
  const win = Math.min(d.length - 2, Math.round(0.03 * sr));
  let a = 0,
    b = d.length - 1;
  for (let i = 0; i < win; i++)
    if (d[i] <= 0 && d[i + 1] > 0) {
      a = i + 1;
      break;
    }
  for (let i = d.length - 2; i > d.length - 2 - win; i--)
    if (d[i] <= 0 && d[i + 1] > 0) {
      b = i + 1;
      break;
    }
  return { env, peaks, loopStart: a / sr, loopEnd: b > a + sr * 0.5 ? b / sr : buf.duration };
}
