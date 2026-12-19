// Photo -> GDEP073E01 (E Ink Spectra 6) frame, in the browser.
// A port of tools/epd_convert.py (keep the two in step): measured panel palette, the photo's
// colours fitted into what the six inks can make (fitTarget, fitGamut), Floyd-Steinberg in
// linear light, panel packing. The pipeline before 2026-11-27 (tone: colours left for the
// diffusion to clip, skin protection on faces) and Good Display's own dithering (gdDither, tried
// for a day on 2026-11-05) stay available.
// No DOM use here, so tools/web_parity.mjs and tools/gd_parity.mjs can check it in Node.

export const PANEL_W = 800, PANEL_H = 480;  // native; the frame hangs portrait 480 x 800 or landscape 800 x 480
// Measured panel colours (sRGB) and the controller's 4-bit codes; same order as epd_convert.PALETTE
export const PALETTE = [
  [0x1F, 0x22, 0x26], [0xB8, 0xC6, 0xCC], [0xCC, 0xC6, 0x48],
  [0x94, 0x35, 0x24], [0x30, 0x4C, 0x94], [0x3C, 0x5C, 0x4E],
];
export const CODES = [0x0, 0x1, 0x2, 0x3, 0x5, 0x6];
const BLACK = 0, WHITE = 1, BLUE = 4;

const M = [[0.4124564, 0.3575761, 0.1804375],
           [0.2126729, 0.7151522, 0.0721750],
           [0.0193339, 0.1191920, 0.9503041]];
const WP = [0.95047, 1.0, 1.08883];
const MINV = invert3(M);

function invert3(m) {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
          [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
          [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
}

const srgbToLin = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const fLab = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
const fInv = (f) => { const f3 = f * f * f; return f3 > 216 / 24389 ? f3 : (116 * f - 16) / (24389 / 27); };

export function linToLab(r, g, b) {
  const x = (M[0][0] * r + M[0][1] * g + M[0][2] * b) / WP[0];
  const y = (M[1][0] * r + M[1][1] * g + M[1][2] * b) / WP[1];
  const z = (M[2][0] * r + M[2][1] * g + M[2][2] * b) / WP[2];
  const fx = fLab(x), fy = fLab(y), fz = fLab(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToLin(L, a, b) {
  const fy = (L + 16) / 116;
  const x = fInv(fy + a / 500) * WP[0], y = fInv(fy) * WP[1], z = fInv(fy - b / 200) * WP[2];
  return [MINV[0][0] * x + MINV[0][1] * y + MINV[0][2] * z,
          MINV[1][0] * x + MINV[1][1] * y + MINV[1][2] * z,
          MINV[2][0] * x + MINV[2][1] * y + MINV[2][2] * z];
}

export const PAL_LIN = PALETTE.map((c) => c.map(srgbToLin));
export const PAL_LAB = PAL_LIN.map((c) => linToLab(...c));

// Separable Gaussian with edge padding, kernel radius int(3 sigma) (as epd_convert.blur)
export function blur(src, w, h, sigma) {
  const r = Math.max(1, Math.floor(3 * sigma));
  const k = [];
  let sum = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-0.5 * (i / sigma) ** 2); k.push(v); sum += v; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float64Array(w * h), out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += k[i + r] * src[Math.min(h - 1, Math.max(0, y + i)) * w + x];
      tmp[y * w + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -r; i <= r; i++) acc += k[i + r] * tmp[y * w + Math.min(w - 1, Math.max(0, x + i))];
      out[y * w + x] = acc;
    }
  }
  return out;
}

// Unsharp mask on 8-bit RGB(A), like PIL's UnsharpMask(radius, percent, threshold)
export function unsharp(rgba, w, h, radius = 1.0, percent = 80, threshold = 1) {
  const out = new Uint8ClampedArray(rgba);
  for (let ch = 0; ch < 3; ch++) {
    const plane = new Float64Array(w * h);
    for (let i = 0; i < w * h; i++) plane[i] = rgba[i * 4 + ch];
    const bl = blur(plane, w, h, radius);
    for (let i = 0; i < w * h; i++) {
      const diff = plane[i] - bl[i];
      if (Math.abs(diff) >= threshold) out[i * 4 + ch] = Math.round(plane[i] + diff * percent / 100);
    }
  }
  return out;
}

function skinWeight(a, b) {
  const hue = Math.atan2(b, a) * 180 / Math.PI, c = Math.hypot(a, b);
  const clip = (v) => Math.min(1, Math.max(0, v));
  return Math.exp(-(((hue - 50) / 22) ** 2)) * clip((c - 3) / 6) * clip((60 - c) / 15);
}

// Soft ellipse over each face box (x, y, w, h) and a per-pixel detail gain (as face_mask)
function faceMask(w, h, faces, grow = 1.4, feather = 0.35) {
  const m = new Float64Array(w * h), gain = new Float64Array(w * h);
  for (const [fx, fy, fw, fh] of faces) {
    const g = Math.min(1.5, Math.max(0.4, 80 / Math.max(fh, 1)));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = Math.hypot((x - fx - fw / 2) / (fw * grow / 2), (y - fy - fh / 2) / (fh * grow / 2));
        const v = Math.min(1, Math.max(0, (1 - d) / feather));
        const i = y * w + x;
        if (v > m[i]) { gain[i] = g; m[i] = v; }
      }
    }
  }
  return [m, gain];
}

