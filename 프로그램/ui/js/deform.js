/* 한장 편집 > 체형·얼굴 변형 (머리 작게 · 정수리 · 어깨 넓히기 · 목 굵게 · 얼굴형 5종 · 얼굴 만지기(부위별) · 배경 흐림 · 인물 제거)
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

  let pinMode = 'none';       // 'none' | 'face' | 'head' | 'crown' | 'sh'
  let pinDrag = null;         // { kind: 'head'|'sh', idx: 0|1 }
  let autoHeadC = null;       // [nx, ny]
  let autoCrown = null;       // [nx, ny] 서버가 본 정수리 자리(정수리 핀의 처음 위치)
  let autoSh = null;          // [[lx, ly], [rx, ry]]
  let shUnsure = false;
  let natW = 0, natH = 0;

  let _busy = false;
  let _fdDrawnScale = 0;
  let _queuedQuality = null;
  let _queuedZones = false;
  let _reqToken = 0;
  let onDirtyChangeCb = null;

  const DEFAULTS = {
    head_amt: 0,
    head_range: 1.8,
    head_top: 0.05,
    head_c: null,
    head_top_c: null,         // 정수리 핀: 직접 찍은 누를 자리 [nx, ny] (없으면 자동)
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
    fill_mode: 'lama',        // 'lama' | 'nai' | 'none'(메우지 않음: 배경째 당김)
    iris_fill: 'auto',        // 눈동자를 옮긴 빈자리: 'auto'(AI 로 메움) | 'none'(메우지 않음, 직접 칠하기)
    head_top_force: false,    // 머리 위가 화면에 잘린 그림에서도 정수리 누르기
    fd: null,                 // 얼굴 만지기: { t: {부위: 변형}, zones: {부위: 직접 맞춘 자리} }
  };

  let cfg = Object.assign({}, DEFAULTS, { fd: { t: {}, zones: {} } });
  let crownLimited = false;   // 서버가 알려 줌: 핀이 테두리에 가까워 누르는 양을 낮췄음
  let crownSkipped = false;   // 서버가 알려 줌: 머리 위가 잘려서 정수리 누르기가 적용되지 않았음
  let fdMiss = [];            // 서버가 알려 줌: 옮기려 했지만 눈동자를 오려 내지 못한 쪽

  function hasActiveDeform() {
    if (cfg.erase) return true;
    if (cfg.head_amt > 0.001) return true;
    if (cfg.head_top_c && cfg.head_top > 0.001) return true;   // 정수리 핀은 머리 작게 없이도 눌러요
    const wl = cfg.widen_split ? cfg.widen_l : cfg.widen_amt;
    const wr = cfg.widen_split ? cfg.widen_r : cfg.widen_amt;
    if (Math.max(wl, wr) > 0.001) return true;
    if (cfg.neck_amt > 0.001) return true;
    if (Math.abs(cfg.face_w) > 0.001 || Math.abs(cfg.face_jaw) > 0.001 ||
        Math.abs(cfg.face_gap) > 0.001 || Math.abs(cfg.face_eye) > 0.001 || Math.abs(cfg.face_mid) > 0.001) {
      return true;
    }
    if (cfg.bg_blur > 0.001 || cfg.bg_desat > 0.001) return true;
    if (fdHasOps()) return true;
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
    if ($('#dfHeadSub')) $('#dfHeadSub').classList.toggle('hidden', cfg.head_amt <= 0.001 && !cfg.head_c && !cfg.head_top_c);
    syncCrownNote();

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
    if ($('#dfFillNoneNote')) $('#dfFillNoneNote').classList.toggle('hidden', cfg.fill_mode !== 'none');

    syncFdPanel();
    updateButtons();
    renderPins();
  }

  /* 정수리 누르기: 누를 자리를 직접 찍는 핀 안내 + 머리 위가 화면에 잘려 자동으로는 안 눌린 그림 안내 */
  function syncCrownNote() {
    const box = $('#dfCrownBox');
    if (!box) return;
    const pin = !!cfg.head_top_c;
    const on = (cfg.head_amt > 0.001 || pin) && cfg.head_top > 0.001;
    const show = pin || (on && (crownSkipped || cfg.head_top_force));
    box.classList.toggle('hidden', !show);
    const go = $('#btnDfCrownPin');
    if (go) {
      go.classList.toggle('btn-pin-on', pinMode === 'crown');
      go.textContent = pinMode === 'crown' ? '자리 찍기 끝내기' : (pin ? '누를 자리 다시 찍기' : '누를 자리 직접 찍기');
    }
    if ($('#dfHeadTopForce')) {
      $('#dfHeadTopForce').checked = !!cfg.head_top_force;
      const lab = $('#dfHeadTopForce').closest('label');
      if (lab) lab.classList.toggle('hidden', pin || (cfg.fill_mode === 'none' && !cfg.head_top_force));
    }
    const note = $('#dfCrownNote');
    if (!note) return;
    if (pin) {
      note.textContent = cfg.head_top <= 0.001
        ? '정수리 누르기 값을 올리면 찍은 자리가 눌립니다.'
        : (crownLimited
          ? '찍은 자리를 눌렀습니다. 그림 테두리에 가까워서, 줄무늬가 생기지 않을 만큼만 눌렀어요.'
          : '찍은 자리를 머리 중심 쪽으로 누릅니다. 보라색 핀을 끌어서 옮길 수 있어요.');
    } else if (cfg.fill_mode === 'none') {
      note.textContent = '머리가 위 테두리에 닿은 그림이라 자동으로는 누르지 않았습니다. [누를 자리 직접 찍기]로 누를 자리를 찍어 주세요.';
    } else if (cfg.head_top_force) {
      note.textContent = '머리 위가 화면에 잘린 그림에서도 정수리를 누릅니다. 머리 위 끝이 일자로 드러나 보이면 꺼 주세요.';
    } else {
      note.textContent = '머리 위가 화면에 잘린 그림이라 자동으로는 누르지 않았습니다. [누를 자리 직접 찍기]로 자리를 찍거나, 아래를 켜 주세요.';
    }
  }

  function updateButtons(notify = true) {
    const dirty = hasActiveDeform();
    const brushDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    if ($('#btnDfReset')) $('#btnDfReset').disabled = !dirty && !cfg.head_c && !cfg.sh && !cfg.head_top_c;
    if ($('#btnDfBake')) $('#btnDfBake').disabled = !dirty;
    if ($('#btnDeformSave')) $('#btnDeformSave').disabled = !dirty && !brushDirty;
    if ($('#btnDfNaiBgPrev')) $('#btnDfNaiBgPrev').disabled = !dirty;
    const hasCustomPin = (pinMode === 'head' && !!cfg.head_c) || (pinMode === 'sh' && !!cfg.sh) || (pinMode === 'crown' && !!cfg.head_top_c)
      || (pinMode === 'none' && (!!cfg.head_c || !!cfg.sh || !!cfg.head_top_c));
    if ($('#btnDfPinReset')) $('#btnDfPinReset').classList.toggle('hidden', !hasCustomPin);
    if (notify && onDirtyChangeCb) onDirtyChangeCb(dirty);
  }

  function init(st) {
    const savedFill = st && st.ui && st.ui.df_fill_mode;
    if (savedFill === 'lama' || savedFill === 'nai' || savedFill === 'none') cfg.fill_mode = savedFill;
    const savedIris = st && st.ui && st.ui.df_iris_fill;
    if (savedIris === 'auto' || savedIris === 'none') cfg.iris_fill = savedIris;
    const bindSlider = (id, key, defVal, onAfter) => {
      const el = $(id);
      if (!el) return;
      let armed = true;      // 한 번 끄는 동안은 실행취소 기록을 한 번만 남김
      el.oninput = () => {
        if (armed) { fdPushUndo(); armed = false; }
        cfg[key] = parseFloat(el.value) || 0;
        if (onAfter) onAfter();
        syncUIFromCfg();
        requestPreview('fast');
      };
      el.onchange = () => {
        if (armed && cfg[key] !== (parseFloat(el.value) || 0)) fdPushUndo();
        armed = true;
        cfg[key] = parseFloat(el.value) || 0;
        if (onAfter) onAfter();
        syncUIFromCfg();
        requestPreview('preview');
      };
      el.ondblclick = () => {
        if (cfg[key] !== defVal) fdPushUndo();
        armed = true;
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
        fdPushUndo();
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
        fdPushUndo();
        cfg.erase = !!e.target.checked;
        syncUIFromCfg();
        requestPreview('preview');
      };
    }
    if ($('#dfFillMode')) {
      $('#dfFillMode').onchange = e => {
        cfg.fill_mode = e.target.value || 'lama';
        uiSave('df_fill_mode', cfg.fill_mode);
        syncUIFromCfg();
        requestPreview('preview');
      };
    }
    if ($('#dfHeadTopForce')) {
      $('#dfHeadTopForce').onchange = e => {
        fdPushUndo();
        cfg.head_top_force = !!e.target.checked;
        syncUIFromCfg();
        requestPreview('preview');
      };
    }
    if ($('#dfIrisFill')) {
      $('#dfIrisFill').onchange = e => {
        cfg.iris_fill = e.target.value === 'none' ? 'none' : 'auto';
        uiSave('df_iris_fill', cfg.iris_fill);
        syncFdPanel();
        requestPreview('preview');
      };
    }
    if ($('#btnDfNaiBgPrev')) {
      $('#btnDfNaiBgPrev').onclick = () => requestPreview('preview', true);
    }

    $$('#dfPinSeg button').forEach(b => {
      b.onclick = () => setPinMode(b.dataset.p);
    });
    if ($('#btnDfCrownPin')) $('#btnDfCrownPin').onclick = () => setPinMode(pinMode === 'crown' ? 'none' : 'crown');
    if ($('#btnDfPinReset')) {
      $('#btnDfPinReset').onclick = () => {
        fdPushUndo();
        if (pinMode === 'head') cfg.head_c = null;
        else if (pinMode === 'sh') cfg.sh = null;
        else if (pinMode === 'crown') cfg.head_top_c = null;
        else { cfg.head_c = null; cfg.sh = null; cfg.head_top_c = null; }
        syncUIFromCfg();
        requestPreview('preview');
        toast('핀 위치를 자동 인식으로 되돌렸어요');
      };
    }
    if ($('#btnDfReset')) {
      $('#btnDfReset').onclick = () => {
        const snap = JSON.stringify(cfg);
        const hist = fdUndo.slice();
        resetSliders();
        fdUndo = hist; fdUndo.push(snap);      // 초기화도 Ctrl+Z 로 되돌릴 수 있게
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
    bindFace();
    syncUIFromCfg();
  }

  function setPinMode(m) {
    pinMode = m || 'none';
    $$('#dfPinSeg button').forEach(b => b.classList.toggle('active', b.dataset.p === pinMode));
    const layer = $('#deformPinLayer');
    if (layer) {
      layer.classList.toggle('click-place', pinMode === 'head' || pinMode === 'crown');
      layer.classList.toggle('fd-place', pinMode === 'face' && fdPlace);
    }
    if (pinMode !== 'face' && fdPlace) {
      fdPlace = false;
      if (fdHasOps()) requestPreview('preview');
    }
    if ((pinMode === 'head' && !autoHeadC) || (pinMode === 'sh' && !autoSh) || (pinMode === 'crown' && !autoCrown && !autoHeadC)) {
      requestPreview('preview', false, true);
    }
    if (pinMode === 'face') ensureZones();
    updateButtons();
    renderPins();
    syncCrownNote();
    syncFdPanel();
    syncOverlayVisibility();
  }

  function renderPins() {
    const layer = $('#deformPinLayer');
    if (!layer) return;
    layer.innerHTML = '';
    if (!curPath || holdOrig || pinMode === 'none') return;
    if (pinMode === 'face') { renderFace(layer); return; }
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
    } else if (pinMode === 'crown') {
      // 직접 찍기 전에는 자동으로 본 자리에 점선 핀(아직 자동 방식). 찍거나 끌면 그 자리를 눌러요.
      const guess = autoCrown || (autoHeadC ? [autoHeadC[0], Math.max(0.04, autoHeadC[1] - 0.22)] : [0.5, 0.1 * aspH]);
      const pt = cfg.head_top_c || guess;
      const dot = document.createElement('div');
      dot.className = 'pin-dot crown' + (cfg.head_top_c ? '' : ' unsure');
      dot.dataset.kind = 'crown';
      dot.title = '정수리 누를 자리 (드래그하거나 원하는 위치를 클릭하세요)';
      dot.style.left = (pt[0] * 100) + '%';
      dot.style.top = ((pt[1] / Math.max(0.05, aspH)) * 100) + '%';
      dot.innerHTML = '<span class="pin-lbl">' + (cfg.head_top_c ? '정수리' : '정수리 (자동)') + '</span>';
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

  function clientToNorm(e) {
    const baseIm = $('#deformBaseImg');
    const r = baseIm.getBoundingClientRect();
    const aspH = (natW > 0 && natH > 0) ? (natH / natW) : (r.height / Math.max(1, r.width));
    const nx = Math.max(-0.1, Math.min(1.1, (e.clientX - r.left) / Math.max(1, r.width)));
    const ny = Math.max(-0.1, Math.min(aspH * 1.1, ((e.clientY - r.top) / Math.max(1, r.height)) * aspH));
    return [nx, ny];
  }

  /* ───────── 얼굴 만지기 (부위별 세부 조정) ─────────
   * 포토샵 '얼굴 인식 유동화' · 심즈4 얼굴 만들기처럼 부위를 화면에서 직접 잡아 옮기기 · 크기 · 가로 · 세로 · 기울기.
   * 좌표는 모두 그림 가로 길이로 나눈 비율(핀과 같음). 실제 변형은 서버(facedetail.py)가 계산. */
  const FD = {
    eye_l: { g: 'eye', kind: 'rigid', pair: 'eye_r', side: 'l', label: '눈' },
    eye_r: { g: 'eye', kind: 'rigid', pair: 'eye_l', side: 'r', label: '눈' },
    brow_l: { g: 'brow', kind: 'rigid', pair: 'brow_r', side: 'l', label: '눈썹' },
    brow_r: { g: 'brow', kind: 'rigid', pair: 'brow_l', side: 'r', label: '눈썹' },
    nose: { g: 'nose', kind: 'rigid', label: '코' },
    mouth: { g: 'mouth', kind: 'rigid', label: '입' },
    forehead: { g: 'forehead', kind: 'soft', label: '이마' },
    chin: { g: 'jaw', kind: 'soft', label: '턱 끝' },
    jaw_l: { g: 'jaw', kind: 'soft', pair: 'jaw_r', side: 'l', label: '턱선' },
    jaw_r: { g: 'jaw', kind: 'soft', pair: 'jaw_l', side: 'r', label: '턱선' },
    cheek_l: { g: 'cheek', kind: 'soft', pair: 'cheek_r', side: 'l', label: '볼' },
    cheek_r: { g: 'cheek', kind: 'soft', pair: 'cheek_l', side: 'r', label: '볼' },
    // 세부 점(sub): 눈·입 안의 작은 점. 부모(눈·입)를 옮기거나 키우면 같이 따라감
    eye_l_in: { g: 'eye', kind: 'sub', parent: 'eye_l', pair: 'eye_r_in', side: 'l', label: '눈머리' },
    eye_r_in: { g: 'eye', kind: 'sub', parent: 'eye_r', pair: 'eye_l_in', side: 'r', label: '눈머리' },
    eye_l_out: { g: 'eye', kind: 'sub', parent: 'eye_l', pair: 'eye_r_out', side: 'l', label: '눈꼬리' },
    eye_r_out: { g: 'eye', kind: 'sub', parent: 'eye_r', pair: 'eye_l_out', side: 'r', label: '눈꼬리' },
    eye_l_up: { g: 'eye', kind: 'sub', parent: 'eye_l', pair: 'eye_r_up', side: 'l', label: '윗눈꺼풀' },
    eye_r_up: { g: 'eye', kind: 'sub', parent: 'eye_r', pair: 'eye_l_up', side: 'r', label: '윗눈꺼풀' },
    eye_l_lo: { g: 'eye', kind: 'sub', parent: 'eye_l', pair: 'eye_r_lo', side: 'l', label: '아랫눈꺼풀' },
    eye_r_lo: { g: 'eye', kind: 'sub', parent: 'eye_r', pair: 'eye_l_lo', side: 'r', label: '아랫눈꺼풀' },
    mouth_cl: { g: 'mouth', kind: 'sub', parent: 'mouth', pair: 'mouth_cr', side: 'l', label: '입꼬리' },
    mouth_cr: { g: 'mouth', kind: 'sub', parent: 'mouth', pair: 'mouth_cl', side: 'r', label: '입꼬리' },
    lip_up: { g: 'mouth', kind: 'sub', parent: 'mouth', label: '윗입술' },
    lip_lo: { g: 'mouth', kind: 'sub', parent: 'mouth', label: '아랫입술' },
    // 눈동자(iris): 눈 안에서 눈동자만 오려서 옮김(시선). 양쪽 같이 = 같은 방향으로
    pupil_l: { g: 'eye', kind: 'iris', parent: 'eye_l', pair: 'pupil_r', side: 'l', label: '눈동자' },
    pupil_r: { g: 'eye', kind: 'iris', parent: 'eye_r', pair: 'pupil_l', side: 'r', label: '눈동자' },
  };
  const FD_ORDER = ['forehead', 'cheek_l', 'cheek_r', 'jaw_l', 'jaw_r', 'chin', 'brow_l', 'brow_r', 'nose', 'mouth', 'eye_l', 'eye_r',
    'pupil_l', 'pupil_r', 'lip_up', 'lip_lo', 'mouth_cl', 'mouth_cr',
    'eye_l_up', 'eye_l_lo', 'eye_l_in', 'eye_l_out', 'eye_r_up', 'eye_r_lo', 'eye_r_in', 'eye_r_out'];
  const fdSoft = name => FD[name].kind !== 'rigid';       // 옮기기만 되는 부위 (턱·볼·세부 점·눈동자)
  const fdSmall = name => FD[name].kind === 'sub' || FD[name].kind === 'iris';   // 그 부위 탭에서만 보이는 작은 것
  const PUPILS = ['pupil_l', 'pupil_r'];
  const EYES = ['eye_l', 'eye_r'], BROWS = ['brow_l', 'brow_r'], JAWS = ['jaw_l', 'jaw_r'], CHEEKS = ['cheek_l', 'cheek_r'];
  // k: s 크기 · w 가로 · h 세로 · rot 기울기 · dx 좌우 · dy 위아래.  sign -1 = 슬라이더 +가 위쪽
  const FD_PINCH = ['chin', 'forehead'];     // 가로로 좁히기·넓히기(w)가 되는 부드러운 부위
  const FD_GROUPS = {
    forehead: [
      { zs: ['forehead'], k: 'dy', label: '이마 높이', sign: -1, hint: '− 낮게(헤어라인 내림) / + 높게' },
      { zs: ['forehead'], k: 'w', label: '이마 너비', hint: '− 좁게 / + 넓게' },
      { zs: ['forehead'], k: 'dx', label: '이마 좌우' },
    ],
    eye: [
      { zs: EYES, k: 's', label: '크기' },
      { zs: EYES, k: 'w', label: '가로 길이' },
      { zs: EYES, k: 'h', label: '세로 높이' },
      { zs: EYES, k: 'rot', label: '기울기', hint: '눈꼬리 − 내림 / + 올림' },
      { zs: EYES, k: 'dx', label: '간격', hint: '− 모음 / + 벌림' },
      { zs: EYES, k: 'dy', label: '높이', sign: -1 },
      { zs: ['eye_l_in', 'eye_r_in'], k: 'dx', label: '눈머리 좌우', hint: '− 코 쪽으로 / + 바깥으로', head: '세부 점 (화면의 작은 점을 끌어도 됩니다)' },
      { zs: ['eye_l_in', 'eye_r_in'], k: 'dy', label: '눈머리 높이', sign: -1 },
      { zs: ['eye_l_out', 'eye_r_out'], k: 'dx', label: '눈꼬리 길이', hint: '− 짧게 / + 길게' },
      { zs: ['eye_l_out', 'eye_r_out'], k: 'dy', label: '눈꼬리 높이', sign: -1, hint: '− 내림 / + 올림' },
      { zs: ['eye_l_up', 'eye_r_up'], k: 'dy', label: '윗눈꺼풀', sign: -1, hint: '− 내림 / + 올림' },
      { zs: ['eye_l_lo', 'eye_r_lo'], k: 'dy', label: '아랫눈꺼풀', hint: '− 올림 / + 내림' },
      { zs: PUPILS, k: 'dx', par: true, label: '눈동자 좌우', hint: '− 왼쪽 / + 오른쪽', head: '눈동자 옮기기 (화면의 눈동자 동그라미를 끌어도 됩니다)' },
      { zs: PUPILS, k: 'dy', par: true, label: '눈동자 위아래', sign: -1, hint: '− 아래 / + 위' },
    ],
    brow: [
      { zs: BROWS, k: 'dy', label: '높이', sign: -1 },
      { zs: BROWS, k: 'rot', label: '기울기', hint: '− 처짐 / + 올라감' },
      { zs: BROWS, k: 'dx', label: '간격', hint: '− 모음 / + 벌림' },
      { zs: BROWS, k: 'w', label: '길이' },
      { zs: BROWS, k: 'h', label: '두께' },
    ],
    nose: [
      { zs: ['nose'], k: 's', label: '크기' },
      { zs: ['nose'], k: 'w', label: '너비' },
      { zs: ['nose'], k: 'h', label: '길이' },
      { zs: ['nose'], k: 'dy', label: '높이', sign: -1 },
      { zs: ['nose'], k: 'dx', label: '좌우' },
    ],
    mouth: [
      { zs: ['mouth'], k: 's', label: '크기' },
      { zs: ['mouth'], k: 'w', label: '너비' },
      { zs: ['mouth'], k: 'h', label: '두께' },
      { zs: ['mouth'], k: 'dy', label: '높이', sign: -1 },
      { zs: ['mouth'], k: 'dx', label: '좌우' },
      { zs: ['mouth'], k: 'rot', label: '기울기' },
      { zs: ['mouth_cl', 'mouth_cr'], k: 'dy', label: '입꼬리 높이', sign: -1, hint: '− 내림 / + 올림', head: '세부 점 (화면의 작은 점을 끌어도 됩니다)' },
      { zs: ['mouth_cl', 'mouth_cr'], k: 'dx', label: '입꼬리 길이', hint: '− 짧게 / + 길게' },
      { zs: ['lip_up'], k: 'dy', label: '윗입술', sign: -1, hint: '− 내림 / + 올림' },
      { zs: ['lip_lo'], k: 'dy', label: '아랫입술', hint: '− 올림 / + 내림' },
    ],
    jaw: [
      { zs: ['chin'], k: 'dy', label: '턱 끝 길이', hint: '− 짧게 / + 길게' },
      { zs: ['chin'], k: 'w', label: '턱 끝 너비', hint: '− 뾰족 / + 넓게' },
      { zs: ['chin'], k: 'dx', label: '턱 끝 좌우' },
      { zs: JAWS, k: 'dx', label: '턱선 너비', hint: '− 갸름 / + 넓게' },
      { zs: JAWS, k: 'dy', label: '턱선 높이', sign: -1 },
    ],
    cheek: [
      { zs: CHEEKS, k: 'dx', label: '볼 너비', hint: '− 갸름 / + 통통' },
      { zs: CHEEKS, k: 'dy', label: '볼 높이', sign: -1 },
    ],
  };
  const FD_T0 = { dx: 0, dy: 0, s: 0, w: 0, h: 0, rot: 0 };
  const FD_ROT_MAX = 25;

  let fdZones = null;         // 서버가 알려 준 부위 영역 (자동 인식 + 직접 맞춘 자리)
  let fdAuto = false;         // 얼굴 자동 인식 성공 여부
  let fdCloseup = false;      // 얼굴이 화면에 꽉 찬 그림이라 여백을 붙여서 찾았는지(자리가 덜 정확함)
  let fdSel = null;           // 화면에서 고른 부위
  let fdGroup = 'eye';
  let fdSide = 'l';
  let fdLink = true;          // 양쪽 같이
  let fdPlace = false;        // 자리 맞추기 (동그라미만 옮김)
  let fdDrag = null;
  let fdLastClick = null;
  let fdUndo = [];       // 실행취소 기록: 체형·얼굴 수치 전체(cfg)를 한 단계씩
  let dfRedo = [];       // 다시 실행 기록 (Ctrl+Shift+Z · Ctrl+Y)
  let fdSliderArmed = true;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function fdFresh(zones) { return { t: {}, zones: zones || {} }; }
  function fdT(name) { return Object.assign({}, FD_T0, (cfg.fd && cfg.fd.t[name]) || null); }
  function fdIsZero(t) {
    return !t || (Math.abs(t.dx) < 1e-5 && Math.abs(t.dy) < 1e-5 && Math.abs(t.s) < 1e-4 && Math.abs(t.w) < 1e-4 && Math.abs(t.h) < 1e-4 && Math.abs(t.rot) < 0.01);
  }
  function fdHasOps() {
    if (!cfg.fd) return false;
    return Object.keys(cfg.fd.t).some(n => !fdIsZero(cfg.fd.t[n]));
  }
  function fdUsable(name) {
    const z = fdZones && fdZones[name];
    return !!z && (!z.guess || !!z.user);
  }
  // 이마(2.7.11): 동그라미 = 이마(위 끝 헤어라인 ~ 아래 끝 눈썹 위). 높이는 헤어라인을 내리고(반지름만큼 = 이마 절반까지) 올림(0.6배까지).
  // facedetail.py 의 FOREHEAD_DOWN · FOREHEAD_UP · FOREHEAD_SIDE 와 같이 맞출 것
  const FH_DOWN = 1.0, FH_UP = 0.6, FH_SIDE = 0.35;
  function fdLim(name, k, val) {
    const z = fdZones && fdZones[name];
    if (!z) return 0;
    if (FD[name].kind === 'iris') return 1.2 * z.rx;       // 눈동자: 반지름의 1.2배까지
    if (name === 'forehead') {
      const r = Math.max(z.rx, z.ry);
      if (k === 'dx') return FH_SIDE * r;
      return (val < 0 ? FH_UP : FH_DOWN) * r;
    }
    return (fdSoft(name) ? 0.7 : 1.0) * Math.max(z.rx, z.ry);
  }
  function fdPutT(name, t) {
    const lim = fdLim(name);
    const dn = Math.hypot(t.dx, t.dy);
    if (name === 'forehead') {
      const z = fdZones && fdZones[name];
      const r = z ? Math.max(z.rx, z.ry) : 0;
      if (r > 0) { t.dx = clamp(t.dx, -FH_SIDE * r, FH_SIDE * r); t.dy = clamp(t.dy, -FH_UP * r, FH_DOWN * r); }
    } else if (lim > 0 && dn > lim) { t.dx *= lim / dn; t.dy *= lim / dn; }
    t.s = clamp(t.s, -0.4, 0.6); t.w = clamp(t.w, -0.4, 0.6); t.h = clamp(t.h, -0.4, 0.6);
    t.rot = clamp(t.rot, -FD_ROT_MAX, FD_ROT_MAX);
    if (fdSoft(name)) { t.s = 0; t.h = 0; t.rot = 0; if (!FD_PINCH.includes(name)) t.w = 0; }
    if (fdIsZero(t)) delete cfg.fd.t[name];
    else cfg.fd.t[name] = t;
  }
  function fdMirrorTo(name) {
    const pair = FD[name].pair;
    if (!pair || !fdLink) return;
    const t = fdT(name);
    // 눈동자는 양쪽이 같은 방향으로(시선), 나머지는 좌우 대칭으로
    const par = FD[name].kind === 'iris';
    fdPutT(pair, { dx: par ? t.dx : -t.dx, dy: t.dy, s: t.s, w: t.w, h: t.h, rot: -t.rot });
  }
  function fdPushUndo() {
    fdUndo.push(JSON.stringify(cfg));
    if (fdUndo.length > 80) fdUndo.shift();
    // 새로 손댄 순간부터는 "다시 실행"할 것이 없다
    dfRedo = [];
    if (window.BRUSH && window.BRUSH.clearRedo) window.BRUSH.clearRedo();
  }
  function dfRestore(json) {
    const keepFill = cfg.fill_mode, keepIris = cfg.iris_fill;
    cfg = Object.assign({}, DEFAULTS, JSON.parse(json), { fill_mode: keepFill, iris_fill: keepIris });
    if (!cfg.fd) cfg.fd = fdFresh({});
    Object.keys(cfg.fd.zones).forEach(n => { if (fdZones) fdZones[n] = Object.assign({}, cfg.fd.zones[n], { user: true }); });
    if (fdZones && Object.keys(fdZones).some(n => fdZones[n].user && !cfg.fd.zones[n])) { fdZones = null; ensureZones(); }
    syncUIFromCfg();
    fdAfterChange('preview');
    if (!hasActiveDeform()) {
      previewUrl = '';
      const ov = $('#deformImg');
      if (ov) ov.removeAttribute('src');
      syncOverlayVisibility();
    }
  }
  function dfUndoStep() {
    if (fdUndo.length) {
      dfRedo.push(JSON.stringify(cfg));
      dfRestore(fdUndo.pop());
    } else if (hasActiveDeform()) {
      const snap = JSON.stringify(cfg);
      resetSliders(true);
      dfRedo.push(snap);
      toast('조절 중이던 변형 슬라이더를 되돌렸어요');
    } else if (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) {
      window.BRUSH.undo();
      refreshBaseFromStudio(true);
    }
  }
  function dfRedoStep() {
    if (dfRedo.length) {
      fdUndo.push(JSON.stringify(cfg));
      dfRestore(dfRedo.pop());
    } else if (!hasActiveDeform() && window.BRUSH && window.BRUSH.canRedo && window.BRUSH.canRedo()) {
      // 캔버스에 반영(굽기)했던 단계를 다시 실행
      window.BRUSH.redo();
      refreshBaseFromStudio(true);
    }
  }
  function fdAfterChange(quality) {
    renderPins();
    syncFdPanel();
    updateButtons();
    syncOverlayVisibility();
    requestPreview(quality || 'preview');
  }
  /* 화면에 그릴 모양. base=true 면 변형을 뺀 원래 자리(자리 맞추기용) */
  /* 부모(눈·입)가 옮겨지고 · 커지고 · 기울어진 만큼: sx, sy(배율) · ph(기울기) · 중심 이동 */
  function fdParentXf(name) {
    const pn = FD[name].parent;
    const z = pn && fdZones && fdZones[pn];
    if (!z) return null;
    const t = fdT(pn);
    return {
      z, t,
      sx: clamp((1 + t.s) * (1 + t.w), 0.6, 1.6),
      sy: clamp((1 + t.s) * (1 + t.h), 0.6, 1.6),
      ph: t.rot * Math.PI / 180,
    };
  }
  function fdGeom(name, base) {
    const z = fdZones && fdZones[name];
    if (!z) return null;
    let cx = z.c[0], cy = z.c[1], rx = z.rx, ry = z.ry, ang = z.ang || 0;
    if (!base && name === 'forehead') {
      // 이마: 헤어라인(위 끝)만 내려오고 눈썹 쪽(아래 끝)은 그대로 → 동그라미가 위에서 눌린 모양
      const t = fdT(name);
      const c = Math.cos(ang), s = Math.sin(ang);
      const half = t.dy / 2;
      cx += t.dx * c - half * s;
      cy += t.dx * s + half * c;
      ry = Math.max(0.2 * ry, ry - half);
    } else if (!base) {
      const t = fdT(name);
      const c = Math.cos(ang), s = Math.sin(ang);
      cx += t.dx * c - t.dy * s;
      cy += t.dx * s + t.dy * c;
      if (FD[name].kind === 'rigid') {
        rx *= clamp((1 + t.s) * (1 + t.w), 0.6, 1.6);
        ry *= clamp((1 + t.s) * (1 + t.h), 0.6, 1.6);
        ang += t.rot * Math.PI / 180;
      }
      const P = fdParentXf(name);
      if (P) {
        // 세부 점은 먼저 움직이고, 그다음 부모가 통째로 움직임 → 화면에서는 부모를 따라간 자리에 그림
        const pa = P.z.ang || 0, pc = Math.cos(pa), ps = Math.sin(pa);
        const ox = cx - P.z.c[0], oy = cy - P.z.c[1];
        let u = (ox * pc + oy * ps) * P.sx, v = (-ox * ps + oy * pc) * P.sy;
        const cr = Math.cos(P.ph), sr = Math.sin(P.ph);
        const u2 = u * cr - v * sr + P.t.dx, v2 = u * sr + v * cr + P.t.dy;
        cx = P.z.c[0] + u2 * pc - v2 * ps;
        cy = P.z.c[1] + u2 * ps + v2 * pc;
        const k = Math.sqrt(P.sx * P.sy);
        rx *= k; ry *= k;
        ang += P.ph;
      }
    }
    return { cx, cy, rx, ry, ang };
  }

  function fdRowZone(row) {
    if (row.zs.length < 2) return row.zs[0];
    return (fdLink || fdSide === 'l') ? row.zs[0] : row.zs[1];
  }
  function fdRowSign(row, name) {
    let sg = row.sign || 1;
    if (row.zs.length === 2 && !row.par) {
      const left = FD[name].side === 'l';
      if (row.k === 'dx') sg *= left ? -1 : 1;      // + = 바깥으로(벌림)
      if (row.k === 'rot') sg *= left ? 1 : -1;     // + = 바깥쪽 끝이 올라감
    }
    return sg;
  }
  function fdRowRange(row) {
    if (row.k === 'rot') return [-FD_ROT_MAX, FD_ROT_MAX, '°'];
    if (row.k === 'dx' || row.k === 'dy') return [-100, 100, ''];
    return [-40, 60, '%'];
  }
  function fdRowGet(row) {
    const name = fdRowZone(row);
    const t = fdT(name);
    const sg = fdRowSign(row, name);
    if (row.k === 'dx' || row.k === 'dy') {
      const lim = fdLim(name, row.k, t[row.k]);
      return lim > 0 ? Math.round(sg * t[row.k] / lim * 100) : 0;
    }
    if (row.k === 'rot') return Math.round(sg * t.rot);
    return Math.round(t[row.k] * 100);
  }
  function fdRowSet(row, v) {
    const name = fdRowZone(row);
    const t = fdT(name);
    const sg = fdRowSign(row, name);
    if (row.k === 'dx' || row.k === 'dy') t[row.k] = sg * (v / 100) * fdLim(name, row.k, sg * v);
    else if (row.k === 'rot') t.rot = sg * v;
    else t[row.k] = v / 100;
    fdPutT(name, t);
    if (row.zs.length === 2) fdMirrorTo(name);
  }
  function fdValText(row, v) {
    const unit = fdRowRange(row)[2];
    return (v > 0 ? '+' : '') + v + unit;
  }

  function buildFdPanel() {
    const box = $('#dfFdRows');
    if (!box) return;
    const rows = FD_GROUPS[fdGroup] || [];
    $$('#dfFdGroupSeg button').forEach(b => b.classList.toggle('active', b.dataset.g === fdGroup));
    const paired = rows.some(r => r.zs.length === 2);
    if ($('#dfFdPairBox')) $('#dfFdPairBox').classList.toggle('hidden', !paired);
    if ($('#dfFdLink')) $('#dfFdLink').checked = fdLink;
    if ($('#dfFdSideSeg')) $('#dfFdSideSeg').classList.toggle('hidden', fdLink);
    $$('#dfFdSideSeg button').forEach(b => b.classList.toggle('active', b.dataset.s === fdSide));
    box.innerHTML = rows.map((row, i) => {
      const [mn, mx] = fdRowRange(row);
      const hint = row.hint ? ` <span class="tiny">(${row.hint})</span>` : '';
      const head = row.head ? `<div class="tiny mt-6">${row.head}</div>` : '';
      return head + `<div class="sl-row"><div class="sl-head"><span>${row.label}${hint}</span><span class="sl-val" data-fdv="${i}">0</span></div>` +
        `<input type="range" data-fdi="${i}" min="${mn}" max="${mx}" step="1" value="0"></div>`;
    }).join('');
    box.querySelectorAll('input[type="range"]').forEach(el => {
      const row = rows[parseInt(el.dataset.fdi, 10)];
      const apply = (v, quality) => {
        if (!fdUsable(fdRowZone(row))) return;
        if (fdSliderArmed) { fdPushUndo(); fdSliderArmed = false; }
        fdRowSet(row, v);
        const name = fdRowZone(row);
        if (!fdSel || FD[fdSel].g !== fdGroup) fdSel = name;
        renderPins();
        syncFdPanel(el);
        updateButtons();
        syncOverlayVisibility();
        requestPreview(quality);
      };
      el.oninput = () => apply(parseFloat(el.value) || 0, 'fast');
      el.onchange = () => { apply(parseFloat(el.value) || 0, 'preview'); fdSliderArmed = true; };
      el.ondblclick = () => { fdSliderArmed = true; apply(0, 'preview'); fdSliderArmed = true; };
    });
    syncFdPanel();
  }

  /* 슬라이더 값만 다시 맞춤 (끌고 있는 슬라이더는 건드리지 않음) */
  function syncFdPanel(skipEl) {
    const box = $('#dfFdRows');
    if (!box) return;
    const rows = FD_GROUPS[fdGroup] || [];
    box.querySelectorAll('input[type="range"]').forEach(el => {
      const i = parseInt(el.dataset.fdi, 10);
      const row = rows[i];
      if (!row) return;
      const ok = fdUsable(fdRowZone(row));
      el.disabled = !ok;
      const v = el === skipEl ? (parseFloat(el.value) || 0) : fdRowGet(row);
      if (el !== skipEl) {
        el.value = v;
        if (window.syncRangeFill) window.syncRangeFill(el);
      }
      const vEl = box.querySelector(`[data-fdv="${i}"]`);
      if (vEl && !vEl.querySelector('input')) vEl.textContent = fdValText(row, v);
    });
    const groupDirty = rows.some(r => r.zs.some(n => !fdIsZero(cfg.fd.t[n])));
    if ($('#btnDfFdResetPart')) $('#btnDfFdResetPart').disabled = !groupDirty;
    if ($('#btnDfFdResetAll')) $('#btnDfFdResetAll').disabled = !fdHasOps();
    if ($('#btnDfFdGo')) {
      $('#btnDfFdGo').classList.toggle('btn-pin-on', pinMode === 'face');
      $('#btnDfFdGo').textContent = pinMode === 'face' ? '직접 만지기 끝내기' : '화면에서 직접 만지기';
    }
    const irisBox = $('#dfFdIrisBox');
    if (irisBox) {
      irisBox.classList.toggle('hidden', fdGroup !== 'eye');
      if ($('#dfIrisFill')) $('#dfIrisFill').value = cfg.iris_fill === 'none' ? 'none' : 'auto';
      const note = $('#dfIrisNote');
      if (note) {
        const lost = PUPILS.filter(n => fdZones && fdZones[n] && !fdUsable(n));
        const sideTxt = a => (a.length === 2 ? '양쪽' : (FD[a[0]].side === 'l' ? '그림 왼쪽' : '그림 오른쪽'));
        if (fdZones && fdAuto && lost.length) {
          note.textContent = `${sideTxt(lost)} 눈동자를 자동으로 찾지 못했습니다. [화면에서 직접 만지기] → 위쪽 [자리 맞추기]를 켜고 '눈동자' 동그라미를 눈동자에 딱 맞게 올려 주세요.`;
        } else if (fdMiss.length) {
          note.textContent = `${sideTxt(fdMiss)} 눈동자를 오려 내지 못해 옮기지 않았습니다. [자리 맞추기]로 '눈동자' 동그라미를 눈동자에 딱 맞게 맞춰 주세요.`;
        } else if (cfg.iris_fill === 'none') {
          note.textContent = '원래 눈동자가 그대로 남습니다. [캔버스에 반영] 후 위쪽 [브러쉬] 탭에서 흰자를 직접 칠해 주세요.';
        } else {
          note.textContent = '눈동자만 오려서 옮기고, 있던 자리는 흰자로 메웁니다. 메운 자리가 어색하면 [메우지 않음]으로 바꿔 직접 칠해 주세요.';
        }
      }
    }
    const hint = $('#dfFdHint');
    if (hint) {
      if (fdZones && !fdAuto && !Object.keys(cfg.fd.zones).length) {
        hint.textContent = '이 그림은 얼굴을 자동으로 찾지 못했습니다. [화면에서 직접 만지기] → 위쪽 [자리 맞추기]를 켜고 동그라미를 눈 · 코 · 입 위에 올린 뒤 만져 주세요.';
      } else if (pinMode === 'face' && fdPlace) {
        hint.textContent = fdGroup === 'forehead'
          ? '자리 맞추기: 이마 동그라미의 위 끝을 헤어라인에, 아래 끝을 눈썹 바로 위에 맞춥니다(가운데 점을 끌어 옮기고, 옆의 점으로 크기). 그림은 바뀌지 않습니다.'
          : '자리 맞추기: 동그라미를 끌어 부위 위에 올리고, 둘레의 점으로 크기를 맞춥니다. 그림은 바뀌지 않습니다.';
      } else if (fdGroup === 'forehead') {
        hint.textContent = (fdCloseup ? '얼굴이 화면에 꽉 찬 그림이라 자리가 조금 어긋날 수 있습니다. ' : '') +
          '이마 동그라미의 위 끝이 헤어라인, 아래 끝이 눈썹 바로 위입니다. 이마 높이를 줄이면 헤어라인이 내려오고 눈썹 아래는 그대로입니다. 동그라미가 이마와 안 맞으면 [화면에서 직접 만지기] → [자리 맞추기]로 맞춰 주세요.';
      } else {
        hint.textContent = '부위를 끌면 옮겨지고, 둘레의 점을 끌면 크기 · 가로 · 세로 · 기울기가 바뀝니다. 눈 · 입 안의 작은 점은 그 점만 따로 끌 수 있고, 눈동자 동그라미를 끌면 시선이 바뀝니다. 더블클릭하면 그 부위만 되돌립니다.';
      }
    }
    if ($('#btnDfFdPlace')) {
      $('#btnDfFdPlace').classList.toggle('hidden', pinMode !== 'face');
      $('#btnDfFdPlace').classList.toggle('btn-pin-on', fdPlace);
    }
    if ($('#btnDfFdPlaceReset')) {
      $('#btnDfFdPlaceReset').classList.toggle('hidden', pinMode !== 'face' || !Object.keys(cfg.fd.zones).length);
    }
  }

  function fdSelect(name) {
    fdSel = name;
    if (name && FD[name]) {
      const g = FD[name].g;
      if (FD[name].side) fdSide = FD[name].side;
      if (g !== fdGroup) { fdGroup = g; buildFdPanel(); }
      else if (!fdLink) buildFdPanel();
    }
  }

  function renderFace(layer) {
    if (!fdZones || !natW || !natH) return;
    const aspH = natH / natW;
    const lw = Math.max(1, layer.clientWidth);
    const K = 1000;
    const u = K / (lw * Math.max(scale, 0.05));      // 화면 1px 이 viewBox 에서 차지하는 길이 (확대해도 손잡이 크기는 그대로)
    const f = v => (Math.round(v * 100) / 100);
    let html = `<svg class="fd-svg" style="--k:${f(1 / Math.max(scale, 0.05))}" viewBox="0 0 ${K} ${f(K * aspH)}" preserveAspectRatio="none">`;
    FD_ORDER.forEach(name => {
      const g = fdGeom(name, fdPlace);
      if (!g) return;
      const P = FD[name];
      const z = fdZones[name];
      const isSub = fdSmall(name);
      const isIris = P.kind === 'iris';
      // 세부 점 · 눈동자는 그 부위(눈 · 입) 탭을 보고 있을 때만 띄움 (화면이 점으로 뒤덮이지 않게)
      if (isSub && P.g !== fdGroup) return;
      const sel = fdSel === name;
      const pairSel = !sel && fdLink && !fdPlace && fdSel && FD[fdSel].pair === name;
      const isFh = name === 'forehead';
      const cls = ['fz', isIris ? 'soft sub iris' : (isSub ? 'soft sub' : P.kind), sel ? 'sel' : '', pairSel ? 'pair' : '', (z.guess && !z.user) ? 'guess' : '', !fdIsZero(cfg.fd.t[name]) ? 'on' : '', (isFh && fdGroup === 'forehead') ? 'show' : ''].join(' ');
      const deg = g.ang * 180 / Math.PI;
      const rx = g.rx * K, ry = g.ry * K;
      const side = P.side ? (P.side === 'l' ? ' (왼쪽)' : ' (오른쪽)') : '';
      html += `<g class="${cls}" data-z="${name}" transform="translate(${f(g.cx * K)} ${f(g.cy * K)}) rotate(${f(deg)})">`;
      const hr = f(5 * u);
      if (P.kind === 'rigid') {
        html += `<ellipse class="fz-hit" data-h="body" rx="${f(rx)}" ry="${f(ry)}"/>` +
          `<ellipse class="fz-sh" rx="${f(rx)}" ry="${f(ry)}"/><ellipse class="fz-line" rx="${f(rx)}" ry="${f(ry)}"/>`;
        if (sel) {
          const st = 20 * u;
          html += `<line class="fz-stalk" x1="0" y1="${f(-ry)}" x2="0" y2="${f(-ry - st)}"/>` +
            `<circle class="fz-h rot" data-h="rot" cx="0" cy="${f(-ry - st)}" r="${hr}"><title>기울이기</title></circle>` +
            `<circle class="fz-h" data-h="w" cx="${f(rx)}" cy="0" r="${hr}"><title>가로</title></circle>` +
            `<circle class="fz-h" data-h="h" cx="0" cy="${f(ry)}" r="${hr}"><title>세로</title></circle>` +
            `<circle class="fz-h" data-h="s" cx="${f(rx * 0.7071)}" cy="${f(ry * 0.7071)}" r="${hr}"><title>크기</title></circle>`;
        }
      } else if (isFh) {
        // 이마: 동그라미 위 끝 = 헤어라인, 아래 끝 = 눈썹 위. 손잡이 점은 헤어라인에(끌면 헤어라인이 따라옴). 자리 맞추기 때는 가운데
        const hy = fdPlace ? 0 : -ry;
        html += `<ellipse class="fz-ring-sh" rx="${f(rx)}" ry="${f(ry)}"/><ellipse class="fz-ring" rx="${f(rx)}" ry="${f(ry)}"/>` +
          `<circle class="fz-hit" data-h="body" cx="0" cy="${f(hy)}" r="${f(Math.max(rx * 0.3, 12 * u))}"/>` +
          `<circle class="fz-dot" cx="0" cy="${f(hy)}" r="${f(5.5 * u)}"/>`;
        if (sel && fdPlace) html += `<circle class="fz-h" data-h="s" cx="${f(rx)}" cy="0" r="${hr}"><title>범위</title></circle>`;
      } else {
        html += `<circle class="fz-ring-sh" r="${f(rx)}"/><circle class="fz-ring" r="${f(rx)}"/>` +
          `<circle class="fz-hit" data-h="body" r="${f(isIris ? Math.max(rx * 0.85, 8 * u) : (isSub ? 8 * u : Math.max(rx * 0.4, 11 * u)))}"/>` +
          `<circle class="fz-dot" r="${f((isSub ? 4 : 5.5) * u)}"/>`;
        if (sel && fdPlace) html += `<circle class="fz-h" data-h="s" cx="${f(rx)}" cy="0" r="${hr}"><title>범위</title></circle>`;
      }
      const ly = (P.kind === 'rigid' ? ry : 9 * u) + (sel && P.kind === 'rigid' ? 25 : 16) * u + (isFh && !fdPlace ? -ry : 0);
      html += `<text class="fz-lbl" transform="rotate(${f(-deg)})" x="0" y="${f(ly)}" font-size="${f(11 * u)}" stroke-width="${f(3 * u)}">${P.label}${side}</text>`;
      html += '</g>';
    });
    html += '</svg>';
    layer.innerHTML = html;
  }

  function fdPointerDown(e, layer) {
    const zEl = e.target.closest ? e.target.closest('.fz') : null;
    if (!zEl || !fdZones) return false;
    e.preventDefault();
    e.stopPropagation();
    const name = zEl.dataset.z;
    const hEl = e.target.closest('[data-h]');
    const h = hEl ? hEl.dataset.h : 'body';
    const z = fdZones[name];
    fdSelect(name);
    if (!fdPlace && z.guess && !z.user) {
      renderPins();
      toast(FD[name].kind === 'iris' && fdAuto
        ? '눈동자를 자동으로 못 찾았어요. 위쪽 [자리 맞추기]를 켜고 이 동그라미를 눈동자에 딱 맞게 올려 주세요'
        : '얼굴을 자동으로 못 찾은 그림이에요. 위쪽 [자리 맞추기]를 켜고 동그라미를 부위 위에 먼저 올려 주세요');
      return true;
    }
    const g0 = fdGeom(name, fdPlace);
    const p0 = clientToNorm(e);
    fdDrag = {
      name, h, p0, moved: false, t0: fdT(name),
      z0: { c: z.c.slice(), rx: z.rx, ry: z.ry, ang: z.ang || 0 },
      g0, rel0: [p0[0] - g0.cx, p0[1] - g0.cy],
      kids: fdPlace ? Object.keys(FD).filter(n => FD[n].parent === name && fdZones[n] && !cfg.fd.zones[n])
        .map(n => ({ name: n, z: Object.assign({}, fdZones[n], { c: fdZones[n].c.slice() }) })) : null,
    };
    try { layer.setPointerCapture(e.pointerId); } catch (_) {}
    renderPins();
    syncFdPanel();
    return true;
  }

  function fdPointerMove(e, layer) {
    const d = fdDrag;
    if (!d) return;
    const p = clientToNorm(e);
    const dxn = p[0] - d.p0[0], dyn = p[1] - d.p0[1];
    if (!d.moved) {
      if (Math.hypot(dxn, dyn) * Math.max(1, layer.clientWidth) * scale < 2.5) return;
      d.moved = true;
      fdPushUndo();
    }
    const rel = [p[0] - d.g0.cx, p[1] - d.g0.cy];
    const ca = Math.cos(d.g0.ang), sa = Math.sin(d.g0.ang);
    const lu = rel[0] * ca + rel[1] * sa, lv = -rel[0] * sa + rel[1] * ca;
    const ratio = Math.hypot(rel[0], rel[1]) / Math.max(1e-6, Math.hypot(d.rel0[0], d.rel0[1]));
    let da = Math.atan2(rel[1], rel[0]) - Math.atan2(d.rel0[1], d.rel0[0]);
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    if (fdPlace) {
      const z = { c: d.z0.c.slice(), rx: d.z0.rx, ry: d.z0.ry, ang: d.z0.ang };
      const soft = fdSoft(d.name);
      if (d.h === 'body') z.c = [d.z0.c[0] + dxn, d.z0.c[1] + dyn];
      else if (d.h === 'w') z.rx = clamp(Math.abs(lu), 0.006, 0.45);
      else if (d.h === 'h') z.ry = clamp(Math.abs(lv), 0.006, 0.45);
      else if (d.h === 's') { z.rx = clamp(d.z0.rx * ratio, 0.006, 0.45); z.ry = clamp(d.z0.ry * ratio, 0.006, 0.45); }
      else if (d.h === 'rot') z.ang = d.z0.ang + da;
      if (soft) z.ry = z.rx;
      cfg.fd.zones[d.name] = z;
      fdZones[d.name] = Object.assign({}, z, { user: true });
      // 눈·입 자리를 옮기면, 따로 맞춘 적 없는 세부 점도 같이 따라감
      if (d.h === 'body' && d.kids) {
        d.kids.forEach(k => { fdZones[k.name] = Object.assign({}, k.z, { c: [k.z.c[0] + dxn, k.z.c[1] + dyn] }); });
      }
      renderPins();
      syncFdPanel();
      return;
    }
    const t = Object.assign({}, d.t0);
    const c0 = Math.cos(d.z0.ang), s0 = Math.sin(d.z0.ang);
    if (d.h === 'body') {
      let mu = dxn * c0 + dyn * s0, mv = -dxn * s0 + dyn * c0;
      const P = fdParentXf(d.name);
      if (P) {
        // 부모(눈·입)가 커지거나 기울어져 있으면, 화면에서 끈 만큼 보이게 거꾸로 환산
        const cr = Math.cos(P.ph), sr = Math.sin(P.ph);
        const ru = mu * cr + mv * sr, rv = -mu * sr + mv * cr;
        mu = ru / P.sx; mv = rv / P.sy;
      }
      t.dx = d.t0.dx + mu;
      t.dy = d.t0.dy + mv;
      if (d.name === 'forehead') t.dx = d.t0.dx;   // 이마 손잡이는 헤어라인을 위아래로만(좌우는 슬라이더로). 얼굴이 기운 그림에서 같이 밀리지 않게
    } else if (d.h === 'w') {
      t.w = Math.abs(lu) / Math.max(1e-6, d.z0.rx) / (1 + t.s) - 1;
    } else if (d.h === 'h') {
      t.h = Math.abs(lv) / Math.max(1e-6, d.z0.ry) / (1 + t.s) - 1;
    } else if (d.h === 's') {
      t.s = (1 + d.t0.s) * ratio - 1;
    } else if (d.h === 'rot') {
      t.rot = d.t0.rot + da * 180 / Math.PI;
    }
    fdPutT(d.name, t);
    fdMirrorTo(d.name);
    renderPins();
    syncFdPanel();
    updateButtons();
    syncOverlayVisibility();
    requestPreview('fast');
  }

  function fdPointerUp() {
    const d = fdDrag;
    if (!d) return;
    fdDrag = null;
    if (d.moved) {
      fdLastClick = null;
      if (fdPlace) { fdZones = Object.assign({}, fdZones); requestPreview('preview', false, false, true); }
      else requestPreview('preview');
      syncFdPanel();
      return;
    }
    // 제자리 클릭 두 번 = 그 부위만 되돌리기
    const now = Date.now();
    if (fdLastClick && fdLastClick.name === d.name && now - fdLastClick.at < 420) {
      fdLastClick = null;
      if (fdPlace) {
        if (cfg.fd.zones[d.name]) { fdPushUndo(); delete cfg.fd.zones[d.name]; fdZones = null; ensureZones(); }
      } else if (!fdIsZero(cfg.fd.t[d.name])) {
        fdPushUndo();
        delete cfg.fd.t[d.name];
        if (fdLink && FD[d.name].pair) delete cfg.fd.t[FD[d.name].pair];
        fdAfterChange('preview');
      }
    } else {
      fdLastClick = { name: d.name, at: now };
    }
  }

  function ensureZones() {
    if (!curPath || fdZones) return;
    requestPreview('preview', false, false, true);
  }

  function setFdPlace(on) {
    fdPlace = !!on && pinMode === 'face';
    const layer = $('#deformPinLayer');
    if (layer) layer.classList.toggle('fd-place', fdPlace);
    renderPins();
    syncFdPanel();
    syncOverlayVisibility();
    if (!fdPlace && fdHasOps()) requestPreview('preview');
  }

  function bindFace() {
    $$('#dfFdGroupSeg button').forEach(b => {
      b.onclick = () => {
        fdGroup = b.dataset.g;
        if (fdSel && FD[fdSel].g !== fdGroup) fdSel = null;
        buildFdPanel();
        renderPins();
        ensureZones();
      };
    });
    if ($('#dfFdLink')) {
      $('#dfFdLink').onchange = e => { fdLink = !!e.target.checked; buildFdPanel(); renderPins(); };
    }
    $$('#dfFdSideSeg button').forEach(b => {
      b.onclick = () => {
        fdSide = b.dataset.s;
        const rows = FD_GROUPS[fdGroup] || [];
        const pr = rows.find(r => r.zs.length === 2);
        if (pr) fdSel = fdSide === 'l' ? pr.zs[0] : pr.zs[1];
        buildFdPanel();
        renderPins();
      };
    });
    if ($('#btnDfFdGo')) $('#btnDfFdGo').onclick = () => setPinMode(pinMode === 'face' ? 'none' : 'face');
    if ($('#btnDfFdPlace')) $('#btnDfFdPlace').onclick = () => setFdPlace(!fdPlace);
    if ($('#btnDfFdPlaceReset')) {
      $('#btnDfFdPlaceReset').onclick = () => {
        fdPushUndo();
        cfg.fd.zones = {};
        fdZones = null;
        ensureZones();
        syncFdPanel();
        toast('부위 자리를 자동 인식으로 되돌렸어요');
      };
    }
    if ($('#btnDfFdResetPart')) {
      $('#btnDfFdResetPart').onclick = () => {
        fdPushUndo();
        (FD_GROUPS[fdGroup] || []).forEach(r => r.zs.forEach(n => { delete cfg.fd.t[n]; }));
        fdAfterChange('preview');
      };
    }
    if ($('#btnDfFdResetAll')) {
      $('#btnDfFdResetAll').onclick = () => {
        fdPushUndo();
        cfg.fd.t = {};
        fdAfterChange('preview');
      };
    }
    buildFdPanel();
  }

  function syncOverlayVisibility() {
    const ov = $('#deformImg');
    if (!ov) return;
    // 자리 맞추기 중에는 원본을 보여 줌 (동그라미를 원래 부위 위에 올려야 하니까)
    const showOv = !holdOrig && !!previewUrl && hasActiveDeform() && !(pinMode === 'face' && fdPlace);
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

    if (layer) {
      layer.onpointerdown = e => {
        if (e.button !== 0 || pinMode === 'none') return;
        if (pinMode === 'face') {
          if (!window.__spaceGrab) fdPointerDown(e, layer);
          return;
        }
        const dot = e.target.closest('.pin-dot');
        if (dot) {
          e.preventDefault();
          e.stopPropagation();
          pinDrag = { kind: dot.dataset.kind, idx: parseInt(dot.dataset.idx || '0', 10), dot };
          fdPushUndo();
          layer.setPointerCapture(e.pointerId);
          return;
        }
        if (pinMode === 'head' || pinMode === 'crown') {
          e.preventDefault();
          e.stopPropagation();
          fdPushUndo();
          if (pinMode === 'head') cfg.head_c = clientToNorm(e);
          else cfg.head_top_c = clientToNorm(e);
          syncUIFromCfg();
          requestPreview('preview');
        }
      };
      layer.onpointermove = e => {
        if (fdDrag) { fdPointerMove(e, layer); return; }
        if (!pinDrag) return;
        const pt = clientToNorm(e);
        if (pinDrag.kind === 'head') {
          cfg.head_c = pt;
        } else if (pinDrag.kind === 'crown') {
          cfg.head_top_c = pt;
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
        if (fdDrag) { fdPointerUp(); return; }
        if (!pinDrag) return;
        pinDrag = null;
        syncUIFromCfg();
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
      if (!curPath || e.target.closest('.zoom-bar, .pin-dot') || (e.target.closest('.fz') && !window.__spaceGrab && e.button === 0)) return;
      if ((window.__spaceGrab && e.button === 0) || e.button === 1 || e.button === 2 || (e.button === 0 && pinMode !== 'head' && pinMode !== 'crown' && !zoomIsFit(scale))) {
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
    if (pinMode === 'face' && !fdDrag && scale !== _fdDrawnScale) { _fdDrawnScale = scale; renderPins(); }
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
    const keepFill = cfg.fill_mode, keepIris = cfg.iris_fill;
    const keepZones = (cfg.fd && cfg.fd.zones) || {};      // 직접 맞춘 부위 자리는 수치를 되돌려도 남김
    cfg = Object.assign({}, DEFAULTS, { fill_mode: keepFill, iris_fill: keepIris, fd: fdFresh(keepZones) });
    fdUndo = [];
    dfRedo = [];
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
    const prevBase = baseUrl;
    if (window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty()) {
      baseUrl = window.BRUSH.getDataUrl();
    } else {
      baseUrl = await api('raw_url', curPath, 1600);
    }
    if (baseUrl !== prevBase) fdZones = null;                // 그림이 바뀌었으면 부위 자리도 다시 찾음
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
    if (active) ensureZones();
  }

  async function loadImage(path, keepTransform = false) {
    curPath = path;
    _reqToken++;
    autoHeadC = null;
    autoCrown = null;
    autoSh = null;
    shUnsure = false;
    holdOrig = false;
    natW = 0; natH = 0;
    if (cfg.fd) cfg.fd.zones = {};
    fdZones = null; fdAuto = false; fdCloseup = false; fdSel = null; fdDrag = null;
    crownSkipped = false; crownLimited = false; fdMiss = [];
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

  async function requestPreview(quality = 'preview', previewNaiBg = false, wantPins = false, wantZones = false) {
    if (!curPath) return;
    if (!hasActiveDeform() && !wantPins && !wantZones) {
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
      if (wantZones) _queuedZones = true;
      return;
    }

    _busy = true;
    const tok = ++_reqToken;
    const findingFace = wantZones && !fdZones && pinMode === 'face';
    const showSpin = previewNaiBg || findingFace || (quality === 'preview' && !autoHeadC && (cfg.head_amt > 0.001 || !!cfg.head_top_c || cfg.widen_amt > 0.001 || cfg.erase));
    if (showSpin) {
      $('#naiSpinTxt').textContent = previewNaiBg ? 'NAI 빈 배경 인페인팅 미리보기 중…' : (findingFace ? '얼굴 부위 찾는 중…' : '얼굴 · 캐릭터 영역 분석 중…');
      $('#naiSpin').classList.add('show');
    }

    try {
      const brushDirty = !!(window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(curPath) && window.BRUSH.isDirty());
      const sendCfg = Object.assign({}, cfg, {
        nai_model: ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-4-5-full',
        preview_nai_bg: !!previewNaiBg,
        want_pins: !!wantPins || pinMode === 'head' || pinMode === 'sh' || pinMode === 'crown',
      });
      const r = await api('studio_deform_run', curPath, sendCfg, quality, brushDirty ? window.BRUSH.getDataUrl() : null);
      if (r && r.ok && r.fd_zones && !fdDrag) {
        // 부위 자리: 직접 맞춘 것은 화면 쪽 값이 항상 최신
        const zs = Object.assign({}, r.fd_zones);
        Object.keys(cfg.fd.zones).forEach(n => { zs[n] = Object.assign({}, cfg.fd.zones[n], { user: true }); });
        fdZones = zs;
        fdAuto = !!r.fd_auto;
        fdCloseup = !!r.fd_closeup;
        syncFdPanel();
      }
      if (tok !== _reqToken && !wantPins && !wantZones) return;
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
      if (r.head_top_c) autoCrown = r.head_top_c;
      {
        const miss = Array.isArray(r.fd_miss) ? r.fd_miss.filter(n => FD[n]) : [];
        const changed = miss.join() !== fdMiss.join() || crownSkipped !== !!r.crown_skipped || crownLimited !== !!r.crown_limited;
        if (miss.length && miss.join() !== fdMiss.join()) toast('눈동자를 오려 내지 못해 옮기지 않았어요. [자리 맞추기]로 눈동자 동그라미를 맞춰 주세요');
        fdMiss = miss;
        crownSkipped = !!r.crown_skipped;
        crownLimited = !!r.crown_limited;
        if (changed) { syncCrownNote(); syncFdPanel(); }
      }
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
      if (_queuedQuality || _queuedZones) {
        const nxt = _queuedQuality || 'preview';
        const wz = _queuedZones;
        _queuedQuality = null;
        _queuedZones = false;
        requestPreview(nxt, false, false, wz);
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
    const needsFill = cfg.fill_mode !== 'none' && (cfg.head_amt > 0.001 || cfg.widen_amt > 0.001 || cfg.widen_l > 0.001 || cfg.widen_r > 0.001 || cfg.neck_amt > 0.001 || cfg.erase);
    $('#naiSpinTxt').textContent = !needsFill
      ? '원본 해상도에 체형·얼굴 변형 적용 중…'
      : (cfg.fill_mode === 'nai'
        ? '원본 해상도 체형 변형 + NAI 빈 배경 메우기 중…'
        : '원본 해상도에 체형·얼굴 변형 및 AI 배경 메우기 적용 중…');
    $('#naiSpin').classList.add('show');
    try {
      const r = await api('studio_deform_run', curPath, sendCfg, 'bake', brushDirty ? window.BRUSH.getDataUrl() : null);
      if (!r || !r.ok) {
        toast((r && r.why) || '체형·얼굴 변형 적용 실패', 'bad');
        return false;
      }
      await window.BRUSH.applyExternalImageUrl(r.url, notify ? '체형·얼굴 변형을 캔버스에 반영했어요 (Ctrl+Z로 취소 가능)' : '');
      // 직접 맞춘 부위 자리는 방금 옮긴 만큼 따라가게 해서 이어서 만질 수 있게
      const nextZones = {};
      Object.keys(cfg.fd.zones).forEach(n => {
        const g = fdGeom(n, false);
        nextZones[n] = g ? { c: [g.cx, g.cy], rx: g.rx, ry: g.ry, ang: g.ang } : cfg.fd.zones[n];
      });
      cfg.fd.zones = nextZones;
      fdZones = null;
      resetSliders(false);
      baseUrl = window.BRUSH.getDataUrl();
      if ($('#deformBaseImg')) $('#deformBaseImg').src = baseUrl;
      if ($('#deformImg')) { $('#deformImg').removeAttribute('src'); $('#deformImg').classList.add('hidden'); }
      updateButtons();
      if (active) ensureZones();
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
    if (active) ensureZones();
  }

  function onKeyDown(e) {
    if (!active) return false;
    if (e.code === 'KeyP' || e.code === 'Backslash') { e.preventDefault(); setHoldOrig(true); return true; }
    if (e.code === 'Escape' && pinMode === 'face') {
      if (fdPlace) { setFdPlace(false); return true; }
      if (fdSel) { fdSel = null; renderPins(); return true; }
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) dfRedoStep(); else dfUndoStep();
      return true;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); dfRedoStep(); return true; }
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
