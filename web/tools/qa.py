#!/usr/bin/env python3
"""qa.py — vérification automatique de l'interface dans un vrai Chrome.

    ./lancer.sh                       # ou un serveur de test
    python3 tools/qa.py                              # http://127.0.0.1:8010, 1500×900, DPR 1
    python3 tools/qa.py --dpr 2 --size 1728x1000     # écran Retina
    python3 tools/qa.py --url http://127.0.0.1:7961 --out /tmp/qa

Ce que ça contrôle (chaque point a déjà attrapé un vrai bug) :
  console   aucune erreur / exception
  polices   « Helv » réellement chargée (sinon repli silencieux sur Arial)
  layout    rien ne dépasse du viewport ; pas de chevauchement entre panneaux flottants
  perf      images/s au repos et PENDANT un morphing (le repos ne prouve rien)
  état      les segments reflètent l'état réel (la pastille « Jeu » est restée sur l'ancien jeu une fois)
Les captures sont écrites dans --out ; les ouvrir et les REGARDER : cette sonde ne voit pas la laideur.
"""

import argparse, pathlib, sys, time, urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from cdp import Chrome

ap = argparse.ArgumentParser()
ap.add_argument("--url", default="http://127.0.0.1:8010", help="le serveur")
ap.add_argument("--out", default="qa_out")
ap.add_argument("--size", default="1500x900")
ap.add_argument("--dpr", type=float, default=1)
ap.add_argument("--bank", action="store_true", help="envoie 12 sons au serveur et vérifie « My sounds » ; ~10 s de CPU")
a = ap.parse_args()
W, H = map(int, a.size.split("x"))
out = pathlib.Path(a.out)
out.mkdir(parents=True, exist_ok=True)
bad = []


def ok(name, cond, detail=""):
    print(("  ✓ " if cond else "  ✗ ") + name + (f"  {detail}" if detail else ""))
    if not cond:
        bad.append(name)


def up(url):
    try:
        urllib.request.urlopen(url, timeout=2)
        return True
    except Exception:
        return False


PROBE = """(()=>{const vw=innerWidth,vh=innerHeight,res=[];
 const sel=%s;
 for(const s of sel){const e=document.querySelector(s);if(!e||e.hidden)continue;const r=e.getBoundingClientRect();if(!r.width)continue;
   if(r.right>vw+1||r.bottom>vh+1||r.left<-1||r.top<-1)res.push('hors cadre: '+s+' '+[r.left,r.top,r.right,r.bottom].map(Math.round));}
 const els=%s.map(s=>[s,document.querySelector(s)]).filter(x=>x[1]&&!x[1].hidden&&x[1].getBoundingClientRect().width);
 for(let i=0;i<els.length;i++)for(let j=i+1;j<els.length;j++){const a=els[i][1].getBoundingClientRect(),b=els[j][1].getBoundingClientRect();
   if(a.left<b.right-2&&b.left<a.right-2&&a.top<b.bottom-2&&b.top<a.bottom-2)res.push('chevauchement: '+els[i][0]+' × '+els[j][0]);}
 return res})()"""


def common(c, label, panels, floating):
    ok(
        f"{label}: aucune erreur console",
        not [m for m in c.console if m[0] in ("error", "exception") and "favicon" not in m[1]],
        str([m for m in c.console if m[0] in ("error", "exception") and "favicon" not in m[1]][:3]),
    )
    ok(
        f"{label}: police Helv chargée",
        c.js(
            "document.fonts.check('12px Helv') && [...document.fonts].some(f=>f.family.includes('Helv')&&f.status==='loaded')"
        ),
    )
    probs = c.js(PROBE % (str(panels), str(floating)))
    ok(f"{label}: layout (cadre + chevauchements)", not probs, "; ".join(probs))


print(f"== Embeddings  {a.url}/")
if not up(a.url + "/models"):
    print("  ✗ injoignable")
    bad.append("viz down")