// The tone mapping until 2026-11-27 -> Lab planes (as epd_convert.tone): rgba is the photo
// already cropped to w x h
export function tone(rgba, w, h, faces = [], o = {}) {
  const { saturation = 1.3, scurve = 0.6, sharpen = 80, skinLift = 22, skinDesat = 0.65,
          skinHue = 20, faceDetail = 1.0, paperWhite = true } = o;
  const px = sharpen ? unsharp(rgba, w, h, 1.0, sharpen, 1) : rgba;
  const n = w * h;
  const L = new Float64Array(n), A = new Float64Array(n), B = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lab = linToLab(srgbToLin(px[i * 4]), srgbToLin(px[i * 4 + 1]), srgbToLin(px[i * 4 + 2]));
    L[i] = lab[0]; A[i] = lab[1]; B[i] = lab[2];
  }
  const [face, gain] = faceMask(w, h, faces);
  const hasFace = faces.length > 0;
  const Lb = hasFace ? blur(L, w, h, 1.5) : null;
  const lb = PAL_LAB[BLACK][0], lw = PAL_LAB[WHITE][0];
  const [, ba, bb] = PAL_LAB[BLACK], [, wa, wb] = PAL_LAB[WHITE];
  for (let i = 0; i < n; i++) {
    const skin = skinWeight(A[i], B[i]);
    const fs = face[i] * skin;
    let l = L[i] + (hasFace ? face[i] * gain[i] * faceDetail * (L[i] - Lb[i]) : 0) + skinLift * fs;
    const x = Math.min(1, Math.max(0, l / 100));
    const s = x * x * (3 - 2 * x);
    l = 100 * ((1 - scurve) * x + scurve * s);
    const sat = saturation * (1 - skin) + skin * (1 - skinDesat * face[i]);
    const rot = skinHue * Math.PI / 180 * fs;
    const a = A[i], b = B[i];
    A[i] = sat * (a * Math.cos(rot) - b * Math.sin(rot));
    B[i] = sat * (a * Math.sin(rot) + b * Math.cos(rot));
    L[i] = lb + l / 100 * (lw - lb);
    if (paperWhite) {  // neutral greys onto the panel's own black-white axis (see epd_convert.tone)
      const t = Math.min(1, Math.max(0, (L[i] - lb) / (lw - lb)));
      A[i] += ba + t * (wa - ba);
      B[i] += bb + t * (wb - bb);
    }
  }
  return [L, A, B];
}

// ------------------------------------------------------------------ colour fit (2026-11-27)
// The six inks can only make the colours inside their hull in linear light (dot mixes add up
// there), and two photos in three lie mostly outside it. Until now the diffusion was left to
// deal with that: its error piled up, was cut off, and the result was whatever ink was near in
// RGB - magenta came out brick red, skies went to the blue ink's own violet-blue or to grey, and
// the skin handling on faces (lifted 22 L*, turned towards yellow) left faces pale and yellow.
// Measured on 47 photos against the photo itself (CIEDE2000, dots averaged, both relative to
// their own white; tools/colour_error.py): 8.1 before, 6.2 with this fit at the same brightness
// and no face lift. The defaults are brighter than that by the user's choice (see fitTarget):
// 11.1, nearly all of it lightness.
//
// Here the panel is treated as a display whose black is the black ink and whose white is the
// white ink ("adapted": linear RGB divided by the white ink). The photo's colour is kept as it
// is - its hue and saturation in OKLab, measured from the inks' own black-white axis - and then
// fitted into the hull in a table over lightness, chroma and hue: each colour goes to the
// nearest one the inks can make, where lightness counts three times chroma and the hue may lean
// up to 30 degrees towards an ink at a price (a sky is better a little violet than grey).
const OKM1 = [[0.4122214708, 0.5363325363, 0.0514459929],
              [0.2119034982, 0.6806995451, 0.1073969566],
              [0.0883024619, 0.2817188376, 0.6299787005]];
const OKM2 = [[0.2104542553, 0.7936177850, -0.0040720468],
              [1.9779984951, -2.4285922050, 0.4505937099],
              [0.0259040371, 0.7827717662, -0.8086757660]];
const OKM1I = invert3(OKM1), OKM2I = invert3(OKM2);

