import { ButtonSelect } from './buttonselect.js';
import { ButtonSwitch } from './buttonswitch.js';
import { hexToRgb, linearChannelToSrgb, oklabToRgb, rgbToColor, rgbToOklab, srgbChannelToLinear } from './calcs.js';
import { calcform_cmx_current, calcform_cmx_gradientColors, calcform_cmx_overdrive, calcform_cmx_setEnds, getThemeForColor, showToast, triggerDownload } from './spectrumstep.js';
/**
 * ImageGradient – the gradient view of the image popup: recolor the loaded picture with the current gradient
 * (gradient map).
 *
 * ImagePicker keeps the image, the stage, zoom and pan, pointer input, loading and the cache. This class holds
 * the math, the output canvas #igr-canvas, the tools #igr-tools and the state of the gradient view.
 *
 * Every pixel gets a position t (0 = Color 1 end, 1 = Color 2 end of the gradient as displayed, overdrive
 * included) by its brightness, its hue or its color, and takes the gradient color at t. All math runs in OKLab.
 * With Keep detail the pixel is not replaced but shifted: by the difference between the gradient color at t and
 * the color the gradient would have there with the image colors (endColors()) as Color 1 / Color 2.
 * With Color (chroma-weighted recolor) only colorful pixels change: every pixel is projected on the axis of the
 * Start / End colors in the OKLab a/b plane, and its L, C and h are shifted / scaled by the difference between the
 * gradient as displayed (Steps or ∞) and the Start → End colors at that position; the shading stays.
 *
 * Nothing of this view is part of calcform_cmx_getState(); the picked Start / End per mode are stored
 * per image in the library (field "range"), mode, selected end and toggles per tab in sessionStorage
 * (ImagePicker.saveSettings()).
 *
 * Uses from spectrumstep.js: calcform_cmx_gradientColors(), calcform_cmx_current(), calcform_cmx_setEnds(),
 * showToast(), triggerDownload(), getThemeForColor(), hideTooltip(); from calcs.js: rgbToOklab(), oklabToRgb(),
 * hexToRgb(), rgbToColor(), srgbChannelToLinear(), linearChannelToSrgb(); ButtonSelect.
 */
export class ImageGradient {
	constructor(picker) {
		this.ip = picker;
		this.MODES = { brightness: 'Brightness', hue: 'Hue', colors: 'Colors' };
		this.PREVIEW_PIXELS = 2e6;     // the preview has at most 2 megapixels, the download the full size
		this.L_ROWS = 64;              // lightness rows of the color table (Keep lightness), interpolated
		this.CHUNK_PIXELS = 1 << 19;   // download: pixels per chunk of rows
		this.C_COLOR = 0.03;           // below this chroma a pixel has no usable hue
		this.SIMILAR = { brightness: 0.02, hue: 2 * Math.PI / 180, colors: 0.01 };
		this.NO_END = '#808080';           // strip color of an end without a color (Start / End not set)

		// settings, kept per tab in sessionStorage by ImagePicker.saveSettings()
		this.mode = 'brightness';
		this.end = 'start';
		this.keepL = { brightness: false, hue: true, colors: true };
		this.keepGrey = { brightness: false, hue: true, colors: true };
		this.original = false;
		this.detail = false;           // Keep detail: shift the pixels instead of replacing them
		this.color = false;            // Color: chroma-weighted recolor (excludes Keep detail)
		this.cLow = 0.02;              // Color: chroma threshold, the weight rises from cLow to cLow + 0.04
		this.colorBase = null;         // Color: Color 1 when Color was switched on (fallback hue rotation)
		this.colorSig = '';

		// per image
		this.range = ImageGradient.emptyRange();   // picked Start / End per mode; null = none, or automatic when auto is on
		this.autoRes = {};             // automatic Start / End per mode (AutoDetect.detect()), found when first needed
		this.pw = 0; this.ph = 0;      // preview size
		this.src = null;               // preview pixels RGBA
		this.L = null; this.A = null; this.B = null;
		this.Lr = null; this.Lf = null;   // lightness row of the color table and the fraction to the next row (0..256)
		this.tMap = null; this.wMap = null;
		this.out = null;               // ImageData of the output canvas
		this.table = null;             // { keepL, rows, data } gradient position (256) × lightness → sRGB
		this.tableSig = '';
		this.endCache = null;          // image colors { c1, c2 } of the current maps (endColors())
		this.delta = null;             // { d, nz } OKLab shift per gradient position (Keep detail)
		this.deltaSig = '';
		this.dirtyT = true;
		this.drawn = false;
		this.raf = 0;
		this.busy = false;
	}

	static emptyRange() {
		const r = {};
		['brightness', 'hue', 'colors'].forEach(m => { r[m] = { start: null, end: null, flip: false, auto: false }; });
		return r;
	}

