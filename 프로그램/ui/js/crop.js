/* ④ 자르기 — 자유 크기(비율 제한 없음 · 8방향 핸들 · 드래그 영역 지정) & 규격 고정 얼굴 중앙 자르기 */
window.CROP = (() => {
  let freeMode = true;
  let fw = 1216, fh = 658, mode = 'full', frac = 0.5, vpos = 0.5;
  let info = null;     // {W, H, face, img}
  let curBox = null;   // freeMode: {free:true, x, y, w, h} | locked: {cx, cy, s}
  let drag = null;
  let saveCfgTimer = null;

  function saveCropCfgSoon() {
    clearTimeout(saveCfgTimer);
    saveCfgTimer = setTimeout(() => {
      api('save_last', { crop: { free: freeMode, fw, fh, mode, frac, vpos } });
    }, 280);
  }

  function minPxW(W) { return Math.min(16, Math.max(1, W || 16)); }
  function minPxH(H) { return Math.min(16, Math.max(1, H || 16)); }

  function clampLockedBox(W, H, b) {
    let cx0, cy0, s0;
    if (b && typeof b.s !== 'number' && (typeof b.w === 'number' || typeof b.h === 'number')) {
      const bw = Math.max(1, b.w || fw);
      const bh = Math.max(1, b.h || fh);
      cx0 = (b.x ?? 0) + bw * 0.5;
      cy0 = (b.y ?? 0) + bh * 0.5;
      s0 = Math.min(fw / bw, fh / bh);
    } else {
      cx0 = b ? (b.cx ?? W * 0.5) : W * 0.5;
      cy0 = b ? (b.cy ?? H * 0.5) : H * 0.5;
      s0 = b ? (b.s ?? 1.0) : 1.0;
    }
    const s = Math.max(s0, fw / Math.max(W, 1), fh / Math.max(H, 1));
    const w = fw / s, h = fh / s;
    const cx = Math.min(Math.max(cx0, w / 2), W - w / 2);
    const cy = Math.min(Math.max(cy0, h / 2), H - h / 2);
    return { cx, cy, s };
  }

  function clampFreeBox(W, H, b) {
    const mw = minPxW(W), mh = minPxH(H);
    let x, y, w, h;
    if (b && (typeof b.w === 'number' || typeof b.h === 'number')) {
      w = Math.min(W, Math.max(mw, b.w ?? fw ?? W));
      h = Math.min(H, Math.max(mh, b.h ?? fh ?? H));
      x = Math.min(Math.max(0, b.x ?? (W - w) * 0.5), W - w);
      y = Math.min(Math.max(0, b.y ?? (H - h) * 0.5), H - h);
    } else if (b && typeof b.s === 'number') {
      const s = Math.max(b.s, fw / Math.max(W, 1), fh / Math.max(H, 1));
      w = Math.min(W, Math.max(mw, fw / s));
      h = Math.min(H, Math.max(mh, fh / s));
      x = Math.min(Math.max(0, (b.cx ?? W * 0.5) - w * 0.5), W - w);
      y = Math.min(Math.max(0, (b.cy ?? H * 0.5) - h * 0.5), H - h);
    } else {
      x = 0; y = 0; w = W; h = H;
    }
    return { free: true, x, y, w, h };
  }

  function boxToRect(W, H, b) {
    if (!b) return { x: 0, y: 0, w: W, h: H };
    if (b.free || typeof b.w === 'number') {
      const cb = clampFreeBox(W, H, b);
      return { x: cb.x, y: cb.y, w: cb.w, h: cb.h };
    }
    const cb = clampLockedBox(W, H, b);
    const w = fw / cb.s, h = fh / cb.s;
    return { x: cb.cx - w / 2, y: cb.cy - h / 2, w, h };
  }

  function autoLockedBox(W, H, face) {
    let s;
    if (mode === 'full') {
      s = Math.max(fw / Math.max(W, 1), fh / Math.max(H, 1));
    } else if (face && mode === 'face') {
      s = frac * fh / Math.max(face.fh, 1);
    } else {
      s = 1.0;
    }
    s = Math.max(s, fw / Math.max(W, 1), fh / Math.max(H, 1));
    const cx = (face && mode !== 'full') ? face.cx : W / 2;
    const cy = (face && mode !== 'full') ? face.cy + (0.5 - vpos) * fh / s : H / 2;
    return clampLockedBox(W, H, { cx, cy, s });
  }

  function autoFreeBox(W, H, face) {
    if (mode === 'full') {
      return { free: true, x: 0, y: 0, w: W, h: H };
    }
    const mw = minPxW(W), mh = minPxH(H);
    if (mode === 'face' && face) {
      const h = Math.min(H, Math.max(mh, face.fh / Math.max(frac, 0.1)));
      const asp = (fw && fh) ? (fw / fh) : (W / Math.max(H, 1));
      const w = Math.min(W, Math.max(mw, h * asp));
      const cx = face.cx;
      const cy = face.cy + (0.5 - vpos) * h;
      return clampFreeBox(W, H, { x: cx - w * 0.5, y: cy - h * 0.5, w, h });
    }
    const w = Math.min(W, Math.max(mw, fw || W));
    const h = Math.min(H, Math.max(mh, fh || H));
    const cx = face ? face.cx : W * 0.5;
    const cy = face ? face.cy + (0.5 - vpos) * h : H * 0.5;
    return clampFreeBox(W, H, { x: cx - w * 0.5, y: cy - h * 0.5, w, h });
  }

  function syncModeUI() {
    $$('#cpPresetChips .cp-chip').forEach(ch => {
      if (ch.dataset.free === '1') {
        ch.classList.toggle('active', freeMode);
      } else {
        const match = !freeMode && parseInt(ch.dataset.w, 10) === fw && parseInt(ch.dataset.h, 10) === fh;
        ch.classList.toggle('active', match);
      }
    });
    if ($('#cpLockSpec')) $('#cpLockSpec').checked = !freeMode;
    $$('#cpModeSeg button').forEach(b => b.classList.toggle('active', b.dataset.m === mode));
    const faceSliders = $('#cpFaceSliders');
    if (faceSliders) faceSliders.style.opacity = mode === 'face' ? '1' : '0.5';
    if ($('#cpFootNote')) {
      $('#cpFootNote').textContent = freeMode
        ? '원본 옆 폴더명_자르기 폴더에 잘라낸 픽셀 크기 그대로 저장됩니다'
        : `원본 옆 폴더명_${fw}x${fh} 폴더에 ${fw}×${fh} 규격으로 저장됩니다`;
    }
    if ($('#cpSubHint')) {
      $('#cpSubHint').textContent = freeMode
        ? '자유 크기: 상하좌우 변·모서리 끌기 또는 빈 곳 드래그로 새로 그리기 (Shift 비율 유지)'
        : `규격 고정 (${fw}×${fh}): 프레임 끌기 이동 · 모서리/휠 크기 조절`;
    }
    const hasFile = !!APP.curPath;
    if ($('#btnCropSaveOne')) $('#btnCropSaveOne').disabled = !hasFile;
    if ($('#btnCropApplyOrig')) $('#btnCropApplyOrig').disabled = !hasFile;
  }

  function syncDimInputsFromBox() {
    if (freeMode && info && curBox) {
      const r = boxToRect(info.W, info.H, curBox);
      if ($('#cpFw') && document.activeElement !== $('#cpFw')) $('#cpFw').value = Math.max(1, Math.round(r.w));
      if ($('#cpFh') && document.activeElement !== $('#cpFh')) $('#cpFh').value = Math.max(1, Math.round(r.h));
    } else {
      if ($('#cpFw') && document.activeElement !== $('#cpFw')) $('#cpFw').value = fw;
      if ($('#cpFh') && document.activeElement !== $('#cpFh')) $('#cpFh').value = fh;
    }
  }

  function setFreeMode(nextFree, presetW = null, presetH = null) {
    const wasFree = freeMode;
    freeMode = !!nextFree;
    if (!freeMode) {
      if (presetW && presetH) {
        fw = Math.max(16, Math.min(16000, presetW));
        fh = Math.max(16, Math.min(16000, presetH));
      } else if (wasFree && info && curBox) {
        const r = boxToRect(info.W, info.H, curBox);
        fw = Math.max(16, Math.min(16000, Math.round(r.w)));
        fh = Math.max(16, Math.min(16000, Math.round(r.h)));
      }
      if (info && curBox) {
        if (presetW && presetH && (!APP.cropOv[APP.curPath])) {
          curBox = autoLockedBox(info.W, info.H, info.face);
        } else {
          curBox = clampLockedBox(info.W, info.H, curBox);
        }
      }
    } else if (!wasFree && info && curBox) {
      const r = boxToRect(info.W, info.H, curBox);
      curBox = clampFreeBox(info.W, info.H, r);
      fw = Math.max(16, Math.round(curBox.w));
      fh = Math.max(16, Math.round(curBox.h));
    }
    syncModeUI();
    syncDimInputsFromBox();
    drawRect();
    saveCropCfgSoon();
  }

  function applyTypedDim(nw, nh) {
    const cleanW = Math.max(16, Math.min(16000, nw || fw || 1216));
    const cleanH = Math.max(16, Math.min(16000, nh || fh || 658));
    fw = cleanW;
    fh = cleanH;
    if (freeMode && info && curBox) {
      const r = boxToRect(info.W, info.H, curBox);
      const cx = r.x + r.w * 0.5;
      const cy = r.y + r.h * 0.5;
      const w = Math.min(info.W, cleanW);
      const h = Math.min(info.H, cleanH);
      curBox = clampFreeBox(info.W, info.H, { x: cx - w * 0.5, y: cy - h * 0.5, w, h });
      if (APP.curPath) {
        APP.cropOv[APP.curPath] = curBox;
        api('crop_ov_set', APP.cropOv);
        renderAllStrips();
      }
    } else if (!freeMode && info && curBox) {
      curBox = clampLockedBox(info.W, info.H, curBox);
    }
    syncModeUI();
    syncDimInputsFromBox();
    drawRect();
    saveCropCfgSoon();
  }

  function init(st) {
    const c = (st.last && st.last.crop) || {};
    freeMode = c.free !== undefined ? !!c.free : true;
    fw = Math.max(16, c.fw || 1216);
    fh = Math.max(16, c.fh || 658);
    mode = c.mode || (freeMode ? 'full' : 'face');
    frac = c.frac ?? 0.5;
    vpos = c.vpos ?? 0.5;

    $('#cpFw').value = fw;
    $('#cpFh').value = fh;
    $('#cpFrac').value = frac;
    $('#vCpFrac').textContent = Math.round(frac * 100) + '%';
    $('#cpVpos').value = vpos;
    $('#vCpVpos').textContent = Math.round(vpos * 100) + '%';

    $$('#cpPresetChips .cp-chip').forEach(ch => {
      ch.onclick = () => {
        if (ch.dataset.free === '1') {
          setFreeMode(true);
        } else {
          if (mode === 'full') mode = 'face';
          setFreeMode(false, parseInt(ch.dataset.w, 10), parseInt(ch.dataset.h, 10));
        }
      };
    });

    if ($('#cpLockSpec')) {
      $('#cpLockSpec').onchange = e => {
        setFreeMode(!e.target.checked);
      };
    }

    if ($('#btnCpSwapDim')) {
      $('#btnCpSwapDim').onclick = () => {
        if (freeMode && info && curBox) {
          const r = boxToRect(info.W, info.H, curBox);
          applyTypedDim(Math.round(r.h), Math.round(r.w));
        } else {
          applyTypedDim(fh, fw);
        }
      };
    }

    $('#cpFw').onchange = () => {
      const curH = (freeMode && info && curBox) ? Math.round(boxToRect(info.W, info.H, curBox).h) : fh;
      applyTypedDim(parseInt($('#cpFw').value, 10), curH);
    };
    $('#cpFh').onchange = () => {
      const curW = (freeMode && info && curBox) ? Math.round(boxToRect(info.W, info.H, curBox).w) : fw;
      applyTypedDim(curW, parseInt($('#cpFh').value, 10));
    };

    $$('#cpModeSeg button').forEach(b => {
      b.onclick = () => {
        mode = b.dataset.m;
        syncModeUI();
        recomputeCurrent(false);
        if (APP.curPath && APP.cropOv[APP.curPath]) {
          delete APP.cropOv[APP.curPath];
          api('crop_ov_set', APP.cropOv);
          renderAllStrips();
        }
        saveCropCfgSoon();
      };
    });

    $('#cpFrac').oninput = e => {
      frac = parseFloat(e.target.value);
      $('#vCpFrac').textContent = Math.round(frac * 100) + '%';
      if (mode !== 'face') { mode = 'face'; syncModeUI(); }
      recomputeCurrent(false);
      saveCropCfgSoon();
    };
    $('#cpVpos').oninput = e => {
      vpos = parseFloat(e.target.value);
      $('#vCpVpos').textContent = Math.round(vpos * 100) + '%';
      if (mode !== 'face') { mode = 'face'; syncModeUI(); }
      recomputeCurrent(false);
      saveCropCfgSoon();
    };

    if ($('#btnCpFull')) {
      $('#btnCpFull').onclick = async () => {
        if (!info || !APP.curPath) return;
        if (freeMode) {
          curBox = { free: true, x: 0, y: 0, w: info.W, h: info.H };
        } else {
          const s = Math.max(fw / Math.max(info.W, 1), fh / Math.max(info.H, 1));
          curBox = clampLockedBox(info.W, info.H, { cx: info.W * 0.5, cy: info.H * 0.5, s });
        }
        APP.cropOv[APP.curPath] = curBox;
        syncDimInputsFromBox();
        drawRect();
        await api('crop_ov_set', APP.cropOv);
        renderAllStrips();
      };
    }

    $('#btnCpAutoOne').onclick = async () => {
      if (!APP.curPath) return;
      delete APP.cropOv[APP.curPath];
      await api('crop_ov_set', APP.cropOv);
      recomputeCurrent(false);
      renderAllStrips();
    };
    $('#btnCpAutoAll').onclick = async () => {
      APP.cropOv = {};
      await api('crop_ov_set', APP.cropOv);
      recomputeCurrent(false);
      renderAllStrips();
      toast('모든 수동 자르기 위치를 초기화했어요');
    };

    if ($('#btnCropSaveOne')) {
      $('#btnCropSaveOne').onclick = () => runSingleCrop(false);
    }
    if ($('#btnCropApplyOrig')) {
      $('#btnCropApplyOrig').onclick = () => runSingleCrop(true);
    }

    $('#btnStartCrop').onclick = async () => {
      const n = APP.files.filter(f => !APP.excluded.has(f.path)).length;
      if (!n) { toast('자를 이미지가 없어요', 'bad'); return; }
      const title = freeMode ? `${n}장 자유 크기 자르기 중…` : `${n}장 ${fw}×${fh} 자르기 중…`;
      showRunModal(title);
      const ok = await api('start_crop', APP.cropOv, { free: freeMode, fw, fh, mode, frac, vpos });
      if (!ok) { $('#runScrim').classList.remove('show'); toast('실행할 수 없어요', 'bad'); }
    };

    syncModeUI();
    bindRectDrag();
  }

  async function runSingleCrop(inplace) {
    if (!APP.curPath || !info || !curBox) {
      toast('먼저 자를 이미지를 선택해 주세요', 'bad');
      return;
    }
    const r = await api('crop_one', APP.curPath, curBox, { free: freeMode, fw, fh, mode, frac, vpos }, inplace, APP.recursive);
    if (!r || !r.ok) {
      toast((r && r.why) || '자르기 실패', 'bad');
      return;
    }
    const szTxt = r.size ? `${r.size[0]}×${r.size[1]}` : '';
    if (inplace) {
      delete APP.cropOv[APP.curPath];
      if (r.sources) APP.sources = r.sources;
      await refreshFiles(APP.activeSid);
      await selectPath(APP.curPath);
      toast(`원본에 자르기를 적용했어요 (${szTxt} · 이전\\자르기에 백업됨)`, 'good');
    } else {
      toast(`'${r.name}' (${szTxt}) 저장 완료!`, 'good', r.dir ? {
        label: '폴더 열기',
        run: () => api('open_folder', r.dir),
      } : null);
    }
  }

  function recomputeCurrent(useOv = true) {
    if (!info || !APP.curPath) return;
    const ov = useOv ? APP.cropOv[APP.curPath] : null;
    if (freeMode) {
      curBox = ov ? clampFreeBox(info.W, info.H, ov) : autoFreeBox(info.W, info.H, info.face);
    } else {
      curBox = ov ? clampLockedBox(info.W, info.H, ov) : autoLockedBox(info.W, info.H, info.face);
    }
    syncDimInputsFromBox();
    drawRect();
  }

  function drawRect() {
    if (!info || !curBox) return;
    const img = $('#cpImg');
    const dispW = img.clientWidth, dispH = img.clientHeight;
    if (!dispW || !dispH) return;
    const rx = dispW / info.W, ry = dispH / info.H;
    const r = boxToRect(info.W, info.H, curBox);
    const w = r.w * rx, h = r.h * ry;
    const x0 = r.x * rx, y0 = r.y * ry;
    const rect = $('#cpRect');
    rect.style.left = x0 + 'px';
    rect.style.top = y0 + 'px';
    rect.style.width = w + 'px';
    rect.style.height = h + 'px';

    const shade = $('#cpShade');
    if (shade) {
      shade.style.left = x0 + 'px';
      shade.style.top = y0 + 'px';
      shade.style.width = w + 'px';
      shade.style.height = h + 'px';
    }

    const pill = $('#cpSizePill');
    if (pill) {
      const outW = freeMode ? Math.max(1, Math.round(r.w)) : fw;
      const outH = freeMode ? Math.max(1, Math.round(r.h)) : fh;
      pill.textContent = `${outW} × ${outH}`;
    }

    const dot = $('#cpDot');
    if (info.face) {
      dot.classList.remove('hidden');
      dot.style.left = (info.face.cx * rx) + 'px';
      dot.style.top = (info.face.cy * ry) + 'px';
    } else {
      dot.classList.add('hidden');
    }
  }

  function resizeFreeRect(d, dx, dy, keepAspect, fromCenter) {
    const W = info.W, H = info.H;
    const mw = minPxW(W), mh = minPxH(H);
    const hnd = d.handle;
    let x0 = d.x0, y0 = d.y0, x1 = d.x1, y1 = d.y1;

    if (fromCenter) {
      const cx = (d.x0 + d.x1) * 0.5;
      const cy = (d.y0 + d.y1) * 0.5;
      let hw = (d.x1 - d.x0) * 0.5;
      let hh = (d.y1 - d.y0) * 0.5;
      if (hnd.includes('e')) hw += dx;
      if (hnd.includes('w')) hw -= dx;
      if (hnd.includes('s')) hh += dy;
      if (hnd.includes('n')) hh -= dy;
      hw = Math.max(mw * 0.5, Math.min(hw, cx, W - cx));
      hh = Math.max(mh * 0.5, Math.min(hh, cy, H - cy));
      if (keepAspect && d.asp > 0) {
        if (hw / Math.max(hh, 1e-4) > d.asp) hw = hh * d.asp;
        else hh = hw / d.asp;
      }
      return { free: true, x: cx - hw, y: cy - hh, w: hw * 2, h: hh * 2 };
    }

    if (hnd.includes('w')) x0 = Math.max(0, Math.min(x1 - mw, d.x0 + dx));
    if (hnd.includes('e')) x1 = Math.min(W, Math.max(x0 + mw, d.x1 + dx));
    if (hnd.includes('n')) y0 = Math.max(0, Math.min(y1 - mh, d.y0 + dy));
    if (hnd.includes('s')) y1 = Math.min(H, Math.max(y0 + mh, d.y1 + dy));

    if (keepAspect && d.asp > 0 && hnd.length === 2) {
      let nw = x1 - x0;
      let nh = y1 - y0;
      const maxW = hnd.includes('w') ? x1 : (W - x0);
      const maxH = hnd.includes('n') ? y1 : (H - y0);
      if (nw / Math.max(nh, 1e-4) > d.asp) nh = nw / d.asp;
      else nw = nh * d.asp;
      if (nw > maxW) { nw = maxW; nh = nw / d.asp; }
      if (nh > maxH) { nh = maxH; nw = nh * d.asp; }
      nw = Math.max(mw, nw);
      nh = Math.max(mh, nh);
      if (hnd.includes('w')) x0 = x1 - nw; else x1 = x0 + nw;
      if (hnd.includes('n')) y0 = y1 - nh; else y1 = y0 + nh;
    }

    return clampFreeBox(W, H, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }

  function resizeLockedRect(d, dx, dy, fromCenter) {
    const W = info.W, H = info.H;
    const asp = fw / Math.max(fh, 1);
    const hnd = d.handle;
    const minW = Math.min(W, Math.max(16, 16 * asp));
    const minH = minW / asp;

    if (fromCenter) {
      const sx = hnd.includes('e') ? 1 : (hnd.includes('w') ? -1 : 0);
      const sy = hnd.includes('s') ? 1 : (hnd.includes('n') ? -1 : 0);
      const nextW = sx ? Math.max(minW, d.w0 + sx * dx * 2) : d.w0;
      const nextH = sy ? Math.max(minH, d.h0 + sy * dy * 2) : d.h0;
      const ratio = (sx && sy)
        ? Math.max(nextW / Math.max(d.w0, 1), nextH / Math.max(d.h0, 1))
        : (sx ? nextW / Math.max(d.w0, 1) : nextH / Math.max(d.h0, 1));
      const nextS = d.s / Math.max(0.05, ratio);
      return clampLockedBox(W, H, { cx: d.cx, cy: d.cy, s: nextS });
    }

    let w;
    if (hnd === 'e') w = d.w0 + dx;
    else if (hnd === 'w') w = d.w0 - dx;
    else if (hnd === 's') w = (d.h0 + dy) * asp;
    else if (hnd === 'n') w = (d.h0 - dy) * asp;
    else {
      const wx = hnd.includes('e') ? (d.w0 + dx) : (d.w0 - dx);
      const wy = (hnd.includes('s') ? (d.h0 + dy) : (d.h0 - dy)) * asp;
      w = (Math.abs(wx - d.w0) >= Math.abs(wy - d.w0)) ? wx : wy;
    }

    // 반대쪽 모서리/변 고정 + 이미지 경계 내 최대 크기 제한
    let maxW = W;
    if (hnd.includes('e')) maxW = Math.min(maxW, W - d.x0);
    if (hnd.includes('w')) maxW = Math.min(maxW, d.x1);
    if (hnd.includes('s')) maxW = Math.min(maxW, (H - d.y0) * asp);
    if (hnd.includes('n')) maxW = Math.min(maxW, d.y1 * asp);
    if (hnd === 'e' || hnd === 'w') {
      const cy = (d.y0 + d.y1) * 0.5;
      maxW = Math.min(maxW, Math.min(cy, H - cy) * 2 * asp);
    } else if (hnd === 'n' || hnd === 's') {
      const cx = (d.x0 + d.x1) * 0.5;
      maxW = Math.min(maxW, Math.min(cx, W - cx) * 2);
    }

    w = Math.max(minW, Math.min(maxW, w));
    const h = w / asp;
    let cx, cy;
    if (hnd.includes('e') && !hnd.includes('w')) cx = d.x0 + w * 0.5;
    else if (hnd.includes('w') && !hnd.includes('e')) cx = d.x1 - w * 0.5;
    else cx = (d.x0 + d.x1) * 0.5;

    if (hnd.includes('s') && !hnd.includes('n')) cy = d.y0 + h * 0.5;
    else if (hnd.includes('n') && !hnd.includes('s')) cy = d.y1 - h * 0.5;
    else cy = (d.y0 + d.y1) * 0.5;

    return clampLockedBox(W, H, { cx, cy, s: fw / Math.max(w, 1) });
  }

  function bindRectDrag() {
    const rect = $('#cpRect');
    const wrap = $('#cpWrap');

    const imgPointFromEvent = e => {
      const img = $('#cpImg');
      const r = img.getBoundingClientRect();
      const kx = info.W / Math.max(r.width, 1);
      const ky = info.H / Math.max(r.height, 1);
      return {
        ix: Math.max(0, Math.min(info.W, (e.clientX - r.left) * kx)),
        iy: Math.max(0, Math.min(info.H, (e.clientY - r.top) * ky)),
        kx,
        ky,
      };
    };

    rect.onpointerdown = e => {
      if (!info || !curBox || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      rect.setPointerCapture(e.pointerId);
      const r = boxToRect(info.W, info.H, curBox);
      const handle = e.target.closest('.cp-handle');
      if (handle) {
        drag = {
          kind: 'resize',
          handle: handle.dataset.ch,
          x: e.clientX,
          y: e.clientY,
          x0: r.x,
          y0: r.y,
          x1: r.x + r.w,
          y1: r.y + r.h,
          w0: r.w,
          h0: r.h,
          cx: r.x + r.w * 0.5,
          cy: r.y + r.h * 0.5,
          s: curBox.s || (fw / Math.max(r.w, 1)),
          asp: r.w / Math.max(r.h, 1),
        };
      } else {
        drag = {
          kind: 'move',
          x: e.clientX,
          y: e.clientY,
          x0: r.x,
          y0: r.y,
          w0: r.w,
          h0: r.h,
          cx: r.x + r.w * 0.5,
          cy: r.y + r.h * 0.5,
          s: curBox.s,
        };
      }
    };

    rect.onpointermove = e => {
      if (!drag || !info || drag.kind === 'draw') return;
      const img = $('#cpImg');
      const kx = info.W / Math.max(img.clientWidth, 1);
      const ky = info.H / Math.max(img.clientHeight, 1);
      const dx = (e.clientX - drag.x) * kx;
      const dy = (e.clientY - drag.y) * ky;

      if (drag.kind === 'resize') {
        if (freeMode) {
          curBox = resizeFreeRect(drag, dx, dy, e.shiftKey, e.altKey);
          fw = Math.max(16, Math.round(curBox.w));
          fh = Math.max(16, Math.round(curBox.h));
        } else {
          curBox = resizeLockedRect(drag, dx, dy, e.altKey);
        }
      } else {
        if (freeMode) {
          curBox = clampFreeBox(info.W, info.H, {
            x: drag.x0 + dx,
            y: drag.y0 + dy,
            w: drag.w0,
            h: drag.h0,
          });
        } else {
          curBox = clampLockedBox(info.W, info.H, { cx: drag.cx + dx, cy: drag.cy + dy, s: drag.s });
        }
      }
      syncDimInputsFromBox();
      drawRect();
    };

    const finishDrag = async () => {
      if (!drag) return;
      const moved = (drag.kind !== 'draw') || drag.started;
      drag = null;
      if (!moved || !APP.curPath || !curBox) return;
      APP.cropOv[APP.curPath] = curBox;
      saveCropCfgSoon();
      await api('crop_ov_set', APP.cropOv);
      renderAllStrips();
    };
    rect.onpointerup = finishDrag;
    rect.onpointercancel = finishDrag;

    // 이미지 빈 영역(어두운 바깥쪽)을 드래그하면 그 자리에 새 자르기 영역을 바로 그림
    if (wrap) {
      wrap.onpointerdown = e => {
        if (!info || !curBox || e.button !== 0 || e.target.closest('#cpRect')) return;
        e.preventDefault();
        wrap.setPointerCapture(e.pointerId);
        const pt = imgPointFromEvent(e);
        drag = {
          kind: 'draw',
          sx: e.clientX,
          sy: e.clientY,
          ix0: pt.ix,
          iy0: pt.iy,
          started: false,
        };
      };
      wrap.onpointermove = e => {
        if (!drag || drag.kind !== 'draw' || !info) return;
        if (!drag.started && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return;
        drag.started = true;
        const pt = imgPointFromEvent(e);
        if (freeMode) {
          const x0 = Math.min(drag.ix0, pt.ix);
          const y0 = Math.min(drag.iy0, pt.iy);
          const w = Math.max(minPxW(info.W), Math.abs(pt.ix - drag.ix0));
          const h = Math.max(minPxH(info.H), Math.abs(pt.iy - drag.iy0));
          curBox = clampFreeBox(info.W, info.H, { x: x0, y: y0, w, h });
          fw = Math.max(16, Math.round(curBox.w));
          fh = Math.max(16, Math.round(curBox.h));
        } else {
          const asp = fw / Math.max(fh, 1);
          const dx = pt.ix - drag.ix0;
          const dy = pt.iy - drag.iy0;
          const w = Math.max(16, Math.max(Math.abs(dx), Math.abs(dy) * asp));
          const h = w / asp;
          const x0 = dx >= 0 ? drag.ix0 : drag.ix0 - w;
          const y0 = dy >= 0 ? drag.iy0 : drag.iy0 - h;
          curBox = clampLockedBox(info.W, info.H, {
            cx: x0 + w * 0.5,
            cy: y0 + h * 0.5,
            s: fw / Math.max(w, 1),
          });
        }
        syncDimInputsFromBox();
        drawRect();
      };
      wrap.onpointerup = finishDrag;
      wrap.onpointercancel = finishDrag;
    }

    $('#cpStage').addEventListener('wheel', async e => {
      if (!info || !curBox) return;
      e.preventDefault();
      if (freeMode) {
        const r = boxToRect(info.W, info.H, curBox);
        const k = e.deltaY < 0 ? 1 / 1.08 : 1.08;
        const cx = r.x + r.w * 0.5;
        const cy = r.y + r.h * 0.5;
        const nw = Math.min(info.W, Math.max(minPxW(info.W), r.w * k));
        const nh = Math.min(info.H, Math.max(minPxH(info.H), r.h * k));
        curBox = clampFreeBox(info.W, info.H, { x: cx - nw * 0.5, y: cy - nh * 0.5, w: nw, h: nh });
        fw = Math.max(16, Math.round(curBox.w));
        fh = Math.max(16, Math.round(curBox.h));
      } else {
        const f = e.deltaY < 0 ? 1.08 : 1 / 1.08;
        curBox = clampLockedBox(info.W, info.H, { cx: curBox.cx, cy: curBox.cy, s: curBox.s * f });
      }
      APP.cropOv[APP.curPath] = curBox;
      syncDimInputsFromBox();
      drawRect();
      saveCropCfgSoon();
      api('crop_ov_set', APP.cropOv);
      renderAllStrips();
    }, { passive: false });

    window.addEventListener('resize', drawRect);
  }

  async function selectPath(path) {
    APP.curPath = path;
    syncStripActive();
    syncModeUI();
    if (!path) {
      $('#cpEmpty').classList.remove('hidden');
      $('#cpWrap').classList.add('hidden');
      $('#cpFileName').textContent = '이미지 선택 없음';
      if ($('#cpCounter')) $('#cpCounter').textContent = '';
      $('#cpFaceInfo').textContent = '';
      return;
    }
    const idx = APP.files.findIndex(f => f.path === path);
    $('#cpFileName').textContent = path.split(/[\\/]/).pop();
    if ($('#cpCounter')) $('#cpCounter').textContent = idx >= 0 ? `${idx + 1} / ${APP.files.length}` : '';
    const r = await api('crop_view', path, 1600);
    if (r.error) { toast('자르기 로드 오류: ' + r.error, 'bad'); return; }
    info = r;
    $('#cpFaceInfo').textContent = `· 원본 ${r.W}×${r.H}` + (r.face ? ' · 얼굴 인식됨' : '');
    $('#cpEmpty').classList.add('hidden');
    $('#cpWrap').classList.remove('hidden');
    const img = $('#cpImg');
    img.onload = () => recomputeCurrent(true);
    img.src = r.img;
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const idx = APP.files.findIndex(f => f.path === APP.curPath);
      if (idx < 0) return;
      const nxt = APP.files[(idx + (e.key === 'ArrowRight' ? 1 : -1) + APP.files.length) % APP.files.length];
      if (nxt) selectPath(nxt.path);
    }
  }

  return {
    init,
    onEnter: () => selectPath(APP.curPath),
    onFilesChanged: () => { if (APP.tab === 'crop') selectPath(APP.curPath); },
    selectPath,
    onKeyDown,
  };
})();