export function linToOk(r, g, b) {
  const l = Math.cbrt(OKM1[0][0] * r + OKM1[0][1] * g + OKM1[0][2] * b);
  const m = Math.cbrt(OKM1[1][0] * r + OKM1[1][1] * g + OKM1[1][2] * b);
  const s = Math.cbrt(OKM1[2][0] * r + OKM1[2][1] * g + OKM1[2][2] * b);
  return [OKM2[0][0] * l + OKM2[0][1] * m + OKM2[0][2] * s,
          OKM2[1][0] * l + OKM2[1][1] * m + OKM2[1][2] * s,
          OKM2[2][0] * l + OKM2[2][1] * m + OKM2[2][2] * s];
}

export function okToLin(L, a, b) {
  const l = (OKM2I[0][0] * L + OKM2I[0][1] * a + OKM2I[0][2] * b) ** 3;
  const m = (OKM2I[1][0] * L + OKM2I[1][1] * a + OKM2I[1][2] * b) ** 3;
  const s = (OKM2I[2][0] * L + OKM2I[2][1] * a + OKM2I[2][2] * b) ** 3;
  return [OKM1I[0][0] * l + OKM1I[0][1] * m + OKM1I[0][2] * s,
          OKM1I[1][0] * l + OKM1I[1][1] * m + OKM1I[1][2] * s,
          OKM1I[2][0] * l + OKM1I[2][1] * m + OKM1I[2][2] * s];
}

// Table sizes and the fit's weights (as epd_convert.FIT)
const FIT = { NA: 257, NH: 360, NL: 64, GL: 25, GC: 33, GH: 72, CTOP: 0.48,
              wl: 3.0, knee: 0.8, flex: 30.0, wh: 2.0, steps: 9 };
const KL = PAL_LIN[BLACK], WL = PAL_LIN[WHITE];

// The hull's faces as [nx, ny, nz, d]: inside where n . p <= d
function hullFaces() {
  const P = PAL_LIN, faces = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) for (let k = j + 1; k < 6; k++) {
    const u = [0, 1, 2].map((c) => P[j][c] - P[i][c]), v = [0, 1, 2].map((c) => P[k][c] - P[i][c]);
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len = Math.hypot(n[0], n[1], n[2]);
    if (len < 1e-12) continue;
    n = n.map((c) => c / len);
    const d = n[0] * P[i][0] + n[1] * P[i][1] + n[2] * P[i][2];
    let lo = Infinity, hi = -Infinity;
    for (let m = 0; m < 6; m++) {
      if (m === i || m === j || m === k) continue;
      const s = n[0] * P[m][0] + n[1] * P[m][1] + n[2] * P[m][2] - d;
      lo = Math.min(lo, s); hi = Math.max(hi, s);
    }
    if (hi <= 1e-9) faces.push([n[0], n[1], n[2], d]);
    else if (lo >= -1e-9) faces.push([-n[0], -n[1], -n[2], -d]);
  }
  return faces;
}

