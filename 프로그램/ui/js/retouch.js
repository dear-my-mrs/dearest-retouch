/* ③ 보정 — 프리셋·색감·코 광택·배경 흐림·캐릭터 색 + 접히는 고급 변형
 * 수정된 버그:
 * - 프리셋 15연발 썸네일 IPC 폭풍 완전 제거 (즉시 스와치 칩)
 * - 슬라이더 디바운스(90ms) + HTTP 이미지 스트리밍
 * - '바뀐 곳' 눌러도 화면 모드(분할/나란히)와 탭이 절대 깨지지 않음
 * - 프리셋 초기화 시 색감(params)과 fx 둘 다 정확히 초기화
 * - 출력 요약(2배 확대 · 저장 방식)을 처리하기 버튼 바로 위에 상시 표시
 */
window.RETOUCH = (() => {
  let presets = {}, userPresets = {}, presetFx = {};
  let curPreset = '블루 뉴트럴';
  let params = {};
  let fx = {
    nose: true, nose_amt: 1, nose_sens: 1.1,
    bg: true, bg_blur: 0.3, bg_desat: 0.25,
    head: false, head_amt: 0.05, head_top: 0.05, head_range: 1.8, head_fill: true,
    widen: false, widen_amt: 0.07, widen_split: false, widen_l: 0.07, widen_r: 0.07,
    bg_fill_mode: 'lama',
    neck: false, neck_amt: 0.2,
    faceshape: false, face_w: 0, face_jaw: 0, face_gap: 0, face_eye: 0, face_mid: 0,
    erase: false, show_mask: false,
  };
  let colors = {};
  let curChar = null;
  let opts = { upscale: true, skip_w: 2000, skip_done: false, mode: 'new', out_dir: null, version: '1.0.0' };
  let viewMode = 'split';
  let zoomer = null;
  let natW = 0, natH = 0;
  let prevTimer = null;
  let refineTimer = null;
  let reqSeq = 0;
  let pinMode = null;       // null | 'head' | 'shoulder' | 'eye_brush'
  let eyeBrushPct = 0.8;    // 이미지 가로 기준 반지름 %
  let eyeBrushTool = 'paint'; // 'paint' | 'erase'
  let eyeBrushShowMask = true;
  let eyeBrushPainting = false;
  let eyeBrushStrokes = []; // 현재 장의 브러쉬 획 배열
  let eyeBrushRedo = [];    // 취소한 획 (다시 실행용)
  let eyeBrushRedoPath = '';
  let lastCursorPos = null;
  let curPer = {};
  let autoHeadC = null;     // [nx, ny] (이미지 너비 기준)
  let autoSh = null;        // [[lx, ly], [rx, ry]]
  let shUnsure = false;

  const SWATCHES = {
    '보정 없음': '#b0b3b8', '싱그러운 캠퍼스': '#38bdf8',
    '블루 뉴트럴': '#6c8ebf', '옐로 뉴트럴': '#d6b656', '핑크 뉴트럴': '#d5a6bd', '그린 뉴트럴': '#4ade80',
    '그린 네온 필름': '#10b981', '라벤더 소프트': '#9486ff',
    '맑은 블루': '#60a5fa', '로즈 퍼플 비네팅': '#c084fc', '흐린 라벤더': '#a78bfa',
    '코발트 하이콘': '#3b82f6', '저채도 블루그레이': '#64748b',
  };
  const presetLabel = name => (name === '보정 없음' ? '적용 없음' : name);

  /* CIE Lab(L, a, b) -> CSS RGB (코어 보정 엔진과 100% 동일한 색상각 미리보기) */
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
    ['mix', '전체 보정 강도', 0, 1, 0.05],
  ];

  function init(st) {
    presets = st.presets || {};
    userPresets = st.user_presets || {};
    presetFx = st.preset_fx || {};
    colors = JSON.parse(JSON.stringify(st.colors || {}));

    const last = st.last || {};
    curPreset = last.preset || '블루 뉴트럴';
    params = Object.assign({}, presets[curPreset] || userPresets[curPreset] || presets['블루 뉴트럴'], last.params || {});
    if (last.fx) Object.assign(fx, last.fx);
    fx.show_mask = false;
    if (last.opts) {
      opts.upscale = last.opts.upscale !== false;
      opts.skip_w = last.opts.skip_w ?? 2000;
      opts.skip_done = !!last.opts.skip_done;
      opts.mode = last.opts.mode || 'new';
      opts.out_dir = last.opts.out_dir || null;
      opts.version = last.opts.version || '1.0.0';
    }
    viewMode = last.view || 'split';

    zoomer = new CompareZoomer({
      wrap: $('#rtViewSplit'),
      inner: $('#rtInner'),
      divider: $('#rtDivider'),
      clip: $('#rtBeforeClip'),
      pctEl: $('#rtZPct'),
    });
    const origZoomApply = zoomer.apply.bind(zoomer);
    zoomer.apply = () => {
      origZoomApply();
      const tr = `translate(${zoomer.tx}px, ${zoomer.ty}px) scale(${zoomer.scale})`;
      if ($('#rtSideBefore')) $('#rtSideBefore').style.transform = tr;
      if ($('#rtSideAfter')) $('#rtSideAfter').style.transform = tr;
    };
    if ($('#rtViewSide')) {
      $('#rtViewSide').addEventListener('wheel', e => {
        e.preventDefault();
        const f = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        const pane = e.target.closest('.side-pane') || $('#rtViewSide');
        const r = pane.getBoundingClientRect();
        const mx = e.clientX - (r.left + r.width * 0.5);
        const my = e.clientY - (r.top + r.height * 0.5);
        const v = zoomStep(zoomer, zoomer.scale * f, mx, my);
        zoomer.scale = v.scale; zoomer.tx = v.tx; zoomer.ty = v.ty;
        zoomer.apply();
      }, { passive: false });
      let sideDrag = null;
      $('#rtViewSide').addEventListener('pointerdown', e => {
        if ((window.__spaceGrab && e.button === 0) || e.button === 1 || (e.button === 0 && !zoomIsFit(zoomer.scale))) {
          e.preventDefault();
          sideDrag = { x: e.clientX, y: e.clientY, tx: zoomer.tx, ty: zoomer.ty };
          document.body.classList.add('space-grabbing');
          $('#rtViewSide').setPointerCapture(e.pointerId);
        }
      });
      $('#rtViewSide').addEventListener('pointermove', e => {
        if (!sideDrag) return;
        zoomer.tx = sideDrag.tx + (e.clientX - sideDrag.x);
        zoomer.ty = sideDrag.ty + (e.clientY - sideDrag.y);
        zoomer.apply();
      });
      const endSideDrag = () => { sideDrag = null; document.body.classList.remove('space-grabbing'); };
      $('#rtViewSide').addEventListener('pointerup', endSideDrag);
      $('#rtViewSide').addEventListener('pointercancel', endSideDrag);
    }
    $('#rtZIn').onclick = () => { zoomer.setScale(zoomer.scale * 1.25); updateEyeBrushCursor(); };
    $('#rtZOut').onclick = () => { zoomer.setScale(zoomer.scale / 1.25); updateEyeBrushCursor(); };
    $('#rtZFit').onclick = () => { zoomer.fit(); updateEyeBrushCursor(); };
    $('#rtZ1').onclick = () => { zoomer.oneToOne(natW); updateEyeBrushCursor(); };
    $('#rtViewSplit').addEventListener('wheel', () => {
      if (pinMode === 'eye_brush') requestAnimationFrame(() => updateEyeBrushCursor());
    }, { passive: true });

    buildColorSliders();
    renderPresets();
    const charKeys = Object.keys(colors);
    if (!curChar && charKeys.length === 1) curChar = charKeys[0];
    renderCharSection();
    syncFxUI();
    syncViewButtons();
    renderExportPills();
    bindControls();
  }

  const TONE_GROUPS = [
    ['라이트 · 노출', ['mix', 'bright', 'contrast', 'hi_roll', 'matte']],
    ['컬러 · 틴트', ['sat', 'strong', 'tint_hue', 'tint_amt', 'shadow_hue', 'shadow_amt']],
    ['분위기 · 필름 효과', ['wash_hue', 'wash', 'soft', 'glow_hue', 'glow', 'glow_dir', 'vignette', 'grain']],
  ];

  function getPresetBase() {
    return userPresets[curPreset] || presets[curPreset] || presets['블루 뉴트럴'] || {};
  }

  function buildColorSliders() {
    const box = $('#colorSlidersBox');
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
        let changed = false;
        keys.forEach(k => {
          if (base[k] != null && Math.abs((params[k] ?? 0) - base[k]) > 1e-5) {
            params[k] = base[k];
            changed = true;
          }
        });
        if (changed) {
          syncColorSliders();
          schedulePreview(false);
          saveLastSoon();
        }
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
              <span class="sl-lbl" data-tip="더블클릭하여 초기화"><i class="sl-dirty-dot"></i><i class="hue-chip" id="swP_${k}"></i>${label}</span>
              <div class="hue-dots">${dots}<span class="sl-val" id="vP_${k}" style="min-width:30px;text-align:right;" data-tip="클릭해 직접 숫자 입력"></span></div>
            </div>
            <input type="range" class="hue" id="p_${k}" min="${min}" max="${max}" step="${step}">
          `;
        } else {
          row.innerHTML = `<div class="sl-head"><span class="sl-lbl" data-tip="더블클릭하여 초기화"><i class="sl-dirty-dot"></i>${label}</span><span class="sl-val" id="vP_${k}" data-tip="클릭해 직접 숫자 입력"></span></div>
            <input type="range" id="p_${k}" min="${min}" max="${max}" step="${step}">`;
        }
        const inp = row.querySelector('input');
        if (isHue) inp.style.setProperty('--grad', HUE_GRAD);
        inp.oninput = () => {
          params[k] = parseFloat(inp.value);
          updateSingleSliderUI(k);
          schedulePreview(true);
          saveLastSoon();
        };
        const resetOne = () => {
          const base = getPresetBase();
          if (base && base[k] != null) {
            params[k] = base[k];
            syncColorSliders();
            schedulePreview(false);
            saveLastSoon();
          }
        };
        inp.ondblclick = resetOne;
        const lblEl = row.querySelector('.sl-lbl');
        if (lblEl) lblEl.ondblclick = resetOne;
        row.querySelectorAll('.hue-dot').forEach(dot => {
          dot.onclick = () => {
            params[k] = parseFloat(dot.dataset.h);
            updateSingleSliderUI(k);
            schedulePreview(false);
            saveLastSoon();
          };
        });
        card.appendChild(row);
      });

      box.appendChild(card);
    });
    syncColorSliders();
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

  function updateSingleSliderUI(k) {
    const el = $('#p_' + k);
    if (!el || params[k] == null) return;
    el.value = params[k];
    $('#vP_' + k).textContent = fmtVal(k, params[k]);
    const row = el.closest('.sl-row');
    const base = getPresetBase();
    if (row) {
      const dirty = base[k] != null && Math.abs(params[k] - base[k]) > 1e-4;
      row.classList.toggle('dirty', dirty);
    }
    if (HUE_KEYS.has(k)) {
      const col = hueColor(params[k], 70, 46);
      el.style.setProperty('--sw', col);
      const chip = $('#swP_' + k);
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

  function syncColorSliders() {
    COLOR_SLIDERS.forEach(([k]) => updateSingleSliderUI(k));
  }

  function renderPresets() {
    const grid = $('#presetGrid');
    grid.innerHTML = '';
    // 적용 없음(보정 없음)을 맨 위로, 그다음 싱그러운 캠퍼스 → 내 프리셋 → 기본 프리셋 순
    const ordered = [];
    if ('보정 없음' in presets) ordered.push('보정 없음');
    if ('싱그러운 캠퍼스' in presets) ordered.push('싱그러운 캠퍼스');
    Object.keys(userPresets).forEach(n => { if (!ordered.includes(n)) ordered.push(n); });
    Object.keys(presets).forEach(n => { if (!ordered.includes(n)) ordered.push(n); });

    ordered.forEach(name => {
      const isUser = name in userPresets;
      const b = document.createElement('button');
      b.className = 'p-chip' + (curPreset === name ? ' active' : '');
      const sw = SWATCHES[name] || '#9d8cff';
      const disp = presetLabel(name);
      b.innerHTML = `<span class="p-swatch" style="background:${sw}"></span><span class="pname" title="${disp}">${disp}</span>` +
        (isUser ? `<span class="p-del" title="삭제">×</span>` : '');
      b.onclick = e => {
        if (e.target.classList.contains('p-del')) { deleteUserPreset(name); return; }
        applyPreset(name);
      };
      grid.appendChild(b);
    });
    $('#rtPresetTag').textContent = presetLabel(curPreset);
  }

  function applyPreset(name) {
    curPreset = name;
    const base = userPresets[name] || presets[name];
    if (base) params = Object.assign({}, base);
    if (presetFx[name]) Object.assign(fx, presetFx[name]);
    syncColorSliders();
    syncFxUI();
    renderPresets();
    schedulePreview(false);
    saveLastSoon();
  }

  async function deleteUserPreset(name) {
    const ok = await ask('프리셋 삭제', `'${name}' 프리셋을 지울까요?`, { okText: '삭제' });
    if (!ok) return;
    await api('delete_preset', name);
    delete userPresets[name];
    delete presetFx[name];
    if (curPreset === name) curPreset = '블루 뉴트럴';
    renderPresets();
    if (window.FILTER && window.FILTER.syncUserPresets) window.FILTER.syncUserPresets(userPresets);
    toast(`'${name}' 프리셋을 삭제했어요`);
  }

  function syncFxUI() {
    $('#fxNose').checked = !!fx.nose;
    $('#fxNoseBox').classList.toggle('hidden', !fx.nose);
    $('#fxNoseAmt').value = fx.nose_amt; $('#vNoseAmt').textContent = Math.round(fx.nose_amt * 100) + '%';
    $('#fxNoseSens').value = fx.nose_sens; $('#vNoseSens').textContent = Number(fx.nose_sens).toFixed(2);

    $('#fxBg').checked = !!fx.bg;
    $('#fxBgBox').classList.toggle('hidden', !fx.bg);
    $('#fxBgBlur').value = fx.bg_blur; $('#vBgBlur').textContent = Math.round(fx.bg_blur * 100) + '%';
    $('#fxBgDesat').value = fx.bg_desat; $('#vBgDesat').textContent = Math.round(fx.bg_desat * 100) + '%';

    const coreOn = [];
    if (fx.nose) coreOn.push('광택');
    if (fx.bg) coreOn.push('배경흐림');
    $('#rtCoreFxTag').textContent = coreOn.length ? coreOn.join(' · ') : '꺼짐';

    $('#fxHead').checked = !!fx.head; $('#fxHeadAmt').value = fx.head_amt; $('#vHeadAmt').textContent = Math.round(fx.head_amt * 100) + '%';
    if ($('#fxHeadBox')) $('#fxHeadBox').classList.toggle('hidden', !fx.head);
    if ($('#fxHeadTop')) { $('#fxHeadTop').value = fx.head_top ?? 0.05; $('#vHeadTop').textContent = Math.round((fx.head_top ?? 0.05) * 100) + '%'; }
    if ($('#fxHeadRange')) { $('#fxHeadRange').value = fx.head_range ?? 1.8; $('#vHeadRange').textContent = Math.round((fx.head_range ?? 1.8) * 100) + '%'; }

    $('#fxWiden').checked = !!fx.widen;
    const wSplit = !!fx.widen_split;
    const wL = fx.widen_l ?? fx.widen_amt;
    const wR = fx.widen_r ?? fx.widen_amt;
    $('#fxWidenAmt').value = fx.widen_amt;
    $('#fxWidenAmt').classList.toggle('hidden', wSplit);
    $('#vWidenAmt').textContent = wSplit ? `좌${Math.round(wL * 100)}/우${Math.round(wR * 100)}%` : Math.round(fx.widen_amt * 100) + '%';
    if ($('#fxWidenBox')) $('#fxWidenBox').classList.toggle('hidden', !fx.widen);
    if ($('#fxWidenSplit')) $('#fxWidenSplit').checked = wSplit;
    if ($('#fxWidenSplitBox')) $('#fxWidenSplitBox').classList.toggle('hidden', !wSplit);
    if ($('#fxWidenL')) { $('#fxWidenL').value = wL; $('#vWidenL').textContent = Math.round(wL * 100) + '%'; }
    if ($('#fxWidenR')) { $('#fxWidenR').value = wR; $('#vWidenR').textContent = Math.round(wR * 100) + '%'; }

    if ($('#fxBgFillMode')) $('#fxBgFillMode').value = fx.bg_fill_mode || 'lama';
    if ($('#rtNaiModelBox')) $('#rtNaiModelBox').classList.toggle('hidden', fx.bg_fill_mode !== 'nai');
    if ($('#btnRtNaiBgPreview')) {
      $('#btnRtNaiBgPreview').classList.toggle('hidden', fx.bg_fill_mode !== 'nai' || (!fx.head && !fx.widen));
    }

    $('#fxNeck').checked = !!fx.neck; $('#fxNeckAmt').value = fx.neck_amt; $('#vNeckAmt').textContent = Math.round(fx.neck_amt * 100) + '%';
    $('#fxFaceShape').checked = !!fx.faceshape; $('#fxFaceBox').classList.toggle('hidden', !fx.faceshape);
    $('#fxFw').value = fx.face_w; $('#vFw').textContent = fx.face_w;
    $('#fxFjaw').value = fx.face_jaw; $('#vFjaw').textContent = fx.face_jaw;
    $('#fxFeye').value = fx.face_eye; $('#vFeye').textContent = fx.face_eye;
    $('#fxFmid').value = fx.face_mid; $('#vFmid').textContent = fx.face_mid;
    $('#fxErase').checked = !!fx.erase;

    const advOn = [];
    if (fx.head) advOn.push('머리');
    if (fx.widen) advOn.push(wSplit ? '어깨(좌/우)' : '어깨');
    if (fx.neck) advOn.push('목');
    if (fx.faceshape) advOn.push('얼굴형');
    if (fx.erase) advOn.push('인물제거');
    $('#rtAdvTag').textContent = advOn.length ? advOn.join('·') : '꺼짐';
    $('#rtAdvTag').classList.toggle('on', advOn.length > 0);
    updatePinUI();
    if (window.syncAllRangeFills) window.syncAllRangeFills();
  }

  /* 캐릭터 색 섹션 (슬라이더 이동 시 DOM 재생성 절대 안 함!) */
  function renderCharSection() {
    const chips = $('#charChips');
    chips.innerHTML = '';
    Object.keys(colors).forEach(name => {
      const b = document.createElement('button');
      b.className = 'c-chip' + (curChar === name ? ' active' : '');
      b.textContent = name;
      b.onclick = () => { curChar = (curChar === name ? null : name); renderCharSection(); };
      chips.appendChild(b);
    });
    const add = document.createElement('button');
    add.className = 'c-chip'; add.textContent = '+ 캐릭터';
    add.onclick = async () => {
      const name = await ask('캐릭터 추가', '파일 이름에 들어갈 캐릭터 이름을 입력하세요 (예: 캐릭터A)', { input: true });
      if (!name || !name.trim()) return;
      const n = name.trim();
      colors[n] = {
        hair: { on: false, color: '#2b2b33', strength: 1, mode: 'all', blend: 'shift' },
        eyes: { on: true, mode: 'brush', color: '#4884cf', blend: 'shift', strength: 1 },
      };
      curChar = n;
      await api('save_colors', colors);
      renderCharSection();
      schedulePreview(false);
    };
    chips.appendChild(add);

    const ed = $('#charEditor');
    if (!curChar || !colors[curChar]) { ed.classList.add('hidden'); return; }
    ed.classList.remove('hidden');
    const c = colors[curChar];
    c.hair = c.hair || { on: false, color: '#2b2b33', strength: 1, mode: 'all', blend: 'shift' };
    c.eyes = c.eyes || { on: false, mode: 'brush', color: '#4884cf', blend: 'shift', strength: 1 };
    $('#chHairOn').checked = !!c.hair.on;
    $('#chHairMode').value = c.hair.mode || 'all';
    $('#chHairCol').value = c.hair.color || '#2b2b33';
    $('#chHairHex').value = c.hair.color || '#2b2b33';
    $('#chHairBlend').value = c.hair.blend || 'shift';
    $('#chHairStr').value = c.hair.strength ?? 1;
    $('#vChHairStr').textContent = Math.round((c.hair.strength ?? 1) * 100) + '%';
    $('#chEyeOn').checked = !!c.eyes.on;
    if ($('#chEyeMode')) $('#chEyeMode').value = c.eyes.mode || 'brush';
    $('#chEyeCol').value = c.eyes.color || '#4884cf';
    $('#chEyeHex').value = c.eyes.color || '#4884cf';
    if ($('#chEyeBlend')) $('#chEyeBlend').value = c.eyes.blend || 'shift';
    $('#chEyeStr').value = c.eyes.strength ?? 1;
    $('#vChEyeStr').textContent = Math.round((c.eyes.strength ?? 1) * 100) + '%';
    if (window.syncRangeFill) { window.syncRangeFill($('#chHairStr')); window.syncRangeFill($('#chEyeStr')); }
    updatePinUI();
  }

  function bindControls() {
    // 보정 우측 인스펙터 3분할 탭 (프리셋·기본 | 색감 세부 | 캐릭터·고급)
    $$('#rtInspTabs button').forEach(b => {
      b.onclick = () => {
        $$('#rtInspTabs button').forEach(x => x.classList.toggle('active', x === b));
        if ($('#rtInspScroll')) $('#rtInspScroll').dataset.g = b.dataset.g;
        if (window.syncAllRangeFills) window.syncAllRangeFills();
      };
    });

    // 뷰 모드
    $$('#rtViewSeg button').forEach(b => {
      b.onclick = () => { viewMode = b.dataset.v; syncViewButtons(); saveLastSoon(); };
    });
    // 바뀐 곳 토글 (비파괴 오버레이 — 화면 모드·탭 유지!)
    $('#btnDiffToggle').onclick = () => {
      fx.show_mask = !fx.show_mask;
      $('#btnDiffToggle').classList.toggle('btn-toggled', fx.show_mask);
      schedulePreview(false);
    };
    $('#btnJumpNai').onclick = () => jumpToNai(APP.curPath);
    if ($('#btnJumpRtBrush')) $('#btnJumpRtBrush').onclick = () => jumpToBrush(APP.curPath);

    // 프리셋 저장 & 초기화 (params + fx 둘 다 정확히 초기화!)
    $('#btnSavePreset').onclick = async () => {
      const name = await ask('프리셋 저장', '현재 색감 + 코 광택/배경 흐림 설정을 한 세트로 저장합니다.', { input: true, def: curPreset });
      if (!name || !name.trim()) return;
      const n = name.trim();
      const fxCopy = Object.assign({}, fx); delete fxCopy.show_mask;
      await api('save_preset', n, params, fxCopy);
      userPresets[n] = Object.assign({}, params);
      presetFx[n] = fxCopy;
      curPreset = n;
      renderPresets();
      if (window.FILTER && window.FILTER.syncUserPresets) window.FILTER.syncUserPresets(userPresets);
      toast(`'${n}' 프리셋을 저장했어요`, 'good');
    };
    $('#btnResetPreset').onclick = () => { applyPreset(curPreset); toast('프리셋 기본값으로 되돌렸어요'); };

    // 폴더별 설정
    $('#btnFolderScopeOn').onclick = async () => {
      const src = APP.sources.find(s => s.id === APP.activeSid);
      if (!src) return;
      const fxCopy = Object.assign({}, fx); delete fxCopy.show_mask;
      APP.sources = await api('set_folder_cfg', src.id, { preset: curPreset, params: Object.assign({}, params), fx: fxCopy });
      renderSources();
      syncFolderScope();
      toast(`'${src.name}' 폴더 전용 설정을 지정했어요`, 'good');
    };
    $('#btnFolderScopeOff').onclick = async () => {
      const src = APP.sources.find(s => s.id === APP.activeSid);
      if (!src) return;
      APP.sources = await api('set_folder_cfg', src.id, null);
      renderSources();
      syncFolderScope();
      toast('공통 설정으로 되돌렸어요');
    };

    // 핵심 & 고급 FX 바인딩
    const bindChk = (id, key) => { $(id).onchange = e => { fx[key] = e.target.checked; syncFxUI(); schedulePreview(false); saveLastSoon(); }; };
    const bindRng = (id, key) => { $(id).oninput = e => { fx[key] = parseFloat(e.target.value); syncFxUI(); schedulePreview(true); saveLastSoon(); }; };
    bindChk('#fxNose', 'nose'); bindRng('#fxNoseAmt', 'nose_amt'); bindRng('#fxNoseSens', 'nose_sens');
    bindChk('#fxBg', 'bg'); bindRng('#fxBgBlur', 'bg_blur'); bindRng('#fxBgDesat', 'bg_desat');
    bindChk('#fxHead', 'head'); bindRng('#fxHeadAmt', 'head_amt');
    if ($('#fxHeadTop')) bindRng('#fxHeadTop', 'head_top');
    if ($('#fxHeadRange')) bindRng('#fxHeadRange', 'head_range');
    bindChk('#fxWiden', 'widen'); bindRng('#fxWidenAmt', 'widen_amt');
    if ($('#fxWidenSplit')) {
      $('#fxWidenSplit').onchange = e => {
        fx.widen_split = e.target.checked;
        if (fx.widen_split && fx.widen_l == null && fx.widen_r == null) {
          fx.widen_l = fx.widen_amt; fx.widen_r = fx.widen_amt;
        }
        syncFxUI(); schedulePreview(false); saveLastSoon();
      };
    }
    if ($('#fxWidenL')) bindRng('#fxWidenL', 'widen_l');
    if ($('#fxWidenR')) bindRng('#fxWidenR', 'widen_r');
    if ($('#fxBgFillMode')) {
      $('#fxBgFillMode').onchange = e => {
        fx.bg_fill_mode = e.target.value;
        syncFxUI();
        saveLastSoon();
        if (fx.bg_fill_mode === 'nai') {
          toast('저장(일괄 처리) 시 NAI API로 빈 배경을 메웁니다. 미리보기 버튼으로 먼저 확인해 보세요.');
        }
      };
    }
    if ($('#btnRtNaiBgPreview')) {
      $('#btnRtNaiBgPreview').onclick = () => runPreview('full', { useNaiBg: true });
    }
    if ($('#btnHeadPin')) {
      $('#btnHeadPin').onclick = () => {
        pinMode = (pinMode === 'head' ? null : 'head');
        if (pinMode === 'head') {
          if (!fx.head) { fx.head = true; syncFxUI(); schedulePreview(false); saveLastSoon(); }
          if (viewMode === 'side') { viewMode = 'split'; syncViewButtons(); }
        }
        updatePinUI();
      };
    }
    if ($('#btnHeadPinReset')) {
      $('#btnHeadPinReset').onclick = async () => {
        if (!APP.curPath) return;
        const c = Object.assign({}, curPer);
        delete c.head_c;
        await savePer(c);
        toast('머리 중심을 자동 인식으로 되돌렸어요');
      };
    }
    if ($('#btnShPin')) {
      $('#btnShPin').onclick = () => {
        pinMode = (pinMode === 'shoulder' ? null : 'shoulder');
        if (pinMode === 'shoulder') {
          if (!fx.widen) { fx.widen = true; syncFxUI(); schedulePreview(false); saveLastSoon(); }
          if (viewMode === 'side') { viewMode = 'split'; syncViewButtons(); }
        }
        updatePinUI();
      };
    }
    if ($('#btnShPinReset')) {
      $('#btnShPinReset').onclick = async () => {
        if (!APP.curPath) return;
        const c = Object.assign({}, curPer);
        delete c.sh;
        await savePer(c);
        toast('어깨 위치를 자동 인식으로 되돌렸어요');
      };
    }
    if ($('#btnJumpErase')) {
      $('#btnJumpErase').onclick = () => jumpToNai(APP.curPath);
    }
    if ($('#btnJumpBrush')) {
      $('#btnJumpBrush').onclick = () => jumpToBrush(APP.curPath);
    }
    bindPinLayer();
    bindChk('#fxNeck', 'neck'); bindRng('#fxNeckAmt', 'neck_amt');
    bindChk('#fxFaceShape', 'faceshape');
    bindRng('#fxFw', 'face_w'); bindRng('#fxFjaw', 'face_jaw'); bindRng('#fxFeye', 'face_eye'); bindRng('#fxFmid', 'face_mid');
    bindChk('#fxErase', 'erase');

    $('#perOffBody').onchange = async e => {
      if (!APP.curPath) return;
      const cur = (await api('per_get', APP.curPath)) || {};
      cur.off = e.target.checked;
      await savePer(cur);
    };

    // 캐릭터 색 입력 바인딩
    const saveCh = () => { api('save_colors', colors); schedulePreview(true); };
    $('#chHairOn').onchange = e => { if (curChar) { colors[curChar].hair.on = e.target.checked; saveCh(); } };
    $('#chHairMode').onchange = e => { if (curChar) { colors[curChar].hair.mode = e.target.value; saveCh(); } };
    $('#chHairBlend').onchange = e => { if (curChar) { colors[curChar].hair.blend = e.target.value; saveCh(); } };
    $('#chHairCol').oninput = e => { if (curChar) { colors[curChar].hair.color = e.target.value; $('#chHairHex').value = e.target.value; saveCh(); } };
    $('#chHairHex').onchange = e => { if (curChar && /^#[0-9a-f]{6}$/i.test(e.target.value)) { colors[curChar].hair.color = e.target.value; $('#chHairCol').value = e.target.value; saveCh(); } };
    $('#chHairStr').oninput = e => { if (curChar) { colors[curChar].hair.strength = parseFloat(e.target.value); $('#vChHairStr').textContent = Math.round(e.target.value * 100) + '%'; saveCh(); } };
    $('#chEyeOn').onchange = e => { if (curChar) { colors[curChar].eyes.on = e.target.checked; saveCh(); } };
    if ($('#chEyeMode')) $('#chEyeMode').onchange = e => { if (curChar) { colors[curChar].eyes.mode = e.target.value; saveCh(); updatePinUI(); } };
    if ($('#chEyeBlend')) $('#chEyeBlend').onchange = e => { if (curChar) { colors[curChar].eyes.blend = e.target.value; saveCh(); } };
    $('#chEyeCol').oninput = e => { if (curChar) { colors[curChar].eyes.color = e.target.value; $('#chEyeHex').value = e.target.value; saveCh(); } };
    $('#chEyeHex').onchange = e => { if (curChar && /^#[0-9a-f]{6}$/i.test(e.target.value)) { colors[curChar].eyes.color = e.target.value; $('#chEyeCol').value = e.target.value; saveCh(); } };
    $('#chEyeStr').oninput = e => { if (curChar) { colors[curChar].eyes.strength = parseFloat(e.target.value); $('#vChEyeStr').textContent = Math.round(e.target.value * 100) + '%'; saveCh(); } };
    if ($('#btnEyeBrush')) {
      $('#btnEyeBrush').onclick = () => {
        pinMode = (pinMode === 'eye_brush' ? null : 'eye_brush');
        if (pinMode === 'eye_brush') {
          if (curChar && colors[curChar] && !colors[curChar].eyes.on) {
            colors[curChar].eyes.on = true;
            $('#chEyeOn').checked = true;
            saveCh();
          }
          // 분할선이 눈을 가리지 않도록 보정본 전체 화면으로 전환 (\ 로 언제든 원본 비교)
          if (viewMode !== 'after') { viewMode = 'after'; syncViewButtons(); }
        } else {
          const cur = $('#rtBrushCursor');
          if (cur) cur.style.display = 'none';
        }
        updatePinUI();
      };
    }
    $$('#eyeBrushToolSeg button').forEach(b => {
      b.onclick = () => setEyeBrushTool(b.dataset.t);
    });
    if ($('#btnEyeBrushUndo')) {
      $('#btnEyeBrushUndo').onclick = undoEyeBrush;
    }
    if ($('#btnEyeBrushReset')) {
      $('#btnEyeBrushReset').onclick = async () => {
        if (!APP.curPath) return;
        const c = Object.assign({}, curPer);
        delete c.eye_brush;
        delete c.eye_brush_char;
        eyeBrushStrokes = [];
        await savePer(c);
        toast('눈 색칠 범위를 초기화했어요');
      };
    }
    if ($('#eyeBrushSize')) {
      $('#eyeBrushSize').oninput = e => {
        setEyeBrushSize(parseFloat(e.target.value));
      };
    }
    if ($('#eyeBrushShowMask')) {
      $('#eyeBrushShowMask').onchange = e => {
        eyeBrushShowMask = e.target.checked;
        redrawEyeBrushCanvas();
      };
    }
    $('#btnDelChar').onclick = async () => {
      if (!curChar) return;
      delete colors[curChar];
      curChar = null;
      await api('save_colors', colors);
      renderCharSection();
      schedulePreview(false);
    };

    // 출력 설정 모달
    $('#btnExportCfg').onclick = async () => {
      $('#optUpscale').checked = !!opts.upscale;
      $('#optSkipBig').checked = !!opts.skip_w;
      if ($('#optSkipDone')) $('#optSkipDone').checked = !!opts.skip_done;
      $$('#optModeSeg button').forEach(b => b.classList.toggle('active', b.dataset.m === opts.mode));
      $('#optNewBox').classList.toggle('hidden', opts.mode !== 'new');
      $('#optInplaceBox').classList.toggle('hidden', opts.mode !== 'inplace');
      $('#optOutDir').value = opts.out_dir || '';
      if (opts.mode === 'inplace') opts.version = await api('suggest_version', APP.recursive);
      $('#optVer').value = opts.version || '1.0.0';
      $('#exportScrim').classList.add('show');
    };
    $$('#optModeSeg button').forEach(b => {
      b.onclick = async () => {
        opts.mode = b.dataset.m;
        $$('#optModeSeg button').forEach(x => x.classList.toggle('active', x === b));
        $('#optNewBox').classList.toggle('hidden', opts.mode !== 'new');
        $('#optInplaceBox').classList.toggle('hidden', opts.mode !== 'inplace');
        if (opts.mode === 'inplace') {
          opts.version = await api('suggest_version', APP.recursive);
          $('#optVer').value = opts.version;
        }
      };
    });
    $('#btnPickOutDir').onclick = async () => { const d = await api('pick_out_dir'); if (d) { opts.out_dir = d; $('#optOutDir').value = d; } };
    $('#btnClearOutDir').onclick = () => { opts.out_dir = null; $('#optOutDir').value = ''; };
    const closeExp = () => {
      opts.upscale = $('#optUpscale').checked;
      opts.skip_w = $('#optSkipBig').checked ? 2000 : 0;
      opts.skip_done = $('#optSkipDone') ? $('#optSkipDone').checked : false;
      opts.version = $('#optVer').value.trim() || '1.0.0';
      $('#exportScrim').classList.remove('show');
      renderExportPills();
      saveLastSoon();
    };
    $('#btnExpOk').onclick = closeExp;
    $('#btnExpClose').onclick = closeExp;

    // 일괄 처리 실행
    $('#btnStartBatch').onclick = startBatch;
  }

  function syncFolderScope() {
    const multi = APP.sources.length > 1;
    const src = APP.sources.find(s => s.id === APP.activeSid);
    const hasCfg = !!(src && src.cfg);
    $('#btnFolderScopeOn').classList.toggle('hidden', !multi || !src || hasCfg);
    $('#rtFolderScopeBar').classList.toggle('hidden', !hasCfg);
    $('#rtInsp').classList.toggle('folder-scope', hasCfg);
    if (hasCfg) $('#rtFolderScopeName').textContent = `${src.name} 전용 설정`;
  }

  function syncViewButtons() {
    $$('#rtViewSeg button').forEach(b => b.classList.toggle('active', b.dataset.v === viewMode));
    const hasFile = !!APP.curPath;
    $('#rtEmpty').classList.toggle('hidden', hasFile);
    $('#rtViewSplit').classList.toggle('hidden', !hasFile || viewMode === 'side');
    $('#rtViewSide').classList.toggle('hidden', !hasFile || viewMode !== 'side');
    $('#rtZoomBar').classList.toggle('hidden', !hasFile);
    if ($('#rtPillBefore')) $('#rtPillBefore').classList.toggle('hidden', viewMode !== 'split');
    if ($('#rtPillAfter')) $('#rtPillAfter').classList.toggle('hidden', viewMode !== 'split');
    if (viewMode === 'after') {
      $('#rtBeforeClip').classList.add('hidden');
      $('#rtDivider').classList.add('hidden');
    } else if (viewMode === 'split') {
      $('#rtBeforeClip').classList.remove('hidden');
      $('#rtDivider').classList.remove('hidden');
    }
    renderPins();
  }

  function renderExportPills() {
    const pills = [];
    pills.push(`<span class="epill ${opts.upscale ? 'hi' : ''}">${opts.upscale ? '2배 확대 ON' : '확대 OFF'}</span>`);
    pills.push(`<span class="epill">${opts.mode === 'inplace' ? `덮어쓰기 (v${opts.version})` : '새 폴더(_보정)'}</span>`);
    $('#exportPills').innerHTML = pills.join('');
    updateBatchButton();
  }

  function updateBatchButton() {
    const activeN = APP.files.filter(f => !APP.excluded.has(f.path)).length;
    $('#btnStartBatch').textContent = activeN ? `${activeN}장 일괄 처리` : '일괄 처리하기';
    $('#btnStartBatch').disabled = activeN === 0;
  }

  function schedulePreview(fast) {
    clearTimeout(prevTimer);
    clearTimeout(refineTimer);
    prevTimer = setTimeout(() => runPreview(fast ? 'fast' : 'full'), fast ? 85 : 30);
    if (fast) {
      refineTimer = setTimeout(() => runPreview('full'), 420);
    }
  }

  async function savePer(nextPer) {
    if (!APP.curPath) return;
    curPer = nextPer || {};
    const keys = await api('per_set', APP.curPath, curPer);
    APP.perKeys = new Set(keys);
    renderAllStrips();
    updatePinUI();
    schedulePreview(false);
  }

  function setEyeBrushTool(t) {
    eyeBrushTool = (t === 'erase' ? 'erase' : 'paint');
    $$('#eyeBrushToolSeg button').forEach(x => x.classList.toggle('active', x.dataset.t === eyeBrushTool));
    updateEyeBrushCursor();
  }

  function setEyeBrushSize(v) {
    eyeBrushPct = Math.max(0.15, Math.min(8, Math.round(v * 20) / 20));
    if ($('#eyeBrushSize')) {
      $('#eyeBrushSize').value = eyeBrushPct;
      if (window.syncRangeFill) window.syncRangeFill($('#eyeBrushSize'));
    }
    if ($('#vEyeBrushSize')) $('#vEyeBrushSize').textContent = eyeBrushPct.toFixed(2).replace(/0$/, '') + '%';
    updateEyeBrushCursor();
  }

  async function undoEyeBrush() {
    if (!APP.curPath) return;
    const list = ((curPer && curPer.eye_brush) ? curPer.eye_brush.slice() : []);
    if (!list.length) return;
    if (eyeBrushRedoPath !== APP.curPath) { eyeBrushRedo = []; eyeBrushRedoPath = APP.curPath; }
    eyeBrushRedo.push(list.pop());
    eyeBrushStrokes = list;
    const next = Object.assign({}, curPer);
    if (list.length) {
      next.eye_brush = list;
    } else {
      delete next.eye_brush;
      delete next.eye_brush_char;
    }
    await savePer(next);
  }

  async function redoEyeBrush() {
    if (!APP.curPath || eyeBrushRedoPath !== APP.curPath || !eyeBrushRedo.length) return;
    const list = ((curPer && curPer.eye_brush) ? curPer.eye_brush.slice() : []);
    list.push(eyeBrushRedo.pop());
    eyeBrushStrokes = list;
    await savePer(Object.assign({}, curPer, { eye_brush: list }));
  }

  function updateEyeBrushCursor(e = null, forceErase = false) {
    const cur = $('#rtBrushCursor');
    if (!cur) return;
    if (pinMode !== 'eye_brush' || !APP.curPath || viewMode === 'side' || window.__spaceGrab) {
      cur.style.display = 'none';
      return;
    }
    if (e) lastCursorPos = { x: e.clientX, y: e.clientY };
    if (!lastCursorPos) return;
    const img = $('#rtAfterImg');
    const layer = $('#rtPinLayer');
    const r = img ? img.getBoundingClientRect() : (layer ? layer.getBoundingClientRect() : null);
    if (!r || r.width < 10) return;
    const dPx = Math.max(5, (eyeBrushPct / 100) * r.width * 2);
    const erasing = forceErase || eyeBrushTool === 'erase';
    cur.style.width = dPx + 'px';
    cur.style.height = dPx + 'px';
    cur.style.borderColor = erasing ? '#fb7185' : '#38bdf8';
    cur.style.left = lastCursorPos.x + 'px';
    cur.style.top = lastCursorPos.y + 'px';
    if (e) cur.style.display = 'block';
  }

  function normFromEvent(e, fullRange = false) {
    const img = $('#rtAfterImg');
    if (!img) return null;
    const r = img.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return null;
    const asp = r.height / r.width;
    const pad = fullRange ? 0.0 : 0.02;
    return [
      Math.max(pad, Math.min(1 - pad, (e.clientX - r.left) / r.width)),
      Math.max(pad, Math.min(asp - pad, (e.clientY - r.top) / r.width)),
    ];
  }

  function pinCssPos(pt) {
    const asp = (natW > 0 && natH > 0) ? (natW / natH) : 1;
    return {
      left: (pt[0] * 100).toFixed(3) + '%',
      top: (pt[1] * asp * 100).toFixed(3) + '%',
    };
  }

  function redrawEyeBrushCanvas() {
    const layer = $('#rtPinLayer');
    if (!layer || pinMode !== 'eye_brush') return;
    const cv = layer.querySelector('canvas');
    if (!cv) return;
    const img = $('#rtAfterImg');
    const aspH = (natW > 0 && natH > 0)
      ? (natH / natW)
      : (img && img.clientWidth > 0 ? img.clientHeight / img.clientWidth : 1);
    const targetW = Math.max(1, Math.min(1600, Math.round(natW || (img && img.clientWidth ? img.clientWidth * 2 : 800))));
    const targetH = Math.max(1, Math.round(targetW * aspH));
    if (cv.width !== targetW || cv.height !== targetH) {
      cv.width = targetW;
      cv.height = targetH;
    }
    cv.style.opacity = !eyeBrushShowMask ? '0' : (eyeBrushPainting ? '0.42' : '0.20');
    const ctx2 = cv.getContext('2d');
    ctx2.clearRect(0, 0, cv.width, cv.height);
    const list = eyeBrushPainting ? eyeBrushStrokes : ((curPer && curPer.eye_brush) || []);
    ctx2.lineCap = 'round';
    ctx2.lineJoin = 'round';
    for (const item of list) {
      if (!item) continue;
      ctx2.save();
      if (Array.isArray(item)) {
        if (item.length < 3) { ctx2.restore(); continue; }
        const erase = (item.length >= 4 && !item[3]);
        ctx2.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
        ctx2.fillStyle = '#38bdf8';
        ctx2.beginPath();
        ctx2.arc(item[0] * cv.width, item[1] * cv.width, Math.max(1.2, item[2] * cv.width), 0, Math.PI * 2);
        ctx2.fill();
      } else if (item.pts && item.pts.length) {
        ctx2.globalCompositeOperation = item.erase ? 'destination-out' : 'source-over';
        ctx2.strokeStyle = '#38bdf8';
        ctx2.fillStyle = '#38bdf8';
        const rad = Math.max(1.2, (item.r || 0.01) * cv.width);
        ctx2.lineWidth = rad * 2;
        if (item.pts.length === 1) {
          ctx2.beginPath();
          ctx2.arc(item.pts[0][0] * cv.width, item.pts[0][1] * cv.width, rad, 0, Math.PI * 2);
          ctx2.fill();
        } else {
          ctx2.beginPath();
          ctx2.moveTo(item.pts[0][0] * cv.width, item.pts[0][1] * cv.width);
          for (let i = 1; i < item.pts.length; i++) {
            ctx2.lineTo(item.pts[i][0] * cv.width, item.pts[i][1] * cv.width);
          }
          ctx2.stroke();
        }
      }
      ctx2.restore();
    }
  }

  function updatePinUI() {
    const isH = pinMode === 'head';
    const isS = pinMode === 'shoulder';
    const isE = pinMode === 'eye_brush';
    if ($('#btnEyeBrush')) {
      $('#btnEyeBrush').classList.toggle('btn-pin-on', isE);
      $('#btnEyeBrush').textContent = isE ? '칠하기 완료' : '눈 범위 칠하기';
    }
    if ($('#eyeBrushBox')) $('#eyeBrushBox').classList.toggle('hidden', !isE);
    const ebLen = (curPer && curPer.eye_brush) ? curPer.eye_brush.length : 0;
    const hasEB = ebLen > 0;
    if ($('#btnEyeBrushReset')) $('#btnEyeBrushReset').classList.toggle('hidden', !hasEB);
    if ($('#btnEyeBrushUndo')) $('#btnEyeBrushUndo').disabled = !hasEB;
    if ($('#eyeBrushSize') && window.syncRangeFill) window.syncRangeFill($('#eyeBrushSize'));
    if ($('#eyeBrushMsg')) {
      if (isE) {
        $('#eyeBrushMsg').textContent = '좌클릭 칠하기 · 우클릭 지우개 · [ / ] 크기 · Ctrl+Z 취소 · Space 이동 · 휠 확대';
      } else if (hasEB) {
        $('#eyeBrushMsg').textContent = '이 장은 직접 칠한 범위에 눈 색을 적용 중입니다.';
      } else if (curChar && colors[curChar] && (colors[curChar].eyes?.mode || 'brush') === 'brush') {
        $('#eyeBrushMsg').textContent = '눈 범위 칠하기를 눌러 눈동자를 직접 칠해 주세요.';
      } else {
        $('#eyeBrushMsg').textContent = '';
      }
    }
    if ($('#btnHeadPin')) {
      $('#btnHeadPin').classList.toggle('btn-pin-on', isH);
      $('#btnHeadPin').textContent = isH ? '머리 핀 지정 중 (완료)' : '머리 핀 지정';
    }
    if ($('#btnHeadPinReset')) $('#btnHeadPinReset').classList.toggle('hidden', !(curPer && curPer.head_c));
    if ($('#headPinMsg')) {
      if (isH) $('#headPinMsg').textContent = '이미지에서 머리 중심을 클릭하거나 초록 핀을 끌어 맞추세요.';
      else if (curPer && curPer.head_c) $('#headPinMsg').textContent = '이 장은 직접 찍은 머리 핀을 사용 중입니다.';
      else $('#headPinMsg').textContent = '';
    }
    if ($('#btnShPin')) {
      $('#btnShPin').classList.toggle('btn-pin-on', isS);
      $('#btnShPin').textContent = isS ? '어깨 핀 지정 중 (완료)' : '어깨 핀 지정';
    }
    if ($('#btnShPinReset')) $('#btnShPinReset').classList.toggle('hidden', !(curPer && curPer.sh));
    if ($('#shPinMsg')) {
      if (isS) $('#shPinMsg').textContent = '파랑(왼)·주황(오른) 핀을 원하는 어깨 위치로 끌어 맞추세요.';
      else if (curPer && curPer.sh) $('#shPinMsg').textContent = '이 장은 직접 맞춘 어깨 핀을 사용 중입니다.';
      else if (shUnsure) $('#shPinMsg').textContent = '어깨 자동 인식이 불확실합니다. 어깨 핀 지정으로 맞춰 주세요.';
      else $('#shPinMsg').textContent = '';
    }
    renderPins();
  }

  function renderPins() {
    const layer = $('#rtPinLayer');
    if (!layer) return;
    if (!pinMode || !APP.curPath || viewMode === 'side') {
      layer.classList.add('hidden');
      layer.classList.remove('click-place', 'brush-paint');
      layer.innerHTML = '';
      const cur = $('#rtBrushCursor');
      if (cur) cur.style.display = 'none';
      return;
    }
    layer.classList.remove('hidden');
    layer.classList.toggle('click-place', pinMode === 'head');
    layer.classList.toggle('brush-paint', pinMode === 'eye_brush');

    if (pinMode === 'eye_brush') {
      let cv = layer.querySelector('canvas');
      if (!cv) {
        layer.innerHTML = '';
        cv = document.createElement('canvas');
        layer.appendChild(cv);
      }
      let cur = $('#rtBrushCursor');
      if (!cur) {
        cur = document.createElement('div');
        cur.id = 'rtBrushCursor';
        cur.style.cssText = 'position:fixed;left:-9999px;top:-9999px;pointer-events:none;border:2px solid #38bdf8;box-shadow:0 0 0 1px rgba(0,0,0,.65);border-radius:50%;transform:translate(-50%,-50%);display:none;z-index:9999;';
        document.body.appendChild(cur);
      }
      redrawEyeBrushCanvas();
      return;
    }

    const cur = $('#rtBrushCursor');
    if (cur) cur.style.display = 'none';
    layer.innerHTML = '';

    const aspH = (natW > 0 && natH > 0) ? (natH / natW) : 1;
    if (pinMode === 'head') {
      const pt = (curPer && curPer.head_c) || autoHeadC || [0.5, 0.32 * aspH];
      const pos = pinCssPos(pt);
      const dot = document.createElement('div');
      dot.className = 'pin-dot head';
      dot.dataset.kind = 'head';
      dot.style.left = pos.left;
      dot.style.top = pos.top;
      dot.innerHTML = '<span class="pin-lbl">머리 중심</span>';
      layer.appendChild(dot);
    } else if (pinMode === 'shoulder') {
      const sh = (curPer && curPer.sh) || autoSh || [[0.34, 0.55 * aspH], [0.66, 0.55 * aspH]];
      const unsure = !(curPer && curPer.sh) && (!autoSh || shUnsure);
      [
        { idx: 0, cls: 'sh-l', lbl: '왼 어깨', pt: sh[0] },
        { idx: 1, cls: 'sh-r', lbl: '오른 어깨', pt: sh[1] },
      ].forEach(it => {
        const pos = pinCssPos(it.pt);
        const dot = document.createElement('div');
        dot.className = 'pin-dot ' + it.cls + (unsure ? ' unsure' : '');
        dot.dataset.kind = 'sh';
        dot.dataset.idx = String(it.idx);
        dot.style.left = pos.left;
        dot.style.top = pos.top;
        dot.innerHTML = `<span class="pin-lbl">${it.lbl}</span>`;
        layer.appendChild(dot);
      });
    }
  }

  function bindPinLayer() {
    const layer = $('#rtPinLayer');
    if (!layer) return;
    let dragDot = null;
    let curPt = null;
    let curStroke = null;
    let rightErasing = false;

    layer.oncontextmenu = e => {
      if (pinMode === 'eye_brush') e.preventDefault();
    };

    layer.onpointerdown = e => {
      if (pinMode === 'eye_brush' && (e.button === 0 || e.button === 2)) {
        if (window.__spaceGrab) return;
        const pt = normFromEvent(e, true);
        if (!pt) return;
        e.preventDefault();
        e.stopPropagation();
        layer.setPointerCapture(e.pointerId);
        rightErasing = (e.button === 2);
        const isErase = rightErasing || eyeBrushTool === 'erase';
        const rNorm = eyeBrushPct / 100;
        eyeBrushStrokes = ((curPer && curPer.eye_brush) ? curPer.eye_brush.slice() : []);
        curStroke = { pts: [pt], r: rNorm, erase: isErase };
        eyeBrushStrokes.push(curStroke);
        eyeBrushRedo = [];
        eyeBrushPainting = true;
        updateEyeBrushCursor(e, isErase);
        redrawEyeBrushCanvas();
        return;
      }
      const dot = e.target.closest('.pin-dot');
      if (dot) {
        e.preventDefault();
        e.stopPropagation();
        dragDot = dot;
        dot.setPointerCapture(e.pointerId);
        curPt = normFromEvent(e);
        return;
      }
      // 머리 핀 모드에서 이미지 빈 곳을 클릭하면 즉시 그 위치로 머리 중심 이동
      if (pinMode === 'head' && e.button === 0) {
        const pt = normFromEvent(e);
        if (!pt) return;
        e.preventDefault();
        e.stopPropagation();
        const next = Object.assign({}, curPer, { head_c: pt });
        savePer(next);
      }
    };

    layer.onpointerenter = e => {
      if (pinMode === 'eye_brush') updateEyeBrushCursor(e, rightErasing);
    };

    layer.onpointerleave = () => {
      if (!eyeBrushPainting) {
        const cur = $('#rtBrushCursor');
        if (cur) cur.style.display = 'none';
      }
    };

    layer.onpointermove = e => {
      if (pinMode === 'eye_brush') {
        updateEyeBrushCursor(e, rightErasing);
      }
      if (curStroke) {
        const pt = normFromEvent(e, true);
        if (!pt) return;
        const last = curStroke.pts[curStroke.pts.length - 1];
        const minDist = Math.max(0.001, curStroke.r * 0.14);
        if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minDist) {
          curStroke.pts.push(pt);
          redrawEyeBrushCanvas();
        }
        return;
      }
      if (!dragDot) return;
      const pt = normFromEvent(e);
      if (!pt) return;
      curPt = pt;
      const pos = pinCssPos(pt);
      dragDot.style.left = pos.left;
      dragDot.style.top = pos.top;
    };

    const finishStroke = async e => {
      if (curStroke) {
        const strokes = eyeBrushStrokes.slice();
        curStroke = null;
        rightErasing = false;
        eyeBrushPainting = false;
        updateEyeBrushCursor(e, false);
        redrawEyeBrushCanvas();
        const hasPaint = strokes.some(s => (Array.isArray(s) ? (s.length < 4 || !!s[3]) : !s.erase));
        const next = Object.assign({}, curPer);
        if (hasPaint) {
          next.eye_brush = strokes;
          if (curChar) next.eye_brush_char = curChar;
        } else {
          delete next.eye_brush;
          delete next.eye_brush_char;
        }
        await savePer(next);
        return true;
      }
      return false;
    };

    layer.onpointerup = async e => {
      if (await finishStroke(e)) return;
      if (!dragDot) return;
      const dot = dragDot;
      const pt = curPt || normFromEvent(e);
      dragDot = null;
      curPt = null;
      if (!pt) return;
      const kind = dot.dataset.kind;
      if (kind === 'head') {
        await savePer(Object.assign({}, curPer, { head_c: pt }));
      } else if (kind === 'sh') {
        const idx = parseInt(dot.dataset.idx, 10);
        const aspH = (natW > 0 && natH > 0) ? (natH / natW) : 1;
        const base = (curPer && curPer.sh)
          ? [curPer.sh[0].slice(), curPer.sh[1].slice()]
          : (autoSh ? [autoSh[0].slice(), autoSh[1].slice()] : [[0.34, 0.55 * aspH], [0.66, 0.55 * aspH]]);
        base[idx] = pt;
        await savePer(Object.assign({}, curPer, { sh: base }));
      }
    };

    layer.onpointercancel = async e => {
      await finishStroke(e);
      dragDot = null;
      curPt = null;
    };
  }

  async function runPreview(quality, extra = {}) {
    if (!APP.curPath || APP.tab !== 'retouch') return;
    const mySeq = ++reqSeq;
    const p = APP.curPath;
    const useNaiBg = !!extra.useNaiBg;
    const spinSpan = $('#rtSpin') ? $('#rtSpin').querySelector('span:last-child') : null;
    if (spinSpan) spinSpan.textContent = useNaiBg ? 'NAI API로 빈 배경 인페인팅 중…' : '계산 중…';
    $('#rtSpin').classList.add('show');
    const per = (await api('per_get', p)) || {};
    curPer = per;
    $('#perOffBody').checked = !!per.off;
    const fxSend = Object.assign({}, fx, {
      colors,
      per,
      use_nai_bg: useNaiBg,
      nai_model: ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-4-5-full',
    });
    const r = await api('preview', p, params, 1600, true, fxSend, quality);
    if (mySeq !== reqSeq) return;
    $('#rtSpin').classList.remove('show');
    if (spinSpan) spinSpan.textContent = '계산 중…';
    if (!r || r.stale) return;
    if (r.error) { toast('미리보기 오류: ' + r.error, 'bad'); return; }

    natW = r.w || 0;
    natH = r.h || 0;
    autoHeadC = r.head_c || null;
    autoSh = r.sh || null;
    shUnsure = !!r.sh_unsure;

    $('#rtAfterImg').src = r.after;
    $('#rtSideAfter').src = r.after;
    if (r.before) {
      $('#rtBeforeImg').src = r.before;
      $('#rtSideBefore').src = r.before;
    }
    const tags = [];
    if (r.who) tags.push(`캐릭터: ${r.who}`);
    if (r.nose === 'noface') tags.push('코 광택: 얼굴 미검출');
    else if (r.nose && r.nose.startsWith('fixed:')) tags.push(`광택 ${r.nose.split(':')[1]}곳 제거`);
    if (r.widen_warn) tags.push(`어깨: ${r.widen_warn}`);
    $('#rtStatusBadge').textContent = tags.join(' · ');
    $('#rtWhoTag').textContent = r.who || '';
    if (r.who && colors[r.who] && !curChar) {
      curChar = r.who;
      renderCharSection();
    }
    if (useNaiBg) toast('NAI 빈 배경 메우기 미리보기 완료!', 'good');
    syncViewButtons();
    updatePinUI();
    zoomer.applySplit();
  }

  async function selectPath(path) {
    APP.curPath = path;
    curPer = {}; eyeBrushStrokes = []; eyeBrushPainting = false; autoHeadC = null; autoSh = null; shUnsure = false;
    syncStripActive();
    if (!path) {
      $('#rtFileName').textContent = '이미지 선택 없음';
      $('#rtCounter').textContent = '';
      syncViewButtons();
      return;
    }
    const idx = APP.files.findIndex(f => f.path === path);
    $('#rtFileName').textContent = path.split(/[\\/]/).pop();
    $('#rtCounter').textContent = idx >= 0 ? `${idx + 1} / ${APP.files.length}` : '';
    zoomer.fit();
    syncViewButtons();
    schedulePreview(false);
  }

  async function refreshVersion() {
    if (opts.mode !== 'inplace') return;
    try {
      const v = await api('suggest_version', APP.recursive);
      if (v) {
        opts.version = v;
        if ($('#optVer')) $('#optVer').value = v;
        renderExportPills();
      }
    } catch (_) {}
  }

  async function startBatch() {
    const activeN = APP.files.filter(f => !APP.excluded.has(f.path)).length;
    if (!activeN) return;
    if (opts.mode === 'inplace') await refreshVersion();
    const modeDesc = opts.mode === 'inplace'
      ? `원본 덮어쓰기 (각 폴더 이전\\${opts.version}에 자동 백업)`
      : (opts.out_dir ? `저장 위치: ${opts.out_dir}` : '새 폴더(폴더명_보정)에 저장');
    const ok = await ask('일괄 처리 시작', `${activeN}장을 처리할까요?\n- 프리셋: ${curPreset}\n- 2배 확대: ${opts.upscale ? 'ON' : 'OFF'}\n- ${modeDesc}`, { okText: `${activeN}장 처리 시작` });
    if (!ok) return;

    const fullOpts = Object.assign({}, opts, fx, {
      colors,
      nai_model: ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-4-5-full',
    });
    delete fullOpts.show_mask;
    showRunModal(`${activeN}장 일괄 보정 중…`);
    const started = await api('start', params, fullOpts);
    if (!started) { $('#runScrim').classList.remove('show'); toast('처리할 이미지가 없거나 이미 실행 중이에요', 'bad'); }
  }

  let _saveT = null;
  function saveLastSoon() {
    clearTimeout(_saveT);
    _saveT = setTimeout(() => {
      const fxClean = Object.assign({}, fx); delete fxClean.show_mask;
      api('save_last', { preset: curPreset, params, fx: fxClean, opts, view: viewMode });
    }, 350);
  }

  function setHoldOrig(on) {
    if (!zoomer) return;
    if (viewMode === 'after' && $('#rtBeforeClip')) {
      $('#rtBeforeClip').classList.toggle('hidden', !on);
    }
    zoomer.setHoldOrig(on);
  }

  function onKeyDown(e) {
    if (pinMode === 'eye_brush') {
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); if (e.shiftKey) redoEyeBrush(); else undoEyeBrush(); return; }
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); redoEyeBrush(); return; }
      if (e.code === 'Escape') {
        e.preventDefault();
        pinMode = null;
        const cur = $('#rtBrushCursor');
        if (cur) cur.style.display = 'none';
        updatePinUI();
        return;
      }
      if (e.code === 'KeyB') { e.preventDefault(); setEyeBrushTool('paint'); return; }
      if (e.code === 'KeyE') { e.preventDefault(); setEyeBrushTool('erase'); return; }
      if (e.code === 'BracketLeft') {
        e.preventDefault();
        const step = eyeBrushPct <= 1.0 ? 0.1 : (eyeBrushPct <= 3.0 ? 0.25 : 0.5);
        setEyeBrushSize(eyeBrushPct - step);
        return;
      }
      if (e.code === 'BracketRight') {
        e.preventDefault();
        const step = eyeBrushPct < 1.0 ? 0.1 : (eyeBrushPct < 3.0 ? 0.25 : 0.5);
        setEyeBrushSize(eyeBrushPct + step);
        return;
      }
    }
    if (e.code === 'KeyP' || e.code === 'Backslash') { e.preventDefault(); setHoldOrig(true); return; }
    if (e.key === '+' || e.key === '=') { zoomer.setScale(zoomer.scale * 1.25); updateEyeBrushCursor(); return; }
    if (e.key === '-') { zoomer.setScale(zoomer.scale / 1.25); updateEyeBrushCursor(); return; }
    if (e.key === '0') { zoomer.fit(); updateEyeBrushCursor(); return; }
    if (e.key === '1') { zoomer.oneToOne(natW); updateEyeBrushCursor(); return; }
    if (e.key.toLowerCase() === 'x' && APP.curPath) { toggleExcludePath(APP.curPath); return; }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const idx = APP.files.findIndex(f => f.path === APP.curPath);
      if (idx < 0) return;
      const nxt = APP.files[(idx + (e.key === 'ArrowRight' ? 1 : -1) + APP.files.length) % APP.files.length];
      if (nxt) selectPath(nxt.path);
    }
  }

  function syncUserPresets(nextUserPresets) {
    userPresets = JSON.parse(JSON.stringify(nextUserPresets || {}));
    if (!(curPreset in presets) && !(curPreset in userPresets)) curPreset = '블루 뉴트럴';
    renderPresets();
  }

  return {
    init,
    onEnter: () => { syncFolderScope(); updateBatchButton(); refreshVersion(); selectPath(APP.curPath); },
    onFilesChanged: () => { syncFolderScope(); updateBatchButton(); refreshVersion(); if (APP.tab === 'retouch') selectPath(APP.curPath); },
    refreshVersion,
    selectPath,
    syncFolderScope,
    syncUserPresets,
    updateBatchButton,
    setHoldOrig,
    onKeyDown,
  };
})();
