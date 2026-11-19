import { ImagePicker } from './imagepicker.js';
import { hideTooltip, showToast } from './spectrumstep.js';
/**
 * ImageLibrary – the images loaded last, kept in this browser (IndexedDB "spectrumstep-image", version 2), and
 * the dropdown at the file name in the header of the image popup.
 *
 * Stores: "library" (keyPath id, autoIncrement) holds one record per image with the preview, but without the
 * file; "blobs" (key = id) holds the file exactly as it was loaded. The dropdown reads only "library".
 * Record: { id, title, pasted, hash, bytes, type, w, h, added, used, thumb, markers, range }
 *
 * Nothing of this is part of calcform_cmx_getState(): JSON export, presets, session state and URL stay free of it.
 * Without IndexedDB the popup works with one image: plain title, no dropdown, no error message.
 *
 * Uses from ImagePicker: entryId, title, blob, markers, gradient.getRange(), w / h / origW / origH,
 * choose(), removeEntry(), removeAll(), fileInput, stage; from spectrumstep.js: showToast(), hideTooltip().
 */
export class ImageLibrary {
	constructor(picker) {
		this.ip = picker;
		this.LIB_MAX = 20;             // entries
		this.THUMB_SIDE = 96;          // px, longer side of the preview
		this.DB_NAME = 'spectrumstep-image';
		this.DB_VERSION = 2;

		this.dbPromise = null;
		this.available = false;        // IndexedDB opened: the dropdown exists
		this.isOpen = false;
		this.openSeq = 0;              // guards the asynchronous reading of the list on open
		this.urls = [];                // object URLs of the previews, revoked on close
		this.count = 0;
		this.clearArmed = false;
	}

	/* ───────────────────────── IndexedDB ───────────────────────── */

	db() {
		if (!this.dbPromise) {
			this.dbPromise = new Promise(resolve => {
				let done = false;
				const finish = db => {
					if (db) {
						db.onversionchange = () => { db.close(); this.dbPromise = null; };   // an old tab never blocks an upgrade
						db.onclose = () => { this.dbPromise = null; };
					}
					if (done) {
						// the upgrade was blocked by another tab and went through later: the library is there now
						if (!db) return;
						this.dbPromise = Promise.resolve(db);
						this.available = true;
						this.ip.setUiState();
						if (!this.ip.bitmap) this.ip.restore();
						return;
					}
					done = true;
					this.available = !!db;
					resolve(db);
				};
				try {
					if (!window.indexedDB) { finish(null); return; }
					const rq = indexedDB.open(this.DB_NAME, this.DB_VERSION);
					rq.onupgradeneeded = e => this.upgrade(rq.result, rq.transaction, e.oldVersion);
					rq.onsuccess = () => finish(rq.result);
					rq.onerror = () => finish(null);
					rq.onblocked = () => finish(null);   // meanwhile: one image without library; onsuccess may still follow
				} catch (e) { finish(null); }
			});
		}
		return this.dbPromise;
	}

	/** version 1 kept one image in the store "image" (key "current"): it becomes the first entry */
	upgrade(db, t, oldVersion) {
		if (!db.objectStoreNames.contains('library')) db.createObjectStore('library', { keyPath: 'id', autoIncrement: true });
		if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
		if (oldVersion < 2 && db.objectStoreNames.contains('image')) {
			const rq = t.objectStore('image').get('current');
			rq.onsuccess = () => {
				const old = rq.result;
				if (old && old.blob instanceof Blob) {
					const now = Date.now();
					const rec = {
						title: String(old.title || 'Image'), pasted: old.title === 'Pasted image', hash: '',
						bytes: old.blob.size, type: old.blob.type || '', w: 0, h: 0, added: now, used: now, thumb: null,
						markers: old.markers && typeof old.markers === 'object' ? old.markers : {},
						range: old.range && typeof old.range === 'object' ? old.range : null
					};
					const add = t.objectStore('library').add(rec);
					add.onsuccess = () => {
						t.objectStore('blobs').put(old.blob, add.result);
						db.deleteObjectStore('image');
					};
				} else db.deleteObjectStore('image');
			};
		}
	}

