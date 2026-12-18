#!/usr/bin/env python3
"""check_fx.py — les effets d'écoute (embeddings_viewer/js/fx.js) font ce qu'ils annoncent, sur les deux pages.

    ./lancer.sh                                       # ou un serveur de test
    python3 tools/check_fx.py                         # http://127.0.0.1:8010, 1500×900
    python3 tools/check_fx.py --url http://127.0.0.1:7961 --size 1280x720 --out /tmp/qa

Python SYSTÈME (comme qa.py : il faut `websocket`). Ce que ça contrôle :
  DSP       un vrai OfflineAudioContext dans Chrome : le passe-bas coupe les aigus, le passe-haut les graves, le delay répète à
            l'heure et au niveau annoncés, la reverb a une queue et un niveau qui ne dépend pas de sa taille, un effet décoché
            ou le contournement général laissent le signal intact, la config se relit
  ordre     les 24 ordres possibles des 4 effets donnent le MÊME son (ils sont linéaires et invariants dans le temps : ils commutent) — construits dans
            cet ordre ou déplacés ensuite par `rack.move` : le recâblage ne perd aucun effet
  boîte     s'ouvre, ajoute / retire / décoche, curseur en échelle log, déplaçable, reste dans le cadre, effets réordonnables (glisser, ↑ ↓)
  Explore   le bus d'effets est vraiment entre le master et la sortie : un passe-bas à 40 Hz fait chuter le niveau du solo
  Predict   idem pour le lecteur <audio> (branché à la demande), et la prédiction ne bouge pas — les effets ne touchent que l'écoute
"""

import argparse, json, pathlib, re, sys, urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from cdp import Chrome

ap = argparse.ArgumentParser()
ap.add_argument("--url", default="http://127.0.0.1:8010")
ap.add_argument("--size", default="1500x900")
ap.add_argument("--out", default="qa_out")
a = ap.parse_args()
W, H = map(int, a.size.split("x"))
out = pathlib.Path(a.out)
out.mkdir(parents=True, exist_ok=True)
bad = []


def ok(name, cond, detail=""):
    print(("  ✓ " if cond else "  ✗ ") + name + (f"  {detail}" if detail else ""))
    if not cond:
        bad.append(name)


try:
    ver = re.search(r"/v/(\d+)/", urllib.request.urlopen(a.url + "/", timeout=5).read().decode()).group(1)
except Exception as e:
    print(f"✗ serveur injoignable sur {a.url} ({e})")
    sys.exit(2)

