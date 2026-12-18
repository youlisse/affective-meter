/* gl.js — rendu des points en WebGL2, sans dépendance.

   Un point = un quad instancié, dessiné par un champ de distance : disque net (anti-aliasé en pixels CSS) + liseré.
   Trois passes, dans cet ordre, pour que la lueur ne ternisse jamais un cœur voisin :
     0  lueur de base de TOUS les points — dans leur propre couleur, rayon proportionnel à la taille (donc à l'arousal)
     1  cœurs des points au repos
     2  points actifs (survol, sélection, voix qui jouent) : cœur + halo de surlignage (accent)
   La lueur est en composition normale, pas additive : l'additif saturait les amas en blanc et effaçait la teinte
   de valence, qui est l'information. Intensité réglable (Settings → Glow).

   Les POSITIONS sont animées côté CPU (ressorts par point, voir main.js) : le survol et la
   proximité audio ont besoin de savoir où le point est *maintenant*, pas où il va.
   Ici on ne fait qu'envoyer ce que le CPU a calculé. */

const VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 a_quad;     // coin du quad, -1..1
layout(location=1) in vec2 a_pos;      // position monde
layout(location=2) in vec4 a_col;      // rgba 0..1 (non prémultiplié)
layout(location=3) in vec4 a_dyn;      // pop, highlight, pulse, dim
layout(location=4) in float a_sz;      // facteur de taille (arousal)
uniform vec2  u_res;                   // taille du canvas en px CSS
uniform vec2  u_cam;                   // centre caméra en monde
uniform float u_scale;                 // px CSS par unité monde
uniform float u_size;                  // rayon de base, px CSS
uniform int   u_pass;                  // 0 = lueur de base, 1 = cœurs au repos, 2 = points actifs
uniform float u_glowK;                 // intensité de la lueur de base (0 = aucune)
out vec2  v_q;
out vec4  v_col;
out float v_r;
out float v_halo;
out float v_hl;
void main(){
  float hl = max(a_dyn.y, a_dyn.z);
  bool top = hl > 0.02;
  if ((u_pass == 1 && top) || (u_pass == 2 && !top) || (u_pass == 0 && u_glowK < 0.01)) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); v_q = vec2(0.); v_col = vec4(0.); v_r = 0.; v_halo = 1.; v_hl = 0.; return; }
  float r = u_size * a_sz * a_dyn.x * (1.0 + 0.55 * a_dyn.y + 0.9 * a_dyn.z) * mix(1.0, 0.8, a_dyn.w);
  float halo = (u_pass == 0) ? max(r * (1.0 + 2.6 * u_glowK) + 4.0 * u_glowK, r + 3.0) : r + 3.0 + 16.0 * hl;
  vec2 c = (a_pos - u_cam) * u_scale;                     // px depuis le centre, y vers le haut
  vec2 px = c + a_quad * halo;
  gl_Position = vec4(px.x / (u_res.x * 0.5), px.y / (u_res.y * 0.5), 0.0, 1.0);
  v_q = a_quad; v_col = a_col; v_r = r; v_halo = halo; v_hl = hl;
  v_col.a *= mix(1.0, 0.13, a_dyn.w);
}`;

const FS = `#version 300 es
precision highp float;
precision highp int;
in vec2  v_q;
in vec4  v_col;
in float v_r;
in float v_halo;
in float v_hl;
uniform vec3  u_glow;
uniform float u_aa;
uniform float u_dark;
uniform int   u_pass;
uniform float u_glowK;
out vec4 o;
void main(){
  float d = length(v_q) * v_halo;
  float cov = 1.0 - smoothstep(v_r - u_aa, v_r + u_aa, d);
  vec3 c = v_col.rgb;                                  // aucun contour (demande de l'auteur) : la couleur du point, puis sa lueur
  float a = (u_pass == 0) ? 0.0 : cov * v_col.a;
  float g = 0.0;
  vec3 gc = v_col.rgb;
  if (u_pass == 0) {                                   // lueur de base : couleur du point, décroissance douce
    float gd = clamp((d - v_r * 0.5) / max(v_halo - v_r * 0.5, 1.0), 0.0, 1.0);
    g = min(pow(1.0 - gd, 2.0) * u_glowK * mix(0.34, 0.26, u_dark) * v_col.a, 0.8);
    gc = v_col.rgb * mix(1.0, 0.72, u_dark);            // nuit : halo plus sombre que le cœur, sinon l'amas devient une masse pleine
  } else if (u_pass == 2) {                            // surlignage : accent, plus étroit et plus dense
    float gd = clamp((d - v_r) / max(v_halo - v_r, 1.0), 0.0, 1.0);
    g = (1.0 - gd) * (1.0 - gd) * (1.0 - gd) * v_hl * 0.62;
    gc = mix(v_col.rgb, mix(u_glow, v_col.rgb, 0.45), u_dark);      // mode clair : le halo prend la couleur du point (plus de noir) ; nuit : accent mêlé à la couleur
  }
  vec3 rgb = c * a + gc * g * (1.0 - a);
  float al = a + g * (1.0 - a);
  if (al < 0.003) discard;
  o = vec4(rgb, al);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export class PointGL {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance'
    });
    if (!gl) throw new Error('WebGL2 indisponible');
    this.gl = gl;
    this.canvas = canvas;
    this.n = 0;
    this.dpr = 1;
    this.w = 1;
    this.h = 1;

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    this.prog = prog;
    this.u = {};
    for (const k of ['u_res', 'u_cam', 'u_scale', 'u_size', 'u_pass', 'u_glow', 'u_aa', 'u_dark', 'u_glowK'])
      this.u[k] = gl.getUniformLocation(prog, k);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const mk = (loc, size) => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(loc, 1);
      return b;
    };
    this.bPos = mk(1, 2);
    this.bCol = mk(2, 4);
    this.bDyn = mk(3, 4);
    this.bSz = mk(4, 1);
    gl.bindVertexArray(null);
  }

  resize(w, h, dpr) {
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
  }

  setCount(n) {
    this.n = n;
    const gl = this.gl;
    for (const [b, size] of [
      [this.bPos, 2],
      [this.bCol, 4],
      [this.bDyn, 4],
      [this.bSz, 1]
    ]) {
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, n * size * 4, gl.DYNAMIC_DRAW);
    }
  }

  upload(pos, col, dyn, sz) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bPos);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, pos);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bCol);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, col);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bDyn);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, dyn);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bSz);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, sz);
  }

  /* cam = {x, y, scale} ; theme = {dark, glow:[r,g,b]} (0..1) */
  draw(cam, size, theme) {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.n) return;
    gl.useProgram(this.prog);
    gl.enable(gl.BLEND);
    // composition normale (alpha prémultiplié) dans les deux thèmes. Essayé : additive en nuit —
    // les amas saturent en blanc et la teinte de valence, qui est l'information, disparaît.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform2f(this.u.u_res, this.w, this.h);
    gl.uniform2f(this.u.u_cam, cam.x, cam.y);
    gl.uniform1f(this.u.u_scale, cam.scale);
    gl.uniform1f(this.u.u_size, size);
    gl.uniform3fv(this.u.u_glow, theme.glow);
    gl.uniform1f(this.u.u_aa, Math.max(0.5, 1.0 / this.dpr));
    gl.uniform1f(this.u.u_dark, theme.dark ? 1 : 0);
    gl.uniform1f(this.u.u_glowK, theme.glowK ?? 1);
    gl.bindVertexArray(this.vao);
    for (const pass of [0, 1, 2]) {
      gl.uniform1i(this.u.u_pass, pass);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
    }
    gl.bindVertexArray(null);
  }
}