	/** one transaction; resolves with what fn returns (read after completion), rejects with the error */
	async tx(stores, mode, fn) {
		const db = await this.db();
		if (!db) throw new Error('no IndexedDB');
		return new Promise((resolve, reject) => {
			let t, out;
			try {
				t = db.transaction(stores, mode);
				out = fn(t);
			} catch (e) { reject(e); return; }
			t.oncomplete = () => resolve(typeof out === 'function' ? out() : (out && 'result' in out ? out.result : out));
			t.onerror = e => { e.preventDefault(); };
			t.onabort = () => reject(t.error || new Error('aborted'));
		});
	}

	/** every entry, newest used first */
	async list() {
		try {
			const all = await this.tx('library', 'readonly', t => t.objectStore('library').getAll());
			return (all || []).sort((a, b) => (b.used - a.used) || (b.id - a.id));
		} catch (e) { return []; }
	}
	async get(id) {
		try { return await this.tx('library', 'readonly', t => t.objectStore('library').get(id)) || null; } catch (e) { return null; }
	}
	async getBlob(id) {
		try { return await this.tx('blobs', 'readonly', t => t.objectStore('blobs').get(id)) || null; } catch (e) { return null; }
	}

	static isQuota(e) {
		return !!e && (e.name === 'QuotaExceededError' || e.code === 22 || (e.inner && e.inner.name === 'QuotaExceededError'));
	}

	/** a write that fails because the storage is full: the entry with the oldest used goes (never one in keep),
	 *  then the write is tried again, until it works or no other entry is left */
	async write(fn, keep = []) {
		for (;;) {
			try { return await this.tx(['library', 'blobs'], 'readwrite', fn); }
			catch (e) {
				if (!ImageLibrary.isQuota(e)) throw e;
				const victim = (await this.list()).filter(r => !keep.includes(r.id)).pop();
				if (!victim) throw e;
				await this.deleteIds([victim.id]);
			}
		}
	}

	deleteIds(ids) {
		return this.tx(['library', 'blobs'], 'readwrite', t => {
			ids.forEach(id => { t.objectStore('library').delete(id); t.objectStore('blobs').delete(id); });
		});
	}

	/** a new entry with its file; the limit is kept in the same transaction (the new entry is never removed).
	 *  Resolves with the id, null when it could not be stored */
	async add(rec, blob) {
		if (!(await this.db())) return null;
		try {
			return await this.write(t => {
				const lib = t.objectStore('library'), blobs = t.objectStore('blobs');
				let id = null;
				const rq = lib.add(rec);
				rq.onsuccess = () => {
					id = rq.result;
					blobs.put(blob, id);
					const all = lib.getAll();
					all.onsuccess = () => {
						const rest = all.result.filter(r => r.id !== id).sort((a, b) => (b.used - a.used) || (b.id - a.id));
						rest.slice(Math.max(0, this.LIB_MAX - 1)).forEach(r => { lib.delete(r.id); blobs.delete(r.id); });
					};
				};
				return () => id;
			});
		} catch (e) {
			if (ImageLibrary.isQuota(e)) showToast('Could not store the image in this browser');
			return null;
		}
	}

	/** rewrite only the library record of id (fields merged); nothing happens when the entry is gone */
	async update(id, fields) {
		if (id == null) return;
		try {
			await this.write(t => {
				const lib = t.objectStore('library');
				const rq = lib.get(id);
				rq.onsuccess = () => { if (rq.result) lib.put(Object.assign(rq.result, fields)); };
			}, [id]);
		} catch (e) { /* not stored: no message */ }
	}

	async remove(id) {
		try { await this.deleteIds([id]); } catch (e) { /* gone already */ }
	}

