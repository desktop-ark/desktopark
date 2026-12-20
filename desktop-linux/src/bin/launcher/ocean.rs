use eframe::{egui_glow, glow};
use glow::HasContext as _;

// ---- animated ocean (design's ocean-waves.js shader on a glow callback) -----

const OCEAN_VERT: &str = r#"
const vec2 verts[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() { gl_Position = vec4(verts[gl_VertexID], 0.0, 1.0); }
"#;

// Verbatim port of the design's fragment shader (WebGL1 → 330/300es: out var
// instead of gl_FragColor). The unused beach view + its uniforms are dropped.
const OCEAN_FRAG: &str = r#"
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

out vec4 fragColor;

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

vec3 waveNormal(vec2 p, float t, float eps, float detail){
  float hC = waveH(p, t, detail);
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
  float hull = max(length(q - vec2(0.07, 0.60)) - 0.86,
                 -(length(q - vec2(-0.05, 0.93)) - 0.90));
  hull = max(hull, q.y - 0.13 - q.x * 0.05);
  hull = max(hull, q.x - 0.60);
  hull = max(hull, -q.x - 0.50);
  float posts = min(sdBox(q - vec2( 0.565, 0.13), vec2(0.034, 0.115)),
                    sdBox(q - vec2(-0.475, 0.055), vec2(0.030, 0.065)));
  /* house/mast reach DOWN past the deck sheer (which dips to y~0.03 mid-hull)
     so they union with the hull — flush bottoms floated above the deck curve
     and read as detached. Flag overlaps the mast pole, not just kisses it. */
  float house = sdBox(q - vec2(-0.09, 0.18), vec2(0.235, 0.15));
  float roof  = sdBox(q - vec2(-0.06, 0.345), vec2(0.315, 0.026));
  float ridge = sdBox(q - vec2(-0.13, 0.385), vec2(0.09, 0.017));
  float mast = sdBox(q - vec2(0.34, 0.3275), vec2(0.011, 0.2275));
  float flag = sdBox(q - vec2(0.386, 0.525), vec2(0.048, 0.022));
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
  if (rd.y >= -0.005){
    col = skyColor(rd);
  } else {
    float dist = ro.y / -rd.y;
    vec3 pos = ro + rd * dist;
    vec2 p = pos.xz * 0.6;

    float detail = exp(-dist * 0.012);
    float eps = 0.06 + dist * 0.012;
    vec3 n = waveNormal(p, t, eps, detail);
    n = normalize(mix(vec3(0.0, 1.0, 0.0), n, clamp(detail * 1.4, 0.12, 1.0)));

    float h = waveH(p, t, detail);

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
  if (u_ark > 0.5){
    float horizonY = 0.14 / 0.62;
    float scale = 0.10;
    float hAft = waveH(vec2(5.7, 8.0), t, 0.4);
    float hFwd = waveH(vec2(6.5, 8.0), t, 0.4);
    float heave = (hAft + hFwd) * 0.5 - 0.55 * u_height;
    float pitch = (hFwd - hAft);
    vec2 apos = vec2(0.58, horizonY + 0.010 + heave * 0.010);
    float rollA = pitch * 0.45 + sin(t * 0.42 + 1.3) * 0.012;
    mat2 roll = mat2(cos(rollA), -sin(rollA), sin(rollA), cos(rollA));
    vec2 q = roll * ((uv - apos) / scale);
    float m = arkMask(q);

    float wl = horizonY - 0.001 + sin(uv.x * 70.0 + t * 2.0) * 0.0018;
    float above = smoothstep(-0.0035, 0.0035, uv.y - wl);
    m *= above;

    vec3 timber = vec3(0.11, 0.075, 0.05);
    vec3 arkCol = mix(timber, u_horizon, 0.24 + 0.16 * clamp(q.y, 0.0, 1.0));
    col = mix(col, arkCol, m * 0.95);

    vec2 w1 = q - vec2(-0.24, 0.225);
    vec2 w2 = q - vec2(-0.09, 0.225);
    vec2 w3 = q - vec2( 0.06, 0.225);
    float win = exp(-dot(w1, w1) * 2800.0) + exp(-dot(w2, w2) * 2800.0) + exp(-dot(w3, w3) * 2800.0);
    col += vec3(1.0, 0.70, 0.38) * win * m * 0.85;

    float hullX = smoothstep(0.68, 0.45, abs(q.x));
    float fnoise = 0.5 + 0.5 * vnoise(vec2(uv.x * 220.0, t * 3.0));
    float contact = exp(-pow((uv.y - wl) / 0.0045, 2.0)) * hullX * fnoise;
    col = mix(col, vec3(0.85, 0.92, 0.95), contact * 0.45);

    vec2 rq = roll * ((vec2(uv.x, 2.0 * wl - uv.y) - apos) / scale);
    rq.y = min(rq.y, 0.5);
    /* fade with depth: the source clamps rq.y inside the mast band, which
       otherwise smears the reflection into a stripe down the whole frame */
    float rm = arkMask(rq) * smoothstep(0.0, 0.02, wl - uv.y) * exp(-(wl - uv.y) * 9.0);
    float shimmer = 0.5 + 0.5 * vnoise(vec2(uv.x * 90.0, uv.y * 160.0 - t * 2.2));
    col = mix(col, arkCol * 0.7, rm * 0.30 * shimmer);
  }

  /* subtle vignette */
  float vig = 1.0 - 0.22 * dot(uv * vec2(0.55, 0.8), uv * vec2(0.55, 0.8));
  col *= vig;

  col = pow(col, vec3(0.92));
  fragColor = vec4(col, 1.0);
}
"#;

/// Compiled ocean shader + the (empty) VAO the fullscreen triangle draws with.
pub(crate) struct OceanGl {
    program: glow::Program,
    vao: glow::VertexArray,
    u_res: Option<glow::UniformLocation>,
    u_time: Option<glow::UniformLocation>,
    u_height: Option<glow::UniformLocation>,
    u_speed: Option<glow::UniformLocation>,
    u_sun_dir: Option<glow::UniformLocation>,
    u_sun_col: Option<glow::UniformLocation>,
    u_zenith: Option<glow::UniformLocation>,
    u_horizon: Option<glow::UniformLocation>,
    u_deep: Option<glow::UniformLocation>,
    u_sub: Option<glow::UniformLocation>,
    u_ark: Option<glow::UniformLocation>,
}

impl OceanGl {
    pub(crate) fn new(gl: &glow::Context) -> Option<Self> {
        unsafe {
            let sv = egui_glow::ShaderVersion::get(gl);
            if !sv.is_new_shader_interface() {
                eprintln!("[launcher] GL too old for the ocean shader; using flat gradient");
                return None;
            }
            let decl = sv.version_declaration();

            let vs = gl.create_shader(glow::VERTEX_SHADER).ok()?;
            gl.shader_source(vs, &format!("{decl}\n{OCEAN_VERT}"));
            gl.compile_shader(vs);
            if !gl.get_shader_compile_status(vs) {
                eprintln!("[launcher] ocean vert: {}", gl.get_shader_info_log(vs));
                gl.delete_shader(vs);
                return None;
            }

            let fs = gl.create_shader(glow::FRAGMENT_SHADER).ok()?;
            gl.shader_source(fs, &format!("{decl}\n{OCEAN_FRAG}"));
            gl.compile_shader(fs);
            if !gl.get_shader_compile_status(fs) {
                eprintln!("[launcher] ocean frag: {}", gl.get_shader_info_log(fs));
                gl.delete_shader(vs);
                gl.delete_shader(fs);
                return None;
            }

            let program = gl.create_program().ok()?;
            gl.attach_shader(program, vs);
            gl.attach_shader(program, fs);
            gl.link_program(program);
            gl.detach_shader(program, vs);
            gl.detach_shader(program, fs);
            gl.delete_shader(vs);
            gl.delete_shader(fs);
            if !gl.get_program_link_status(program) {
                eprintln!("[launcher] ocean link: {}", gl.get_program_info_log(program));
                gl.delete_program(program);
                return None;
            }

            let vao = gl.create_vertex_array().ok()?;

            Some(Self {
                u_res: gl.get_uniform_location(program, "u_res"),
                u_time: gl.get_uniform_location(program, "u_time"),
                u_height: gl.get_uniform_location(program, "u_height"),
                u_speed: gl.get_uniform_location(program, "u_speed"),
                u_sun_dir: gl.get_uniform_location(program, "u_sunDir"),
                u_sun_col: gl.get_uniform_location(program, "u_sunCol"),
                u_zenith: gl.get_uniform_location(program, "u_zenith"),
                u_horizon: gl.get_uniform_location(program, "u_horizon"),
                u_deep: gl.get_uniform_location(program, "u_deep"),
                u_sub: gl.get_uniform_location(program, "u_sub"),
                u_ark: gl.get_uniform_location(program, "u_ark"),
                program,
                vao,
            })
        }
    }

    /// Draw one frame. The viewport/scissor are already set to the callback
    /// rect by egui_glow. Colors come from the active Scene's palette.
    pub(crate) fn paint(&self, gl: &glow::Context, w_px: f32, h_px: f32, t: f32, pal: &ScenePalette) {
        let sd = pal.sun_dir;
        let len = (sd[0] * sd[0] + sd[1] * sd[1] + sd[2] * sd[2]).sqrt();
        unsafe {
            gl.use_program(Some(self.program));
            gl.bind_vertex_array(Some(self.vao));
            gl.uniform_2_f32(self.u_res.as_ref(), w_px, h_px);
            gl.uniform_1_f32(self.u_time.as_ref(), t);
            gl.uniform_1_f32(self.u_height.as_ref(), 1.0);
            gl.uniform_1_f32(self.u_speed.as_ref(), 1.0);
            gl.uniform_3_f32(self.u_sun_dir.as_ref(), sd[0] / len, sd[1] / len, sd[2] / len);
            gl.uniform_3_f32(self.u_sun_col.as_ref(), pal.sun_col[0], pal.sun_col[1], pal.sun_col[2]);
            gl.uniform_3_f32(self.u_zenith.as_ref(), pal.zenith[0], pal.zenith[1], pal.zenith[2]);
            gl.uniform_3_f32(self.u_horizon.as_ref(), pal.horizon[0], pal.horizon[1], pal.horizon[2]);
            gl.uniform_3_f32(self.u_deep.as_ref(), pal.deep[0], pal.deep[1], pal.deep[2]);
            gl.uniform_3_f32(self.u_sub.as_ref(), pal.sub[0], pal.sub[1], pal.sub[2]);
            gl.uniform_1_f32(self.u_ark.as_ref(), 1.0);
            gl.draw_arrays(glow::TRIANGLES, 0, 3);
            gl.bind_vertex_array(None);
        }
    }

    pub(crate) fn destroy(&self, gl: &glow::Context) {
        unsafe {
            gl.delete_program(self.program);
            gl.delete_vertex_array(self.vao);
        }
    }
}

// ---- ocean scenes (palettes ported verbatim from desktop-windows ocean-waves.ts) ----

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scene {
    Day,
    Dusk,
    Night,
}

/// Uniform values for one scene — the shader is scene-agnostic, colors are fed
/// per frame.
#[derive(Clone, Copy)]
pub(crate) struct ScenePalette {
    sun_dir: [f32; 3],
    sun_col: [f32; 3],
    zenith: [f32; 3],
    horizon: [f32; 3],
    deep: [f32; 3],
    sub: [f32; 3],
}

impl Scene {
    pub(crate) fn palette(self) -> ScenePalette {
        match self {
            Scene::Day => ScenePalette {
                sun_dir: [0.35, 0.42, -0.85],
                sun_col: [1.0, 0.94, 0.82],
                zenith: [0.16, 0.42, 0.72],
                horizon: [0.72, 0.85, 0.94],
                deep: [0.02, 0.11, 0.19],
                sub: [0.06, 0.38, 0.42],
            },
            Scene::Dusk => ScenePalette {
                sun_dir: [0.15, 0.10, -0.99],
                sun_col: [1.0, 0.62, 0.32],
                zenith: [0.10, 0.16, 0.34],
                horizon: [0.93, 0.56, 0.38],
                deep: [0.02, 0.05, 0.11],
                sub: [0.16, 0.16, 0.26],
            },
            Scene::Night => ScenePalette {
                sun_dir: [-0.25, 0.30, -0.92],
                sun_col: [0.75, 0.82, 0.95],
                zenith: [0.012, 0.025, 0.06],
                horizon: [0.07, 0.13, 0.24],
                deep: [0.005, 0.02, 0.05],
                sub: [0.02, 0.09, 0.15],
            },
        }
    }

    /// Local-time → scene: day 06:00–17:00, dusk 17:00–20:00, night otherwise
    /// (same brackets as the Windows login screen).
    pub(crate) fn for_local_hour(h: u32) -> Scene {
        match h {
            6..=16 => Scene::Day,
            17..=19 => Scene::Dusk,
            _ => Scene::Night,
        }
    }
}

/// Local hour without a timezone crate: `date +%H` (cached by the caller,
/// re-run once a minute). Falls back to the UTC hour if that fails.
pub(crate) fn local_hour() -> u32 {
    std::process::Command::new("date")
        .arg("+%H")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or_else(|| {
            let secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            ((secs / 3600) % 24) as u32
        })
}
