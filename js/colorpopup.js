import { closeColorPlane } from './colorplane.js';
import { adoptBack, adoptInto, colModeSwitch, dockOptionsOnImage, hideTooltip, inp_cmx_ids } from './spectrumstep.js';
/**
 * ColorPopup – the chooser of Color 1 / Color 2 inside the image popup.
 *
 * There is no second chooser: the box "Color 1" / "Color 2" of the app page (fieldset.color-selection with
 * #form-cmx-0 / #form-cmx-1 and its button row) is moved into #col-pop-slot while it is shown and moved back
 * to its exact place when it closes or the other color is shown (adoptInto() / adoptBack()). All ids,
 * listeners, inline handlers, inp_cmx_arr[ix], colModeSwitch[ix], value formats and tooltips stay as they are,
 * so every change runs through the existing path (calcform_cmx_hsl() / calcform_cmx_rgb() →
 * calcform_cmx_dyna()) and the docked gradient and the picture follow live.
 *
 * This class only opens, closes and places: it has no inputs of its own and no color math.
 * Openers: the chips #igr-c1 / #igr-c2 of the gradient view and the hit areas #dock-c1 / #dock-c2, which lie
 * over the Color 1 / Color 2 swatches of the docked gradient (#grd-layout stays inert while docked).
 * Nothing of it is stored: open or closed and the shown color live in memory only.
 *
 * Uses from spectrumstep.js: adoptInto(), adoptBack(), inp_cmx_ids, colModeSwitch, dockOptionsOnImage,
 * hideTooltip(); from colorplane.js: closeColorPlane().
 */
export class ColorPopup {
	constructor(picker) {
		this.ip = picker;
		this.isOpen = false;
		this.ix = 0;               // 0 = Color 1, 1 = Color 2
		this.opener = null;
		this.adopted = null;       // { el, mark } of the moved box
		this.MIN_HIT = 28;         // smallest size of a hit area in both directions (px)
	}

	init() {
		const $ = id => document.getElementById(id);
		this.el = $('col-pop');
		this.slot = $('col-pop-slot');
		this.dialog = this.ip.dialog;
		if (!this.el || !this.slot) return;
		this.chips = [$('igr-c1'), $('igr-c2')];
		this.hits = [$('dock-c1'), $('dock-c2')];
		[0, 1].forEach(ix => {
			if (this.chips[ix]) this.chips[ix].addEventListener('click', () => this.toggle(ix, this.chips[ix]));
			if (this.hits[ix]) this.hits[ix].addEventListener('click', () => this.toggle(ix, this.hits[ix]));
		});
		$('col-pop-close').addEventListener('click', () => this.close(true));
		// the 2D color plane hangs below its row in <body>: it would lose its row when the popup area scrolls
		const closePlane = () => { if (typeof closeColorPlane === 'function') closeColorPlane(); };
		this.dialog.addEventListener('scroll', closePlane, { passive: true });
		this.el.addEventListener('scroll', closePlane, { passive: true });
		window.addEventListener('resize', () => this.placeHits(), { passive: true });
		const layout = $('grd-layout');
		if (layout) layout.addEventListener('scroll', () => this.placeHits(), { passive: true });   // docked column (down / up) scrolls
		this.ready = true;
		this.refresh();
	}

	/** closed → opens with this color; open with this color → closes; open with the other color → shows this one */
	toggle(ix, opener) {
		if (this.isOpen && this.ix === ix) this.close(true);
		else this.open(ix, opener);
	}

	open(ix, opener) {
		if (!this.ready) return;
		if (opener) this.opener = opener;
		if (this.isOpen && this.ix === ix) return;
		hideTooltip();
		if (typeof closeColorPlane === 'function') closeColorPlane();
		const input = document.getElementById(inp_cmx_ids[ix]);
		const box = input && input.closest('fieldset');
		if (!box) return;
		adoptBack(this.adopted);   // the other color goes back to the app page first
		this.adopted = adoptInto(box, this.slot);
		this.ix = ix;
		this.isOpen = true;
		this.el.hidden = false;
		this.dialog.classList.add('has-col-pop');
		this.refresh();
		const btn = colModeSwitch[ix] && colModeSwitch[ix].btn;
		if (btn) btn.focus({ preventScroll: true });
	}

	/** focusBack: to the opener when it is still visible, else to the stage or the drop area */
	close(focusBack) {
		if (!this.isOpen) return;
		hideTooltip();
		if (typeof closeColorPlane === 'function') closeColorPlane();
		adoptBack(this.adopted);
		this.adopted = null;
		this.isOpen = false;
		this.el.hidden = true;
		this.dialog.classList.remove('has-col-pop');
		this.refresh();
		if (!focusBack) return;
		const o = this.opener;
		const visible = o && o.isConnected && !o.hidden && o.getClientRects().length > 0;
		if (visible) o.focus({ preventScroll: true });
		else if (this.ip.isOpen) (this.ip.bitmap ? this.ip.stage : this.ip.drop).focus({ preventScroll: true });
	}

	/** state of the openers: selected / aria-expanded, hit areas shown only while the image popup is open and
	 *  the gradient options popup does not lie over it */
	refresh() {
		if (!this.ready) return;
		const showHits = this.ip.isOpen && !dockOptionsOnImage;
		[0, 1].forEach(ix => {
			const on = this.isOpen && this.ix === ix;
			[this.chips[ix], this.hits[ix]].forEach(b => {
				if (!b) return;
				b.classList.toggle('selected', on);
				b.setAttribute('aria-expanded', String(on));
			});
			if (this.hits[ix]) this.hits[ix].hidden = !showHits;
		});
		this.placeHits();
	}

	/** lay the hit areas over the Color 1 / Color 2 swatches of the docked gradient (overdrive, every direction,
	 *  wrapped rows and Steps ∞, where the swatches are invisible but keep their place) */
	placeHits() {
		if (!this.ready || this.hits[0].hidden) return;
		const layout = document.getElementById('grd-layout');
		if (!layout) return;
		const L = layout.getBoundingClientRect();
		['is-c1', 'is-c2'].forEach((cls, ix) => {
			const hit = this.hits[ix];
			const sw = document.querySelector('#tab-cmx .color-step.' + cls);
			const r = sw && sw.getBoundingClientRect();
			// a swatch outside the visible part of the docked gradient (scrolled column) gets no hit area
			if (!r || r.bottom <= L.top || r.top >= L.bottom || r.right <= L.left || r.left >= L.right) {
				hit.style.visibility = 'hidden';
				return;
			}
			const w = Math.min(Math.max(this.MIN_HIT, r.width), L.width);
			const h = Math.min(Math.max(this.MIN_HIT, r.height), L.height);
			const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
			const left = Math.min(L.right - w, Math.max(L.left, cx - w / 2));
			const top = Math.min(L.bottom - h, Math.max(L.top, cy - h / 2));
			const s = hit.style;
			s.visibility = '';
			s.left = Math.round(left) + 'px';
			s.top = Math.round(top) + 'px';
			s.width = Math.round(w) + 'px';
			s.height = Math.round(h) + 'px';
		});
	}
}