	async clear() {
		try {
			await this.tx(['library', 'blobs'], 'readwrite', t => { t.objectStore('library').clear(); t.objectStore('blobs').clear(); });
		} catch (e) { /* no library */ }
	}

	/** the stored entry of the same image: same hash, or (without a hash) same title, bytes and type */
	async findSame(info) {
		const all = await this.list();
		return all.find(r => (info.hash && r.hash)
			? r.hash === info.hash
			: (r.title === info.title && r.bytes === info.bytes && (r.type || '') === (info.type || ''))) || null;
	}

	/* ───────────────────────── entry helpers ───────────────────────── */

	/** SHA-256 of the file bytes as hex; empty without crypto.subtle */
	static async hash(blob) {
		try {
			if (!window.crypto || !crypto.subtle) return '';
			const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
			return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
		} catch (e) { return ''; }
	}

	/** preview from the decoded bitmap: longer side THUMB_SIDE, never enlarged, WebP (PNG where WebP cannot be encoded) */
	makeThumb(bitmap) {
		return new Promise(resolve => {
			try {
				const k = Math.min(1, this.THUMB_SIDE / Math.max(bitmap.width, bitmap.height));
				const c = document.createElement('canvas');
				c.width = Math.max(1, Math.round(bitmap.width * k));
				c.height = Math.max(1, Math.round(bitmap.height * k));
				const x = c.getContext('2d');
				x.imageSmoothingQuality = 'high';
				x.drawImage(bitmap, 0, 0, c.width, c.height);
				c.toBlob(b => { c.width = c.height = 0; resolve(b || null); }, 'image/webp', 0.8);
			} catch (e) { resolve(null); }
		});
	}

