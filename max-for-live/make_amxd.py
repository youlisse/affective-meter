import glob, json, struct, sys, copy, os

ROOT = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(sys.argv[1]))), "web"
)  # le serveur que le device lance
STOCK = (
    sorted(
        glob.glob("/Applications/Ableton Live 1[2-9]*.app/Contents/App-Resources/Misc/Max Devices/Max Instrument.amxd")
    )
    or [""]
)[-1]
if not STOCK:
    sys.exit("Ableton Live 12 (with Max for Live) not found in /Applications")
MAP_URL = "http://127.0.0.1:8010/minimap.html"
URL = "http://127.0.0.1:8010/#m=V3_G4fix_P2prime_E2anc_anchor&v=umap&c=va_pred&nn=15&md=0.1"

# gabarit = l'instrument vide fourni par Ableton : on garde son bloc "project", son type, ses réglages de device
raw = open(STOCK, "rb").read()
n = struct.unpack("<I", raw[28:32])[0]
stock = json.loads(raw[32 : 32 + n].decode("utf-8").rstrip("\x00\n "))
assert raw[8:12] == b"iiii"
P = stock["patcher"]


JS = """// P8 Explore - (1) la page epouse la fenetre  (2) la fenetre se cache quand une autre piste est selectionnee
const P = this.patcher;
let lastW = -1, lastH = -1, myTrack = 0, wasOpen = false, started = false, warned = false;
// references GLOBALES : un LiveAPI declare dans une fonction est ramasse par le GC et son observateur meurt
// (le masquage « marchait brievement »). On interroge en plus la piste selectionnee a chaque tick : pas d'observateur.
let meApi = null, viewApi = null, lastSel = -1;
const t0 = Date.now();

function fit() {
  try {
    const w = P.wind;
    if (!w) return;
    const s = w.size;
    const W = Math.max(480, Math.round(s[0])), H = Math.max(320, Math.round(s[1]));
    if (W === lastW && H === lastH) return;
    lastW = W; lastH = H;
    P.message("script", "sendbox", "web", "presentation_rect", 0, 0, W, H);
  } catch (e) {
    if (!warned) { warned = true; post("P8 Explore - resize: " + e + "\\n"); }
  }
}

function init() {
  if (started) return;
  started = true;
  try {
    // la piste qui porte CE device (marche aussi dans un rack : on lit le chemin, pas le parent)
    meApi = new LiveAPI(null, "this_device");
    const m = /^live_set (tracks \\d+|return_tracks \\d+|master_track)/.exec(String(meApi.unquotedpath));
    if (m) { const t = new LiveAPI(null, "live_set " + m[1]); myTrack = Number(t.id); }
    viewApi = new LiveAPI(null, "live_set view");
    post("P8 Explore - piste du device : id " + myTrack + "\\n");
  } catch (e) {
    post("P8 Explore - Live API: " + e + "\\n");
  }
}

function bang() { init(); }

function poll() {
  if (!started || !viewApi || !myTrack) return;
  try {
    const r = viewApi.get("selected_track");        // ["id", N]
    const id = Number(r[1]);
    if (id === lastSel) return;
    lastSel = id;
    if (id !== myTrack) {
      wasOpen = !!P.wind;
      post("P8 Explore - autre piste : fenetre masquee (ouverte=" + wasOpen + ")\\n");
      outlet(0, "close");
    } else if (wasOpen) {
      wasOpen = false;
      post("P8 Explore - piste reselectionnee : fenetre rouverte\\n");
      outlet(0, "open");
    }
  } catch (e) {
    if (!warned) { warned = true; post("P8 Explore - selected_track: " + e + "\\n"); }
  }
}

// fenetre ouverte ? (patcher.wind existe et n'est pas explicitement invisible). Dans le doute (exception) : ouverte, on garde le rendu.
let viewOpen = null;
function view() {
  let open = true;
  try { const w = P.wind; open = !!w && w.visible !== false; } catch (e) { open = true; }
  if (open !== viewOpen) { viewOpen = open; outlet(1, "view", open ? 1 : 0); }
}

function tick() {
  if (!started && Date.now() - t0 > 1500) init();   // filet : si live.thisdevice n a pas envoye son bang
  fit();
  poll();
  view();
}

const tsk = new Task(tick, this);
tsk.interval = 120;
tsk.repeat();
"""

NODE_JS = """// Affective Meter - lance le serveur local si le port ne repond pas ; l'arrete quand le device se ferme
const Max = require('max-api');
const { spawn } = require('child_process');
const net = require('net'), path = require('path'), fs = require('fs'), os = require('os');

const ROOT = '__ROOT__';                       // dossier p8_local
const PORT = 8010;
const PY = path.join(os.homedir(), '.venvs', 'p8_local', 'bin', 'python');
const LOG = path.join(os.homedir(), 'Library', 'Logs', 'p8_explore_server.log');
let child = null;

function portOpen(cb) {
  const s = net.connect({ port: PORT, host: '127.0.0.1' });
  s.setTimeout(800);
  s.on('connect', () => { s.destroy(); cb(true); });
  s.on('error', () => cb(false));
  s.on('timeout', () => { s.destroy(); cb(false); });
}

function waitReady(tries) {
  portOpen((ok) => {
    if (ok) { Max.outlet('state', 'ready'); Max.outlet('ready'); return; }
    if (tries <= 0) { Max.outlet('state', 'timeout - see ' + LOG); return; }
    setTimeout(() => waitReady(tries - 1), 500);
  });
}

function start() {
  portOpen((already) => {
    if (already) { Max.outlet('state', 'ready (already running)'); Max.outlet('ready'); return; }
    if (!fs.existsSync(PY)) { Max.post('P8 server: python not found: ' + PY); Max.outlet('state', 'python not found'); return; }
    const env = Object.assign({}, process.env);
    if (fs.existsSync(path.join(os.homedir(), '.cache', 'huggingface', 'hub', 'models--laion--clap-htsat-unfused'))) env.HF_HUB_OFFLINE = '1';
    const log = fs.openSync(LOG, 'a');
    child = spawn(PY, ['server_local.py', '--port', String(PORT), '--host', '127.0.0.1'],
                  { cwd: path.join(ROOT, 'clem_app'), env: env, stdio: ['ignore', log, log] });
    child.on('error', (e) => { Max.post('P8 server error: ' + e.message); Max.outlet('state', 'error'); child = null; });
    child.on('exit', (code) => { Max.post('P8 server exited (' + code + ')'); Max.outlet('state', 'stopped'); child = null; });
    Max.outlet('state', 'starting...');
    waitReady(240);
  });
}

function stop() { if (child) { try { child.kill('SIGTERM'); } catch (e) { /* deja arrete */ } child = null; } }
process.on('exit', stop);
process.on('SIGTERM', () => { stop(); process.exit(0); });
process.on('SIGINT', () => { stop(); process.exit(0); });
Max.addHandler('start', start);
Max.addHandler('stop', stop);
start();
"""

APP = {"major": 9, "minor": 0, "revision": 5, "architecture": "x64", "modernui": 1}


def lc(i, x, y, w, h, text, lines=1):
    return {
        "box": {
            "id": i,
            "maxclass": "live.comment",
            "numinlets": 1,
            "numoutlets": 0,
            "presentation": 1,
            "presentation_linecount": lines,
            "presentation_rect": [x, y, w, h],
            "patching_rect": [x, y, w, h],
            "text": text,
            "textjustification": 0,
        }
    }


