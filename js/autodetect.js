import { RangeSetting } from './rangesetting.js';
import { oklabToRgb, rgbToColor } from './calcs.js';
import { ImageGradient } from './imagegradient.js';
import { calcform_cmx_applyState, calcform_cmx_current, calcform_cmx_getState, calcform_cmx_setEnds, calcform_cmx_syncState, hideTooltip, imagePicker } from './spectrumstep.js';
/**
 * Auto detection of the image popup: finds two colors of the loaded picture.
 *
 * - settings (global autoDetect): detection mode and its parameters, one set for both views of the image popup.
 *   Part of calcform_cmx_getState(), so they go to localStorage, named presets, JSON export and, compressed to the
 *   values that differ from the defaults, the URL search param "ad" (autoDetectEncode() / autoDetectDecode()).
 * - AutoDetect: the analysis. The picture is scaled down once to the analysis size (canvas drawImage with
 *   smoothing averages neighbouring pixels), optionally box blurred, and converted to OKLab / OKLCH. This is cached
 *   per image, analysis size and smoothing, so a slider change only redoes the clustering step.
 *     Vivid     the two strongest hue bins of the colorful pixels, weighted with C^weight
 *     Dominant  the existing automatic values of the image gradient (percentiles, hue seam, main color axis)
 *     Contrast  the colors at a dark and a bright percentile of the lightness
 *   Vivid and Contrast fall back to Dominant (with a note) when they find nothing usable
 * - AutoPopup: the settings popup in the upper left corner of the image area, opened by the Auto buttons of
 *   both views. Live preview while it is open; OK keeps, Cancel / Esc / a click outside restores.
 *
 * Pick view: the detected colors become Color 1 / Color 2, markers 1 / 2 at a representative pixel.
 * Gradient view: they are the automatic Start / End of the current mode, markers S / E at the representative pixel.
 *
 * Uses from imagegradient.js: ImageGradient.oklab(), ImageGradient.makeParams(), ImageGradient.tOf(), wOf(), mod();
 * from calcs.js: oklabToRgb(), rgbToColor(); from rangesetting.js: RangeSetting; from spectrumstep.js:
 * calcform_cmx_getState(), calcform_cmx_applyState(), calcform_cmx_setEnds(), calcform_cmx_current(),
 * calcform_cmx_syncState(), hideTooltip().
 */

/* ───────────────────────── settings ───────────────────────── */

const AD_MODES = {
	vivid: { label: 'Vivid', url: 'v', desc: 'Finds the colorful areas: greys, near-black and near-white are ignored, the two strongest hues win' },
	dominant: { label: 'Dominant', url: 'd', desc: 'Follows what covers the most pixels; in mostly grey pictures this is often black and white' },
	contrast: { label: 'Contrast', url: 'c', desc: 'Takes the darkest and the brightest colors of the picture' }
};
/** every parameter: key, short URL key (unique over all groups), range, step, default, display, help.
 *  In the URL a value is written as value / step, an integer */
