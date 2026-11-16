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
 *
 * Nothing of this view is part of calcform_cmx_getState(); the picked Start / End per mode are stored
 * per image in the library (field "range"), mode, selected end and toggles per tab in sessionStorage
 * (ImagePicker.saveSettings()).
 *
 * Uses from spectrumstep.js: calcform_cmx_gradientColors(), calcform_cmx_current(), calcform_cmx_setEnds(),
 * showToast(), triggerDownload(), getThemeForColor(), hideTooltip(); from calcs.js: rgbToOklab(), oklabToRgb(),
 * hexToRgb(), rgbToColor(), srgbChannelToLinear(), linearChannelToSrgb(); ButtonSelect.
 */
class ImageGradient {
	constructor(picker) {
		this.ip = picker;
		this.MODES = { brightness: 'Brightness', hue: 'Hue', colors: 'Colors' };
		this.PREVIEW_PIXELS = 2e6;     // the preview has at most 2 megapixels, the download the full size
		this.STATS_SIDE = 160;         // automatic values are found on a copy with this longer side
		this.L_ROWS = 64;              // lightness rows of the color table (Keep lightness), interpolated
		this.CHUNK_PIXELS = 1 << 19;   // download: pixels per chunk of rows
		this.C_COLOR = 0.03;           // below this chroma a pixel has no usable hue
		this.SIMILAR = { brightness: 0.02, hue: 2 * Math.PI / 180, colors: 0.01 };

		// settings, kept per tab in sessionStorage by ImagePicker.saveSettings()
		this.mode = 'brightness';
		this.end = 'start';
		this.keepL = { brightness: false, hue: true, colors: true };
		this.keepGrey = { brightness: false, hue: true, colors: true };
		this.original = false;
		this.detail = false;           // Keep detail: shift the pixels instead of replacing them

		// per image
		this.range = ImageGradient.emptyRange();   // picked Start / End per mode; null = automatic
		this.auto = { brightness: null, hue: null, colors: null };
		this.seam = null;              // hue angle in the widest gap of the image hues (radians), or null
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
		['brightness', 'hue', 'colors'].forEach(m => { r[m] = { start: null, end: null, flip: false }; });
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

		this.autoBtn.addEventListener('click', () => this.setAuto());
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
		this.computeAuto();
		this.dirtyT = true;
		this.drawn = false;
		this.tableSig = '';
		this.endCache = null;
		this.deltaSig = '';
		this.refreshTools();
		this.schedule();
	}

	release() {
		if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
		this.range = ImageGradient.emptyRange();
		this.auto = { brightness: null, hue: null, colors: null };
		this.seam = null;
		this.src = this.L = this.A = this.B = this.Lr = this.Lf = this.tMap = this.wMap = this.out = null;
		this.pw = this.ph = 0;
		this.tableSig = '';
		this.endCache = this.delta = null;
		this.deltaSig = '';
		if (this.canvas) { this.canvas.width = 0; this.canvas.height = 0; }
		this.refreshTools();
	}