else:
    with Chrome(W, H, dpr=a.dpr, port=9444) as c:
        c.goto(a.url + "/")  # un nouveau visiteur, sans rien dans l'URL
        c.wait_for("window.__p8 && document.getElementById('loader').classList.contains('done')", timeout=120)
        compact = c.js("getComputedStyle(document.getElementById('btnCtl')).display !== 'none'")
        ok(
            "viz: ouverture d'un nouveau visiteur = EmoSoundscapes · Model prediction · Rated",
            c.js("[__p8.S.ds, __p8.S.view, __p8.S.color].join()") == "emosoundscapes,vap,va_true",
            c.js("[__p8.S.ds, __p8.S.view, __p8.S.color].join()"),
        )
        ok(
            "viz: …et les réglages sont ouverts" + ("" if compact else " (grand écran : toujours visibles)"),
            c.js(
                "document.getElementById('ctls').offsetHeight > 0 && document.getElementById('dsSeg').offsetWidth > 0"
            ),
        )
        c.shot(str(out / "viz_nouveau_visiteur.png"))
        c.goto(a.url + "/#m=V3_G4fix_P2prime_E2anc_anchor&d=emosoundscapes&v=umap&c=va_true")
        c.wait_for("window.__p8 && document.getElementById('loader').classList.contains('done')", timeout=120)
        c.pump(2.0)
        c.shot(str(out / "viz_umap.png"))
        ok("viz: WebGL2 actif", c.js("!!document.getElementById('gl').getContext('webgl2')"))
        common(c, "viz", ["#bar", "#side", "#legend", "#zoomctl", "#hud"], ["#legend", "#zoomctl", "#hud", "#side"])
        # catégories : chacune se masque / se montre ; Maj-clic = « seulement celle-ci » (plusieurs dossiers déposés, n'en garder qu'un)
        c.js("__p8.changeColor('group')")
        c.pump(0.8)
        n, cnt = c.js("__p8.scene.n"), c.js("__p8.scene.grp.groups.map(g=>g.count)")
        chip = lambda i, shift=False: c.js(
            "document.querySelector('.chip[data-g=\"%d\"]').dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:%s}))"
            % (i, "true" if shift else "false")
        )
        chip(0)
        c.pump(0.4)
        ok(
            "viz: un clic masque une catégorie (les autres restent)",
            c.js("__p8.scene.kept") == n - cnt[0]
            and c.js("document.querySelector('.chip[data-g=\"0\"]').getAttribute('aria-pressed')") == "false",
            f"{c.js('__p8.scene.kept')} / {n} visibles",
        )
        chip(1)
        c.pump(0.4)
        ok("viz: on peut en masquer plusieurs", c.js("__p8.scene.kept") == n - cnt[0] - cnt[1])
        chip(0)
        c.pump(0.4)
        ok("viz: un second clic la remontre", c.js("__p8.scene.kept") == n - cnt[1])
        chip(2, True)
        c.pump(0.4)
        ok(
            "viz: Maj-clic = seulement celle-ci",
            c.js("__p8.scene.kept") == cnt[2],
            f"{c.js('__p8.scene.kept')} visibles, attendu {cnt[2]}",
        )
        chip(2, True)
        c.pump(0.4)
        ok("viz: Maj-clic sur la seule visible = tout remontrer", c.js("__p8.scene.kept") == n)
        chip(3)
        c.pump(0.3)
        c.js("document.getElementById('showAll').click()")
        c.pump(0.3)
        ok(
            "viz: « Show all » remet tout",
            c.js("__p8.scene.kept") == n and not c.js("document.getElementById('showAll')"),
        )
        c.js("__p8.changeColor('va_true')")
        c.pump(0.5)
        if c.js(
            "getComputedStyle(document.getElementById('btnCtl')).display !== 'none'"
        ):  # écran compact : réglages repliés
            c.js(
                "document.getElementById('hud').classList.contains('open') && document.getElementById('btnCtl').click()"
            )
            c.pump(0.3)  # déjà ouverts pour un nouveau visiteur
            c.js("document.getElementById('btnCtl').click()")
            c.pump(0.7)
            ok(
                "viz (compact): le lien ouvre les réglages, le trait actif a une largeur",
                c.js(
                    "document.getElementById('ctls').offsetHeight > 0 && parseFloat(document.querySelector('#dsSeg .ind').style.width) > 0"
                ),
            )
            common(c, "viz (compact, réglages ouverts)", ["#bar", "#side", "#legend", "#hud"], ["#legend", "#hud"])
            c.shot(str(out / "viz_compact_open.png"))
            c.js("document.getElementById('btnCtl').click()")
            c.pump(0.3)
        # vue libre, toujours active, pilotée UNIQUEMENT par + / − / ⌂ et le clavier — jamais par la molette ni le glisser
        vis = c.js("getComputedStyle(document.getElementById('zoomctl')).display") != "none"
        ok("viz: les boutons + − ⌂ sont toujours visibles (bas à droite)", vis)
        z0, x0 = c.js("__p8.cam.tz"), c.js("__p8.cam.tx")
        c.js("document.getElementById('zIn').click()")
        c.pump(0.8)
        ok("viz: « + » zoome", c.js("__p8.cam.z") > c.js("1") * z0 * 1.4, f"{z0:.2f} → {c.js('__p8.cam.z'):.2f}")
        c.key("ArrowRight")
        c.pump(0.8)
        ok("viz: flèche droite déplace la vue", c.js("__p8.cam.tx") > x0, f"x {x0:.2f} → {c.js('__p8.cam.tx'):.2f}")
        c.key("-")
        c.pump(0.6)
        ok(
            "viz: « - » (clavier) dézoome",
            c.js("__p8.cam.tz") < c.js("__p8.cam.z") * 1.0 + 1e-9 and c.js("__p8.cam.tz") < z0 * 1.6,
        )
        r0, tz0 = c.js("JSON.parse(localStorage.getItem('p8.pref')||'{}').radius"), c.js("__p8.cam.tz")
        c.mouse("mouseWheel", 700, 520, delta=(0, -240))
        c.pump(0.5)
        ok(
            "viz: la molette ne bouge PAS la vue (elle règle le rayon d'écoute)",
            abs(c.js("__p8.cam.tz") - tz0) < 1e-9
            and c.js("JSON.parse(localStorage.getItem('p8.pref')||'{}').radius") != r0,
        )
        tx1 = c.js("__p8.cam.tx")
        c.mouse("mousePressed", 700, 520, button="left", buttons=1, click_count=1)
        c.mouse("mouseMoved", 780, 560, button="left", buttons=1)
        c.mouse("mouseMoved", 860, 600, button="left", buttons=1)
        c.mouse("mouseReleased", 860, 600, button="left", click_count=1)
        c.pump(0.5)
        ok("viz: glisser pour écouter ne déplace pas la vue", abs(c.js("__p8.cam.tx") - tx1) < 1e-9)
        c.js("document.getElementById('zIn').click()")
        c.js("document.getElementById('zIn').click()")
        c.key("ArrowDown")
        c.pump(1.0)
        c.shot(str(out / "viz_zoomed.png"))
        c.js("document.getElementById('zReset').click()")
        c.pump(1.0)
        ok("viz: ⌂ réinitialise la vue", abs(c.js("__p8.cam.tz") - z0) < 1e-6 and abs(c.js("__p8.cam.tx") - x0) < 1e-6)
        f = c.fps(1.0)
        ok("viz: ≥ 50 i/s au repos (rAF)", f["fps"] >= 50, str(f))
        c.js("__p8.changeView('vap')")
        f = c.fps(0.9)
        ok("viz: ≥ 45 i/s PENDANT le morphing", f["fps"] >= 45 and f["max"] < 80, str(f))
        c.pump(1.5)
        c.shot(str(out / "viz_vap.png"))
        for ds in ("add_all", "add_test", "emosoundscapes"):
            c.js(f"__p8.changeDataset('{ds}')")
            c.pump(1.6)
            seg = c.js("document.querySelector('#dsSeg button[aria-pressed=true]').dataset.v")
            ok(f"viz: segment « Jeu » = {ds}", seg == ds and c.js("__p8.S.ds") == ds, f"affiché={seg}")
        for col in ("va_pred", "error", "group"):
            c.js(f"__p8.changeColor('{col}')")
            c.pump(0.8)
            c.shot(str(out / f"viz_color_{col}.png"))
            common(c, f"viz (couleur {col})", ["#bar", "#side", "#legend", "#hud"], ["#legend", "#zoomctl", "#hud"])
        c.js("__p8.changeView('umap')")
        c.key("t")
        c.pump(1.2)
        c.shot(str(out / "viz_light.png"))
        common(c, "viz (clair)", ["#bar", "#side"], ["#legend", "#hud"])
        c.js("__p8.select(5)")
        c.pump(1.5)
        ok("viz: sélection → son décodé", c.js("!!(__p8.audio.solo && __p8.audio.solo.ent)"))
        if a.bank and up(a.url + "/models"):
            import glob, os

            fs = sorted(
                glob.glob(
                    str(
                        pathlib.Path(__file__).resolve().parent.parent
                        / "embeddings_viewer/datasets/EmoSoundscapes/resampled_48000/*.wav"
                    )
                )
            )[::100][:12]
            c.set_files("#fileIn", fs)
            try:
                c.wait_for("__p8.S.ds=='bank' && __p8.scene && __p8.scene.n==%d" % len(fs), timeout=120)
                c.pump(2.0)
                c.shot(str(out / "viz_bank.png"))
                ok(
                    "viz: banque « My sounds » projetée par UMAP",
                    c.js("__p8.bank.method") == "umap",
                    f"{len(fs)} sons, méthode={c.js('__p8.bank.method')}",
                )
                ok(
                    "viz: banque sans labels → vues « true » désactivées",
                    c.js(
                        "document.querySelector('#viewSeg [data-v=va]').disabled && document.querySelector('#colorSeg [data-v=error]').disabled"
                    ),
                )
                c.js("document.getElementById('rankCsv').click()")
                c.wait_for("document.getElementById('toast').textContent.startsWith('Saved')", timeout=20)
                msg = c.js("document.getElementById('toast').textContent")
                csvf = pathlib.Path(msg.split(" to ", 1)[-1]).expanduser()
                ok(
                    "viz: Export CSV → un en-tête et une ligne par son",
                    csvf.exists() and len(csvf.read_text(encoding="utf-8-sig").splitlines()) == len(fs) + 1,
                    msg,
                )
                if csvf.exists():
                    csvf.unlink()
                c.shot(str(out / "viz_bank_csv.png"))
                c.js("__p8.clearBank()")
                c.pump(1.5)
                ok(
                    "viz: Clear → retour à un jeu normal",
                    c.js("__p8.S.ds") != "bank" and c.js("document.getElementById('dsBank').hidden"),
                )
            except TimeoutError:
                ok(
                    "viz: banque « My sounds » (embed + projection)",
                    False,
                    "timeout : le serveur a-t-il le code /embed ? (redémarrer ./kill puis ./lancer.sh)",
                )
        elif a.bank:
            print("  (banque ignorée : serveur injoignable)")

print()
print(
    ("✗ %d vérification(s) en échec : " % len(bad)) + ", ".join(bad)
    if bad
    else "✓ tout est vert — maintenant, ouvrir les captures dans " + str(out)
)
sys.exit(1 if bad else 0)