const AD_PARAMS = {
	vivid: [
		{ k: 'minC', u: 'c', label: 'Min. chroma', min: 0, max: 0.15, step: 0.01, def: 0.04, fmt: v => v.toFixed(2), help: 'Pixels less colorful than this are ignored (greys)' },
		{ k: 'darkL', u: 'd', label: 'Ignore dark below L', min: 0, max: 0.3, step: 0.01, def: 0.12, fmt: v => v.toFixed(2), help: 'Ignores near-black pixels' },
		{ k: 'brightL', u: 'l', label: 'Ignore bright above L', min: 0.7, max: 1, step: 0.01, def: 0.95, fmt: v => v.toFixed(2), help: 'Ignores near-white pixels' },
		{ k: 'weight', u: 'w', label: 'Chroma weight', min: 0, max: 4, step: 0.1, def: 2, fmt: v => v.toFixed(1), help: 'How much more colorful pixels count (0 = all equal)' },
		{ k: 'bin', u: 'h', label: 'Hue bin width', min: 5, max: 30, step: 1, def: 10, fmt: v => v + '°', help: 'How finely hues are grouped' },
		{ k: 'hueDist', u: 'g', label: 'Min. hue distance', min: 0, max: 180, step: 5, def: 30, fmt: v => v + '°', help: 'Keeps Start and End from being two shades of one color' },
		{ k: 'fallback', u: 'f', label: 'Fallback below', min: 0, max: 10, step: 0.5, def: 1, fmt: v => v + ' %', help: 'If too few colorful pixels remain, use Dominant' }
	],
	dominant: [
		{ k: 'lo', u: 'p', label: 'Start percentile', min: 0, max: 20, step: 1, def: 2, fmt: v => v + ' %', help: 'Start lies at this share of the pixels (darkest, first hue or one end of the main color axis)' },
		{ k: 'hi', u: 'q', label: 'End percentile', min: 80, max: 100, step: 1, def: 98, fmt: v => v + ' %', help: 'End lies at this share of the pixels' },
		{ k: 'hueC', u: 'k', label: 'Min. chroma in Hue', min: 0, max: 0.15, step: 0.01, def: 0.03, fmt: v => v.toFixed(2), help: 'In the Hue mode only pixels more colorful than this count' },
		{ k: 'minDist', u: 'e', label: 'Min. color distance', min: 0, max: 0.5, step: 0.01, def: 0.1, fmt: v => v.toFixed(2), help: 'Start and End closer than this (OKLab ΔE) are rejected as nearly identical' }
	],
	contrast: [
		{ k: 'dark', u: 'x', label: 'Dark percentile', min: 0, max: 20, step: 1, def: 2, fmt: v => v + ' %', help: 'The dark color: pixels at this share of the lightness' },
		{ k: 'bright', u: 'y', label: 'Bright percentile', min: 80, max: 100, step: 1, def: 98, fmt: v => v + ' %', help: 'The bright color: pixels at this share of the lightness' },
		{ k: 'neutrals', u: 'n', label: 'Ignore neutrals', bool: true, def: false, help: 'Only pixels with a chroma of at least 0.04 count' }
	],
	shared: [
		{ k: 'size', u: 'z', label: 'Analysis size', min: 128, max: 1024, step: 64, def: 512, fmt: v => v + ' px', help: 'The picture is scaled down to this long side first; this averages neighbouring pixels and suppresses noise' },
		{ k: 'smooth', u: 'b', label: 'Smoothing', min: 0, max: 4, step: 1, def: 0, fmt: v => v + ' px', help: 'Extra box blur on the scaled-down picture' },
		{ k: 'alpha', u: 'a', label: 'Alpha threshold', min: 0, max: 255, step: 1, def: 128, fmt: v => String(v), help: 'More transparent pixels are skipped' }
	]
};
const AD_NEUTRAL_C = 0.04;   // Contrast, Ignore neutrals: the Min. chroma of Vivid's default

function autoDetectDefaults() {
	const s = { mode: 'vivid' };
	Object.keys(AD_PARAMS).forEach(g => { s[g] = {}; AD_PARAMS[g].forEach(p => { s[g][p.k] = p.def; }); });
	return s;
}
var autoDetect = autoDetectDefaults();

/** a value on the grid of its parameter */
function autoDetectValue(p, v) {
	if (p.bool) return v === true || v === 1 || v === '1';
	const n = Number(v);
	if (!isFinite(n)) return p.def;
	const q = Math.round(Math.min(p.max, Math.max(p.min, n)) / p.step);
	return +(q * p.step).toFixed(6);
}
/** settings from any object (state, preset, JSON): every value checked, unknown or broken ones take the default */
function autoDetectClean(data) {
	const s = autoDetectDefaults();
	if (!data || typeof data !== 'object') return s;
	if (AD_MODES[data.mode]) s.mode = data.mode;
	Object.keys(AD_PARAMS).forEach(g => {
		const src = data[g];
		if (!src || typeof src !== 'object') return;
		AD_PARAMS[g].forEach(p => { if (src[p.k] !== undefined) s[g][p.k] = autoDetectValue(p, src[p.k]); });
	});
	return s;
}
export function autoDetectCopy(s = autoDetect) { return JSON.parse(JSON.stringify(s)); }
function autoDetectIsDefault(g, p, s = autoDetect) { return s[g][p.k] === p.def; }

/** URL param "ad": mode letter, then key + value / step of every value that differs from its default,
 *  joined with "." (f.e. "d.e20" = Dominant, Min. color distance 0.20); empty while everything is default */