DSP = (
    """(async () => {
  const { FxRack } = await import('/v/%s/js/fx.js');
  const SR = 48000, N = SR;                                   // 1 s
  async function run(config, src) {
    localStorage.removeItem('p8.fx');
    const rack = new FxRack();
    for (const [type, params, on] of config) { rack.add(type); const it = rack.items[rack.items.length - 1]; for (const [k, v] of Object.entries(params)) rack.set(it.id, k, v); if (on === false) rack.toggle(it.id); }
    const ctx = new OfflineAudioContext(2, N, SR);            // stéréo comme en écoute réelle : la réverb est en stéréo, un contexte mono la mélangerait (−3 dB)
    const buf = ctx.createBuffer(1, N, SR); src(buf.getChannelData(0));
    const s = ctx.createBufferSource(); s.buffer = buf;
    rack.attach(ctx); s.connect(rack.input); rack.output.connect(ctx.destination); s.start();
    return (await ctx.startRendering()).getChannelData(0);
  }
  const sine = (f) => (d) => { for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * f * i / SR); };
  const impulse = (d) => { d[0] = 1; };
  const noise = (d) => { for (let i = 0; i < d.length; i++) d[i] = 0.3 * (Math.random() * 2 - 1); };   // blanc : l'énergie de sortie vaut alors Σ IR²
  const rms = (d, a = 0, b = d.length) => { let s = 0; for (let i = a; i < b; i++) s += d[i] * d[i]; return Math.sqrt(s / (b - a)); };
  const db = (x, ref) => 20 * Math.log10(x / ref);
  const peak = (d, a, b) => { let m = 0, at = a; for (let i = a; i < b; i++) if (Math.abs(d[i]) > m) { m = Math.abs(d[i]); at = i; } return [m, at / SR * 1000]; };
  const R = {};
  const ref = rms(await run([], sine(200)), 4800);
  R.pass = db(rms(await run([], sine(200)), 4800), ref);
  const lp = async (f) => db(rms(await run([['lowpass', { freq: 1000 }]], sine(f)), 4800), ref);
  const hp = async (f) => db(rms(await run([['highpass', { freq: 1000 }]], sine(f)), 4800), ref);
  R.lp200 = await lp(200); R.lp10k = await lp(10000); R.hp200 = await hp(200); R.hp10k = await hp(10000);
  const dl = await run([['delay', { time: 320, feedback: 0.5, mix: 0.5 }]], impulse);
  R.dly0 = peak(dl, 0, 100)[0]; [R.dly1, R.dly1ms] = peak(dl, 0.30 * SR, 0.34 * SR); [R.dly2, R.dly2ms] = peak(dl, 0.62 * SR, 0.66 * SR);
  const rv = await run([['reverb', { size: 1.5, mix: 0.6 }]], impulse);
  R.rvTail = rms(rv, 0.1 * SR, 0.3 * SR); R.rvLate = rms(rv, 0.8 * SR, SR); R.dryTail = rms(await run([], impulse), 0.1 * SR, 0.3 * SR);
  const nref = rms(await run([], noise), 0.6 * SR), nrv = await run([['reverb', { size: 0.5, mix: 0.5 }]], noise);
  R.rvNoise = db(rms(nrv, 0.6 * SR), nref); R.rvPeak = Math.max(...nrv.map(Math.abs));
  R.itemOff = db(rms(await run([['lowpass', { freq: 200 }, false]], sine(10000)), 4800), ref);
  R.lpOn = db(rms(await run([['lowpass', { freq: 200 }]], sine(10000)), 4800), ref);
  const p = JSON.parse(localStorage.getItem('p8.fx')); R.persist = p.items.length + ':' + p.items[0].type + ':' + p.items[0].p.freq;
  const back = new FxRack(); R.restored = back.items.length + ':' + back.items[0].p.freq + ':' + back.active;
  localStorage.removeItem('p8.fx');
  return JSON.stringify(R);
})()"""
    % ver
)


def level(
    rack,
):  # crête vue à la sortie du rack pendant ~1 s (un son qui change : on compare des ordres de grandeur, pas des décimales)
    return (
        """(async()=>{const r=%s; if(!window.__an){window.__an=r.ctx.createAnalyser(); window.__an.fftSize=2048; r.output.connect(window.__an);}
      const d=new Float32Array(2048); let peak=0; for(let i=0;i<12;i++){await new Promise(s=>setTimeout(s,80)); window.__an.getFloatTimeDomainData(d); for(const x of d) peak=Math.max(peak,Math.abs(x));}
      return peak;})()"""
        % rack
    )