	getSettings() {
		return { mode: this.mode, end: this.end, keepL: Object.assign({}, this.keepL), keepGrey: Object.assign({}, this.keepGrey), original: this.original, detail: this.detail };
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
		this.canvas.style.width = ip.w + 'px';
		this.canvas.style.height = ip.h + 'px';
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

	computeAuto() {
		const ip = this.ip;
		const k = Math.min(1, this.STATS_SIDE / Math.max(ip.w, ip.h));
		const sw = Math.max(1, Math.round(ip.w * k)), sh = Math.max(1, Math.round(ip.h * k));
		const c = document.createElement('canvas');
		c.width = sw; c.height = sh;
		const x = c.getContext('2d', { willReadFrequently: true });
		x.imageSmoothingQuality = 'high';
		x.drawImage(ip.bitmap, 0, 0, sw, sh);
		const d = x.getImageData(0, 0, sw, sh).data;
		c.width = c.height = 0;
		const Ls = [], As = [], Bs = [];
		const lab = [0, 0, 0];
		for (let o = 0; o < d.length; o += 4) {
			if (d[o + 3] === 0) continue;   // fully transparent pixels are skipped in the statistics
			ImageGradient.oklab(d[o], d[o + 1], d[o + 2], lab);
			Ls.push(lab[0]); As.push(lab[1]); Bs.push(lab[2]);
		}
		this.auto = { brightness: null, hue: null, colors: null };
		this.seam = null;
		const n = Ls.length;
		if (!n) return;
		const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1) + 0.5)))];

		// Brightness: 2nd and 98th percentile of L, Start is the dark one
		const sortedL = Float64Array.from(Ls).sort();
		const l0 = pct(sortedL, 0.02), l1 = pct(sortedL, 0.98);
		if (l1 - l0 >= this.SIMILAR.brightness) this.auto.brightness = { start: l0, end: l1 };

		// Hue: colored pixels only, histogram weighted with chroma, seam in the widest empty run
		const TAU = 2 * Math.PI;
		const hs = [], ws = [];
		const bins = new Float64Array(72);
		let total = 0;
		for (let i = 0; i < n; i++) {
			const C = Math.hypot(As[i], Bs[i]);
			if (C <= this.C_COLOR) continue;
			let h = Math.atan2(Bs[i], As[i]);
			if (h < 0) h += TAU;
			hs.push(h); ws.push(C);
			bins[Math.min(71, Math.floor(h / TAU * 72))] += C;
			total += C;
		}
		if (hs.length >= 0.01 * n && total > 0) {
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
			if (bestLen) this.seam = ((bestStart + bestLen / 2) / 72) * TAU;
			else {   // no empty bin: the weakest one
				let min = 0;
				for (let i = 1; i < 72; i++) if (bins[i] < bins[min]) min = i;
				this.seam = ((min + 0.5) / 72) * TAU;
			}
			const seam = this.seam;
			const idx = hs.map((h, i) => i);
			const u = hs.map(h => ImageGradient.mod(h - seam));
			idx.sort((a, b) => u[a] - u[b]);
			const wpct = q => {
				const target = q * total;
				let acc = 0;
				for (const i of idx) { acc += ws[i]; if (acc >= target) return u[i]; }
				return u[idx[idx.length - 1]];
			};
			const u0 = wpct(0.02), u1 = wpct(0.98);
			const s = ImageGradient.mod(seam + u0), e = ImageGradient.mod(seam + u1);
			if (ImageGradient.angDist(s, e) >= this.SIMILAR.hue) this.auto.hue = { start: s, end: e };
		}

		// Colors: the main axis of the color cloud in the a/b plane
		let ma = 0, mb = 0;
		for (let i = 0; i < n; i++) { ma += As[i]; mb += Bs[i]; }
		ma /= n; mb /= n;
		let va = 0, vb = 0, cab = 0;
		for (let i = 0; i < n; i++) {
			const da = As[i] - ma, db = Bs[i] - mb;
			va += da * da; vb += db * db; cab += da * db;
		}
		const th = 0.5 * Math.atan2(2 * cab, va - vb);
		const ca = Math.cos(th), sb = Math.sin(th);
		const proj = new Float64Array(n);
		for (let i = 0; i < n; i++) proj[i] = (As[i] - ma) * ca + (Bs[i] - mb) * sb;
		proj.sort();
		const p0 = pct(proj, 0.02), p1 = pct(proj, 0.98);
		let P = [ma + p0 * ca, mb + p0 * sb], Q = [ma + p1 * ca, mb + p1 * sb];
		if (Math.hypot(Q[0], Q[1]) < Math.hypot(P[0], P[1])) [P, Q] = [Q, P];   // Start: the smaller chroma
		if (Math.hypot(Q[0] - P[0], Q[1] - P[1]) >= this.SIMILAR.colors) this.auto.colors = { start: P, end: Q };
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
		const r = this.range[mode], au = this.auto[mode];
		const aS = au ? au.start : null, aE = au ? au.end : null;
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
		return !r.start && !r.end && !r.flip;
	}

	keepGreyOn(mode = this.mode) { return mode === 'hue' ? true : this.keepGrey[mode]; }

	/** everything the pixel math needs, taken at one moment (also the snapshot of a download) */
	params() {
		const m = this.mode, { start: s, end: e } = this.ends(m);
		const p = { mode: m, keepGrey: this.keepGreyOn(m), valid: false };
		if (s == null || e == null || this.tooSimilar(m, s, e)) return p;
		p.valid = true;
		if (m === 'brightness') { p.l0 = s; p.dl = e - s; }
		else if (m === 'hue') {
			// the arc is Start hue plus signed length; with a seam it never crosses the gap of the image hues
			let len;
			if (this.seam != null) len = ImageGradient.mod(e - this.seam) - ImageGradient.mod(s - this.seam);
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

	setAuto() {
		this.range[this.mode] = { start: null, end: null, flip: false };
		this.changedRange();
		if (!this.params().valid) this.toastNoRange();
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
		this.mode = m;
		this.ip.saveSettings();
		this.dirtyT = true;
		this.refreshTools();
		this.ip.refreshMarkers();
		this.schedule();
		if (this.ip.bitmap && !this.params().valid) this.toastNoRange();
	}

	toastNoRange() { showToast('No range found for ' + this.MODES[this.mode] + ': pick Start and End'); }

	/** markers S and E at the picked spots of the current mode */
	markers() {
		const r = this.range[this.mode], out = [];
		if (r.start) out.push({ key: 'start', x: r.start.x, y: r.start.y, mark: 'S' });
		if (r.end) out.push({ key: 'end', x: r.end.x, y: r.end.y, mark: 'E' });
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
		this.keepGreyBtn.disabled = m === 'hue';
		this.keepGreyBtn.dataset.tooltip = m === 'hue'
			? 'Keep grey is always on in Hue: grey has no hue'
			: 'Keep grey: on, pixels with almost no color stay as they are. Off, they are recolored too';
		// Start / End show the picked color itself; an automatic end shows the color the picture has there
		// (endColors()), and before that is known the plain value of the mode (chipHex())
		const ends = this.ends(m), r = this.range[m];
		const img = this.dirtyT ? null : this.endCache;
		['start', 'end'].forEach(e => {
			const btn = this.endBtns[e], v = ends[e];
			if (v == null) { btn.style.background = ''; btn.style.color = ''; return; }
			const hex = r[e] ? r[e].hex : img ? (e === 'start' ? img.c1 : img.c2) : this.chipHex(m, v);
			btn.style.background = hex;
			btn.style.color = getThemeForColor(hex) === 'light' ? '#000000' : '#ffffff';
		});
		if (!(this.dirtyT && this.endCache)) this.refreshEndsGrad(img);   // while a redraw is pending the strip stays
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

	/** Keep detail on / off */
	setDetail(on) {
		if (on === this.detail) return;
		this.detail = on;
		this.drawn = false;
		this.ip.saveSettings();
		this.refreshTools();
		this.schedule();
	}

	/** button Image colors: Color 1 / Color 2 from the picture, Overdrive 0, Keep detail on */
	reset() {
		const c = this.endColors();
		if (!c) { this.toastNoRange(); return; }
		const switched = !this.detail;
		this.setDetail(true);   // only with Keep detail the picture is exactly the original
		calcform_cmx_setEnds(c.c1, c.c2);
		const now1 = calcform_cmx_current('c1'), now2 = calcform_cmx_current('c2');
		showToast('✓ Image colors: ' + now1 + ' → ' + now2 + ', Overdrive 0' + (switched ? ', Detail on' : ''));
	}

	/** the strip between Start and End: the colors the picture has from Start to End (image colors), drawn
	 *  along the way of the mode in OKLab: a line, in Hue the arc of the hues */
	refreshEndsGrad(img) {
		const el = this.endsGrad;
		if (!el) return;
		const p = img ? this.params() : null;
		if (!p || !p.valid) { el.hidden = true; el.style.background = ''; return; }
		const a = rgbToOklab(hexToRgb(img.c1)), b = rgbToOklab(hexToRgb(img.c2));
		const Ca = Math.hypot(a[1], a[2]), Cb = Math.hypot(b[1], b[2]);
		const stops = [];
		for (let i = 0; i <= 8; i++) {
			const t = i / 8, L = a[0] + (b[0] - a[0]) * t;
			let rgb;
			if (p.mode === 'hue') {
				const h = p.h0 + p.sgn * p.alen * t, C = Ca + (Cb - Ca) * t;
				rgb = oklabToRgb(L, C * Math.cos(h), C * Math.sin(h));
			} else rgb = oklabToRgb(L, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
			stops.push('#' + rgbToColor(rgb));
		}
		stops[0] = img.c1; stops[8] = img.c2;
		el.style.background = 'linear-gradient(90deg,' + stops.join(',') + ')';
		el.hidden = false;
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
		this.canvas.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + s + ')';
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

	/** Keep detail: OKLab shift per gradient position = gradient color minus the color the gradient would have
	 *  with the image colors as Color 1 / Color 2 (same settings). Positions without a shift keep the pixel */
	buildDelta(keepL) {
		const img = this.endCache || (this.endCache = this.calcEnds());
		const same = calcform_cmx_current('c1') === img.c1 && calcform_cmx_current('c2') === img.c2;
		const g = calcform_cmx_gradientColors();
		const r = same ? g : calcform_cmx_gradientColors(img.c1, img.c2);
		const sig = (keepL ? 'L' : '-') + (g.smooth ? 's' : 'b') + g.colors.join('') + '|' + (same ? '' : r.colors.join(''));
		if (this.delta && sig === this.deltaSig) return false;
		const d = new Float32Array(768), nz = new Uint8Array(256);
		if (!same && g.colors.length && r.colors.length) {
			const lab = cols => cols.map(c => rgbToOklab(hexToRgb(c)));
			const G = lab(g.colors), R = lab(r.colors);
			const at = (arr, tb) => arr[g.smooth ? Math.round(tb / 255 * (arr.length - 1)) : Math.min(arr.length - 1, Math.floor(tb / 255 * arr.length))];
			for (let tb = 0; tb < 256; tb++) {
				const a = at(G, tb), b = at(R, tb), o = tb * 3;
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
		const detail = this.detail && p.valid;
		if (detail ? this.buildDelta(this.keepL[this.mode]) : this.buildTable(this.keepL[this.mode])) redraw = true;
		if (!redraw && this.drawn) return;
		const out = this.out.data, src = this.src, n = this.pw * this.ph;
		if (!p.valid) out.set(src);   // no range: the picture is shown unchanged
		else if (detail) ImageGradient.paintDetail(out, src, this.tMap, this.wMap, this.L, this.A, this.B, this.delta, n);
		else ImageGradient.paintAll(out, src, this.tMap, this.wMap, this.Lr, this.Lf, this.table, n);
		this.cctx.putImageData(this.out, 0, 0);
		this.drawn = true;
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
		const detail = this.detail && p.valid;
		if (detail) { this.update(); this.buildDelta(this.keepL[this.mode]); }
		else this.buildTable(this.keepL[this.mode]);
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
				if (p.valid) {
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