// The tables, built on first use (about a quarter of a second): the neutral axis by lightness,
// the hull's edge by hue and lightness, and the fit itself. As epd_convert.fit_tables().
let fitT = null;
export function fitTables() {
  if (fitT) return fitT;
  const { NA, NH, NL, GL, GC, GH, CTOP, wl, knee, flex, wh, steps } = FIT;
  const faces = hullFaces();
  const inside = (L, a, b) => {  // adapted OKLab: can the inks make it?
    const p = okToLin(L, a, b);
    const x = p[0] * WL[0], y = p[1] * WL[1], z = p[2] * WL[2];
    for (const f of faces) if (f[0] * x + f[1] * y + f[2] * z > f[3] + 1e-7) return false;
    return true;
  };
  // black ink .. white ink in adapted OKLab, then resampled evenly in lightness
  const N0 = 513, a0 = [];
  for (let i = 0; i < N0; i++) {
    const t = i / (N0 - 1);
    a0.push(linToOk(...[0, 1, 2].map((c) => (KL[c] + t * (WL[c] - KL[c])) / WL[c])));
  }
  const LK = a0[0][0], LW = a0[N0 - 1][0];
  const axA = new Float64Array(NA), axB = new Float64Array(NA);
  for (let i = 0, k = 0; i < NA; i++) {
    const L = LK + (LW - LK) * i / (NA - 1);
    while (k < N0 - 2 && a0[k + 1][0] < L) k++;
    const f = Math.min(1, Math.max(0, (L - a0[k][0]) / (a0[k + 1][0] - a0[k][0])));
    axA[i] = a0[k][1] + f * (a0[k + 1][1] - a0[k][1]);
    axB[i] = a0[k][2] + f * (a0[k + 1][2] - a0[k][2]);
  }
  const axis = (L, out) => {  // the axis's a, b at lightness L (clamped to the inks' range)
    const f = Math.min(NA - 1, Math.max(0, (L - LK) / (LW - LK) * (NA - 1)));
    const i = Math.min(Math.floor(f), NA - 2), t = f - i;
    out[0] = axA[i] + t * (axA[i + 1] - axA[i]);
    out[1] = axB[i] + t * (axB[i + 1] - axB[i]);
  };
  // cmax[hue degree][lightness]: the largest chroma inside the hull. Looked for from the
  // outside in (the hull has small dents in OKLab that would stop a search from the axis).
  const lg = new Float64Array(NL), ab = [0, 0];
  for (let j = 0; j < NL; j++) lg[j] = LK + (LW - LK) * j / (NL - 1);
  const cmax = new Float64Array(NH * NL);
  for (let h = 0; h < NH; h++) {
    const ch = Math.cos(h * Math.PI / 180), sh = Math.sin(h * Math.PI / 180);
    for (let j = 0; j < NL; j++) {
      axis(lg[j], ab);
      let lo = 0;
      for (let s = 50; s > 0; s--) {
        if (inside(lg[j], ab[0] + s * 0.01 * ch, ab[1] + s * 0.01 * sh)) { lo = s * 0.01; break; }
      }
      let hi = lo + 0.01;
      for (let it = 0; it < 10; it++) {
        const mid = (lo + hi) / 2;
        if (inside(lg[j], ab[0] + mid * ch, ab[1] + mid * sh)) lo = mid; else hi = mid;
      }
      cmax[h * NL + j] = lo;
    }
  }
  // the fit: for every lightness, chroma and hue, the nearest colour the inks can make
  const lut = new Float64Array(GL * GC * GH * 3);
  const offs = [], pen = [];
  for (let k = 0; k < steps; k++) {
    const d = steps > 1 ? -flex + 2 * flex * k / (steps - 1) : 0;
    offs.push(d);
    pen.push(wh * (2 * Math.sin(d * Math.PI / 360)) ** 2);
  }
  const cm = new Float64Array(steps * NL);
  for (let hi = 0; hi < GH; hi++) {
    const ht = hi * 360 / GH;
    for (let k = 0; k < steps; k++) {
      const x = ((ht + offs[k]) % 360 + 360) % 360 * NH / 360;
      const i0 = Math.floor(x) % NH, f = x - Math.floor(x), i1 = (i0 + 1) % NH;
      for (let j = 0; j < NL; j++) cm[k * NL + j] = cmax[i0 * NL + j] * (1 - f) + cmax[i1 * NL + j] * f;
    }
    for (let li = 0; li < GL; li++) {
      const Lt = LK + (LW - LK) * li / (GL - 1);
      for (let ci = 0; ci < GC; ci++) {
        const Ct = CTOP * ci / (GC - 1);
        let best = Infinity, bL = Lt, bC = 0, bh = ht;
        for (let k = 0; k < steps; k++) {
          for (let j = 0; j < NL; j++) {
            const m = cm[k * NL + j], x = Ct / (m > 1e-6 ? m : 1e-6);
            const t = (x - knee) / (1 - knee);
            const c = m * (x <= knee ? x : knee + (1 - knee) * t / (1 + t));  // rolled off before the edge
            const dl = lg[j] - Lt, dc = c - Ct;
            const cost = wl * dl * dl + dc * dc + pen[k] * c * Ct;
            if (cost < best) { best = cost; bL = lg[j]; bC = c; bh = ht + offs[k]; }
          }
        }
        axis(bL, ab);
        const o = ((li * GC + ci) * GH + hi) * 3;
        lut[o] = bL;
        lut[o + 1] = ab[0] + bC * Math.cos(bh * Math.PI / 180);
        lut[o + 2] = ab[1] + bC * Math.sin(bh * Math.PI / 180);
      }
    }
  }
  fitT = { LK, LW, axis, cmax, lut };
  return fitT;
}

const labLtoY = (L) => { const f = (L + 16) / 116, f3 = f * f * f; return f3 > 216 / 24389 ? f3 : (116 * f - 16) / (24389 / 27); };