export function autoDetectEncode(s) {
	s = autoDetectClean(s);
	const parts = [];
	Object.keys(AD_PARAMS).forEach(g => AD_PARAMS[g].forEach(p => {
		if (autoDetectIsDefault(g, p, s)) return;
		parts.push(p.u + (p.bool ? (s[g][p.k] ? 1 : 0) : Math.round(s[g][p.k] / p.step)));
	}));
	if (s.mode === 'vivid' && !parts.length) return '';
	return [AD_MODES[s.mode].url].concat(parts).join('.');
}
export function autoDetectDecode(str) {
	const s = autoDetectDefaults();
	const parts = String(str || '').split('.');
	const mode = Object.keys(AD_MODES).find(m => AD_MODES[m].url === parts[0]);
	if (!mode) return s;
	s.mode = mode;
	parts.slice(1).forEach(t => {
		const m = /^([a-z])(\d{1,5})$/.exec(t);
		if (!m) return;
		Object.keys(AD_PARAMS).forEach(g => AD_PARAMS[g].forEach(p => {
			if (p.u === m[1]) s[g][p.k] = autoDetectValue(p, p.bool ? m[2] : Number(m[2]) * p.step);
		}));
	});
	return s;
}
/** from state, preset or JSON: take over and let the image popup find its colors again */
export function autoDetectSet(data) {
	autoDetect = autoDetectClean(data);
	if (typeof imagePicker !== 'undefined' && imagePicker && imagePicker.ready) imagePicker.autoSettingsChanged();
}

/* ───────────────────────── analysis ───────────────────────── */

export class AutoDetect {
	constructor(picker) {
		this.ip = picker;
		this.data = null;     // analysis of the shown image
		this.bmp = null;      // the bitmap and the key (size, smoothing) the analysis belongs to
		this.key = '';
		this.seamKey = '';
		this.seamVal = null;
		this.C_HUE = 0.03;    // the hue seam is found on pixels above this chroma (ImageGradient.C_COLOR)
	}

	release() { this.data = this.bmp = null; this.key = this.seamKey = ''; this.seamVal = null; }