def msg(i, x, y, w, text, pres=None):
    b = {
        "id": i,
        "maxclass": "message",
        "numinlets": 2,
        "numoutlets": 1,
        "outlettype": [""],
        "patching_rect": [x, y, w, 22.0],
        "text": text,
    }
    if pres:
        b.update({"presentation": 1, "presentation_rect": pres})
    return {"box": b}


def ln(s, so, d, di):
    return {"patchline": {"destination": [d, di], "source": [s, so]}}


# ── sous-patch « visuel » : jweb~ + fenêtre flottante ─────────────────────────────────────
inner = {
    "fileversion": 1,
    "appversion": APP,
    "classnamespace": "box",
    "rect": [60.0, 80.0, 1280.0, 800.0],
    "bglocked": 0,
    "openinpresentation": 1,
    "default_fontsize": 12.0,
    "default_fontface": 0,
    "default_fontname": "Arial",
    "gridonopen": 1,
    "gridsize": [15.0, 15.0],
    "toolbarvisible": 0,
    "statusbarvisible": 0,
    "enablehscroll": 0,
    "enablevscroll": 0,
    "boxes": [
        {
            "box": {
                "id": "obj-1",
                "maxclass": "inlet",
                "numinlets": 0,
                "numoutlets": 1,
                "outlettype": [""],
                "index": 1,
                "comment": "",
                "patching_rect": [20.0, 20.0, 30.0, 30.0],
            }
        },
        {
            "box": {
                "id": "obj-2",
                "maxclass": "jweb~",
                "numinlets": 1,
                "numoutlets": 3,
                "outlettype": ["signal", "signal", ""],
                "patching_rect": [20.0, 70.0, 1280.0, 800.0],
                "presentation": 1,
                "presentation_rect": [0.0, 0.0, 1280.0, 800.0],
                "rendermode": 0,
                "latency": 42.666666666666664,
                "disablefind": 0,
                "url": URL,
                "varname": "web",
            }
        },
        {
            "box": {
                "id": "obj-3",
                "maxclass": "outlet",
                "numinlets": 1,
                "numoutlets": 0,
                "index": 1,
                "comment": "",
                "patching_rect": [20.0, 900.0, 30.0, 30.0],
            }
        },
        {
            "box": {
                "id": "obj-4",
                "maxclass": "outlet",
                "numinlets": 1,
                "numoutlets": 0,
                "index": 2,
                "comment": "",
                "patching_rect": [70.0, 900.0, 30.0, 30.0],
            }
        },
        {
            "box": {
                "id": "obj-5",
                "maxclass": "newobj",
                "numinlets": 1,
                "numoutlets": 0,
                "patching_rect": [200.0, 900.0, 85.0, 22.0],
                "text": "print jweb",
            }
        },
        {
            "box": {
                "id": "obj-6",
                "maxclass": "newobj",
                "numinlets": 1,
                "numoutlets": 1,
                "outlettype": ["bang"],
                "patching_rect": [320.0, 20.0, 60.0, 22.0],
                "text": "loadbang",
            }
        },
        msg("obj-7", 320.0, 50.0, 190.0, "window flags float, window exec"),
        {
            "box": {
                "id": "obj-8",
                "maxclass": "newobj",
                "numinlets": 1,
                "numoutlets": 2,
                "outlettype": ["", ""],
                "patching_rect": [320.0, 80.0, 80.0, 22.0],
                "text": "thispatcher",
            }
        },
        {
            "box": {
                "id": "obj-9",
                "maxclass": "newobj",
                "numinlets": 1,
                "numoutlets": 3,
                "outlettype": ["bang", "int", "int"],
                "patching_rect": [600.0, 20.0, 100.0, 22.0],
                "text": "live.thisdevice",
            }
        },
        {
            "box": {
                "id": "obj-10",
                "maxclass": "v8.codebox",
                "numinlets": 1,
                "numoutlets": 2,
                "outlettype": ["", ""],
                "code": JS,
                "filename": "none",
                "fontface": 0,
                "fontname": "<Monospaced>",
                "fontsize": 10.0,
                "linenumbers": 0,
                "patching_rect": [600.0, 60.0, 420.0, 300.0],
                "saved_object_attributes": {"parameter_enable": 0},
            }
        },
        {
            "box": {
                "id": "obj-11",
                "maxclass": "outlet",
                "numinlets": 1,
                "numoutlets": 0,
                "index": 3,
                "comment": "",
                "patching_rect": [120.0, 900.0, 30.0, 30.0],
            }
        },
        {
            "box": {
                "id": "obj-12",
                "maxclass": "newobj",
                "numinlets": 1,
                "numoutlets": 3,
                "outlettype": ["", "", ""],
                "patching_rect": [200.0, 860.0, 70.0, 22.0],
                "text": "route pts ui",
            }
        },
        {
            "box": {
                "id": "obj-13",
                "maxclass": "outlet",
                "numinlets": 1,
                "numoutlets": 0,
                "index": 4,
                "comment": "",
                "patching_rect": [170.0, 900.0, 30.0, 30.0],
            }
        },
        {
            "box": {
                "id": "obj-14",
                "maxclass": "outlet",
                "numinlets": 1,
                "numoutlets": 0,
                "index": 5,
                "comment": "",
                "patching_rect": [220.0, 900.0, 30.0, 30.0],
            }
        },
    ],
    "lines": [
        ln("obj-1", 0, "obj-2", 0),
        ln("obj-2", 0, "obj-3", 0),
        ln("obj-2", 1, "obj-4", 0),
        ln("obj-2", 2, "obj-12", 0),
        ln("obj-12", 0, "obj-13", 0),
        ln("obj-12", 1, "obj-14", 0),
        ln("obj-12", 2, "obj-5", 0),
        ln("obj-6", 0, "obj-7", 0),
        ln("obj-7", 0, "obj-8", 0),
        ln("obj-9", 0, "obj-10", 0),
        ln("obj-10", 0, "obj-11", 0),
        ln("obj-10", 1, "obj-2", 0),
    ],
}