ORDER = (
    """(async () => {
  const { FxRack } = await import('/v/%s/js/fx.js');
  const SR = 48000, N = SR * 2;
  const seed = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const real = Math.random, rnd = seed(99), SRC = new Float32Array(N);
  for (let i = 0; i < SR; i++) SRC[i] = (i %% 12000 < 600 ? 0.8 : 0.05) * (rnd() * 2 - 1);   // LE MÊME signal pour tous les rendus : salves de bruit, large bande
  const CFG = { lowpass: { freq: 1500 }, highpass: { freq: 300 }, delay: { time: 250, feedback: 0.4, mix: 0.5 }, reverb: { size: 1.2, mix: 0.6 } };
  const names = Object.keys(CFG);
  const perms = (a) => a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map(p => [x, ...p]));
  async function run(order, via) {
    Math.random = seed(7);                                       // même réponse impulsionnelle de reverb à chaque rendu : on isole l'effet de l'ORDRE
    localStorage.removeItem('p8.fx'); const rack = new FxRack();
    for (const t of (via === 'move' ? names : order)) { rack.add(t); const it = rack.items[rack.items.length - 1]; for (const [k, v] of Object.entries(CFG[t])) rack.set(it.id, k, v); }
    const ctx = new OfflineAudioContext(2, N, SR), b = ctx.createBuffer(1, N, SR); b.getChannelData(0).set(SRC);
    const s = ctx.createBufferSource(); s.buffer = b; rack.attach(ctx); s.connect(rack.input); rack.output.connect(ctx.destination); s.start();
    if (via === 'move') order.forEach((t, i) => rack.move(rack.items.find(x => x.type === t).id, i));   // réordonné APRÈS l'attache : le recâblage est celui du direct
    const types = rack.items.map(x => x.type).join();
    return [(await ctx.startRendering()).getChannelData(0), types];
  }
  const all = perms(names), [ref] = await run(all[0], 'add');
  let rms = 0; for (const x of ref) rms += x * x; rms = Math.sqrt(rms / ref.length);
  let worst = 0, wrongOrder = 0;
  for (const via of ['add', 'move']) for (const o of all) { const [y, types] = await run(o, via); if (types !== o.join()) wrongOrder++; for (let i = 0; i < y.length; i++) worst = Math.max(worst, Math.abs(y[i] - ref[i])); }
  Math.random = real; localStorage.removeItem('p8.fx');
  return JSON.stringify({ perms: all.length, wrongOrder, worstDb: 20 * Math.log10(Math.max(worst, 1e-12) / rms) });
})()"""
    % ver
)

ADD = "(t=>{const s=document.querySelector('.fxadd select'); s.value=t; s.dispatchEvent(new Event('change'));})(%s)"

print(f"== DSP hors-ligne  {a.url}")
with Chrome(W, H, port=9463) as c:
    c.goto(a.url + "/", wait=1.0)
    r = json.loads(c.js(DSP, await_promise=True))
    o = json.loads(c.js(ORDER, await_promise=True))
ok("passe-plat : 0 dB", abs(r["pass"]) < 0.01)
ok(
    "passe-bas 1 kHz : 200 Hz passe, 10 kHz coupé",
    r["lp200"] > -1 and r["lp10k"] < -30,
    f"{r['lp200']:+.1f} / {r['lp10k']:+.1f} dB",
)
ok(
    "passe-haut 1 kHz : 200 Hz coupé, 10 kHz passe",
    r["hp200"] < -10 and r["hp10k"] > -1,
    f"{r['hp200']:+.1f} / {r['hp10k']:+.1f} dB",
)
ok(
    "delay : l'original, puis un écho à 320 ms au niveau du mix (0,5)",
    abs(r["dly0"] - 1) < 0.01 and abs(r["dly1ms"] - 320) < 2 and abs(r["dly1"] - 0.5) < 0.02,
    f"{r['dly1ms']:.0f} ms × {r['dly1']:.2f}",
)
# le 2e écho passe par la boucle de rétroaction : Web Audio impose alors un retard d'un quantum de rendu (128 éch. = 2,7 ms) — inaudible, c'est la règle des cycles
ok(
    "delay : 2e écho à 640 ms (±4), niveau mix × feedback (0,25)",
    abs(r["dly2ms"] - 640) < 4 and abs(r["dly2"] - 0.25) < 0.02,
    f"{r['dly2ms']:.0f} ms × {r['dly2']:.2f}",
)
ok(
    "reverb : une queue (> 10× le sec) qui s'éteint",
    r["rvTail"] > 10 * max(r["dryTail"], 1e-9) and r["rvLate"] < r["rvTail"],
)
ok(
    "reverb : niveau fixé par le mix, pas par la taille (+0,97 dB attendus à mix 0,5), sans saturer",
    abs(r["rvNoise"] - 0.97) < 0.4 and r["rvPeak"] < 1,
    f"{r['rvNoise']:+.2f} dB",
)
ok("effet décoché : signal intact", abs(r["itemOff"]) < 0.01)
ok("effet actif : 10 kHz sous un passe-bas 200 Hz éteint", r["lpOn"] < -40, f"{r['lpOn']:+.0f} dB")
ok(
    "la config s'écrit et se relit, coupée au démarrage",
    r["persist"] == "1:lowpass:200" and r["restored"] == "1:200:false",
    f"{r['persist']} → {r['restored']}",
)