	/** the picture scaled down to the analysis size, in OKLab and OKLCH; cached per image, size and smoothing */
	analysis() {
		const ip = this.ip;
		if (!ip.bitmap) return null;
		const sh = autoDetect.shared, key = sh.size + '|' + sh.smooth;
		if (this.data && this.bmp === ip.bitmap && this.key === key) return this.data;
		const k = Math.min(1, sh.size / Math.max(ip.w, ip.h));
		const w = Math.max(1, Math.round(ip.w * k)), h = Math.max(1, Math.round(ip.h * k));
		const c = document.createElement('canvas');
		c.width = w; c.height = h;
		const x = c.getContext('2d', { willReadFrequently: true });
		x.imageSmoothingEnabled = true;
		x.imageSmoothingQuality = 'high';
		x.drawImage(ip.bitmap, 0, 0, w, h);
		const d = x.getImageData(0, 0, w, h).data;
		c.width = c.height = 0;
		if (sh.smooth > 0) AutoDetect.boxBlur(d, w, h, sh.smooth);
		const n = w * h;
		const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n), C = new Float32Array(n), H = new Float32Array(n);
		const alpha = new Uint8Array(n), lab = [0, 0, 0];
		for (let i = 0, o = 0; i < n; i++, o += 4) {
			ImageGradient.oklab(d[o], d[o + 1], d[o + 2], lab);
			L[i] = lab[0]; A[i] = lab[1]; B[i] = lab[2];
			C[i] = Math.hypot(lab[1], lab[2]);
			H[i] = ImageGradient.mod(Math.atan2(lab[2], lab[1]));
			alpha[i] = d[o + 3];
		}
		this.data = { w, h, n, sx: ip.w / w, sy: ip.h / h, L, A, B, C, H, alpha };
		this.bmp = ip.bitmap;
		this.key = key;
		this.seamKey = '';
		return this.data;
	}

	/** separable box blur of RGBA bytes, radius r, edges clamped */
	static boxBlur(d, w, h, r) {
		const tmp = new Float32Array(d.length);
		const pass = (src, dst, len, lines, step, lineStep) => {
			for (let ln = 0; ln < lines; ln++) {
				const base = ln * lineStep;
				for (let ch = 0; ch < 4; ch++) {
					for (let i = 0; i < len; i++) {
						let s = 0;
						for (let j = -r; j <= r; j++) {
							const q = Math.min(len - 1, Math.max(0, i + j));
							s += src[base + q * step + ch];
						}
						dst[base + i * step + ch] = s / (2 * r + 1);
					}
				}
			}
		};
		pass(d, tmp, w, h, 4, w * 4);   // rows
		pass(tmp, d, h, w, w * 4, 4);   // columns (Uint8ClampedArray rounds)
	}

	/** indices of the pixels at or above the alpha threshold */
	opaque(d) {
		const thr = autoDetect.shared.alpha, out = new Int32Array(d.n);
		let m = 0;
		for (let i = 0; i < d.n; i++) if (d.alpha[i] >= thr && d.alpha[i] > 0) out[m++] = i;
		return out.subarray(0, m);
	}

	/** hue angle in the widest gap of the image hues (radians), or null: the hue arcs never cross it */
	seam() {
		const d = this.analysis();
		if (!d) return null;
		const key = this.key + '|' + autoDetect.shared.alpha;
		if (this.seamKey === key) return this.seamVal;
		const idx = this.opaque(d), bins = new Float64Array(72);
		let total = 0, cnt = 0;
		for (const i of idx) {
			if (d.C[i] <= this.C_HUE) continue;
			bins[Math.min(71, Math.floor(d.H[i] / (2 * Math.PI) * 72))] += d.C[i];
			total += d.C[i]; cnt++;
		}
		let seam = null;
		if (cnt && cnt >= 0.01 * idx.length && total > 0) {
			const thr = 0.005 * total;
			let first = -1;
			for (let i = 0; i < 72; i++) if (bins[i] >= thr) { first = i; break; }
			let bestLen = 0, bestStart = 0, runLen = 0, runStart = 0;
			for (let j = 1; j <= 72; j++) {   // circular scan, starting after a full bin
				const i = (first + j) % 72;
				if (bins[i] < thr) {
					if (!runLen) runStart = i;
					runLen++;
					if (runLen > bestLen) { bestLen = runLen; bestStart = runStart; }
				} else runLen = 0;
			}
			if (bestLen) seam = ((bestStart + bestLen / 2) / 72) * 2 * Math.PI;
			else {   // no empty bin: the weakest one
				let min = 0;
				for (let i = 1; i < 72; i++) if (bins[i] < bins[min]) min = i;
				seam = ((min + 0.5) / 72) * 2 * Math.PI;
			}
		}
		this.seamKey = key;
		this.seamVal = seam;
		return seam;
	}

	/** two colors of the picture with the current settings.
	 *  target: 'pick' (Color 1 / Color 2) or a mode of the image gradient ('brightness' | 'hue' | 'colors').
	 *  → { ok, start, end, note, used, ignored }: start / end { lab, x, y, v } with v the value of the gradient mode
	 *  (not for 'pick'), x / y the representative pixel in image coordinates; ignored: 1 per analysis pixel that
	 *  the mode left out (for the dimming while the popup is open) */
	detect(target) {
		const d = this.analysis();
		if (!d) return { ok: false, note: '' };
		const gmode = target === 'pick' ? this.ip.gradient.mode : target;
		const idx = this.opaque(d);
		if (!idx.length) return { ok: false, note: 'The picture is transparent', used: autoDetect.mode, ignored: null };
		let res = null, note = '';
		// Vivid and Contrast without a usable result (too few colorful pixels, no second hue, nothing for this
		// gradient mode): Dominant, with a note
		if (autoDetect.mode !== 'dominant') {
			res = autoDetect.mode === 'vivid' ? this.vivid(d, idx) : this.contrast(d, idx);
			if (res.ok && target !== 'pick') res = this.toMode(d, idx, gmode, res);
			if (!res.ok) { note = res.note + ': Dominant used'; res = null; }
		}
		if (!res) res = this.dominant(d, idx, gmode);
		if (note) res.note = res.ok ? note : note + '. ' + res.note;
		if (res.ok) ['start', 'end'].forEach(e => Object.assign(res[e], this.nearest(d, idx, res[e].lab)));
		return res;
	}

	/** Vivid: colorful pixels, weighted with C^weight, the strongest hue bin and the strongest one far enough away */
	vivid(d, idx) {
		const P = autoDetect.vivid;
		const ignored = new Uint8Array(d.n).fill(1);
		const nb = Math.max(1, Math.round(360 / P.bin));
		const W = new Float64Array(nb), SL = new Float64Array(nb), SA = new Float64Array(nb), SB = new Float64Array(nb);
		let kept = 0;
		for (const i of idx) {
			const C = d.C[i], L = d.L[i];
			if (C < P.minC || L < P.darkL || L > P.brightL) continue;
			ignored[i] = 0; kept++;
			const w = P.weight ? Math.pow(C, P.weight) : 1;
			const b = Math.min(nb - 1, Math.floor(d.H[i] / (2 * Math.PI) * nb));
			W[b] += w; SL[b] += w * L; SA[b] += w * d.A[i]; SB[b] += w * d.B[i];
		}
		const share = 100 * kept / idx.length;
		if (!kept || share < P.fallback) return { ok: false, note: 'Only ' + share.toFixed(1) + ' % colorful pixels', ignored };
		let first = 0;
		for (let b = 1; b < nb; b++) if (W[b] > W[first]) first = b;
		let second = -1;
		for (let b = 0; b < nb; b++) {
			if (b === first || !(W[b] > 0)) continue;
			const k = Math.abs(b - first), dist = Math.min(k, nb - k) * 360 / nb;
			if (dist >= P.hueDist && (second < 0 || W[b] > W[second])) second = b;
		}
		if (second < 0) return { ok: false, note: 'No second hue ' + P.hueDist + '° away', ignored };
		const col = b => ({ lab: [SL[b] / W[b], SA[b] / W[b], SB[b] / W[b]] });
		return { ok: true, start: col(first), end: col(second), ignored };
	}

	/** Contrast: the colors at a dark and a bright percentile of the lightness (average of 1 % of the pixels
	 *  around each), optionally only colorful pixels */
	contrast(d, idx) {
		const P = autoDetect.contrast;
		const ignored = new Uint8Array(d.n).fill(1);
		const use = P.neutrals ? idx.filter(i => d.C[i] >= AD_NEUTRAL_C) : Int32Array.from(idx);
		if (use.length < 2) return { ok: false, note: 'No colorful pixels', ignored };
		use.sort((a, b) => d.L[a] - d.L[b]);
		const m = use.length, win = Math.max(1, Math.round(0.005 * m));
		const band = q => {
			const c = Math.round(q / 100 * (m - 1));
			const r0 = Math.max(0, c - win), r1 = Math.min(m - 1, c + win);
			const s = [0, 0, 0];
			for (let r = r0; r <= r1; r++) {
				const i = use[r];
				s[0] += d.L[i]; s[1] += d.A[i]; s[2] += d.B[i];
				ignored[i] = 0;
			}
			const k = r1 - r0 + 1;
			return { lab: [s[0] / k, s[1] / k, s[2] / k] };
		};
		const start = band(P.dark), end = band(P.bright);
		if (AutoDetect.dE(start.lab, end.lab) < 0.02) return { ok: false, note: 'No contrast in the picture', ignored };
		return { ok: true, start, end, ignored };
	}

	/** Dominant: the automatic values of the image gradient as before (percentiles of L, the weighted hues
	 *  around the seam, the main axis of the a/b cloud); the colors are the averages of the pixels at each end */
	dominant(d, idx, gmode) {
		const P = autoDetect.dominant, g = this.ip.gradient;
		const q0 = P.lo / 100, q1 = P.hi / 100;
		const ignored = new Uint8Array(d.n).fill(1);
		for (const i of idx) ignored[i] = gmode === 'hue' && d.C[i] <= P.hueC ? 1 : 0;
		const fail = note => ({ ok: false, note, ignored, used: 'dominant' });
		const noRange = fail('No range found for ' + g.MODES[gmode]);
		const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1) + 0.5)))];
		const n = idx.length;
		let s, e;
		if (gmode === 'brightness') {
			const sorted = Float64Array.from(idx, i => d.L[i]).sort();
			s = pct(sorted, q0); e = pct(sorted, q1);
		} else if (gmode === 'hue') {
			const seam = this.seam();
			const hs = [], ws = [];
			let total = 0;
			for (const i of idx) {
				if (d.C[i] <= P.hueC) continue;
				hs.push(ImageGradient.mod(d.H[i] - (seam || 0))); ws.push(d.C[i]); total += d.C[i];
			}
			if (hs.length < 0.01 * n || !(total > 0)) return noRange;
			const order = hs.map((h, i) => i).sort((a, b) => hs[a] - hs[b]);
			const wpct = q => {
				const target = q * total;
				let acc = 0;
				for (const i of order) { acc += ws[i]; if (acc >= target) return hs[i]; }
				return hs[order[order.length - 1]];
			};
			s = ImageGradient.mod((seam || 0) + wpct(q0)); e = ImageGradient.mod((seam || 0) + wpct(q1));
		} else {
			let ma = 0, mb = 0;
			for (const i of idx) { ma += d.A[i]; mb += d.B[i]; }
			ma /= n; mb /= n;
			let va = 0, vb = 0, cab = 0;
			for (const i of idx) {
				const da = d.A[i] - ma, db = d.B[i] - mb;
				va += da * da; vb += db * db; cab += da * db;
			}
			const th = 0.5 * Math.atan2(2 * cab, va - vb), ca = Math.cos(th), sb = Math.sin(th);
			const proj = Float64Array.from(idx, i => (d.A[i] - ma) * ca + (d.B[i] - mb) * sb).sort();
			const p0 = pct(proj, q0), p1 = pct(proj, q1);
			s = [ma + p0 * ca, mb + p0 * sb]; e = [ma + p1 * ca, mb + p1 * sb];
			if (Math.hypot(e[0], e[1]) < Math.hypot(s[0], s[1])) [s, e] = [e, s];   // Start: the smaller chroma
		}
		if (g.tooSimilar(gmode, s, e)) return noRange;
		const p = ImageGradient.makeParams(gmode, s, e, this.seam(), gmode === 'hue');
		// the colors at the ends: average of the pixels with t ≤ 0.1 / t ≥ 0.9 (as the Image colors button)
		const acc = [new Float64Array(4), new Float64Array(4)];
		for (const i of idx) {
			const t = ImageGradient.tOf(p, d.L[i], d.A[i], d.B[i]);
			const k = t <= 0.1 ? acc[0] : t >= 0.9 ? acc[1] : null;
			if (!k) continue;
			const w = ImageGradient.wOf(p, d.A[i], d.B[i]);
			k[0] += w; k[1] += w * d.L[i]; k[2] += w * d.A[i]; k[3] += w * d.B[i];
		}
		if (!(acc[0][0] > 0 && acc[1][0] > 0)) return noRange;
		const col = (k, v) => ({ lab: [k[1] / k[0], k[2] / k[0], k[3] / k[0]], v });
		const start = col(acc[0], s), end = col(acc[1], e);
		if (AutoDetect.dE(start.lab, end.lab) < P.minDist) return fail('Start and End are nearly the same color (ΔE ' + AutoDetect.dE(start.lab, end.lab).toFixed(2) + ')');
		return { ok: true, start, end, ignored, used: 'dominant' };
	}

	/** two colors → Start / End of a gradient mode: their L, hue or a/b, in the order of the mode
	 *  (Brightness dark first, Hue rising from the seam, Colors the smaller chroma first) */
	toMode(d, idx, gmode, res) {
		const g = this.ip.gradient;
		let a = res.start, b = res.end;
		const C = c => Math.hypot(c.lab[1], c.lab[2]);
		if (gmode === 'brightness') {
			a.v = a.lab[0]; b.v = b.lab[0];
			if (b.v < a.v) [a, b] = [b, a];
		} else if (gmode === 'hue') {
			if (C(a) < g.C_COLOR || C(b) < g.C_COLOR) return { ok: false, note: 'No colors for Hue', ignored: res.ignored };
			const seam = this.seam() || 0;
			a.v = Math.atan2(a.lab[2], a.lab[1]); b.v = Math.atan2(b.lab[2], b.lab[1]);
			if (ImageGradient.mod(b.v - seam) < ImageGradient.mod(a.v - seam)) [a, b] = [b, a];
		} else {
			a.v = [a.lab[1], a.lab[2]]; b.v = [b.lab[1], b.lab[2]];
			if (C(b) < C(a)) [a, b] = [b, a];
		}
		if (g.tooSimilar(gmode, a.v, b.v)) return { ok: false, note: 'Too similar for ' + g.MODES[gmode], ignored: res.ignored };
		return { ok: true, start: a, end: b, ignored: res.ignored };
	}

	/** the representative pixel of a color: the analysis pixel nearest to it, in image coordinates;
	 *  px: its own OKLab color (what the marker points at, shown in the Start / End buttons) */
	nearest(d, idx, lab) {
		let best = idx[0], bd = Infinity;
		for (const i of idx) {
			const dl = d.L[i] - lab[0], da = d.A[i] - lab[1], db = d.B[i] - lab[2];
			const dd = dl * dl + da * da + db * db;
			if (dd < bd) { bd = dd; best = i; }
		}
		const ax = best % d.w, ay = (best / d.w) | 0;
		const ip = this.ip;
		return {
			x: Math.min(ip.w - 1, Math.max(0, Math.floor((ax + 0.5) * d.sx))),
			y: Math.min(ip.h - 1, Math.max(0, Math.floor((ay + 0.5) * d.sy))),
			px: [d.L[best], d.A[best], d.B[best]]
		};
	}

	static dE(p, q) { return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); }
	static hex(lab) { return '#' + rgbToColor(oklabToRgb(lab[0], lab[1], lab[2])); }
}