# ── patch principal : ce qui apparaît dans la bande de Live (mode présentation) ───────────
P["appversion"] = APP
P["title"] = "Affective-CLAP"
P["openinpresentation"] = 1
P["description"] = "Explore (embeddings CLAP) dans jweb~ : le son sort sur la piste. Serveur : ./lancer.sh"
P["boxes"] = [
    lc("obj-10", 8.0, 6.0, 190.0, 18.0, "Affective-CLAP"),
    {
        "box": {
            "id": "obj-24",
            "maxclass": "comment",
            "numinlets": 1,
            "numoutlets": 0,
            "presentation": 1,
            "presentation_rect": [8.0, 82.0, 205.0, 20.0],
            "patching_rect": [330.0, 330.0, 200.0, 20.0],
            "fontname": "Ableton Sans Medium Regular",
            "fontsize": 11.0,
            "text": "server: waiting",
        }
    },
    lc("obj-12", 70.0, 34.0, 60.0, 18.0, "window"),
    lc("obj-13", 70.0, 56.0, 60.0, 18.0, "page"),
    msg("obj-14", 8.0, 34.0, 54.0, "open", pres=[8.0, 32.0, 54.0, 20.0]),
    msg("obj-15", 8.0, 56.0, 54.0, "reload", pres=[8.0, 54.0, 54.0, 20.0]),
    {
        "box": {
            "id": "obj-16",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [140.0, 90.0, 60.0, 22.0],
            "text": "pcontrol",
        }
    },
    {
        "box": {
            "id": "obj-17",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 5,
            "outlettype": ["signal", "signal", "", "", ""],
            "patching_rect": [140.0, 130.0, 80.0, 22.0],
            "text": "p Affective-CLAP",
            "patcher": inner,
        }
    },
    {
        "box": {
            "id": "obj-2",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 2,
            "outlettype": ["signal", "signal"],
            "fontname": "Arial Bold",
            "fontsize": 10.0,
            "patching_rect": [140.0, 175.0, 53.0, 20.0],
            "text": "plugout~",
        }
    },
    {
        "box": {
            "id": "obj-20",
            "maxclass": "node.codebox",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "code": NODE_JS.replace("__ROOT__", ROOT),
            "fontface": 0,
            "fontname": "<Monospaced>",
            "fontsize": 11.0,
            "patching_rect": [330.0, 20.0, 560.0, 250.0],
            "saved_object_attributes": {"autostart": 1, "defer": 0, "watch": 0},
        }
    },
    {
        "box": {
            "id": "obj-21",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 3,
            "outlettype": ["", "", ""],
            "patching_rect": [330.0, 285.0, 110.0, 22.0],
            "text": "route ready state",
        }
    },
    {
        "box": {
            "id": "obj-22",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [330.0, 315.0, 55.0, 22.0],
            "text": "reload",
        }
    },
    {
        "box": {
            "id": "obj-23",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [450.0, 315.0, 110.0, 22.0],
            "text": "prepend set server:",
        }
    },
    {
        "box": {
            "id": "obj-25",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [600.0, 130.0, 80.0, 22.0],
            "text": "prepend pts",
        }
    },
    {
        "box": {
            "id": "obj-26",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 4,
            "outlettype": ["", "", "", ""],
            "patching_rect": [700.0, 175.0, 130.0, 22.0],
            "text": "route open ctl reload",
        }
    },
    {
        "box": {
            "id": "obj-28",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [450.0, 350.0, 90.0, 22.0],
            "text": "prepend state",
        }
    },
    {
        "box": {
            "id": "obj-27",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [700.0, 130.0, 80.0, 22.0],
            "text": "prepend ui",
        }
    },
    {
        "box": {
            "id": "obj-30",
            "maxclass": "jweb",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [600.0, 215.0, 288.0, 161.0],
            "presentation": 1,
            "presentation_rect": [0.0, 0.0, 560.0, 169.0],
            "rendermode": 2,
            "url": MAP_URL,
        }
    },
    {
        "box": {
            "id": "obj-40",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": ["bang"],
            "patching_rect": [900.0, 20.0, 130.0, 22.0],
            "text": "metro 4n @active 1",
        }
    },
    {
        "box": {
            "id": "obj-41",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 9,
            "outlettype": ["int", "int", "int", "int", "float", "", "int", "int", ""],
            "patching_rect": [900.0, 60.0, 90.0, 22.0],
            "text": "transport",
        }
    },
    {
        "box": {
            "id": "obj-42",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["int", "int"],
            "patching_rect": [1080.0, 100.0, 70.0, 22.0],
            "text": "unpack 4 4",
        }
    },
    {
        "box": {
            "id": "obj-43",
            "maxclass": "newobj",
            "numinlets": 8,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [900.0, 140.0, 230.0, 22.0],
            "text": "pack 1 1 0 480 120. 4 4 0",
        }
    },
    {
        "box": {
            "id": "obj-44",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [900.0, 180.0, 90.0, 22.0],
            "text": "prepend beat",
        }
    },
    {
        "box": {
            "id": "obj-50",
            "maxclass": "live.dial",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", "float"],
            "fontname": "Arial Bold",
            "parameter_enable": 1,
            "varname": "headx",
            "patching_rect": [1200.0, 20.0, 40.0, 47.0],
            "presentation": 1,
            "presentation_rect": [396.0, 68.0, 40.0, 47.0],
            "annotation": "Listening head, horizontal position on the map (0 = left, 1 = right). Follows the mouse; map an LFO or automate it.",
            "saved_attribute_attributes": {
                "valueof": {
                    "parameter_longname": "Head X",
                    "parameter_shortname": "X",
                    "parameter_type": 0,
                    "parameter_mmin": 0.0,
                    "parameter_mmax": 1.0,
                    "parameter_unitstyle": 1,
                    "parameter_initial_enable": 1,
                    "parameter_initial": [0.5],
                }
            },
        }
    },
    {
        "box": {
            "id": "obj-51",
            "maxclass": "live.dial",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", "float"],
            "fontname": "Arial Bold",
            "parameter_enable": 1,
            "varname": "heady",
            "patching_rect": [1250.0, 20.0, 40.0, 47.0],
            "presentation": 1,
            "presentation_rect": [442.0, 68.0, 40.0, 47.0],
            "annotation": "Listening head, vertical position on the map (0 = bottom, 1 = top). Follows the mouse; map an LFO or automate it.",
            "saved_attribute_attributes": {
                "valueof": {
                    "parameter_longname": "Head Y",
                    "parameter_shortname": "Y",
                    "parameter_type": 0,
                    "parameter_mmin": 0.0,
                    "parameter_mmax": 1.0,
                    "parameter_unitstyle": 1,
                    "parameter_initial_enable": 1,
                    "parameter_initial": [0.5],
                }
            },
        }
    },
    {
        "box": {
            "id": "obj-52",
            "maxclass": "live.text",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "mode": 1,
            "text": "X/Y drive",
            "texton": "X/Y drive",
            "fontname": "Arial Bold",
            "parameter_enable": 1,
            "varname": "xydrive",
            "patching_rect": [1300.0, 20.0, 66.0, 22.0],
            "presentation": 1,
            "presentation_rect": [488.0, 80.0, 66.0, 22.0],
            "annotation": "On: the head goes where X and Y say (LFO, automation, mouse) and keeps playing there. Off: only the mouse listens.",
            "saved_attribute_attributes": {
                "valueof": {
                    "parameter_longname": "XY Drive",
                    "parameter_shortname": "XY Drive",
                    "parameter_type": 2,
                    "parameter_mmax": 1.0,
                    "parameter_enum": ["off", "on"],
                }
            },
        }
    },
    {
        "box": {
            "id": "obj-60",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "patching_rect": [1200.0, 100.0, 90.0, 22.0],
            "text": "route listen",
        }
    },
    {
        "box": {
            "id": "obj-61",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "patching_rect": [1200.0, 140.0, 80.0, 22.0],
            "text": "route off",
        }
    },
    {
        "box": {
            "id": "obj-62",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1100.0, 180.0, 80.0, 22.0],
            "text": "listen off",
        }
    },
    {
        "box": {
            "id": "obj-63",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1100.0, 220.0, 60.0, 22.0],
            "text": "gate 1 1",
        }
    },
    {
        "box": {
            "id": "obj-64",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1300.0, 180.0, 100.0, 22.0],
            "text": "prepend listen",
        }
    },
    {
        "box": {
            "id": "obj-65",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "patching_rect": [1300.0, 220.0, 80.0, 22.0],
            "text": "unpack 0 0",
        }
    },
    {
        "box": {
            "id": "obj-66",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1350.0, 260.0, 60.0, 22.0],
            "text": "/ 1000.",
        }
    },
    {
        "box": {
            "id": "obj-67",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1350.0, 300.0, 50.0, 22.0],
            "text": "!- 1.",
        }
    },
    {
        "box": {
            "id": "obj-68",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1350.0, 340.0, 50.0, 22.0],
            "text": "set $1",
        }
    },
    {
        "box": {
            "id": "obj-69",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 260.0, 60.0, 22.0],
            "text": "/ 1000.",
        }
    },
    {
        "box": {
            "id": "obj-70",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 340.0, 50.0, 22.0],
            "text": "set $1",
        }
    },
    {
        "box": {
            "id": "obj-71",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1350.0, 380.0, 50.0, 22.0],
            "text": "f 0.5",
        }
    },
    {
        "box": {
            "id": "obj-72",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 380.0, 50.0, 22.0],
            "text": "f 0.5",
        }
    },
    {
        "box": {
            "id": "obj-73",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1450.0, 60.0, 70.0, 22.0],
            "text": "metro 50",
        }
    },
    {
        "box": {
            "id": "obj-74",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "patching_rect": [1450.0, 100.0, 60.0, 22.0],
            "text": "t b b",
        }
    },
    {
        "box": {
            "id": "obj-75",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 420.0, 70.0, 22.0],
            "text": "pack f f",
        }
    },
    {
        "box": {
            "id": "obj-76",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "patching_rect": [1250.0, 460.0, 90.0, 22.0],
            "text": "unpack 0. 0.",
        }
    },
    {
        "box": {
            "id": "obj-77",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 500.0, 60.0, 22.0],
            "text": "* 1000.",
        }
    },
    {
        "box": {
            "id": "obj-78",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1350.0, 500.0, 50.0, 22.0],
            "text": "!- 1.",
        }
    },
    {
        "box": {
            "id": "obj-79",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1350.0, 540.0, 60.0, 22.0],
            "text": "* 1000.",
        }
    },
    {
        "box": {
            "id": "obj-80",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 580.0, 60.0, 22.0],
            "text": "pack 0 0",
        }
    },
    {
        "box": {
            "id": "obj-81",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 620.0, 100.0, 22.0],
            "text": "prepend listen",
        }
    },
    {
        "box": {
            "id": "obj-82",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1250.0, 660.0, 60.0, 22.0],
            "text": "gate 1",
        }
    },
    {
        "box": {
            "id": "obj-84",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 2,
            "outlettype": ["", ""],
            "patching_rect": [1450.0, 140.0, 50.0, 22.0],
            "text": "sel 0",
        }
    },
    {
        "box": {
            "id": "obj-85",
            "maxclass": "newobj",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1450.0, 180.0, 50.0, 22.0],
            "text": "== 0",
        }
    },
    {
        "box": {
            "id": "obj-86",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1450.0, 220.0, 80.0, 22.0],
            "text": "listen off",
        }
    },
    {
        "box": {
            "id": "obj-87",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [700.0, 215.0, 70.0, 22.0],
            "text": "deferlow",
        }
    },
    {
        "box": {
            "id": "obj-88",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [700.0, 255.0, 55.0, 22.0],
            "text": "reload",
        }
    },
    {
        "box": {
            "id": "obj-89",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [820.0, 215.0, 70.0, 22.0],
            "text": "deferlow",
        }
    },
    {
        "box": {
            "fontname": "Ableton Sans Medium Regular",
            "fontsize": 11.0,
            "hidden": 1,
            "id": "obj-9",
            "maxclass": "comment",
            "numinlets": 1,
            "numoutlets": 0,
            "patching_rect": [0.0, 170.0, 132.0, 20.0],
            "text": "Device vertical limit",
        }
    },
]
# la bande entière est le jweb (fond TRANSPARENT : on voit le gris du device, donc celui du thème de Live) : les anciens boutons / étiquettes natifs restent dans le patch (non visibles)
for _b in P["boxes"]:
    if _b["box"]["id"] in ("obj-10", "obj-12", "obj-13", "obj-14", "obj-15", "obj-24"):
        _b["box"].pop("presentation", None)
        _b["box"].pop("presentation_rect", None)