// What the frame should show, as adapted OKLab planes (as epd_convert.fit_target): lightness by
// the tone curve in use since 2026-11 (S-curve, L* into the inks' range; lift 0 would map black
// to the black ink and white to the white ink in a straight line, the photo's own tones), hue
// the photo's own.
// saturation, skinLift and bright are the user's choice on the real panel (2026-11-27), where
// the faithful settings (1.15, 0, 0) read as dark: skin in detected faces is lifted 16 L*, the
// middle tones go up (bright), colours get a third more saturation. That brightness costs most
// of the measured accuracy again - near white the inks have only yellow to give, so a lifted
// face leans yellow - and nothing is desaturated.
// blue and blueDepth are the user's choice of 2026-11-28: with that brightness a turquoise sea
// and an azure sky came out grey. The bluer a colour is in the photo, the more blue ink it gets
// (see in the loop); turning every cyan-to-blue the same blue was rejected.
// auto is the automatic correction (自動補正, the user's pick of 2026-11-28 from a chart of ways
// to retouch a photo for the inks before any dots are placed): levels and a gentle lift from the
// photo's own histogram (autoLevels), and in the dark tones a teal goes to blue.
// The blue lean's weight: from none to full by hue (degrees), full at this chroma
const BLUE_H = [190, 250], BLUE_C = 0.16;
// Automatic correction: the black point may come up to lo, the white point down to hi (of 0..1
// L*), a dark photo's median goes towards mid by a gamma no stronger than gmin - less the more
// of the photo is skin-coloured (skin: from full to none); and darker than the blue ink a teal
// counts as blue from TEAL_H / TEAL_C on, lighter than `light` as always.
const AUTO = { lo: 0.10, hi: 0.70, mid: 0.50, gmin: 0.70, skin: [0.06, 0.14], light: 0.85 };
const TEAL_H = [165, 215], TEAL_C = 0.07;

// [black point, white point, gamma] for a photo's L* / 100 (as epd_convert.auto_levels): its
// darkest half percent to black, its lightest to white, and - where it is dark as a whole - its
// median up towards AUTO.mid. Never darker than the photo. A dark skin is not an underexposure:
// with a face found the middle tones stay, and the lift fades with the share of skin-coloured
// pixels (skin, 0..1), for the faces the detector misses.
export function autoLevels(x, nFaces = 0, skin = 0) {
  const a = Float64Array.from(x).sort();
  const pct = (p) => {  // numpy's percentile: linear between the two nearest
    const f = p / 100 * (a.length - 1), i = Math.floor(f);
    return i + 1 < a.length ? a[i] + (f - i) * (a[i + 1] - a[i]) : a[i];
  };
  const med = pct(50);
  const lo = Math.min(pct(0.5), AUTO.lo), hi = Math.max(pct(99.5), AUTO.hi);
  const medx = Math.min(0.95, Math.max(0.05, (med - lo) / (hi - lo)));
  const u = Math.min(1, Math.max(0, (skin - AUTO.skin[0]) / (AUTO.skin[1] - AUTO.skin[0])));
  const k = nFaces ? 0 : 1 - u * u * (3 - 2 * u);
  const aim = Math.min(0.95, Math.max(0.05, med + k * Math.max(AUTO.mid - med, 0)));
  return [lo, hi, Math.min(1, Math.max(AUTO.gmin, Math.log(aim) / Math.log(medx)))];
}

