/* 보정 작업실 v2.0 — 공통 상태, API 브릿지, 모달/토스트, 창/단축키, 파일 목록 */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

window.APP = {
  tab: 'output',
  state: null,
  sources: [],
  activeSid: null,
  files: [],        // 현재 켜진 소스(또는 선택 소스)의 파일 객체 배열
  curPath: null,    // 현재 선택된 이미지 경로 (탭 간 동기화!)
  excluded: new Set(),
  checked: new Set(),
  perKeys: new Set(),
  cropOv: {},
  recursive: true,
  useGpu: true,
};

function api(fn, ...args) {
  return window.pywebview.api[fn](...args);
}

/* 화면 상태 저장 (앱을 껐다 켜도 유지). localStorage 는 WebView2 개인 모드라 재시작 때 지워짐 */
function uiSave(key, value) {
  try { if (window.pywebview && window.pywebview.api && window.pywebview.api.ui_set) window.pywebview.api.ui_set(key, value); } catch (_) {}
}

function toast(msg, kind = '', action = null) {
  const wrap = $('#toastWrap');
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  const span = document.createElement('span');
  span.textContent = msg;
  el.appendChild(span);
  let alive = true;
  const dismiss = () => {
    if (!alive) return;
    alive = false;
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  };
  if (action && action.label && typeof action.run === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-act';
    btn.textContent = action.label;
    btn.onclick = () => { action.run(); dismiss(); };
    el.appendChild(btn);
  }
  wrap.appendChild(el);
  setTimeout(dismiss, action ? 5200 : 2800);
}

/* 공통 다이얼로그 (NSAlert 스타일, 파괴적 액션 자동 구분, Esc/Enter 지원) */
let _askResolve = null;
function ask(title, msg, { input = false, def = '', okText = '확인', cancelText = '취소', alertOnly = false, destructive = false } = {}) {
  return new Promise(resolve => {
    _askResolve = resolve;
    $('#askTitle').textContent = title;
    $('#askMsg').textContent = msg || '';
    const inp = $('#askInput');
    inp.classList.toggle('hidden', !input);
    inp.value = def;
    const okBtn = $('#askOk');
    okBtn.textContent = okText;
    const isDanger = destructive || /삭제|탈락|제거|버리기/.test(okText);
    okBtn.classList.toggle('btn-bad', isDanger);
    okBtn.classList.toggle('btn-primary', !isDanger);
    $('#askCancel').textContent = cancelText;
    $('#askCancel').classList.toggle('hidden', alertOnly);
    $('#askScrim').classList.add('show');
    if (input) setTimeout(() => { inp.focus(); inp.select(); }, 30);
  });
}
function _closeAsk(ok) {
  if (!_askResolve) return;
  const r = _askResolve; _askResolve = null;
  $('#askScrim').classList.remove('show');
  const inp = $('#askInput');
  if (!inp.classList.contains('hidden')) r(ok ? inp.value : null);
  else r(ok);
}
$('#askOk').onclick = () => _closeAsk(true);
$('#askCancel').onclick = () => _closeAsk(false);
let _askDownOnScrim = false;
$('#askScrim').onpointerdown = e => { _askDownOnScrim = (e.target === $('#askScrim')); };
$('#askScrim').onclick = e => { if (_askDownOnScrim && e.target === $('#askScrim')) _closeAsk(false); _askDownOnScrim = false; };

/* 라이트박스 (원본 크게 보기 — 썸네일 즉시 표시 후 고해상도 업그레이드 + 오류 폴백) */
let _lbItem = null;
let _lbSeq = 0;
function openLightbox(item) {
  _lbItem = item;
  const seq = ++_lbSeq;
  const img = $('#lbImg');
  const fastSrc = item.thumb_url || item.face_url || '';
  const hiSrc = item.raw_url || item.raw || item.after_raw || fastSrc;

  img.onerror = null;
  img.style.visibility = 'visible';
  if (fastSrc && fastSrc !== hiSrc) {
    img.src = fastSrc;
  } else {
    img.src = hiSrc;
  }

  if (hiSrc && hiSrc !== fastSrc) {
    const pre = new Image();
    pre.onload = () => {
      if (_lbSeq === seq && _lbItem === item) img.src = hiSrc;
    };
    pre.onerror = async () => {
      if (_lbSeq !== seq || _lbItem !== item) return;
      if (item.path) {
        try {
          const fresh = await api('raw_url', item.path, 1600);
          if (_lbSeq === seq && fresh) img.src = fresh;
        } catch (_) {}
      }
    };
    pre.src = hiSrc;
  } else if (!hiSrc && item.path) {
    api('raw_url', item.path, 1600).then(u => {
      if (_lbSeq === seq && u) img.src = u;
    }).catch(() => {});
  }

  $('#lbName').textContent = item.name || '';
  $('#lbMeta').textContent = item.score != null
    ? (`${item.score}점` + (item._detail ? ` · ${item._detail}` : ''))
    : (item._detail || '');
  const fromCull = !!item._fromCull;
  if ($('#lbCount')) $('#lbCount').textContent = item._countTxt || '';
  $('#lbGood').classList.toggle('hidden', !fromCull);
  if ($('#lbBcut')) $('#lbBcut').classList.toggle('hidden', !fromCull);
  $('#lbBad').classList.toggle('hidden', !fromCull);
  if ($('#lbNone')) $('#lbNone').classList.toggle('hidden', !fromCull);
  if ($('#lbSep')) $('#lbSep').classList.toggle('hidden', !fromCull);
  if ($('#lbHint')) $('#lbHint').classList.toggle('hidden', !fromCull);
  if ($('#lbPrev')) $('#lbPrev').classList.toggle('hidden', !fromCull);
  if ($('#lbNext')) $('#lbNext').classList.toggle('hidden', !fromCull);
  $('#lightbox').dataset.actual = 'false';
  syncLightboxState();
  $('#lightbox').classList.add('show');
}
function syncLightboxState() {
  if (!_lbItem || !_lbItem._fromCull || !window.CULL || !window.CULL.getState) return;
  const st = window.CULL.getState(_lbItem.path);
  const map = { good: 'pick', bcut: 'hold', bad: 'reject' };
  const cur = map[st] || 'none';
  $$('#lbActions [data-lb-label]').forEach(b => {
    b.setAttribute('aria-pressed', String(b.dataset.lbLabel === cur));
  });
  const badge = $('#lbCullBadge');
  if (badge) {
    const names = { pick: '채택', hold: 'B컷', reject: '탈락' };
    badge.innerHTML = cur !== 'none'
      ? `<span class="cull-pill" data-label="${cur}">${names[cur]}</span>`
      : `<span class="cull-none-tag">미분류</span>`;
  }
}
window.syncLightboxState = syncLightboxState;
let _lbAutoTimer = null;
function _lbApplyCull(label) {
  if (!_lbItem || !window.CULL) return;
  const targetPath = _lbItem.path;
  window.CULL.setLabel(targetPath, label);
  syncLightboxState();
  clearTimeout(_lbAutoTimer);
  // 오토세이버 보관함처럼 채택/B컷/탈락 선택 시 160ms 후 자동으로 다음 장으로 넘김
  if (label && window.CULL.stepLightbox) {
    _lbAutoTimer = setTimeout(() => {
      if (_lbItem && _lbItem.path === targetPath) window.CULL.stepLightbox(targetPath, 1);
    }, 160);
  }
}
function closeLightbox() {
  clearTimeout(_lbAutoTimer);
  _lbSeq++;
  $('#lightbox').classList.remove('show');
  $('#lightbox').dataset.actual = 'false';
  $('#lbImg').src = '';
  _lbItem = null;
}
$('#lbClose').onclick = closeLightbox;
if ($('#lbStage')) {
  $('#lbStage').onclick = e => {
    if (e.target.closest('#lbImg')) {
      const box = $('#lightbox');
      box.dataset.actual = String(box.dataset.actual !== 'true');
    } else {
      closeLightbox();
    }
  };
}
if ($('#lbPrev')) $('#lbPrev').onclick = () => { if (_lbItem && window.CULL && window.CULL.stepLightbox) window.CULL.stepLightbox(_lbItem.path, -1); };
if ($('#lbNext')) $('#lbNext').onclick = () => { if (_lbItem && window.CULL && window.CULL.stepLightbox) window.CULL.stepLightbox(_lbItem.path, 1); };
$('#lbGood').onclick = () => _lbApplyCull('good');
if ($('#lbBcut')) $('#lbBcut').onclick = () => _lbApplyCull('bcut');
$('#lbBad').onclick = () => _lbApplyCull('bad');
if ($('#lbNone')) $('#lbNone').onclick = () => _lbApplyCull(null);
$('#lbNai').onclick = () => { if (_lbItem) { const p = _lbItem.path; closeLightbox(); jumpToNai(p); } };
if ($('#lbBrush')) $('#lbBrush').onclick = () => { if (_lbItem) { const p = _lbItem.path; closeLightbox(); jumpToBrush(p); } };

/* 확대·축소 공용 규칙 (포토샵처럼 넓게): 화면 맞춤의 10% ~ 3200%.
   - 맞춤보다 더 작게 줄일 수 있다 (그림 둘레에 회색 여백이 넓어짐).
   - 맞춤(1배)을 지나칠 때는 한 번 멈춘다. 가운데로 되돌아오므로 그림을 잃어버리지 않는다.
   - 마우스 위치가 없으면(버튼·단축키) 화면 가운데를 기준으로 확대·축소한다. */