# ORDRE = z-order, de l'AVANT vers l'ARRIÈRE (les panneaux de fond sont en fin de liste dans tous les patchs d'Ableton ; les ids des
# gabarits sont décroissants). Le jweb plein cadre recouvrait donc les dials X / Y posés « après » lui : on les met devant, et le
# (plus de panneau de fond : le jweb est transparent).
_front = ("obj-50", "obj-51", "obj-52", "obj-110")
_back = ()
P["boxes"] = (
    [b for b in P["boxes"] if b["box"]["id"] in _front]
    + [b for b in P["boxes"] if b["box"]["id"] not in _front + _back]
    + [b for b in P["boxes"] if b["box"]["id"] in _back]
)
P["lines"] = [
    ln("obj-14", 0, "obj-16", 0),
    ln("obj-16", 0, "obj-17", 0),
    ln("obj-15", 0, "obj-17", 0),
    ln("obj-17", 0, "obj-2", 0),
    ln("obj-17", 1, "obj-2", 1),
    ln("obj-17", 2, "obj-16", 0),
    ln("obj-20", 0, "obj-21", 0),
    ln("obj-21", 0, "obj-22", 0),
    ln("obj-22", 0, "obj-17", 0),
    ln("obj-21", 1, "obj-23", 0),
    ln("obj-23", 0, "obj-24", 0),
    ln("obj-17", 3, "obj-25", 0),
    ln("obj-25", 0, "obj-30", 0),
    ln("obj-22", 0, "obj-30", 0),
    ln("obj-17", 4, "obj-27", 0),
    ln("obj-27", 0, "obj-30", 0),
    ln("obj-30", 0, "obj-26", 0),
    ln("obj-26", 0, "obj-89", 0),
    ln("obj-89", 0, "obj-14", 0),
    ln("obj-26", 1, "obj-60", 0),
    ln("obj-60", 1, "obj-17", 0),
    ln("obj-60", 0, "obj-61", 0),
    ln("obj-26", 2, "obj-87", 0),
    ln("obj-87", 0, "obj-88", 0),
    ln("obj-88", 0, "obj-17", 0),
    ln("obj-21", 1, "obj-28", 0),
    ln("obj-28", 0, "obj-30", 0),
    # horloge de Live : metro 4n → transport → pack → « beat bars beats units res tempo num den state » → page
    ln("obj-40", 0, "obj-41", 0),
    ln("obj-41", 0, "obj-43", 0),
    ln("obj-41", 1, "obj-43", 1),
    ln("obj-41", 2, "obj-43", 2),
    ln("obj-41", 3, "obj-43", 3),
    ln("obj-41", 4, "obj-43", 4),
    ln("obj-41", 6, "obj-43", 7),
    ln("obj-41", 5, "obj-42", 0),
    ln("obj-42", 0, "obj-43", 5),
    ln("obj-42", 1, "obj-43", 6),
    ln("obj-43", 0, "obj-44", 0),
    ln("obj-44", 0, "obj-17", 0),
    # X / Y : la souris (« ctl listen X Y », 0..1000) règle deux paramètres Live ; LFO / automation les déplacent ;
    # « X/Y drive » ramène leur position à la page (battement de cœur 50 ms) pour que la tête y reste et joue
    ln("obj-61", 0, "obj-62", 0),
    ln("obj-62", 0, "obj-63", 1),
    ln("obj-63", 0, "obj-17", 0),
    ln("obj-85", 0, "obj-63", 0),
    ln("obj-61", 1, "obj-64", 0),
    ln("obj-64", 0, "obj-17", 0),
    ln("obj-61", 1, "obj-65", 0),
    ln("obj-65", 0, "obj-69", 0),
    ln("obj-69", 0, "obj-70", 0),
    ln("obj-70", 0, "obj-50", 0),
    ln("obj-69", 0, "obj-72", 1),
    ln("obj-65", 1, "obj-66", 0),
    ln("obj-66", 0, "obj-67", 0),
    ln("obj-67", 0, "obj-68", 0),
    ln("obj-68", 0, "obj-51", 0),
    ln("obj-67", 0, "obj-71", 1),
    ln("obj-50", 0, "obj-72", 0),
    ln("obj-51", 0, "obj-71", 0),
    ln("obj-72", 0, "obj-75", 0),
    ln("obj-71", 0, "obj-75", 1),
    ln("obj-52", 0, "obj-73", 0),
    ln("obj-52", 0, "obj-82", 0),
    ln("obj-52", 0, "obj-84", 0),
    ln("obj-52", 0, "obj-85", 0),
    ln("obj-73", 0, "obj-74", 0),
    ln("obj-74", 1, "obj-71", 0),
    ln("obj-74", 0, "obj-72", 0),
    ln("obj-75", 0, "obj-76", 0),
    ln("obj-76", 0, "obj-77", 0),
    ln("obj-77", 0, "obj-80", 0),
    ln("obj-76", 1, "obj-78", 0),
    ln("obj-78", 0, "obj-79", 0),
    ln("obj-79", 0, "obj-80", 1),
    ln("obj-80", 0, "obj-81", 0),
    ln("obj-81", 0, "obj-82", 1),
    ln("obj-82", 0, "obj-17", 0),
    ln("obj-84", 0, "obj-86", 0),
    ln("obj-86", 0, "obj-17", 0),
]