export function fitTarget(rgba, w, h, faces = [], o = {}) {
  const { saturation = 1.3, scurve = 0.6, sharpen = 80, faceDetail = 1.0, lift = 1.0,
          skinLift = 16, bright = 0.5, blue = 1, blueDepth = 0.6, auto = false,
          skinWarm = 0, skinHue = 0 } = o;
  const { axis, LW } = fitTables();
  const px = sharpen ? unsharp(rgba, w, h, 1.0, sharpen, 1) : rgba;
  const n = w * h;
  const L = new Float64Array(n), A = new Float64Array(n), B = new Float64Array(n);
  let skin = 0;
  for (let i = 0; i < n; i++) {
    const r = srgbToLin(px[i * 4]), g = srgbToLin(px[i * 4 + 1]), b = srgbToLin(px[i * 4 + 2]);
    L[i] = 116 * fLab(M[1][0] * r + M[1][1] * g + M[1][2] * b) - 16;
    if (auto) { const lab = linToLab(r, g, b); skin += skinWeight(lab[1], lab[2]); }
  }
  let lev = null;
  if (auto) {
    const x0 = new Float64Array(n);
    for (let i = 0; i < n; i++) x0[i] = Math.min(1, Math.max(0, L[i] / 100));
    lev = autoLevels(x0, faces.length, skin / n);
  }
  const hasFace = faces.length > 0;
  const [face, gain] = faceMask(w, h, faces);
  const Lb = hasFace ? blur(L, w, h, 1.5) : null;
  const lb = PAL_LAB[BLACK][0], lw = PAL_LAB[WHITE][0];
  const yk = M[1][0] * KL[0] + M[1][1] * KL[1] + M[1][2] * KL[2];
  const ab = [0, 0];
  // the blue ink, for sea and sky (see below)
  const bk = linToOk(PAL_LIN[BLUE][0] / WL[0], PAL_LIN[BLUE][1] / WL[1], PAL_LIN[BLUE][2] / WL[2]).slice();
  axis(bk[0], ab);
  const hb = ((Math.atan2(bk[2] - ab[1], bk[1] - ab[0]) * 180 / Math.PI) % 360 + 360) % 360;
  const step = (x) => { const u = Math.min(1, Math.max(0, x)); return u * u * (3 - 2 * u); };
  for (let i = 0; i < n; i++) {
    const sr = srgbToLin(px[i * 4]), sg = srgbToLin(px[i * 4 + 1]), sb = srgbToLin(px[i * 4 + 2]);
    let l = L[i];
    if (hasFace && face[i] > 0) {
      l += face[i] * gain[i] * faceDetail * (L[i] - Lb[i]);
      if (skinLift) { const lab = linToLab(sr, sg, sb); l += skinLift * face[i] * skinWeight(lab[1], lab[2]); }
    }
    let x = Math.min(1, Math.max(0, l / 100));
    if (lev) x = Math.pow(Math.min(1, Math.max(0, (x - lev[0]) / (lev[1] - lev[0]))), lev[2]);
    let t = (1 - scurve) * x + scurve * x * x * (3 - 2 * x);
    t += bright * t * (1 - t);  // the middle tones up, black and white where they are
    const yt = labLtoY(lb + t * (lw - lb));
    // the photo's colour above the black ink, scaled to that luminance
    const br = sr * (WL[0] - KL[0]), bg = sg * (WL[1] - KL[1]), bb = sb * (WL[2] - KL[2]);
    const yb = M[1][0] * br + M[1][1] * bg + M[1][2] * bb;
    const g = 1 + lift * (Math.min(8, Math.max(0, yb > 1e-6 ? (yt - yk) / yb : 1)) - 1);
    const ok = linToOk((KL[0] + g * br) / WL[0], (KL[1] + g * bg) / WL[1], (KL[2] + g * bb) / WL[2]);
    axis(ok[0], ab);
    let lo = ok[0], da = saturation * (ok[1] - ab[0]), db = saturation * (ok[2] - ab[1]);
    if (blue || blueDepth) {
      // Sea and sky. The inks have nothing between green and blue, and a light blue is mostly
      // white ink, so cyan and azure came out grey. By how blue a colour is (s: its hue and
      // chroma), it leans to the blue ink's hue, and where it is lighter than that ink, a
      // steeper curve takes it down towards the ink's lightness, where the ink has its colour
      // (waves and clouds keep their contrast, white stays white; blues darker than the ink
      // stay as they are). The user's choice on the panel, 2026-11-28 (blue 1, blueDepth 0.6).
      const c = Math.hypot(da, db);
      const hd = ((Math.atan2(db, da) * 180 / Math.PI) % 360 + 360) % 360;
      let h0 = BLUE_H[0], h1 = BLUE_H[1], c0 = BLUE_C;
      if (auto) {
        // Darker than the blue ink, green and black dots cannot show a teal anyway: there it
        // counts as blue much sooner (a lake at dusk prints navy, not grey-green); in the
        // light tones the window stays as chosen.
        const wl = step((lo - bk[0]) / (AUTO.light - bk[0]));
        h0 = TEAL_H[0] + wl * (h0 - TEAL_H[0]);
        h1 = TEAL_H[1] + wl * (h1 - TEAL_H[1]);
        c0 = TEAL_C + wl * (c0 - TEAL_C);
      }
      const s = step((hd - h0) / (h1 - h0)) * (1 - step((hd - hb) / 30)) * Math.min(1, c / c0);
      if (s > 0) {
        const hr = (hd + blue * s * Math.max(hb - hd, 0)) * Math.PI / 180;
        if (lo > bk[0]) {
          const v = Math.min(1, Math.max(0, (lo - bk[0]) / (LW - bk[0])));
          lo = bk[0] + (LW - bk[0]) * Math.pow(v, 1 + s * blueDepth / (1 - blueDepth));
          axis(lo, ab);
        }
        da = c * Math.cos(hr);
        db = c * Math.sin(hr);
      }
    }
    if (skinWarm || skinHue) {
      // Warmer skin (as epd_convert.fit_target): skin-coloured pixels get more colour and lean
      // towards red - the user's pick "W3" of 2026-12-02 for photos (skinWarm 0.4, skinHue 5).
      const lab = linToLab(sr, sg, sb), sk = skinWeight(lab[1], lab[2]);
      if (sk > 0) {
        const c = Math.hypot(da, db) * (1 + skinWarm * sk);
        const hr = Math.atan2(db, da) - skinHue * Math.PI / 180 * sk;
        da = c * Math.cos(hr);
        db = c * Math.sin(hr);
      }
    }
    L[i] = lo;
    A[i] = ab[0] + da;
    B[i] = ab[1] + db;
  }
  return [L, A, B];
}

