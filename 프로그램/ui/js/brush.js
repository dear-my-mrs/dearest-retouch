/* 포토샵 스타일 GPU 가속 브러쉬 & 광택제거 통합 엔진
 * (브러쉬 B · 문지르기 S · 흐리게 U · 광택제거 G · 원본복원 지우개 E · 스포이드 I / Alt)
 * - 100% GPU 하드웨어 가속 캔버스: willReadFrequently 로 인한 소프트웨어 폴백/전체 프레임 복사를 완전히 제거
 * - 실시간 획 레이어(#brushStrokeCanvas) 하드웨어 합성: 드래그 중 붓 자국(d×d)만 그리므로 4K 해상도에서도 렉 0ms
 * - 불투명도(Opacity 1~100%) 획당 정확히 1회 적용 (브러쉬·복원지우개 모두 동일), 흐름(Flow 기본 100%), 필압 오작동 방지
 * - 변경 영역(Bounding Box) 패치 기반 다단계 Undo/Redo (메모리 사용량 1/50, 클릭 지연 0ms) */
window.BRUSH = (() => {
  let active = false;
  let curPath = null;
  let tool = 'paint';          // 'paint' | 'smudge' | 'blur' | 'shine' | 'erase' | 'eyedropper'
  let fgColor = '#f5d0d8';
  let bgColor = '#ffffff';
  let recentColors = ['#f5d0d8', '#ffd8e0', '#2b2b33', '#ffffff', '#000000'];
  let sizePx = 28;             // 원본 픽셀 기준 지름 (1 ~ 300)
  let hardness = 0.5;          // 0.0 (소프트) ~ 1.0 (하드)
  let opacity = 1.0;           // 0.01 ~ 1.0 (획 전체 불투명도 상한)
  let flow = 1.0;              // 0.01 ~ 1.0 (붓 흐름, 기본 100%)
  let blendMode = 'source-over';
  let usePressureSize = true;  // 필압 → 크기
  let usePressureOp = false;   // 필압 → 농도 (기본 OFF: Windows Ink 필압 튐으로 불투명도가 제멋대로 바뀌는 문제 원천 차단)

  let W = 0, H = 0;
  let bgCanvas = null, bgCtx = null;           // 원본 보관용 (GPU 가속 유지)
  let workCanvas = null, workCtx = null;       // 화면 표시 누적 작업본 (#brushCanvas 직접 사용, GPU 가속)
  let strokeCanvas = null, strokeCtx = null;   // 현재 획 오버레이 (#brushStrokeCanvas, CSS opacity/mix-blend-mode 하드웨어 합성)
  let preCanvas = null, preCtx = null;         // 문지르기/광택 브러쉬 Undo 추출용 GPU 스냅샷
  let tipCanvas = null, tipCtx = null;         // 브러쉬 도장 캐시
  let smudgeBuf = null, smudgeCtx = null;      // 문지르기/지우개 도장 버퍼
  let blurBuf = null, blurCtx = null;          // 흐리게: 붓 자리 둘레까지 떠서 흐린 조각
  let sampleCanvas = null, sampleCtx = null;   // 스포이드용 1×1 픽셀 리더 (workCanvas GPU 가속 보존!)
  let patchCanvas = null, patchCtx = null;     // 광택제거용 소형 로컬 패치 리더

  let undoStack = [];
  let redoStack = [];
  let dirty = false;
  let holdOrig = false;
  let drawing = false;
  let picking = false;
  let altHeld = false;
  let lastPt = null;
  let lastValidPenP = 0.7;
  let dirtyBox = null;                         // { x0, y0, x1, y1 } 현재 획의 변경 영역
  let scale = 1, tx = 0, ty = 0, rotDeg = 0;
  let panDrag = null;
  let rotDrag = null;
  let rotHeld = false;
  let curEl = null;
  let onDirtyChangeCb = null;

  const BLEND_CSS_MAP = {
    'source-over': 'normal',
    'multiply': 'multiply',
    'screen': 'screen',
    'overlay': 'overlay',
    'soft-light': 'soft-light',
    'color': 'color',
    'hue': 'hue',
    'lighten': 'lighten',
    'darken': 'darken',
  };

  function syncParamsFromDOM() {
    if ($('#brSize')) {
      const v = parseFloat($('#brSize').value);
      if (!Number.isNaN(v) && v >= 1) sizePx = v;
    }
    if ($('#brHard')) {
      const v = parseFloat($('#brHard').value);
      if (!Number.isNaN(v)) hardness = Math.max(0, Math.min(1, v));
    }
    if ($('#brOpacity')) {
      const v = parseFloat($('#brOpacity').value);
      if (!Number.isNaN(v)) opacity = Math.max(0.01, Math.min(1, v));
    }
    if ($('#brFlow')) {
      const v = parseFloat($('#brFlow').value);
      if (!Number.isNaN(v)) flow = Math.max(0.01, Math.min(1, v));
    }
    if ($('#brBlend') && $('#brBlend').value) {
      blendMode = $('#brBlend').value;
    }
    if ($('#brPressure')) {
      usePressureSize = !!$('#brPressure').checked;
    }
    if ($('#brPressureOp')) {
      usePressureOp = !!$('#brPressureOp').checked;
    }
  }

  function syncStrokeLayerStyle() {
    if (!strokeCanvas) return;
    if (holdOrig) {
      strokeCanvas.style.opacity = '1';
      strokeCanvas.style.mixBlendMode = 'normal';
      return;
    }
    if (tool === 'paint') {
      strokeCanvas.style.opacity = String(opacity);
      strokeCanvas.style.mixBlendMode = BLEND_CSS_MAP[blendMode] || 'normal';
    } else if (tool === 'erase') {
      strokeCanvas.style.opacity = String(opacity);
      strokeCanvas.style.mixBlendMode = 'normal';
    } else {
      strokeCanvas.style.opacity = '1';
      strokeCanvas.style.mixBlendMode = 'normal';
    }
  }

  function init() {
    $$('#brushToolSeg button').forEach(b => {
      b.onclick = () => setTool(b.dataset.t);
    });
    if ($('#brSize')) {
      $('#brSize').oninput = e => {
        sizePx = Math.max(1, Math.min(300, parseFloat(e.target.value) || 28));
        if ($('#vBrSize')) $('#vBrSize').textContent = Math.round(sizePx) + 'px';
        rebuildTip();
        updateCursorSize();
      };
    }
    if ($('#brHard')) {
      $('#brHard').oninput = e => {
        hardness = Math.max(0, Math.min(1, parseFloat(e.target.value)));
        if ($('#vBrHard')) $('#vBrHard').textContent = Math.round(hardness * 100) + '%';
        rebuildTip();
      };
    }
    if ($('#brOpacity')) {
      $('#brOpacity').oninput = e => {
        opacity = Math.max(0.01, Math.min(1, parseFloat(e.target.value) || 1));
        if ($('#vBrOpacity')) $('#vBrOpacity').textContent = Math.round(opacity * 100) + '%';
        syncStrokeLayerStyle();
      };
    }
    if ($('#brFlow')) {
      $('#brFlow').oninput = e => {
        flow = Math.max(0.01, Math.min(1, parseFloat(e.target.value) || 1));
        if ($('#vBrFlow')) $('#vBrFlow').textContent = Math.round(flow * 100) + '%';
      };
    }
    if ($('#brBlend')) {
      $('#brBlend').onchange = e => {
        blendMode = e.target.value || 'source-over';
        syncStrokeLayerStyle();
      };
    }
    if ($('#brPressure')) {
      $('#brPressure').onchange = e => { usePressureSize = !!e.target.checked; };
    }
    if ($('#brPressureOp')) {
      $('#brPressureOp').onchange = e => { usePressureOp = !!e.target.checked; };
    }
    if ($('#brFgCol')) {
      $('#brFgCol').oninput = e => setFg(e.target.value, false);
      $('#brFgCol').onchange = e => setFg(e.target.value, true);
    }
    if ($('#brFgHex')) {
      $('#brFgHex').onchange = e => {
        const v = e.target.value.trim();
        if (/^#[0-9a-f]{6}$/i.test(v)) setFg(v, true);
      };
    }
    if ($('#brBgCol')) {
      $('#brBgCol').oninput = e => { bgColor = e.target.value; syncColorUI(); };
    }
    if ($('#btnBrSwap')) $('#btnBrSwap').onclick = swapColors;
    if ($('#btnBrUndo')) $('#btnBrUndo').onclick = undo;
    if ($('#btnBrRedo')) $('#btnBrRedo').onclick = redo;
    if ($('#btnBrReset')) $('#btnBrReset').onclick = resetAll;
    if ($('#btnBrushSave')) $('#btnBrushSave').onclick = saveToOriginal;
    if ($('#btnAutoNoseDock')) $('#btnAutoNoseDock').onclick = runAutoNose;
    if ($('#btnAutoNoseInsp')) $('#btnAutoNoseInsp').onclick = runAutoNose;

    if ($('#brZIn')) $('#brZIn').onclick = () => setScale(scale * 1.25);
    if ($('#brZOut')) $('#brZOut').onclick = () => setScale(scale / 1.25);
    if ($('#brZFit')) $('#brZFit').onclick = fit;
    if ($('#brRotReset')) $('#brRotReset').onclick = () => { rotDeg = 0; applyTransform(); };
    if ($('#brZ1')) $('#brZ1').onclick = () => {
      if (!workCanvas || !W) return;
      setScale(W / Math.max(workCanvas.clientWidth, 1));
    };

    // GPU 가속 보존: 대형 캔버스에는 절대 willReadFrequently 를 걸지 않는다!
    bgCanvas = document.createElement('canvas');
    bgCtx = bgCanvas.getContext('2d');
    workCanvas = $('#brushCanvas');
    workCtx = workCanvas ? workCanvas.getContext('2d') : null;
    strokeCanvas = $('#brushStrokeCanvas');
    if (!strokeCanvas && $('#brushInner')) {
      strokeCanvas = document.createElement('canvas');
      strokeCanvas.id = 'brushStrokeCanvas';
      strokeCanvas.className = 'brush-stroke-canvas';
      $('#brushInner').appendChild(strokeCanvas);
    }
    strokeCtx = strokeCanvas ? strokeCanvas.getContext('2d') : null;

    preCanvas = document.createElement('canvas');
    preCtx = preCanvas.getContext('2d');
    tipCanvas = document.createElement('canvas');
    tipCtx = tipCanvas.getContext('2d');
    smudgeBuf = document.createElement('canvas');
    smudgeCtx = smudgeBuf.getContext('2d');
    blurBuf = document.createElement('canvas');
    blurCtx = blurBuf.getContext('2d');

    sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 1; sampleCanvas.height = 1;
    sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });

    patchCanvas = document.createElement('canvas');
    patchCtx = patchCanvas.getContext('2d', { willReadFrequently: true });

    curEl = $('#brushCursor');
    if (!curEl) {
      curEl = document.createElement('div');
      curEl.id = 'brushCursor';
      curEl.style.cssText = 'position:fixed;left:-9999px;top:-9999px;pointer-events:none;border:1.8px solid rgba(255,255,255,.95);box-shadow:0 0 0 1px rgba(0,0,0,.65);border-radius:50%;transform:translate(-50%,-50%);display:none;z-index:9999;';
      document.body.appendChild(curEl);
    }

    document.addEventListener('keydown', e => {
      if (!active) return;
      if (e.key === 'Alt' || e.code === 'AltLeft' || e.code === 'AltRight') {
        e.preventDefault();
        if (!altHeld) {
          altHeld = true;
          updateCursorSize();
        }
      }
      if (e.code === 'KeyR' && !e.ctrlKey && !e.metaKey) {
        const tag = (e.target && e.target.tagName) || '';
        if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
        e.preventDefault();
        if (!rotHeld) {
          rotHeld = true;
          if (curEl) curEl.style.display = 'none';
          const box = $('#brushCanvasBox');
          if (box) box.style.cursor = 'grab';
        }
      }
    });
    document.addEventListener('keyup', e => {
      if (e.key === 'Alt' || e.code === 'AltLeft' || e.code === 'AltRight') {
        if (altHeld) {
          altHeld = false;
          updateCursorSize();
        }
      }
      if (e.code === 'KeyR') {
        if (rotHeld) {
          rotHeld = false;
          const box = $('#brushCanvasBox');
          if (box) box.style.cursor = '';
        }
      }
    });
    window.addEventListener('blur', () => {
      if (drawing || picking) finishActiveStroke();
      if (altHeld) { altHeld = false; updateCursorSize(); }
      if (rotHeld) { rotHeld = false; const box = $('#brushCanvasBox'); if (box) box.style.cursor = ''; }
    });

    syncParamsFromDOM();
    syncColorUI();
    syncStrokeLayerStyle();
    renderRecent();
    bindCanvas();
  }

  function expandDirty(cx, cy, rad) {
    const pad = Math.ceil(rad + 4);
    const x0 = Math.max(0, Math.floor(cx - pad));
    const y0 = Math.max(0, Math.floor(cy - pad));
    const x1 = Math.min(W, Math.ceil(cx + pad));
    const y1 = Math.min(H, Math.ceil(cy + pad));
    if (x1 <= x0 || y1 <= y0) return;
    if (!dirtyBox) {
      dirtyBox = { x0, y0, x1, y1 };
    } else {
      if (x0 < dirtyBox.x0) dirtyBox.x0 = x0;
      if (y0 < dirtyBox.y0) dirtyBox.y0 = y0;
      if (x1 > dirtyBox.x1) dirtyBox.x1 = x1;
      if (y1 > dirtyBox.y1) dirtyBox.y1 = y1;
    }
  }

  function pushPatchUndo(x, y, w, h, beforeImgData) {
    if (!beforeImgData || w <= 0 || h <= 0) return;
    undoStack.push({ x, y, w, h, img: beforeImgData });
    if (undoStack.length > 40) undoStack.shift();
    redoStack = [];
    dirty = true;
    updateButtons();
  }

  function pushFullUndo() {
    if (!W || !H || !workCtx) return;
    const full = workCtx.getImageData(0, 0, W, H);
    pushPatchUndo(0, 0, W, H, full);
  }

  function setFg(hex, addRecent) {
    fgColor = hex.toLowerCase();
    if (addRecent) {
      recentColors = [fgColor, ...recentColors.filter(c => c !== fgColor)].slice(0, 10);
      renderRecent();
    }
    syncColorUI();
    rebuildTip();
  }

  function swapColors() {
    const tmp = fgColor;
    fgColor = bgColor;
    bgColor = tmp;
    syncColorUI();
    rebuildTip();
  }

  function syncColorUI() {
    if ($('#brFgCol')) $('#brFgCol').value = fgColor;
    if ($('#brFgHex')) $('#brFgHex').value = fgColor;
    if ($('#brBgCol')) $('#brBgCol').value = bgColor;
  }

  function renderRecent() {
    const box = $('#brRecent');
    if (!box) return;
    box.innerHTML = '';
    recentColors.forEach(c => {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = c;
      b.style.cssText = `width:20px;height:20px;border-radius:5px;border:1.5px solid rgba(0,0,0,.18);background:${c};cursor:pointer;padding:0;`;
      b.onclick = () => setFg(c, false);
      box.appendChild(b);
    });
  }

  function setTool(t) {
    if (drawing || picking) finishActiveStroke();
    tool = t;
    $$('#brushToolSeg button').forEach(x => x.classList.toggle('active', x.dataset.t === t));
    const isShine = (t === 'shine');
    if ($('#brColorSec')) $('#brColorSec').classList.toggle('hidden', isShine);
    if ($('#brShineSec')) $('#brShineSec').classList.toggle('hidden', !isShine);
    if ($('#brBlendRow')) $('#brBlendRow').classList.toggle('hidden', isShine || t === 'erase' || t === 'smudge' || t === 'blur');
    syncStrokeLayerStyle();
    rebuildTip();
    updateCursorSize();
    if (window.NAI && window.NAI.syncTopModeHighlight) window.NAI.syncTopModeHighlight();
  }

  function rebuildTip(diam = sizePx, col = fgColor) {
    const d = Math.max(2, Math.ceil(diam));
    if (tipCanvas.width !== d || tipCanvas.height !== d) {
      tipCanvas.width = d;
      tipCanvas.height = d;
    }
    tipCtx.clearRect(0, 0, d, d);
    const r = d / 2;
    const rgb = hexToRgb(col);
    const g = tipCtx.createRadialGradient(r, r, 0, r, r, r);
    const h = Math.max(0, Math.min(1, hardness));
    if (h >= 0.99) {
      const edge = Math.max(0, 1 - 1.2 / Math.max(2, r));
      g.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`);
      g.addColorStop(edge, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`);
      g.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
    } else {
      const core = Math.pow(h, 1.35) * 0.92;
      const exp = 1.85 - 0.85 * h;
      const steps = 24;
      g.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`);
      if (core > 0.005) g.addColorStop(core, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`);
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        const pos = core + (1 - core) * t;
        const a = Math.pow(0.5 * (1 + Math.cos(Math.PI * t)), exp);
        g.addColorStop(pos, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a.toFixed(4)})`);
      }
      g.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
    }
    tipCtx.fillStyle = g;
    tipCtx.fillRect(0, 0, d, d);
  }

  // 실제 이동 간격 대비 브러쉬 지름 비율로 흐름(Flow) 누적 밀도를 정확히 보정
  // flow === 100% 일 때는 항상 1.0 이므로 클릭이든 드래그든 불투명도(Opacity)가 1% 오차도 없이 정확히 먹는다.
  function dabAlpha(rawFlow, stepDist, diam) {
    const f = Math.max(0.01, Math.min(1.0, rawFlow));
    if (f >= 0.995 || stepDist <= 0) return f;
    const ratio = Math.max(0.04, Math.min(1.0, stepDist / Math.max(1.5, diam)));
    const exp = ratio / 0.25;
    return Math.max(0.005, 1 - Math.pow(1 - f, exp));
  }

  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0];
  }

  function rgbToHex(r, g, b) {
    return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
  }

  function applyTransform() {
    const inner = $('#brushInner');
    if (inner) inner.style.transform = `translate(${tx}px, ${ty}px) rotate(${rotDeg}deg) scale(${scale})`;
    if ($('#brZPct')) $('#brZPct').textContent = zoomPctText($('#brushInner'), scale);
    if ($('#brRotReset')) {
      const deg = Math.round(((rotDeg % 360) + 540) % 360 - 180);
      $('#brRotReset').textContent = `${deg}°`;
      $('#brRotReset').classList.toggle('btn-primary', Math.abs(deg) > 0);
    }
    updateCursorSize();
  }

  function zoomAt(nextScale, clientX = null, clientY = null) {
    let mx = null, my = null;
    const box = $('#brushCanvasBox');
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

  function fit() { scale = 1; tx = 0; ty = 0; rotDeg = 0; applyTransform(); }

  function getViewState() {
    return { scale, tx, ty };
  }

  function setViewState(v) {
    if (!v) return;
    const nv = zoomNormView(v);
    scale = nv.scale; tx = nv.tx; ty = nv.ty;
    applyTransform();
  }

  function updateCursorSize(sampleHex = null) {
    if (!curEl || !workCanvas || !W) return;
    const dispW = Math.max(1, workCanvas.clientWidth * scale);
    const ratio = dispW / Math.max(1, W);
    if (tool === 'eyedropper' || altHeld) {
      curEl.style.width = '34px';
      curEl.style.height = '34px';
      curEl.style.borderColor = sampleHex || fgColor;
      curEl.style.borderWidth = '5px';
      curEl.style.boxShadow = '0 0 0 1.5px rgba(0,0,0,.75), inset 0 0 0 1px rgba(255,255,255,.85)';
    } else {
      const d = Math.max(5, sizePx * ratio);
      curEl.style.width = d + 'px';
      curEl.style.height = d + 'px';
      curEl.style.borderWidth = '1.8px';
      curEl.style.boxShadow = '0 0 0 1px rgba(0,0,0,.65)';
      curEl.style.borderColor = tool === 'erase'
        ? '#fb7185'
        : (tool === 'smudge' ? '#38bdf8' : (tool === 'blur' ? '#AF52DE' : (tool === 'shine' ? '#facc15' : 'rgba(255,255,255,.95)')));
    }
  }

  function updateButtons() {
    if ($('#btnBrUndo')) $('#btnBrUndo').disabled = undoStack.length === 0;
    if ($('#btnBrRedo')) $('#btnBrRedo').disabled = redoStack.length === 0;
    if ($('#btnBrReset')) $('#btnBrReset').disabled = !dirty;
    if ($('#btnBrushSave')) $('#btnBrushSave').disabled = !dirty;
    if ($('#btnStudioSave')) $('#btnStudioSave').disabled = !dirty;
    if (onDirtyChangeCb) onDirtyChangeCb(dirty);
  }

  function undo() {
    if (drawing || picking) finishActiveStroke();
    if (!undoStack.length || !workCtx) return;
    const entry = undoStack.pop();
    const cur = workCtx.getImageData(entry.x, entry.y, entry.w, entry.h);
    redoStack.push({ x: entry.x, y: entry.y, w: entry.w, h: entry.h, img: cur });
    workCtx.putImageData(entry.img, entry.x, entry.y);
    dirty = undoStack.length > 0;
    updateButtons();
  }

  function redo() {
    if (drawing || picking) finishActiveStroke();
    if (!redoStack.length || !workCtx) return;
    const entry = redoStack.pop();
    const cur = workCtx.getImageData(entry.x, entry.y, entry.w, entry.h);
    undoStack.push({ x: entry.x, y: entry.y, w: entry.w, h: entry.h, img: cur });
    workCtx.putImageData(entry.img, entry.x, entry.y);
    dirty = true;
    updateButtons();
  }

  function resetAll() {
    if (drawing || picking) finishActiveStroke();
    if (!W || !H || !workCtx) return;
    pushFullUndo();
    workCtx.clearRect(0, 0, W, H);
    workCtx.drawImage(bgCanvas, 0, 0);
    dirty = false;
    updateButtons();
  }

  function sampleHexAt(px, py) {
    if (!W || !H || !workCanvas) return fgColor;
    const x = Math.max(0, Math.min(W - 1, Math.round(px)));
    const y = Math.max(0, Math.min(H - 1, Math.round(py)));
    sampleCtx.clearRect(0, 0, 1, 1);
    sampleCtx.drawImage(workCanvas, x, y, 1, 1, 0, 0, 1, 1);
    const d = sampleCtx.getImageData(0, 0, 1, 1).data;
    return rgbToHex(d[0], d[1], d[2]);
  }

  function pickColorAt(px, py, addRecent = true) {
    if (!W || !H) return fgColor;
    const hex = sampleHexAt(px, py);
    setFg(hex, addRecent);
    return hex;
  }

  function stampPaint(x, y, pFactor, stepDist = 0) {
    const d = Math.max(1.5, sizePx * (usePressureSize ? (0.35 + 0.65 * pFactor) : 1.0));
    const r = d / 2;
    const raw = flow * (usePressureOp ? (0.25 + 0.75 * pFactor) : 1.0);
    strokeCtx.save();
    strokeCtx.globalAlpha = dabAlpha(raw, stepDist, d);
    strokeCtx.drawImage(tipCanvas, x - r, y - r, d, d);
    strokeCtx.restore();
    expandDirty(x, y, r);
  }

  // 복원 지우개도 strokeCanvas 에 누적 후 획당 opacity 1회만 적용 (20% 불투명도 설정 시 절대 20%를 넘지 않음!)
  function stampErase(x, y, pFactor, stepDist = 0) {
    const d = Math.max(2, Math.ceil(sizePx * (usePressureSize ? (0.35 + 0.65 * pFactor) : 1.0)));
    const r = d / 2;
    if (smudgeBuf.width !== d || smudgeBuf.height !== d) {
      smudgeBuf.width = d; smudgeBuf.height = d;
    }
    smudgeCtx.clearRect(0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'source-over';
    smudgeCtx.drawImage(bgCanvas, x - r, y - r, d, d, 0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'destination-in';
    smudgeCtx.drawImage(tipCanvas, 0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'source-over';

    const raw = flow * (usePressureOp ? (0.25 + 0.75 * pFactor) : 1.0);
    strokeCtx.save();
    strokeCtx.globalAlpha = dabAlpha(raw, stepDist, d);
    strokeCtx.drawImage(smudgeBuf, x - r, y - r);
    strokeCtx.restore();
    expandDirty(x, y, r);
  }

  function stampSmudge(fromX, fromY, toX, toY, pFactor) {
    const d = Math.max(4, Math.ceil(sizePx * (usePressureSize ? (0.5 + 0.5 * pFactor) : 1.0)));
    const r = d / 2;
    if (smudgeBuf.width !== d || smudgeBuf.height !== d) {
      smudgeBuf.width = d; smudgeBuf.height = d;
    }
    smudgeCtx.clearRect(0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'source-over';
    smudgeCtx.drawImage(workCanvas, fromX - r, fromY - r, d, d, 0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'destination-in';
    smudgeCtx.drawImage(tipCanvas, 0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'source-over';

    const pOp = usePressureOp ? (0.35 + 0.65 * pFactor) : 1.0;
    workCtx.save();
    workCtx.globalAlpha = Math.max(0.03, Math.min(0.95, flow * opacity * pOp));
    workCtx.drawImage(smudgeBuf, toX - r, toY - r);
    workCtx.restore();
    expandDirty(fromX, fromY, r);
    expandDirty(toX, toY, r);
  }

  // 흐리게 (포토샵 흐림 효과 도구): 붓 자리의 그림을 흐리게 만든 조각을 붓 모양대로 덮음. 같은 곳을 여러 번 지나가면 더 흐려짐.
  // 흐림 정도는 붓 크기에 비례(지름의 6%, 0.6~8px), 세기는 불투명도 × 플로우.
  function stampBlur(x, y, pFactor) {
    const d = Math.max(4, Math.ceil(sizePx * (usePressureSize ? (0.5 + 0.5 * pFactor) : 1.0)));
    const r = d / 2;
    const sig = Math.max(0.6, Math.min(8, d * 0.06));
    const pad = Math.ceil(sig * 3);
    const bw = d + pad * 2;
    if (blurBuf.width !== bw || blurBuf.height !== bw) {
      blurBuf.width = bw; blurBuf.height = bw;
    }
    // 가장자리가 어두워지지 않게 붓보다 넓게 떠서 흐린 뒤 가운데만 씀
    const sx = Math.round(x - r) - pad, sy = Math.round(y - r) - pad;
    blurCtx.clearRect(0, 0, bw, bw);
    blurCtx.filter = `blur(${sig.toFixed(2)}px)`;
    blurCtx.drawImage(workCanvas, sx, sy, bw, bw, 0, 0, bw, bw);
    blurCtx.filter = 'none';
    if (smudgeBuf.width !== d || smudgeBuf.height !== d) {
      smudgeBuf.width = d; smudgeBuf.height = d;
    }
    smudgeCtx.clearRect(0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'source-over';
    smudgeCtx.drawImage(blurBuf, pad, pad, d, d, 0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'destination-in';
    smudgeCtx.drawImage(tipCanvas, 0, 0, d, d);
    smudgeCtx.globalCompositeOperation = 'source-over';

    const pOp = usePressureOp ? (0.35 + 0.65 * pFactor) : 1.0;
    workCtx.save();
    workCtx.globalAlpha = Math.max(0.03, Math.min(1, flow * opacity * pOp));
    workCtx.drawImage(smudgeBuf, sx + pad, sy + pad);
    workCtx.restore();
    expandDirty(x, y, r + 1);
  }

  // 실시간 광택 제거 브러쉬: 코·볼·입술·머리카락 하이라이트만 주변 피부/바탕 톤으로 부드럽게 녹이고 어두운 선화는 보호
  const RIM_ANGLES = Array.from({ length: 12 }, (_, k) => {
    const a = (k / 12) * Math.PI * 2;
    return [Math.cos(a), Math.sin(a)];
  });

  function stampShine(cx, cy, pFactor, stepDist = 0) {
    const d = Math.max(4, Math.round(sizePx * (usePressureSize ? (0.4 + 0.6 * pFactor) : 1.0)));
    const r = d / 2;
    const margin = Math.ceil(r * 1.35) + 2;
    const x0 = Math.max(0, Math.floor(cx - margin));
    const y0 = Math.max(0, Math.floor(cy - margin));
    const x1 = Math.min(W, Math.ceil(cx + margin));
    const y1 = Math.min(H, Math.ceil(cy + margin));
    const pw = x1 - x0, ph = y1 - y0;
    if (pw < 3 || ph < 3) return;

    if (patchCanvas.width < pw || patchCanvas.height < ph) {
      patchCanvas.width = Math.max(patchCanvas.width, pw + 32);
      patchCanvas.height = Math.max(patchCanvas.height, ph + 32);
    }
    patchCtx.clearRect(0, 0, pw, ph);
    patchCtx.drawImage(workCanvas, x0, y0, pw, ph, 0, 0, pw, ph);
    const imgData = patchCtx.getImageData(0, 0, pw, ph);
    const data = imgData.data;

    const lcx = cx - x0, lcy = cy - y0;
    const rimR = r * 1.18;
    const rimSamples = [];
    for (let k = 0; k < RIM_ANGLES.length; k++) {
      const [ux, uy] = RIM_ANGLES[k];
      const sx = Math.max(0, Math.min(pw - 1, Math.round(lcx + ux * rimR)));
      const sy = Math.max(0, Math.min(ph - 1, Math.round(lcy + uy * rimR)));
      const o = (sy * pw + sx) * 4;
      const rr = data[o], gg = data[o + 1], bb = data[o + 2];
      const lum = 0.299 * rr + 0.587 * gg + 0.114 * bb;
      rimSamples.push({ ux, uy, r: rr, g: gg, b: bb, lum, w: 1.0 });
    }
    // 긴 광택 줄기 위에 걸친 밝은 테두리 샘플은 가중치를 낮춰 실제 주변 피부·머리카락 색만 참조
    const sortedLum = rimSamples.map(s => s.lum).sort((a, b) => a - b);
    const refLum = sortedLum[Math.min(sortedLum.length - 1, Math.floor(sortedLum.length * 0.55))];
    const darkCut = sortedLum[Math.max(0, Math.floor(sortedLum.length * 0.15))];
    for (let k = 0; k < rimSamples.length; k++) {
      const s = rimSamples[k];
      if (s.lum > refLum + 16) s.w = 0.06;
      else if (s.lum < darkCut - 28) s.w = 0.2; // 진한 외곽선이 번지지 않게 약화
    }

    const strength = dabAlpha(opacity * flow * (usePressureOp ? (0.35 + 0.65 * pFactor) : 1.0), stepDist, d);
    const bx0 = Math.max(0, Math.floor(lcx - r));
    const by0 = Math.max(0, Math.floor(lcy - r));
    const bx1 = Math.min(pw, Math.ceil(lcx + r));
    const by1 = Math.min(ph, Math.ceil(lcy + r));
    const invR = 1 / Math.max(1.5, r);

    for (let py = by0; py < by1; py++) {
      const ry = (py - lcy) * invR;
      const ry2 = ry * ry;
      for (let px = bx0; px < bx1; px++) {
        const rx = (px - lcx) * invR;
        const d2 = rx * rx + ry2;
        if (d2 >= 1) continue;

        let wrSum = 0, ar = 0, ag = 0, ab = 0;
        for (let k = 0; k < rimSamples.length; k++) {
          const s = rimSamples[k];
          const dot = rx * s.ux + ry * s.uy;
          const dirW = Math.max(0.15, 1.0 + 0.85 * dot) * s.w;
          wrSum += dirW;
          ar += s.r * dirW;
          ag += s.g * dirW;
          ab += s.b * dirW;
        }
        if (wrSum <= 1e-5) continue;
        ar /= wrSum; ag /= wrSum; ab /= wrSum;
        const baseLum = 0.299 * ar + 0.587 * ag + 0.114 * ab;

        const o = (py * pw + px) * 4;
        const cr = data[o], cg = data[o + 1], cb = data[o + 2];
        const curLum = 0.299 * cr + 0.587 * cg + 0.114 * cb;

        // 주변 바탕보다 어두운 코 선·속눈썹 선화는 지워지지 않게 보호
        if (curLum < baseLum - 12) continue;
        const hiBoost = curLum >= baseLum ? 1.0 : Math.max(0, (curLum - (baseLum - 12)) / 12);
        const fall = Math.pow(1 - d2, 1.35);
        const k = Math.min(1, fall * strength * hiBoost);
        if (k <= 0.004) continue;

        data[o] = Math.round(cr + (ar - cr) * k);
        data[o + 1] = Math.round(cg + (ag - cg) * k);
        data[o + 2] = Math.round(cb + (ab - cb) * k);
      }
    }
    workCtx.putImageData(imgData, x0, y0, bx0, by0, bx1 - bx0, by1 - by0);
    expandDirty(cx, cy, r);
  }

  function finishActiveStroke() {
    if (picking) {
      picking = false;
      setFg(fgColor, true);
      return;
    }
    if (!drawing) return;
    drawing = false;
    lastPt = null;

    if (dirtyBox && W && H) {
      const bx = Math.max(0, dirtyBox.x0);
      const by = Math.max(0, dirtyBox.y0);
      const bw = Math.min(W, dirtyBox.x1) - bx;
      const bh = Math.min(H, dirtyBox.y1) - by;
      if (bw > 0 && bh > 0) {
        if (tool === 'paint' || tool === 'erase') {
          const before = workCtx.getImageData(bx, by, bw, bh);
          workCtx.save();
          workCtx.globalAlpha = opacity;
          workCtx.globalCompositeOperation = (tool === 'paint') ? blendMode : 'source-over';
          workCtx.drawImage(strokeCanvas, bx, by, bw, bh, bx, by, bw, bh);
          workCtx.restore();
          strokeCtx.clearRect(bx, by, bw, bh);
          pushPatchUndo(bx, by, bw, bh, before);
        } else if (tool === 'smudge' || tool === 'blur' || tool === 'shine') {
          const before = preCtx.getImageData(bx, by, bw, bh);
          pushPatchUndo(bx, by, bw, bh, before);
        }
      }
    }
    if (strokeCtx && W && H && !holdOrig) {
      strokeCtx.clearRect(0, 0, W, H);
    }
    dirtyBox = null;
    updateButtons();
  }

  function bindCanvas() {
    const cv = workCanvas;
    const box = $('#brushCanvasBox');
    if (!cv || !box) return;

    const getImgPt = e => {
      const r = cv.getBoundingClientRect();
      const cx = r.left + r.width * 0.5;
      const cy = r.top + r.height * 0.5;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const rad = -rotDeg * Math.PI / 180;
      const c = Math.cos(rad), s = Math.sin(rad);
      const ux = dx * c - dy * s;
      const uy = dx * s + dy * c;
      const dispW = Math.max(1, cv.clientWidth * scale);
      const dispH = Math.max(1, cv.clientHeight * scale);
      let p = 1.0;
      if (e.pointerType === 'pen') {
        if (e.pressure > 0) {
          p = Math.max(0.05, Math.min(1.0, e.pressure));
          lastValidPenP = p;
        } else {
          // 펜을 떼거나 가볍게 닿을 때 pressure===0 이 1.0(100% 폭주)으로 튀던 버그 방지
          p = drawing ? Math.max(0.05, lastValidPenP * 0.5) : 0.5;
        }
      }
      return {
        x: (ux / dispW + 0.5) * W,
        y: (uy / dispH + 0.5) * H,
        p,
      };
    };

    const startRotate = e => {
      if (drawing || picking) finishActiveStroke();
      const r = cv.getBoundingClientRect();
      const cx = r.left + r.width * 0.5;
      const cy = r.top + r.height * 0.5;
      rotDrag = {
        cx, cy,
        startAng: Math.atan2(e.clientY - cy, e.clientX - cx) * 180 / Math.PI,
        startDeg: rotDeg,
      };
      document.body.classList.add('space-grabbing');
      box.setPointerCapture(e.pointerId);
    };

    box.addEventListener('wheel', e => {
      if (e.target.closest('.zoom-bar')) return;
      e.preventDefault();
      zoomAt(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
    }, { passive: false });

    box.onpointerdown = e => {
      if (!W) return;
      if (e.target.closest('.zoom-bar')) return;
      if (rotHeld && e.button === 0) {
        e.preventDefault();
        startRotate(e);
        return;
      }
      if ((window.__spaceGrab && e.button === 0) || e.button === 1 || e.button === 2) {
        if (drawing || picking) finishActiveStroke();
        e.preventDefault();
        panDrag = { x: e.clientX, y: e.clientY, tx, ty };
        document.body.classList.add('space-grabbing');
        box.setPointerCapture(e.pointerId);
        return;
      }
      // 그림 바깥 회색 여백에서 누른 획도 그대로 시작한다 (스포이드는 그림 위에서만)
      if (e.button === 0 && e.target !== cv && tool !== 'eyedropper' && !e.altKey && !altHeld) cv.onpointerdown(e);
    };
    box.onpointermove = e => {
      if (curEl && W && !window.__spaceGrab && !rotHeld && !panDrag && !rotDrag && curEl.style.display !== 'block') {
        updateCursorSize();
        curEl.style.display = 'block';
      }
      if (curEl && curEl.style.display === 'block') {
        curEl.style.left = e.clientX + 'px';
        curEl.style.top = e.clientY + 'px';
      }
      box.classList.toggle('ring-on', !!curEl && curEl.style.display === 'block');
      if (rotDrag) {
        const ang = Math.atan2(e.clientY - rotDrag.cy, e.clientX - rotDrag.cx) * 180 / Math.PI;
        let next = rotDrag.startDeg + (ang - rotDrag.startAng);
        if (e.shiftKey) next = Math.round(next / 15) * 15;
        rotDeg = next;
        applyTransform();
        return;
      }
      if (panDrag) {
        tx = panDrag.tx + (e.clientX - panDrag.x);
        ty = panDrag.ty + (e.clientY - panDrag.y);
        applyTransform();
      }
    };
    const endPan = () => { panDrag = null; rotDrag = null; document.body.classList.remove('space-grabbing'); };
    box.onpointerup = endPan;
    box.onpointercancel = endPan;

    cv.style.cursor = 'none';
    cv.oncontextmenu = e => e.preventDefault();
    box.oncontextmenu = e => e.preventDefault();
    // 붓 테두리는 그림 위뿐 아니라 둘레 회색 여백에서도 보인다
    box.onpointerenter = e => {
      if (!curEl || !W || window.__spaceGrab || rotHeld) return;
      updateCursorSize();
      curEl.style.left = e.clientX + 'px';
      curEl.style.top = e.clientY + 'px';
      curEl.style.display = 'block';
      box.classList.add('ring-on');
    };
    box.onpointerleave = () => {
      if (curEl && !drawing) { curEl.style.display = 'none'; box.classList.remove('ring-on'); }
    };

    cv.onpointerdown = e => {
      if (!W) return;
      if (rotHeld && e.button === 0) {
        e.preventDefault();
        startRotate(e);
        return;
      }
      if (e.button === 2 || e.button === 1 || (window.__spaceGrab && e.button === 0)) {
        if (drawing || picking) finishActiveStroke();
        e.preventDefault();
        panDrag = { x: e.clientX, y: e.clientY, tx, ty };
        document.body.classList.add('space-grabbing');
        box.setPointerCapture(e.pointerId);
        return;
      }
      if (e.button !== 0) return;
      if (drawing || picking) finishActiveStroke();
      e.preventDefault();
      syncParamsFromDOM();
      if (holdOrig) setHoldOrig(false);

      const pt = getImgPt(e);
      if (tool === 'eyedropper' || e.altKey || altHeld) {
        picking = true;
        cv.setPointerCapture(e.pointerId);
        const hx = pickColorAt(pt.x, pt.y, true);
        updateCursorSize(hx);
        return;
      }
      cv.setPointerCapture(e.pointerId);
      drawing = true;
      dirtyBox = null;
      lastPt = pt;
      syncStrokeLayerStyle();

      if (tool === 'paint') {
        rebuildTip(sizePx, fgColor);
        strokeCtx.clearRect(0, 0, W, H);
        stampPaint(pt.x, pt.y, pt.p, 0);
      } else if (tool === 'erase') {
        rebuildTip(sizePx, '#ffffff');
        strokeCtx.clearRect(0, 0, W, H);
        stampErase(pt.x, pt.y, pt.p, 0);
      } else if (tool === 'smudge') {
        rebuildTip(sizePx, '#ffffff');
        if (preCanvas.width !== W || preCanvas.height !== H) {
          preCanvas.width = W; preCanvas.height = H;
        }
        preCtx.clearRect(0, 0, W, H);
        preCtx.drawImage(workCanvas, 0, 0);
      } else if (tool === 'blur') {
        rebuildTip(sizePx, '#ffffff');
        if (preCanvas.width !== W || preCanvas.height !== H) {
          preCanvas.width = W; preCanvas.height = H;
        }
        preCtx.clearRect(0, 0, W, H);
        preCtx.drawImage(workCanvas, 0, 0);
        stampBlur(pt.x, pt.y, pt.p);
      } else if (tool === 'shine') {
        if (preCanvas.width !== W || preCanvas.height !== H) {
          preCanvas.width = W; preCanvas.height = H;
        }
        preCtx.clearRect(0, 0, W, H);
        preCtx.drawImage(workCanvas, 0, 0);
        stampShine(pt.x, pt.y, pt.p, 0);
      }
    };

    cv.onpointermove = e => {
      if (e.altKey !== altHeld) altHeld = e.altKey;
      const pt = getImgPt(e);
      if (curEl && !window.__spaceGrab && !rotHeld) {
        const liveHex = (tool === 'eyedropper' || altHeld) ? sampleHexAt(pt.x, pt.y) : null;
        updateCursorSize(liveHex);
        curEl.style.left = e.clientX + 'px';
        curEl.style.top = e.clientY + 'px';
        curEl.style.display = 'block';
      }
      if (picking) {
        const hx = pickColorAt(pt.x, pt.y, false);
        updateCursorSize(hx);
        return;
      }
      if (!drawing || !lastPt) return;

      const events = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : [e];
      for (let evIdx = 0; evIdx < events.length; evIdx++) {
        const cpt = events.length > 1 ? getImgPt(events[evIdx]) : pt;
        const dx = cpt.x - lastPt.x, dy = cpt.y - lastPt.y;
        const dist = Math.hypot(dx, dy);
        const stepFactor = tool === 'smudge' ? 0.15 : (tool === 'blur' ? 0.2 : (tool === 'shine' ? 0.22 : 0.12));
        const step = Math.max(0.75, sizePx * stepFactor);
        if (dist >= step * 0.4) {
          const n = Math.max(1, Math.ceil(dist / step));
          const actualStep = dist / n;
          let prevX = lastPt.x, prevY = lastPt.y;
          for (let i = 1; i <= n; i++) {
            const t = i / n;
            const nx = lastPt.x + dx * t;
            const ny = lastPt.y + dy * t;
            const np = lastPt.p + (cpt.p - lastPt.p) * t;
            if (tool === 'paint') stampPaint(nx, ny, np, actualStep);
            else if (tool === 'erase') stampErase(nx, ny, np, actualStep);
            else if (tool === 'smudge') stampSmudge(prevX, prevY, nx, ny, np);
            else if (tool === 'blur') stampBlur(nx, ny, np);
            else if (tool === 'shine') stampShine(nx, ny, np, actualStep);
            prevX = nx; prevY = ny;
          }
          lastPt = cpt;
        }
      }
    };

    cv.onpointerup = finishActiveStroke;
    cv.onpointercancel = finishActiveStroke;
    cv.onlostpointercapture = () => { if (drawing || picking) finishActiveStroke(); };
  }

  async function loadImage(path, keepTransform = false) {
    if (drawing || picking) finishActiveStroke();
    curPath = path;
    undoStack = []; redoStack = []; dirty = false; holdOrig = false;
    if (!keepTransform) fit();
    updateButtons();
    if (!path) { W = 0; H = 0; return; }
    const url = await api('raw_url', path, 4096);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    if (curPath !== path) return;
    W = img.naturalWidth; H = img.naturalHeight;
    bgCanvas.width = W; bgCanvas.height = H; bgCtx.drawImage(img, 0, 0);
    workCanvas.width = W; workCanvas.height = H; workCtx.drawImage(img, 0, 0);
    strokeCanvas.width = W; strokeCanvas.height = H; strokeCtx.clearRect(0, 0, W, H);
    syncStrokeLayerStyle();
    rebuildTip();
    applyTransform();
    updateCursorSize();
    updateButtons();
  }

  async function applyExternalImageUrl(url, toastMsg = '') {
    if (!url || !W || !H || !workCtx) return false;
    if (drawing || picking) finishActiveStroke();
    const img = new Image();
    img.crossOrigin = 'anonymous';
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    pushFullUndo();
    workCtx.clearRect(0, 0, W, H);
    workCtx.drawImage(img, 0, 0, W, H);
    dirty = true;
    updateButtons();
    if (toastMsg) toast(toastMsg, 'good');
    return true;
  }

  async function runAutoNose() {
    if (!curPath || !W) {
      toast('먼저 편집할 이미지를 선택해 주세요', 'bad');
      return;
    }
    if (drawing || picking) finishActiveStroke();
    const amt = $('#shAutoAmt') ? parseFloat($('#shAutoAmt').value) || 1.0 : 1.0;
    const sens = $('#shAutoSens') ? parseFloat($('#shAutoSens').value) || 1.1 : 1.1;
    $('#naiSpinTxt').textContent = '코 광택 자동 감지 · 제거 중…';
    $('#naiSpin').classList.add('show');
    try {
      const baseData = dirty ? workCanvas.toDataURL('image/png') : null;
      const r = await api('studio_auto_nose', curPath, baseData, amt, sens);
      if (!r || !r.ok) {
        toast((r && r.why) || '코 광택을 찾지 못했어요. 광택 브러쉬로 직접 문질러 지워 보세요.', 'bad');
        return;
      }
      await applyExternalImageUrl(r.url, `코 광택을 자동 제거했어요 (Ctrl+Z로 취소 가능)`);
    } finally {
      $('#naiSpin').classList.remove('show');
    }
  }

  async function saveToOriginal() {
    if (drawing || picking) finishActiveStroke();
    if (!curPath || !dirty || !W) return false;
    if ($('#btnBrushSave')) $('#btnBrushSave').disabled = true;
    if ($('#btnStudioSave')) $('#btnStudioSave').disabled = true;
    $('#naiSpinTxt').textContent = '편집 결과를 원본 해상도로 저장 중…';
    $('#naiSpin').classList.add('show');
    try {
      const dataUrl = workCanvas.toDataURL('image/png');
      const r = await api('brush_apply', curPath, dataUrl);
      if (!r || !r.ok) {
        toast((r && r.why) || '저장 실패', 'bad');
        return false;
      }
      toast('원본에 저장했어요 (이전\\브러쉬에 자동 백업됨)', 'good');
      await loadImage(curPath, true);
      if (window.NAI) window.NAI.reloadImage(curPath, r.raw_url);
      await refreshFiles();
      return true;
    } finally {
      $('#naiSpin').classList.remove('show');
      updateButtons();
    }
  }

  function setActive(on) {
    if (!on && (drawing || picking)) finishActiveStroke();
    active = !!on;
    if (!active && curEl) curEl.style.display = 'none';
    if (active && APP.curPath && curPath !== APP.curPath) {
      loadImage(APP.curPath);
    }
    updateCursorSize();
  }

  function setHoldOrig(on) {
    if (drawing || picking) return;
    const next = !!on;
    if (holdOrig === next) return;
    holdOrig = next;
    if (!strokeCtx || !W || !H) return;
    if (holdOrig) {
      syncStrokeLayerStyle();
      strokeCtx.clearRect(0, 0, W, H);
      strokeCtx.drawImage(bgCanvas, 0, 0);
    } else {
      strokeCtx.clearRect(0, 0, W, H);
      syncStrokeLayerStyle();
    }
  }

  function onKeyDown(e) {
    if (!active) return false;
    if (e.code === 'KeyP' || e.code === 'Backslash') { e.preventDefault(); setHoldOrig(true); return true; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return true;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); redo(); return true; }
    if (e.code === 'BracketLeft') {
      if (e.shiftKey) {
        hardness = Math.max(0, Math.round((hardness - 0.1) * 100) / 100);
        if ($('#brHard')) { $('#brHard').value = hardness; if (window.syncRangeFill) window.syncRangeFill($('#brHard')); }
        if ($('#vBrHard')) $('#vBrHard').textContent = Math.round(hardness * 100) + '%';
        rebuildTip(); return true;
      }
      const step = sizePx <= 15 ? 1 : (sizePx <= 60 ? 4 : 12);
      sizePx = Math.max(1, sizePx - step);
      if ($('#brSize')) { $('#brSize').value = sizePx; if (window.syncRangeFill) window.syncRangeFill($('#brSize')); }
      if ($('#vBrSize')) $('#vBrSize').textContent = Math.round(sizePx) + 'px';
      rebuildTip(); updateCursorSize(); return true;
    }
    if (e.code === 'BracketRight') {
      if (e.shiftKey) {
        hardness = Math.min(1, Math.round((hardness + 0.1) * 100) / 100);
        if ($('#brHard')) { $('#brHard').value = hardness; if (window.syncRangeFill) window.syncRangeFill($('#brHard')); }
        if ($('#vBrHard')) $('#vBrHard').textContent = Math.round(hardness * 100) + '%';
        rebuildTip(); return true;
      }
      const step = sizePx < 15 ? 1 : (sizePx < 60 ? 4 : 12);
      sizePx = Math.min(300, sizePx + step);
      if ($('#brSize')) { $('#brSize').value = sizePx; if (window.syncRangeFill) window.syncRangeFill($('#brSize')); }
      if ($('#vBrSize')) $('#vBrSize').textContent = Math.round(sizePx) + 'px';
      rebuildTip(); updateCursorSize(); return true;
    }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') { setScale(scale * 1.25); return true; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') { setScale(scale / 1.25); return true; }
    if (e.code === 'Digit0' || e.code === 'Numpad0') { fit(); return true; }
    if (e.code === 'Escape' && Math.abs(rotDeg) > 0.1) { rotDeg = 0; applyTransform(); return true; }
    if (e.code === 'KeyB') { setTool('paint'); return true; }
    if (e.code === 'KeyS') { setTool('smudge'); return true; }
    if (e.code === 'KeyU') { setTool('blur'); return true; }
    if (e.code === 'KeyG') { setTool('shine'); return true; }
    if (e.code === 'KeyE') { setTool('erase'); return true; }
    if (e.code === 'KeyI') { setTool('eyedropper'); return true; }
    if (e.code === 'KeyX') { swapColors(); return true; }
    return false;
  }

  return {
    init,
    setActive,
    setTool,
    getTool: () => tool,
    loadImage,
    setHoldOrig,
    onKeyDown,
    undo,
    redo,
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    clearRedo: () => { if (redoStack.length) { redoStack = []; updateButtons(); } },
    saveToOriginal,
    runAutoNose,
    applyExternalImageUrl,
    getViewState,
    setViewState,
    isDirty: () => !!dirty,
    hasLoadedPath: p => !!(p && curPath === p && W > 0),
    getWorkCanvas: () => workCanvas,
    getDataUrl: () => (workCanvas && W ? workCanvas.toDataURL('image/png') : null),
    onDirtyChange: fn => { onDirtyChangeCb = fn; },
  };
})();