# ── X / Y : la PAGE convertit (mouse ↔ étendue du nuage) ; Max ne fait plus que relayer ────────────────────────
#   souris : « ctl listen X Y » direct → la page répond « ui xy u v » → [route xy] → set des dials + mémoire (silencieux)
#   paramètres : dials → mémoire → pack → « pos x y » (0..1) → page
_drop = {"obj-65", "obj-66", "obj-67", "obj-69", "obj-76", "obj-77", "obj-78", "obj-79", "obj-80", "obj-81"}
P["boxes"] = [b for b in P["boxes"] if b["box"]["id"] not in _drop]
P["lines"] = [
    l
    for l in P["lines"]
    if l["patchline"]["source"][0] not in _drop
    and l["patchline"]["destination"][0] not in _drop
    and not (l["patchline"]["source"] == ["obj-17", 4] and l["patchline"]["destination"][0] == "obj-27")
]


def _nb(i, text, nin, nout, outt, x, y, w=80.0):
    return {
        "box": {
            "id": i,
            "maxclass": "newobj",
            "numinlets": nin,
            "numoutlets": nout,
            "outlettype": outt,
            "patching_rect": [x, y, w, 22.0],
            "text": text,
        }
    }


P["boxes"] += [
    _nb("obj-90", "route xy", 1, 2, ["", ""], 1500.0, 300.0),
    _nb("obj-91", "unpack 0. 0.", 1, 2, ["float", "float"], 1500.0, 340.0, 90.0),
    _nb("obj-92", "prepend pos", 1, 1, [""], 1250.0, 620.0, 90.0),
]
P["lines"] += [
    ln("obj-17", 4, "obj-90", 0),
    ln("obj-90", 1, "obj-27", 0),
    ln("obj-90", 0, "obj-91", 0),
    ln("obj-91", 0, "obj-70", 0),
    ln("obj-91", 0, "obj-72", 1),  # X : dial (set silencieux) + mémoire
    ln("obj-91", 1, "obj-68", 0),
    ln("obj-91", 1, "obj-71", 1),  # Y
    ln("obj-75", 0, "obj-92", 0),
    ln("obj-92", 0, "obj-82", 1),
]

# ── thème de Live ───────────────────────────────────────────────────────────────────────────────────────────────
#   live.thisdevice (device chargé) ou « ctl theme » (page prête) → « everything » → live.colors → « theme <id> r g b a » → aperçu ;
#   sa 2e sortie signale un changement de thème → on redemande tout.
P["lines"] = [
    l
    for l in P["lines"]
    if not (l["patchline"]["source"] == ["obj-60", 1] and l["patchline"]["destination"][0] == "obj-17")
]
P["boxes"] += [
    {
        "box": {
            "id": "obj-95",
            "maxclass": "newobj",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", "bang"],
            "patching_rect": [1600.0, 100.0, 80.0, 22.0],
            "text": "live.colors",
        }
    },
    _nb("obj-96", "prepend theme", 1, 1, [""], 1600.0, 140.0, 100.0),
    {
        "box": {
            "id": "obj-97",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1600.0, 60.0, 70.0, 22.0],
            "text": "everything",
        }
    },
    _nb("obj-98", "live.thisdevice", 1, 3, ["bang", "int", "int"], 1600.0, 20.0, 100.0),
    _nb("obj-99", "route theme", 1, 2, ["", ""], 1450.0, 260.0, 90.0),
]
P["lines"] += [
    ln("obj-98", 0, "obj-97", 0),
    ln("obj-97", 0, "obj-95", 0),
    ln("obj-95", 0, "obj-96", 0),
    ln("obj-96", 0, "obj-30", 0),
    ln("obj-95", 1, "obj-97", 0),
    ln("obj-60", 1, "obj-99", 0),
    ln("obj-99", 0, "obj-97", 0),
    ln("obj-99", 1, "obj-17", 0),
]

# ── X/Y drive → les deux pages : la souris n'écoute plus tant que le drive est allumé (le clic sélectionne toujours) ─────────────
#   et la page qui se (re)charge redemande l'état : « theme » fait aussi sortir la valeur courante de l'interrupteur (bang)
P["boxes"] += [_nb("obj-100", "prepend drive", 1, 1, [""], 1300.0, 60.0, 100.0)]
P["lines"] += [
    ln("obj-52", 0, "obj-100", 0),
    ln("obj-100", 0, "obj-17", 0),
    ln("obj-100", 0, "obj-30", 0),
    ln("obj-99", 0, "obj-52", 0),
]

# ── « Add folder… » : ctl folder → deferlow (on sort du rappel JS) → opendialog fold → « bankdir <chemin> » → page ────────────
#   (le glisser-déposer de fichiers ne marche pas dans un jweb ; le serveur liste et sert le dossier à la banque « My sounds »)
P["lines"] = [
    l
    for l in P["lines"]
    if not (l["patchline"]["source"] == ["obj-99", 1] and l["patchline"]["destination"][0] == "obj-17")
]
P["boxes"] += [
    _nb("obj-101", "route folder", 1, 2, ["", ""], 1450.0, 300.0, 90.0),
    _nb("obj-102", "opendialog fold", 1, 2, ["", "bang"], 1450.0, 380.0, 110.0),
    _nb("obj-103", "prepend bankdir", 1, 1, [""], 1450.0, 420.0, 110.0),
    _nb("obj-104", "deferlow", 1, 1, [""], 1450.0, 340.0, 70.0),
]
P["lines"] += [
    ln("obj-99", 1, "obj-101", 0),
    ln("obj-101", 1, "obj-17", 0),
    ln("obj-101", 0, "obj-104", 0),
    ln("obj-104", 0, "obj-102", 0),
    ln("obj-102", 0, "obj-103", 0),
    ln("obj-103", 0, "obj-17", 0),
]

