/* 한장 편집 > 체형·얼굴 변형 (머리 작게 · 정수리 · 어깨 넓히기 · 목 굵게 · 얼굴형 5종 · 배경 흐림 · 인물 제거)
 * - 일괄 설정을 건드리지 않고 현재 선택한 딱 한 장에만 적용!
 * - 슬라이더 드래그 중에는 760px 고속 미리보기, 손을 떼면 1600px 선명 미리보기,
 *   [캔버스에 반영] / 다른 도구 전환 / [원본에 저장] 시 원본 해상도 + AI 배경 메우기로 무손실 합성 (Ctrl+Z 실행취소 지원) */
window.DEFORM = (() => {
  let active = false;
  let curPath = null;
  let baseUrl = '';           // 변형 전 기준 이미지 URL (원본 또는 BRUSH 작업본 dataURL)
  let previewUrl = '';        // 현재 변형 미리보기 URL
  let holdOrig = false;
  let scale = 1, tx = 0, ty = 0;
  let panDrag = null;

  let pinMode = 'none';       // 'none' | 'head' | 'sh'
  let pinDrag = null;         // { kind: 'head'|'sh', idx: 0|1 }
  let autoHeadC = null;       // [nx, ny]
  let autoSh = null;          // [[lx, ly], [rx, ry]]
  let shUnsure = false;
  let natW = 0, natH = 0;

  let _busy = false;
  let _queuedQuality = null;
  let _reqToken = 0;
  let onDirtyChangeCb = null;

  const DEFAULTS = {
    head_amt: 0,
    head_range: 1.8,
    head_top: 0.05,
    head_c: null,
    widen_amt: 0,
    widen_split: false,
    widen_l: 0,
    widen_r: 0,
    sh: null,
    neck_amt: 0,
    face_w: 0,
    face_jaw: 0,
    face_gap: 0,
    face_eye: 0,
    face_mid: 0,
    bg_blur: 0,
    bg_desat: 0,
    erase: false,
    fill_mode: 'lama',
  };

  let cfg = Object.assign({}, DEFAULTS);

  function hasActiveDeform() {
    if (cfg.erase) return true;
    if (cfg.head_amt > 0.001) return true;
    const wl = cfg.widen_split ? cfg.widen_l : cfg.widen_amt;
    const wr = cfg.widen_split ? cfg.widen_r : cfg.widen_amt;
    if (Math.max(wl, wr) > 0.001) return true;
    if (cfg.neck_amt > 0.001) return true;
    if (Math.abs(cfg.face_w) > 0.001 || Math.abs(cfg.face_jaw) > 0.001 ||
        Math.abs(cfg.face_gap) > 0.001 || Math.abs(cfg.face_eye) > 0.001 || Math.abs(cfg.face_mid) > 0.001) {
      return true;
    }
    if (cfg.bg_blur > 0.001 || cfg.bg_desat > 0.001) return true;
    return false;
  }

  function fmtSignedPct(v) {
    const n = Math.round(v * 100);
    if (n > 0) return '+' + n + '%';
    if (n < 0) return n + '%';
    return '0%';
  }

  function syncUIFromCfg() {
    const setRng = (id, valId, val, txt) => {
      const el = $(id);
      if (el) {
        el.value = val;
        if (window.syncRangeFill) window.syncRangeFill(el);
      }
      const vEl = $(valId);
      if (vEl) vEl.textContent = txt;
    };
    setRng('#dfHeadAmt', '#vDfHeadAmt', cfg.head_amt, Math.round(cfg.head_amt * 1000) / 10 + '%');
    setRng('#dfHeadRange', '#vDfHeadRange', cfg.head_range, Math.round(cfg.head_range * 100) + '%');
    setRng('#dfHeadTop', '#vDfHeadTop', cfg.head_top, Math.round(cfg.head_top * 100) + '%');
    if ($('#dfHeadSub')) $('#dfHeadSub').classList.toggle('hidden', cfg.head_amt <= 0.001 && !cfg.head_c);

    setRng('#dfWidenAmt', '#vDfWidenAmt', cfg.widen_amt, Math.round(cfg.widen_amt * 1000) / 10 + '%');
    if ($('#dfWidenSplit')) $('#dfWidenSplit').checked = !!cfg.widen_split;
    setRng('#dfWidenL', '#vDfWidenL', cfg.widen_l, Math.round(cfg.widen_l * 1000) / 10 + '%');
    setRng('#dfWidenR', '#vDfWidenR', cfg.widen_r, Math.round(cfg.widen_r * 1000) / 10 + '%');
    const wMax = cfg.widen_split ? Math.max(cfg.widen_l, cfg.widen_r) : cfg.widen_amt;
    if ($('#dfWidenSub')) $('#dfWidenSub').classList.toggle('hidden', wMax <= 0.001 && !cfg.widen_split && !cfg.sh);
    if ($('#dfWidenSplitBox')) $('#dfWidenSplitBox').classList.toggle('hidden', !cfg.widen_split);

    setRng('#dfNeckAmt', '#vDfNeckAmt', cfg.neck_amt, Math.round(cfg.neck_amt * 100) + '%');

    setRng('#dfFaceW', '#vDfFaceW', cfg.face_w, fmtSignedPct(cfg.face_w));
    setRng('#dfFaceJaw', '#vDfFaceJaw', cfg.face_jaw, fmtSignedPct(cfg.face_jaw));
    setRng('#dfFaceGap', '#vDfFaceGap', cfg.face_gap, fmtSignedPct(cfg.face_gap));
    setRng('#dfFaceEye', '#vDfFaceEye', cfg.face_eye, fmtSignedPct(cfg.face_eye));
    setRng('#dfFaceMid', '#vDfFaceMid', cfg.face_mid, fmtSignedPct(cfg.face_mid));

    setRng('#dfBgBlur', '#vDfBgBlur', cfg.bg_blur, Math.round(cfg.bg_blur * 100) + '%');
    setRng('#dfBgDesat', '#vDfBgDesat', cfg.bg_desat, Math.round(cfg.bg_desat * 100) + '%');
    if ($('#dfErase')) $('#dfErase').checked = !!cfg.erase;
    if ($('#dfFillMode')) $('#dfFillMode').value = cfg.fill_mode || 'lama';
    if ($('#dfNaiBgBox')) $('#dfNaiBgBox').classList.toggle('hidden', cfg.fill_mode !== 'nai');

    updateButtons();
    renderPins();
  }

  function updateButtons(notify = true) {
    const dirty = hasActiveDeform();
    const brushDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    if ($('#btnDfReset')) $('#btnDfReset').disabled = !dirty && !cfg.head_c && !cfg.sh;
    if ($('#btnDfBake')) $('#btnDfBake').disabled = !dirty;
    if ($('#btnDeformSave')) $('#btnDeformSave').disabled = !dirty && !brushDirty;
    if ($('#btnDfNaiBgPrev')) $('#btnDfNaiBgPrev').disabled = !dirty;
    const hasCustomPin = (pinMode === 'head' && !!cfg.head_c) || (pinMode === 'sh' && !!cfg.sh) || (pinMode === 'none' && (!!cfg.head_c || !!cfg.sh));
    if ($('#btnDfPinReset')) $('#btnDfPinReset').classList.toggle('hidden', !hasCustomPin);
    if (notify && onDirtyChangeCb) onDirtyChangeCb(dirty);
  }

  function init() {
    const bindSlider = (id, key, defVal, onAfter) => {
      const el = $(id);
      if (!el) return;
      el.oninput = () => {
        cfg[key] = parseFloat(el.value) || 0;
        if (onAfter) onAfter();
        syncUIFromCfg();
        requestPreview('fast');
      };
      el.onchange = () => {
        cfg[key] = parseFloat(el.value) || 0;
        if (onAfter) onAfter();
        syncUIFromCfg();
        requestPreview('preview');
      };
      el.ondblclick = () => {
        cfg[key] = defVal;
        if (onAfter) onAfter();
        syncUIFromCfg();
        requestPreview('preview');
      };
    };

    bindSlider('#dfHeadAmt', 'head_amt', 0);
    bindSlider('#dfHeadRange', 'head_range', 1.8);
    bindSlider('#dfHeadTop', 'head_top', 0.05);

    bindSlider('#dfWidenAmt', 'widen_amt', 0, () => {
      if (!cfg.widen_split) {
        cfg.widen_l = cfg.widen_amt;
        cfg.widen_r = cfg.widen_amt;
      }
    });
    if ($('#dfWidenSplit')) {
      $('#dfWidenSplit').onchange = e => {
        cfg.widen_split = !!e.target.checked;
        if (cfg.widen_split && cfg.widen_l === 0 && cfg.widen_r === 0 && cfg.widen_amt > 0) {
          cfg.widen_l = cfg.widen_amt;
          cfg.widen_r = cfg.widen_amt;
        }
        syncUIFromCfg();
        requestPreview('preview');
      };
    }
    bindSlider('#dfWidenL', 'widen_l', 0);
    bindSlider('#dfWidenR', 'widen_r', 0);
    bindSlider('#dfNeckAmt', 'neck_amt', 0);

    bindSlider('#dfFaceW', 'face_w', 0);
    bindSlider('#dfFaceJaw', 'face_jaw', 0);
    bindSlider('#dfFaceGap', 'face_gap', 0);
    bindSlider('#dfFaceEye', 'face_eye', 0);
    bindSlider('#dfFaceMid', 'face_mid', 0);

    bindSlider('#dfBgBlur', 'bg_blur', 0);
    bindSlider('#dfBgDesat', 'bg_desat', 0);

    if ($('#dfErase')) {
      $('#dfErase').onchange = e => {
        cfg.erase = !!e.target.checked;
        syncUIFromCfg();
        requestPreview('preview');
      };
    }
    if ($('#dfFillMode')) {
      $('#dfFillMode').onchange = e => {
        cfg.fill_mode = e.target.value || 'lama';
        syncUIFromCfg();
      };
    }
    if ($('#btnDfNaiBgPrev')) {
      $('#btnDfNaiBgPrev').onclick = () => requestPreview('preview', true);
    }

    $$('#dfPinSeg button').forEach(b => {
      b.onclick = () => setPinMode(b.dataset.p);
    });
    if ($('#btnDfPinReset')) {
      $('#btnDfPinReset').onclick = () => {
        if (pinMode === 'head') cfg.head_c = null;
        else if (pinMode === 'sh') cfg.sh = null;
        else { cfg.head_c = null; cfg.sh = null; }
        syncUIFromCfg();
        requestPreview('preview');
        toast('핀 위치를 자동 인식으로 되돌렸어요');
      };
    }
    if ($('#btnDfReset')) {
      $('#btnDfReset').onclick = () => {
        resetSliders();
        toast('체형·얼굴 변형 수치를 초기화했어요');
      };
    }
    if ($('#btnDfBake')) $('#btnDfBake').onclick = () => bakeToStudioCanvas(true);
    if ($('#btnDeformSave')) $('#btnDeformSave').onclick = saveToOriginal;

    if ($('#dfZIn')) $('#dfZIn').onclick = () => setScale(scale * 1.25);
    if ($('#dfZOut')) $('#dfZOut').onclick = () => setScale(scale / 1.25);
    if ($('#dfZFit')) $('#dfZFit').onclick = fit;
    if ($('#dfZ1')) $('#dfZ1').onclick = () => {
      const im = $('#deformBaseImg');
      if (!im || !natW) return;
      setScale(natW / Math.max(im.clientWidth, 1));
    };

    bindStage();
    syncUIFromCfg();
  }

  function setPinMode(m) {
    pinMode = m || 'none';
    $$('#dfPinSeg button').forEach(b => b.classList.toggle('active', b.dataset.p === pinMode));
    const layer = $('#deformPinLayer');
    if (layer) {
      layer.classList.toggle('click-place', pinMode === 'head');
    }
    if ((pinMode === 'head' && !autoHeadC) || (pinMode === 'sh' && !autoSh)) {
      requestPreview('preview', false, true);
    }
    updateButtons();
    renderPins();
  }

  function renderPins() {
    const layer = $('#deformPinLayer');
    if (!layer) return;
    layer.innerHTML = '';
    if (!curPath || holdOrig || pinMode === 'none') return;
    const aspH = (natW > 0 && natH > 0) ? (natH / natW) : 1.45;

    if (pinMode === 'head') {
      const pt = cfg.head_c || autoHeadC || [0.5, 0.25 * aspH];
      const dot = document.createElement('div');
      dot.className = 'pin-dot head';
      dot.dataset.kind = 'head';
      dot.title = '머리 축소 중심 (드래그하거나 원하는 위치를 클릭하세요)';
      dot.style.left = (pt[0] * 100) + '%';
      dot.style.top = ((pt[1] / Math.max(0.05, aspH)) * 100) + '%';
      dot.innerHTML = '<span class="pin-lbl">머리 중심</span>';
      layer.appendChild(dot);
    } else if (pinMode === 'sh') {
      const pts = cfg.sh || autoSh || [[0.34, 0.52 * aspH], [0.66, 0.52 * aspH]];
      pts.forEach((p, idx) => {
        const dot = document.createElement('div');
        dot.className = 'pin-dot ' + (idx === 0 ? 'sh-l' : 'sh-r') + (shUnsure && !cfg.sh ? ' unsure' : '');
        dot.dataset.kind = 'sh';
        dot.dataset.idx = String(idx);
        dot.title = idx === 0 ? '왼쪽 어깨 핀 (드래그)' : '오른쪽 어깨 핀 (드래그)';
        dot.style.left = (p[0] * 100) + '%';
        dot.style.top = ((p[1] / Math.max(0.05, aspH)) * 100) + '%';
        dot.innerHTML = `<span class="pin-lbl">${idx === 0 ? '왼 어깨' : '오른 어깨'}</span>`;
        layer.appendChild(dot);
      });
    }
  }

  function syncOverlayVisibility() {
    const ov = $('#deformImg');
    if (!ov) return;
    const showOv = !holdOrig && !!previewUrl && hasActiveDeform();
    ov.classList.toggle('hidden', !showOv);
  }

  function bindStage() {
    const box = $('#deformCanvasBox');
    const layer = $('#deformPinLayer');
    const baseIm = $('#deformBaseImg');
    if (!box || !baseIm) return;

    baseIm.onload = () => {
      if (baseIm.naturalWidth > 0) {
        if (!natW || !natH) {
          natW = baseIm.naturalWidth;
          natH = baseIm.naturalHeight;
        }
        renderPins();
        applyTransform();
      }
    };

    const clientToNorm = e => {
      const r = baseIm.getBoundingClientRect();
      const aspH = (natW > 0 && natH > 0) ? (natH / natW) : (r.height / Math.max(1, r.width));
      const nx = Math.max(-0.1, Math.min(1.1, (e.clientX - r.left) / Math.max(1, r.width)));
      const ny = Math.max(-0.1, Math.min(aspH * 1.1, ((e.clientY - r.top) / Math.max(1, r.height)) * aspH));
      return [nx, ny];
    };

    if (layer) {
      layer.onpointerdown = e => {
        if (e.button !== 0 || pinMode === 'none') return;
        const dot = e.target.closest('.pin-dot');
        if (dot) {
          e.preventDefault();
          e.stopPropagation();
          pinDrag = { kind: dot.dataset.kind, idx: parseInt(dot.dataset.idx || '0', 10), dot };
          layer.setPointerCapture(e.pointerId);
          return;
        }
        if (pinMode === 'head') {
          e.preventDefault();
          e.stopPropagation();
          cfg.head_c = clientToNorm(e);
          renderPins();
          updateButtons();
          requestPreview('preview');
        }
      };
      layer.onpointermove = e => {
        if (!pinDrag) return;
        const pt = clientToNorm(e);
        if (pinDrag.kind === 'head') {
          cfg.head_c = pt;
        } else if (pinDrag.kind === 'sh') {
          const aspH = (natW > 0 && natH > 0) ? (natH / natW) : 1.45;
          const base = cfg.sh
            ? [cfg.sh[0].slice(), cfg.sh[1].slice()]
            : (autoSh ? [autoSh[0].slice(), autoSh[1].slice()] : [[0.34, 0.52 * aspH], [0.66, 0.52 * aspH]]);
          base[pinDrag.idx] = pt;
          cfg.sh = base;
        }
        renderPins();
        requestPreview('fast');
      };
      const endPin = () => {
        if (!pinDrag) return;
        pinDrag = null;
        updateButtons();
        requestPreview('preview');
      };
      layer.onpointerup = endPin;
      layer.onpointercancel = endPin;
    }

    box.addEventListener('wheel', e => {
      if (e.target.closest('.zoom-bar')) return;
      e.preventDefault();
      zoomAt(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
    }, { passive: false });

    box.oncontextmenu = e => e.preventDefault();
    box.onpointerdown = e => {
      if (!curPath || e.target.closest('.zoom-bar, .pin-dot')) return;
      if ((window.__spaceGrab && e.button === 0) || e.button === 1 || e.button === 2 || (e.button === 0 && pinMode !== 'head' && !zoomIsFit(scale))) {
        e.preventDefault();
        panDrag = { x: e.clientX, y: e.clientY, tx, ty };
        document.body.classList.add('space-grabbing');
        box.setPointerCapture(e.pointerId);
      }
    };
    box.onpointermove = e => {
      if (!panDrag) return;
      tx = panDrag.tx + (e.clientX - panDrag.x);
      ty = panDrag.ty + (e.clientY - panDrag.y);
      applyTransform();
    };
    const endPan = () => { panDrag = null; document.body.classList.remove('space-grabbing'); };
    box.onpointerup = endPan;
    box.onpointercancel = endPan;
  }

  function applyTransform() {
    const inner = $('#deformInner');
    if (inner) inner.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    if ($('#dfZPct')) $('#dfZPct').textContent = zoomPctText($('#deformInner'), scale);
  }

  function zoomAt(nextScale, clientX = null, clientY = null) {
    let mx = null, my = null;
    const box = $('#deformCanvasBox');
    if (box && clientX != null && clientY != null) {
      const r = box.getBoundingClientRect();
      mx = clientX - (r.left + r.width * 0.5);
      my = clientY - (r.top + r.height * 0.5);
    }
    const v = zoomStep({ scale, tx, ty }, nextScale, mx, my);
    scale = v.scale; tx = v.tx; ty = v.ty;
    applyTransform();
  }
  function setScale(s) { zoomAt(s, null, null); }
  function fit() { scale = 1; tx = 0; ty = 0; applyTransform(); }
  function getViewState() { return { scale, tx, ty }; }
  function setViewState(v) {
    if (!v) return;
    const nv = zoomNormView(v);
    scale = nv.scale; tx = nv.tx; ty = nv.ty;
    applyTransform();
  }

  function resetSliders(triggerPreview = true) {
    const keepFill = cfg.fill_mode;
    cfg = Object.assign({}, DEFAULTS, { fill_mode: keepFill });
    previewUrl = '';
    syncUIFromCfg();
    syncOverlayVisibility();
    if (triggerPreview) {
      const ov = $('#deformImg');
      if (ov) ov.removeAttribute('src');
      if ($('#dfStatusInfo')) $('#dfStatusInfo').textContent = '슬라이더를 움직이면 이 장에만 변형이 적용됩니다.';
    }
  }

  async function refreshBaseFromStudio(keepTransform = true) {
    curPath = APP.curPath;
    if (!curPath) {
      baseUrl = '';
      previewUrl = '';
      natW = 0; natH = 0;
      if ($('#deformBaseImg')) $('#deformBaseImg').removeAttribute('src');
      if ($('#deformImg')) { $('#deformImg').removeAttribute('src'); $('#deformImg').classList.add('hidden'); }
      return;
    }
    natW = 0; natH = 0;
    if (window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty()) {
      baseUrl = window.BRUSH.getDataUrl();
    } else {
      baseUrl = await api('raw_url', curPath, 1600);
    }
    if ($('#deformBaseImg')) $('#deformBaseImg').src = baseUrl;
    if (!hasActiveDeform()) {
      previewUrl = '';
      if ($('#deformImg')) $('#deformImg').removeAttribute('src');
      syncOverlayVisibility();
    } else {
      requestPreview('preview');
    }
    if (!keepTransform) fit();
    else applyTransform();
    updateButtons();
  }

  async function loadImage(path, keepTransform = false) {
    curPath = path;
    _reqToken++;
    autoHeadC = null;
    autoSh = null;
    shUnsure = false;
    holdOrig = false;
    natW = 0; natH = 0;
    resetSliders(false);
    if (!path) {
      baseUrl = '';
      if ($('#deformBaseImg')) $('#deformBaseImg').removeAttribute('src');
      if ($('#deformImg')) { $('#deformImg').removeAttribute('src'); $('#deformImg').classList.add('hidden'); }
      updateButtons();
      return;
    }
    await refreshBaseFromStudio(keepTransform);
  }

  async function requestPreview(quality = 'preview', previewNaiBg = false, wantPins = false) {
    if (!curPath) return;
    if (!hasActiveDeform() && !wantPins) {
      previewUrl = '';
      syncOverlayVisibility();
      if ($('#dfWidenWarn')) $('#dfWidenWarn').classList.add('hidden');
      if ($('#dfStatusInfo')) $('#dfStatusInfo').textContent = '슬라이더를 움직이면 이 장에만 변형이 적용됩니다.';
      return;
    }

    if (_busy) {
      if (_queuedQuality !== 'preview' || quality === 'preview') {
        _queuedQuality = quality;
      }
      return;
    }

    _busy = true;
    const tok = ++_reqToken;
    const showSpin = previewNaiBg || (quality === 'preview' && !autoHeadC && (cfg.head_amt > 0.001 || cfg.widen_amt > 0.001 || cfg.erase));
    if (showSpin) {
      $('#naiSpinTxt').textContent = previewNaiBg ? 'NAI 빈 배경 인페인팅 미리보기 중…' : '얼굴 · 캐릭터 영역 분석 중…';
      $('#naiSpin').classList.add('show');
    }

    try {
      const brushDirty = !!(window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
      const sendCfg = Object.assign({}, cfg, {
        nai_model: ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-4-5-full',
        preview_nai_bg: !!previewNaiBg,
        want_pins: !!wantPins || pinMode !== 'none',
      });
      const r = await api('studio_deform_run', curPath, sendCfg, quality, brushDirty ? window.BRUSH.getDataUrl() : null);
      if (tok !== _reqToken && !wantPins) return;
      if (!r || r.stale) return;
      if (!r.ok) {
        if (previewNaiBg) toast(r.why || '미리보기 실패', 'bad');
        return;
      }
      if (r.w > 0 && r.h > 0) {
        natW = r.w;
        natH = r.h;
      }
      if (r.head_c) autoHeadC = r.head_c;
      if (r.sh) autoSh = r.sh;
      shUnsure = !!r.sh_unsure;

      if ($('#dfWidenWarn')) {
        const wOn = (cfg.widen_split ? Math.max(cfg.widen_l, cfg.widen_r) : cfg.widen_amt) > 0.001;
        if (wOn && r.widen_warn && !cfg.sh) {
          $('#dfWidenWarn').textContent = `⚠ ${r.widen_warn} — 상단 [어깨 핀]을 눌러 어깨 위치를 직접 잡아 주세요.`;
          $('#dfWidenWarn').classList.remove('hidden');
        } else {
          $('#dfWidenWarn').classList.add('hidden');
        }
      }
      if ($('#dfStatusInfo')) {
        if (!r.has_face && (cfg.neck_amt > 0.001 || Math.abs(cfg.face_w) > 0.001 || Math.abs(cfg.face_jaw) > 0.001)) {
          $('#dfStatusInfo').textContent = '얼굴 자동 인식이 어려운 구도예요. 머리 작게/어깨는 상단 핀 지정으로 적용할 수 있어요.';
        } else {
          $('#dfStatusInfo').textContent = '\\ 키를 누르는 동안 변형 전과 비교할 수 있어요.';
        }
      }

      if (hasActiveDeform() && r.url) {
        previewUrl = r.url;
        const ov = $('#deformImg');
        if (ov) {
          ov.onload = () => syncOverlayVisibility();
          ov.src = previewUrl;
        }
      }
      renderPins();
    } finally {
      if (showSpin) $('#naiSpin').classList.remove('show');
      _busy = false;
      if (_queuedQuality) {
        const nxt = _queuedQuality;
        _queuedQuality = null;
        requestPreview(nxt);
      }
    }
  }

  async function bakeToStudioCanvas(notify = false) {
    if (!curPath || !hasActiveDeform()) return true;
    if (!window.BRUSH) return false;
    const brushDirty = !!(window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
    const sendCfg = Object.assign({}, cfg, {
      nai_model: ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-4-5-full',
    });
    $('#naiSpinTxt').textContent = cfg.fill_mode === 'nai' && (cfg.head_amt > 0.001 || cfg.widen_amt > 0.001)
      ? '원본 해상도 체형 변형 + NAI 빈 배경 메우기 중…'
      : '원본 해상도에 체형·얼굴 변형 및 AI 배경 메우기 적용 중…';
    $('#naiSpin').classList.add('show');
    try {
      const r = await api('studio_deform_run', curPath, sendCfg, 'bake', brushDirty ? window.BRUSH.getDataUrl() : null);
      if (!r || !r.ok) {
        toast((r && r.why) || '체형·얼굴 변형 적용 실패', 'bad');
        return false;
      }
      await window.BRUSH.applyExternalImageUrl(r.url, notify ? '체형·얼굴 변형을 캔버스에 반영했어요 (Ctrl+Z로 취소 가능)' : '');
      resetSliders(false);
      baseUrl = window.BRUSH.getDataUrl();
      if ($('#deformBaseImg')) $('#deformBaseImg').src = baseUrl;
      if ($('#deformImg')) { $('#deformImg').removeAttribute('src'); $('#deformImg').classList.add('hidden'); }
      updateButtons();
      return true;
    } finally {
      $('#naiSpin').classList.remove('show');
    }
  }

  async function saveToOriginal() {
    if (!curPath) return;
    if (hasActiveDeform()) {
      const ok = await bakeToStudioCanvas(false);
      if (!ok) return;
    }
    if (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) {
      await window.BRUSH.saveToOriginal();
      await refreshBaseFromStudio(true);
    }
  }

  function setHoldOrig(on) {
    if (!active || !baseUrl) return;
    const next = !!on;
    if (holdOrig === next) return;
    holdOrig = next;
    syncOverlayVisibility();
    renderPins();
  }

  function setActive(on) {
    active = !!on;
    updateButtons();
    renderPins();
  }

  function onKeyDown(e) {
    if (!active) return false;
    if (e.code === 'KeyP' || e.code === 'Backslash') { e.preventDefault(); setHoldOrig(true); return true; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (hasActiveDeform()) {
        resetSliders(true);
        toast('조절 중이던 변형 슬라이더를 되돌렸어요');
      } else if (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) {
        window.BRUSH.undo();
        refreshBaseFromStudio(true);
      }
      return true;
    }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') { setScale(scale * 1.25); return true; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') { setScale(scale / 1.25); return true; }
    if (e.code === 'Digit0' || e.code === 'Numpad0') { fit(); return true; }
    return false;
  }

  return {
    init,
    setActive,
    loadImage,
    refreshBaseFromStudio,
    bakeToStudioCanvas,
    saveToOriginal,
    getViewState,
    setViewState,
    setHoldOrig,
    onKeyDown,
    updateButtons,
    isDirty: () => hasActiveDeform(),
    onDirtyChange: fn => { onDirtyChangeCb = fn; },
  };
})();
