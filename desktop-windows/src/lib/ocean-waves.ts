// @ts-nocheck
/* <ocean-waves> — WebGL animated ocean background (original shader).
   Ported verbatim from the sign-in design mock.
   Self-registers the `<ocean-waves>` custom element; import this module once
   for its side effect. Attributes: scene="day|dusk|night", height, speed,
   ark="true|false", view="ocean|beach". No dependencies; pauses when the tab
   is hidden. */
/* Render-scale tuning. The shader is per-pixel, so cost ~ canvas pixels. Start at
   MAX_SCALE (sharp on a fast GPU); if frames run slow, step the backing store
   down (the canvas is CSS-stretched, and a soft ocean still reads fine). Only
   ever steps DOWN, so it can't oscillate. Android WebView starts lower. */
const RENDER = {
  MAX_SCALE: 1.5,
  ANDROID_START_SCALE: 1.0,
  MIN_SCALE: 0.5,
  STEP: 0.8,
  SLOW_FRAME_MS: 22,
  SAMPLE_FRAMES: 45,
};

(function () {
  const IS_ANDROID = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  const VERT = `
attribute vec2 a_pos;
void main(){ gl_Position = vec4(a_pos, 0.0, 1.0); }
`;

  const FRAG = `
precision highp float;
uniform vec2  u_res;
uniform float u_time;
uniform float u_height;
uniform float u_speed;
uniform vec3  u_sunDir;
uniform vec3  u_sunCol;
uniform vec3  u_zenith;
uniform vec3  u_horizon;
uniform vec3  u_deep;
uniform vec3  u_sub;
uniform float u_ark;
uniform float u_beach;
uniform vec3  u_sand;
uniform vec3  u_shallow;

float hash(vec2 p){
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
}

/* Directional wave field: sharp-crested exp(sin) swells + fine chop */
float waveH(vec2 p, float t, float detail){
  float h = 0.0;
  float amp = 1.0;
  float freq = 0.14;
  vec2 dir = normalize(vec2(1.0, 0.35));
  mat2 rot = mat2(0.87, -0.48, 0.48, 0.87);
  float spd = 1.0;
  for (int i = 0; i < 6; i++){
    float x = dot(p, dir) * freq + t * spd;
    float w = exp(sin(x) - 1.0);          // sharp crests, wide troughs
    w += 0.25 * vnoise(p * freq * 2.3 + vec2(t * 0.5, -t * 0.3));
    h += amp * w;
    dir = rot * dir;
    freq *= 1.85;
    amp *= 0.47;
    spd *= 1.13;
    if (float(i) > 2.0 + detail * 3.0) break;
  }
  return h * u_height;
}

/* hC is returned too: the caller needs the height anyway, and waveH is the
   most expensive call in the shader, so never evaluate the centre twice. */
vec3 waveNormal(vec2 p, float t, float eps, float detail, out float hC){
  hC = waveH(p, t, detail);
  float hX = waveH(p + vec2(eps, 0.0), t, detail);
  float hZ = waveH(p + vec2(0.0, eps), t, detail);
  return normalize(vec3(hC - hX, eps, hC - hZ));
}

float sdBox(vec2 p, vec2 b){
  vec2 d = abs(p) - b;
  return length(max(d, vec2(0.0))) + min(max(d.x, d.y), 0.0);
}

/* ark silhouette: asymmetric hull — raised bow (right), lower stern, offset deckhouse, stub mast */
float arkMask(vec2 q){
  /* hull: skewed crescent -> curved keel, bow sweeps higher than stern */
  float hull = max(length(q - vec2(0.07, 0.60)) - 0.86,
                 -(length(q - vec2(-0.05, 0.93)) - 0.90));
  hull = max(hull, q.y - 0.13 - q.x * 0.05);   /* sheer line rises toward bow */
  hull = max(hull, q.x - 0.60);                /* bow end */
  hull = max(hull, -q.x - 0.50);               /* stern end (shorter) */
  /* bow stem post (tall) & stern post (short) */
  float posts = min(sdBox(q - vec2( 0.565, 0.13), vec2(0.034, 0.115)),
                    sdBox(q - vec2(-0.475, 0.055), vec2(0.030, 0.065)));
  /* deckhouse set toward the stern + overhanging roof + offset ridge cap.
     Box extends DOWN to y~0.04 so it meets the curved hull deck (was floating
     with its flat bottom at y~0.12, leaving a visible gap above the hull). */
  float house = sdBox(q - vec2(-0.09, 0.185), vec2(0.235, 0.145));
  float roof  = sdBox(q - vec2(-0.06, 0.345), vec2(0.315, 0.026));
  float ridge = sdBox(q - vec2(-0.13, 0.385), vec2(0.09, 0.017));
  /* mast + pennant near the bow. Mast extended DOWN to y~0.10 so it plants on
     the hull deck (was floating with its foot at y~0.245, which made the flag on
     top read as detached). Flag nudged left to firmly overlap the mast. */
  float mast = sdBox(q - vec2(0.34, 0.3275), vec2(0.011, 0.2275));
  float flag = sdBox(q - vec2(0.392, 0.525), vec2(0.050, 0.022));
  float d = min(min(hull, posts), min(house, min(roof, ridge)));
  d = min(d, min(mast, flag));
  return smoothstep(0.015, -0.015, d);
}

vec3 skyColor(vec3 rd){
  float g = pow(1.0 - max(rd.y, 0.0), 2.2);
  vec3 col = mix(u_zenith, u_horizon, g);
  float s = max(dot(rd, u_sunDir), 0.0);
  col += u_sunCol * (pow(s, 1200.0) * 6.0 + pow(s, 64.0) * 0.35 + pow(s, 6.0) * 0.12);
  return col;
}

void main(){
  vec2 uv = (gl_FragCoord.xy * 2.0 - u_res) / u_res.y;
  float t = u_time * u_speed;

  vec3 ro = vec3(0.0, 3.4, 0.0);
  vec3 rd = normalize(vec3(uv.x, uv.y * 0.62 - 0.14, -1.0));

  vec3 col;
  if (u_beach > 0.5){
    /* ---- top-down beach: sand below, water above, animated swash ---- */
    vec2 st = gl_FragCoord.xy / u_res;
    float ax = st.x * (u_res.x / u_res.y);
    float t2 = t * 0.6;
    float amp = u_height;

    /* shoreline edge (waterline) */
    float e = 0.42
      + 0.055 * amp * sin(t2 * 0.9)
      + 0.050 * amp * vnoise(vec2(ax * 1.6, t2 * 0.22))
      + 0.020 * vnoise(vec2(ax * 5.0, t2 * 0.45 + 7.0));
    float df = st.y - e;

    /* sand with grain; wet band just below the edge */
    float grain = vnoise(vec2(ax * 150.0, st.y * 150.0)) * 0.5
                + vnoise(vec2(ax * 46.0,  st.y * 46.0)) * 0.5;
    vec3 sand = u_sand * (1.0 + grain * 0.07);
    float wet = smoothstep(e - 0.16, e - 0.01, st.y);
    vec3 wetSand = u_sand * 0.68 + u_shallow * 0.08;
    vec3 ground = mix(sand, wetSand, wet * 0.9);
    /* leftover foam streaks on wet sand */
    float streak = smoothstep(0.45, 0.85, vnoise(vec2(ax * 7.0, st.y * 55.0 + t2 * 0.1)) * 0.5 + 0.5);
    ground = mix(ground, vec3(0.93, 0.95, 0.94), streak * wet * 0.22);

    /* water: shallow -> deep with ripples and sparkle */
    float depth = clamp(df / (1.05 - e), 0.0, 1.0);
    vec3 water = mix(u_shallow, u_deep, pow(depth, 0.8));
    float rip = vnoise(vec2(ax * 22.0, st.y * 26.0 - t2 * 1.2))
              + 0.5 * vnoise(vec2(ax * 47.0, st.y * 55.0 - t2 * 2.2));
    water += u_sunCol * rip * 0.045 * (1.0 - depth);
    float sp = vnoise(vec2(ax * 90.0, st.y * 90.0 - t2 * 3.0));
    water += u_sunCol * smoothstep(0.86, 0.99, sp) * (0.10 + 0.30 * depth);
    /* translucent near the edge: sand shows through */
    float trans = smoothstep(0.0, 0.15, df);
    water = mix(mix(wetSand, u_shallow, 0.45), water, trans);

    float isWater = smoothstep(-0.004, 0.004, df);
    col = mix(ground, water, isWater);

    /* foam lace at the edge */
    float bub = vnoise(vec2(ax * 30.0, st.y * 34.0 + t2 * 0.5)) * 0.5 + 0.5;
    float foam = exp(-pow(df / 0.020, 2.0))
               + smoothstep(0.09, 0.0, df) * step(0.0, df) * 0.45
               + smoothstep(0.55, 0.95, bub) * exp(-pow((df - 0.035) / 0.045, 2.0)) * 0.6;
    foam *= 0.45 + 0.55 * bub;
    foam *= smoothstep(-0.035, -0.005, df) + step(0.0, df);
    col = mix(col, vec3(0.955, 0.965, 0.955), clamp(foam, 0.0, 1.0) * 0.88);

    /* offshore breaker rolling in */
    float b2pos = e + 0.26 + 0.10 * amp * sin(t2 * 0.35 + 2.0) + 0.03 * vnoise(vec2(ax * 2.5, t2 * 0.2 + 5.0));
    float b2 = exp(-pow((st.y - b2pos) / 0.016, 2.0)) * (0.35 + 0.65 * (vnoise(vec2(ax * 12.0, t2)) * 0.5 + 0.5));
    col = mix(col, vec3(0.90, 0.94, 0.95), b2 * 0.5 * smoothstep(0.03, 0.12, df));
  } else if (rd.y >= -0.005){
    col = skyColor(rd);
  } else {
    float dist = ro.y / -rd.y;
    vec3 pos = ro + rd * dist;
    vec2 p = pos.xz * 0.6;

    float detail = exp(-dist * 0.012);
    float eps = 0.06 + dist * 0.012;
    float h;
    vec3 n = waveNormal(p, t, eps, detail, h);
    n = normalize(mix(vec3(0.0, 1.0, 0.0), n, clamp(detail * 1.4, 0.12, 1.0)));

    /* fresnel */
    float f = pow(1.0 - max(dot(-rd, n), 0.0), 5.0);
    float fres = clamp(0.04 + 0.92 * f, 0.0, 1.0);

    vec3 refl = skyColor(reflect(rd, n));

    /* body of water: deep base + sun-lit subsurface on crests */
    float crest = clamp(h / max(u_height, 0.001) * 0.5, 0.0, 1.0);
    float lit = max(dot(n, u_sunDir), 0.0);
    vec3 body = u_deep + u_sub * (crest * 0.85 + 0.15) * (0.45 + 0.55 * lit);

    col = mix(body, refl, fres);

    /* sun glitter */
    float spec = pow(max(dot(reflect(rd, n), u_sunDir), 0.0), 240.0);
    col += u_sunCol * spec * (2.4 * detail + 0.3);

    /* foam on sharp crests */
    float fn = vnoise(p * 5.5 + vec2(t * 1.4, t * 0.8)) * 0.5 + 0.5;
    float foam = smoothstep(0.72, 0.98, crest) * smoothstep(0.35, 0.75, fn) * detail;
    col = mix(col, vec3(0.92, 0.96, 0.98), foam * 0.65);

    /* aerial fade to horizon */
    float fog = 1.0 - exp(-dist * 0.011);
    col = mix(col, mix(u_horizon, u_zenith, 0.12), fog);
  }

  /* ark on the horizon, off to the right, sitting IN the water */
  /* Bounding box around the ark + its reflection (ark is ~0.13 wide, sits at
     x=0.58 on the horizon). Everything outside skips the whole block. */
  float arkHorizonY = 0.14 / 0.62;
  bool nearArk = abs(uv.x - 0.58) < 0.10 && uv.y > arkHorizonY - 0.09 && uv.y < arkHorizonY + 0.10;
  if (u_ark > 0.5 && u_beach < 0.5 && nearArk){
    float horizonY = arkHorizonY;
    float scale = 0.10;
    /* ride the actual wave field: sample height fore & aft of the hull */
    float hAft = waveH(vec2(5.7, 8.0), t, 0.4);
    float hFwd = waveH(vec2(6.5, 8.0), t, 0.4);
    float heave = (hAft + hFwd) * 0.5 - 0.55 * u_height;
    float pitch = (hFwd - hAft);
    vec2 apos = vec2(0.58, horizonY + 0.010 + heave * 0.010);
    float rollA = pitch * 0.45 + sin(t * 0.42 + 1.3) * 0.012;
    mat2 roll = mat2(cos(rollA), -sin(rollA), sin(rollA), cos(rollA));
    vec2 q = roll * ((uv - apos) / scale);
    float m = arkMask(q);

    /* waterline: water in front hides the lower hull */
    float wl = horizonY - 0.001 + sin(uv.x * 70.0 + t * 2.0) * 0.0018;
    float above = smoothstep(-0.0035, 0.0035, uv.y - wl);
    m *= above;

    /* warm dark timber, sky-lit on top, hazed by distance */
    vec3 timber = vec3(0.11, 0.075, 0.05);
    vec3 arkCol = mix(timber, u_horizon, 0.24 + 0.16 * clamp(q.y, 0.0, 1.0));
    col = mix(col, arkCol, m * 0.95);

    /* warm cabin windows (offset with the deckhouse) */
    vec2 w1 = q - vec2(-0.24, 0.225);
    vec2 w2 = q - vec2(-0.09, 0.225);
    vec2 w3 = q - vec2( 0.06, 0.225);
    float win = exp(-dot(w1, w1) * 2800.0) + exp(-dot(w2, w2) * 2800.0) + exp(-dot(w3, w3) * 2800.0);
    col += vec3(1.0, 0.70, 0.38) * win * m * 0.85;

    /* foam where the hull meets the water */
    float hullX = smoothstep(0.68, 0.45, abs(q.x));
    float fnoise = 0.5 + 0.5 * vnoise(vec2(uv.x * 220.0, t * 3.0));
    float contact = exp(-pow((uv.y - wl) / 0.0045, 2.0)) * hullX * fnoise;
    col = mix(col, vec3(0.85, 0.92, 0.95), contact * 0.45);

    /* broken reflection below the waterline */
    vec2 rq = roll * ((vec2(uv.x, 2.0 * wl - uv.y) - apos) / scale);
    rq.y = min(rq.y, 0.5); /* don't reflect roof too far */
    float rm = arkMask(rq) * smoothstep(0.0, 0.02, wl - uv.y);
    float shimmer = 0.5 + 0.5 * vnoise(vec2(uv.x * 90.0, uv.y * 160.0 - t * 2.2));
    col = mix(col, arkCol * 0.7, rm * 0.30 * shimmer);
  }

  /* subtle vignette */
  float vig = 1.0 - 0.22 * dot(uv * vec2(0.55, 0.8), uv * vec2(0.55, 0.8));
  col *= vig;

  col = pow(col, vec3(0.92));
  gl_FragColor = vec4(col, 1.0);
}
`;

  const SCENES = {
    day: {
      sunDir: [0.35, 0.42, -0.85],
      sunCol: [1.0, 0.94, 0.82],
      zenith: [0.16, 0.42, 0.72],
      horizon: [0.72, 0.85, 0.94],
      deep: [0.02, 0.11, 0.19],
      sub: [0.06, 0.38, 0.42],
      sand: [0.87, 0.77, 0.60],
      shallow: [0.22, 0.64, 0.66]
    },
    dusk: {
      sunDir: [0.15, 0.10, -0.99],
      sunCol: [1.0, 0.62, 0.32],
      zenith: [0.10, 0.16, 0.34],
      horizon: [0.93, 0.56, 0.38],
      deep: [0.02, 0.05, 0.11],
      sub: [0.16, 0.16, 0.26],
      sand: [0.66, 0.50, 0.42],
      shallow: [0.34, 0.36, 0.50]
    },
    night: {
      sunDir: [-0.25, 0.30, -0.92],
      sunCol: [0.75, 0.82, 0.95],
      zenith: [0.012, 0.025, 0.06],
      horizon: [0.07, 0.13, 0.24],
      deep: [0.005, 0.02, 0.05],
      sub: [0.02, 0.09, 0.15],
      sand: [0.10, 0.11, 0.15],
      shallow: [0.05, 0.14, 0.21]
    }
  };

  class OceanWaves extends HTMLElement {
    static get observedAttributes() { return ['scene', 'height', 'speed', 'ark', 'view']; }

    connectedCallback() {
      if (this._canvas) return;
      this.style.display = 'block';
      this.style.width = '100%';
      this.style.height = '100%';
      const c = document.createElement('canvas');
      c.style.cssText = 'width:100%;height:100%;display:block;';
      this.appendChild(c);
      this._canvas = c;

      // WebGL1 first (desktop WebView2); WebGL2 as fallback — ChromeOS's Android
      // WebView blocklists WebGL1 but allows WebGL2, which runs these GLSL ES
      // 1.00 shaders unchanged.
      const opts = { antialias: false, alpha: false, depth: false, stencil: false, preserveDrawingBuffer: false };
      const gl = (c.getContext('webgl', opts) ?? c.getContext('webgl2', opts)) as WebGLRenderingContext | null;
      if (!gl) { this.style.background = 'linear-gradient(#7db3d8,#0a2a44)'; return; }
      this._gl = gl;

      const mk = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
          console.error('ocean-waves shader:', gl.getShaderInfoLog(s));
        return s;
      };
      const prog = gl.createProgram();
      gl.attachShader(prog, mk(gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      gl.useProgram(prog);
      this._prog = prog;

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      this._u = {};
      for (const n of ['u_res','u_time','u_height','u_speed','u_sunDir','u_sunCol','u_zenith','u_horizon','u_deep','u_sub','u_ark','u_beach','u_sand','u_shallow'])
        this._u[n] = gl.getUniformLocation(prog, n);

      this._scale = IS_ANDROID ? RENDER.ANDROID_START_SCALE : RENDER.MAX_SCALE;
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(this);
      this._resize();

      this._t0 = performance.now();
      let last = 0, frames = 0, slowSum = 0;
      const loop = (now) => {
        this._raf = requestAnimationFrame(loop);
        if (document.hidden) { last = 0; return; }
        this._draw();
        if (last && this._scale > RENDER.MIN_SCALE) {
          slowSum += now - last;
          if (++frames >= RENDER.SAMPLE_FRAMES) {
            if (slowSum / frames > RENDER.SLOW_FRAME_MS) {
              this._scale = Math.max(RENDER.MIN_SCALE, this._scale * RENDER.STEP);
              this._resize();
            }
            frames = 0; slowSum = 0;
          }
        }
        last = now;
      };
      this._raf = requestAnimationFrame(loop);
    }

    disconnectedCallback() {
      cancelAnimationFrame(this._raf);
      if (this._ro) this._ro.disconnect();
    }

    attributeChangedCallback() { this._attrs = null; }

    _readAttrs() {
      const scene = SCENES[this.getAttribute('scene')] || SCENES.day;
      const sd = scene.sunDir, len = Math.hypot(sd[0], sd[1], sd[2]);
      return {
        scene,
        sunDir: [sd[0] / len, sd[1] / len, sd[2] / len],
        height: parseFloat(this.getAttribute('height')) || 1.0,
        speed: parseFloat(this.getAttribute('speed')) || 1.0,
        ark: this.getAttribute('ark') === 'false' ? 0.0 : 1.0,
        beach: this.getAttribute('view') === 'ocean' ? 0.0 : 1.0,
      };
    }

    _resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, this._scale);
      const w = Math.max(1, Math.round(this.clientWidth * dpr));
      const h = Math.max(1, Math.round(this.clientHeight * dpr));
      if (this._canvas.width !== w || this._canvas.height !== h) {
        this._canvas.width = w; this._canvas.height = h;
        if (this._gl) this._gl.viewport(0, 0, w, h);
      }
    }

    _draw() {
      const gl = this._gl; if (!gl) return;
      const u = this._u;
      if (!this._attrs) this._attrs = this._readAttrs();
      const a = this._attrs, scene = a.scene;
      const t = (performance.now() - this._t0) / 1000;
      gl.uniform2f(u.u_res, this._canvas.width, this._canvas.height);
      gl.uniform1f(u.u_time, t);
      gl.uniform1f(u.u_height, a.height);
      gl.uniform1f(u.u_speed, a.speed);
      gl.uniform1f(u.u_ark, a.ark);
      gl.uniform1f(u.u_beach, a.beach);
      gl.uniform3fv(u.u_sand, scene.sand);
      gl.uniform3fv(u.u_shallow, scene.shallow);
      gl.uniform3fv(u.u_sunDir, a.sunDir);
      gl.uniform3fv(u.u_sunCol, scene.sunCol);
      gl.uniform3fv(u.u_zenith, scene.zenith);
      gl.uniform3fv(u.u_horizon, scene.horizon);
      gl.uniform3fv(u.u_deep, scene.deep);
      gl.uniform3fv(u.u_sub, scene.sub);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  if (!customElements.get('ocean-waves')) customElements.define('ocean-waves', OceanWaves);
})();

export {};