# ── « Voices » : un paramètre Live (entier 1..10, automatisable, sauvegardé dans le set) → `voices n` → page ───────────────────────
#   `ui hello` (page prête) → bang → l'interrupteur de drive ET le numbox ressortent leur valeur : la page principale retrouve son état
#   après un rechargement (elle n'avait pas de poignée de main).
P["boxes"] += [
    {
        "box": {
            "id": "obj-110",
            "maxclass": "live.numbox",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", "float"],
            "fontname": "Arial Bold",
            "parameter_enable": 1,
            "varname": "voices",
            "patching_rect": [1500.0, 460.0, 66.0, 15.0],
            "presentation": 1,
            "presentation_rect": [488.0, 106.0, 66.0, 15.0],
            "annotation": "Number of sounds played at once by the listening head (1 to 10). Fewer = lighter.",
            "saved_attribute_attributes": {
                "valueof": {
                    "parameter_longname": "Voices",
                    "parameter_shortname": "Voices",
                    "parameter_type": 1,
                    "parameter_mmin": 1.0,
                    "parameter_mmax": 10.0,
                    "parameter_unitstyle": 0,
                    "parameter_initial_enable": 1,
                    "parameter_initial": [8],
                }
            },
        }
    },
    _nb("obj-111", "prepend voices", 1, 1, [""], 1500.0, 500.0, 100.0),
    _nb("obj-112", "t b b", 1, 2, ["bang", "bang"], 1650.0, 340.0, 60.0),
]
P["lines"] = [
    l
    for l in P["lines"]
    if not (l["patchline"]["source"] == ["obj-90", 1] and l["patchline"]["destination"][0] == "obj-27")
]
for _b in P["boxes"]:
    if _b["box"]["id"] == "obj-90":
        _b["box"].update({"text": "route xy hello", "numoutlets": 3, "outlettype": ["", "", ""]})
P["lines"] += [
    ln("obj-110", 0, "obj-111", 0),
    ln("obj-111", 0, "obj-17", 0),
    ln("obj-90", 2, "obj-27", 0),
    ln("obj-90", 1, "obj-112", 0),
    ln("obj-112", 0, "obj-52", 0),
    ln("obj-112", 1, "obj-110", 0),
]


# ── réglages d'écoute : Inertia, Fade in, Fade out, Mix (son seul ⇄ nuage) — paramètres Live dans une colonne à droite de la bande ──
def _dial(i, var, long_, short, mn, mx_, init, unit, x, tip):
    return {
        "box": {
            "id": i,
            "maxclass": "live.dial",
            "numinlets": 1,
            "numoutlets": 2,
            "outlettype": ["", "float"],
            "fontname": "Arial Bold",
            "parameter_enable": 1,
            "varname": var,
            "annotation": tip,
            "patching_rect": [1700.0, 20.0, 44.0, 47.0],
            "presentation": 1,
            "presentation_rect": [x, 30.0, 44.0, 47.0],
            "saved_attribute_attributes": {
                "valueof": {
                    "parameter_longname": long_,
                    "parameter_shortname": short,
                    "parameter_type": 0,
                    "parameter_mmin": mn,
                    "parameter_mmax": mx_,
                    "parameter_unitstyle": unit,
                    "parameter_initial_enable": 1,
                    "parameter_initial": [init],
                }
            },
        }
    }


P["boxes"] += [
    _dial(
        "obj-120",
        "inertia",
        "Head inertia",
        "Inertia",
        0.02,
        1.5,
        0.7,
        1,
        574.0,
        "How slowly the listening head follows the pointer / X-Y (seconds).",
    ),
    _dial(
        "obj-121",
        "fadein",
        "Fade in",
        "Fade in",
        0.05,
        1.6,
        0.8,
        1,
        624.0,
        "How slowly a sound swells in when the head reaches it (time constant, seconds).",
    ),
    _dial(
        "obj-122",
        "fadeout",
        "Fade out",
        "Fade out",
        0.05,
        1.6,
        0.8,
        1,
        674.0,
        "How slowly a sound fades once the head leaves it (time constant, seconds).",
    ),
    _dial(
        "obj-123",
        "mix",
        "Single / Cloud",
        "Mix",
        0.0,
        100.0,
        50.0,
        5,
        724.0,
        "0 = only the selected sound, 100 = only the cloud, 50 = both at the same level.",
    ),
]
for _i, _n in (("obj-124", "inertia"), ("obj-125", "fadein"), ("obj-126", "fadeout"), ("obj-127", "mix")):
    P["boxes"].append(_nb(_i, "prepend " + _n, 1, 1, [""], 1700.0, 100.0, 110.0))
# la poignée de main `hello` ressort aussi ces quatre valeurs : t b b → t b b b b b b
for _b in P["boxes"]:
    if _b["box"]["id"] == "obj-112":
        _b["box"].update({"text": "t b b b b b b", "numoutlets": 6, "outlettype": ["bang"] * 6})
P["lines"] += [
    ln("obj-120", 0, "obj-124", 0),
    ln("obj-121", 0, "obj-125", 0),
    ln("obj-122", 0, "obj-126", 0),
    ln("obj-123", 0, "obj-127", 0),
    ln("obj-124", 0, "obj-17", 0),
    ln("obj-125", 0, "obj-17", 0),
    ln("obj-126", 0, "obj-17", 0),
    ln("obj-127", 0, "obj-17", 0),
    ln("obj-112", 2, "obj-120", 0),
    ln("obj-112", 3, "obj-121", 0),
    ln("obj-112", 4, "obj-122", 0),
    ln("obj-112", 5, "obj-123", 0),
]

# ── rayon d'écoute : paramètre Live (30–160 px de la page, entier). La molette de la page le déplace aussi : `ui radius px` revient,
#    `route radius` → `set $1` met le bouton à jour sans le faire ressortir (silencieux, comme X / Y) ────────────────────────────────
P["boxes"] += [
    _dial(
        "obj-132",
        "radius",
        "Listening radius",
        "Radius",
        30.0,
        160.0,
        65.0,
        0,
        766.0,
        "Size of the listening head, in page pixels: every sound inside it is heard. The mouse wheel in the window sets it too.",
    ),
    _nb("obj-133", "prepend radius", 1, 1, [""], 1700.0, 100.0, 110.0),
    _nb("obj-134", "route radius", 1, 2, ["", ""], 1500.0, 380.0, 90.0),
    {
        "box": {
            "id": "obj-135",
            "maxclass": "message",
            "numinlets": 2,
            "numoutlets": 1,
            "outlettype": [""],
            "patching_rect": [1500.0, 420.0, 50.0, 22.0],
            "text": "set $1",
        }
    },
]
for _b in P["boxes"]:
    if _b["box"]["id"] == "obj-112":  # `hello` ressort aussi le rayon : t b b b b b b → t b b b b b b b
        _b["box"].update({"text": "t b b b b b b b", "numoutlets": 7, "outlettype": ["bang"] * 7})
P["lines"] = [
    l
    for l in P["lines"]
    if not (l["patchline"]["source"] == ["obj-90", 2] and l["patchline"]["destination"][0] == "obj-27")
]
P["lines"] += [
    ln("obj-132", 0, "obj-133", 0),
    ln("obj-133", 0, "obj-17", 0),
    ln("obj-112", 6, "obj-132", 0),
    ln("obj-90", 2, "obj-134", 0),
    ln("obj-134", 1, "obj-27", 0),
    ln("obj-134", 0, "obj-135", 0),
    ln("obj-135", 0, "obj-132", 0),
]

# z-order : les contrôles ajoutés APRÈS le réordonnancement du début de fichier sont en fin de liste = derrière le jweb ; on les remet devant
_front2 = ("obj-50", "obj-51", "obj-52", "obj-110", "obj-120", "obj-121", "obj-122", "obj-123", "obj-132")
P["boxes"] = [b for b in P["boxes"] if b["box"]["id"] in _front2] + [
    b for b in P["boxes"] if b["box"]["id"] not in _front2
]
P["devicewidth"] = 830.0  # 560 px de jweb + une colonne native de réglages d'écoute à droite (5 colonnes de 50)