	/** clipboard image without a real file name, f.e. pasted-2026-11-15-21-02.png (seconds added when taken) */
	async pastedTitle(type) {
		const ext = ({ 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico' })[type]
			|| ((type || '').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
		const d = new Date(), p = n => String(n).padStart(2, '0');
		const base = 'pasted-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' + p(d.getHours()) + '-' + p(d.getMinutes());
		const titles = new Set((await this.list()).map(r => r.title));
		let t = base + '.' + ext;
		if (titles.has(t)) t = base + '-' + p(d.getSeconds()) + '.' + ext;
		return t;
	}

	static formatBytes(n) {
		if (!(n >= 0)) return '';
		if (n < 1024) return n + ' B';
		if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
		const mb = n / (1024 * 1024);
		return (mb < 10 ? mb.toFixed(1) : Math.round(mb)) + ' MB';
	}
	static sizeText(r) {
		const parts = [];
		if (r.w && r.h) parts.push(r.w + ' × ' + r.h);
		if (r.bytes >= 0) parts.push(ImageLibrary.formatBytes(r.bytes));
		return parts.join(' · ');
	}

	/* ───────────────────────── dropdown ───────────────────────── */

	init() {
		const $ = id => document.getElementById(id);
		this.btn = $('img-lib-btn');
		this.panel = $('img-lib');
		this.listEl = $('img-lib-list');
		this.addBtn = $('img-lib-add');
		this.countEl = $('img-lib-count');
		this.clearBtn = $('img-lib-clear');
		if (!this.btn || !this.panel) return;
		this.countEl.dataset.tooltip = 'The library keeps the ' + this.LIB_MAX + ' images used last in this browser. Older ones are removed automatically';

		this.btn.addEventListener('click', () => { if (this.isOpen) this.close(true); else this.open(); });
		this.btn.addEventListener('keydown', e => {
			if (!this.isOpen && e.key === 'ArrowDown' && !this.btn.disabled) { e.preventDefault(); this.open(); }
		});
		this.addBtn.addEventListener('click', () => { this.close(false); this.ip.fileInput.click(); });
		this.clearBtn.addEventListener('click', () => this.onClear());
		this.listEl.addEventListener('click', e => {
			const del = e.target.closest('.img-lib-del');
			if (del) { this.removeRow(del.closest('.img-lib-row')); return; }
			const main = e.target.closest('.img-lib-main');
			if (main) this.choose(+main.dataset.id);
		});
		this.panel.addEventListener('keydown', e => this.onPanelKey(e));
		// a pointer down outside the panel closes it; on the stage and the backdrop it does nothing else
		document.addEventListener('pointerdown', e => this.onDocPointerDown(e), true);
		document.addEventListener('click', e => {
			const ip = this.ip;
			if (this.swallowClick && performance.now() < this.swallowUntil && (ip.stage.contains(e.target) || e.target === ip.modal)) {
				this.swallowClick = false;
				e.stopPropagation(); e.preventDefault();
				return;
			}
			if (this.clearArmed && !this.clearBtn.contains(e.target)) this.resetClear();
		}, true);
		window.addEventListener('resize', () => { if (this.isOpen) this.size(); });
	}

	/** button state: enabled only with an image and a library */
	refreshButton(hasImage) {
		if (!this.btn) return;
		const on = hasImage && this.available;
		this.btn.disabled = !on;
		this.btn.classList.toggle('is-plain', !on);
		if (!on && this.isOpen) this.close(false);
	}

	size() {
		const d = this.ip.dialog;
		this.panel.style.width = Math.max(160, Math.min(340, d.clientWidth - 16)) + 'px';
		this.panel.style.maxHeight = Math.round(d.clientHeight * 0.7) + 'px';
	}

	async open(focusId) {
		if (this.isOpen || this.btn.disabled) return;
		hideTooltip();
		this.isOpen = true;
		this.btn.setAttribute('aria-expanded', 'true');
		this.ip.hideLoupe();
		this.panel.hidden = false;
		this.size();
		await this.refreshList(focusId);
	}

	/** read the list again (another tab may have changed it) and build the rows */
	async refreshList(focusId, focusIndex) {
		const seq = ++this.openSeq;
		const all = await this.list();
		if (!this.isOpen || seq !== this.openSeq) return;
		this.revokeUrls();
		this.count = all.length;
		const rows = all.map(r => this.row(r));
		this.listEl.replaceChildren(...rows);
		this.countEl.textContent = all.length + ' of ' + this.LIB_MAX;
		this.clearBtn.disabled = !all.length;
		this.resetClear();
		const mains = this.mains();
		let target = null;
		if (focusIndex != null) target = mains[Math.min(focusIndex, mains.length - 1)] || this.addBtn;
		else target = mains.find(m => +m.dataset.id === (focusId != null ? focusId : this.ip.entryId)) || mains[0] || this.addBtn;
		target.focus({ preventScroll: true });
		target.scrollIntoView({ block: 'nearest' });
	}

	row(r) {
		const li = document.createElement('li');
		li.className = 'img-lib-row';
		const shown = r.id === this.ip.entryId;
		li.classList.toggle('selected', shown);
		li.dataset.id = r.id;

		const main = document.createElement('button');
		main.type = 'button';
		main.className = 'img-lib-main';
		main.dataset.id = r.id;
		main.dataset.tooltip = r.title;
		if (shown) main.setAttribute('aria-current', 'true');

		const th = document.createElement('span');
		th.className = 'img-lib-thumb';
		const img = document.createElement('img');
		img.alt = '';
		if (r.thumb instanceof Blob) {
			const url = URL.createObjectURL(r.thumb);
			this.urls.push(url);
			img.src = url;
		} else {
			img.src = 'assets/icons/image-solid-full.svg';
			img.className = 'icon';
			th.classList.add('no-thumb');
		}
		th.appendChild(img);

		const text = document.createElement('span');
		text.className = 'img-lib-text';
		const name = document.createElement('span');
		name.className = 'img-lib-name';
		name.textContent = ImagePicker.middleTruncate(String(r.title || 'Image'), 28);
		const meta = document.createElement('span');
		meta.className = 'img-lib-meta';
		meta.textContent = ImageLibrary.sizeText(r);
		text.append(name, meta);
		main.append(th, text);

		const del = document.createElement('button');
		del.type = 'button';
		del.className = 'img-lib-del icon-only';
		del.setAttribute('aria-label', 'Remove ' + r.title + ' from the library');
		const di = document.createElement('img');
		di.src = 'assets/icons/trash-can-solid-full.svg';
		di.alt = '';
		di.className = 'icon';
		del.appendChild(di);

		li.append(main, del);
		return li;
	}

	revokeUrls() {
		this.urls.forEach(u => URL.revokeObjectURL(u));
		this.urls = [];
	}

	close(focusBtn = false) {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.openSeq++;
		this.resetClear();
		hideTooltip();
		const hadFocus = this.panel.contains(document.activeElement);
		this.panel.hidden = true;
		this.btn.setAttribute('aria-expanded', 'false');
		this.listEl.replaceChildren();
		this.revokeUrls();
		if (focusBtn || (hadFocus && !this.btn.disabled)) this.btn.focus({ preventScroll: true });
	}

	mains() { return Array.from(this.listEl.querySelectorAll('.img-lib-main')); }

	onPanelKey(e) {
		const items = [...this.mains(), this.addBtn, this.clearBtn].filter(b => !b.disabled);
		const cur = document.activeElement;
		let i = items.indexOf(cur);
		if (i < 0 && cur && cur.classList.contains('img-lib-del')) i = items.indexOf(cur.closest('.img-lib-row').querySelector('.img-lib-main'));
		const go = j => { e.preventDefault(); const b = items[j]; if (b) { b.focus({ preventScroll: true }); b.scrollIntoView({ block: 'nearest' }); } };
		if (e.key === 'ArrowDown') go(i < 0 ? 0 : Math.min(items.length - 1, i + 1));
		else if (e.key === 'ArrowUp') go(i < 0 ? 0 : Math.max(0, i - 1));
		else if (e.key === 'Home') go(0);
		else if (e.key === 'End') go(items.length - 1);
		else if (e.key === 'Delete') {
			const row = cur && cur.closest && cur.closest('.img-lib-row');
			if (row) { e.preventDefault(); this.removeRow(row); }
		}
	}

	onDocPointerDown(e) {
		this.swallowClick = false;
		if (!this.isOpen) return;
		const t = e.target;
		if (this.panel.contains(t) || this.btn.contains(t)) return;
		this.close(false);
		const ip = this.ip;
		if (ip.stage.contains(t) || t === ip.modal) {
			// only closes: no pick, no pan, the popup stays open
			e.stopPropagation();
			e.preventDefault();
			this.swallowClick = true;
			this.swallowUntil = performance.now() + 700;
			if (ip.stage.contains(t)) ip.stage.focus({ preventScroll: true });
		}
	}

	choose(id) {
		const shown = id === this.ip.entryId;
		this.close(false);
		if (shown) { this.btn.focus({ preventScroll: true }); return; }
		this.ip.choose(id);
	}

	async removeRow(row) {
		if (!row) return;
		const id = +row.dataset.id;
		const index = this.mains().findIndex(m => +m.dataset.id === id);
		row.remove();
		await this.ip.removeEntry(id, { keepDropdown: true });
		if (this.isOpen) await this.refreshList(null, Math.max(0, index));
	}

	onClear() {
		if (!this.clearArmed) {
			this.clearArmed = true;
			this.clearBtn.classList.add('is-armed');
			this.clearBtn.textContent = 'Remove all ' + this.count + (this.count === 1 ? ' image?' : ' images?');
			return;
		}
		const n = this.count;
		this.resetClear();
		this.close(false);
		this.ip.removeAll(n);
	}

	resetClear() {
		if (!this.clearBtn) return;
		this.clearArmed = false;
		this.clearBtn.classList.remove('is-armed');
		this.clearBtn.textContent = 'Remove all';
	}
}
