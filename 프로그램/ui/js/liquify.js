/* 포토샵 픽셀 유동화 (Liquify) + 고정 칠하기 + 배경 보호 (LaMa / NAI API) — 통합 한장 편집 연동
 * 도구: 밀기(W), 오목(S), 볼록(B), 고정(F), 광택지우개(E), 복원(R)
 * - 브러쉬·광택·NAI 부분수정 작업본(BRUSH.getWorkCanvas)과 실시간으로 픽셀 및 확대/이동 위치 공유 */
window.LIQUIFY = (() => {
  let active = false;
  let tool = 'push';      // 'push' | 'pucker' | 'bloat' | 'fix' | 'erase' | 'restore'
  // 브러쉬 크기는 포토샵처럼 '원본 그림 픽셀로 잰 지름'(1px ~ 그림 가로의 2배). 확대해도 그림 기준 크기는 그대로.
  let brushPx = 0;        // 0 = 아직 안 정함 (그림을 열 때 저장해 둔 값 또는 그림 가로의 5%)
  let origW = 0;          // 원본 그림 가로 픽셀 (작업 캔버스 W 는 줄여 쓸 수 있어서 따로 둠)
  let sizeDrag = null;    // Alt + 우클릭 드래그로 크기 바꾸는 중
  let strength = 0.45;    // 압력 0.1 ~ 1.0
  let W = 0, H = 0;       // 캔버스 작업 해상도 (최대 1600px. 그보다 작은 그림은 원본 픽셀 그대로)
  let srcPixels = null;   // 현재 기준 Uint8ClampedArray (W*H*4)
  let outImage = null;    // 출력 ImageData
  let dispX = null;       // Float32Array (W*H)
  let dispY = null;       // Float32Array (W*H)
  let fixMask = null;     // Float32Array (W*H) 0..1 고정 보호 영역
  let eraseAlpha = null;  // Float32Array (W*H) 0..1 광택 지우개 마스크
  let eraseRgb = null;    // Uint8ClampedArray (W*H*3) 광택 지우개 채움 색
  let ops = [];           // 원본 해상도 반영용 기록 [{t,x,y,dx,dy,r,s}]
  let undoStack = [];     // [{dx, dy, fix, ea, er, ops}]
  let redoStack = [];     // 실행취소한 것을 다시 실행 (Ctrl+Shift+Z · Ctrl+Y)
  let holdOrig = false;
  let drawing = false;
  let lastPt = null;
  let repeatTimer = null;
  let curPath = null;
  let scale = 1, tx = 0, ty = 0;
  let panDrag = null;
  let previewCandId = null;
  let inPreview = false;
  let onDirtyChangeCb = null;

  function init() {
    $$('#liqToolSeg button').forEach(b => {
      b.onclick = () => setTool(b.dataset.t);
    });
    $('#liqSize').oninput = e => setBrushPx(sliderToPx(parseFloat(e.target.value) || 0), false, true);
    $('#liqSize').onchange = () => uiSave('liq_size_px', brushPx);
    $('#liqStr').oninput = e => {
      strength = parseFloat(e.target.value);
      $('#vLiqStr').textContent = Math.round(strength * 100) + '%';
    };
    $('#btnLiqUndo').onclick = undo;
    if ($('#btnLiqRedo')) $('#btnLiqRedo').onclick = redo;
    $('#btnLiqReset').onclick = resetAll;
    $('#btnLiqSave').onclick = saveToOriginal;
    if ($('#btnLiqBake')) $('#btnLiqBake').onclick = () => bakeToStudioCanvas(true);
    if ($('#btnLiqClearFix')) $('#btnLiqClearFix').onclick = clearFixMask;
    if ($('#btnLiqPreview')) $('#btnLiqPreview').onclick = previewWithBgProtect;
    if ($('#btnLiqBackEdit')) $('#btnLiqBackEdit').onclick = exitPreview;

    if ($('#liqCharOnly')) {
      $('#liqCharOnly').onchange = () => {
        const on = $('#liqCharOnly').checked;
        if ($('#liqFillBox')) $('#liqFillBox').classList.toggle('hidden', !on);
        if ($('#liqBgTag')) {
          $('#liqBgTag').textContent = on ? '배경 보호' : '전체 변형';
          $('#liqBgTag').classList.toggle('on', on);
        }
        invalidatePreview();
        updateButtons();
      };
    }
    if ($('#liqFillMode')) {
      const syncLiqNai = () => {
        if ($('#liqNaiModelBox')) $('#liqNaiModelBox').classList.toggle('hidden', $('#liqFillMode').value !== 'nai');
      };
      syncLiqNai();
      $('#liqFillMode').onchange = () => {
        syncLiqNai();
        invalidatePreview();
        updateButtons();
      };
    }

    $('#liqZIn').onclick = () => setScale(scale * 1.25);
    $('#liqZOut').onclick = () => setScale(scale / 1.25);
    $('#liqZFit').onclick = fit;
    $('#liqZ1').onclick = () => { const cv = $('#liqCanvas'); setScale(cv && W && cv.clientWidth ? W / cv.clientWidth : 2); };

    bindCanvas();
  }

  function setTool(t) {
    tool = t;
    $$('#liqToolSeg button').forEach(x => x.classList.toggle('active', x.dataset.t === t));
    const cur = $('#liqCursor');
    if (cur) {
      cur.classList.toggle('fix', t === 'fix');
      cur.classList.toggle('erase', t === 'erase');
    }
    if (t === 'erase' && brushR() > 0.05) setBrushPx(0.05 * refW());     // 광택 지우개는 작은 붓으로 시작
    if (inPreview) exitPreview();
  }

  function invalidatePreview() {
    previewCandId = null;
    if (inPreview) exitPreview();
  }

  function exitPreview() {
    inPreview = false;
    const im = $('#liqPrevImg');
    if (im) im.classList.add('hidden');
    if ($('#btnLiqBackEdit')) $('#btnLiqBackEdit').classList.add('hidden');
    if (srcPixels && !holdOrig) renderRegion(0, 0, W, H);
    updateButtons();
  }

  function fit() { scale = 1; tx = 0; ty = 0; applyTransform(); }
  function zoomAt(nextScale, clientX = null, clientY = null) {
    let mx = null, my = null;
    const box = $('#liqCanvasBox');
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
  function getViewState() { return { scale, tx, ty }; }
  function setViewState(v) {
    if (!v) return;
    const nv = zoomNormView(v);
    scale = nv.scale; tx = nv.tx; ty = nv.ty;
    applyTransform();
  }

  function applyTransform() {
    const inner = $('#liqInner');
    if (inner) inner.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    if ($('#liqZPct')) $('#liqZPct').textContent = zoomPctText($('#liqInner'), scale);
    updateCursorSize();
  }

  /* ── 브러쉬 크기 (원본 픽셀 지름) ── */
  const refW = () => origW || W || 1024;
  const sizeMax = () => Math.max(64, Math.round(refW() * 2));
  const brushR = () => (Math.max(1, brushPx || Math.round(refW() * 0.05)) / 2) / refW();    // 그림 가로 대비 반지름 (연산에 쓰는 값)
  // 슬라이더는 로그 눈금: 작은 크기에서 1px 씩 세밀하게, 큰 크기에서는 성큼성큼
  const sliderToPx = v => Math.round(Math.exp(Math.max(0, Math.min(1000, v)) / 1000 * Math.log(sizeMax())));
  const pxToSlider = px => Math.round(Math.log(Math.max(1, px)) / Math.log(sizeMax()) * 1000);
  function setBrushPx(px, save, fromSlider) {
    brushPx = Math.max(1, Math.min(sizeMax(), Math.round(px)));
    const el = $('#liqSize');
    if (el && !fromSlider) el.value = pxToSlider(brushPx);
    if (el && window.syncRangeFill) window.syncRangeFill(el);
    if ($('#vLiqSize')) $('#vLiqSize').textContent = brushPx + ' px';
    updateCursorSize();
    if (save) uiSave('liq_size_px', brushPx);
  }
  /* 그림이 열릴 때: 원본 가로를 알게 되면 크기 범위를 다시 맞춤 */
  function setOrigW(w) {
    origW = Math.max(1, Math.round(w || W || 1024));
    if (!brushPx) {
      const saved = window.APP && APP.state && APP.state.ui && parseFloat(APP.state.ui.liq_size_px);
      brushPx = saved > 0 ? saved : Math.round(origW * 0.05);
    }
    setBrushPx(brushPx);
  }

  function updateCursorSize() {
    const cv = $('#liqCanvas'), cur = $('#liqCursor');
    if (!cv || !cur || !W) return;
    const rect = cv.getBoundingClientRect();
    // 그림 기준 실제 크기 그대로 (확대하면 같이 커짐). 너무 작아 안 보이면 4px 로만 표시
    const d = Math.max(4, brushR() * 2 * rect.width);
    cur.style.width = d + 'px';
    cur.style.height = d + 'px';
  }

  function hasFixPainted() {
    if (!fixMask) return false;
    for (let i = 0; i < fixMask.length; i += 7) {
      if (fixMask[i] > 0.02) return true;
    }
    return false;
  }

  function hasEffectiveOps() {
    return ops.some(o => o.t === 'push' || o.t === 'pucker' || o.t === 'bloat' || o.t === 'erase');
  }

  function updateButtons(notify = true) {
    const hasOps = ops.length > 0;
    const eff = hasEffectiveOps();
    const brushDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    const charOn = !$('#liqCharOnly') || $('#liqCharOnly').checked;
    $('#btnLiqUndo').disabled = undoStack.length === 0;
    if ($('#btnLiqRedo')) $('#btnLiqRedo').disabled = redoStack.length === 0 && !(undoStack.length === 0 && window.BRUSH && window.BRUSH.canRedo && window.BRUSH.canRedo());
    $('#btnLiqReset').disabled = !hasOps;
    $('#btnLiqSave').disabled = !eff && !previewCandId && !brushDirty;
    if ($('#btnLiqBake')) $('#btnLiqBake').disabled = !eff && !previewCandId;
    if ($('#btnLiqPreview')) {
      $('#btnLiqPreview').disabled = !eff || !charOn;
      const fm = $('#liqFillMode') ? $('#liqFillMode').value : 'lama';
      $('#btnLiqPreview').textContent = fm === 'nai' ? 'NAI 빈 배경 메우기 미리보기' : '배경 보호 결과 미리보기';
    }
    if ($('#btnLiqClearFix')) $('#btnLiqClearFix').classList.toggle('hidden', !hasFixPainted());
    if ($('#liqOpsInfo')) {
      const nFix = ops.filter(o => o.t === 'fix').length;
      const nEr = ops.filter(o => o.t === 'erase').length;
      if (inPreview) {
        $('#liqOpsInfo').textContent = '배경 보호 적용 결과 확인 중 (\\: 원본 비교)';
      } else if (hasOps) {
        const parts = [`획 ${undoStack.length}개`];
        if (nFix) parts.push('고정 보호 ON');
        if (nEr) parts.push('광택 지우개');
        $('#liqOpsInfo').textContent = parts.join(' · ') + ' (다른 도구로 전환 시 자동 유지)';
      } else {
        $('#liqOpsInfo').textContent = '드래그해서 턱선·어깨·머리카락을 다듬으세요.';
      }
    }
    if ($('#btnLiqSave')) {
      $('#btnLiqSave').textContent = previewCandId ? '이 미리보기 결과 원본에 저장' : '원본에 적용 저장';
    }
    if (notify && onDirtyChangeCb) onDirtyChangeCb(eff || !!previewCandId);
  }

  function takeSnapshot() {
    return {
      dx: new Float32Array(dispX),
      dy: new Float32Array(dispY),
      fix: new Float32Array(fixMask),
      ea: new Float32Array(eraseAlpha),
      er: new Uint8ClampedArray(eraseRgb),
      ops: ops.slice(),
    };
  }
  function applySnapshot(snap) {
    dispX.set(snap.dx);
    dispY.set(snap.dy);
    fixMask.set(snap.fix);
    eraseAlpha.set(snap.ea);
    eraseRgb.set(snap.er);
    ops = snap.ops.slice();
    renderRegion(0, 0, W, H);
    updateButtons();
  }

  function pushUndoSnapshot() {
    if (!dispX || !dispY || !fixMask || !eraseAlpha || !eraseRgb) return;
    undoStack.push(takeSnapshot());
    if (undoStack.length > 20) undoStack.shift();
    // 새로 손댄 순간부터는 "다시 실행"할 것이 없다
    redoStack = [];
    if (window.BRUSH && window.BRUSH.clearRedo) window.BRUSH.clearRedo();
  }

  function undo() {
    if (!undoStack.length) {
      if (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) {
        window.BRUSH.undo();
        loadFromCanvas(window.BRUSH.getWorkCanvas(), true);
      }
      return;
    }
    invalidatePreview();
    redoStack.push(takeSnapshot());
    if (redoStack.length > 20) redoStack.shift();
    applySnapshot(undoStack.pop());
  }

  function redo() {
    if (redoStack.length) {
      if (!dispX) return;
      invalidatePreview();
      undoStack.push(takeSnapshot());
      if (undoStack.length > 20) undoStack.shift();
      applySnapshot(redoStack.pop());
      return;
    }
    // 밀기에서 되돌릴 것이 없으면, 캔버스에 반영(굽기)했던 단계를 다시 실행
    if (!undoStack.length && window.BRUSH && window.BRUSH.canRedo && window.BRUSH.canRedo()) {
      window.BRUSH.redo();
      loadFromCanvas(window.BRUSH.getWorkCanvas(), true);
    }
  }

  function clearFixMask() {
    if (!fixMask || !hasFixPainted()) return;
    invalidatePreview();
    pushUndoSnapshot();
    fixMask.fill(0);
    ops.push({ t: 'clear_fix' });
    renderRegion(0, 0, W, H);
    updateButtons();
    toast('고정 보호 영역을 지웠어요');
  }

  function resetAll() {
    if (!dispX || !ops.length) return;
    invalidatePreview();
    pushUndoSnapshot();
    dispX.fill(0);
    dispY.fill(0);
    fixMask.fill(0);
    eraseAlpha.fill(0);
    ops = [];
    renderRegion(0, 0, W, H);
    updateButtons();
    toast('현재 유동화 변형을 되돌렸어요');
  }

  function setHoldOrig(on) {
    if (!active || !srcPixels) return;
    const next = !!on;
    if (holdOrig === next) return;
    holdOrig = next;
    const cv = $('#liqCanvas');
    const ctx = cv.getContext('2d');
    const pImg = $('#liqPrevImg');
    if (holdOrig) {
      if (inPreview && pImg) pImg.classList.add('hidden');
      ctx.putImageData(new ImageData(srcPixels, W, H), 0, 0);
    } else {
      if (inPreview && pImg) pImg.classList.remove('hidden');
      else renderRegion(0, 0, W, H);
    }
  }

  function sampleDisp(arr, sx, sy) {
    const x0 = Math.max(0, Math.min(W - 1, sx | 0));
    const y0 = Math.max(0, Math.min(H - 1, sy | 0));
    const x1 = Math.min(W - 1, x0 + 1);
    const y1 = Math.min(H - 1, y0 + 1);
    const fx = sx - x0, fy = sy - y0;
    const r0 = y0 * W, r1 = y1 * W;
    const v00 = arr[r0 + x0], v10 = arr[r0 + x1];
    const v01 = arr[r1 + x0], v11 = arr[r1 + x1];
    return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
  }

  function applyOp(op) {
    if (!dispX || !W) return;
    if (inPreview || previewCandId) invalidatePreview();

    const cx = op.x * W;
    const cy = op.y * W;
    const rad = Math.max(0.5, op.r * W);
    const st = op.s;
    const x0 = Math.max(0, Math.floor(cx - rad));
    const x1 = Math.min(W, Math.ceil(cx + rad) + 1);
    const y0 = Math.max(0, Math.floor(cy - rad));
    const y1 = Math.min(H, Math.ceil(cy + rad) + 1);
    const bw = x1 - x0, bh = y1 - y0;
    if (bw <= 0 || bh <= 0) return;

    const invR = 1 / rad;
    if (op.t === 'fix') {
      for (let y = y0; y < y1; y++) {
        const ry = (y - cy) * invR;
        const ry2 = ry * ry;
        const row = y * W;
        for (let x = x0; x < x1; x++) {
          const rx = (x - cx) * invR;
          const d2 = rx * rx + ry2;
          if (d2 >= 1) continue;
          const kf = Math.min(1, (1 - d2) * 2.2);
          const idx = row + x;
          if (kf > fixMask[idx]) fixMask[idx] = kf;
        }
      }
    } else if (op.t === 'erase') {
      const curData = outImage.data;
      const sampleRim = (px, py) => {
        const sx = Math.max(0, Math.min(W - 1, Math.round(px)));
        const sy = Math.max(0, Math.min(H - 1, Math.round(py)));
        const o = (sy * W + sx) * 4;
        return [curData[o], curData[o + 1], curData[o + 2]];
      };
      const rimR = rad * 1.18;
      for (let y = y0; y < y1; y++) {
        const ry = (y - cy) * invR;
        const ry2 = ry * ry;
        const row = y * W;
        for (let x = x0; x < x1; x++) {
          const rx = (x - cx) * invR;
          const d2 = rx * rx + ry2;
          if (d2 >= 1) continue;
          const dist = Math.sqrt(d2);
          const ux = dist > 0.02 ? rx / dist : 1;
          const uy = dist > 0.02 ? ry / dist : 0;
          const p1 = sampleRim(cx + ux * rimR, cy + uy * rimR);
          const p2 = sampleRim(cx - ux * rimR, cy - uy * rimR);
          const p3 = sampleRim(cx - uy * rimR, cy + ux * rimR);
          const p4 = sampleRim(cx + uy * rimR, cy - ux * rimR);
          const w1 = 0.45 + 0.35 * dist;
          const w2 = 0.25 * (1 - dist);
          const w34 = (1 - w1 - w2) * 0.5;
          const ar = p1[0] * w1 + p2[0] * w2 + (p3[0] + p4[0]) * w34;
          const ag = p1[1] * w1 + p2[1] * w2 + (p3[1] + p4[1]) * w34;
          const ab = p1[2] * w1 + p2[2] * w2 + (p3[2] + p4[2]) * w34;
          const k = Math.min(1, (1 - d2) * 1.8);
          const idx = row + x;
          const o3 = idx * 3;
          const prevA = eraseAlpha[idx];
          if (prevA < 0.01) {
            eraseRgb[o3] = ar; eraseRgb[o3 + 1] = ag; eraseRgb[o3 + 2] = ab;
            eraseAlpha[idx] = k;
          } else {
            const na = Math.min(1, Math.max(prevA, k));
            const blend = k / Math.max(na, 0.01);
            eraseRgb[o3] = eraseRgb[o3] * (1 - blend * 0.5) + ar * (blend * 0.5);
            eraseRgb[o3 + 1] = eraseRgb[o3 + 1] * (1 - blend * 0.5) + ag * (blend * 0.5);
            eraseRgb[o3 + 2] = eraseRgb[o3 + 2] * (1 - blend * 0.5) + ab * (blend * 0.5);
            eraseAlpha[idx] = na;
          }
        }
      }
    } else if (op.t === 'restore') {
      const kMul = 0.85 * st;
      for (let y = y0; y < y1; y++) {
        const ry = (y - cy) * invR;
        const ry2 = ry * ry;
        const row = y * W;
        for (let x = x0; x < x1; x++) {
          const rx = (x - cx) * invR;
          const d2 = rx * rx + ry2;
          if (d2 >= 1) continue;
          const t = 1 - d2;
          const k = Math.min(1, t * t * kMul);
          const idx = row + x;
          dispX[idx] *= (1 - k);
          dispY[idx] *= (1 - k);
          fixMask[idx] *= (1 - k);
          eraseAlpha[idx] *= (1 - k);
        }
      }
    } else {
      const tmpX = new Float32Array(bw * bh);
      const tmpY = new Float32Array(bw * bh);
      const isPush = op.t === 'push';
      const vx = isPush ? op.dx * W * st : 0;
      const vy = isPush ? op.dy * W * st : 0;
      const sign = op.t === 'pucker' ? 1 : -1;
      const ampMul = sign * rad * 0.14 * st;

      for (let y = y0; y < y1; y++) {
        const ry = (y - cy) * invR;
        const ry2 = ry * ry;
        const row = y * W;
        const lrow = (y - y0) * bw;
        for (let x = x0; x < x1; x++) {
          const rx = (x - cx) * invR;
          const d2 = rx * rx + ry2;
          const idx = row + x;
          const lidx = lrow + (x - x0);
          if (d2 >= 1) {
            tmpX[lidx] = dispX[idx];
            tmpY[lidx] = dispY[idx];
            continue;
          }
          const allow = 1 - fixMask[idx];
          if (allow <= 0.001) {
            tmpX[lidx] = dispX[idx];
            tmpY[lidx] = dispY[idx];
            continue;
          }
          const t = 1 - d2;
          const fall = t * t * allow;
          const stepX = isPush ? (-vx * fall) : (rx * ampMul * fall);
          const stepY = isPush ? (-vy * fall) : (ry * ampMul * fall);
          const sx = Math.max(0, Math.min(W - 1, x + stepX));
          const sy = Math.max(0, Math.min(H - 1, y + stepY));
          tmpX[lidx] = sampleDisp(dispX, sx, sy) + stepX;
          tmpY[lidx] = sampleDisp(dispY, sx, sy) + stepY;
        }
      }
      for (let y = y0; y < y1; y++) {
        const row = y * W;
        const lrow = (y - y0) * bw;
        for (let x = x0; x < x1; x++) {
          dispX[row + x] = tmpX[lrow + (x - x0)];
          dispY[row + x] = tmpY[lrow + (x - x0)];
        }
      }
    }

    ops.push(op);
    if (!holdOrig) renderRegion(x0, y0, x1, y1);
  }

  function renderRegion(x0, y0, x1, y1) {
    if (!srcPixels || !outImage) return;
    const dst = outImage.data;
    const src = srcPixels;
    const wm1 = W - 1, hm1 = H - 1;
    for (let y = y0; y < y1; y++) {
      const row = y * W;
      for (let x = x0; x < x1; x++) {
        const idx = row + x;
        let sx = x + dispX[idx];
        let sy = y + dispY[idx];
        if (sx < 0) sx = 0; else if (sx > wm1) sx = wm1;
        if (sy < 0) sy = 0; else if (sy > hm1) sy = hm1;
        const ix = sx | 0, iy = sy | 0;
        const ix1 = ix < wm1 ? ix + 1 : wm1;
        const iy1 = iy < hm1 ? iy + 1 : hm1;
        const fx = sx - ix, fy = sy - iy;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy, w11 = fx * fy;
        const p00 = (iy * W + ix) * 4, p10 = (iy * W + ix1) * 4;
        const p01 = (iy1 * W + ix) * 4, p11 = (iy1 * W + ix1) * 4;
        let r = src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11;
        let g = src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11;
        let b = src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w11 + src[p11 + 2] * w11;
        // 오타 방지: p01 채널 정확 계산
        b = src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11;

        const ea = eraseAlpha[idx];
        if (ea > 0.005) {
          const o3 = idx * 3;
          r = r * (1 - ea) + eraseRgb[o3] * ea;
          g = g * (1 - ea) + eraseRgb[o3 + 1] * ea;
          b = b * (1 - ea) + eraseRgb[o3 + 2] * ea;
        }
        const fm = fixMask[idx];
        if (fm > 0.02) {
          const fa = fm * 0.36;
          r = r * (1 - fa) + 59 * fa;
          g = g * (1 - fa) + 130 * fa;
          b = b * (1 - fa) + 246 * fa;
        }
        const o = idx * 4;
        dst[o] = r; dst[o + 1] = g; dst[o + 2] = b; dst[o + 3] = 255;
      }
    }
    const cv = $('#liqCanvas');
    cv.getContext('2d').putImageData(outImage, 0, 0, x0, y0, x1 - x0, y1 - y0);
  }

  function bindCanvas() {
    const box = $('#liqCanvasBox');
    const cv = $('#liqCanvas');
    const cur = $('#liqCursor');
    if (!box || !cv) return;

    const getNorm = e => {
      const r = cv.getBoundingClientRect();
      return {
        x: (e.clientX - r.left) / Math.max(r.width, 1),
        y: (e.clientY - r.top) / Math.max(r.width, 1),
      };
    };

    box.addEventListener('wheel', e => {
      if (e.target.closest('.zoom-bar')) return;
      e.preventDefault();
      zoomAt(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY);
    }, { passive: false });

    cv.oncontextmenu = e => e.preventDefault();
    box.oncontextmenu = e => e.preventDefault();
    // 붓 테두리는 그림 위뿐 아니라 둘레 회색 여백에서도 보인다 (포토샵 픽셀 유동화처럼)
    const showRing = on => {
      if (!cur) return;
      cur.style.display = on ? 'block' : 'none';
      box.classList.toggle('ring-on', !!on);
    };
    box.onpointerenter = e => {
      if (!cur || inPreview || !srcPixels) return;
      updateCursorSize();
      const sr = box.getBoundingClientRect();
      cur.style.left = (e.clientX - sr.left) + 'px';
      cur.style.top = (e.clientY - sr.top) + 'px';
      showRing(true);
    };
    box.onpointerleave = () => { if (!drawing) showRing(false); };

    box.onpointermove = e => {
      if (sizeDrag) {
        // 화면에서 끈 거리만큼 지름이 바뀜 (확대 배율을 반영해 그림 픽셀로 환산). 동그라미는 제자리에서 커지고 작아짐
        const rect = cv.getBoundingClientRect();
        const perPx = refW() / Math.max(1, rect.width);
        setBrushPx(sizeDrag.px + (e.clientX - sizeDrag.x) * perPx * 2);
        return;
      }
      if (cur && srcPixels && !inPreview) {
        const sr = box.getBoundingClientRect();
        cur.style.left = (e.clientX - sr.left) + 'px';
        cur.style.top = (e.clientY - sr.top) + 'px';
        if (cur.style.display !== 'block') updateCursorSize();
        cur.style.display = 'block';
      }
      box.classList.toggle('ring-on', !!cur && cur.style.display === 'block');
      if (panDrag) {
        tx = panDrag.tx + (e.clientX - panDrag.x);
        ty = panDrag.ty + (e.clientY - panDrag.y);
        applyTransform();
      }
    };
    box.onpointerdown = e => {
      if (!srcPixels) return;
      if (e.button === 2 && e.altKey) {
        // 포토샵처럼 Alt + 우클릭 드래그: 좌우로 끌어 브러쉬 크기
        if (e.target.closest('.zoom-bar')) return;
        e.preventDefault();
        sizeDrag = { x: e.clientX, px: brushPx || 1 };
        box.setPointerCapture(e.pointerId);
        return;
      }
      if ((window.__spaceGrab && e.button === 0) || e.button === 1 || e.button === 2) {
        if (e.target.closest('.zoom-bar')) return;
        e.preventDefault();
        panDrag = { x: e.clientX, y: e.clientY, tx, ty };
        document.body.classList.add('space-grabbing');
        box.setPointerCapture(e.pointerId);
        return;
      }
      // 그림 바깥 회색 여백에서 누른 획도 그대로 시작한다 (바깥에서 안쪽으로 밀기)
      if (e.button === 0 && e.target !== cv && !e.target.closest('.zoom-bar')) cv.onpointerdown(e);
    };
    const endBoxDrag = () => {
      if (sizeDrag) { sizeDrag = null; uiSave('liq_size_px', brushPx); }
      panDrag = null; document.body.classList.remove('space-grabbing');
    };
    box.onpointerup = endBoxDrag;
    box.onpointercancel = endBoxDrag;

    cv.onpointerdown = e => {
      if (!srcPixels) return;
      if (e.button === 2 && e.altKey) return;      // 크기 조절은 바깥 상자(box)가 처리
      if (e.button === 2 || e.button === 1 || (window.__spaceGrab && e.button === 0)) {
        e.preventDefault();
        panDrag = { x: e.clientX, y: e.clientY, tx, ty };
        document.body.classList.add('space-grabbing');
        box.setPointerCapture(e.pointerId);
        return;
      }
      if (e.button !== 0) return;
      e.preventDefault();
      if (inPreview) exitPreview();
      cv.setPointerCapture(e.pointerId);
      pushUndoSnapshot();
      drawing = true;
      lastPt = getNorm(e);

      if (tool === 'pucker' || tool === 'bloat' || tool === 'restore') {
        const dab = () => {
          if (!drawing || !lastPt) return;
          applyOp({ t: tool, x: lastPt.x, y: lastPt.y, r: brushR(), s: strength });
          updateButtons();
        };
        dab();
        clearInterval(repeatTimer);
        repeatTimer = setInterval(dab, 55);
      } else if (tool === 'fix' || tool === 'erase') {
        applyOp({ t: tool, x: lastPt.x, y: lastPt.y, r: brushR(), s: strength });
        updateButtons();
      }
    };

    cv.onpointermove = e => {
      if (cur && !inPreview) {
        const sr = box.getBoundingClientRect();
        cur.style.left = (e.clientX - sr.left) + 'px';
        cur.style.top = (e.clientY - sr.top) + 'px';
        showRing(true);
      }
      if (!drawing || !lastPt) return;
      const pt = getNorm(e);
      if (tool === 'push' || tool === 'fix' || tool === 'erase') {
        const dx = pt.x - lastPt.x, dy = pt.y - lastPt.y;
        const dist = Math.hypot(dx, dy);
        const stepSize = Math.max(0.5 / Math.max(W, 1), brushR() * (tool === 'push' ? 0.22 : 0.30));
        if (dist >= Math.min(0.0012, 0.5 / Math.max(W, 1))) {
          const steps = Math.max(1, Math.ceil(dist / stepSize));
          const sx = dx / steps, sy = dy / steps;
          for (let i = 1; i <= steps; i++) {
            const nx = lastPt.x + sx * i, ny = lastPt.y + sy * i;
            if (tool === 'push') {
              applyOp({ t: 'push', x: nx, y: ny, dx: sx, dy: sy, r: brushR(), s: strength });
            } else {
              applyOp({ t: tool, x: nx, y: ny, r: brushR(), s: strength });
            }
          }
          lastPt = pt;
          updateButtons();
        }
      } else {
        lastPt = pt;
      }
    };

    const stopDraw = () => {
      drawing = false;
      lastPt = null;
      clearInterval(repeatTimer);
      if (!box.matches(':hover')) showRing(false);
      updateButtons();
    };
    cv.onpointerup = stopDraw;
    cv.onpointercancel = stopDraw;
  }

  function _initBufferFromDrawable(source, sw, sh, keepTransform = false, fullW = 0) {
    const maxSide = 1600;
    const r = Math.min(1, maxSide / Math.max(sw, sh, 1));
    W = Math.max(1, Math.round(sw * r));
    H = Math.max(1, Math.round(sh * r));
    const cv = $('#liqCanvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(source, 0, 0, W, H);
    const idata = ctx.getImageData(0, 0, W, H);
    srcPixels = new Uint8ClampedArray(idata.data);
    outImage = ctx.createImageData(W, H);
    outImage.data.set(srcPixels);
    dispX = new Float32Array(W * H);
    dispY = new Float32Array(W * H);
    fixMask = new Float32Array(W * H);
    eraseAlpha = new Float32Array(W * H);
    eraseRgb = new Uint8ClampedArray(W * H * 3);
    ops = [];
    undoStack = [];
    redoStack = [];
    holdOrig = false;
    invalidatePreview();
    setOrigW(Math.max(fullW || 0, sw));
    if (!keepTransform) fit();
    else applyTransform();
    updateButtons();
  }

  function loadFromCanvas(srcCanvas, keepTransform = true) {
    if (!srcCanvas || !srcCanvas.width || !srcCanvas.height) return false;
    curPath = APP.curPath;
    _initBufferFromDrawable(srcCanvas, srcCanvas.width, srcCanvas.height, keepTransform);
    return true;
  }

  async function loadImage(path, keepTransform = false) {
    curPath = path;
    ops = [];
    undoStack = [];
    redoStack = [];
    holdOrig = false;
    srcPixels = null;
    invalidatePreview();
    updateButtons();
    if (!path) return;

    if (window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(path) && window.BRUSH.isDirty()) {
      loadFromCanvas(window.BRUSH.getWorkCanvas(), keepTransform);
      return;
    }

    const [url, sz] = await Promise.all([api('raw_url', path, 1600), api('image_size', path)]);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (curPath !== path) return;
      _initBufferFromDrawable(img, img.naturalWidth, img.naturalHeight, keepTransform, sz && sz[0]);
    };
    img.src = url;
  }

  function getOpts() {
    const brushDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    return {
      char_only: $('#liqCharOnly') ? $('#liqCharOnly').checked : false,
      fill_mode: $('#liqFillMode') ? $('#liqFillMode').value : 'lama',
      nai_model: ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-4-5-full',
      cand_id: previewCandId,
      base_data_url: brushDirty ? window.BRUSH.getDataUrl() : null,
    };
  }

  async function previewWithBgProtect() {
    if (!curPath || !hasEffectiveOps()) return;
    const o = getOpts();
    $('#btnLiqPreview').disabled = true;
    $('#naiSpinTxt').textContent = o.fill_mode === 'nai'
      ? '캐릭터 분리 + NAI API로 빈 배경 인페인팅 중…'
      : '캐릭터 분리 + 로컬 LaMa 배경 메우기 중…';
    $('#naiSpin').classList.add('show');
    try {
      const r = await api('liquify_preview', curPath, ops, o);
      if (!r.ok) {
        toast(r.why || '배경 보호 미리보기 실패', 'bad');
        return;
      }
      previewCandId = r.cand_id;
      inPreview = true;
      const pImg = $('#liqPrevImg');
      if (pImg) {
        pImg.src = r.url;
        pImg.classList.remove('hidden');
      }
      if ($('#btnLiqBackEdit')) $('#btnLiqBackEdit').classList.remove('hidden');
      if ($('#liqCursor')) $('#liqCursor').style.display = 'none';
      toast(
        o.fill_mode === 'nai'
          ? 'NAI 빈 배경 메우기 미리보기 완료! (\\ 키로 원본 비교)'
          : '배경 보호 미리보기 완료! (\\ 키로 원본 비교)',
        'good'
      );
    } finally {
      $('#naiSpin').classList.remove('show');
      updateButtons();
    }
  }

  // 다른 도구(브러쉬·광택제거·NAI 부분수정)로 넘어갈 때 유동화 변형을 원본 해상도 작업 캔버스에 합침
  async function bakeToStudioCanvas(notify = false) {
    if (!curPath || (!hasEffectiveOps() && !previewCandId)) return true;
    if (!window.BRUSH) return false;
    const o = getOpts();
    $('#naiSpinTxt').textContent = '유동화 변형을 원본 해상도 캔버스에 합치는 중…';
    $('#naiSpin').classList.add('show');
    try {
      const r = await api('studio_liquify_bake', curPath, ops, o);
      if (!r || !r.ok) {
        toast((r && r.why) || '유동화 반영 실패', 'bad');
        return false;
      }
      await window.BRUSH.applyExternalImageUrl(r.url, notify ? '유동화 편집을 캔버스에 합쳤어요 (Ctrl+Z로 취소 가능)' : '');
      loadFromCanvas(window.BRUSH.getWorkCanvas(), true);
      return true;
    } finally {
      $('#naiSpin').classList.remove('show');
      updateButtons();
    }
  }

  async function saveToOriginal() {
    if (!curPath) return;
    const hasLiq = hasEffectiveOps() || !!previewCandId;
    const brushDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    if (!hasLiq && !brushDirty) return;

    // 이미 브러쉬·광택·NAI 편집이 함께 있는 경우: 먼저 캔버스에 합친 뒤 통합 저장해서 어떤 편집도 날아가지 않게 보장!
    if (brushDirty) {
      if (hasLiq) {
        const ok = await bakeToStudioCanvas(false);
        if (!ok) return;
      }
      await window.BRUSH.saveToOriginal();
      loadFromCanvas(window.BRUSH.getWorkCanvas(), true);
      return;
    }

    const o = getOpts();
    $('#btnLiqSave').disabled = true;
    $('#naiSpinTxt').textContent = previewCandId
      ? '미리보기 결과를 원본에 저장 중…'
      : (o.char_only && o.fill_mode === 'nai'
        ? '원본 해상도 + NAI 빈 배경 메우기 적용 중…'
        : '원본 해상도에 픽셀 유동화 적용 중…');
    $('#naiSpin').classList.add('show');
    try {
      const r = await api('liquify_apply', curPath, ops, o);
      if (!r.ok) {
        toast(r.why || '저장 실패', 'bad');
        return;
      }
      toast('원본에 저장했어요 (이전\\픽셀유동화에 자동 백업됨)', 'good');
      if (window.BRUSH) await window.BRUSH.loadImage(curPath, true);
      await loadImage(curPath, true);
      if (window.NAI) window.NAI.reloadImage(curPath, r.raw_url);
      await refreshFiles();
    } finally {
      $('#naiSpin').classList.remove('show');
      updateButtons();
    }
  }

  function setActive(on) {
    active = !!on;
    if (!active && $('#liqCursor')) $('#liqCursor').style.display = 'none';
    updateCursorSize();
    updateButtons();
  }

  function onKeyDown(e) {
    if (!active) return false;
    if (e.key === 'Alt') { e.preventDefault(); return true; }      // Alt + 우클릭 드래그(크기)를 쓰려고: Alt 만 눌러도 창 메뉴로 포커스가 넘어가지 않게
    if (e.code === 'KeyP' || e.code === 'Backslash') { e.preventDefault(); setHoldOrig(true); return true; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return true; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); redo(); return true; }
    // [ ] 로 크기: 10px 아래는 1px 씩, 그 위로는 10% 씩
    if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
      e.preventDefault();
      const cur = brushPx || 1;
      const step = Math.max(1, Math.round(cur * 0.1));
      setBrushPx(cur + (e.code === 'BracketLeft' ? -step : step), true);
      return true;
    }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') { setScale(scale * 1.25); return true; }
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') { setScale(scale / 1.25); return true; }
    if (e.code === 'KeyW') { setTool('push'); return true; }
    if (e.code === 'KeyS') { setTool('pucker'); return true; }
    if (e.code === 'KeyB') { setTool('bloat'); return true; }
    if (e.code === 'KeyF') { setTool('fix'); return true; }
    if (e.code === 'KeyE') { setTool('erase'); return true; }
    if (e.code === 'KeyR' || e.code === 'KeyD') { setTool('restore'); return true; }
    if (e.code === 'Digit0' || e.code === 'Numpad0') { fit(); return true; }
    return false;
  }

  return {
    init,
    setActive,
    setTool,
    loadImage,
    loadFromCanvas,
    bakeToStudioCanvas,
    saveToOriginal,
    getViewState,
    setViewState,
    setHoldOrig,
    onKeyDown,
    updateButtons,
    isDirty: () => hasEffectiveOps() || !!previewCandId,
    onDirtyChange: fn => { onDirtyChangeCb = fn; },
  };
})();