# ═══ RANGEMENT ═════════════════════════════════════════════════════════════════════════════════════════════════════════════════
# Mêmes objets, mêmes liens (sauf deux carrefours) : seules changent les POSITIONS — blocs étiquetés, lus de gauche à droite et de
# haut en bas — et deux `send` / `receive` qui remplacent la douzaine de cordons qui convergeaient sur la page et sur l'aperçu.
# `tools` : `python3 max-for-live/make_amxd.py Affective-Meter.amxd`.
def _w(text, cls):
    return max(44.0, 7.0 * len(text) + 16.0) if cls in ("newobj", "message") else None


def _comment(i, x, y, w, text, bold=False, size=11.0):
    return {
        "box": {
            "id": i,
            "maxclass": "comment",
            "numinlets": 1,
            "numoutlets": 0,
            "fontsize": size,
            "fontface": 1 if bold else 0,
            "patching_rect": [x, y, w, 20.0],
            "text": text,
        }
    }


def organise(P, inner):
    G = 14.0  # écart horizontal ; 10 px verticaux
    # 1. objets morts : étiquettes et boutons natifs d'avant la bande-jweb (hors présentation, plus raccordés à quoi que ce soit d'utile)
    dead = {"obj-10", "obj-12", "obj-13", "obj-15"}
    P["boxes"] = [b for b in P["boxes"] if b["box"]["id"] not in dead]
    P["lines"] = [
        l
        for l in P["lines"]
        if l["patchline"]["source"][0] not in dead and l["patchline"]["destination"][0] not in dead
    ]
    box = {b["box"]["id"]: b["box"] for b in P["boxes"]}

    SECTIONS = [
        (
            "1 · PAGE  →  piste Live",
            "le jweb~ de la fenêtre : son vers plugout~ ; tout ce que le patch dit à la page arrive par [r toPage]",
            20,
            20,
            [["R:toPage"], ["obj-17"], ["obj-2"]],
        ),
        (
            "2 · FENÊTRE",
            "open (bande) → pcontrol ; reload ne recharge que la page principale, jamais l'aperçu qui l'a demandé",
            20,
            270,
            [["obj-89", "obj-14", "obj-16"], ["obj-87", "obj-88"]],
        ),
        (
            "3 · SERVEUR",
            "node.codebox lance server_local.py s'il n'y a rien sur 8010 ; « ready » recharge la page et l'aperçu",
            380,
            20,
            [["obj-20"], ["obj-21", "obj-22", "obj-28"], ["obj-23", "obj-24"]],
        ),
        (
            "4 · BANDE (jweb d'aperçu)  ↔  PAGE",
            "ce qui vient de la bande : ctl … → route ; ce qui va à la bande passe par [r toStrip]",
            380,
            330,
            [["obj-30"], ["R:toStrip"], ["obj-26", "obj-60", "obj-99"], ["obj-25", "obj-27", "obj-90", "obj-91"]],
        ),
        (
            "5 · AJOUTER UN DOSSIER",
            "ctl folder → deferlow (hors du rappel JS) → opendialog fold → bankdir <chemin> → page",
            380,
            700,
            [["obj-101", "obj-104", "obj-102", "obj-103"]],
        ),
        (
            "6 · X / Y / DRIVE / VOIX",
            "paramètres Live (devant le jweb) ; la souris les règle par set, le drive renvoie pos x y à la page",
            1000,
            20,
            [
                ["obj-50", "obj-51", "obj-52", "obj-110"],
                ["obj-61", "obj-62", "obj-63", "obj-64"],
                ["obj-70", "obj-68", "obj-72", "obj-71"],
                ["obj-75", "obj-92", "obj-82"],
                ["obj-73", "obj-74", "obj-84", "obj-85", "obj-86"],
                ["obj-100", "obj-111", "obj-112"],
                ["obj-120", "obj-121", "obj-122", "obj-123"],
                ["obj-124", "obj-125", "obj-126", "obj-127"],
                ["obj-132", "obj-133", "obj-134", "obj-135"],
                ["obj-130", "obj-131"],
            ],
        ),
        (
            "7 · HORLOGE DE LIVE",
            "metro 4n → transport → « beat bars beats units res tempo num den state » vers la page",
            1000,
            500,
            [["obj-40", "obj-41"], ["obj-42", "obj-43", "obj-44"]],
        ),
        (
            "8 · THÈME DE LIVE",
            "live.colors : « theme <id> r g b a » vers l'aperçu, au chargement et à chaque changement de thème",
            1000,
            680,
            [["obj-98", "obj-97", "obj-95", "obj-96"]],
        ),
    ]
    section_of = {i: k for k, sec in enumerate(SECTIONS) for row in sec[4] for i in row if not i.startswith("R:")}
    missing = [i for i in box if i not in section_of and i != "obj-9"]
    assert not missing, "boîtes sans section : %s" % missing

    # 2. deux carrefours en send / receive : une [s] par section source, une seule [r] devant la cible
    rows_extra = {k: [] for k in range(len(SECTIONS))}
    new_boxes, n_id = [], 300

    def nb(text, nin, nout, outt):
        nonlocal n_id
        n_id += 1
        return {
            "box": {
                "id": "obj-%d" % n_id,
                "maxclass": "newobj",
                "numinlets": nin,
                "numoutlets": nout,
                "outlettype": outt,
                "patching_rect": [0.0, 0.0, 10.0, 22.0],
                "text": text,
            }
        }

    for name, dst, src_exclude in (("toPage", "obj-17", {"obj-16"}), ("toStrip", "obj-30", set())):
        srcs = [
            l
            for l in P["lines"]
            if l["patchline"]["destination"] == [dst, 0] and l["patchline"]["source"][0] not in src_exclude
        ]
        sends = {}
        for l in srcs:
            k = section_of[l["patchline"]["source"][0]]
            if k not in sends:
                sends[k] = nb("s " + name, 1, 0, [])
                new_boxes.append(sends[k])
                rows_extra[k].append(sends[k]["box"]["id"])
            l["patchline"]["destination"] = [sends[k]["box"]["id"], 0]
        r = nb("r " + name, 1, 1, [""])
        new_boxes.append(r)
        P["lines"].append({"patchline": {"destination": [dst, 0], "source": [r["box"]["id"], 0]}})
        for sec in SECTIONS:
            for row in sec[4]:
                for n_, i in enumerate(row):
                    if i == "R:" + name:
                        row[n_] = r["box"]["id"]
    P["boxes"] += new_boxes
    box = {b["box"]["id"]: b["box"] for b in P["boxes"]}

    # 3. positions
    headers = []
    xs_ = sorted({sec[2] for sec in SECTIONS})
    col_w = {
        x: (xs_[n + 1] - x - 20.0 if n + 1 < len(xs_) else 600.0) for n, x in enumerate(xs_)
    }  # largeur d'une colonne = jusqu'à la suivante
    col_y = {}  # une colonne par x : les sections s'empilent, sans avoir à deviner leur hauteur
    for k, (title, note, x0, _y0, rows) in enumerate(SECTIONS):
        y0 = col_y.get(x0, 20.0)
        rows = [list(r) for r in rows] + ([rows_extra[k]] if rows_extra[k] else [])
        headers.append(_comment("obj-%d" % (400 + 2 * k), x0, y0, col_w[x0], title, bold=True, size=12.0))
        headers.append(_comment("obj-%d" % (401 + 2 * k), x0, y0 + 20.0, col_w[x0], note, size=10.0))
        y = y0 + 50.0
        for row in rows:
            x, h = x0, 0.0
            for i in row:
                b = box[i]
                r = b["patching_rect"]
                if b["maxclass"] == "node.codebox":
                    w, hh = 560.0, 200.0
                elif b["maxclass"] == "jweb":
                    w, hh = 288.0, 161.0
                elif b["maxclass"] == "comment":
                    w, hh = max(120.0, 6.0 * len(b.get("text", "")) + 12), 20.0
                else:
                    w, hh = _w(b.get("text", ""), b["maxclass"]) or r[2], r[3]
                b["patching_rect"] = [x, y, w, hh]
                x += w + G
                h = max(h, hh)
            y += h + 12.0
        col_y[x0] = y + 24.0
    P["boxes"] += headers
    P["rect"] = [30.0, 60.0, 1620.0, 900.0]  # fenêtre d'édition assez grande pour tout voir d'un coup

    # 4. sous-patch : même idée, en plus petit (la fenêtre flottante n'affiche que le jweb~, en présentation)
    ib = {b["box"]["id"]: b["box"] for b in inner["boxes"]}

    def at(i, x, y, w=None, h=None):
        r = ib[i]["patching_rect"]
        ib[i]["patching_rect"] = [x, y, w or r[2], h or r[3]]

    at("obj-1", 20, 50, 30, 30)  # inlet
    at("obj-2", 20, 100, 340, 180)  # jweb~ (patching) ; sa presentation_rect reste la taille de la fenêtre
    at("obj-3", 20, 300, 30, 30)
    at("obj-4", 70, 300, 30, 30)  # sorties audio
    at("obj-12", 160, 300, 90, 22)  # route pts ui
    at("obj-13", 160, 360, 30, 30)
    at("obj-14", 210, 360, 30, 30)
    at("obj-5", 270, 360, 85, 22)  # print jweb (messages inattendus)
    at("obj-9", 420, 50, 110, 22)  # live.thisdevice
    at("obj-10", 420, 90, 470, 300)  # v8.codebox : fenêtre, masquage, visibilité
    # Max numérote les sorties d'un sous-patch de GAUCHE À DROITE (position x), pas selon `index` : celle du script (3) doit rester
    # entre les sorties audio (1-2) et pts / ui (4-5), sinon `pts` part dans pcontrol et la bande ne reçoit plus rien.
    at("obj-11", 115, 300, 30, 30)  # sortie → pcontrol (open / close)
    at("obj-6", 20, 470, 70, 22)
    at("obj-7", 20, 505, 200, 22)
    at("obj-8", 20, 540, 90, 22)  # fenêtre flottante
    inner["boxes"] += [
        _comment(
            "obj-90", 20, 15, 380, "PAGE — jweb~ : son sur les sorties 1-2, messages par la 3", bold=True, size=12.0
        ),
        _comment("obj-91", 160, 330, 250, "pts → 4e sortie · ui → 5e · le reste → print", size=10.0),
        _comment(
            "obj-92",
            420,
            15,
            600,
            "SCRIPT — suit la taille de la fenêtre, la masque si une autre piste est sélectionnée, dit view 0/1",
            bold=True,
            size=12.0,
        ),
        _comment(
            "obj-93", 20, 440, 600, "FENÊTRE — flottante au premier plan (window flags float)", bold=True, size=12.0
        ),
    ]