/* ───────────────────────── popup ───────────────────────── */

export class AutoPopup {
	constructor(picker) {
		this.ip = picker;
		this.isOpen = false;
		this.view = 'pick';
		this.before = null;     // colors / Start and End and settings at the opening (Cancel)
		this.timer = 0;
		this.rows = {};         // group.key → { p, group, row, help, dot, input, rs }
		this.DEBOUNCE = 120;
	}

	init() {
		const $ = id => document.getElementById(id);
		this.el = $('ad-pop');
		if (!this.el) return;
		this.modeSel = $('ad-mode');
		this.desc = $('ad-desc');
		this.grid = $('ad-params');
		this.note = $('ad-note');
		this.mask = $('ad-mask');
		this.openers = [$('img-auto'), $('igr-auto')].filter(Boolean);
		Object.keys(AD_MODES).forEach(m => this.modeSel.add(new Option(AD_MODES[m].label, m)));
		this.modeSel.addEventListener('change', () => {
			autoDetect.mode = this.modeSel.value;
			this.sync();
			this.changed();
		});
		['vivid', 'dominant', 'contrast', 'shared'].forEach(g => {
			if (g === 'shared') {
				const h = document.createElement('div');
				h.className = 'ad-sub';
				h.textContent = 'Analysis (all modes)';
				this.grid.append(h);
			}
			AD_PARAMS[g].forEach(p => this.buildRow(g, p));
		});
		$('ad-reset').addEventListener('click', () => {
			AD_PARAMS[autoDetect.mode].forEach(p => { autoDetect[autoDetect.mode][p.k] = p.def; });
			this.sync();
			this.changed();
		});
		$('ad-cancel').addEventListener('click', () => this.cancel());
		$('ad-ok').addEventListener('click', () => this.ok());
		// inside the stage: the popup takes its own pointer and wheel input (no pick, pan or zoom)
		['pointerdown', 'pointermove', 'pointerup', 'wheel', 'contextmenu', 'dblclick'].forEach(t =>
			this.el.addEventListener(t, e => e.stopPropagation(), { passive: true }));
		// a click outside the popup cancels; on the image it does nothing else
		document.addEventListener('pointerdown', e => {
			if (!this.isOpen || this.el.contains(e.target) || this.openers.some(b => b.contains(e.target))) return;
			if (this.ip.stage.contains(e.target)) e.stopPropagation();
			this.cancel(false);
		}, true);
		this.openers.forEach(b => b.addEventListener('click', () => this.toggle(b)));
		this.ready = true;
	}

