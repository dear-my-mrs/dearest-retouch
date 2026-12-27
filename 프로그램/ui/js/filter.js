/* 한장 편집 > 필터 — 단일 이미지 색감 프리셋 · 빛/컬러/필름 세부 보정
 * - 일괄 보정(보정 탭)과 100% 동일한 CIE Lab + 덧칠/흐림/대각선 빛/필름 입자 엔진(core.grade) 공유
 * - 프리셋 저장·삭제 시 보정 탭과 실시간 동기화
 * - [캔버스에 반영] / 다른 편집 도구 전환 / [원본에 저장(Ctrl+S)] 시 원본 해상도 무손실 합치기 (Ctrl+Z 취소 지원)
 * - [새 파일 저장]으로 원본을 건드리지 않고 필터 적용본만 별도 저장 가능 */
window.FILTER = (() => {
  let active = false;
  let curPath = null;
  let baseUrl = '';           // 필터 적용 전 기준 이미지 URL (원본 또는 BRUSH 작업본 dataURL)
  let previewUrl = '';        // 현재 필터 미리보기 URL
  let viewMode = 'after';     // 'after' | 'split'
  let zoomer = null;
  let natW = 0, natH = 0;

  let presets = {};
  let userPresets = {};
  let curPreset = '보정 없음';
  let params = {};
  let lockPreset = false;
  let lockedState = null;     // { preset, params }
  let appliedLockForPath = '';

  let undoStack = [];
  let redoStack = [];
  let _busy = false;
  let _queuedQuality = null;
  let _reqToken = 0;
  let onDirtyChangeCb = null;

  const SWATCHES = {
    '보정 없음': '#b0b3b8', '싱그러운 캠퍼스': '#38bdf8',
    '블루 뉴트럴': '#6c8ebf', '옐로 뉴트럴': '#d6b656', '핑크 뉴트럴': '#d5a6bd', '그린 뉴트럴': '#4ade80',
    '그린 네온 필름': '#10b981', '라벤더 소프트': '#9486ff',
    '맑은 블루': '#60a5fa', '로즈 퍼플 비네팅': '#c084fc', '흐린 라벤더': '#a78bfa',
    '코발트 하이콘': '#3b82f6', '저채도 블루그레이': '#64748b',
  };
  const presetLabel = name => (name === '보정 없음' ? '적용 없음' : name);

  function lab2rgb(L, a, b) {
    let y = (L + 16) / 116, x = a / 500 + y, z = y - b / 200;
    const f = t => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787);
    x = 0.950456 * f(x); y = f(y); z = 1.088754 * f(z);
    let r = 3.240479 * x - 1.53715 * y - 0.498535 * z;
    let g = -0.969256 * x + 1.875992 * y + 0.041556 * z;
    let bl = 0.055648 * x - 0.204043 * y + 1.057311 * z;
    const gm = c => {
      c = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      return Math.round(Math.max(0, Math.min(1, c)) * 255);
    };
    return `rgb(${gm(r)},${gm(g)},${gm(bl)})`;
  }
  const hueColor = (h, L = 70, C = 44) => lab2rgb(L, C * Math.cos(h * Math.PI / 180), C * Math.sin(h * Math.PI / 180));
  const HUE_GRAD = 'linear-gradient(90deg,' + Array.from({ length: 19 }, (_, i) => hueColor(i * 20) + ' ' + (i / 18 * 100).toFixed(1) + '%').join(',') + ')';
  const HUE_KEYS = new Set(['tint_hue', 'shadow_hue', 'wash_hue', 'glow_hue']);
  const QUICK_HUES = [
    ['블루', 270], ['라벤더', 300], ['핑크', 345], ['옐로', 95], ['그린', 150],
  ];

  const COLOR_SLIDERS = [
    ['tint_hue', '틴트 색', 0, 360, 1],
    ['tint_amt', '틴트 세기', 0, 20, 0.5],
    ['shadow_hue', '그림자 색', 0, 360, 1],
    ['shadow_amt', '그림자 세기', 0, 15, 0.5],
    ['sat', '전체 채도', 0.4, 1.4, 0.02],
    ['strong', '튀는 색 남기기', 0, 1.2, 0.05],
    ['bright', '밝기', -0.6, 0.6, 0.02],
    ['contrast', '대비', 0.7, 1.4, 0.02],
    ['matte', '블랙 띄우기(매트)', 0, 0.12, 0.005],
    ['hi_roll', '하이라이트 누르기', 0, 0.15, 0.005],
    ['wash_hue', '덧칠 색', 0, 360, 1],
    ['wash', '색 덧칠(소프트라이트)', 0, 0.6, 0.02],
    ['soft', '부드럽게(흐림 겹치기)', 0, 0.5, 0.02],
    ['glow_hue', '대각선 빛 색', 0, 360, 1],
    ['glow', '대각선 빛(밝게)', 0, 0.7, 0.02],
    ['glow_dir', '빛 방향', 0, 360, 45],
    ['vignette', '비네팅', 0, 0.8, 0.05],
    ['grain', '필름 입자', 0, 0.8, 0.05],
  ];

  const TONE_GROUPS = [
    ['라이트 · 노출', ['bright', 'contrast', 'hi_roll', 'matte']],
    ['컬러 · 틴트', ['sat', 'strong', 'tint_hue', 'tint_amt', 'shadow_hue', 'shadow_amt']],
    ['분위기 · 필름 효과', ['wash_hue', 'wash', 'soft', 'glow_hue', 'glow', 'glow_dir', 'vignette', 'grain']],
  ];

  function getIdentityBase() {
    return Object.assign({
      sat: 1.0, strong: 1.0, knee: 12.0, contrast: 1.0, matte: 0.0, hi_roll: 0.0, bright: 0.0, mix: 1.0,
      tint_hue: 270.0, tint_amt: 0.0, shadow_hue: 270.0, shadow_amt: 0.0,
      grain: 0.0, bloom: 0.0, vignette: 0.0, wash: 0.0, wash_hue: 300.0, soft: 0.0,
      glow: 0.0, glow_hue: 295.0, glow_chroma: 12.4, glow_dir: 45.0,
    }, presets['보정 없음'] || {});
  }

  function getPresetBase(name = curPreset) {
    return userPresets[name] || presets[name] || getIdentityBase();
  }

  function isIdentityParams(p) {
    if (!p) return true;
    if ((p.mix ?? 1) <= 1e-4) return true;
    const q = getIdentityBase();
    const keys = [
      'sat', 'strong', 'contrast', 'matte', 'hi_roll', 'bright',
      'tint_amt', 'shadow_amt', 'wash', 'soft', 'glow', 'grain', 'bloom', 'vignette',
    ];
    return keys.every(k => Math.abs((p[k] ?? q[k] ?? 0) - (q[k] ?? 0)) < 1e-4);
  }

  function hasActiveFilter() {
    return !!curPath && !isIdentityParams(params);
  }

  function pushUndo() {
    undoStack.push({ preset: curPreset, params: Object.assign({}, params) });
    if (undoStack.length > 40) undoStack.shift();
    redoStack = [];
    updateButtons(false);
  }

  async function undoStep() {
    if (undoStack.length) {
      redoStack.push({ preset: curPreset, params: Object.assign({}, params) });
      const prev = undoStack.pop();
      curPreset = prev.preset;
      params = Object.assign({}, prev.params);
      syncAllUI();
      requestPreview('preview');
      return;
    }
    if (window.BRUSH && window.BRUSH.canUndo && window.BRUSH.canUndo()) {
      window.BRUSH.undo();
      await refreshBaseFromStudio(true);
    }
  }

  async function redoStep() {
    if (redoStack.length) {
      undoStack.push({ preset: curPreset, params: Object.assign({}, params) });
      const nxt = redoStack.pop();
      curPreset = nxt.preset;
      params = Object.assign({}, nxt.params);
      syncAllUI();
      requestPreview('preview');
      return;
    }
    if (window.BRUSH && window.BRUSH.canRedo && window.BRUSH.canRedo()) {
      window.BRUSH.redo();
      await refreshBaseFromStudio(true);
    }
  }

  function rememberLockIfNeeded() {
    if (!lockPreset) return;
    lockedState = { preset: curPreset, params: Object.assign({}, params) };
    uiSave('flt_preset', curPreset);
    uiSave('flt_params', lockedState.params);
  }

  function fmtVal(k, v) {
    if (k === 'glow_dir') {
      const dirs = ['왼쪽', '왼쪽 위', '위', '오른쪽 위', '오른쪽', '오른쪽 아래', '아래', '왼쪽 아래'];
      const i = Math.round((((v % 360) + 360) % 360) / 45) % 8;
      return dirs[i];
    }
    if (k.includes('hue')) return Math.round(v) + '°';
    if (['sat', 'strong', 'contrast', 'mix', 'wash', 'soft', 'glow', 'vignette', 'grain'].includes(k)) return Math.round(v * 100) + '%';
    return Number(v).toFixed(2).replace(/\.00$/, '');
  }

  function buildSliders() {
    const box = $('#fltSlidersBox');
    if (!box) return;
    box.innerHTML = '';
    const metaMap = new Map(COLOR_SLIDERS.map(item => [item[0], item]));

    TONE_GROUPS.forEach(([groupTitle, keys]) => {
      const card = document.createElement('div');
      card.className = 'tone-group-card';
      const head = document.createElement('div');
      head.className = 'tone-group-head';
      head.innerHTML = `<span>${groupTitle}</span><button type="button" class="linkbtn inline subtle" data-tip="이 그룹 슬라이더를 프리셋 기본값으로 초기화">초기화</button>`;
      head.querySelector('button').onclick = () => {
        const base = getPresetBase();
        const willChange = keys.some(k => base[k] != null && Math.abs((params[k] ?? 0) - base[k]) > 1e-5);
        if (!willChange) return;
        pushUndo();
        keys.forEach(k => { if (base[k] != null) params[k] = base[k]; });
        rememberLockIfNeeded();
        syncSlidersUI();
        updateButtons();
        requestPreview('preview');
      };
      card.appendChild(head);

      keys.forEach(k => {
        const def = metaMap.get(k);
        if (!def) return;
        const [, label, min, max, step] = def;
        const isHue = HUE_KEYS.has(k);
        const row = document.createElement('div');
        row.className = 'sl-row';
        if (isHue) {
          const dots = QUICK_HUES.map(([nm, h]) =>
            `<button type="button" class="hue-dot" data-k="${k}" data-h="${h}" data-tip="${nm} (${h}°)" style="background:${hueColor(h, 72, 48)}"></button>`
          ).join('');
          row.innerHTML = `
            <div class="sl-head">
              <span class="sl-lbl" data-tip="더블클릭하여 초기화"><i class="sl-dirty-dot"></i><i class="hue-chip" id="swFlt_${k}"></i>${label}</span>
              <div class="hue-dots">${dots}<span class="sl-val" id="vFlt_${k}" style="min-width:30px;text-align:right;" data-tip="클릭해 직접 숫자 입력"></span></div>
            </div>
            <input type="range" class="hue" id="flt_${k}" min="${min}" max="${max}" step="${step}">
          `;
        } else {
          row.innerHTML = `
            <div class="sl-head">
              <span class="sl-lbl" data-tip="더블클릭하여 초기화"><i class="sl-dirty-dot"></i>${label}</span>
              <span class="sl-val" id="vFlt_${k}" data-tip="클릭해 직접 숫자 입력"></span>
            </div>
            <input type="range" id="flt_${k}" min="${min}" max="${max}" step="${step}">
          `;
        }
        const inp = row.querySelector('input');
        if (isHue) inp.style.setProperty('--grad', HUE_GRAD);
        let armed = true;
        inp.oninput = () => {
          if (armed) { pushUndo(); armed = false; }
          params[k] = parseFloat(inp.value);
          updateSingleSliderUI(k);
          updateButtons();
          requestPreview('fast');
        };
        inp.onchange = () => {
          armed = true;
          params[k] = parseFloat(inp.value);
          rememberLockIfNeeded();
          updateSingleSliderUI(k);
          updateButtons();
          requestPreview('preview');
        };
        const resetOne = () => {
          const base = getPresetBase();
          if (base && base[k] != null && Math.abs((params[k] ?? 0) - base[k]) > 1e-5) {
            pushUndo();
            armed = true;
            params[k] = base[k];
            rememberLockIfNeeded();
            syncSlidersUI();
            updateButtons();
            requestPreview('preview');
          }
        };
        inp.ondblclick = resetOne;
        const lblEl = row.querySelector('.sl-lbl');
        if (lblEl) lblEl.ondblclick = resetOne;
        row.querySelectorAll('.hue-dot').forEach(dot => {
          dot.onclick = () => {
            const nextH = parseFloat(dot.dataset.h);
            if (Math.abs((params[k] ?? 0) - nextH) < 1e-4) return;
            pushUndo();
            params[k] = nextH;
            rememberLockIfNeeded();
            updateSingleSliderUI(k);
            updateButtons();
            requestPreview('preview');
          };
        });
        card.appendChild(row);
      });

      box.appendChild(card);
    });
  }

  function updateSingleSliderUI(k) {
    const el = $('#flt_' + k);
    if (!el || params[k] == null) return;
    el.value = params[k];
    const vEl = $('#vFlt_' + k);
    if (vEl) vEl.textContent = fmtVal(k, params[k]);
    const row = el.closest('.sl-row');
    const base = getPresetBase();
    if (row) {
      const dirty = base[k] != null && Math.abs(params[k] - base[k]) > 1e-4;
      row.classList.toggle('dirty', dirty);
    }
    if (HUE_KEYS.has(k)) {
      const col = hueColor(params[k], 70, 46);
      el.style.setProperty('--sw', col);
      const chip = $('#swFlt_' + k);
      if (chip) chip.style.background = col;
      if (row) {
        row.querySelectorAll('.hue-dot').forEach(d => {
          const diff = Math.abs(((params[k] - parseFloat(d.dataset.h) + 540) % 360) - 180);
          d.classList.toggle('on', diff <= 10);
        });
      }
    } else if (window.syncRangeFill) {
      window.syncRangeFill(el);
    }
  }

  function syncSlidersUI() {
    const mixVal = params.mix ?? 1.0;
    if ($('#fltMix')) {
      $('#fltMix').value = mixVal;
      if (window.syncRangeFill) window.syncRangeFill($('#fltMix'));
    }
    if ($('#vFltMix')) $('#vFltMix').textContent = Math.round(mixVal * 100) + '%';
    COLOR_SLIDERS.forEach(([k]) => updateSingleSliderUI(k));
  }

  function renderPresets() {
    const grid = $('#fltPresetGrid');
    if (!grid) return;
    grid.innerHTML = '';
    const ordered = [];
    if ('보정 없음' in presets) ordered.push('보정 없음');
    if ('싱그러운 캠퍼스' in presets) ordered.push('싱그러운 캠퍼스');
    Object.keys(userPresets).forEach(n => { if (!ordered.includes(n)) ordered.push(n); });
    Object.keys(presets).forEach(n => { if (!ordered.includes(n)) ordered.push(n); });

    ordered.forEach(name => {
      const isUser = name in userPresets;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'p-chip' + (curPreset === name ? ' active' : '');
      const sw = SWATCHES[name] || '#9d8cff';
      const disp = presetLabel(name);
      b.innerHTML = `<span class="p-swatch" style="background:${sw}"></span><span class="pname" title="${disp}">${disp}</span>` +
        (isUser ? `<span class="p-del" title="삭제">×</span>` : '');
      b.onclick = e => {
        if (e.target.classList.contains('p-del')) {
          deleteUserPreset(name);
          return;
        }
        selectPreset(name);
      };
      grid.appendChild(b);
    });

    if ($('#fltPresetTag')) {
      const disp = presetLabel(curPreset);
      $('#fltPresetTag').textContent = disp;
      $('#fltPresetTag').classList.toggle('on', hasActiveFilter());
    }
  }

  function selectPreset(name) {
    pushUndo();
    curPreset = name;
    params = Object.assign({}, getPresetBase(name));
    rememberLockIfNeeded();
    syncAllUI();
    requestPreview('preview');
  }

  async function saveCurrentPreset() {
    const defName = curPreset === '보정 없음' ? '' : curPreset;
    const name = await ask('필터 프리셋 저장', '현재 색감·빛·필름 설정을 프리셋으로 저장합니다. (보정 탭과 공유됩니다)', { input: true, def: defName });
    if (!name || !name.trim()) return;
    const n = name.trim();
    await api('save_preset', n, params);
    userPresets[n] = Object.assign({}, params);
    curPreset = n;
    rememberLockIfNeeded();
    renderPresets();
    if (window.RETOUCH && window.RETOUCH.syncUserPresets) {
      window.RETOUCH.syncUserPresets(userPresets);
    }
    toast(`'${n}' 필터 프리셋을 저장했어요`, 'good');
  }

  async function deleteUserPreset(name) {
    const ok = await ask('프리셋 삭제', `'${name}' 프리셋을 삭제할까요?`, { okText: '삭제' });
    if (!ok) return;
    await api('delete_preset', name);
    delete userPresets[name];
    if (curPreset === name) {
      curPreset = '보정 없음';
      params = Object.assign({}, getIdentityBase());
    }
    rememberLockIfNeeded();
    syncAllUI();
    requestPreview('preview');
    if (window.RETOUCH && window.RETOUCH.syncUserPresets) {
      window.RETOUCH.syncUserPresets(userPresets);
    }
    toast(`'${name}' 프리셋을 삭제했어요`);
  }

  function syncUserPresets(nextUserPresets) {
    userPresets = JSON.parse(JSON.stringify(nextUserPresets || {}));
    if (!(curPreset in presets) && !(curPreset in userPresets)) {
      curPreset = '보정 없음';
    }
    renderPresets();
  }

  function syncViewModeUI() {
    $$('#fltViewSeg button').forEach(b => b.classList.toggle('active', b.dataset.v === viewMode));
    const isSplit = (viewMode === 'split') && hasActiveFilter();
    const hold = zoomer ? zoomer.holdOrig : false;
    if ($('#fltBeforeClip')) $('#fltBeforeClip').classList.toggle('hidden', !(isSplit || hold));
    if ($('#fltDivider')) $('#fltDivider').classList.toggle('hidden', !isSplit);
    if ($('#fltPillBefore')) $('#fltPillBefore').classList.toggle('hidden', !isSplit);
    if ($('#fltPillAfter')) $('#fltPillAfter').classList.toggle('hidden', !isSplit);
    if (zoomer) zoomer.applySplit();
  }

  function syncAllUI() {
    renderPresets();
    syncSlidersUI();
    syncViewModeUI();
    updateButtons();
  }

  function updateButtons(notify = true) {
    const dirty = hasActiveFilter();
    const brushDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    const canU = undoStack.length > 0 || !!(window.BRUSH && window.BRUSH.canUndo && window.BRUSH.canUndo());
    const canR = redoStack.length > 0 || !!(window.BRUSH && window.BRUSH.canRedo && window.BRUSH.canRedo());
    if ($('#btnFltUndo')) $('#btnFltUndo').disabled = !canU;
    if ($('#btnFltRedo')) $('#btnFltRedo').disabled = !canR;
    if ($('#btnFltReset')) $('#btnFltReset').disabled = !dirty && curPreset === '보정 없음';
    if ($('#btnFltBake')) $('#btnFltBake').disabled = !dirty;
    if ($('#btnFilterSave')) $('#btnFilterSave').disabled = !dirty && !brushDirty;
    if ($('#btnFilterSaveNew')) $('#btnFilterSaveNew').disabled = !curPath || (!dirty && !brushDirty);
    if ($('#fltPresetTag')) $('#fltPresetTag').classList.toggle('on', dirty);
    if (notify && onDirtyChangeCb) onDirtyChangeCb(dirty);
  }

  async function requestPreview(quality = 'preview') {
    if (!curPath) return;
    if (!hasActiveFilter()) {
      _reqToken++;
      previewUrl = baseUrl;
      if ($('#filterAfterImg') && baseUrl) $('#filterAfterImg').src = baseUrl;
      syncViewModeUI();
      updateButtons();
      return;
    }
    if (_busy) {
      if (quality === 'preview' || !_queuedQuality) _queuedQuality = quality;
      return;
    }
    _busy = true;
    const tok = ++_reqToken;
    try {
      const brushDirty = !!(window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
      const r = await api('studio_filter_run', curPath, params, quality, brushDirty ? window.BRUSH.getDataUrl() : null);
      if (tok !== _reqToken || !r || r.stale) return;
      if (!r.ok) return;
      if (r.w > 0 && r.h > 0) { natW = r.w; natH = r.h; }
      previewUrl = r.identity ? baseUrl : (r.url || baseUrl);
      if ($('#filterAfterImg') && previewUrl) {
        $('#filterAfterImg').src = previewUrl;
      }
      syncViewModeUI();
    } finally {
      _busy = false;
      if (_queuedQuality) {
        const nxt = _queuedQuality;
        _queuedQuality = null;
        requestPreview(nxt);
      }
    }
  }

  async function refreshBaseFromStudio(keepLocked = false) {
    if (!curPath) return;
    const brushDirty = !!(window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
    if (brushDirty) {
      baseUrl = window.BRUSH.getDataUrl();
      const cv = window.BRUSH.getWorkCanvas();
      if (cv) { natW = cv.width; natH = cv.height; }
    } else {
      baseUrl = await api('raw_url', curPath, 1600);
    }
    if ($('#filterBaseImg') && baseUrl) $('#filterBaseImg').src = baseUrl;
    if (!hasActiveFilter()) {
      previewUrl = baseUrl;
      if ($('#filterAfterImg') && baseUrl) $('#filterAfterImg').src = baseUrl;
    } else if (active || keepLocked) {
      await requestPreview('preview');
    }
    syncViewModeUI();
    updateButtons();
  }

  async function loadImage(path) {
    curPath = path || null;
    undoStack = [];
    redoStack = [];
    appliedLockForPath = '';
    if (!curPath) {
      baseUrl = '';
      previewUrl = '';
      curPreset = '보정 없음';
      params = Object.assign({}, getIdentityBase());
      if ($('#filterAfterImg')) $('#filterAfterImg').removeAttribute('src');
      if ($('#filterBaseImg')) $('#filterBaseImg').removeAttribute('src');
      syncAllUI();
      return;
    }

    if (active && lockPreset && lockedState) {
      curPreset = lockedState.preset || '보정 없음';
      params = Object.assign({}, getPresetBase(curPreset), lockedState.params || {});
      appliedLockForPath = curPath;
    } else {
      curPreset = '보정 없음';
      params = Object.assign({}, getIdentityBase());
    }

    baseUrl = await api('raw_url', curPath, 1600);
    if (curPath !== path) return;
    previewUrl = baseUrl;

    const afterEl = $('#filterAfterImg');
    if (afterEl) {
      afterEl.onload = () => {
        if (!natW && afterEl.naturalWidth) {
          natW = afterEl.naturalWidth;
          natH = afterEl.naturalHeight;
        }
        if (zoomer && !hasActiveFilter()) zoomer.apply();
      };
      afterEl.src = baseUrl;
    }
    if ($('#filterBaseImg')) $('#filterBaseImg').src = baseUrl;
    if (zoomer) zoomer.fit();
    syncAllUI();
    if (hasActiveFilter()) {
      await requestPreview('preview');
    }
  }

  async function bakeToStudioCanvas(notify = false) {
    if (!curPath || !hasActiveFilter()) return true;
    if (!window.BRUSH) return false;
    const brushDirty = !!(window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
    $('#naiSpinTxt').textContent = '원본 해상도에 필터 적용 중…';
    $('#naiSpin').classList.add('show');
    try {
      const r = await api('studio_filter_run', curPath, params, 'bake', brushDirty ? window.BRUSH.getDataUrl() : null);
      if (!r || !r.ok || !r.url) {
        toast((r && r.why) || '필터 적용 실패', 'bad');
        return false;
      }
      await window.BRUSH.applyExternalImageUrl(r.url, notify ? `'${presetLabel(curPreset)}' 필터를 캔버스에 반영했어요 (Ctrl+Z로 취소 가능)` : '');
      appliedLockForPath = curPath;
      undoStack = [];
      redoStack = [];
      curPreset = '보정 없음';
      params = Object.assign({}, getIdentityBase());
      baseUrl = window.BRUSH.getDataUrl();
      previewUrl = baseUrl;
      if ($('#filterBaseImg')) $('#filterBaseImg').src = baseUrl;
      if ($('#filterAfterImg')) $('#filterAfterImg').src = baseUrl;
      syncAllUI();
      return true;
    } finally {
      $('#naiSpin').classList.remove('show');
    }
  }

  async function saveToOriginal() {
    if (!curPath) return;
    if (hasActiveFilter()) {
      const ok = await bakeToStudioCanvas(false);
      if (!ok) return;
    }
    if (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) {
      await window.BRUSH.saveToOriginal();
      await refreshBaseFromStudio(false);
    }
  }

  async function saveAsNewFile() {
    if (!curPath) return;
    const brushDirty = !!(window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
    const dirty = hasActiveFilter();
    if (!dirty && !brushDirty) return;

    $('#naiSpinTxt').textContent = '필터 적용본을 새 파일로 저장 중…';
    $('#naiSpin').classList.add('show');
    try {
      let dataUrl = null;
      if (dirty) {
        const r = await api('studio_filter_run', curPath, params, 'bake', brushDirty ? window.BRUSH.getDataUrl() : null);
        if (!r || !r.ok || !r.url) {
          toast((r && r.why) || '필터 렌더링 실패', 'bad');
          return;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = r.url; });
        const cv = document.createElement('canvas');
        cv.width = img.naturalWidth;
        cv.height = img.naturalHeight;
        cv.getContext('2d').drawImage(img, 0, 0);
        dataUrl = cv.toDataURL('image/png');
      } else if (brushDirty) {
        dataUrl = window.BRUSH.getDataUrl();
      }
      const sfx = dirty && curPreset && curPreset !== '보정 없음'
        ? '_' + curPreset.replace(/[\\/:*?"<>|\s]+/g, '')
        : '_필터';
      const sv = await api('studio_save_new', curPath, dataUrl, sfx, APP.recursive);
      if (!sv || !sv.ok) {
        toast((sv && sv.why) || '새 파일 저장 실패', 'bad');
        return;
      }
      if (sv.sources) APP.sources = sv.sources;
      await refreshFiles(APP.activeSid);
      toast(`'${sv.name}' 새 파일로 저장했어요`, 'good');
    } catch (e) {
      toast('새 파일 저장 오류: ' + (e && e.message || e), 'bad');
    } finally {
      $('#naiSpin').classList.remove('show');
    }
  }

  function init(st) {
    presets = Object.assign({}, st.presets || {});
    userPresets = JSON.parse(JSON.stringify(st.user_presets || {}));
    const ui = (st && st.ui) || {};
    if (ui.flt_view === 'split' || ui.flt_view === 'after') viewMode = ui.flt_view;
    lockPreset = !!ui.flt_lock;
    if (ui.flt_preset && (ui.flt_preset in presets || ui.flt_preset in userPresets)) {
      lockedState = {
        preset: ui.flt_preset,
        params: Object.assign({}, getPresetBase(ui.flt_preset), ui.flt_params || {}),
      };
    }
    curPreset = '보정 없음';
    params = Object.assign({}, getIdentityBase());

    if ($('#fltLockPreset')) {
      $('#fltLockPreset').checked = lockPreset;
      $('#fltLockPreset').onchange = e => {
        lockPreset = !!e.target.checked;
        uiSave('flt_lock', lockPreset);
        if (lockPreset) rememberLockIfNeeded();
      };
    }

    zoomer = new CompareZoomer({
      wrap: $('#filterCanvasBox'),
      inner: $('#filterInner'),
      divider: $('#fltDivider'),
      clip: $('#fltBeforeClip'),
      pctEl: $('#fltZPct'),
    });
    if ($('#fltZIn')) $('#fltZIn').onclick = () => zoomer.setScale(zoomer.scale * 1.25);
    if ($('#fltZOut')) $('#fltZOut').onclick = () => zoomer.setScale(zoomer.scale / 1.25);
    if ($('#fltZFit')) $('#fltZFit').onclick = () => zoomer.fit();
    if ($('#fltZ1')) $('#fltZ1').onclick = () => zoomer.oneToOne(natW);

    $$('#fltViewSeg button').forEach(b => {
      b.onclick = () => {
        viewMode = b.dataset.v;
        uiSave('flt_view', viewMode);
        syncViewModeUI();
      };
    });

    if ($('#fltMix')) {
      let mixArmed = true;
      $('#fltMix').oninput = () => {
        if (mixArmed) { pushUndo(); mixArmed = false; }
        params.mix = parseFloat($('#fltMix').value);
        if ($('#vFltMix')) $('#vFltMix').textContent = Math.round(params.mix * 100) + '%';
        if (window.syncRangeFill) window.syncRangeFill($('#fltMix'));
        updateButtons();
        requestPreview('fast');
      };
      $('#fltMix').onchange = () => {
        mixArmed = true;
        params.mix = parseFloat($('#fltMix').value);
        rememberLockIfNeeded();
        updateButtons();
        requestPreview('preview');
      };
      $('#fltMix').ondblclick = () => {
        if (Math.abs((params.mix ?? 1) - 1) < 1e-4) return;
        pushUndo();
        mixArmed = true;
        params.mix = 1.0;
        rememberLockIfNeeded();
        syncSlidersUI();
        updateButtons();
        requestPreview('preview');
      };
    }

    if ($('#btnFltSavePreset')) $('#btnFltSavePreset').onclick = saveCurrentPreset;
    if ($('#btnFltResetPreset')) {
      $('#btnFltResetPreset').onclick = () => {
        pushUndo();
        params = Object.assign({}, getPresetBase(curPreset));
        rememberLockIfNeeded();
        syncAllUI();
        requestPreview('preview');
        toast('프리셋 기본값으로 되돌렸어요');
      };
    }
    if ($('#btnFltReset')) {
      $('#btnFltReset').onclick = () => {
        if (!hasActiveFilter() && curPreset === '보정 없음') return;
        pushUndo();
        curPreset = '보정 없음';
        params = Object.assign({}, getIdentityBase());
        rememberLockIfNeeded();
        syncAllUI();
        requestPreview('preview');
      };
    }
    if ($('#btnFltUndo')) $('#btnFltUndo').onclick = undoStep;
    if ($('#btnFltRedo')) $('#btnFltRedo').onclick = redoStep;
    if ($('#btnFltBake')) $('#btnFltBake').onclick = () => bakeToStudioCanvas(true);
    if ($('#btnFilterSave')) $('#btnFilterSave').onclick = saveToOriginal;
    if ($('#btnFilterSaveNew')) $('#btnFilterSaveNew').onclick = saveAsNewFile;

    buildSliders();
    syncAllUI();
  }

  function setHoldOrig(on) {
    if (!active || !zoomer) return;
    zoomer.setHoldOrig(!!on);
    syncViewModeUI();
  }

  function setActive(on) {
    active = !!on;
    if (active && curPath && lockPreset && lockedState && !hasActiveFilter() && appliedLockForPath !== curPath) {
      curPreset = lockedState.preset || '보정 없음';
      params = Object.assign({}, getPresetBase(curPreset), lockedState.params || {});
      appliedLockForPath = curPath;
      syncAllUI();
      requestPreview('preview');
      return;
    }
    updateButtons();
    syncViewModeUI();
  }

  function getViewState() {
    if (!zoomer) return null;
    return { scale: zoomer.scale, tx: zoomer.tx, ty: zoomer.ty };
  }

  function setViewState(v) {
    if (!zoomer || !v) return;
    const nv = zoomNormView(v);
    zoomer.scale = nv.scale;
    zoomer.tx = nv.tx;
    zoomer.ty = nv.ty;
    zoomer.apply();
  }

  function onKeyDown(e) {
    if (!active) return false;
    if (e.code === 'KeyP' || e.code === 'Backslash') {
      e.preventDefault();
      setHoldOrig(true);
      return true;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redoStep(); else undoStep();
      return true;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') {
      e.preventDefault();
      redoStep();
      return true;
    }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') { zoomer.setScale(zoomer.scale * 1.25); return true; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') { zoomer.setScale(zoomer.scale / 1.25); return true; }
    if (e.code === 'Digit0' || e.code === 'Numpad0') { zoomer.fit(); return true; }
    if (e.code === 'Digit1' || e.code === 'Numpad1') { zoomer.oneToOne(natW); return true; }
    return false;
  }

  return {
    init,
    setActive,
    loadImage,
    refreshBaseFromStudio,
    bakeToStudioCanvas,
    saveToOriginal,
    saveAsNewFile,
    syncUserPresets,
    getViewState,
    setViewState,
    setHoldOrig,
    onKeyDown,
    updateButtons,
    isDirty: () => hasActiveFilter(),
    onDirtyChange: fn => { onDirtyChangeCb = fn; },
  };
})();