// Adapted OKLab planes -> linear RGB the inks can make (as epd_convert.fit_gamut)
export function fitGamut(L, A, B) {
  const { GL, GC, GH, CTOP } = FIT;
  const { LK, LW, axis, lut } = fitTables();
  const n = L.length, out = new Float64Array(n * 3), ab = [0, 0];
  for (let i = 0; i < n; i++) {
    const lt = Math.min(LW, Math.max(LK, L[i]));
    axis(lt, ab);
    const da = A[i] - ab[0], db = B[i] - ab[1];
    const fl = (lt - LK) / (LW - LK) * (GL - 1);
    const fc = Math.min(CTOP, Math.hypot(da, db)) / CTOP * (GC - 1);
    const fh = ((Math.atan2(db, da) * 180 / Math.PI) % 360 + 360) % 360 / 360 * GH;
    const l0 = Math.min(Math.floor(fl), GL - 2), c0 = Math.min(Math.floor(fc), GC - 2);
    const h0 = Math.floor(fh) % GH, h1 = (h0 + 1) % GH;
    const tl = fl - l0, tc = fc - c0, th = fh - Math.floor(fh);
    let oL = 0, oa = 0, ob = 0;
    for (let dl = 0; dl < 2; dl++) {
      for (let dc = 0; dc < 2; dc++) {
        const wgt = (dl ? tl : 1 - tl) * (dc ? tc : 1 - tc);
        const p = ((l0 + dl) * GC + c0 + dc) * GH * 3, p0 = p + h0 * 3, p1 = p + h1 * 3;
        oL += wgt * ((1 - th) * lut[p0] + th * lut[p1]);
        oa += wgt * ((1 - th) * lut[p0 + 1] + th * lut[p1 + 1]);
        ob += wgt * ((1 - th) * lut[p0 + 2] + th * lut[p1 + 2]);
      }
    }
    const p = okToLin(oL, oa, ob);
    out[i * 3] = p[0] * WL[0]; out[i * 3 + 1] = p[1] * WL[1]; out[i * 3 + 2] = p[2] * WL[2];
  }
  return out;
}

// Serpentine Floyd-Steinberg in linear light over the six inks (as epd_convert.diffuse)
export function diffuse(lin, w, h) {
  const buf = Float64Array.from(lin);
  const out = new Uint8Array(w * h);
  const pal = PAL_LIN;
  const kern = [[1, 0, 7 / 16], [-1, 1, 3 / 16], [0, 1, 5 / 16], [1, 1, 1 / 16]];
  for (let y = 0; y < h; y++) {
    const rev = y & 1;
    for (let k = 0; k < w; k++) {
      const x = rev ? w - 1 - k : k;
      const i = y * w + x;
      const r = Math.min(Math.max(buf[i * 3], -0.2), 1.2);
      const g = Math.min(Math.max(buf[i * 3 + 1], -0.2), 1.2);
      const b = Math.min(Math.max(buf[i * 3 + 2], -0.2), 1.2);
      let best = 0, bd = 1e18;
      for (let p = 0; p < 6; p++) {
        const d = (r - pal[p][0]) ** 2 + (g - pal[p][1]) ** 2 + (b - pal[p][2]) ** 2;
        if (d < bd) { bd = d; best = p; }
      }
      out[i] = best;
      const er = r - pal[best][0], eg = g - pal[best][1], eb = b - pal[best][2];
      for (const [dx, dy, f] of kern) {
        const nx = rev ? x - dx : x + dx, ny = y + dy;
        if (nx >= 0 && nx < w && ny < h) {
          const j = (ny * w + nx) * 3;
          buf[j] += er * f; buf[j + 1] += eg * f; buf[j + 2] += eb * f;
        }
      }
    }
  }
  return out;
}

// Good Display's own conversion (https://e-paper-display.cn/dithering.html, "E6彩色"), as
// epd_convert.gd_dither: Floyd-Steinberg on plain sRGB numbers over the nominal inks (the first of
// equally near inks wins), left to right on every row, every pixel clamped and rounded as it takes
// on error (the page dithers a canvas's Uint8ClampedArray, and so does this).
const GD_INKS = [[0, 0, 0, 0], [255, 255, 255, 1], [255, 255, 0, 2], [255, 0, 0, 3], [0, 255, 0, 5], [0, 0, 255, 4]];
export function gdDither(rgba, w, h) {
  const px = new Uint8ClampedArray(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    px[i * 3] = rgba[i * 4]; px[i * 3 + 1] = rgba[i * 4 + 1]; px[i * 3 + 2] = rgba[i * 4 + 2];
  }
  const out = new Uint8Array(w * h);
  const spread = (x, y, er, eg, eb, f) => {
    const j = (y * w + x) * 3;
    px[j] = Math.min(Math.max(px[j] + er * f, 0), 255);  // stored rounded, half to even
    px[j + 1] = Math.min(Math.max(px[j + 1] + eg * f, 0), 255);
    px[j + 2] = Math.min(Math.max(px[j + 2] + eb * f, 0), 255);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3, r = px[i], g = px[i + 1], b = px[i + 2];
      let best = GD_INKS[0], bd = Infinity;
      for (const ink of GD_INKS) {
        const d = (r - ink[0]) ** 2 + (g - ink[1]) ** 2 + (b - ink[2]) ** 2;
        if (d < bd) { bd = d; best = ink; }
      }
      out[y * w + x] = best[3];
      const er = r - best[0], eg = g - best[1], eb = b - best[2];
      if (x + 1 < w) spread(x + 1, y, er, eg, eb, 7 / 16);
      if (x > 0 && y + 1 < h) spread(x - 1, y + 1, er, eg, eb, 3 / 16);
      if (y + 1 < h) spread(x, y + 1, er, eg, eb, 5 / 16);
      if (x + 1 < w && y + 1 < h) spread(x + 1, y + 1, er, eg, eb, 1 / 16);
    }
  }
  return out;
}