	buildRow(g, p) {
		const id = 'ad-' + g + '-' + p.k;
		const label = document.createElement('label');
		label.htmlFor = id;
		label.textContent = p.label;
		const dot = document.createElement('span');
		dot.className = 'ad-dot';
		dot.title = 'Differs from the default';
		label.append(dot);
		const ctl = document.createElement('div');
		const input = document.createElement('input');
		input.id = id;
		let rs = null;
		if (p.bool) {
			ctl.className = 'opt-ctl';
			input.type = 'checkbox';
			input.addEventListener('change', () => { autoDetect[g][p.k] = input.checked; this.changed(); });
			ctl.append(input);
		} else {
			ctl.className = 'opt-ctl range-setting';
			input.type = 'range';
			input.min = p.min; input.max = p.max; input.step = p.step; input.value = p.def;
			const out = document.createElement('output');
			out.id = id + '-value';
			out.htmlFor = id;
			ctl.append(input, out);
		}
		const help = document.createElement('small');
		help.className = 'ad-help';
		help.textContent = p.help;
		this.grid.append(label, ctl, help);
		if (!p.bool) rs = new RangeSetting(id, () => { autoDetect[g][p.k] = autoDetectValue(p, rs.get()); this.changed(); }, undefined, p.fmt);
		[label, ctl, help].forEach(el => { el.dataset.adGroup = g; });
		this.rows[g + '.' + p.k] = { p, g, els: [label, ctl, help], dot, input, rs };
	}

