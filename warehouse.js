/* IoTech Warehouse / MAC Upload — single MAC, camera batch, bulk CSV/Excel. */
(function (global) {
  'use strict';

  const MAC_RE = /^([0-9A-Fa-f]{2}[:.-]?){5}[0-9A-Fa-f]{2}$/;
  const MAC_FIND = /(?:[0-9A-Fa-f]{2}[:.\-]?){5}[0-9A-Fa-f]{2}/;
  const STORE_KEY = 'warehouse';
  const API_BASE = 'https://api.iotechv.com/';

  const DEMO_PRODUCTS = [
    { id: 11, name: 'מתג חשמל', labelEn: 'Power Switch', catalogNum: '5010' },
    { id: 12, name: 'מתג תריס', labelEn: 'Shutter Switch', catalogNum: '5020' },
    { id: 13, name: 'מתג דוד', labelEn: 'Boiler Switch', catalogNum: '5030' },
    { id: 14, name: 'דימר', labelEn: 'Dimmer', catalogNum: '5040' },
    { id: 15, name: 'תריס + תאורה', labelEn: 'Combo Shutter+Light', catalogNum: '5013-4' },
    { id: 16, name: 'מתג 4 לחצנים', labelEn: '4-gang Switch', catalogNum: '5004-4' },
    { id: 17, name: 'מתג 3 לחצנים', labelEn: '3-gang Switch', catalogNum: '5004-3' },
    { id: 18, name: 'אב טיפוס', labelEn: 'Prototype (no catalog)', catalogNum: '' },
  ];

  const state = {
    demoMode: true,
    jwt: '',
    tenantId: null,
    productId: null,
    macs: [],
    colonFormat: true,
    tenants: [],
    products: [],
    tenantQuery: '',
    productQuery: '',
    cameraOn: false,
    torchOn: false,
    torchSupported: false,
    lastRemoved: null,
    lastCsv: '',
    lastResult: null,
    lastSingle: null,
    scanLockUntil: 0,
    lastScanRaw: '',
    loading: false,
    error: '',
    bulkName: '',
    bulkMacs: [],
    bulkSkipped: [],
  };

  let stream = null;
  let detector = null;
  let rafId = 0;
  let html5 = null;
  let audioCtx = null;
  let flashTimer = 0;
  let usingHtml5 = false;

  function $(s, el) { return (el || document).querySelector(s); }
  function $$(s, el) { return Array.from((el || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg, kind) {
    if (typeof global.toast === 'function') global.toast(msg, kind);
  }
  function overlay(o) {
    if (typeof global.pushOverlay === 'function') global.pushOverlay(o);
  }
  function closeTop() {
    if (typeof global.closeTop === 'function') global.closeTop();
  }
  function applyLangSoon() {
    if (typeof global.applyLang === 'function') global.applyLang();
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem('csrdemo.' + STORE_KEY);
      if (!raw) return;
      const v = JSON.parse(raw);
      if (!v || typeof v !== 'object') return;
      state.demoMode = v.demoMode !== false;
      state.jwt = v.jwt || '';
      state.tenantId = v.tenantId ?? null;
      state.productId = v.productId ?? null;
      state.macs = Array.isArray(v.macs) ? v.macs.filter(m => typeof m === 'string') : [];
      state.colonFormat = v.colonFormat !== false;
    } catch (e) { /* ignore corrupt storage */ }
  }

  function saveStore() {
    try {
      localStorage.setItem('csrdemo.' + STORE_KEY, JSON.stringify({
        demoMode: state.demoMode,
        jwt: state.jwt,
        tenantId: state.tenantId,
        productId: state.productId,
        macs: state.macs,
        colonFormat: state.colonFormat,
      }));
    } catch (e) { /* quota / private mode */ }
  }

  function compactMac(s) {
    return String(s || '').replace(/[:.\-\s]/g, '').toUpperCase();
  }
  function prettyMac(s) {
    const c = compactMac(s);
    return c.length === 12 ? c.replace(/(.{2})(?=.)/g, '$1:') : String(s || '').toUpperCase();
  }
  function displayMac(s) {
    return state.colonFormat ? prettyMac(s) : compactMac(s);
  }
  function extractMac(raw) {
    const s = String(raw || '').trim();
    if (MAC_RE.test(s)) return s;
    const m = s.toUpperCase().match(MAC_FIND);
    return m ? m[0] : s;
  }
  function isValidMac(raw) {
    return MAC_RE.test(String(raw || '').trim());
  }
  function macKey(raw) {
    return compactMac(extractMac(raw));
  }

  function selectedTenant() {
    return state.tenants.find(t => String(t.id) === String(state.tenantId)) || null;
  }
  function selectedProduct() {
    return state.products.find(p => String(p.id) === String(state.productId)) || null;
  }
  function productLabel(p) {
    if (!p) return '';
    const lang = (document.documentElement.lang || 'he');
    const name = lang === 'he' ? (p.name || p.labelEn) : (p.labelEn || p.name);
    return (p.catalogNum ? p.catalogNum + ' · ' : '') + name;
  }
  function requireSetup() {
    if (selectedTenant() && selectedProduct()) return true;
    toast('Select a tenant and catalog number first', 'err');
    return false;
  }

  function csvEscape(v) {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function buildCsv(macs) {
    const tenant = selectedTenant();
    const product = selectedProduct();
    const type = product ? product.catalogNum : '';
    const tname = tenant ? tenant.name : '';
    const rows = ['mac,type,tenant'].concat((macs || state.macs).map(m =>
      [prettyMac(m), type, tname].map(csvEscape).join(',')
    ));
    return rows.join('\n') + '\n';
  }

  function downloadCsv(text, name) {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name || 'import.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 500);
  }

  function parseCsvText(text) {
    const rows = [];
    String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).forEach(line => {
      if (!line.trim()) return;
      const cols = [];
      let cur = '', q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') q = false;
          else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { cols.push(cur); cur = ''; }
        else cur += ch;
      }
      cols.push(cur);
      rows.push(cols.map(c => c.trim()));
    });
    return rows;
  }

  function macsFromRows(rows) {
    const macs = [], skipped = [];
    const seen = new Set();
    rows.forEach((cols, idx) => {
      const joined = cols.join(' ');
      if (idx === 0 && /mac/i.test(cols[0] || '') && !isValidMac(extractMac(cols[0] || ''))) return;
      const found = cols.map(extractMac).find(v => isValidMac(v)) || (isValidMac(extractMac(joined)) ? extractMac(joined) : '');
      if (!found) {
        if (joined.trim()) skipped.push(joined.trim());
        return;
      }
      const key = macKey(found);
      if (seen.has(key)) { skipped.push(prettyMac(found) + ' (duplicate)'); return; }
      seen.add(key);
      macs.push(prettyMac(found));
    });
    return { macs, skipped };
  }

  async function parseBulkFile(file) {
    const name = file.name || 'upload';
    const lower = name.toLowerCase();
    if (lower.endsWith('.csv') || lower.endsWith('.txt') || file.type === 'text/csv') {
      const text = await file.text();
      return { name, ...macsFromRows(parseCsvText(text)) };
    }
    if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
      if (!global.XLSX) throw new Error('Excel parser failed to load');
      const buf = await file.arrayBuffer();
      const wb = global.XLSX.read(buf, { type: 'array' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = global.XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false }).map(r => (r || []).map(c => String(c ?? '').trim()));
      return { name, ...macsFromRows(rows) };
    }
    throw new Error('Use a CSV or Excel file');
  }

  const WarehouseAPI = {
    base: API_BASE,
    demoMode() { return state.demoMode; },
    setDemoMode(on) { state.demoMode = !!on; saveStore(); },
    setJwt(token) { state.jwt = String(token || ''); saveStore(); },
    headers() {
      const h = { Accept: 'application/json' };
      if (state.jwt) h.Authorization = 'Bearer ' + state.jwt;
      return h;
    },
    async getJson(path) {
      const res = await fetch(API_BASE + path.replace(/^\//, ''), { headers: this.headers() });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + path);
      return res.json();
    },
    demoTenants() {
      const src = (typeof TENANTS !== 'undefined' && Array.isArray(TENANTS)) ? TENANTS : [];
      return src.map(t => ({ id: t.id, name: t.name })).sort((a, b) => a.name.localeCompare(b.name));
    },
    demoProducts() {
      return DEMO_PRODUCTS.filter(p => p.catalogNum).slice().sort((a, b) => String(a.catalogNum).localeCompare(String(b.catalogNum), undefined, { numeric: true }));
    },
    async tenants() {
      if (state.demoMode) return this.demoTenants();
      const data = await this.getJson('api/v1/tenants');
      const list = Array.isArray(data) ? data : (data.tenants || data.items || []);
      return list.map(t => ({ id: t.id, name: t.name })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    },
    async products() {
      if (state.demoMode) return this.demoProducts();
      const data = await this.getJson('api/v1/products');
      const list = Array.isArray(data) ? data : (data.products || data.items || []);
      return list
        .filter(p => p && p.catalogNum)
        .map(p => ({ id: p.id, name: p.name, labelEn: p.labelEn, catalogNum: p.catalogNum }))
        .sort((a, b) => String(a.catalogNum).localeCompare(String(b.catalogNum), undefined, { numeric: true }));
    },
    parseImportResponse(data, sentMacs) {
      const pick = (obj, keys) => {
        for (const k of keys) if (obj && Array.isArray(obj[k])) return obj[k];
        return null;
      };
      const asMacs = arr => (arr || []).map(x => typeof x === 'string' ? prettyMac(x) : prettyMac(x.mac || x.MAC || x.id || '')).filter(Boolean);
      if (data && typeof data === 'object') {
        const saved = pick(data, ['saved', 'Saved', 'success', 'imported', 'SuccessfullyImported']);
        const already = pick(data, ['alreadyRegistered', 'AlreadyRegistered', 'already', 'duplicates']);
        const failed = pick(data, ['failed', 'Failed', 'errors']);
        if (saved || already || failed) {
          return { saved: asMacs(saved), alreadyRegistered: asMacs(already), failed: asMacs(failed) };
        }
      }
      return { saved: sentMacs.map(prettyMac), alreadyRegistered: [], failed: [] };
    },
    demoImport(macs) {
      const existing = new Set(((typeof DEVICES !== 'undefined' && Array.isArray(DEVICES)) ? DEVICES : []).map(d => compactMac(d.mac)));
      const saved = [], alreadyRegistered = [], failed = [];
      macs.forEach(m => {
        const key = compactMac(m);
        const shown = prettyMac(m);
        if (existing.has(key)) alreadyRegistered.push(shown);
        else if (key.endsWith('00')) failed.push(shown);
        else saved.push(shown);
      });
      return Promise.resolve({ saved, alreadyRegistered, failed });
    },
    async importCsv(csvText, macs) {
      if (state.demoMode) return this.demoImport(macs);
      const blob = new Blob([csvText], { type: 'text/csv' });
      const fd = new FormData();
      fd.append('file', blob, 'import.csv');
      const headers = {};
      if (state.jwt) headers.Authorization = 'Bearer ' + state.jwt;
      const res = await fetch(API_BASE + 'api/v1/devices/import', { method: 'POST', headers, body: fd });
      if (!res.ok) throw new Error('HTTP ' + res.status + ' for api/v1/devices/import');
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('application/json') ? await res.json() : {};
      return this.parseImportResponse(data, macs);
    },
  };

  function beep(ok) {
    try {
      audioCtx = audioCtx || new (global.AudioContext || global.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = ok ? 880 : 220;
      g.gain.value = 0.08;
      o.connect(g); g.connect(audioCtx.destination);
      o.start();
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + (ok ? 0.12 : 0.22));
      o.stop(audioCtx.currentTime + (ok ? 0.13 : 0.24));
    } catch (e) { /* audio optional */ }
  }

  function flash(ok) {
    const frame = $('#whFrame');
    if (!frame) return;
    frame.classList.remove('ok', 'bad');
    frame.classList.add(ok ? 'ok' : 'bad');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => frame.classList.remove('ok', 'bad'), 1000);
  }

  function feedback(ok, msg) {
    beep(ok);
    flash(ok);
    if (msg) toast(msg, ok ? 'ok' : 'err');
  }

  function addMac(raw, source) {
    const candidate = extractMac(raw);
    if (!selectedTenant() || !selectedProduct()) {
      feedback(false, 'Select a tenant and catalog number first');
      return false;
    }
    if (!isValidMac(candidate)) {
      feedback(false, 'Invalid MAC address');
      return false;
    }
    const key = macKey(candidate);
    if (state.macs.some(m => macKey(m) === key)) {
      feedback(false, 'Duplicate MAC — already in this batch');
      return false;
    }
    state.macs.push(displayMac(candidate));
    saveStore();
    feedback(true, 'Added ' + prettyMac(candidate));
    refreshBatch();
    const inp = $('#whMacInput');
    if (inp && source === 'manual') { inp.value = ''; inp.focus(); }
    return true;
  }

  function removeMac(idx) {
    if (idx < 0 || idx >= state.macs.length) return;
    state.lastRemoved = { mac: state.macs[idx], idx };
    state.macs.splice(idx, 1);
    saveStore();
    refreshBatch();
    showUndo();
  }

  function undoRemove() {
    if (!state.lastRemoved) return;
    const { mac, idx } = state.lastRemoved;
    state.macs.splice(Math.min(idx, state.macs.length), 0, mac);
    state.lastRemoved = null;
    saveStore();
    refreshBatch();
    hideUndo();
  }

  function showUndo() {
    const bar = $('#whUndo');
    if (!bar || !state.lastRemoved) return;
    bar.hidden = false;
    bar.querySelector('[data-mac]').textContent = prettyMac(state.lastRemoved.mac);
  }
  function hideUndo() {
    const bar = $('#whUndo');
    if (bar) bar.hidden = true;
  }

  function confirmClear() {
    overlay({
      html: z => '<div class="modal narrow" style="z-index:' + z + '"><div class="dlg-h"><div><div class="t">Clear batch</div><div class="s">This removes every scanned MAC from the current batch.</div></div><button class="iconbtn x" data-close>✕</button></div>'
        + '<div class="dlg-b"><p>Clear ' + state.macs.length + ' scanned MAC address(es)? Tenant and catalog number stay selected.</p></div>'
        + '<div class="dlg-f"><button class="btn" data-close>Cancel</button><button class="btn danger-solid" id="whClearYes">Clear batch</button></div></div>',
      bind: root => {
        $('#whClearYes', root).onclick = () => {
          state.macs = [];
          state.lastRemoved = null;
          saveStore();
          closeTop();
          refreshBatch();
          toast('Batch cleared');
        };
      },
    });
  }

  function resultKind(result) {
    if ((result.saved || []).length) return 'saved';
    if ((result.alreadyRegistered || []).length) return 'already';
    if ((result.failed || []).length) return 'failed';
    return 'failed';
  }

  function singleResultHTML(result, mac) {
    const kind = resultKind(result);
    const title = kind === 'saved' ? 'Saved' : kind === 'already' ? 'Already Registered' : 'Failed';
    const cls = kind === 'saved' ? 'ok' : kind === 'already' ? 'warn' : 'bad';
    return '<div class="wh-single-result ' + cls + '" id="whSingleResult">'
      + '<div class="wh-res-h"><b>' + title + '</b><span class="mono" dir="ltr" data-notr>' + esc(prettyMac(mac)) + '</span></div>'
      + '<div class="small">' + (kind === 'saved'
        ? 'This MAC was uploaded and saved.'
        : kind === 'already'
          ? 'This MAC is already registered.'
          : 'This MAC could not be imported.') + '</div></div>';
  }

  async function uploadSingleMac() {
    if (!requireSetup()) return;
    const inp = $('#whSingleMac');
    const raw = inp ? inp.value : '';
    const candidate = extractMac(raw);
    const box = $('#whSingleResultWrap');
    if (!isValidMac(candidate)) {
      if (box) box.innerHTML = '<div class="wh-single-result bad" id="whSingleResult"><div class="wh-res-h"><b>Failed</b></div><div class="small">Invalid MAC address</div></div>';
      toast('Invalid MAC address', 'err');
      applyLangSoon();
      return;
    }
    const btn = $('#whSingleUpload');
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
    const mac = prettyMac(candidate);
    const csv = buildCsv([mac]);
    try {
      const result = await WarehouseAPI.importCsv(csv, [mac]);
      state.lastCsv = csv;
      state.lastResult = result;
      state.lastSingle = { mac, result };
      if (box) box.innerHTML = singleResultHTML(result, mac);
      if (inp) inp.value = '';
      const kind = resultKind(result);
      toast(kind === 'saved' ? 'Saved ' + mac : kind === 'already' ? 'Already registered ' + mac : 'Failed ' + mac, kind === 'failed' ? 'err' : 'ok');
      applyLangSoon();
    } catch (e) {
      if (box) box.innerHTML = '<div class="wh-single-result bad" id="whSingleResult"><div class="wh-res-h"><b>Failed</b></div><div class="small">' + esc(e && e.message ? e.message : 'network error') + '</div></div>';
      toast('Import failed: ' + (e && e.message ? e.message : 'network error'), 'err');
      applyLangSoon();
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Upload Single MAC'; applyLangSoon(); }
  }

  function confirmImport(macs, title) {
    if (!requireSetup()) return;
    const list = macs || state.macs;
    if (!list.length) {
      toast('Scan or enter at least one MAC', 'err');
      return;
    }
    const csv = buildCsv(list);
    overlay({
      html: z => '<div class="modal mid" style="z-index:' + z + '"><div class="dlg-h"><div><div class="t">' + esc(title || 'Confirm import') + '</div><div class="s">'
        + (state.demoMode ? 'Demo Mode · nothing is sent to any server' : 'POST api/v1/devices/import')
        + '</div></div><button class="iconbtn x" data-close>✕</button></div>'
        + '<div class="dlg-b"><p>Import <b>' + list.length + '</b> device(s) as <b class="mono" dir="ltr">' + esc(selectedProduct().catalogNum) + '</b> under <b>' + esc(selectedTenant().name) + '</b>?</p>'
        + '<div class="lbl">CSV payload · import.csv</div>'
        + '<pre class="wh-csv mono" dir="ltr" data-notr>' + esc(csv) + '</pre></div>'
        + '<div class="dlg-f"><button class="btn" id="whDlCsv">Download CSV</button><span class="spacer"></span><button class="btn" data-close>Cancel</button><button class="btn primary" id="whDoImport">Import batch</button></div></div>',
      bind: root => {
        $('#whDlCsv', root).onclick = () => downloadCsv(csv, 'import.csv');
        $('#whDoImport', root).onclick = () => runImport(csv, list);
      },
    });
  }

  async function runImport(csv, macs) {
    const btn = $('#whDoImport');
    if (btn) { btn.disabled = true; btn.textContent = 'Importing…'; }
    try {
      const result = await WarehouseAPI.importCsv(csv, macs.slice());
      state.lastCsv = csv;
      state.lastResult = result;
      closeTop();
      showResult(result);
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Import batch'; }
      toast('Import failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    }
  }

  function resultBlock(title, list, cls) {
    return '<div class="wh-res ' + cls + '"><div class="wh-res-h"><b>' + title + '</b><span>' + list.length + '</span></div>'
      + (list.length ? '<div class="wh-res-list">' + list.map(m => '<span class="tag mono" dir="ltr" data-notr>' + esc(m) + '</span>').join('') + '</div>' : '<div class="small muted">None</div>')
      + '</div>';
  }

  function showResult(result) {
    overlay({
      html: z => '<div class="modal mid" style="z-index:' + z + '"><div class="dlg-h"><div><div class="t">Import results</div><div class="s">'
        + (state.demoMode ? 'Demo Mode · simulated response' : 'api/v1/devices/import')
        + '</div></div><button class="iconbtn x" data-close>✕</button></div>'
        + '<div class="dlg-b">'
        + resultBlock('Saved', result.saved || [], 'ok')
        + resultBlock('Already Registered', result.alreadyRegistered || [], 'warn')
        + resultBlock('Failed', result.failed || [], 'bad')
        + '</div>'
        + '<div class="dlg-f" style="flex-wrap:wrap">'
        + '<button class="btn" id="whResDl">Download CSV</button>'
        + ((result.failed && result.failed.length) ? '<button class="btn" id="whResRetry">Retry failed items</button>' : '')
        + '<span class="spacer"></span>'
        + '<button class="btn" id="whResNew">Start a new batch</button>'
        + '<button class="btn primary" data-close>Close</button></div></div>',
      bind: root => {
        $('#whResDl', root).onclick = () => downloadCsv(state.lastCsv || buildCsv(), 'import.csv');
        const retry = $('#whResRetry', root);
        if (retry) retry.onclick = () => {
          state.macs = (result.failed || []).map(displayMac);
          saveStore();
          closeTop();
          refreshBatch();
          toast('Failed items restored to the batch');
        };
        $('#whResNew', root).onclick = () => {
          state.macs = [];
          state.lastRemoved = null;
          saveStore();
          closeTop();
          refreshBatch();
          toast('Ready for a new batch');
        };
      },
    });
  }

  function pickerHTML(kind, label, query, items, selectedId, renderItem) {
    const q = query.trim().toLowerCase();
    const filtered = items.filter(it => renderItem(it).toLowerCase().includes(q) || String(it.id).includes(q) || String(it.catalogNum || '').toLowerCase().includes(q));
    const selected = items.find(it => String(it.id) === String(selectedId));
    return '<div class="wh-picker" data-picker="' + kind + '">'
      + '<label class="lbl" for="wh' + kind + 'Search">' + label + '</label>'
      + '<input class="txt" id="wh' + kind + 'Search" placeholder="Search…" value="' + esc(query) + '" autocomplete="off">'
      + (selected ? '<div class="wh-picked">Selected: <b>' + esc(renderItem(selected)) + '</b></div>' : '<div class="wh-picked muted">None selected</div>')
      + '<div class="wh-options" role="listbox">'
      + (filtered.length ? filtered.map(it => '<button type="button" class="wh-opt' + (String(it.id) === String(selectedId) ? ' on' : '') + '" data-pick="' + kind + '" data-id="' + esc(it.id) + '">' + esc(renderItem(it)) + '</button>').join('') : '<div class="empty small">No matches</div>')
      + '</div></div>';
  }

  function refreshBatch() {
    const list = $('#whList');
    const count = $('#whCount');
    const importBtn = $('#whImport');
    if (count) count.textContent = String(state.macs.length);
    if (importBtn) importBtn.disabled = !state.macs.length;
    const clearBtn = $('#whClear');
    if (clearBtn) clearBtn.disabled = !state.macs.length;
    if (!list) return;
    if (!state.macs.length) {
      list.innerHTML = '<div class="empty">No MAC addresses in this batch yet.</div>';
      applyLangSoon();
      return;
    }
    list.innerHTML = state.macs.map((m, i) =>
      '<div class="wh-mac-row"><span class="mono" dir="ltr" data-notr>' + esc(displayMac(m)) + '</span>'
      + '<button type="button" class="btn sm" data-rm="' + i + '" aria-label="Remove MAC">Remove</button></div>'
    ).join('');
    $$('[data-rm]', list).forEach(b => b.onclick = () => removeMac(+b.dataset.rm));
    applyLangSoon();
  }

  function refreshBulk() {
    const box = $('#whBulkPreview');
    const btn = $('#whBulkImport');
    if (btn) btn.disabled = !state.bulkMacs.length;
    if (!box) return;
    if (!state.bulkName) {
      box.innerHTML = '<div class="small muted">Choose a CSV or Excel file from a large shipment.</div>';
      applyLangSoon();
      return;
    }
    box.innerHTML = '<div class="wh-picked">Selected: <b class="mono" dir="ltr" data-notr>' + esc(state.bulkName) + '</b> · <b>' + state.bulkMacs.length + '</b> MAC(s)</div>'
      + (state.bulkMacs.length ? '<div class="wh-res-list" style="margin-top:8px">' + state.bulkMacs.slice(0, 12).map(m => '<span class="tag mono" dir="ltr" data-notr>' + esc(m) + '</span>').join('') + (state.bulkMacs.length > 12 ? '<span class="small muted">+' + (state.bulkMacs.length - 12) + '</span>' : '') + '</div>' : '')
      + (state.bulkSkipped.length ? '<div class="small muted" style="margin-top:8px">Skipped ' + state.bulkSkipped.length + ' row(s) that were not valid MAC addresses.</div>' : '');
    applyLangSoon();
  }

  function bindPickers(main) {
    const tSearch = $('#whtenantSearch', main);
    const pSearch = $('#whproductSearch', main);
    if (tSearch) tSearch.oninput = () => { state.tenantQuery = tSearch.value; rerenderPickers(main); const el = $('#whtenantSearch', main); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } };
    if (pSearch) pSearch.oninput = () => { state.productQuery = pSearch.value; rerenderPickers(main); const el = $('#whproductSearch', main); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } };
    $$('[data-pick]', main).forEach(b => b.onclick = () => {
      if (b.dataset.pick === 'tenant') state.tenantId = isNaN(+b.dataset.id) ? b.dataset.id : +b.dataset.id;
      else state.productId = isNaN(+b.dataset.id) ? b.dataset.id : +b.dataset.id;
      saveStore();
      rerenderPickers(main);
    });
  }

  function rerenderPickers(main) {
    const wrap = $('#whPickers', main);
    if (!wrap) return;
    wrap.innerHTML = pickerHTML('tenant', 'Tenant', state.tenantQuery, state.tenants, state.tenantId, t => t.name)
      + pickerHTML('product', 'Catalog Number', state.productQuery, state.products, state.productId, productLabel);
    bindPickers(main);
    applyLangSoon();
  }

  async function loadCatalog() {
    state.loading = true;
    state.error = '';
    try {
      const [tenants, products] = await Promise.all([WarehouseAPI.tenants(), WarehouseAPI.products()]);
      state.tenants = tenants;
      state.products = products;
      if (state.tenantId != null && !tenants.some(t => String(t.id) === String(state.tenantId))) state.tenantId = null;
      if (state.productId != null && !products.some(p => String(p.id) === String(state.productId))) state.productId = null;
    } catch (e) {
      state.error = e && e.message ? e.message : 'Could not load tenants or products';
      if (!state.tenants.length) state.tenants = WarehouseAPI.demoTenants();
      if (!state.products.length) state.products = WarehouseAPI.demoProducts();
    }
    state.loading = false;
  }

  function stopCamera() {
    state.cameraOn = false;
    state.torchOn = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    detector = null;
    if (html5) {
      const h = html5;
      html5 = null;
      Promise.resolve().then(() => h.stop()).then(() => h.clear()).catch(() => {});
    }
    if (stream) {
      stream.getTracks().forEach(t => t.stop());
      stream = null;
    }
    const video = $('#whVideo');
    if (video) video.srcObject = null;
    usingHtml5 = false;
    const startBtn = $('#whCamStart');
    const stopBtn = $('#whCamStop');
    const torchBtn = $('#whTorch');
    if (startBtn) startBtn.hidden = false;
    if (stopBtn) stopBtn.hidden = true;
    if (torchBtn) { torchBtn.hidden = true; torchBtn.classList.remove('on'); }
    const frame = $('#whFrame');
    if (frame) frame.classList.remove('live');
  }

  async function setTorch(on) {
    try {
      if (usingHtml5 && html5 && html5.applyVideoConstraints) {
        await html5.applyVideoConstraints({ advanced: [{ torch: !!on }] });
        state.torchOn = !!on;
        return;
      }
      const track = stream && stream.getVideoTracks()[0];
      if (!track) return;
      await track.applyConstraints({ advanced: [{ torch: !!on }] });
      state.torchOn = !!on;
    } catch (e) {
      toast('Torch is not available on this camera', 'err');
    }
  }

  function handleDecoded(text) {
    const now = Date.now();
    const raw = String(text || '').trim();
    if (!raw) return;
    if (now < state.scanLockUntil && raw === state.lastScanRaw) return;
    state.lastScanRaw = raw;
    state.scanLockUntil = now + 1400;
    addMac(raw, 'scan');
  }

  async function detectLoop() {
    if (!state.cameraOn || usingHtml5) return;
    const video = $('#whVideo');
    if (video && detector && video.readyState >= 2) {
      try {
        const codes = await detector.detect(video);
        if (codes && codes[0] && codes[0].rawValue) handleDecoded(codes[0].rawValue);
      } catch (e) { /* frame skip */ }
    }
    rafId = requestAnimationFrame(detectLoop);
  }

  async function startHtml5Fallback() {
    if (!global.Html5Qrcode) throw new Error('Scanner library failed to load');
    const reader = $('#whHtml5');
    const video = $('#whVideo');
    if (video) video.hidden = true;
    if (reader) reader.hidden = false;
    html5 = new global.Html5Qrcode('whHtml5');
    usingHtml5 = true;
    await html5.start(
      { facingMode: 'environment' },
      { fps: 8, qrbox: { width: 240, height: 160 }, aspectRatio: 1.333 },
      decoded => handleDecoded(decoded),
      () => {}
    );
    try {
      const caps = html5.getRunningTrackCapabilities && html5.getRunningTrackCapabilities();
      state.torchSupported = !!(caps && caps.torch);
    } catch (e) { state.torchSupported = false; }
  }

  async function startCamera() {
    stopCamera();
    const video = $('#whVideo');
    const reader = $('#whHtml5');
    if (video) video.hidden = false;
    if (reader) reader.hidden = true;
    try {
      if ('BarcodeDetector' in global) {
        try {
          const formats = await global.BarcodeDetector.getSupportedFormats();
          detector = new global.BarcodeDetector({ formats: formats && formats.length ? formats : undefined });
        } catch (e) {
          detector = new global.BarcodeDetector();
        }
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
        video.srcObject = stream;
        video.setAttribute('playsinline', 'true');
        await video.play();
        const track = stream.getVideoTracks()[0];
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        state.torchSupported = !!caps.torch;
        state.cameraOn = true;
        detectLoop();
      } else {
        await startHtml5Fallback();
        state.cameraOn = true;
      }
      const startBtn = $('#whCamStart');
      const stopBtn = $('#whCamStop');
      const torchBtn = $('#whTorch');
      if (startBtn) startBtn.hidden = true;
      if (stopBtn) stopBtn.hidden = false;
      if (torchBtn) torchBtn.hidden = !state.torchSupported;
      const frame = $('#whFrame');
      if (frame) frame.classList.add('live');
    } catch (e) {
      stopCamera();
      toast('Camera unavailable — use manual entry or Simulate Scan', 'err');
    }
  }

  function simulateScan(kind) {
    if (kind === 'invalid') { addMac('NOT-A-MAC', 'sim'); return; }
    if (kind === 'dup' && state.macs.length) { addMac(state.macs[state.macs.length - 1], 'sim'); return; }
    let mac;
    do {
      mac = '08F9E0' + Array.from({ length: 6 }, () => Math.floor(Math.random() * 16).toString(16).toUpperCase()).join('');
    } while (state.macs.some(m => macKey(m) === mac) || mac.endsWith('00'));
    addMac(prettyMac(mac), 'sim');
  }

  function viewHTML() {
    return ''
      + '<div class="wh" id="warehouseView">'
      + '<div class="pagehead"><div><h1>Warehouse / MAC Upload</h1><div class="sub">Upload one MAC now, scan a warehouse batch, or import a CSV / Excel shipment. Replaces the legacy Android warehouse app.</div></div>'
      + '<div class="qa"><span class="tag blue" id="whModeTag">' + (state.demoMode ? 'Demo Mode' : 'Live API') + '</span></div></div>'

      + '<div class="banner info" style="margin-bottom:14px"><span>ℹ</span><div>'
      + (state.demoMode
        ? 'Demo Mode is on. Tenants, products and import results are simulated. Nothing is sent to any server.'
        : 'Live API mode uses <span class="mono" dir="ltr">https://api.iotechv.com/</span> with a Bearer JWT.')
      + '</div></div>'

      + '<div class="card" style="margin-bottom:14px"><div class="card-h"><h2>Tenant and catalog number</h2>'
      + '<label class="wh-switch"><input type="checkbox" id="whDemoToggle" ' + (state.demoMode ? 'checked' : '') + '> Demo Mode</label></div>'
      + '<div class="card-b">'
      + (state.demoMode ? '' : '<label class="lbl" for="whJwt">JWT</label><input class="txt wh-ltr" id="whJwt" dir="ltr" placeholder="Bearer token" value="' + esc(state.jwt) + '" autocomplete="off" style="margin-bottom:12px">')
      + (state.error ? '<div class="banner err"><span>⚠</span><div>' + esc(state.error) + '</div></div>' : '')
      + '<div class="wh-pickers" id="whPickers">'
      + pickerHTML('tenant', 'Tenant', state.tenantQuery, state.tenants, state.tenantId, t => t.name)
      + pickerHTML('product', 'Catalog Number', state.productQuery, state.products, state.productId, productLabel)
      + '</div>'
      + '<label class="wh-switch" style="margin-top:12px"><input type="checkbox" id="whColon" ' + (state.colonFormat ? 'checked' : '') + '> Show MAC addresses with colons</label>'
      + '<div class="small muted" style="margin-top:6px">API: <span class="mono" dir="ltr">GET api/v1/tenants</span> · <span class="mono" dir="ltr">GET api/v1/products</span></div>'
      + '</div></div>'

      + '<div class="wh-modes">'

      + '<section class="card wh-mode" id="whModeSingle"><div class="card-h"><h2>Quick Single-MAC Upload</h2></div><div class="card-b">'
      + '<p class="small muted">For a customer call about one device that missed the bulk Excel upload. Type or paste a single MAC and upload it immediately.</p>'
      + '<form id="whSingleForm" autocomplete="off">'
      + '<label class="lbl" for="whSingleMac">Single MAC</label>'
      + '<input class="txt wh-ltr mono" id="whSingleMac" dir="ltr" inputmode="text" placeholder="AA:BB:CC:DD:EE:FF" spellcheck="false">'
      + '<button class="btn primary wh-single-btn" type="submit" id="whSingleUpload">Upload Single MAC</button>'
      + '</form>'
      + '<div class="small muted" style="margin-top:8px">Uses <span class="mono" dir="ltr">POST api/v1/devices/import</span> with a 1-row CSV. No camera or batch list required.</div>'
      + '<div class="try" style="margin-top:8px"><span>Try:</span>'
      + '<code data-single-try="08:F9:E0:AA:BB:01">08:F9:E0:AA:BB:01</code>'
      + '<code data-single-try="08:F9:E0:57:C5:36">08:F9:E0:57:C5:36</code>'
      + '<code data-single-try="08:F9:E0:00:00:00">08:F9:E0:00:00:00</code></div>'
      + '<div id="whSingleResultWrap">' + (state.lastSingle ? singleResultHTML(state.lastSingle.result, state.lastSingle.mac) : '') + '</div>'
      + '</div></section>'

      + '<section class="card wh-mode" id="whModeScan"><div class="card-h"><h2>Camera batch scanner</h2></div><div class="card-b">'
      + '<p class="small muted">Continuous rear-camera barcode / QR scanning for warehouse phones. Pin this page to the home screen for pocket use.</p>'
      + '<div class="wh-frame" id="whFrame"><video id="whVideo" playsinline muted autoplay></video><div id="whHtml5" hidden></div><div class="wh-reticle" aria-hidden="true"></div></div>'
      + '<div class="wh-cam-actions">'
      + '<button type="button" class="btn primary" id="whCamStart">Start camera</button>'
      + '<button type="button" class="btn" id="whCamStop" hidden>Stop camera</button>'
      + '<button type="button" class="btn" id="whTorch" hidden>Torch</button>'
      + (state.demoMode ? '<button type="button" class="btn" id="whSim">Simulate Scan</button><button type="button" class="btn" id="whSimBad">Simulate invalid</button>' : '')
      + '</div>'
      + '<form class="wh-manual" id="whManual" autocomplete="off">'
      + '<label class="lbl" for="whMacInput">Add MAC to batch</label>'
      + '<div class="wh-manual-row"><input class="txt wh-ltr mono" id="whMacInput" dir="ltr" inputmode="text" placeholder="AA:BB:CC:DD:EE:FF" spellcheck="false">'
      + '<button class="btn" type="submit">Add to batch</button></div>'
      + '<div class="small muted">Accepts 6 hex pairs with optional : . or - separators. Duplicates are ignored regardless of letter case.</div>'
      + '</form></div></section>'

      + '<section class="card wh-mode" id="whModeBulk"><div class="card-h"><h2>Bulk CSV / Excel upload</h2></div><div class="card-b">'
      + '<p class="small muted">For large shipments: choose a CSV or Excel file, review the MAC list, then import.</p>'
      + '<label class="lbl" for="whBulkFile">CSV or Excel file</label>'
      + '<input class="txt" type="file" id="whBulkFile" accept=".csv,.txt,.xlsx,.xls,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">'
      + '<div style="margin-top:10px"><button type="button" class="btn sm" id="whBulkSample">Use a sample CSV</button></div>'
      + '<div id="whBulkPreview" style="margin-top:10px"></div>'
      + '<button type="button" class="btn primary" id="whBulkImport" style="margin-top:12px;width:100%;justify-content:center" disabled>Import file</button>'
      + '</div></section>'

      + '</div>'

      + '<div class="card" style="margin:14px 0"><div class="card-h"><h2>Scanned batch</h2><span class="tag" id="whCountWrap"><b id="whCount">' + state.macs.length + '</b> MAC(s)</span>'
      + '<button type="button" class="btn sm" id="whClear">Clear batch</button></div>'
      + '<div class="wh-undo" id="whUndo" hidden>Removed <span class="mono" dir="ltr" data-mac data-notr></span> <button type="button" class="btn sm" id="whUndoBtn">Undo</button></div>'
      + '<div class="card-b" id="whList"></div></div>'

      + '<div class="wh-dock"><button type="button" class="btn primary" id="whImport">Import batch</button>'
      + '<button type="button" class="btn" id="whDownload">Download CSV</button></div>'
      + '</div>';
  }

  function bindView(main) {
    bindPickers(main);
    refreshBatch();
    refreshBulk();
    if (state.lastRemoved) showUndo();

    const demo = $('#whDemoToggle', main);
    if (demo) demo.onchange = async () => {
      state.demoMode = demo.checked;
      saveStore();
      await loadCatalog();
      render(main);
    };
    const jwt = $('#whJwt', main);
    if (jwt) jwt.onchange = async () => { state.jwt = jwt.value.trim(); saveStore(); await loadCatalog(); render(main); };
    const colon = $('#whColon', main);
    if (colon) colon.onchange = () => {
      state.colonFormat = colon.checked;
      state.macs = state.macs.map(displayMac);
      saveStore();
      refreshBatch();
    };

    $('#whSingleForm', main).onsubmit = e => { e.preventDefault(); uploadSingleMac(); };
    $$('[data-single-try]', main).forEach(c => c.onclick = () => {
      const inp = $('#whSingleMac', main);
      inp.value = c.dataset.singleTry;
      inp.focus();
    });

    $('#whCamStart', main).onclick = () => startCamera();
    $('#whCamStop', main).onclick = () => stopCamera();
    $('#whTorch', main).onclick = async () => {
      await setTorch(!state.torchOn);
      $('#whTorch', main).classList.toggle('on', state.torchOn);
    };
    const sim = $('#whSim', main); if (sim) sim.onclick = () => simulateScan('ok');
    const simBad = $('#whSimBad', main); if (simBad) simBad.onclick = () => simulateScan(state.macs.length ? 'dup' : 'invalid');
    $('#whManual', main).onsubmit = e => {
      e.preventDefault();
      addMac($('#whMacInput', main).value, 'manual');
    };

    $('#whBulkFile', main).onchange = async e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const parsed = await parseBulkFile(file);
        state.bulkName = parsed.name;
        state.bulkMacs = parsed.macs;
        state.bulkSkipped = parsed.skipped;
        refreshBulk();
        toast('Loaded ' + parsed.macs.length + ' MAC(s) from ' + parsed.name);
      } catch (err) {
        state.bulkName = '';
        state.bulkMacs = [];
        state.bulkSkipped = [];
        refreshBulk();
        toast(err && err.message ? err.message : 'Could not read file', 'err');
      }
    };
    $('#whBulkSample', main).onclick = () => {
      state.bulkName = 'shipment-sample.csv';
      state.bulkMacs = ['08:F9:E0:AA:BB:11', '08:F9:E0:57:C5:36', '08:F9:E0:00:00:00'];
      state.bulkSkipped = [];
      refreshBulk();
    };
    $('#whBulkImport', main).onclick = () => confirmImport(state.bulkMacs, 'Confirm file import');

    $('#whClear', main).onclick = () => {
      if (!state.macs.length) { toast('Batch is already empty'); return; }
      confirmClear();
    };
    $('#whUndoBtn', main).onclick = undoRemove;
    $('#whImport', main).onclick = () => confirmImport(state.macs, 'Confirm import');
    $('#whDownload', main).onclick = () => {
      if (!requireSetup()) return;
      if (!state.macs.length) { toast('Scan or enter at least one MAC', 'err'); return; }
      const csv = buildCsv();
      downloadCsv(csv, 'import.csv');
      toast('Downloaded import.csv');
    };
  }

  async function render(main) {
    main.style.padding = '';
    main.style.maxWidth = '';
    if (!state.tenants.length || !state.products.length) {
      main.innerHTML = '<div class="empty">Loading warehouse…</div>';
      await loadCatalog();
    }
    const keepCam = state.cameraOn;
    if (keepCam) stopCamera();
    main.innerHTML = viewHTML();
    bindView(main);
    main.insertAdjacentHTML('beforeend', '<div class="foot-note">IoTech CSR · Light UI refresh demo · Sample data only · Press <b>Esc</b> to close any dialog</div>');
    applyLangSoon();
    if (keepCam) startCamera();
  }

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    const ok = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!ok) return;
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  loadStore();
  registerSW();

  global.WarehouseAPI = WarehouseAPI;
  global.WarehouseScanner = {
    render,
    stop: stopCamera,
    state,
    buildCsv,
    addMac,
    prettyMac,
    compactMac,
    isValidMac,
    macKey,
    parseCsvText,
    macsFromRows,
  };
})(window);