	/** range from the cache: keep only well-formed picks inside the image */
	static cleanRange(range, w, h) {
		const out = ImageGradient.emptyRange();
		if (!range || typeof range !== 'object') return out;
		Object.keys(out).forEach(m => {
			const r = range[m];
			if (!r || typeof r !== 'object') return;
			['start', 'end'].forEach(e => {
				const v = r[e];
				if (v && Number.isInteger(v.x) && Number.isInteger(v.y) && v.x >= 0 && v.y >= 0 && v.x < w && v.y < h
					&& typeof v.hex === 'string' && /^#[0-9a-f]{6}$/.test(v.hex)) out[m][e] = { x: v.x, y: v.y, hex: v.hex };
			});
			out[m].flip = r.flip === true;
			out[m].auto = r.auto === true;
		});
		return out;
	}

	/* ───────────────────────── setup ───────────────────────── */

	init() {
		const $ = id => document.getElementById(id);
		this.tools = $('igr-tools');
		this.canvas = $('igr-canvas');
		if (!this.tools || !this.canvas) return;
		this.cctx = this.canvas.getContext('2d');
		this.autoBtn = $('igr-auto');
		this.swapBtn = $('igr-swap');
		this.keepLBtn = $('igr-keep-l');
		this.keepGreyBtn = $('igr-keep-grey');
		this.detailBtn = $('igr-detail');
		this.colorBtn = $('igr-color');
		this.cthrBox = $('igr-cthr-box');
		this.cthr = $('igr-cthr');
		this.cthrOut = $('igr-cthr-value');
		this.endsGrad = $('igr-ends-grad');
		this.downloadBtn = $('igr-download');
		this.resetBtn = $('igr-reset');
		this.endBtns = { start: $('igr-end-start'), end: $('igr-end-end') };

		// mode: one cycling button saves room in the header (only one mode is active at a time)
		const modeKeys = Object.keys(this.MODES);
		this.modeSwitch = new ButtonSwitch($('igr-mode'), modeKeys.map(m => this.MODES[m]), undefined, null,
			(text, idx) => this.setMode(modeKeys[idx]), {
				tooltips: [
					'Mode Brightness: dark pixels take the Color 1 end of the gradient, light pixels the Color 2 end. Click for Hue',
					'Mode Hue: pixels are ordered by their hue between Start and End. Click for Colors',
					'Mode Colors: pixels are ordered by their color between the Start color and the End color. Click for Brightness'
				]
			});
		this.endSelect = new ButtonSelect($('igr-end'), (id, el) => {
			if (!el) return;
			this.end = el.dataset.end;
			this.ip.refreshStageLabel();
			this.ip.saveSettings();
		}, {
			'igr-end-start': 'Start: this value takes the Color 1 end of the gradient. Click the image to set it',
			'igr-end-end': 'End: this value takes the Color 2 end of the gradient. Click the image to set it'
		});
		this.endSelect.setValue('igr-end-start', false);

		this.swapBtn.addEventListener('click', () => this.swap());
		this.keepLBtn.addEventListener('click', () => {
			this.keepL[this.mode] = !this.keepL[this.mode];
			this.ip.saveSettings();
			this.refreshTools();
			this.schedule();   // the color table is rebuilt (its signature contains Keep lightness)
		});
		this.keepGreyBtn.addEventListener('click', () => {
			if (this.mode === 'hue') return;
			this.keepGrey[this.mode] = !this.keepGrey[this.mode];
			this.ip.saveSettings();
			this.dirtyT = true;
			this.refreshTools();
			this.schedule();
		});
		if (this.detailBtn) this.detailBtn.addEventListener('click', () => this.setDetail(!this.detail));
		if (this.colorBtn) this.colorBtn.addEventListener('click', () => this.setColor(!this.color));
		if (this.cthr) this.cthr.addEventListener('input', () => {
			const v = Number(this.cthr.value);
			if (!(v >= 0)) return;
			this.cLow = v;
			this.refreshTools();
			this.ip.saveSettings();
			this.schedule();
		});
		// one switch toggles between the recolored and the original picture; it sits next to Start / End,
		// so the original colors are one click away while picking
		this.showSwitch = new ButtonSwitch($('igr-show'), ['Gradient', 'Original'],
			['assets/icons/image-solid-full.svg', 'assets/icons/eye-solid-full.svg'], null, (text, idx) => {
				this.original = idx === 1;
				this.ip.refreshCanvases();
				this.ip.saveSettings();
			}, {
				tooltips: [
					'Showing the picture recolored with the gradient. Click to see the original colors',
					'Showing the original picture, e.g. to pick Start and End. Click to see it recolored with the gradient'
				]
			});
		this.downloadBtn.addEventListener('click', () => this.download());
		if (this.resetBtn) this.resetBtn.addEventListener('click', () => this.reset());
		this.refreshTools();
	}

	/* ───────────────────────── image ───────────────────────── */

	/** a new or restored image: preview pixels, automatic values, picked range from the cache */
	setImage(range) {
		const ip = this.ip;
		this.range = ImageGradient.cleanRange(range, ip.w, ip.h);
		this.buildPreview();
		this.autoRes = {};
		this.dirtyT = true;
		this.drawn = false;
		this.tableSig = '';
		this.endCache = null;
		this.deltaSig = '';
		this.clearEndsGrad();   // last colors of the image before are not kept
		this.refreshTools();
		this.schedule();
	}

	/** a new image: the strip forgets the image colors of the image before (refreshTools() draws it again) */
	clearEndsGrad() {
		if (!this.endsGrad) return;
		delete this.endsGrad.dataset.image;
		this.endsGrad.style.background = '';
	}

	release() {
		if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
		this.range = ImageGradient.emptyRange();
		this.autoRes = {};
		this.src = this.L = this.A = this.B = this.Lr = this.Lf = this.tMap = this.wMap = this.out = null;
		this.pw = this.ph = 0;
		this.tableSig = '';
		this.endCache = this.delta = null;
		this.deltaSig = '';
		if (this.canvas) { this.canvas.width = 0; this.canvas.height = 0; }
		this.clearEndsGrad();
		this.refreshTools();
	}

	getSettings() {
		return { mode: this.mode, end: this.end, keepL: Object.assign({}, this.keepL), keepGrey: Object.assign({}, this.keepGrey), original: this.original, detail: this.detail,
			color: this.color, cLow: this.cLow, colorBase: this.colorBase };
	}
	/** silently (no toast, no redraw): called once at startup, before the popup opens */
	applySettings(g) {
		if (!g || typeof g !== 'object') return;
		const modes = Object.keys(this.MODES);
		if (this.MODES[g.mode]) { this.mode = g.mode; this.modeSwitch.setValue(this.MODES[g.mode], true); }
		if (g.end === 'start' || g.end === 'end') { this.end = g.end; this.endSelect.setValue('igr-end-' + g.end, false); }
		modes.forEach(m => {
			if (g.keepL && typeof g.keepL[m] === 'boolean') this.keepL[m] = g.keepL[m];
			if (m !== 'hue' && g.keepGrey && typeof g.keepGrey[m] === 'boolean') this.keepGrey[m] = g.keepGrey[m];   // Hue: grey always stays
		});
		if (typeof g.original === 'boolean') { this.original = g.original; this.showSwitch.setValue(g.original ? 'Original' : 'Gradient', true); }
		if (typeof g.detail === 'boolean') this.detail = g.detail;
		if (typeof g.color === 'boolean') this.color = g.color;
		if (this.color) this.detail = false;
		if (typeof g.cLow === 'number' && g.cLow >= 0 && g.cLow <= 0.2) this.cLow = g.cLow;
		if (typeof g.colorBase === 'string' && /^#[0-9a-f]{6}$/.test(g.colorBase)) this.colorBase = g.colorBase;
		this.dirtyT = true;
		this.refreshTools();
	}

	/** picked Start / End per mode for the IndexedDB record */
	getRange() { return JSON.parse(JSON.stringify(this.range)); }

	buildPreview() {
		const ip = this.ip;
		const k = Math.min(1, Math.sqrt(this.PREVIEW_PIXELS / (ip.w * ip.h)));
		const pw = Math.max(1, Math.round(ip.w * k)), ph = Math.max(1, Math.round(ip.h * k));
		let img;
		if (pw === ip.w && ph === ip.h) img = ip.ctx.getImageData(0, 0, pw, ph);
		else {
			const c = document.createElement('canvas');
			c.width = pw; c.height = ph;
			const x = c.getContext('2d', { willReadFrequently: true });
			x.imageSmoothingQuality = 'high';
			x.drawImage(ip.bitmap, 0, 0, pw, ph);
			img = x.getImageData(0, 0, pw, ph);
			c.width = c.height = 0;
		}
		this.pw = pw; this.ph = ph;
		const n = pw * ph, s = img.data;
		this.src = s;
		this.L = new Float32Array(n); this.A = new Float32Array(n); this.B = new Float32Array(n);
		this.tMap = new Uint8Array(n); this.wMap = new Uint8Array(n);
		this.Lr = new Uint8Array(n); this.Lf = new Uint16Array(n);
		const lab = [0, 0, 0];
		for (let i = 0, o = 0; i < n; i++, o += 4) {
			ImageGradient.oklab(s[o], s[o + 1], s[o + 2], lab);
			this.L[i] = lab[0]; this.A[i] = lab[1]; this.B[i] = lab[2];
			this.lightRow(lab[0], i, this.Lr, this.Lf);
		}
		this.out = new ImageData(pw, ph);
		this.canvas.width = pw; this.canvas.height = ph;
	}

	/** row and fraction of a lightness in the color table (Keep lightness) */
	lightRow(L, i, Lr, Lf) {
		const f0 = L * (this.L_ROWS - 1), r0 = Math.min(this.L_ROWS - 2, f0 | 0);
		Lr[i] = r0;
		Lf[i] = Math.round((f0 - r0) * 256);
	}

	/** fast sRGB bytes → OKLab (same math as rgbToOklab(), with a lookup table for the linearisation) */
	static oklab(r, g, b, out) {
		const LIN = ImageGradient.LIN;
		const lr = LIN[r], lg = LIN[g], lb = LIN[b];
		const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
		const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
		const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
		const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
		out[0] = L < 0 ? 0 : L > 1 ? 1 : L;
		out[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
		out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
	}

	/* ───────────────────────── automatic values ───────────────────────── */

	/** result of the auto detection for a mode (AutoDetect.detect()), kept until image or settings change.
	 *  Only after the user clicked Auto for this mode (range auto on): a loaded picture is never analysed by itself */
	autoResult(m) {
		if (!this.ip.bitmap || !this.ip.detector || !this.range[m].auto) return null;
		if (!(m in this.autoRes)) this.autoRes[m] = this.ip.detector.detect(m);
		return this.autoRes[m];
	}

	/** hue angle in the widest gap of the image hues (radians), or null */
	get seam() { return this.ip.bitmap && this.ip.detector ? this.ip.detector.seam() : null; }

	/** detection settings changed: the automatic values are found again when needed */
	invalidateAuto() {
		this.autoRes = {};
		this.dirtyT = true;
		this.refreshTools();
		this.ip.refreshMarkers();
		this.schedule();
	}

	static mod(x) { const T = 2 * Math.PI; return ((x % T) + T) % T; }
	static angDist(a, b) { const d = ImageGradient.mod(a - b); return Math.min(d, 2 * Math.PI - d); }

	/* ───────────────────────── Start and End ───────────────────────── */

	/** the value a color gives in a mode: L, hue angle or [a, b] */
	static valueOf(mode, hex) {
		const [L, a, b] = rgbToOklab(hexToRgb(hex));
		if (mode === 'brightness') return L;
		if (mode === 'hue') return Math.atan2(b, a);
		return [a, b];
	}

	/** effective Start and End of a mode (null where there is none) */
	ends(mode = this.mode) {
		const r = this.range[mode], au = this.autoResult(mode);
		const aS = au && au.ok ? au.start.v : null, aE = au && au.ok ? au.end.v : null;
		return {
			start: r.start ? ImageGradient.valueOf(mode, r.start.hex) : (r.flip ? aE : aS),
			end: r.end ? ImageGradient.valueOf(mode, r.end.hex) : (r.flip ? aS : aE)
		};
	}

	tooSimilar(mode, s, e) {
		if (mode === 'brightness') return Math.abs(s - e) < this.SIMILAR.brightness;
		if (mode === 'hue') return ImageGradient.angDist(s, e) < this.SIMILAR.hue;
		return Math.hypot(e[0] - s[0], e[1] - s[1]) < this.SIMILAR.colors;
	}

	isAuto(mode = this.mode) {
		const r = this.range[mode];
		return r.auto && !r.start && !r.end && !r.flip;
	}

	keepGreyOn(mode = this.mode) { return mode === 'hue' ? true : this.keepGrey[mode]; }

	/** everything the pixel math needs, taken at one moment (also the snapshot of a download) */
	params() {
		const m = this.mode, { start: s, end: e } = this.ends(m);
		if (s != null && e != null && this.tooSimilar(m, s, e)) return { mode: m, keepGrey: this.keepGreyOn(m), valid: false };
		return ImageGradient.makeParams(m, s, e, m === 'hue' && s != null && e != null ? this.seam : null, this.keepGreyOn(m));
	}

	/** the pixel math of a mode for Start s and End e (values of the mode, null = none) */
	static makeParams(m, s, e, seam, keepGrey) {
		const p = { mode: m, keepGrey, valid: false };
		if (s == null || e == null) return p;
		p.valid = true;
		if (m === 'brightness') { p.l0 = s; p.dl = e - s; }
		else if (m === 'hue') {
			// the arc is Start hue plus signed length; with a seam it never crosses the gap of the image hues
			let len;
			if (seam != null) len = ImageGradient.mod(e - seam) - ImageGradient.mod(s - seam);
			else { len = ImageGradient.mod(e - s); if (len > Math.PI) len -= 2 * Math.PI; }
			p.h0 = s; p.sgn = len < 0 ? -1 : 1; p.alen = Math.abs(len);
		} else {
			p.a0 = s[0]; p.b0 = s[1]; p.da = e[0] - s[0]; p.db = e[1] - s[1];
			p.inv = 1 / (p.da * p.da + p.db * p.db);
		}
		return p;
	}

	/** position t (0..1) of a pixel */
	static tOf(p, L, a, b) {
		let t;
		if (p.mode === 'brightness') t = (L - p.l0) / p.dl;
		else if (p.mode === 'hue') {
			const T = 2 * Math.PI;
			let u = (Math.atan2(b, a) - p.h0) * p.sgn;
			u = ((u % T) + T) % T;
			if (u <= p.alen) t = u / p.alen;
			else t = (u - p.alen < T - u) ? 1 : 0;   // outside the arc: the nearer end
		} else t = ((a - p.a0) * p.da + (b - p.b0) * p.db) * p.inv;
		return t < 0 ? 0 : t > 1 ? 1 : t;
	}
	static wOf(p, a, b) {
		if (!p.keepGrey) return 1;
		const w = (Math.hypot(a, b) - 0.012) / 0.02;
		return w < 0 ? 0 : w > 1 ? 1 : w;
	}

	/** a click on the image sets the selected end of the current mode */
	pickAt(x, y, hex) {
		const m = this.mode;
		const v = ImageGradient.valueOf(m, hex);
		if (m === 'hue') {
			const [, a, b] = rgbToOklab(hexToRgb(hex));
			if (Math.hypot(a, b) < this.C_COLOR) { showToast('This pixel has no color'); return; }
		}
		const ends = this.ends(m);
		const other = this.end === 'start' ? ends.end : ends.start;
		if (other != null && this.tooSimilar(m, v, other)) { showToast('Start and End are too similar'); return; }
		this.range[m][this.end] = { x, y, hex };
		showToast('✓ ' + (this.end === 'start' ? 'Start' : 'End') + ' → ' + hex);
		this.changedRange();
	}

	swap() {
		const r = this.range[this.mode];
		[r.start, r.end] = [r.end, r.start];
		r.flip = !r.flip;   // the automatic values change their ends too
		this.changedRange();
	}

	/** Start and End of the current mode back to the automatic values (quiet: no toast, the Auto popup shows a note) */
	setAuto(quiet = false) {
		this.range[this.mode] = { start: null, end: null, flip: false, auto: true };
		this.autoRes = {};
		this.changedRange();
		if (!quiet && !this.params().valid) this.toastNoRange();
	}

	changedRange() {
		this.dirtyT = true;
		this.refreshTools();
		this.ip.refreshMarkers();
		this.ip.persist();
		this.schedule();
	}

	setMode(m) {
		if (m === this.mode || !this.MODES[m]) return;
		// Start / End keep their pixels and colors across modes: only a pick or Auto changes them.
		// The effective ends of the old mode (picked, or found by Auto) become the ends of the new mode
		const kept = this.endPoints();
		if (kept.start || kept.end) {
			this.range[m] = { start: kept.start, end: kept.end, flip: false, auto: this.range[this.mode].auto };
			this.mode = m;
			this.ip.persist();
		} else {
			// nothing set yet: Auto stays on across modes, the new mode finds its Start / End automatically
			const carry = this.range[this.mode].auto && !this.range[m].auto;
			this.mode = m;
			if (carry) { this.range[m].auto = true; this.ip.persist(); }
		}
		this.ip.saveSettings();
		this.dirtyT = true;
		this.refreshTools();
		this.ip.refreshMarkers();
		this.schedule();
		if (this.ip.bitmap && this.range[m].auto && !this.params().valid) this.toastNoRange();
	}

	toastNoRange() {
		if (this.range[this.mode].auto) showToast('No range found for ' + this.MODES[this.mode] + ': pick Start and End');
		else showToast('Pick Start and End in the picture, or click Auto');
	}

	/** markers S and E of the current mode: at the picked spots, an automatic end at its representative pixel */
	markers() {
		const r = this.range[this.mode], out = [];
		const au = r.start && r.end ? null : this.autoResult(this.mode);
		['start', 'end'].forEach(e => {
			let pt = r[e], auto = false;
			if (!pt && au && au.ok) { pt = au[r.flip ? (e === 'start' ? 'end' : 'start') : e]; auto = true; }
			if (pt) out.push({ key: e, x: pt.x, y: pt.y, mark: e === 'start' ? 'S' : 'E', auto });
		});
		return out;
	}

	/* ───────────────────────── tools ───────────────────────── */

	chipHex(mode, v) {
		let rgb;
		if (mode === 'brightness') rgb = oklabToRgb(v, 0, 0);
		else if (mode === 'hue') rgb = oklabToRgb(0.7, 0.12 * Math.cos(v), 0.12 * Math.sin(v));
		else rgb = oklabToRgb(0.7, v[0], v[1]);
		return '#' + rgbToColor(rgb);
	}

	refreshTools() {
		if (!this.tools) return;
		const m = this.mode;
		const press = (btn, on) => { btn.classList.toggle('selected', on); btn.setAttribute('aria-pressed', String(on)); };
		press(this.autoBtn, this.isAuto(m));
		press(this.keepLBtn, this.keepL[m]);
		press(this.keepGreyBtn, this.keepGreyOn(m));
		if (this.detailBtn) press(this.detailBtn, this.detail);
		if (this.colorBtn) press(this.colorBtn, this.color);
		if (this.cthrBox) this.cthrBox.hidden = !this.color;
		if (this.cthr && Number(this.cthr.value) !== this.cLow) this.cthr.value = String(this.cLow);
		if (this.cthrOut) this.cthrOut.textContent = this.cLow.toFixed(3);
		this.keepLBtn.disabled = this.color;
		this.keepGreyBtn.disabled = this.color || m === 'hue';
		this.keepGreyBtn.dataset.tooltip = this.color
			? 'Not used in Color: the Chroma threshold decides which pixels change'
			: m === 'hue'
			? 'Keep grey is always on in Hue: grey has no hue'
			: 'Keep grey: on, pixels with almost no color stay as they are. Off, they are recolored too';
		// Start / End show the picked color itself; an automatic end shows the color the picture has there
		// (endColors()), and before that is known the plain value of the mode (chipHex())
		const ends = this.ends(m), r = this.range[m];
		const img = this.dirtyT ? null : this.endCache;
		// the buttons always show the colors of the marker pixels, the same in every mode and with Color on / off
		const shown = this.markerHexes();
		['start', 'end'].forEach(e => {
			const btn = this.endBtns[e], v = ends[e];
			if (v == null) { btn.style.background = ''; btn.style.color = ''; return; }
			const hex = (shown && (e === 'start' ? shown.c1 : shown.c2)) || this.chipHex(m, v);
			btn.style.background = hex;
			btn.style.color = getThemeForColor(hex) === 'light' ? '#000000' : '#ffffff';
		});
		if (!(this.dirtyT && this.endCache)) this.refreshEndsGrad(shown && shown.c1 && shown.c2 ? shown : null, this.color);   // while a redraw is pending the strip stays
	}

	/* ───────────────────────── image colors ───────────────────────── */

	/** Color 1 / Color 2 that bring the picture near to its original: Start → Color 1, End → Color 2.
	 *  The value the mode works with comes exactly from Start / End, the rest is the average of the pixels
	 *  at that end (t ≤ 0.1 / t ≥ 0.9), in OKLab, weighted with w of Keep grey. Null without a usable range. */
	endColors() {
		const p = this.params();
		if (!p.valid || !this.src) return null;
		this.update();   // tMap and wMap of the current mode, Start, End and Keep grey
		return this.endCache || (this.endCache = this.calcEnds());
	}

	/** the averages for endColors(); tMap and wMap have to be current */
	calcEnds() {
		const m = this.mode, ends = this.ends(m);
		const n = this.pw * this.ph, L = this.L, A = this.A, B = this.B, T = this.tMap, W = this.wMap, s = this.src;
		// per end: sum of weights, L, a, b and chroma
		const acc = [new Float64Array(5), new Float64Array(5)];
		for (let i = 0; i < n; i++) {
			if (s[i * 4 + 3] === 0) continue;
			const t = T[i], w = W[i];
			if (!w) continue;
			const k = t <= 25 ? acc[0] : t >= 230 ? acc[1] : null;
			if (!k) continue;
			const a = A[i], b = B[i];
			k[0] += w; k[1] += w * L[i]; k[2] += w * a; k[3] += w * b;
			if (m === 'hue') k[4] += w * Math.sqrt(a * a + b * b);
		}
		const hexOf = (k, v) => {
			if (!(k[0] > 0)) return this.chipHex(m, v);
			const sw = k[0], mL = k[1] / sw, ma = k[2] / sw, mb = k[3] / sw;
			let lab;
			if (m === 'brightness') lab = [v, ma, mb];
			else if (m === 'hue') { const C = k[4] / sw; lab = [mL, C * Math.cos(v), C * Math.sin(v)]; }
			else lab = [mL, v[0], v[1]];
			return '#' + rgbToColor(oklabToRgb(lab[0], lab[1], lab[2]));
		};
		return { c1: hexOf(acc[0], ends.start), c2: hexOf(acc[1], ends.end) };
	}

	/** Keep detail on / off (switches Color off) */
	setDetail(on) {
		if (on === this.detail) return;
		this.detail = on;
		if (on) this.color = false;
		this.drawn = false;
		this.ip.saveSettings();
		this.refreshTools();
		this.schedule();
	}

	/** Color (chroma-weighted recolor) on / off (switches Keep detail off); on, Color 1 of now is the base of the
	 *  hue rotation used without Start / End */
	setColor(on) {
		if (on === this.color) return;
		this.color = on;
		if (on) { this.detail = false; this.colorBase = calcform_cmx_current('c1'); }
		this.drawn = false;
		this.colorSig = '';
		this.ip.saveSettings();
		this.refreshTools();
		this.schedule();
	}

	/** button Image colors: Color 1 / Color 2 = the Start / End colors (markerHexes()), Overdrive 0, Keep detail on.
	 *  The same in every mode and with Color on / off */
	reset() {
		// in every mode Color 1 / Color 2 become exactly the Start / End colors shown on the buttons (marker pixels)
		const c = this.markerHexes();
		if (this.color) {
			if (!c.c1 || !c.c2) { this.colorBase = calcform_cmx_current('c1'); this.ip.saveSettings(); this.colorSig = ''; this.schedule(); this.toastNoRange(); return; }
			calcform_cmx_setEnds(c.c1, c.c2);
			this.colorBase = calcform_cmx_current('c1');
			this.ip.saveSettings();
			showToast('✓ Image colors: ' + calcform_cmx_current('c1') + ' → ' + calcform_cmx_current('c2') + ', Overdrive 0');
			return;
		}
		if (!c.c1 || !c.c2 || !this.params().valid) { this.toastNoRange(); return; }
		const switched = !this.detail;
		this.setDetail(true);   // Keep detail: the picture keeps its detail and only shifts toward Color 1 / Color 2
		calcform_cmx_setEnds(c.c1, c.c2);
		const now1 = calcform_cmx_current('c1'), now2 = calcform_cmx_current('c2');
		showToast('✓ Image colors: ' + now1 + ' → ' + now2 + ', Overdrive 0' + (switched ? ', Detail on' : ''));
	}

	/** the strip between Start and End: the colors the picture has from Start to End (image colors), drawn
	 *  along the way of the mode in OKLab: a line, in Hue the arc of the hues.
	 *  line: always a straight OKLab line (Color: the recolor axis Start → End) */
	refreshEndsGrad(img, line = false) {
		const el = this.endsGrad;
		if (!el) return;
		el.hidden = false;   // always shown
		const p = img ? this.params() : null;
		if (!p || !p.valid) {
			// no range now (e.g. Auto found nothing in this mode): the last image colors of this image stay;
			// before there are any, the strip goes from the Start to the End button color (grey where one has none)
			if (el.dataset.image) return;
			const c = e => this.endBtns[e].style.background || this.NO_END;
			el.style.background = 'linear-gradient(90deg,' + c('start') + ',' + c('end') + ')';
			return;
		}
		el.dataset.image = '1';
		const a = rgbToOklab(hexToRgb(img.c1)), b = rgbToOklab(hexToRgb(img.c2));
		const Ca = Math.hypot(a[1], a[2]), Cb = Math.hypot(b[1], b[2]);
		const stops = [];
		for (let i = 0; i <= 8; i++) {
			const t = i / 8, L = a[0] + (b[0] - a[0]) * t;
			let rgb;
			if (p.mode === 'hue' && !line) {
				const h = p.h0 + p.sgn * p.alen * t, C = Ca + (Cb - Ca) * t;
				rgb = oklabToRgb(L, C * Math.cos(h), C * Math.sin(h));
			} else rgb = oklabToRgb(L, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
			stops.push('#' + rgbToColor(rgb));
		}
		stops[0] = img.c1; stops[8] = img.c2;
		el.style.background = 'linear-gradient(90deg,' + stops.join(',') + ')';
	}

	/** Color 1 / Color 2 chips show the current colors (a click opens the color chooser, see ColorPopup) */
	refreshChips() {
		['c1', 'c2'].forEach(t => {
			const btn = document.getElementById('igr-' + t);
			if (!btn) return;
			const color = calcform_cmx_current(t);
			btn.style.background = color || '';
			btn.style.color = color ? (getThemeForColor(color) === 'light' ? '#000000' : '#ffffff') : '';
		});
	}

	/* ───────────────────────── drawing ───────────────────────── */

	visible() { return !!(this.ip.isOpen && this.ip.view === 'gradient' && this.ip.bitmap && this.src); }

	gradientChanged() { this.schedule(); }

	/** the view is shown: draw at once what changed while it was hidden */
	onShow() {
		if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
		if (this.visible()) this.update();
	}

	schedule() {
		if (this.raf || !this.visible()) return;
		this.raf = requestAnimationFrame(() => { this.raf = 0; if (this.visible()) this.update(); });
	}

	place(tx, ty, s) {
		if (!this.canvas || !this.pw) return;
		const r = this.ip.displayRect(), st = this.canvas.style;   // whole pixels: no half transparent edge
		st.left = r.x + 'px'; st.top = r.y + 'px'; st.width = r.w + 'px'; st.height = r.h + 'px';
		this.canvas.classList.toggle('pixelated', s * (this.ip.w / this.pw) * (window.devicePixelRatio || 1) > 1);
	}

	/** color table: 256 gradient positions (× L_ROWS lightness rows with Keep lightness), sRGB bytes */
	buildTable(keepL) {
		const g = calcform_cmx_gradientColors();
		const cols = g.colors.length ? g.colors : ['#000000'];
		const sig = (keepL ? 'L' : '-') + (g.smooth ? 's' : 'b') + cols.join('');
		if (this.table && sig === this.tableSig) return false;
		const n = cols.length;
		const pos = new Uint16Array(256);
		for (let tb = 0; tb < 256; tb++) {
			const t = tb / 255;
			pos[tb] = g.smooth ? Math.round(t * (n - 1)) : Math.min(n - 1, Math.floor(t * n));
		}
		const rgbs = cols.map(c => hexToRgb(c));
		const rows = keepL ? this.L_ROWS : 1;
		const per = new Uint8Array(rows * n * 3);
		rgbs.forEach((rgb, j) => {
			if (!keepL) { per[j * 3] = rgb[0]; per[j * 3 + 1] = rgb[1]; per[j * 3 + 2] = rgb[2]; return; }
			const [, a, b] = rgbToOklab(rgb);
			for (let r = 0; r < rows; r++) {
				const c = oklabToRgb(r / (rows - 1), a, b);
				const o = (r * n + j) * 3;
				per[o] = c[0]; per[o + 1] = c[1]; per[o + 2] = c[2];
			}
		});
		const data = new Uint8Array(rows * 256 * 3);
		for (let r = 0; r < rows; r++) {
			for (let tb = 0; tb < 256; tb++) {
				const o = (r * 256 + tb) * 3, q = (r * n + pos[tb]) * 3;
				data[o] = per[q]; data[o + 1] = per[q + 1]; data[o + 2] = per[q + 2];
			}
		}
		this.table = { keepL, rows, data };
		this.tableSig = sig;
		return true;
	}

	/** t and w for every preview pixel (mode, Start, End or Keep grey changed) */
	computeMaps(p) {
		const n = this.pw * this.ph, L = this.L, A = this.A, B = this.B, T = this.tMap, W = this.wMap, s = this.src;
		if (!p.valid) return;
		for (let i = 0; i < n; i++) {
			if (s[i * 4 + 3] === 0) continue;
			T[i] = Math.round(ImageGradient.tOf(p, L[i], A[i], B[i]) * 255);
			W[i] = Math.round(ImageGradient.wOf(p, A[i], B[i]) * 255);
		}
	}

	/** Keep detail: OKLab shift per gradient position = gradient color as displayed (with Steps: the swatch of the
	 *  band) minus the continuous gradient of the image colors as Color 1 / Color 2 (same settings). So with Steps
	 *  the picture falls into the bands of the swatches, with ∞ and the image colors it is the original.
	 *  Positions without a shift keep the pixel */
	buildDelta(keepL) {
		const img = this.endCache || (this.endCache = this.calcEnds());
		const g = calcform_cmx_gradientColors();
		const r = calcform_cmx_gradientColors(img.c1, img.c2, true);
		const sig = (keepL ? 'L' : '-') + (g.smooth ? 's' : 'b') + g.colors.join('') + '|' + r.colors.join('');
		if (this.delta && sig === this.deltaSig) return false;
		const d = new Float32Array(768), nz = new Uint8Array(256);
		if (g.colors.length && r.colors.length) {
			const lab = cols => cols.map(c => rgbToOklab(hexToRgb(c)));
			const G = lab(g.colors), R = lab(r.colors);
			const at = (arr, tb) => arr[g.smooth ? Math.round(tb / 255 * (arr.length - 1)) : Math.min(arr.length - 1, Math.floor(tb / 255 * arr.length))];
			for (let tb = 0; tb < 256; tb++) {
				const a = at(G, tb), b = R[Math.round(tb / 255 * (R.length - 1))], o = tb * 3;
				d[o] = keepL ? 0 : a[0] - b[0]; d[o + 1] = a[1] - b[1]; d[o + 2] = a[2] - b[2];
				nz[tb] = (Math.abs(d[o]) > 0.0015 || Math.abs(d[o + 1]) > 0.0015 || Math.abs(d[o + 2]) > 0.0015) ? 1 : 0;
			}
		}
		this.delta = { d, nz };   // never changed in place (a running download keeps its snapshot)
		this.deltaSig = sig;
		return true;
	}

	update() {
		const p = this.params();
		let redraw = false;
		if (this.dirtyT) {
			this.computeMaps(p);
			this.dirtyT = false;
			this.endCache = p.valid ? this.calcEnds() : null;
			this.deltaSig = '';
			this.refreshTools();   // Start / End buttons and the strip between them show the image colors
			redraw = true;
		}
		const out = this.out.data, src = this.src, n = this.pw * this.ph;
		if (this.color) {
			const cp = this.colorParams();
			if (cp.sig !== this.colorSig) redraw = true;
			if (!redraw && this.drawn) return;
			this.colorSig = cp.sig;
			ImageGradient.paintColor(out, src, this.L, this.A, this.B, cp, n);
			this.cctx.putImageData(this.out, 0, 0);
			this.drawn = true;
			return;
		}
		this.colorSig = '';
		const detail = this.detail && p.valid;
		if (detail ? this.buildDelta(this.keepL[this.mode]) : this.buildTable(this.keepL[this.mode])) redraw = true;
		if (!redraw && this.drawn) return;
		if (!p.valid) out.set(src);   // no range: the picture is shown unchanged
		else if (detail) ImageGradient.paintDetail(out, src, this.tMap, this.wMap, this.L, this.A, this.B, this.delta, n);
		else ImageGradient.paintAll(out, src, this.tMap, this.wMap, this.Lr, this.Lf, this.table, n);
		this.cctx.putImageData(this.out, 0, 0);
		this.drawn = true;
	}

	/** the colors of the pixels under the markers S / E: a picked end its picked color, an automatic end the color
	 *  of its representative pixel (AutoDetect.nearest()). { c1, c2 } with null where an end is missing */
	markerHexes() {
		const m = this.mode, r = this.range[m];
		const au = r.start && r.end ? null : this.autoResult(m);
		const hex = lab => '#' + rgbToColor(oklabToRgb(lab[0], lab[1], lab[2]));
		const one = e => {
			if (r[e]) return r[e].hex;
			if (!au || !au.ok) return null;
			const x = au[r.flip ? (e === 'start' ? 'end' : 'start') : e];
			return x ? hex(x.px || x.lab) : null;
		};
		return { c1: one('start'), c2: one('end') };
	}

	/** Start / End of the current mode as picks { x, y, hex } (picked, or the pixel and color Auto found), null where none */
	endPoints() {
		const r = this.range[this.mode];
		const au = r.start && r.end ? null : this.autoResult(this.mode);
		const one = e => {
			if (r[e]) return { x: r[e].x, y: r[e].y, hex: r[e].hex };
			if (!au || !au.ok) return null;
			const x = au[r.flip ? (e === 'start' ? 'end' : 'start') : e];
			if (!x || !Number.isInteger(x.x) || !Number.isInteger(x.y)) return null;
			const lab = x.px || x.lab;
			return lab ? { x: x.x, y: x.y, hex: '#' + rgbToColor(oklabToRgb(lab[0], lab[1], lab[2])) } : null;
		};
		return { start: one('start'), end: one('end') };
	}

	/** the Start / End colors of the current mode in OKLab: a picked end its picked color, an automatic end the
	 *  color the detection found; null where one is missing */
	endLabs() {
		const m = this.mode, r = this.range[m];
		const au = r.start && r.end ? null : this.autoResult(m);
		const one = e => {
			if (r[e]) return rgbToOklab(hexToRgb(r[e].hex));
			if (!au || !au.ok) return null;
			const x = au[r.flip ? (e === 'start' ? 'end' : 'start') : e];
			return x && x.lab ? x.lab.slice() : null;
		};
		const s = one('start'), e = one('end');
		return s && e ? { s, e } : null;
	}

	/** everything paintColor() needs: per gradient position (256) the shift of L and the rotation / scale of a, b.
	 *  The target is the gradient as displayed: with Steps every band takes its swatch color, so a pixel on the
	 *  Start → End axis becomes exactly that swatch; the source Start → End stays continuous.
	 *  Without a usable Start → End axis (missing, or too short in a/b): one hue rotation Color 1 − base Color 1 */
	colorParams() {
		const cLow = this.cLow, cHigh = cLow + 0.04;
		const gain = 1 + Math.max(0, calcform_cmx_overdrive());
		const dL = new Float32Array(256), ka = new Float32Array(256), kb = new Float32Array(256);
		const se = this.endLabs();
		const cp = { cLow, inv: 1 / (cHigh - cLow), gain, dL, ka, kb, axis: false, a0: 0, b0: 0, da: 0, db: 0, ainv: 0 };
		const EPS = 0.02;
		if (se && Math.hypot(se.e[1] - se.s[1], se.e[2] - se.s[2]) >= 0.02) {
			const S = se.s, E = se.e;
			// the gradient as displayed: Steps (bands) or ∞ (continuous), Overdrive and dragged knobs included
			const g = calcform_cmx_gradientColors();
			const tgt = g.colors.length ? g.colors : [calcform_cmx_current('c1')];
			const tLab = tgt.map(c => rgbToOklab(hexToRgb(c))), nc = tLab.length;
			cp.axis = true;
			cp.a0 = S[1]; cp.b0 = S[2]; cp.da = E[1] - S[1]; cp.db = E[2] - S[2];
			cp.ainv = 1 / (cp.da * cp.da + cp.db * cp.db);
			for (let i = 0; i < 256; i++) {
				const t = i / 255;
				const T = tLab[g.smooth ? Math.round(t * (nc - 1)) : Math.min(nc - 1, Math.floor(t * nc))];
				const sL = S[0] + (E[0] - S[0]) * t, sa = S[1] + cp.da * t, sb = S[2] + cp.db * t;
				const Ct = Math.hypot(T[1], T[2]), Cs = Math.hypot(sa, sb);
				let dh = Math.atan2(T[2], T[1]) - Math.atan2(sb, sa);
				if (dh > Math.PI) dh -= 2 * Math.PI; else if (dh < -Math.PI) dh += 2 * Math.PI;   // shortest arc
				const k = Ct / Math.max(Cs, EPS);
				dL[i] = T[0] - sL; ka[i] = k * Math.cos(dh); kb[i] = k * Math.sin(dh);
			}
			cp.sig = 'A' + (g.smooth ? 's' : 'b') + tgt.join('') + S.join(',') + E.join(',') + '|' + cLow + '|' + gain;
		} else {
			const c1 = calcform_cmx_current('c1'), base = this.colorBase || c1;
			const p = rgbToOklab(hexToRgb(c1)), q = rgbToOklab(hexToRgb(base));
			const dh = Math.hypot(p[1], p[2]) < 1e-4 || Math.hypot(q[1], q[2]) < 1e-4 ? 0 : Math.atan2(p[2], p[1]) - Math.atan2(q[2], q[1]);
			ka.fill(Math.cos(dh)); kb.fill(Math.sin(dh));
			cp.sig = 'F' + c1 + base + '|' + cLow + '|' + gain;
		}
		return cp;
	}

	/** Color: chroma-weighted recolor of n pixels (see colorParams()). Weight w = smoothstep of the pixel chroma,
	 *  scaled by Overdrive; out of sRGB the chroma is lowered (L and h kept) until the color fits */
	static paintColor(out, src, L, A, B, cp, n) {
		const GAM = ImageGradient.GAM, K = GAM.length - 1;
		const { cLow, inv, gain, dL, ka, kb, axis, a0, b0, da, db, ainv } = cp;
		const rgb = [0, 0, 0];
		for (let i = 0, o = 0; i < n; i++, o += 4) {
			const al = src[o + 3];
			if (al === 0) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; continue; }
			const a = A[i], b = B[i];
			let x = (Math.sqrt(a * a + b * b) - cLow) * inv;
			if (x <= 0) { out[o] = src[o]; out[o + 1] = src[o + 1]; out[o + 2] = src[o + 2]; out[o + 3] = al; continue; }
			if (x > 1) x = 1;
			let w = x * x * (3 - 2 * x) * gain;
			if (w > 1) w = 1;
			let k = 0;
			if (axis) {
				let t = ((a - a0) * da + (b - b0) * db) * ainv;
				t = t < 0 ? 0 : t > 1 ? 1 : t;
				k = (t * 255 + 0.5) | 0;
			}
			let l = L[i] + w * dL[k];
			if (l < 0) l = 0; else if (l > 1) l = 1;
			const ar = ka[k] * a - kb[k] * b, br = kb[k] * a + ka[k] * b;
			const ao = a + w * (ar - a), bo = b + w * (br - b);
			if (!ImageGradient.labToLin(l, ao, bo, rgb)) {   // out of sRGB: bisect the chroma factor
				let lo = 0, hi = 1;
				for (let j = 0; j < 10; j++) {
					const f = (lo + hi) * 0.5;
					if (ImageGradient.labToLin(l, ao * f, bo * f, rgb)) lo = f; else hi = f;
				}
				ImageGradient.labToLin(l, ao * lo, bo * lo, rgb);
			}
			const r = rgb[0] < 0 ? 0 : rgb[0] > 1 ? 1 : rgb[0];
			const g = rgb[1] < 0 ? 0 : rgb[1] > 1 ? 1 : rgb[1];
			const bl = rgb[2] < 0 ? 0 : rgb[2] > 1 ? 1 : rgb[2];
			out[o] = GAM[(r * K + 0.5) | 0]; out[o + 1] = GAM[(g * K + 0.5) | 0]; out[o + 2] = GAM[(bl * K + 0.5) | 0]; out[o + 3] = al;
		}
	}

	/** OKLab → linear sRGB into out; true when inside the gamut (with a little tolerance) */
	static labToLin(l, a, b, out) {
		const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
		const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
		const s_ = l - 0.0894841775 * a - 1.2914855480 * b;
		const lc = l_ * l_ * l_, mc = m_ * m_ * m_, sc = s_ * s_ * s_;
		const r = out[0] = 4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc;
		const g = out[1] = -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc;
		const bl = out[2] = -0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc;
		const E = 1e-4;
		return r > -E && r < 1 + E && g > -E && g < 1 + E && bl > -E && bl < 1 + E;
	}

	/** Keep detail: every pixel is shifted in OKLab by the shift of its gradient position, weighted with w.
	 *  OKLab → sRGB inline with a table for the gamma curve; colors outside sRGB are clipped per channel */
	static paintDetail(out, src, T, W, L, A, B, delta, n) {
		const D = delta.d, NZ = delta.nz, GAM = ImageGradient.GAM, K = GAM.length - 1;
		for (let i = 0, o = 0; i < n; i++, o += 4) {
			const al = src[o + 3];
			if (al === 0) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; continue; }
			const wb = W[i], tb = T[i];
			if (wb === 0 || NZ[tb] === 0) { out[o] = src[o]; out[o + 1] = src[o + 1]; out[o + 2] = src[o + 2]; out[o + 3] = al; continue; }
			const w = wb * 0.00392156862745098, k = tb * 3;
			let l = L[i] + w * D[k];
			const a = A[i] + w * D[k + 1], b = B[i] + w * D[k + 2];
			if (l < 0) l = 0; else if (l > 1) l = 1;
			const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
			const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
			const s_ = l - 0.0894841775 * a - 1.2914855480 * b;
			const lc = l_ * l_ * l_, mc = m_ * m_ * m_, sc = s_ * s_ * s_;
			let r = 4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc;
			let g = -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc;
			let bl = -0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc;
			r = r < 0 ? 0 : r > 1 ? 1 : r; g = g < 0 ? 0 : g > 1 ? 1 : g; bl = bl < 0 ? 0 : bl > 1 ? 1 : bl;
			out[o] = GAM[(r * K + 0.5) | 0]; out[o + 1] = GAM[(g * K + 0.5) | 0]; out[o + 2] = GAM[(bl * K + 0.5) | 0]; out[o + 3] = al;
		}
	}

	/** recolor n pixels: gradient color from the table (Keep lightness: by the pixel's L), mixed with the original by w */
	static paintAll(out, src, T, W, Lr, Lf, table, n) {
		const tab = table.data, keepL = table.keepL;
		for (let i = 0, o = 0; i < n; i++, o += 4) {
			const al = src[o + 3];
			if (al === 0) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; continue; }
			const wb = W[i];
			if (wb === 0) { out[o] = src[o]; out[o + 1] = src[o + 1]; out[o + 2] = src[o + 2]; out[o + 3] = al; continue; }
			let r, g, b;
			if (keepL) {   // the two lightness rows around the pixel's L, interpolated
				const k0 = (Lr[i] * 256 + T[i]) * 3, k1 = k0 + 768, f = Lf[i];
				r = tab[k0] + (((tab[k1] - tab[k0]) * f) >> 8);
				g = tab[k0 + 1] + (((tab[k1 + 1] - tab[k0 + 1]) * f) >> 8);
				b = tab[k0 + 2] + (((tab[k1 + 2] - tab[k0 + 2]) * f) >> 8);
			} else {
				const k = T[i] * 3;
				r = tab[k]; g = tab[k + 1]; b = tab[k + 2];
			}
			if (wb !== 255) {
				const w = wb / 255;
				r = src[o] + (r - src[o]) * w;
				g = src[o + 1] + (g - src[o + 1]) * w;
				b = src[o + 2] + (b - src[o + 2]) * w;
			}
			out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = al;   // Uint8ClampedArray rounds
		}
	}

	/* ───────────────────────── download ───────────────────────── */

	/** full decoded size, in chunks of rows; the state at the click is used */
	async download() {
		const ip = this.ip;
		if (this.busy || !ip.bitmap || !ip.ctx) return;
		const p = this.params();
		const color = this.color, cp = color ? this.colorParams() : null;
		const detail = !color && this.detail && p.valid;
		if (detail) { this.update(); this.buildDelta(this.keepL[this.mode]); }
		else if (!color) this.buildTable(this.keepL[this.mode]);
		const table = this.table, delta = this.delta;   // never changed in place, so this snapshot stays valid
		const token = ip.token, W = ip.w, H = ip.h, srcCtx = ip.ctx;
		const name = (ip.title === 'Pasted image' ? 'image' : (ip.title.replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'image')) + '-spectrumstep.png';
		this.busy = true;
		this.downloadBtn.disabled = true;
		const done = () => { this.busy = false; this.downloadBtn.disabled = false; };
		const canvas = document.createElement('canvas');
		canvas.width = W; canvas.height = H;
		const ctx = canvas.getContext('2d');
		const rows = Math.max(1, Math.floor(this.CHUNK_PIXELS / W));
		const lab = [0, 0, 0];
		try {
			for (let y = 0; y < H; y += rows) {
				if (token !== ip.token) { done(); return; }   // image removed or replaced meanwhile
				const h = Math.min(rows, H - y);
				const img = srcCtx.getImageData(0, y, W, h);
				const d = img.data, n = W * h;
				if (color) {
					const Lc = new Float32Array(n), Ac = new Float32Array(n), Bc = new Float32Array(n);
					for (let i = 0, o = 0; i < n; i++, o += 4) {
						if (d[o + 3] === 0) continue;
						ImageGradient.oklab(d[o], d[o + 1], d[o + 2], lab);
						Lc[i] = lab[0]; Ac[i] = lab[1]; Bc[i] = lab[2];
					}
					ImageGradient.paintColor(d, d, Lc, Ac, Bc, cp, n);
				} else if (p.valid) {
					const Tm = new Uint8Array(n), Wm = new Uint8Array(n), Lr = new Uint8Array(n), Lf = new Uint16Array(n);
					const Lc = detail ? new Float32Array(n) : null, Ac = detail ? new Float32Array(n) : null, Bc = detail ? new Float32Array(n) : null;
					for (let i = 0, o = 0; i < n; i++, o += 4) {
						if (d[o + 3] === 0) continue;
						ImageGradient.oklab(d[o], d[o + 1], d[o + 2], lab);
						if (detail) { Lc[i] = lab[0]; Ac[i] = lab[1]; Bc[i] = lab[2]; }
						else this.lightRow(lab[0], i, Lr, Lf);
						Tm[i] = Math.round(ImageGradient.tOf(p, lab[0], lab[1], lab[2]) * 255);
						Wm[i] = Math.round(ImageGradient.wOf(p, lab[1], lab[2]) * 255);
					}
					if (detail) ImageGradient.paintDetail(d, d, Tm, Wm, Lc, Ac, Bc, delta, n);
					else ImageGradient.paintAll(d, d, Tm, Wm, Lr, Lf, table, n);
				}
				ctx.putImageData(img, 0, y);
				await new Promise(r => setTimeout(r, 0));   // pause between the chunks: the page stays responsive
			}
		} catch (e) {
			done();
			showToast('Could not create the image');
			return;
		}
		canvas.toBlob(blob => {
			canvas.width = canvas.height = 0;
			done();
			if (!blob) { showToast('Could not create the image'); return; }
			triggerDownload(blob, name);
			showToast('✓ ' + name + ' is ready');
		}, 'image/png');
	}
}
/** sRGB byte → linear light */
ImageGradient.LIN = (() => {
	const t = new Float32Array(256);
	for (let i = 0; i < 256; i++) t[i] = srgbChannelToLinear(i / 255);
	return t;
})();
/** linear light (0..1 in 16384 steps) → sRGB byte */
ImageGradient.GAM = (() => {
	const t = new Uint8Array(16385);
	for (let i = 0; i < t.length; i++) t[i] = Math.round(linearChannelToSrgb(i / 16384) * 255);
	return t;
})();
