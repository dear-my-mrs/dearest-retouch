/* ④ 자르기 — 얼굴 중앙 자르기 (anime_face.onnx 폴백 + 수동 위치 영구 저장) */
window.CROP = (() => {
  let fw = 1216, fh = 658, mode = 'face', frac = 0.5, vpos = 0.5;
  let info = null;     // {W, H, face, img}
  let curBox = null;   // {cx, cy, s}
  let drag = null;

  function init(st) {
    const c = (st.last && st.last.crop) || {};
    fw = c.fw || 1216; fh = c.fh || 658; mode = c.mode || 'face';
    frac = c.frac ?? 0.5; vpos = c.vpos ?? 0.5;
    $('#cpFw').value = fw; $('#cpFh').value = fh;
    $('#cpFrac').value = frac; $('#vCpFrac').textContent = Math.round(frac * 100) + '%';
    $('#cpVpos').value = vpos; $('#vCpVpos').textContent = Math.round(vpos * 100) + '%';
    $$('#cpModeSeg button').forEach(b => b.classList.toggle('active', b.dataset.m === mode));

    const syncPresetChips = () => {
      $$('#cpPresetChips .cp-chip').forEach(ch => {
        const match = parseInt(ch.dataset.w, 10) === fw && parseInt(ch.dataset.h, 10) === fh;
        ch.classList.toggle('active', match);
      });
    };
    const applyDim = (nw, nh) => {
      fw = Math.max(64, Math.min(8000, nw || 1216));
      fh = Math.max(64, Math.min(8000, nh || 658));
      $('#cpFw').value = fw;
      $('#cpFh').value = fh;
      syncPresetChips();
      reclampAll();
      drawRect();
    };
    syncPresetChips();

    $$('#cpPresetChips .cp-chip').forEach(ch => {
      ch.onclick = () => applyDim(parseInt(ch.dataset.w, 10), parseInt(ch.dataset.h, 10));
    });
    if ($('#btnCpSwapDim')) {
      $('#btnCpSwapDim').onclick = () => applyDim(fh, fw);
    }

    $('#cpFw').onchange = () => applyDim(parseInt($('#cpFw').value, 10), fh);
    $('#cpFh').onchange = () => applyDim(fw, parseInt($('#cpFh').value, 10));
    $$('#cpModeSeg button').forEach(b => {
      b.onclick = () => {
        mode = b.dataset.m;
        $$('#cpModeSeg button').forEach(x => x.classList.toggle('active', x === b));
        recomputeCurrent(false);
      };
    });
    $('#cpFrac').oninput = e => { frac = parseFloat(e.target.value); $('#vCpFrac').textContent = Math.round(frac * 100) + '%'; recomputeCurrent(false); };
    $('#cpVpos').oninput = e => { vpos = parseFloat(e.target.value); $('#vCpVpos').textContent = Math.round(vpos * 100) + '%'; recomputeCurrent(false); };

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
    $('#btnStartCrop').onclick = async () => {
      const n = APP.files.filter(f => !APP.excluded.has(f.path)).length;
      if (!n) { toast('자를 이미지가 없어요', 'bad'); return; }
      showRunModal(`${n}장 얼굴 중앙 자르기 중…`);
      const ok = await api('start_crop', APP.cropOv, { fw, fh, mode, frac, vpos });
      if (!ok) { $('#runScrim').classList.remove('show'); toast('실행할 수 없어요', 'bad'); }
    };

    bindRectDrag();
  }

  function clampBox(W, H, b) {
    const s = Math.max(b.s, fw / W, fh / H);
    const w = fw / s, h = fh / s;
    const cx = Math.min(Math.max(b.cx, w / 2), W - w / 2);
    const cy = Math.min(Math.max(b.cy, h / 2), H - h / 2);
    return { cx, cy, s };
  }

  function autoBox(W, H, face) {
    let s = (face && mode === 'face') ? (frac * fh / Math.max(face.fh, 1)) : 1.0;
    s = Math.max(s, fw / W, fh / H);
    const cx = face ? face.cx : W / 2;
    const cy = face ? face.cy + (0.5 - vpos) * fh / s : H / 2;
    return clampBox(W, H, { cx, cy, s });
  }

  function reclampAll() {
    if (info && curBox) curBox = clampBox(info.W, info.H, curBox);
  }

  function recomputeCurrent(useOv = true) {
    if (!info || !APP.curPath) return;
    const ov = useOv ? APP.cropOv[APP.curPath] : null;
    curBox = ov ? clampBox(info.W, info.H, ov) : autoBox(info.W, info.H, info.face);
    drawRect();
  }

  function drawRect() {
    if (!info || !curBox) return;
    const img = $('#cpImg');
    const dispW = img.clientWidth, dispH = img.clientHeight;
    if (!dispW || !dispH) return;
    const rx = dispW / info.W, ry = dispH / info.H;
    const w = (fw / curBox.s) * rx, h = (fh / curBox.s) * ry;
    const x0 = curBox.cx * rx - w / 2, y0 = curBox.cy * ry - h / 2;
    const rect = $('#cpRect');
    rect.style.left = x0 + 'px'; rect.style.top = y0 + 'px';
    rect.style.width = w + 'px'; rect.style.height = h + 'px';

    const dot = $('#cpDot');
    if (info.face) {
      dot.classList.remove('hidden');
      dot.style.left = (info.face.cx * rx) + 'px';
      dot.style.top = (info.face.cy * ry) + 'px';
    } else {
      dot.classList.add('hidden');
    }
  }

  function bindRectDrag() {
    const rect = $('#cpRect');
    rect.onpointerdown = e => {
      if (!info || !curBox) return;
      e.preventDefault();
      rect.setPointerCapture(e.pointerId);
      const handle = e.target.closest('.cp-handle');
      if (handle) {
        drag = {
          kind: 'resize',
          corner: handle.dataset.ch,
          x: e.clientX,
          y: e.clientY,
          cx: curBox.cx,
          cy: curBox.cy,
          s: curBox.s,
          w0: fw / curBox.s,
          h0: fh / curBox.s,
        };
      } else {
        drag = { kind: 'move', x: e.clientX, y: e.clientY, cx: curBox.cx, cy: curBox.cy };
      }
    };
    rect.onpointermove = e => {
      if (!drag || !info) return;
      const img = $('#cpImg');
      const k = info.W / Math.max(img.clientWidth, 1);
      const dx = (e.clientX - drag.x) * k;
      const dy = (e.clientY - drag.y) * k;
      if (drag.kind === 'resize') {
        const sx = drag.corner.includes('e') ? 1 : -1;
        const sy = drag.corner.includes('s') ? 1 : -1;
        const nextW = Math.max(64, drag.w0 + sx * dx * 2);
        const nextH = Math.max(64, drag.h0 + sy * dy * 2);
        const ratio = Math.max(nextW / Math.max(drag.w0, 1), nextH / Math.max(drag.h0, 1));
        const nextS = drag.s / Math.max(0.15, ratio);
        curBox = clampBox(info.W, info.H, { cx: drag.cx, cy: drag.cy, s: nextS });
      } else {
        curBox = clampBox(info.W, info.H, { cx: drag.cx + dx, cy: drag.cy + dy, s: curBox.s });
      }
      drawRect();
    };
    rect.onpointerup = async () => {
      if (!drag) return;
      drag = null;
      APP.cropOv[APP.curPath] = curBox;
      await api('crop_ov_set', APP.cropOv);
      renderAllStrips();
    };
    $('#cpStage').addEventListener('wheel', async e => {
      if (!info || !curBox) return;
      e.preventDefault();
      const f = e.deltaY < 0 ? 1.08 : 1 / 1.08;
      curBox = clampBox(info.W, info.H, { cx: curBox.cx, cy: curBox.cy, s: curBox.s * f });
      APP.cropOv[APP.curPath] = curBox;
      drawRect();
      api('crop_ov_set', APP.cropOv);
    }, { passive: false });
    window.addEventListener('resize', drawRect);
  }

  async function selectPath(path) {
    APP.curPath = path;
    syncStripActive();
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
    $('#cpFaceInfo').textContent = r.face ? '· 얼굴 인식됨' : '· 중앙 기준';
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