// Whole pipeline: cropped portrait RGBA (480 x 800) + face boxes -> palette indices
export function convert(rgba, w, h, faces = [], o = {}) {
  return convertFit(rgba, w, h, faces, o);
}

export function convertFit(rgba, w, h, faces = [], o = {}) {
  const [L, A, B] = fitTarget(rgba, w, h, faces, o);
  return diffuse(fitGamut(L, A, B), w, h);
}

// The pipeline until 2026-11-27

export function convertMeasured(rgba, w, h, faces = []) {
  const [L, A, B] = tone(rgba, w, h, faces);
  const lin = new Float64Array(w * h * 3);
  for (let i = 0; i < w * h; i++) lin.set(labToLin(L[i], A[i], B[i]), i * 3);
  return diffuse(lin, w, h);
}

// The two picture shapes the frame takes: portrait 480 x 800 (the frame's usual hang) and
// landscape 800 x 480 (the frame turned 90 degrees anticlockwise, which is the panel's own scan
// order). Anything else used to read past the array and pack undefined as black, so refuse it.
function checkShape(w, h) {
  const land = w === PANEL_W && h === PANEL_H;
  if (!land && !(w === PANEL_H && h === PANEL_W)) throw new Error(`frame must be 480x800 or 800x480, not ${w}x${h}`);
  return land;
}

// Palette indices (row-major, w x h) -> 192000 panel bytes, high nibble first. The panel scans
// 800 x 480: landscape pictures go as they are, portrait ones are turned counter-clockwise
// (as epd_convert.pack_native).
export function pack(idx, w, h) {
  const land = checkShape(w, h);
  if (idx.length !== w * h) throw new Error(`pack: ${idx.length} indices for ${w}x${h}`);
  const out = new Uint8Array(PANEL_W * PANEL_H / 2);
  let o = 0;
  if (land) {
    for (let i = 0; i < idx.length; i += 2) out[o++] = (CODES[idx[i]] << 4) | CODES[idx[i + 1]];
    return out;
  }
  for (let r = 0; r < PANEL_H; r++) {
    for (let c = 0; c < PANEL_W; c += 2) {
      const p0 = idx[c * w + (w - 1 - r)], p1 = idx[(c + 1) * w + (w - 1 - r)];
      out[o++] = (CODES[p0] << 4) | CODES[p1];
    }
  }
  return out;
}

// 192000 panel bytes -> palette indices, the inverse of pack, for showing what is on the panel.
// Portrait (w = 480, h = 800) by default; pass (bytes, 800, 480) for a landscape frame.
export function unpack(bytes, w = PANEL_H, h = PANEL_W) {
  const land = checkShape(w, h);
  if (bytes.length !== PANEL_W * PANEL_H / 2) throw new Error(`unpack: ${bytes.length} bytes, not ${PANEL_W * PANEL_H / 2}`);
  const idx = new Uint8Array(w * h), inv = new Uint8Array(16);
  CODES.forEach((c, i) => { inv[c] = i; });
  if (land) {
    for (let o = 0; o < bytes.length; o++) { idx[2 * o] = inv[bytes[o] >> 4]; idx[2 * o + 1] = inv[bytes[o] & 15]; }
    return idx;
  }
  let o = 0;
  for (let r = 0; r < PANEL_H; r++) {
    for (let c = 0; c < PANEL_W; c += 2) {
      const b = bytes[o++];
      idx[c * w + (w - 1 - r)] = inv[b >> 4];
      idx[(c + 1) * w + (w - 1 - r)] = inv[b & 15];
    }
  }
  return idx;
}

// Palette indices -> RGBA showing the measured panel colours
export function preview(idx) {
  const out = new Uint8ClampedArray(idx.length * 4);
  for (let i = 0; i < idx.length; i++) {
    const c = PALETTE[idx[i]];
    out[i * 4] = c[0]; out[i * 4 + 1] = c[1]; out[i * 4 + 2] = c[2]; out[i * 4 + 3] = 255;
  }
  return out;
}