# ── colonne native à droite du jweb : une grille 2 × 4 de paramètres Live, deux groupes étiquetés ────────────────────────────────
#    HEAD (X, Y, Drive, Voices) en haut ; LISTENING (Inertia, Fade in, Fade out, Mix) en bas. Plus rien de natif par-dessus le jweb.
def native_grid(P):
    by = {b["box"]["id"]: b["box"] for b in P["boxes"]}

    def rect(i, x, y, w, h):
        by[i]["presentation_rect"] = [float(x), float(y), float(w), float(h)]

    rect("obj-50", 566, 22, 44, 47)
    rect("obj-51", 616, 22, 44, 47)
    by["obj-52"].update({"text": "Drive", "texton": "Drive"})
    rect("obj-52", 666, 34, 44, 22)
    v = by["obj-110"]
    v["maxclass"] = "live.dial"
    rect("obj-110", 716, 22, 44, 47)  # Voices : un bouton entier comme les autres
    v["saved_attribute_attributes"]["valueof"].update({"parameter_unitstyle": 0, "parameter_type": 1})
    for n_, i in enumerate(("obj-120", "obj-121", "obj-122", "obj-123")):
        rect(i, 566 + 50 * n_, 100, 44, 47)
    r = by["obj-132"]
    rect("obj-132", 766, 22, 44, 47)  # Radius : 5e colonne de la rangée HEAD
    r["saved_attribute_attributes"]["valueof"].update(
        {"parameter_unitstyle": 0, "parameter_type": 1}
    )  # entier (pixels)
    for i, (x, y, w, t) in {"obj-130": (566, 6, 120, "HEAD"), "obj-131": (566, 84, 120, "LISTENING")}.items():
        P["boxes"].append(
            {
                "box": {
                    "id": i,
                    "maxclass": "live.comment",
                    "numinlets": 1,
                    "numoutlets": 0,
                    "presentation": 1,
                    "presentation_rect": [float(x), float(y), float(w), 14.0],
                    "patching_rect": [0.0, 0.0, 120.0, 14.0],
                    "text": t,
                    "textjustification": 0,
                }
            }
        )


native_grid(P)
organise(P, inner)

# ── conteneur .amxd : 'ampf' 4 'iiii' 'meta' 4 0 'ptch' <len> <json> (copié de l'instrument d'Ableton) ──
body = (
    json.dumps(stock, indent="\t", ensure_ascii=False).encode("utf-8") + b"\n\x00"
)  # Max termine le bloc par \n + NUL
out = raw[:28] + struct.pack("<I", len(body)) + body
open(sys.argv[1], "wb").write(out)

# vérification : relecture + liens cohérents dans chaque patcher
b = open(sys.argv[1], "rb").read()
assert b[:4] == b"ampf" and b[8:12] == b"iiii" and b[12:16] == b"meta" and b[24:28] == b"ptch"
ln_ = struct.unpack("<I", b[28:32])[0]
assert 32 + ln_ == len(b)


def check(p, tag):
    ids = {x["box"]["id"]: x["box"] for x in p["boxes"]}
    assert len(ids) == len(p["boxes"]), tag
    for l in p["lines"]:
        s, d = l["patchline"]["source"], l["patchline"]["destination"]
        assert s[0] in ids and d[0] in ids, (tag, l)
        assert s[1] < ids[s[0]]["numoutlets"] and d[1] < ids[d[0]]["numinlets"], (tag, l)
    for kind in (
        "inlet",
        "outlet",
    ):  # l'ordre en x des entrées / sorties EST leur numéro dans Max : il doit suivre `index`
        io = [x for x in ids.values() if x["maxclass"] == kind]
        assert len({x["patching_rect"][0] for x in io}) == len(io), (tag, kind, "x en double")
        assert [x["index"] for x in sorted(io, key=lambda x: x["patching_rect"][0])] == sorted(
            x["index"] for x in io
        ), (tag, kind, "ordre en x != index")
    for bx in ids.values():
        if "patcher" in bx:
            check(bx["patcher"], tag + "/" + bx["text"])


assert b.endswith(b"}\n\x00")
check(json.loads(b[32:].decode("utf-8").rstrip("\x00\n "))["patcher"], "main")
print("OK", len(b), "octets")