	/** controls show the settings: mode, its parameters only, dots at values off their default */
	sync() {
		const m = autoDetect.mode;
		this.modeSel.value = m;
		this.desc.textContent = AD_MODES[m].desc;
		Object.values(this.rows).forEach(r => {
			const shown = r.g === m || r.g === 'shared';
			r.els.forEach(el => { el.hidden = !shown; });
			const v = autoDetect[r.g][r.p.k];
			if (r.rs) r.rs.set(v); else r.input.checked = v;
			r.dot.hidden = autoDetectIsDefault(r.g, r.p);
		});
	}

	/** a click on Auto: opens the popup; a second click closes it and keeps the result (like OK) */
	toggle(opener) {
		if (this.isOpen) this.ok();
		else this.open(opener);
	}

	open(opener) {
		const ip = this.ip;
		if (!this.ready || !ip.bitmap || this.isOpen) return;
		hideTooltip();
		ip.lib.close(false);
		this.view = ip.view;
		this.opener = opener;
		const g = ip.gradient;
		this.before = {
			settings: autoDetectCopy(),
			state: this.view === 'pick' ? calcform_cmx_getState() : null,
			markers: this.view === 'pick' ? JSON.parse(JSON.stringify(ip.markers)) : null,
			mode: g.mode,
			range: JSON.parse(JSON.stringify(g.range[g.mode]))
		};
		this.isOpen = true;
		this.el.hidden = false;
		this.openers.forEach(b => b.setAttribute('aria-expanded', String(b === opener)));
		this.sync();
		this.apply();
		this.modeSel.focus({ preventScroll: true });
	}