const ZOOM_MIN = 0.1, ZOOM_MAX = 32;
function zoomIsFit(s) { return Math.abs(s - 1) < 0.011; }
function zoomNormView(v) {
  const scale = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(v && v.scale) || 1));
  if (zoomIsFit(scale)) return { scale: 1, tx: 0, ty: 0 };
  return { scale, tx: Number(v.tx) || 0, ty: Number(v.ty) || 0 };
}
function zoomStep(view, nextScale, mx, my) {
  const prev = view.scale || 1;
  let s = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(nextScale) || 1));
  const crossed = (prev > 1.011 && s < 1) || (prev < 0.989 && s > 1);
  if (crossed || Math.abs(s - 1) < 0.02) return { scale: 1, tx: 0, ty: 0 };
  const ax = mx == null ? 0 : mx, ay = my == null ? 0 : my;
  const ratio = s / prev;
  return { scale: s, tx: ax - (ax - view.tx) * ratio, ty: ay - (ay - view.ty) * ratio };
}
window.ZOOM_MIN = ZOOM_MIN; window.ZOOM_MAX = ZOOM_MAX;
window.zoomIsFit = zoomIsFit; window.zoomNormView = zoomNormView; window.zoomStep = zoomStep;

/* 줌 & 비교 슬라이더 공용 헬퍼 */
class CompareZoomer {
  constructor({ wrap, inner, divider, clip, pctEl, onSplit }) {
    this.wrap = wrap; this.inner = inner; this.divider = divider; this.clip = clip; this.pctEl = pctEl;
    this.scale = 1; this.tx = 0; this.ty = 0; this.split = 0.5; this.holdOrig = false;
    this._drag = null; this.onSplit = onSplit;
    this._bind();
    // 그림이 바뀌거나 창 크기가 바뀌면 배율(%) 표시도 다시 계산
    if (this.inner) this.inner.addEventListener('load', () => this.apply(), true);
    if (this.wrap && window.ResizeObserver) new ResizeObserver(() => this.apply()).observe(this.wrap);
  }
  _bind() {
    if (this.divider) {
      this.divider.onpointerdown = e => {
        e.stopPropagation();
        this.divider.setPointerCapture(e.pointerId);
        this._drag = 'split';
      };
      this.divider.onpointermove = e => {
        if (this._drag !== 'split') return;
        const r = this.inner.getBoundingClientRect();
        this.setSplit((e.clientX - r.left) / Math.max(r.width, 1));
      };
      this.divider.onpointerup = () => { this._drag = null; };
    }
    this.wrap.addEventListener('wheel', e => {
      if (e.target.closest('.zoom-bar')) return;
      e.preventDefault();
      const f = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      this.zoomAt(this.scale * f, e.clientX, e.clientY);
    }, { passive: false });
    this.wrap.addEventListener('pointerdown', e => {
      if ((window.__spaceGrab && e.button === 0) || e.button === 1) {
        if (e.target.closest('.zoom-bar')) return;
        e.preventDefault();
        e.stopPropagation();
        this._drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty };
        document.body.classList.add('space-grabbing');
        this.wrap.setPointerCapture(e.pointerId);
      }
    }, true);
    this.wrap.addEventListener('pointerdown', e => {
      if (e.target.closest('.cmp-divider, .zoom-bar, canvas, .pin-dot, .pin-layer.click-place, .pin-layer.brush-paint')) return;
      if (e.button !== 0 || zoomIsFit(this.scale)) return;
      this._drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty };
      this.wrap.setPointerCapture(e.pointerId);
    });
    this.wrap.addEventListener('pointermove', e => {
      if (!this._drag || this._drag === 'split') return;
      this.tx = this._drag.tx + (e.clientX - this._drag.x);
      this.ty = this._drag.ty + (e.clientY - this._drag.y);
      this.apply();
    });
    const endDrag = () => {
      if (this._drag !== 'split') {
        this._drag = null;
        document.body.classList.remove('space-grabbing');
      }
    };
    this.wrap.addEventListener('pointerup', endDrag);
    this.wrap.addEventListener('pointercancel', endDrag);
  }
  setSplit(v) {
    this.split = Math.max(0, Math.min(1, v));
    this.applySplit();
    if (this.onSplit) this.onSplit(this.split);
  }
  setHoldOrig(on) { this.holdOrig = !!on; this.applySplit(); }
  applySplit() {
    if (!this.clip || !this.divider) return;
    const pct = this.holdOrig ? 100 : (this.split * 100);
    this.clip.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    this.divider.style.left = pct + '%';
    if (this.wrap) {
      const pBefore = this.wrap.querySelector('.split-pill.before');
      const pAfter = this.wrap.querySelector('.split-pill.after');
      if (pBefore) pBefore.style.opacity = pct < 10 ? '0' : '1';
      if (pAfter) pAfter.style.opacity = pct > 90 ? '0' : '1';
    }
  }
  zoomAt(nextScale, clientX, clientY) {
    let mx = null, my = null;
    if (this.wrap && clientX != null && clientY != null) {
      const wr = this.wrap.getBoundingClientRect();
      mx = clientX - (wr.left + wr.width * 0.5);
      my = clientY - (wr.top + wr.height * 0.5);
    }
    const v = zoomStep(this, nextScale, mx, my);
    this.scale = v.scale; this.tx = v.tx; this.ty = v.ty;
    this.apply();
  }
  setScale(s) {
    this.zoomAt(s, null, null);
  }
  fit() { this.scale = 1; this.tx = 0; this.ty = 0; this.apply(); }
  oneToOne(natW) {
    const r = this.inner.getBoundingClientRect();
    const baseW = r.width / this.scale;
    if (natW && baseW > 10) this.setScale(natW / baseW);
    else this.setScale(2);
  }
  apply() {
    this.inner.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})`;
    if (this.pctEl) this.pctEl.textContent = zoomPctText(this.inner, this.scale);
  }
}
window.CompareZoomer = CompareZoomer;

/* 미리보기 배율 표시: 미리보기(macOS)처럼 '실제 픽셀 대비 %'로 보여 준다.
   (예전엔 화면 맞춤일 때 '맞춤'이라고만 떠서 옆의 [맞춤] 버튼과 똑같은 글자가 두 번 보였음) */
function zoomPctText(inner, scale) {
  const el = inner && inner.querySelector(':scope > img, :scope > canvas');
  const nat = el ? (el.naturalWidth || el.width || 0) : 0;
  const shown = el ? el.clientWidth * scale : 0;
  if (!nat || !shown) return zoomIsFit(scale) ? '맞춤' : Math.round(scale * 100) + '%';
  return Math.max(1, Math.round(shown / nat * 100)) + '%';
}
window.zoomPctText = zoomPctText;

/* 탭 전환 */
function switchTab(tab) {
  APP.tab = tab;
  try { localStorage.setItem('retouch_last_tab', tab); } catch (_) {}
  if (window.__rtBooted) uiSave('last_tab', tab);
  ['#naiBrushCursor', '#rtBrushCursor', '#liqCursor', '#brushCursor'].forEach(id => {
    const c = $(id);
    if (c) c.style.display = 'none';
  });
  $$('#mainNav .nav-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.tab-view').forEach(s => s.classList.toggle('active', s.id === 'tab-' + tab));
  renderActiveStrip();
  if (tab === 'output' && window.OUTPUT) window.OUTPUT.onEnter();
  if (tab === 'cull' && window.CULL) window.CULL.onEnter();
  if (tab === 'nai' && window.NAI) window.NAI.onEnter();
  if (tab === 'retouch' && window.RETOUCH) window.RETOUCH.onEnter();
  if (tab === 'crop' && window.CROP) window.CROP.onEnter();
  if (tab === 'review' && window.REVIEW) window.REVIEW.onEnter();
}
window.switchTab = switchTab;

async function jumpToNai(path, mode = null, tool = null) {
  if (path) APP.curPath = path;
  const switchingPath = !!(path && window.NAI && window.NAI.getLoadedPath && window.NAI.getLoadedPath() !== path);
  if (mode && window.NAI && window.NAI.setFixMode) {
    await window.NAI.setFixMode(mode, tool, switchingPath);
  }
  if (APP.tab !== 'nai') {
    switchTab('nai');
  } else if (window.NAI) {
    await window.NAI.selectPath(path || APP.curPath, false);
  }
}
window.jumpToNai = jumpToNai;

function jumpToLiquify(path, tool) {
  if (tool === 'erase') {
    jumpToNai(path, 'shine');
    return;
  }
  jumpToNai(path, 'liquify', tool);
}
window.jumpToLiquify = jumpToLiquify;

function jumpToBrush(path, tool) {
  jumpToNai(path, tool === 'shine' ? 'shine' : 'brush', tool);
}
window.jumpToBrush = jumpToBrush;

$$('#mainNav .nav-tab').forEach(b => { b.onclick = () => switchTab(b.dataset.tab); });

/* macOS 파란 슬라이더 채움(--p) 자동 동기화 + 수치 클릭 시 숫자 직접 입력 (99% 같은 미세 조정 지원!) */
function syncRangeFill(el) {
  if (!el || el.type !== 'range') return;
  const mn = parseFloat(el.min || 0), mx = parseFloat(el.max || 100), v = parseFloat(el.value || 0);
  const pct = mx > mn ? Math.max(0, Math.min(100, ((v - mn) / (mx - mn)) * 100)) : 0;
  el.style.setProperty('--p', pct.toFixed(1) + '%');
}
function syncAllRangeFills() {
  $$('input[type="range"]').forEach(syncRangeFill);
}
window.syncRangeFill = syncRangeFill;
window.syncAllRangeFills = syncAllRangeFills;
document.addEventListener('input', e => { if (e.target && e.target.type === 'range') syncRangeFill(e.target); });
// 슬라이더 조작 후 포커스가 남아 방향키(←/→)를 누를 때 불투명도 등 슬라이더 값이 몰래 바뀌는 현상 방지
document.addEventListener('pointerup', e => {
  const act = document.activeElement;
  if (act && act.tagName === 'INPUT' && act.type === 'range') act.blur();
}, true);
document.addEventListener('change', e => {
  if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'range') e.target.blur();
}, true);

/* 모든 슬라이더 수치(.sl-val 또는 #setCutVal)를 클릭하면 숫자로 직접 입력 가능 */
function findLinkedRange(valEl) {
  // 1) 같은 .sl-row 안의 range
  const slRow = valEl.closest('.sl-row');
  if (slRow) {
    const r = slRow.querySelector('input[type="range"]');
    if (r) return r;
  }
  // 2) 고급 변형처럼 바로 다음 형제가 range인 경우 (.row-between 다음 input[type=range])
  const parentRow = valEl.closest('.row-between, .row');
  if (parentRow) {
    const inside = parentRow.querySelector('input[type="range"]');
    if (inside) return inside;
    const nxt = parentRow.nextElementSibling;
    if (nxt && nxt.tagName === 'INPUT' && nxt.type === 'range') return nxt;
  }
  return null;
}

document.addEventListener('click', e => {
  const valEl = e.target.closest('.sl-val, #setCutVal');
  if (!valEl || valEl.dataset.customEdit || valEl.querySelector('input')) return;
  const rng = findLinkedRange(valEl);
  if (!rng) return;

  const rawTxt = (valEl.textContent || '').trim();
  const isPct = rawTxt.endsWith('%');
  const mn = parseFloat(rng.min || 0);
  const mx = parseFloat(rng.max || 100);
  // 0..1 계열(최대값 <= 2)인데 표시가 %이면 100배 단위로 입력받고 100으로 나눠 반영
  const pctScale = isPct && mx <= 2.5 ? 100 : 1;
  const curNum = parseFloat(rng.value || 0) * pctScale;
  const dispInit = pctScale === 100 ? String(Math.round(curNum * 10) / 10) : String(Math.round(curNum * 1000) / 1000);

  const origText = valEl.textContent;
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'sl-val-edit';
  inp.value = dispInit;
  inp.title = '숫자 입력 후 Enter (Esc 취소)';
  valEl.textContent = '';
  valEl.appendChild(inp);
  inp.focus();
  inp.select();

  let done = false;
  const commit = apply => {
    if (done) return;
    done = true;
    const vStr = inp.value.trim().replace(/[%°점]/g, '');
    inp.remove();
    if (!apply || vStr === '' || Number.isNaN(Number(vStr))) {
      valEl.textContent = origText;
      return;
    }
    let num = parseFloat(vStr) / pctScale;
    num = Math.max(mn, Math.min(mx, num));
    // 슬라이더 step이 0.02/0.05라도 99%(0.99) 같은 정밀 숫자를 그대로 유지!
    if (!rng.dataset.origStep) rng.dataset.origStep = rng.step || 'any';
    rng.step = 'any';
    rng.value = String(num);
    syncRangeFill(rng);
    rng.dispatchEvent(new Event('input', { bubbles: true }));
    rng.dispatchEvent(new Event('change', { bubbles: true }));
    // 사용자가 다시 마우스로 슬라이더를 끌 때만 원래 step 복원
    rng.addEventListener('pointerdown', () => {
      if (rng.dataset.origStep) rng.step = rng.dataset.origStep;
    }, { once: true });
  };

  inp.onkeydown = ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
  };
  inp.onblur = () => commit(true);
});

/* 소스 목록 렌더 & 파일 동기화 (macOS Finder 스타일 — 파란 체크박스 벽 제거, 호버 시 포함/제외·삭제 아이콘) */
const SVG_ALL = '<svg class="src-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1.6"/><rect width="7" height="7" x="14" y="3" rx="1.6"/><rect width="7" height="7" x="14" y="14" rx="1.6"/><rect width="7" height="7" x="3" y="14" rx="1.6"/></svg>';
const SVG_FOLDER = '<svg class="src-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const SVG_FILE = '<svg class="src-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2.4"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>';
const SVG_EYE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>';
const SVG_EYE_OFF = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/></svg>';
const SVG_X = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

function renderSources() {
  const list = $('#srcList');
  const srcs = APP.sources || [];
  let totalAll = 0, totalAct = 0;
  srcs.forEach(s => { if (s.on) { totalAll += s.count; totalAct += s.active_count; } });
  $('#sideTotal').textContent = srcs.length
    ? (totalAct === totalAll ? `총 ${totalAll.toLocaleString()}장` : `${totalAct.toLocaleString()} / ${totalAll.toLocaleString()}장`)
    : '0장';

  const activeSrc = srcs.find(s => s.id === APP.activeSid) || null;
  if ($('#ttlName')) {
    $('#ttlName').textContent = activeSrc ? activeSrc.name : (srcs.length > 1 ? '전체 폴더' : (srcs[0]?.name || '보정 작업실'));
  }
  if ($('#ttlSub')) {
    $('#ttlSub').textContent = srcs.length
      ? `${srcs.length}개 항목 · ${totalAct === totalAll ? totalAll.toLocaleString() + '장' : totalAct.toLocaleString() + '/' + totalAll.toLocaleString() + '장'}`
      : '폴더를 추가해 주세요';
  }

  const nExcl = APP.excluded.size;
  $('#exclRow').classList.toggle('hidden', nExcl === 0);
  $('#exclInfo').textContent = `제외됨 ${nExcl}장`;

  if (!srcs.length) {
    list.innerHTML = '<div class="sb-empty-hint">폴더나 이미지를 끌어다 놓거나<br>위의 + 버튼으로 추가하세요</div>';
    return;
  }
  list.innerHTML = '';

  if (srcs.length > 1) {
    const allRow = document.createElement('div');
    allRow.className = 'src-item' + (APP.activeSid === null ? ' active' : '');
    const allCt = totalAct === totalAll ? `${totalAll}` : `${totalAct}/${totalAll}`;
    allRow.innerHTML = `${SVG_ALL}<span class="src-name">전체 폴더</span><span class="src-ct">${allCt}</span>`;
    allRow.onclick = async () => {
      APP.activeSid = null;
      renderSources();
      if (window.RETOUCH) window.RETOUCH.syncFolderScope();
      await refreshFiles(null);
    };
    list.appendChild(allRow);
  }

  srcs.forEach(s => {
    const el = document.createElement('div');
    el.className = 'src-item' + (APP.activeSid === s.id ? ' active' : '') + (s.on ? '' : ' off') + (_justAddedIds.has(s.id) ? ' just-added' : '');
    const countTxt = s.active_count === s.count ? `${s.count}` : `${s.active_count}/${s.count}`;
    el.innerHTML = `
      ${s.kind === 'files' ? SVG_FILE : SVG_FOLDER}
      <span class="src-name" title="${s.path}">${s.name}</span>
      ${s.cfg ? `<span class="src-cfg-tag">${s.cfg.preset || '개별'}</span>` : ''}
      <span class="src-ct">${countTxt}</span>
      <div class="src-row-acts">
        <button class="src-mini-btn" data-act="toggle" data-tip="${s.on ? '작업에서 잠시 제외' : '작업에 다시 포함'}">${s.on ? SVG_EYE : SVG_EYE_OFF}</button>
        <button class="src-mini-btn del" data-act="del" data-tip="목록에서 빼기">${SVG_X}</button>
      </div>
    `;
    el.querySelector('[data-act="toggle"]').onclick = async e => {
      e.stopPropagation();
      APP.sources = await api('toggle_source', s.id, !s.on);
      await refreshFiles(APP.activeSid);
    };
    el.querySelector('[data-act="del"]').onclick = async e => {
      e.stopPropagation();
      APP.sources = await api('remove_source', s.id);
      if (APP.activeSid === s.id) APP.activeSid = null;
      await refreshFiles(APP.activeSid);
    };
    el.onclick = async () => {
      APP.activeSid = s.id;
      renderSources();
      if (window.RETOUCH) window.RETOUCH.syncFolderScope();
      await refreshFiles(s.id);
    };
    list.appendChild(el);
  });
}

let _refreshSeq = 0;
let _filesVer = 0;
const _stripVer = { '#naiStrip': -1, '#rtStrip': -1, '#cpStrip': -1 };
const _stripObs = {};

async function refreshFiles(focusSid = null) {
  const seq = ++_refreshSeq;
  renderSources();
  const files = await api('list_files', focusSid);
  if (seq !== _refreshSeq) return; // 더 최신 폴더 변경이 있으면 이전 응답 폐기!
  APP.files = files || [];
  _filesVer++;
  if (!APP.files.some(f => f.path === APP.curPath)) {
    const firstActive = APP.files.find(f => !f.excluded) || APP.files[0];
    APP.curPath = firstActive ? firstActive.path : null;
  }
  renderActiveStrip(true);
  if (APP.tab === 'cull' && window.CULL) window.CULL.onFilesChanged();
  if (APP.tab === 'retouch' && window.RETOUCH) window.RETOUCH.onFilesChanged();
  if (APP.tab === 'nai' && window.NAI) window.NAI.onFilesChanged();
  if (APP.tab === 'crop' && window.CROP) window.CROP.onFilesChanged();
}
window.refreshFiles = refreshFiles;

/* 지연 로딩 필름스트립 렌더러 (보이는 탭만 렌더 + IntersectionObserver로 뷰포트 주변만 썸네일 로드!) */
function renderFilmstrip(containerId, onSelect, force = false) {
  const box = $(containerId);
  if (!box) return;
  if (!force && _stripVer[containerId] === _filesVer) {
    syncStripActive();
    return;
  }
  _stripVer[containerId] = _filesVer;
  if (_stripObs[containerId]) {
    _stripObs[containerId].disconnect();
    delete _stripObs[containerId];
  }
  box.innerHTML = '';
  if (!APP.files.length) return;

  const obs = new IntersectionObserver(entries => {
    entries.forEach(en => {
      if (!en.isIntersecting) return;
      const im = en.target;
      if (im.dataset.src) {
        im.src = im.dataset.src;
        delete im.dataset.src;
      }
      obs.unobserve(im);
    });
  }, { root: box, rootMargin: '280px' });
  _stripObs[containerId] = obs;

  const frag = document.createDocumentFragment();
  const isNaiStrip = (containerId === '#naiStrip');
  let lastChkIdx = -1;
  APP.files.forEach((f, idx) => {
    const d = document.createElement('div');
    const isChk = isNaiStrip && APP.checked.has(f.path);
    d.className = 'fth' + (f.path === APP.curPath ? ' active' : '') + (APP.excluded.has(f.path) ? ' excluded' : '') + (isChk ? ' checked' : '');
    d.dataset.path = f.path;
    d.title = `${f.name} (${idx + 1}/${APP.files.length})`;
    d.innerHTML = `
      <img data-src="${f.thumb}" alt="">
      <div class="fth-name">${f.name}</div>
      ${APP.perKeys.has(f.path) ? '<span class="fth-dot edited" title="개별 손보기 있음"></span>' : ''}
      ${APP.cropOv[f.path] ? '<span class="fth-dot adj" style="right:14px;" title="자르기 위치 조정됨"></span>' : ''}
      <button class="fth-x" title="이 장 포함/제외 (X)">${APP.excluded.has(f.path) ? '+ 포함' : '×'}</button>
      ${isNaiStrip ? '<button type="button" class="fth-chk" title="일괄 재생성 체크 (Shift+클릭 범위 선택)">✓</button>' : ''}
    `;
    obs.observe(d.querySelector('img'));
    d.querySelector('.fth-x').onclick = async e => {
      e.stopPropagation();
      await toggleExcludePath(f.path);
    };
    const chkBtn = d.querySelector('.fth-chk');
    if (chkBtn) {
      chkBtn.onclick = e => {
        e.stopPropagation();
        const want = !APP.checked.has(f.path);
        if (e.shiftKey && lastChkIdx >= 0) {
          const a = Math.min(lastChkIdx, idx), b = Math.max(lastChkIdx, idx);
          for (let k = a; k <= b; k++) {
            const p = APP.files[k].path;
            if (want) APP.checked.add(p); else APP.checked.delete(p);
          }
        } else {
          if (want) APP.checked.add(f.path); else APP.checked.delete(f.path);
        }
        lastChkIdx = idx;
        $$('#naiStrip .fth').forEach(el => el.classList.toggle('checked', APP.checked.has(el.dataset.path)));
        if (window.NAI && window.NAI.onCheckedChanged) window.NAI.onCheckedChanged();
      };
    }
    d.onclick = async () => {
      if (f.path === APP.curPath) return;
      if (APP.tab === 'nai' && window.NAI && window.NAI.confirmDiscardIfDirty) {
        const ok = await window.NAI.confirmDiscardIfDirty();
        if (!ok) return;
      }
      APP.curPath = f.path;
      syncStripActive();
      onSelect(f.path);
    };
    frag.appendChild(d);
  });
  box.appendChild(frag);
  syncStripActive();
  if (isNaiStrip && window.NAI && window.NAI.onCheckedChanged) window.NAI.onCheckedChanged();
}

function syncStripActive() {
  $$('.filmstrip .fth').forEach(el => {
    const act = el.dataset.path === APP.curPath;
    el.classList.toggle('active', act);
    el.classList.toggle('excluded', APP.excluded.has(el.dataset.path));
    if (act) el.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' });
  });
}
window.syncStripActive = syncStripActive;

function renderActiveStrip(force = false) {
  if (APP.tab === 'nai') renderFilmstrip('#naiStrip', p => window.NAI && window.NAI.selectPath(p), force);
  else if (APP.tab === 'retouch') renderFilmstrip('#rtStrip', p => window.RETOUCH && window.RETOUCH.selectPath(p), force);
  else if (APP.tab === 'crop') renderFilmstrip('#cpStrip', p => window.CROP && window.CROP.selectPath(p), force);
}
function renderAllStrips() {
  _filesVer++;
  renderActiveStrip(true);
}
window.renderAllStrips = renderAllStrips;

async function toggleExcludePath(path) {
  if (APP.excluded.has(path)) APP.excluded.delete(path);
  else APP.excluded.add(path);
  await api('set_excluded', [...APP.excluded]);
  APP.sources = await api('rescan', APP.recursive);
  renderSources();
  renderAllStrips();
  if (window.RETOUCH) window.RETOUCH.updateBatchButton();
}
window.toggleExcludePath = toggleExcludePath;

/* 필름스트립 마우스 휠 + 좌클릭 드래그 가로 스크롤 */
$$('.filmstrip').forEach(st => {
  st.addEventListener('wheel', e => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      st.scrollLeft += e.deltaY * 1.4;
    }
  }, { passive: false });

  let drag = null;
  let moved = false;
  st.addEventListener('dragstart', e => e.preventDefault());
  st.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('button')) return;
    drag = { x: e.clientX, sl: st.scrollLeft, pid: e.pointerId };
    moved = false;
  });
  st.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!moved && Math.abs(dx) > 5) {
      moved = true;
      st.classList.add('dragging');
      try { st.setPointerCapture(drag.pid); } catch (_) {}
    }
    if (moved) {
      st.scrollLeft = drag.sl - dx;
    }
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    st.classList.remove('dragging');
    if (moved) setTimeout(() => { moved = false; }, 0);
  };
  st.addEventListener('pointerup', endDrag);
  st.addEventListener('pointercancel', endDrag);
  st.addEventListener('click', e => {
    if (moved) { e.preventDefault(); e.stopPropagation(); }
  }, true);
});

/* 폴더/파일 추가 & 드래그앤드롭 */
$('#btnAddFolder').onclick = async () => {
  const s = await api('pick_folder', APP.recursive);
  if (s) { APP.sources = s; await refreshFiles(); }
};
$('#btnAddFiles').onclick = async () => {
  const s = await api('pick_files', APP.recursive);
  if (s) { APP.sources = s; await refreshFiles(); }
};
$('#chkRec').onchange = async e => {
  APP.recursive = e.target.checked;
  APP.sources = await api('rescan', APP.recursive);
  await refreshFiles();
};
$('#btnClearExcl').onclick = async () => {
  APP.excluded.clear();
  await api('set_excluded', []);
  APP.sources = await api('rescan', APP.recursive);
  await refreshFiles();
  toast('제외된 파일을 모두 다시 포함했어요');
};
function setSidebarCollapsed(collapsed) {
  const sb = $('#sidebar');
  const root = $('#appRoot') || $('.app');
  if (sb) sb.classList.toggle('collapsed', !!collapsed);
  if (root) root.classList.toggle('sb-collapsed', !!collapsed);
  if ($('#btnToggleSide')) $('#btnToggleSide').classList.toggle('active', !collapsed);
  try { localStorage.setItem('retouch_sb_collapsed', collapsed ? '1' : '0'); } catch (_) {}
}
function toggleSidebar() {
  const sb = $('#sidebar');
  const next = !(sb && sb.classList.contains('collapsed'));
  setSidebarCollapsed(next);
  uiSave('sb_collapsed', next);
}
$('#btnToggleSide').onclick = toggleSidebar;
try {
  if (localStorage.getItem('retouch_sb_collapsed') === '1') setSidebarCollapsed(true);
  else if ($('#btnToggleSide')) $('#btnToggleSide').classList.add('active');
} catch (_) {}

/* 단축키 안내 시트 */
if ($('#btnShortcuts') && $('#helpScrim')) {
  const closeHelp = () => $('#helpScrim').classList.remove('show');
  $('#btnShortcuts').onclick = () => $('#helpScrim').classList.add('show');
  if ($('#btnHelpClose')) $('#btnHelpClose').onclick = closeHelp;
  if ($('#btnHelpOk')) $('#btnHelpOk').onclick = closeHelp;
  let downOnHelp = false;
  $('#helpScrim').onpointerdown = e => { downOnHelp = (e.target === $('#helpScrim')); };
  $('#helpScrim').onclick = e => { if (downOnHelp && e.target === $('#helpScrim')) closeHelp(); downOnHelp = false; };
}

/* macOS 환경 설정 시트 (하위 폴더 포함 · 그래픽카드 가속) */
if ($('#btnAppPrefs')) {
  const closePrefs = () => $('#prefsScrim').classList.remove('show');
  $('#btnAppPrefs').onclick = () => {
    $('#prefsScrim').classList.add('show');
    syncUpdUI();                                  // '몇 분 전 확인' 글자를 새로 고침
    if (Date.now() - UPD.at > 60 * 1000) checkUpdate(false);   // 설정을 열면 바로 한 번 확인
  };
  if ($('#btnPrefsClose')) $('#btnPrefsClose').onclick = closePrefs;
  if ($('#btnPrefsOk')) $('#btnPrefsOk').onclick = closePrefs;
  if ($('#prefsScrim')) {
    let downOn = false;
    $('#prefsScrim').onpointerdown = e => { downOn = (e.target === $('#prefsScrim')); };
    $('#prefsScrim').onclick = e => { if (downOn && e.target === $('#prefsScrim')) closePrefs(); downOn = false; };
  }
}

const DROP_IC_IDLE = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10v6M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const DROP_IC_LOAD = '<span class="spin-dot accent" style="width:22px;height:22px;border-width:2.5px;"></span>';

let _dropBusy = false;
let _dragHideT = null;
let _justAddedIds = new Set();
let _lastDropRefHandler = null;
let _pendingDropImageFiles = [];

function _findRefDropHandlerAt(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !document.elementsFromPoint) return null;
  for (const el of document.elementsFromPoint(x, y)) {
    if (!el || el.id === 'dropOv' || el.closest('#dropOv')) continue;
    let cur = el;
    while (cur && cur !== document.body) {
      if (typeof cur._naiRefDrop === 'function') return cur._naiRefDrop;
      cur = cur.parentElement;
    }
  }
  return null;
}

let _dropOvKey = '';
function showDropOv(loading = false, msg = '') {
  const ov = $('#dropOv');
  if (!ov) return;
  // dragover 는 초당 수십 번 오므로, 내용이 바뀔 때만 다시 그린다
  const key = loading ? 'L:' + (msg || '') : 'I';
  if (key === _dropOvKey) return;
  _dropOvKey = key;
  if ($('#dropOvIc')) $('#dropOvIc').innerHTML = loading ? DROP_IC_LOAD : DROP_IC_IDLE;
  if ($('#dropOvTitle')) $('#dropOvTitle').textContent = loading ? (msg || '불러오는 중…') : '여기에 놓아서 불러오기';
  if ($('#dropOvSub')) $('#dropOvSub').textContent = loading ? '이미지 목록을 읽고 있어요' : '폴더나 이미지를 여러 개 한 번에 놓을 수 있어요';
  ov.classList.add('show');
}
function hideDropOv() {
  clearTimeout(_dragHideT);
  _dragHideT = null;
  _dropOvKey = '';
  if ($('#dropOv')) $('#dropOv').classList.remove('show');
}

window.onDropped = async paths => {
  clearTimeout(_dragHideT);
  _dragHideT = null;
  const refDropFn = _lastDropRefHandler;
  const fallbackFiles = _pendingDropImageFiles;
  _lastDropRefHandler = null;
  _pendingDropImageFiles = [];

  if (!paths || !paths.length) {
    if (fallbackFiles && fallbackFiles.length) {
      try {
        let ok = false;
        if (refDropFn) ok = await refDropFn({ files: fallbackFiles });
        else if (APP.tab === 'output' && window.OUTPUT && window.OUTPUT.addActiveSubtabReferences) ok = await window.OUTPUT.addActiveSubtabReferences({ files: fallbackFiles });
        else if (APP.tab === 'nai' && window.NAI && window.NAI.addRefFiles) ok = await window.NAI.addRefFiles({ files: fallbackFiles });
        if (ok) {
          _dropBusy = false;
          hideDropOv();
          return;
        }
      } catch (_) {}
    }
    _dropBusy = false;
    hideDropOv();
    toast('드래그한 항목 경로를 읽지 못했어요. 다시 놓거나 폴더 선택(Ctrl+O)을 눌러 주세요', 'bad');
    return;
  }
  _dropBusy = true;
  const onlyImgPaths = paths.every(p => /\.(webp|png|jpe?g|jfif|bmp)$/i.test(String(p || '')));
  if (onlyImgPaths && refDropFn) {
    try {
      const handledRef = await refDropFn({ paths });
      if (handledRef) {
        _dropBusy = false;
        hideDropOv();
        return;
      }
    } catch (_) {}
  }
  const hasJsonDrop = paths.some(p => /\.json$/i.test(String(p || '')));
  if ((APP.tab === 'output' || hasJsonDrop) && window.OUTPUT && typeof window.OUTPUT.handleDroppedPaths === 'function') {
    try {
      const handled = await window.OUTPUT.handleDroppedPaths(paths);
      if (handled) {
        if (APP.tab !== 'output' && typeof switchTab === 'function') switchTab('output');
        _dropBusy = false;
        hideDropOv();
        return;
      }
    } catch (_) {}
  }
  showDropOv(true, `${paths.length}개 항목 불러오는 중…`);
  const prevIds = new Set((APP.sources || []).map(s => s.id));
  const prevPaths = new Set((APP.sources || []).map(s => s.path));
  try {
    APP.sources = await api('add_paths', paths, APP.recursive);
    const added = (APP.sources || []).filter(s => !prevIds.has(s.id));
    _justAddedIds = new Set(added.map(s => s.id));
    if (added.length === 1) APP.activeSid = added[0].id;
    else if (added.length > 1) APP.activeSid = null;
    await refreshFiles(APP.activeSid);
    if (added.length) {
      const addedImgs = added.reduce((acc, s) => acc + (s.count || 0), 0);
      toast(`${added.length}개 항목 (${addedImgs.toLocaleString()}장) 불러왔어요`, 'good');
      setTimeout(() => {
        const firstNew = $('#srcList .src-item.just-added');
        if (firstNew) firstNew.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        setTimeout(() => { _justAddedIds.clear(); }, 1200);
      }, 30);
    } else {
      const allDup = paths.every(p => prevPaths.has(p) || prevPaths.has(p.replace(/\//g, '\\')));
      toast(allDup ? '이미 목록에 있는 항목이에요' : '불러올 수 있는 이미지(webp·png·jpg)가 없어요', allDup ? '' : 'bad');
    }
  } catch (err) {
    toast('불러오기 오류: ' + (err && err.message ? err.message : err), 'bad');
  } finally {
    _dropBusy = false;
    hideDropOv();
  }
};

function _isFileDrag(e) {
  const dt = e.dataTransfer;
  if (!dt || !dt.types) return true;
  return Array.from(dt.types).includes('Files');
}
function _kickDragHide() {
  clearTimeout(_dragHideT);
  _dragHideT = setTimeout(() => { if (!_dropBusy) hideDropOv(); }, 280);
}
window.addEventListener('dragenter', e => {
  if (!_isFileDrag(e)) return;
  e.preventDefault();
  if (!_dropBusy) showDropOv(false);
  _kickDragHide();
}, true);
window.addEventListener('dragover', e => {
  if (!_isFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  if (!_dropBusy) showDropOv(false);
  _kickDragHide();
}, true);
window.addEventListener('dragleave', e => {
  if (e.relatedTarget === null && !_dropBusy) _kickDragHide();
}, true);

// 놓인 파일·폴더의 실제 경로 받기.
// 파일 목록만 프로그램에 넘기고(화면 전체를 읽어 보내지 않음) 경로를 돌려받는다.
async function _takeDroppedPaths(fileList) {
  const names = Array.from(fileList || []).map(f => (f && f.name) || '');
  try {
    const cw = window.chrome && window.chrome.webview;
    if (cw && typeof cw.postMessageWithAdditionalObjects === 'function' && fileList && fileList.length) {
      cw.postMessageWithAdditionalObjects('FilesDropped', fileList);
    }
  } catch (_) {}
  try {
    const paths = await api('drop_take', names);
    return Array.isArray(paths) ? paths : [];
  } catch (_) {
    return [];
  }
}

let _dropSeq = 0;
window.addEventListener('drop', e => {
  e.preventDefault();
  clearTimeout(_dragHideT);
  _dragHideT = null;
  if (!_isFileDrag(e)) {
    if (!_dropBusy) hideDropOv();
    return;
  }
  const fileList = e.dataTransfer && e.dataTransfer.files;
  if (_dropBusy) {
    // 앞에 놓은 것을 아직 불러오는 중이면 경로만 비우고 알려 준다 (다음 번에 섞여 들어가지 않게)
    _takeDroppedPaths(fileList);
    toast('앞에 놓은 항목을 아직 불러오는 중이에요. 끝난 뒤에 다시 놓아 주세요');
    return;
  }
  _lastDropRefHandler = _findRefDropHandlerAt(e.clientX, e.clientY);
  _pendingDropImageFiles = Array.from(fileList || []).filter(
    f => f && ((f.type && f.type.startsWith('image/')) || /\.(webp|png|jpe?g|jfif|bmp)$/i.test(f.name || ''))
  );
  showDropOv(true, '불러오는 중…');
  const seq = ++_dropSeq;
  _takeDroppedPaths(fileList).then(paths => {
    if (seq !== _dropSeq) return;
    return window.onDropped(paths);
  }).catch(err => {
    _dropBusy = false;
    hideDropOv();
    toast('불러오기 오류: ' + (err && err.message ? err.message : err), 'bad');
  });
}, true);

window.addEventListener('paste', e => {
  const cd = e.clipboardData;
  if (!cd) return;
  const imgFiles = Array.from(cd.files || []).filter(f => f && f.type && f.type.startsWith('image/'));
  if (!imgFiles.length) return;
  const ae = document.activeElement;
  const inText = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
  const hasPlainText = Array.from(cd.types || []).includes('text/plain') && Boolean(cd.getData('text/plain'));
  if (inText && hasPlainText) return;
  if (APP.tab === 'output' && window.OUTPUT && window.OUTPUT.addActiveSubtabReferences) {
    e.preventDefault();
    window.OUTPUT.addActiveSubtabReferences({ files: imgFiles });
  } else if (APP.tab === 'nai' && window.NAI && window.NAI.addRefFiles) {
    e.preventDefault();
    window.NAI.addRefFiles({ files: imgFiles });
  }
});

/* 이름 정리 모달 */
$('#btnRenameModal').onclick = async () => {
  const plan = await api('rename_preview');
  const hasUndo = await api('has_rename_log');
  $('#btnRenameUndo').classList.toggle('hidden', !hasUndo);
  const okItems = plan.filter(p => p.status === 'ok');
  const box = $('#renameList');
  if (!plan.length) {
    box.textContent = '불러온 파일이 없어요.';
  } else if (!okItems.length) {
    box.textContent = `정리할 번호가 붙은 파일이 없어요. (총 ${plan.length}장 검사 완료)`;
  } else {
    box.textContent = okItems.map(p => `${p.old}  →  ${p.new}`).join('\n');
    const skip = plan.filter(p => p.status === 'conflict' || p.status === 'exists');
    if (skip.length) box.textContent += `\n\n[건너뜀 ${skip.length}개 — 이름 겹침]\n` + skip.map(p => `- ${p.old}`).join('\n');
  }
  $('#btnRenameApply').disabled = okItems.length === 0;
  $('#btnRenameApply').textContent = `이름 바꾸기 (${okItems.length}개)`;
  $('#renameScrim').classList.add('show');
};
const closeRename = () => $('#renameScrim').classList.remove('show');
$('#btnRenameClose').onclick = closeRename;
$('#btnRenameCancel').onclick = closeRename;
$('#btnRenameApply').onclick = async () => {
  const r = await api('rename_apply', APP.recursive);
  APP.sources = r.sources;
  closeRename();
  await refreshFiles();
  toast(`${r.done}개 파일 이름을 정리했어요`, 'good');
};
$('#btnRenameUndo').onclick = async () => {
  const r = await api('rename_undo', APP.recursive);
  APP.sources = r.sources;
  closeRename();
  await refreshFiles();
  toast(`${r.done}개 파일 이름을 원래대로 되돌렸어요`);
};

/* GPU 전환 & 창 제어 */
if ($('#chkGpu')) {
  $('#chkGpu').onchange = async e => {
    const want = e.target.checked;
    const r = await api('set_gpu', want);
    if (!r.ok) {
      e.target.checked = APP.useGpu;
      toast(r.why || '전환 실패', 'bad');
      return;
    }
    APP.useGpu = want;
    updateGpuBadge(r.device);
    toast(APP.useGpu ? '그래픽카드(DirectML) 모드로 전환했어요' : 'CPU 모드로 전환했어요');
  };
}
function updateGpuBadge(dev) {
  if ($('#chkGpu')) $('#chkGpu').checked = !!APP.useGpu;
  if (dev && $('#devLabel')) $('#devLabel').textContent = dev;
}

$('#winMin').onclick = () => api('win_min');
$('#winClose').onclick = () => api('win_close');

/* 창 끌기 · 최대화
   pywebview 기본 끌기(.pywebview-drag-region)는 쓰지 않아요. 기본 끌기는 위 줄의 탭·버튼을 누르다가
   손이 조금만 움직여도 창이 따라 움직이고, 최대화한 창도 그대로 밀려났어요(2.7.7).
   - 최대화한 동안에는 창을 끌 수 없음 (위 줄 빈 곳 더블클릭 또는 초록 버튼으로 복원)
   - 탭·버튼·입력 위에서는 끌기가 시작되지 않음
   - 빈 곳에서도 5px 넘게 움직여야 끌기 시작 (클릭하다 생기는 흔들림 무시) */
APP.winMax = false;
function setWinMaxUI(on) {
  APP.winMax = !!on;
  document.body.classList.toggle('win-max', APP.winMax);
}
window.onWinMaxChanged = setWinMaxUI;
async function toggleWinMax() {
  const r = await api('win_max');
  setWinMaxUI(r);
}
$('#winMax').onclick = toggleWinMax;
['#mainTopbar', '#sbTopDrag'].forEach(sel => {
  const bar = $(sel);
  if (!bar) return;
  const inert = e => !!e.target.closest('button, nav, input, select, textarea, a, label, .seg, .top-left, .top-right, .top-ttl, .win-lights, .lights, .mac-menu-wrap');
  let drag = null;
  const stop = () => { drag = null; };
  bar.ondblclick = e => {
    if (inert(e)) return;
    stop();
    toggleWinMax();
  };
  bar.addEventListener('pointerdown', e => {
    if (e.button !== 0 || APP.winMax || inert(e)) return;
    drag = { id: e.pointerId, cx: e.clientX, cy: e.clientY, sx: e.screenX, sy: e.screenY, on: false };
    try { bar.setPointerCapture(e.pointerId); } catch (_) {}
  });
  bar.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!(e.buttons & 1) || APP.winMax) { stop(); return; }      // 버튼을 뗀 걸 놓쳤으면 바로 멈춤
    if (!drag.on && Math.hypot(e.screenX - drag.sx, e.screenY - drag.sy) < 5) return;
    drag.on = true;
    const pw = window.pywebview;
    if (pw && typeof pw._jsApiCallback === 'function') {
      try { pw._jsApiCallback('pywebviewMoveWindow', [e.screenX - drag.cx, e.screenY - drag.cy], 'move'); } catch (_) {}
    }
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(t => bar.addEventListener(t, stop));
  window.addEventListener('blur', stop);
});
window.addEventListener('blur', () => document.body.classList.add('win-blurred'));
window.addEventListener('focus', () => document.body.classList.remove('win-blurred'));

/* macOS 라이트/다크 테마 전환 (단색 SF 아이콘) */
const SVG_MOON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
const SVG_SUN = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2m-7.07-14.93 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
function applyTheme(t) {
  if (t === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
    if ($('#btnThemeToggle')) $('#btnThemeToggle').innerHTML = SVG_SUN;
  } else {
    document.documentElement.removeAttribute('data-theme');
    if ($('#btnThemeToggle')) $('#btnThemeToggle').innerHTML = SVG_MOON;
  }
  try { localStorage.setItem('retouch_theme', t); } catch (_) {}
}
applyTheme((() => { try { return localStorage.getItem('retouch_theme') || 'light'; } catch (_) { return 'light'; } })());
if ($('#btnThemeToggle')) {
  $('#btnThemeToggle').onclick = () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    applyTheme(isDark ? 'light' : 'dark');
    uiSave('theme', isDark ? 'light' : 'dark');
  };
}

/* 창 크기 조절 그립
   - 최대화(APP.winMax) 상태에서는 크기 조절을 완전히 잠금 (오른쪽 스크롤바·하단 버튼을 누를 때 창 크기가 바뀌는 문제 차단)
   - 비동기 win_size 응답 전에 마우스를 이미 뗐을 때 pointermove가 남아서 마우스만 움직여도 창이 줄어드는 경합 버그 수정
   - 단순 클릭(4px 미만 이동)에서는 절대 크기를 바꾸지 않음 */
$$('[data-grip]').forEach(g => {
  let gDrag = null;
  const stopGrip = () => { gDrag = null; };
  g.addEventListener('pointerdown', async e => {
    if (e.button !== 0 || APP.winMax || document.body.classList.contains('win-max')) return;
    e.preventDefault();
    const pid = e.pointerId;
    const state = { id: pid, mode: g.dataset.grip, x0: e.screenX, y0: e.screenY, w0: 0, h0: 0, ready: false, moved: false };
    gDrag = state;
    try { g.setPointerCapture(pid); } catch (_) {}
    const sz = await api('win_size');
    if (gDrag !== state || APP.winMax || !Array.isArray(sz)) {
      if (gDrag === state) stopGrip();
      return;
    }
    state.w0 = sz[0];
    state.h0 = sz[1];
    state.ready = true;
  });
  g.addEventListener('pointermove', ev => {
    if (!gDrag || ev.pointerId !== gDrag.id) return;
    if (!(ev.buttons & 1) || APP.winMax || document.body.classList.contains('win-max')) {
      stopGrip();
      return;
    }
    if (!gDrag.ready) return;
    const dx = ev.screenX - gDrag.x0;
    const dy = ev.screenY - gDrag.y0;
    if (!gDrag.moved && Math.hypot(dx, dy) < 4) return;
    gDrag.moved = true;
    const nw = gDrag.mode.includes('r') ? gDrag.w0 + dx : gDrag.w0;
    const nh = gDrag.mode.includes('b') ? gDrag.h0 + dy : gDrag.h0;
    api('win_resize', nw, nh);
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(t => g.addEventListener(t, stopGrip));
  window.addEventListener('blur', stopGrip);
});

/* 배치 진행/완료 공용 모달 콜백 */
window.showRunModal = (title) => {
  $('#runTitle').textContent = title;
  $('#runFill').style.width = '0%';
  $('#runCur').textContent = '준비 중…';
  $('#runStat').textContent = '0 / 0';
  $('#runEta').textContent = '';
  $('#runLog').classList.add('hidden');
  $('#runLog').textContent = '';
  $('#runFoot').innerHTML = '<button class="btn btn-bad" id="btnRunCancel">중지</button>';
  $('#btnRunCancel').onclick = () => api('cancel');
  $('#runScrim').classList.add('show');
};

window.onProgress = d => {
  const pct = d.total ? Math.round((d.n / d.total) * 100) : 0;
  $('#runFill').style.width = pct + '%';
  $('#runCur').textContent = d.current || '';
  $('#runStat').textContent = `${d.n} / ${d.total}`;
  if (d.eta != null && d.eta > 0) $('#runEta').textContent = `남은 시간 약 ${Math.ceil(d.eta)}초`;
};

window.onFinished = st => {
  if (st.error) {
    $('#runTitle').textContent = '처리 오류';
    $('#runLog').classList.remove('hidden');
    $('#runLog').textContent = st.error + '\n' + (st.trace || '');
    $('#runFoot').innerHTML = '<button class="btn btn-primary" onclick="$(\'#runScrim\').classList.remove(\'show\')">닫기</button>';
    return;
  }
  $('#runFill').style.width = '100%';
  $('#runTitle').textContent = st.cancelled ? '처리 중지됨' : '처리 완료!';
  $('#runEta').textContent = `${(st.elapsed || 0).toFixed(1)}초 소요`;
  const lines = [`완료 ${st.done || 0}장 · 건너뜀 ${st.skipped || 0}장 · 실패 ${st.failed || 0}장`];
  if (st.nose_fixed) lines.push(`코 광택 제거: ${st.nose_fixed}장`);
  if (st.recolored) lines.push(`캐릭터 색 적용: ${st.recolored}장`);
  if (st.review && st.review.length) lines.push('\n[확인 필요]\n' + st.review.join('\n'));
  if (st.noface_files && st.noface_files.length) lines.push('\n[얼굴 미검출]\n' + st.noface_files.join('\n'));
  if (st.errors && st.errors.length) lines.push('\n[오류]\n' + st.errors.join('\n'));
  $('#runLog').classList.remove('hidden');
  $('#runLog').textContent = lines.join('\n');

  const foot = $('#runFoot');
  foot.innerHTML = '';
  if (st.open) {
    const bOpen = document.createElement('button');
    bOpen.className = 'btn'; bOpen.textContent = '결과 폴더 열기';
    bOpen.onclick = () => api('open_folder', st.open);
    foot.appendChild(bOpen);
  }
  if (st.outputs_n) {
    const bRv = document.createElement('button');
    bRv.className = 'btn btn-primary'; bRv.textContent = `결과 검수 (${st.outputs_n}장)`;
    bRv.onclick = () => { $('#runScrim').classList.remove('show'); switchTab('review'); };
    foot.appendChild(bRv);
    if (window.REVIEW) window.REVIEW.refreshBadge();
  }
  const bClose = document.createElement('button');
  bClose.className = 'btn'; bClose.textContent = '닫기';
  bClose.onclick = () => $('#runScrim').classList.remove('show');
  foot.appendChild(bClose);
  if (window.RETOUCH) {
    if (window.RETOUCH.refreshVersion) window.RETOUCH.refreshVersion();
    if (APP.tab === 'retouch' && APP.curPath) window.RETOUCH.selectPath(APP.curPath);
  }
};

/* 전역 키보드 단축키 (INPUT/TEXTAREA/SELECT 완벽 가드!) */
document.addEventListener('keydown', e => {
  if ($('#askScrim').classList.contains('show')) {
    if (e.key === 'Escape') { e.preventDefault(); _closeAsk(false); }
    if (e.key === 'Enter') { e.preventDefault(); _closeAsk(true); }
    return;
  }
  if ($('#lightbox').classList.contains('show')) {
    if (e.key === 'Escape' || e.key === ' ') { e.preventDefault(); closeLightbox(); return; }
    if (_lbItem && _lbItem._fromCull && window.CULL) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); if (window.CULL.stepLightbox) window.CULL.stepLightbox(_lbItem.path, -1); return; }
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); if (window.CULL.stepLightbox) window.CULL.stepLightbox(_lbItem.path, 1); return; }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const c = e.code || '';
        if (c === 'KeyQ' || c === 'KeyP') { e.preventDefault(); _lbApplyCull('good'); return; }
        if (c === 'KeyW') { e.preventDefault(); _lbApplyCull('bcut'); return; }
        if (c === 'KeyE' || c === 'KeyX') { e.preventDefault(); _lbApplyCull('bad'); return; }
        if (c === 'KeyR' || c === 'KeyU') { e.preventDefault(); _lbApplyCull(null); return; }
      }
    }
    return;
  }
  if ($('#cullCompare') && !$('#cullCompare').classList.contains('hidden') && window.CULL && window.CULL.onCompareKeyDown) {
    if (window.CULL.onCompareKeyDown(e)) return;
  }
  if (e.key === 'Escape') {
    const pop = $('#cullMorePopover');
    if (pop && pop.classList.contains('show')) { e.preventDefault(); pop.classList.remove('show'); return; }
    for (const id of ['#helpScrim', '#prefsScrim', '#exportScrim', '#renameScrim', '#cullExportScrim', '#naiMacroScrim', '#apiKeysScrim']) {
      const el = $(id);
      if (el && el.classList.contains('show')) { e.preventDefault(); el.classList.remove('show'); return; }
    }
  }
  const tag = (e.target && e.target.tagName) || '';
  // 글자를 치는 칸에서는 단축키를 막는다. 선택 상자(SELECT)는 Ctrl 조합(실행취소·다시 실행·저장 등)만 통과시킨다:
  // 선택 상자를 한 번 누르면 포커스가 거기 남아서, 그 뒤로 Ctrl+Z / Ctrl+Shift+Z 가 안 먹던 문제.
  const _ctrlCombo = (e.ctrlKey || e.metaKey) && !e.altKey;
  if (tag === 'TEXTAREA' || (tag === 'SELECT' && !_ctrlCombo) || (tag === 'INPUT' && !['checkbox', 'range', 'button', 'radio'].includes(e.target.type))) return;

  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (e.code === 'KeyB') { e.preventDefault(); toggleSidebar(); return; }
    if (e.code === 'KeyO') { e.preventDefault(); $('#btnAddFolder').click(); return; }
    const tabMap = { Digit1: 'output', Digit2: 'cull', Digit3: 'nai', Digit4: 'retouch', Digit5: 'crop', Digit6: 'review' };
    if (tabMap[e.code]) { e.preventDefault(); switchTab(tabMap[e.code]); return; }
  }
  if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '?' || (e.shiftKey && e.code === 'Slash'))) {
    if ($('#helpScrim')) { e.preventDefault(); $('#helpScrim').classList.toggle('show'); return; }
  }
  if (e.code === 'Space') {
    if (APP.tab === 'output') return;
    if (APP.tab === 'cull') {
      if (window.CULL) window.CULL.onKeyDown(e);
      return;
    }
    e.preventDefault();
    window.__spaceGrab = true;
    document.body.classList.add('space-grab');
    ['#naiBrushCursor', '#rtBrushCursor', '#liqCursor', '#brushCursor'].forEach(id => { const el = $(id); if (el) el.style.display = 'none'; });
    return;
  }
  if (APP.tab === 'cull' && window.CULL) { window.CULL.onKeyDown(e); return; }
  if (APP.tab === 'nai' && window.NAI) { window.NAI.onKeyDown(e); return; }
  if (APP.tab === 'retouch' && window.RETOUCH) { window.RETOUCH.onKeyDown(e); return; }
  if (APP.tab === 'crop' && window.CROP) { window.CROP.onKeyDown(e); return; }
  if (APP.tab === 'review' && window.REVIEW) { window.REVIEW.onKeyDown(e); return; }
});
document.addEventListener('keyup', e => {
  if (e.code === 'Space') {
    window.__spaceGrab = false;
    document.body.classList.remove('space-grab', 'space-grabbing');
  }
  if (e.code === 'KeyP' || e.code === 'Backslash') {
    if (window.RETOUCH) window.RETOUCH.setHoldOrig(false);
    if (window.NAI) window.NAI.setHoldOrig(false);
    if (window.REVIEW) window.REVIEW.setHoldOrig(false);
  }
});
window.addEventListener('blur', () => {
  window.__spaceGrab = false;
  document.body.classList.remove('space-grab', 'space-grabbing');
});

/* 즉각 반응하는 macOS 플로팅 툴팁 (아이콘·버튼에 마우스 올리면 140ms 만에 말풍선 표시) */
(() => {
  const tip = document.createElement('div');
  tip.className = 'mac-tip';
  document.body.appendChild(tip);
  let curEl = null, showT = null;

  function hideTip() {
    clearTimeout(showT);
    curEl = null;
    tip.classList.remove('show');
  }

  function showTipFor(el) {
    const txt = el.dataset.tip || el.getAttribute('title');
    if (!txt) return;
    if (el.hasAttribute('title')) {
      el.dataset.tip = txt;
      el.removeAttribute('title'); // 기본 느린 윈도우 title 툴팁과 겹치지 않게!
    }
    tip.textContent = txt;
    tip.classList.add('show');
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(8, Math.min(window.innerWidth - tw - 8, left));
    let top = r.top - th - 8;
    if (top < 8) top = r.bottom + 8;
    if (top + th > window.innerHeight - 8) top = Math.max(8, window.innerHeight - th - 8);
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  document.addEventListener('pointerover', e => {
    const target = e.target.closest('[data-tip], [title]');
    if (!target || target === curEl) return;
    // 파일명/카드 전체 title은 버튼·아이콘보다 덜 방해되도록 버튼/아이콘/컨트롤 우선
    hideTip();
    curEl = target;
    const isIcon = target.matches('button, .iconbtn, .src-mini-btn, .light, .hue-dot, .sdot, input, select, label');
    showT = setTimeout(() => { if (curEl === target) showTipFor(target); }, isIcon ? 140 : 420);
  });
  document.addEventListener('pointerout', e => {
    if (curEl && !curEl.contains(e.relatedTarget)) hideTip();
  });
  document.addEventListener('pointerdown', hideTip);
  document.addEventListener('scroll', hideTip, true);
})();

/* 앱 부트스트랩 */
let _booted = false;
async function boot() {
  if (_booted) return;
  _booted = true;
  window.__rtBooted = true;
  const st = await api('get_state');
  APP.state = st;
  APP.sources = st.sources || [];
  APP.excluded = new Set(st.excluded || []);
  APP.perKeys = new Set(st.per_keys || []);
  APP.cropOv = st.crop_ov || {};
  APP.useGpu = !!st.use_gpu;
  setWinMaxUI(!!st.win_max);
  const ui = st.ui || {};
  if (ui.theme === 'dark' || ui.theme === 'light') applyTheme(ui.theme);
  if (typeof ui.sb_collapsed === 'boolean') setSidebarCollapsed(ui.sb_collapsed);
  $('#verPill').textContent = 'v' + st.version;
  updateGpuBadge();
  api('device').then(d => updateGpuBadge(d));
  if (st.gpu_notice) toast(st.gpu_notice, 'bad');

  if (window.OUTPUT) window.OUTPUT.init(st);
  if (window.CULL) window.CULL.init(st);
  if (window.NAI) window.NAI.init(st);
  if (window.RETOUCH) window.RETOUCH.init(st);
  if (window.CROP) window.CROP.init(st);
  if (window.REVIEW) window.REVIEW.init(st);
  syncAllRangeFills();

  await refreshFiles();

  // 마지막으로 보던 탭으로 다시 열기 (macOS 앱처럼 하던 자리 그대로)
  try {
    const last = ui.last_tab || localStorage.getItem('retouch_last_tab');
    if (last && last !== APP.tab && document.getElementById('tab-' + last)) switchTab(last);
  } catch (_) {}

  // 업데이트 확인: 켤 때 한 번 + 켜 둔 동안 15분마다 + 창으로 돌아왔을 때(5분 넘게 지났으면)
  checkUpdate(false);
  setInterval(() => checkUpdate(false), 15 * 60 * 1000);
  window.addEventListener('focus', () => { if (Date.now() - UPD.at > 5 * 60 * 1000) checkUpdate(false); });
}

/* ───────── 업데이트 확인 ─────────
 * 예전에는 켤 때 한 번만 확인해서, 켜 둔 채로 작업하면 그 사이 올라온 버전이 다시 켤 때까지 안 보였어요(2.7.9).
 * 환경 설정의 [지금 확인]으로 직접 확인할 수도 있어요. */
const UPD = { at: 0, busy: false, info: null, told: '' };
function updAgo() {
  if (!UPD.at) return '';
  const m = Math.floor((Date.now() - UPD.at) / 60000);
  return m < 1 ? '방금 확인' : (m < 60 ? `${m}분 전 확인` : `${Math.floor(m / 60)}시간 전 확인`);
}
function startUpdate(u) {
  ask(`새 버전 v${u.latest}`, (u.notes || []).join('\n') || '지금 업데이트할까요?', { okText: '업데이트' }).then(ok => {
    if (!ok) return;
    if ($('#prefsScrim')) $('#prefsScrim').classList.remove('show');
    showRunModal(`v${u.latest} 업데이트 중…`);
    window.onUpdateProgress = m => { $('#runCur').textContent = m; };
    window.onUpdateDone = r => {
      if (r.ok) {
        $('#runTitle').textContent = '업데이트 완료!';
        $('#runFill').style.width = '100%';
        $('#runCur').textContent = '앱을 다시 켜면 새 버전이 적용돼요.';
        $('#runFoot').innerHTML = '<button class="btn btn-primary" onclick="api(\'restart_app\')">지금 다시 켜기</button>';
      } else {
        $('#runTitle').textContent = '업데이트 실패';
        $('#runCur').textContent = r.error || '';
        $('#runFoot').innerHTML = '<button class="btn" onclick="$(\'#runScrim\').classList.remove(\'show\')">닫기</button>';
      }
    };
    api('apply_update').then(r => { if (r && r.ok === false) window.onUpdateDone(r); });
  });
}
function syncUpdUI() {
  const u = UPD.info;
  const on = !!(u && u.newer);
  // 알약은 사이드바 아래(펴져 있을 때)와 위쪽 도구 막대(접혀 있을 때) 두 군데. 접어 두고 작업하면 알림이 통째로 안 보이던 문제(2.7.9)
  ['#btnUpdate', '#btnUpdateTop'].forEach(sel => {
    const pill = $(sel);
    if (!pill) return;
    pill.classList.toggle('hidden', !on);
    if (on) { pill.textContent = `업데이트 v${u.latest}`; pill.onclick = () => startUpdate(u); }
  });
  if ($('#updCur')) $('#updCur').textContent = (u && u.current) ? `현재 v${u.current}` : ($('#verPill') ? '현재 ' + $('#verPill').textContent : '');
  const info = $('#updInfo'), btn = $('#btnUpdCheck');
  if (!info || !btn) return;
  btn.disabled = UPD.busy;
  btn.classList.remove('btn-primary');
  delete info.dataset.tip;
  if (UPD.busy) { info.textContent = '확인하는 중…'; btn.textContent = '지금 확인'; return; }
  if (!u) { info.textContent = '아직 확인하지 않았습니다'; btn.textContent = '지금 확인'; return; }
  if (u.error) {
    info.textContent = `확인하지 못했습니다 (인터넷 연결을 확인해 주세요) · ${updAgo()}`;
    if (u.error) info.dataset.tip = String(u.error).slice(0, 160);
    btn.textContent = '다시 확인';
  } else if (u.newer) {
    info.textContent = `새 버전 v${u.latest}이 있습니다 · ${updAgo()}`;
    btn.textContent = '업데이트';
    btn.classList.add('btn-primary');
  } else {
    info.textContent = `최신 버전입니다 (v${u.latest}) · ${updAgo()}`;
    btn.textContent = '지금 확인';
  }
}
async function checkUpdate(manual) {
  if (UPD.busy) return UPD.info;
  UPD.busy = true;
  syncUpdUI();
  let u = null;
  try { u = await api('check_update'); } catch (e) { u = { error: String(e && e.message || e) }; }
  UPD.busy = false;
  // 저절로 도는 확인이 실패했을 때는 앞서 알아낸 '새 버전 있음'을 지우지 않음
  if (u && (manual || !u.error || !UPD.info)) { UPD.info = u; UPD.at = Date.now(); }
  syncUpdUI();
  const fresh = u && !u.error && u.newer && UPD.told !== u.latest;   // 이 버전을 처음 알게 됐을 때 한 번만 알림
  if (fresh) {
    UPD.told = u.latest;
    toast(`새 버전 v${u.latest}이 나왔어요`, 'good', { label: '업데이트', run: () => startUpdate(u) });
  } else if (manual && u) {
    if (u.error) toast('업데이트를 확인하지 못했어요. 인터넷 연결을 확인해 주세요', 'bad');
    else if (u.newer) toast(`새 버전 v${u.latest}이 있어요`, 'good');
    else toast(`최신 버전이에요 (v${u.latest})`);
  }
  return u;
}
if ($('#btnUpdCheck')) {
  $('#btnUpdCheck').onclick = () => {
    const u = UPD.info;
    if (u && u.newer && !u.error) startUpdate(u);
    else checkUpdate(true);
  };
}

window.openFolderInCull = async folderPath => {
  if (!folderPath) return;
  APP.sources = await api('add_paths', [folderPath], APP.recursive);
  const norm = s => String(s || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const target = norm(folderPath);
  const found = (APP.sources || []).find(s => norm(s.path) === target);
  if (found) APP.activeSid = found.id;
  renderSources();
  await refreshFiles(APP.activeSid);
  switchTab('cull');
  toast('재생성 결과 폴더를 셀렉 탭으로 열었어요!', 'good');
};

function tryBoot() {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => boot(), { once: true });
  } else {
    boot();
  }
}
window.addEventListener('pywebviewready', tryBoot);
if (window.pywebview && window.pywebview.api) tryBoot();

/* macOS 풀다운 메뉴(⋯ 더 보기): [data-menu] 버튼을 누르면 바로 옆 .mac-popover-menu 를 연다.
   메뉴 항목을 누르거나, 바깥을 누르거나, Esc 를 누르면 닫힌다. */
(function () {
  const closeAll = except => $$('.mac-popover-menu.show[data-auto]').forEach(m => { if (m !== except) m.classList.toggle('show', false); });
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-menu]');
    if (btn) {
      const pop = btn.parentElement.querySelector(':scope > .mac-popover-menu');
      if (!pop) return;
      pop.dataset.auto = '1';
      closeAll(pop);
      pop.classList.toggle('show');
      e.stopPropagation();
      return;
    }
    if (e.target.closest('.mac-popover-menu[data-auto] .menu-item')) { setTimeout(() => closeAll(null), 0); return; }
    if (!e.target.closest('.mac-popover-menu')) closeAll(null);
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAll(null); });
})();