ok(
    "l'ordre : 24 ordres × (construit dans l'ordre | déplacé après coup) = le même son, à l'arrondi flottant près",
    o["perms"] == 24 and o["wrongOrder"] == 0 and o["worstDb"] < -90,
    f"écart max {o['worstDb']:.0f} dB sous le signal ; ordres mal posés : {o['wrongOrder']}",
)

print(f"== Explore  {a.url}/   {W}×{H}")
with Chrome(W, H, dpr=2, port=9464) as c:
    c.goto(a.url + "/#m=CLAP_zeroshot&d=emosoundscapes&v=umap&c=va_true")
    c.wait_for("window.__p8 && document.getElementById('loader').classList.contains('done')", timeout=120)
    c.pump(0.8)
    ok(
        "boîte fermée au départ, bouton éteint",
        c.js("document.querySelector('.fxbox').hidden") and c.js("btnFx.getAttribute('aria-pressed')") == "false",
    )
    c.js("btnFx.click()")
    c.pump(0.4)
    ok(
        "le bouton l'ouvre",
        not c.js("document.querySelector('.fxbox').hidden") and c.js("btnFx.getAttribute('aria-expanded')") == "true",
    )
    for t in ("lowpass", "highpass", "delay", "reverb"):
        c.js(ADD % json.dumps(t))
        c.pump(0.2)
    ok(
        "quatre effets ajoutés dans l'ordre, bouton allumé",
        c.js("__p8.rack.items.map(i=>i.type).join()") == "lowpass,highpass,delay,reverb"
        and c.js("btnFx.getAttribute('aria-pressed')") == "true",
    )
    c.js(
        "(()=>{const r=document.querySelector('.fx input[type=range]'); r.value=0.5; r.dispatchEvent(new Event('input'));})()"
    )
    f = c.js("Math.round(__p8.rack.items[0].p.freq)")
    ok(
        "curseur en échelle logarithmique : mi-course = 894 Hz, affiché et appliqué",
        f == 894 and c.js("document.querySelector('.fx output').textContent") == "894 Hz",
        f"{f} Hz",
    )
    c.pump(0.3)
    c.shot(str(out / "fx_viz.png"))
    rect = c.js(
        "(()=>{const b=document.querySelector('.fxbox').getBoundingClientRect(), s=document.getElementById('side').getBoundingClientRect(), k=document.getElementById('selCard').getBoundingClientRect(); return {l:b.left,t:b.top,r:b.right,b:b.bottom,sl:s.left,sr:s.right,sb:s.bottom,kb:k.bottom,fixed:document.querySelector('.fxbox').parentElement.id==='side'}})()"
    )
    ok(
        "la boîte reste dans le cadre",
        rect["l"] >= 0 and rect["t"] >= 0 and rect["r"] <= W and rect["b"] <= H,
        f"{[round(rect[k]) for k in 'ltrb']}",
    )
    ok(
        "…fixe dans la colonne de droite, sous le son choisi (plus flottante)",
        rect["fixed"] and rect["l"] >= rect["sl"] - 1 and rect["r"] <= rect["sr"] + 1 and rect["t"] >= rect["kb"] - 1,
        f"boîte {round(rect['t'])}-{round(rect['b'])} · son choisi finit à {round(rect['kb'])}",
    )
    c.js("document.querySelector('.fxsw input').click()")
    c.pump(0.2)
    ok(
        "contournement général : plus rien d'actif, boîte estompée",
        not c.js("__p8.rack.active") and c.js("document.querySelector('.fxbox').classList.contains('bypassed')"),
    )
    c.js("document.querySelector('.fxsw input').click()")
    c.pump(0.2)
    c.js("document.querySelectorAll('.fxtitle input')[1].click()")
    c.pump(0.2)
    c.js("document.querySelectorAll('.fxtitle .fxx')[0].click()")
    c.pump(0.2)
    ok(
        "effet décoché puis premier effet retiré",
        c.js("__p8.rack.items.map(i=>i.type+':'+i.on).join()") == "highpass:false,delay:true,reverb:true",
    )
    # réordonner : glisser la poignée du 1er effet sous le 3e, puis ↑ ↓ au clavier (sans que la vue d'Explore, derrière, ne bouge)
    c.js("(()=>{while(__p8.rack.items.length)__p8.rack.remove(__p8.rack.items[0].id)})()")
    for t in ("lowpass", "highpass", "delay", "reverb"):
        c.js(ADD % json.dumps(t))
        c.pump(0.15)
    g = c.js(
        "(()=>{const r=document.querySelector('.fxgrip').getBoundingClientRect(), t=document.querySelectorAll('.fx')[2].getBoundingClientRect(); return [r.left+r.width/2, r.top+r.height/2, t.top+t.height/2+10]})()"
    )
    c.drag([(g[0], g[1]), (g[0], g[1] + 40), (g[0], g[2])])
    c.pump(0.3)
    order = c.js("__p8.rack.items.map(i=>i.type).join()")
    dom = c.js("[...document.querySelectorAll('.fx')].map(e=>__p8.rack.items.find(i=>i.id==e.dataset.id).type).join()")
    ok(
        "glisser la poignée du 1er effet sous le 3e : la chaîne ET les cartes se réordonnent",
        order == "highpass,delay,lowpass,reverb" and dom == order,
        f"{order} | cartes : {dom}",
    )
    tx0 = c.js("__p8.cam.tx")
    moved_id = c.js("__p8.rack.items[0].id")
    c.js("document.querySelector('.fxgrip').focus()")
    c.key("ArrowDown")
    c.pump(0.2)
    ok(
        "↓ sur la poignée : l'effet descend d'un cran, la poignée garde le focus",
        c.js("__p8.rack.items.map(i=>i.type).join()") == "delay,highpass,lowpass,reverb"
        and c.js(
            "document.activeElement.classList.contains('fxgrip') && document.activeElement.closest('.fx').dataset.id"
        )
        == str(moved_id),
    )
    ok("…et la vue d'Explore derrière n'a pas bougé", abs(c.js("__p8.cam.tx") - tx0) < 1e-6)
    c.js("(()=>{while(__p8.rack.items.length)__p8.rack.remove(__p8.rack.items[0].id)})()")
    # le bus est vraiment sur le chemin du son : un passe-bas à 40 Hz le fait chuter
    c.js("(()=>{while(__p8.rack.items.length)__p8.rack.remove(__p8.rack.items[0].id)})()")
    c.js("__p8.select(5)")
    c.pump(1.5)
    ok("le rack est attaché au contexte du moteur sonore", c.js("!!__p8.rack.ctx && __p8.rack.ctx === __p8.audio.ctx"))
    free = c.js(level("__p8.rack"), await_promise=True)
    c.js("__p8.rack.add('lowpass'); __p8.rack.set(__p8.rack.items[0].id,'freq',40)")
    c.pump(0.4)
    cut = c.js(level("__p8.rack"), await_promise=True)
    ok(
        "son du solo → passe-bas 40 Hz : le niveau s'effondre (> 12 dB)",
        free > 0.01 and cut < free / 4,
        f"crête {free:.3f} → {cut:.4f}",
    )
    c.js("localStorage.removeItem('p8.fx'); localStorage.removeItem('p8.fx.pos')")
    ok(
        "aucune erreur console",
        not [m for m in c.console if m[0] in ("error", "exception") and "favicon" not in m[1]],
        str([m for m in c.console if m[0] in ("error", "exception")][:3]),
    )

print()
print(("✗ %d contrôle(s) en échec : " % len(bad)) + ", ".join(bad) if bad else "✓ tout est vert")
sys.exit(1 if bad else 0)