	/** a setting changed: dots now, detection debounced */
	changed() {
		Object.values(this.rows).forEach(r => { r.dot.hidden = autoDetectIsDefault(r.g, r.p); });
		clearTimeout(this.timer);
		this.timer = setTimeout(() => { this.timer = 0; if (this.isOpen) this.apply(); }, this.DEBOUNCE);
	}

	/** detection with the current settings → Color 1 / Color 2 (pick view) or the automatic Start / End (gradient view) */
	apply() {
		const ip = this.ip, g = ip.gradient;
		let res;
		if (this.view === 'gradient') {
			g.setAuto(true);   // Start / End of the current mode back to automatic, found again with these settings
			res = g.autoResult(g.mode);
		} else {
			ip.gradient.invalidateAuto();
			res = ip.detector.detect('pick');
			if (res.ok) {
				const hex = [AutoDetect.hex(res.start.lab), AutoDetect.hex(res.end.lab)];
				calcform_cmx_setEnds(hex[0], hex[1], true);
				['c1', 'c2'].forEach((t, i) => {
					const e = i ? res.end : res.start;
					ip.markers[t] = { x: e.x, y: e.y, hex: calcform_cmx_current(t) };
				});
				ip.refreshMarkers();
				ip.persist();
			}
		}
		this.showNote(res);
		this.drawMask(res && res.ignored);
	}

	showNote(res) {
		let text = res ? res.note || '' : '';
		if (res && !res.ok && !text) text = 'Nothing found';
		if (res && !res.ok && this.view === 'gradient') text += (text ? '. ' : '') + 'Pick Start and End yourself';
		this.note.textContent = text;
		this.note.hidden = !text;
		this.note.classList.toggle('is-error', !!(res && !res.ok));
	}

	/** dim the pixels the mode leaves out (analysis size, stretched over the picture) */
	drawMask(ignored) {
		const d = this.ip.detector.data;
		if (!this.mask || !ignored || !d) { if (this.mask) this.mask.hidden = true; return; }
		this.mask.width = d.w; this.mask.height = d.h;
		const img = new ImageData(d.w, d.h), px = img.data;
		for (let i = 0, o = 0; i < d.n; i++, o += 4) {
			if (!ignored[i]) continue;
			px[o] = px[o + 1] = px[o + 2] = 128; px[o + 3] = 190;
		}
		this.mask.getContext('2d').putImageData(img, 0, 0);
		this.mask.style.width = this.ip.w + 'px';
		this.mask.style.height = this.ip.h + 'px';
		this.mask.hidden = false;
		this.place(this.ip.tx, this.ip.ty, this.ip.scale);
	}

	place(tx, ty, s) {
		if (this.mask && !this.mask.hidden) this.mask.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + s + ')';
	}

	/** OK / Enter: result and settings stay; the settings go to localStorage, URL and presets */
	ok() {
		if (!this.isOpen) return;
		if (this.timer) { clearTimeout(this.timer); this.timer = 0; this.apply(); }   // a change still pending
		this.close(true);
		this.ip.gradient.invalidateAuto();   // the other modes follow the new settings too
		calcform_cmx_syncState();
	}

	/** Cancel / Esc / a click outside: colors, Start / End and settings of before */
	cancel(focusBack = true) {
		if (!this.isOpen) return;
		const ip = this.ip, g = ip.gradient, b = this.before;
		this.close(focusBack);
		autoDetect = b.settings;
		if (this.view === 'pick') {
			ip.markers = b.markers;
			calcform_cmx_applyState(b.state);   // exactly the colors of before (also their channel values)
			ip.refreshMarkers();
			ip.persist();
			g.invalidateAuto();
		} else {
			g.range[b.mode] = b.range;
			g.invalidateAuto();
			g.changedRange();
		}
	}

	/** without restoring anything (the image changed): the settings stay as they are now */
	close(focusBack = false) {
		if (!this.isOpen) return;
		clearTimeout(this.timer);
		this.timer = 0;
		this.isOpen = false;
		this.el.hidden = true;
		if (this.mask) this.mask.hidden = true;
		this.openers.forEach(b => b.setAttribute('aria-expanded', 'false'));
		if (focusBack && this.opener && this.opener.offsetParent) this.opener.focus({ preventScroll: true });
	}
}
