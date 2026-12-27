/* ⓪ 출력 (NAI 오토세이버 v1.22.2 Direct API 통합 + 다중 API 동시 병렬 생성 스튜디오) */
window.NAI_REFS = (() => {
  const MODES_V5 = [
    { id: 'character&style', label: '캐릭터 + 화풍' },
    { id: 'character', label: '캐릭터만' },
    { id: 'style', label: '화풍만' },
    { id: 'outfit', label: '의상만' },
  ];
  const MODES_V45 = [
    { id: 'character&style', label: '캐릭터 + 화풍' },
    { id: 'character', label: '캐릭터만' },
    { id: 'style', label: '화풍만' },
  ];
  const MODES = MODES_V5;
  const MAX_REFS = 16;
  const thumbCache = new Map();

  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  function escAt(v) {
    return escHtml(v).replace(/"/g, '&quot;');
  }
  function clampNum(v, lo, hi, def) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.round(Math.max(lo, Math.min(hi, n)) * 100) / 100;
  }

  // 공식 NovelAI V5 슬라이더 트랙: 0 ~ 5 범위에서 트랙 정중앙(50% = 40/80)이 1.00
  function v5StrengthToTick(st) {
    const n = Number(st);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n <= 1) return Math.round(n * 40);
    return Math.min(80, Math.round(40 + (n - 1) * 10));
  }
  function v5TickToStrength(tick) {
    const t = Math.max(0, Math.min(80, Number(tick) || 0));
    if (t <= 40) return Math.round((t / 40) * 20) / 20;       // 좌측 절반: 0.00 ~ 1.00 (0.05 간격)
    return Math.round((1 + (t - 40) * 0.1) * 100) / 100;      // 우측 절반: 1.00 ~ 5.00 (0.10 간격)
  }

  function resolveModelSpec(modelId, effort = '', extra = {}) {
    const raw = String(modelId || 'nai-diffusion-5-full').trim().toLowerCase();
    const eff = String(effort || '').trim().toLowerCase();
    const isInpaintMask = Boolean(extra && extra.hasInpaintMask);

    let family = 'v5';
    const isMedium = eff === 'medium' || raw.endsWith('-medium') || raw === '5_med' || raw === 'v5_med';
    if (raw.startsWith('nai-diffusion-3') || raw.startsWith('nai-diffusion-furry-3') || raw === '3' || raw === 'v3') {
      family = 'v3';
    } else if (raw.startsWith('nai-diffusion-4-5') || raw === '4.5' || raw === 'v4.5' || raw === '4.5c' || raw === '4-5') {
      family = 'v4.5';
    } else if (raw.startsWith('nai-diffusion-4') || raw === '4' || raw === 'v4' || raw === '4c') {
      family = 'v4';
    }

    if (family === 'v5') {
      if (isMedium) {
        return {
          family: 'v5',
          supported: false,
          badgeText: 'V5 Medium (미지원)',
          warnText: '⚠ V5 Effort Medium은 레퍼런스 이미지를 지원하지 않습니다. Effort High 또는 V5 Curated에서 적용됩니다.',
          hasOutfit: true,
          hasKeepOutfit: true,
          hasFidelity: false,
          strengthMax: 5.0,
          maxCount: MAX_REFS,
        };
      }
      if (isInpaintMask) {
        return {
          family: 'v5',
          supported: false,
          badgeText: 'V5 인페인트 (미지원)',
          warnText: '⚠ V5는 마스크 부분 인페인트에 레퍼런스를 지원하지 않습니다. (마스크를 지워 전체 i2i/새로 뽑기로 쓰거나 V4.5로 전환해 주세요)',
          hasOutfit: true,
          hasKeepOutfit: true,
          hasFidelity: false,
          strengthMax: 5.0,
          maxCount: MAX_REFS,
        };
      }
      return {
        family: 'v5',
        supported: true,
        badgeText: 'V5 전용 (강도 0~5 · 의상)',
        warnText: '',
        hasOutfit: true,
        hasKeepOutfit: true,
        hasFidelity: false,
        strengthMax: 5.0,
        maxCount: MAX_REFS,
      };
    }

    if (family === 'v4.5') {
      return {
        family: 'v4.5',
        supported: true,
        badgeText: 'V4.5 전용 (강도 · 충실도)',
        warnText: '',
        hasOutfit: false,
        hasKeepOutfit: false,
        hasFidelity: true,
        strengthMax: 1.0,
        maxCount: MAX_REFS,
      };
    }

    const vName = family === 'v3' ? 'V3' : 'V4.0';
    return {
      family,
      supported: false,
      badgeText: `${vName} (미지원)`,
      warnText: `⚠ ${vName} 모델은 Precise Reference(레퍼런스 이미지)를 지원하지 않아 생성 시 적용되지 않습니다. (V4.5 · V5 전용)`,
      hasOutfit: false,
      hasKeepOutfit: false,
      hasFidelity: false,
      strengthMax: 1.0,
      maxCount: MAX_REFS,
    };
  }

  function parseModeAndKeep(r) {
    const modeRaw = String((r && r.mode) || 'character&style').trim().toLowerCase();
    const keepExplicit = (r && typeof r.keepOutfit === 'boolean')
      ? r.keepOutfit
      : ((r && typeof r.preferSameOutfit === 'boolean') ? r.preferSameOutfit : null);

    if (modeRaw === 'character_mainoutfit') {
      return { mode: 'character', keepOutfit: keepExplicit !== null ? keepExplicit : true };
    }
    if (modeRaw === 'character&style_anyoutfit') {
      return { mode: 'character&style', keepOutfit: keepExplicit !== null ? keepExplicit : false };
    }
    if (modeRaw === 'outfit' || modeRaw === 'costume') {
      return { mode: 'outfit', keepOutfit: false };
    }
    if (modeRaw === 'character') {
      return { mode: 'character', keepOutfit: keepExplicit !== null ? keepExplicit : false };
    }
    if (modeRaw === 'style') {
      return { mode: 'style', keepOutfit: false };
    }
    return { mode: 'character&style', keepOutfit: keepExplicit !== null ? keepExplicit : true };
  }

  function normalizeEntry(r) {
    if (!r) return null;
    if (typeof r === 'string') {
      const p = r.trim();
      if (!p) return null;
      return {
        path: p,
        name: p.split(/[\\/]/).pop() || '레퍼런스',
        enabled: true,
        mode: 'character&style',
        keepOutfit: true,
        strength: 1.0,
        fidelity: 1.0,
      };
    }
    if (typeof r !== 'object') return null;
    const path = String(r.path || '').trim();
    const dataUrl = !path && r.dataUrl ? String(r.dataUrl) : '';
    const b64 = !path && !dataUrl && r.b64 ? String(r.b64) : '';
    if (!path && !dataUrl && !b64) return null;
    if (path && r.thumb) thumbCache.set(path, r.thumb);
    const mk = parseModeAndKeep(r);
    const out = {
      path,
      name: String(r.name || (path ? path.split(/[\\/]/).pop() : '레퍼런스')).trim() || '레퍼런스',
      enabled: r.enabled !== false,
      mode: mk.mode,
      keepOutfit: mk.keepOutfit,
      strength: clampNum(r.strength, -5.0, 5.0, 1.0),
      fidelity: clampNum(r.fidelity, 0.0, 1.0, 1.0),
    };
    if (dataUrl) out.dataUrl = dataUrl;
    if (b64) out.b64 = b64;
    if (!path && r.thumb) out.thumb = String(r.thumb);
    if (r.parked && !out.enabled) out.parked = true;   // [전체] 스위치로 잠시 꺼 둔 것 (다시 켤 때 이것만 켬)
    return out;
  }

  function normalizeList(arr, maxCount = MAX_REFS) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const raw of arr) {
      if (out.length >= maxCount) break;
      const e = normalizeEntry(raw);
      if (e) out.push(e);
    }
    return out;
  }

  // 배열 참조와 기존 항목 객체 참조를 그대로 유지해 화면에 바인딩된 DOM 핸들러가 끊기지 않게 함
  function normalizeInPlace(arr, maxCount = MAX_REFS) {
    if (!Array.isArray(arr)) return [];
    let writeIdx = 0;
    for (let i = 0; i < arr.length && writeIdx < maxCount; i++) {
      const raw = arr[i];
      const norm = normalizeEntry(raw);
      if (!norm) continue;
      if (raw && typeof raw === 'object') {
        Object.keys(raw).forEach(k => {
          if (!(k in norm)) delete raw[k];
        });
        Object.assign(raw, norm);
        arr[writeIdx++] = raw;
      } else {
        arr[writeIdx++] = norm;
      }
    }
    arr.length = writeIdx;
    return arr;
  }

  function activeCount(arr) {
    if (!Array.isArray(arr)) return 0;
    let n = 0;
    for (const r of arr) {
      if (r && r.enabled !== false && (r.path || r.dataUrl || r.b64)) n++;
    }
    return n;
  }

  /* 전체 켜기/끄기. 끌 때는 켜져 있던 것에 표시(parked)를 남겨서, 다시 켤 때 원래 켜져 있던 것만 켜요.
   * 하나하나 직접 꺼 둔 것은 그대로 꺼진 채로 남아요. 표시가 하나도 없으면(전부 직접 끈 경우) 전부 켜요. */
  function setAllEnabled(arr, on) {
    if (!Array.isArray(arr)) return;
    const items = arr.filter(r => r && typeof r === 'object');
    if (on) {
      const parked = items.filter(r => r.parked);
      (parked.length ? parked : items).forEach(r => { r.enabled = true; });
      items.forEach(r => { delete r.parked; });
    } else {
      items.forEach(r => { if (r.enabled !== false) { r.enabled = false; r.parked = true; } });
    }
  }

  function addPathsTo(targetArr, items, maxCount = MAX_REFS) {
    if (!Array.isArray(targetArr) || !Array.isArray(items)) return 0;
    let added = 0;
    for (const raw of items) {
      const e = normalizeEntry(raw);
      if (!e) continue;
      if (raw && typeof raw === 'object' && raw.path && raw.thumb) {
        thumbCache.set(String(raw.path).trim(), raw.thumb);
      }
      const key = e.path || e.dataUrl || e.b64;
      const exist = targetArr.find(x => (x.path || x.dataUrl || x.b64) === key);
      if (exist) {
        exist.enabled = true;
        delete exist.parked;
        continue;
      }
      if (targetArr.length >= maxCount) break;
      targetArr.push(e);
      added++;
    }
    return added;
  }

  function readBlobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(fr.error || new Error('FileReader 실패'));
      fr.readAsDataURL(blob);
    });
  }

  async function ingestBlobFilesTo(targetArr, fileList, maxCount = MAX_REFS) {
    if (!Array.isArray(targetArr) || !fileList) return 0;
    const files = Array.from(fileList).filter(f => f && ((f.type && f.type.startsWith('image/')) || /\.(webp|png|jpe?g|jfif|bmp)$/i.test(f.name || '')));
    if (!files.length) return 0;
    if (targetArr.length >= maxCount) {
      if (typeof toast === 'function') toast(`레퍼런스 이미지는 최대 ${maxCount}장까지 추가할 수 있어요`, 'bad');
      return 0;
    }
    const items = [];
    for (const f of files) {
      if (targetArr.length + items.length >= maxCount) break;
      try {
        const dataUrl = await readBlobAsDataUrl(f);
        if (dataUrl) {
          items.push({
            name: String(f.name || `클립보드_${Date.now().toString(36).slice(-4)}`).replace(/\.(webp|png|jpe?g|jfif|bmp)$/i, '') || '레퍼런스',
            dataUrl,
            thumb: dataUrl,
            enabled: true,
            mode: 'character&style',
            keepOutfit: true,
            strength: 1.0,
            fidelity: 1.0,
          });
        }
      } catch (_) {}
    }
    return addPathsTo(targetArr, items, maxCount);
  }

  async function pickInto(targetArr, maxCount = MAX_REFS) {
    if (!Array.isArray(targetArr)) return 0;
    if (targetArr.length >= maxCount) {
      if (typeof toast === 'function') toast(`레퍼런스 이미지는 최대 ${maxCount}장까지 추가할 수 있어요`, 'bad');
      return 0;
    }
    const r = await api('nai_pick_ref_files');
    if (!r || r.cancelled) return 0;
    const list = Array.isArray(r.files) ? r.files : (Array.isArray(r.items) ? r.items : []);
    if (!r.ok || !list.length) return 0;
    return addPathsTo(targetArr, list, maxCount);
  }

  async function hydrateThumbsInContainer(container, refsArr) {
    if (!container || !Array.isArray(refsArr) || !refsArr.length) return;
    const need = [...new Set(refsArr.map(r => r && r.path).filter(p => p && !thumbCache.has(p)))];
    if (!need.length) return;
    try {
      const r = await api('nai_ref_thumbs', need);
      if (!r || !r.ok) return;
      const thumbs = r.thumbs || {};
      const missingSet = new Set(r.missing || []);
      Object.entries(thumbs).forEach(([p, url]) => {
        if (url) thumbCache.set(p, url);
      });
      missingSet.forEach(p => thumbCache.set(p, '__missing__'));
      container.querySelectorAll('.nai-ref-thumb[data-rpath]').forEach(box => {
        const p = box.dataset.rpath;
        const hit = thumbCache.get(p);
        if (!hit) return;
        if (hit === '__missing__') {
          box.innerHTML = '<span title="원본 파일을 찾을 수 없음">없음</span>';
        } else {
          box.innerHTML = `<img src="${escAt(hit)}" alt="">`;
        }
      });
    } catch (_) {}
  }

  function resolveImmediateThumb(r) {
    if (!r) return '';
    if (r.path && thumbCache.has(r.path)) return thumbCache.get(r.path);
    if (r.thumb) return r.thumb;
    if (r.dataUrl) return r.dataUrl;
    if (r.b64) return `data:image/png;base64,${r.b64}`;
    return '';
  }

  function bindRefValueEdit(valEl, getCur, minV, maxV, onApply) {
    if (!valEl) return;
    valEl.onclick = e => {
      e.stopPropagation();
      if (valEl.querySelector('input')) return;
      const curVal = Number(getCur());
      const origTxt = valEl.textContent;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'sl-val-edit';
      inp.value = Number.isFinite(curVal) ? String(Math.round(curVal * 100) / 100) : '1';
      inp.title = `${minV} ~ ${maxV} 입력 후 Enter (Esc 취소)`;
      valEl.textContent = '';
      valEl.appendChild(inp);
      inp.focus();
      inp.select();
      let done = false;
      const commit = apply => {
        if (done) return;
        done = true;
        const raw = inp.value.trim();
        inp.remove();
        if (!apply || raw === '' || Number.isNaN(Number(raw))) {
          valEl.textContent = origTxt;
          return;
        }
        const next = clampNum(Number(raw), minV, maxV, 1.0);
        onApply(next);
      };
      inp.onkeydown = ev => {
        if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
      };
      inp.onblur = () => commit(true);
    };
  }

  function renderList(container, refsArr, onChange, opts = {}) {
    if (!container) return;
    const list = Array.isArray(refsArr) ? refsArr : [];
    const curModel = typeof opts.getModel === 'function' ? opts.getModel() : opts.model;
    const curEffort = typeof opts.getEffort === 'function' ? opts.getEffort() : opts.effort;
    const hasInpaintMask = typeof opts.getHasInpaintMask === 'function' ? opts.getHasInpaintMask() : Boolean(opts.hasInpaintMask);
    const spec = resolveModelSpec(curModel, curEffort, { hasInpaintMask });
    const isV5 = spec.family === 'v5';

    const dropBox = container.closest('.out-ref-subbox, #naiRefSec') || container;
    dropBox._naiRefDrop = async ({ paths, files } = {}) => {
      let added = 0;
      const imgPaths = (Array.isArray(paths) ? paths : []).filter(p => /\.(webp|png|jpe?g|jfif|bmp)$/i.test(String(p || '')));
      if (imgPaths.length) {
        added = addPathsTo(list, imgPaths, MAX_REFS);
      } else if (files && files.length) {
        added = await ingestBlobFilesTo(list, files, MAX_REFS);
      }
      if (added > 0) {
        renderList(container, list, onChange, opts);
        if (onChange) onChange();
        if (typeof toast === 'function') toast(`레퍼런스 이미지 ${added}장을 추가했어요`, 'good');
        return true;
      }
      if (imgPaths.length || (files && files.length)) {
        renderList(container, list, onChange, opts);
        if (onChange) onChange();
        if (typeof toast === 'function') toast('이미 등록된 레퍼런스 이미지입니다 (활성화됨)', 'good');
        return true;
      }
      return false;
    };
    if (opts.clearBtn) {
      opts.clearBtn.classList.toggle('hidden', list.length === 0);
    }
    if (!list.length) {
      const msg = opts.inheritedText || opts.emptyText || '추가된 레퍼런스 이미지가 없습니다. 캐릭터 시트나 화풍 그림을 추가해 고정할 수 있어요.';
      const warnHtml = spec.warnText ? `<div class="nai-ref-warn" style="margin-bottom:4px;">${escHtml(spec.warnText)}</div>` : '';
      container.innerHTML = `${warnHtml}<div class="nai-ref-empty">${escHtml(msg)}</div>`;
      return;
    }

    const nOn = activeCount(list);
    const skippedOutfitCnt = (!isV5 && spec.family === 'v4.5')
      ? list.filter(r => r && r.enabled !== false && r.mode === 'outfit').length
      : 0;
    const effOn = Math.max(0, nOn - skippedOutfitCnt);
    const verCls = !spec.supported ? 'off' : (isV5 ? 'v5' : 'v45');
    let countTxt = nOn > 0 ? `${list.length}장 중 ${effOn}장 사용` : `${list.length}장 모두 꺼짐`;
    if (skippedOutfitCnt > 0) countTxt += ` (의상 ${skippedOutfitCnt}장 제외)`;

    const head = `
      <div class="nai-ref-all">
        <div class="row" style="gap:6px;flex-wrap:wrap;">
          <label class="sw" data-tip="레퍼런스 이미지를 한 번에 켜고 꺼요. 껐다가 다시 켜면 원래 켜져 있던 것만 켜져요"><input type="checkbox" class="sw-inp ref-all" ${nOn > 0 ? 'checked' : ''}><span>레퍼런스 사용</span></label>
          <span class="nai-ref-ver ${verCls}">${escHtml(spec.badgeText)}</span>
        </div>
        <span class="tiny">${escHtml(countTxt)}</span>
      </div>
      ${spec.warnText ? `<div class="nai-ref-warn">${escHtml(spec.warnText)}</div>` : ''}`;

    container.innerHTML = head + list.map((r, idx) => {
      const th = resolveImmediateThumb(r);
      let thumbInner = '<span>…</span>';
      if (th === '__missing__') thumbInner = '<span title="원본 파일을 찾을 수 없음">없음</span>';
      else if (th) thumbInner = `<img src="${escAt(th)}" alt="">`;

      const on = r.enabled !== false;
      const modeList = isV5 ? MODES_V5 : MODES_V45;
      const isOutfitOnV45 = !isV5 && r.mode === 'outfit';
      let modeOpts = modeList.map(m =>
        `<option value="${escAt(m.id)}" ${r.mode === m.id ? 'selected' : ''}>${escHtml(m.label)}</option>`
      ).join('');
      if (isOutfitOnV45) {
        modeOpts += `<option value="outfit" selected disabled>의상만 (V5 전용 · 제외됨)</option>`;
      }

      const showKeepChk = isV5 && (r.mode === 'character&style' || r.mode === 'character');
      const keepChecked = typeof r.keepOutfit === 'boolean' ? r.keepOutfit : (r.mode === 'character&style');
      const keepHtml = showKeepChk
        ? `<label class="nai-ref-keep" title="켜면 레퍼런스 인물의 의상까지 유지하고, 끄면 프롬프트로 다른 옷을 입히기 쉬워집니다 (V5 Prefer same outfit)"><input type="checkbox" class="out-q-chk ref-keep" ${keepChecked ? 'checked' : ''}><span>같은 의상 유지</span></label>`
        : '';
      const skipNoteHtml = isOutfitOnV45
        ? `<div class="nai-ref-skip-note">V4.5는 의상 레퍼런스를 지원하지 않아 생성 시 이 카드는 건너뜁니다.</div>`
        : '';

      if (isV5) {
        const stValV5 = clampNum(r.strength, -5.0, 5.0, 1.0);
        const tick = v5StrengthToTick(stValV5);
        return `
          <div class="nai-ref-card ${on ? '' : 'is-off'} ${!spec.supported ? 'is-skipped' : ''}" data-ridx="${idx}">
            <div class="nai-ref-head">
              <div class="nai-ref-thumb" ${r.path ? `data-rpath="${escAt(r.path)}"` : ''}>${thumbInner}</div>
              <div class="nai-ref-body">
                <div class="nai-ref-top">
                  <input type="checkbox" class="out-q-chk ref-en" ${on ? 'checked' : ''} title="이 레퍼런스 이미지 켜기/끄기">
                  <span class="nai-ref-name" title="${escAt(r.path || r.name)}">${escHtml(r.name || `레퍼런스 ${idx + 1}`)}</span>
                  <button type="button" class="nai-ref-del" title="레퍼런스 제거">×</button>
                </div>
                <div class="nai-ref-mode-row">
                  <select class="nai-ref-mode">${modeOpts}</select>
                  ${keepHtml}
                </div>
              </div>
            </div>
            <div class="row nai-ref-sl">
              <span class="nai-ref-lbl" title="V5 레퍼런스 강도 0~5 (트랙 중앙=1.00 · 막대 더블클릭: 1.00 초기화 · 숫자 클릭: -5.00~5.00 입력)">강도</span>
              <div class="nai-ref-track-wrap">
                <input type="range" class="ref-str" min="0" max="80" step="1" value="${tick}">
                <span class="nai-ref-mid-tick" title="중앙 1.00"></span>
              </div>
              <span class="sl-val nai-ref-val v-str" data-custom-edit="1" title="눌러서 숫자 직접 입력 (-5.00 ~ 5.00)">${stValV5.toFixed(2)}</span>
            </div>
          </div>`;
      }

      const stVal45 = clampNum(r.strength, 0.0, 1.0, 1.0);
      const fdVal45 = clampNum(r.fidelity, 0.0, 1.0, 1.0);
      const clampedHint = (Number(r.strength) > 1.0 || Number(r.strength) < 0.0)
        ? ` (V5 저장값 ${Number(r.strength).toFixed(2)} → V4.5 범위 0~1로 적용)`
        : '';

      return `
        <div class="nai-ref-card ${on ? '' : 'is-off'} ${(!spec.supported || isOutfitOnV45) ? 'is-skipped' : ''}" data-ridx="${idx}">
          <div class="nai-ref-head">
            <div class="nai-ref-thumb" ${r.path ? `data-rpath="${escAt(r.path)}"` : ''}>${thumbInner}</div>
            <div class="nai-ref-body">
              <div class="nai-ref-top">
                <input type="checkbox" class="out-q-chk ref-en" ${on ? 'checked' : ''} title="이 레퍼런스 이미지 켜기/끄기">
                <span class="nai-ref-name" title="${escAt(r.path || r.name)}">${escHtml(r.name || `레퍼런스 ${idx + 1}`)}</span>
                <button type="button" class="nai-ref-del" title="레퍼런스 제거">×</button>
              </div>
              <div class="nai-ref-mode-row">
                <select class="nai-ref-mode">${modeOpts}</select>
              </div>
            </div>
          </div>
          ${skipNoteHtml}
          <div class="row nai-ref-sl">
            <span class="nai-ref-lbl" title="V4.5 레퍼런스 반영 강도 0~1 (막대 더블클릭: 1.00)${escAt(clampedHint)}">강도</span>
            <input type="range" class="ref-str" min="0" max="1" step="0.05" value="${stVal45}">
            <span class="sl-val nai-ref-val v-str" data-custom-edit="1" title="눌러서 숫자 입력 (0.00 ~ 1.00)">${stVal45.toFixed(2)}</span>
          </div>
          <div class="row nai-ref-sl">
            <span class="nai-ref-lbl" title="V4.5 원본 디테일·의상 충실도 Fidelity 0~1 (막대 더블클릭: 1.00)">충실도</span>
            <input type="range" class="ref-fid" min="0" max="1" step="0.05" value="${fdVal45}">
            <span class="sl-val nai-ref-val v-fid" data-custom-edit="1" title="눌러서 숫자 입력 (0.00 ~ 1.00)">${fdVal45.toFixed(2)}</span>
          </div>
        </div>`;
    }).join('');

    const rerender = () => {
      renderList(container, list, onChange, opts);
      if (onChange) onChange();
    };
    const swAll = container.querySelector('.ref-all');
    if (swAll) swAll.onchange = () => { setAllEnabled(list, swAll.checked); rerender(); };

    container.querySelectorAll('.nai-ref-card').forEach(card => {
      const idx = parseInt(card.dataset.ridx, 10);
      const item = list[idx];
      if (!item) return;

      const chk = card.querySelector('.ref-en');
      const sel = card.querySelector('.nai-ref-mode');
      const chkKeep = card.querySelector('.ref-keep');
      const slStr = card.querySelector('.ref-str');
      const vStr = card.querySelector('.v-str');
      const slFid = card.querySelector('.ref-fid');
      const vFid = card.querySelector('.v-fid');
      const btnDel = card.querySelector('.nai-ref-del');

      chk.onchange = () => {
        item.enabled = chk.checked;
        delete item.parked;          // 직접 켜거나 끈 것은 [전체] 스위치가 기억해 둔 상태에서 뺌
        rerender();
      };
      sel.onchange = () => {
        const nextMode = sel.value;
        item.mode = nextMode;
        // 공식 NovelAI V5 기본값과 동일하게: 캐릭터+화풍은 같은 의상 유지 ON, 캐릭터만은 OFF로 시작
        if (nextMode === 'character&style') item.keepOutfit = true;
        else if (nextMode === 'character') item.keepOutfit = false;
        else item.keepOutfit = false;
        rerender();
      };
      if (chkKeep) {
        chkKeep.onchange = () => {
          item.keepOutfit = chkKeep.checked;
          if (onChange) onChange();
        };
      }
      if (isV5) {
        slStr.oninput = () => {
          item.strength = v5TickToStrength(slStr.value);
          vStr.textContent = item.strength.toFixed(2);
          if (window.syncRangeFill) window.syncRangeFill(slStr);
          if (onChange) onChange();
        };
        slStr.ondblclick = () => {
          slStr.value = '40';
          slStr.dispatchEvent(new Event('input'));
        };
        bindRefValueEdit(vStr, () => clampNum(item.strength, -5.0, 5.0, 1.0), -5.0, 5.0, next => {
          item.strength = next;
          vStr.textContent = next.toFixed(2);
          slStr.value = String(v5StrengthToTick(next));
          if (window.syncRangeFill) window.syncRangeFill(slStr);
          if (onChange) onChange();
        });
      } else {
        slStr.oninput = () => {
          item.strength = clampNum(slStr.value, 0.0, 1.0, 1.0);
          vStr.textContent = item.strength.toFixed(2);
          if (window.syncRangeFill) window.syncRangeFill(slStr);
          if (onChange) onChange();
        };
        slStr.ondblclick = () => {
          slStr.value = '1';
          slStr.dispatchEvent(new Event('input'));
        };
        bindRefValueEdit(vStr, () => clampNum(item.strength, 0.0, 1.0, 1.0), 0.0, 1.0, next => {
          item.strength = next;
          vStr.textContent = next.toFixed(2);
          slStr.value = String(next);
          if (window.syncRangeFill) window.syncRangeFill(slStr);
          if (onChange) onChange();
        });
        if (slFid && vFid) {
          slFid.oninput = () => {
            item.fidelity = clampNum(slFid.value, 0.0, 1.0, 1.0);
            vFid.textContent = item.fidelity.toFixed(2);
            if (window.syncRangeFill) window.syncRangeFill(slFid);
            if (onChange) onChange();
          };
          slFid.ondblclick = () => {
            slFid.value = '1';
            slFid.dispatchEvent(new Event('input'));
          };
          bindRefValueEdit(vFid, () => clampNum(item.fidelity, 0.0, 1.0, 1.0), 0.0, 1.0, next => {
            item.fidelity = next;
            vFid.textContent = next.toFixed(2);
            slFid.value = String(next);
            if (window.syncRangeFill) window.syncRangeFill(slFid);
            if (onChange) onChange();
          });
        }
      }
      btnDel.onclick = () => {
        list.splice(idx, 1);
        rerender();
      };
    });

    if (window.syncAllRangeFills) window.syncAllRangeFills();
    hydrateThumbsInContainer(container, list);
  }

  return {
    MODES,
    MODES_V5,
    MODES_V45,
    MAX_REFS,
    resolveModelSpec,
    normalizeEntry,
    normalizeList,
    normalizeInPlace,
    activeCount,
    setAllEnabled,
    addPathsTo,
    ingestBlobFilesTo,
    pickInto,
    renderList,
  };
})();

window.OUTPUT = (() => {
  let keys = [];
  let models = [];
  let resolutions = {};
  let samplers = [];
  let noiseSchedules = [];
  let st = null;
  let runner = { running: false, workers: [], recent: [], done: 0, total: 0 };

  let saveTimer = null;
  let cullSyncTimer = null;

  // 조합 생성기 편집 상태
  let genActiveChar = 0;
  let genSel = { type: null, index: -1 }; // null(공통 베이스) | 'char' | 'bg' | 'emo'
  let genEmoTwoUp = '';

  // 대기열 선택 항목 & 다중 체크
  let selQueueId = null;
  let checkedQueueIds = new Set();
  let lastQueueChkIdx = -1;

  // 폴더 i2i · 기록 재생성 목록
  let i2iEntries = [];
  let regenData = { items: [], charSummary: {}, modelSummary: {} };
  let regenLoadedOnce = false;

  // 조합 2인 행동 방향 기억 & 일괄 표정 편집 토글
  let lastActDir = 'both';
  let bulkEmoOpen = false;

  // 프롬프트 메모 상태
  let selMemoId = null;
  let memoView = 'edit'; // 'edit' | 'trash'
  let memoQuery = '';

  const koNumCollator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

  const NAME_PRESETS = [
    { id: 'cbe_sp', label: '{캐릭터}_{배경} {표정}', tpl: '{캐릭터}_{배경} {표정}', order: ['char', 'bg', 'emo'] },
    { id: 'cbe_', label: '{캐릭터}_{배경}_{표정}', tpl: '{캐릭터}_{배경}_{표정}', order: ['char', 'bg', 'emo'] },
    { id: 'ceb_', label: '{캐릭터}_{표정}_{배경}', tpl: '{캐릭터}_{표정}_{배경}', order: ['char', 'emo', 'bg'] },
    { id: 'ce_', label: '{캐릭터}_{표정}', tpl: '{캐릭터}_{표정}', order: ['char', 'emo', 'bg'] },
    { id: 'custom', label: '직접 쓰기…', tpl: '' },
  ];

  const ACTION_TAG_RE = /(^|,)\s*(source|target|mutual)#([^,]+)/gi;

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  function escAttr(v) {
    return esc(v).replace(/"/g, '&quot;');
  }

  function genId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function sanitizeFile(v, fb = 'NovelAI') {
    let s = String(v == null ? '' : v)
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
      .replace(/[. ]+$/, '')
      .trim();
    if (!s || s === '.' || s === '..') return fb;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s.split('.')[0])) s = '_' + s;
    return s || fb;
  }

  function stripCounter(name) {
    let s = String(name || '');
    for (;;) {
      let t = s.replace(/\s*\(\d+\)$/, '').replace(/\s*\[\d+\]$/, '').replace(/\s*-\s*(복사본|사본|copy)$/i, '');
      if (t === s && /[)\]]_\d+$/.test(s)) t = s.replace(/_\d+$/, '');
      if (t === s) return s.trim();
      s = t;
    }
  }

  function normScanKey(name) {
    return stripCounter(name).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function buildClientStatePayload() {
    if (!st) return {};
    ensureQueuesState();
    const payload = { ...st };
    if (st.i2i && typeof st.i2i === 'object') {
      const { doneMap, ...restI2i } = st.i2i;
      payload.i2i = restI2i;
    }
    if (st.regen && typeof st.regen === 'object') {
      const { doneMap, ...restRegen } = st.regen;
      payload.regen = restRegen;
    }
    if (runner.running && runner.mode === 'queue') {
      if (Array.isArray(st.queues)) {
        payload.queues = st.queues.map(q => {
          const { progress, ...restOpts } = (q.options || {});
          return { ...q, options: restOpts };
        });
      }
      if (st.queue && st.queue.options) {
        const { progress, ...restOpts } = st.queue.options;
        payload.queue = { ...st.queue, options: restOpts };
      }
    }
    return payload;
  }

  function scheduleSave(patch = null) {
    if (patch && st) {
      Object.assign(st, patch);
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!st) return;
      api('output_save_state', buildClientStatePayload()).catch(() => {});
    }, 280);
  }

  async function flushSave() {
    clearTimeout(saveTimer);
    if (!st) return;
    await api('output_save_state', buildClientStatePayload());
  }

  const _soundPool = {};
  let _audioCtx = null;

  function playSynthFallback(kind = 'stop', vol = 0.6) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!_audioCtx) _audioCtx = new Ctx();
      if (_audioCtx.state === 'suspended') _audioCtx.resume().catch(() => {});
      const notes = kind === 'start' ? [523.25, 659.25] : [523.25, 659.25, 783.99];
      const peak = Math.max(0.01, Math.min(0.35, 0.22 * vol));
      notes.forEach((freq, idx) => {
        const osc = _audioCtx.createOscillator();
        const gain = _audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t0 = _audioCtx.currentTime + idx * 0.11;
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35);
        osc.connect(gain);
        gain.connect(_audioCtx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.36);
      });
    } catch (_) {}
  }

  function playOutputSound(kind = 'stop', force = false) {
    const s = (st && st.settings) || {};
    if (!force && s.soundNotify === false) return;
    const vol = Math.max(0, Math.min(1, Number(s.soundVolume ?? 0.6)));
    if (vol <= 0 && !force) return;
    const effVol = vol > 0 ? vol : 0.6;
    const file = kind === 'start' ? 'assets/start.mp3' : 'assets/stop.mp3';
    try {
      let aud = _soundPool[file];
      if (!aud) {
        aud = new Audio(file);
        aud.preload = 'auto';
        _soundPool[file] = aud;
      }
      aud.pause();
      aud.currentTime = 0;
      aud.volume = effVol;
      const p = aud.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => playSynthFallback(kind, effVol));
      }
    } catch (_) {
      playSynthFallback(kind, effVol);
    }
  }

  function syncSoundButtonUI() {
    const on = !st || !st.settings || st.settings.soundNotify !== false;
    const volPct = Math.round(Math.max(0, Math.min(1, Number((st && st.settings && st.settings.soundVolume) ?? 0.6))) * 100);
    if ($('#btnOutSoundQuick')) {
      $('#btnOutSoundQuick').classList.toggle('muted', !on);
      $('#btnOutSoundQuick').dataset.tip = on
        ? `시작·완료 알림음 켜짐 (${volPct}%) · 클릭: 끄기 / 우클릭: 소리 들어보기`
        : '시작·완료 알림음 꺼짐 · 클릭: 켜기 / 우클릭: 소리 들어보기';
    }
    if ($('#icoOutSoundOn')) $('#icoOutSoundOn').classList.toggle('hidden', !on);
    if ($('#icoOutSoundOff')) $('#icoOutSoundOff').classList.toggle('hidden', on);
  }

  // =====================================================================
  // 다중 API 병렬 예상 소요 시간(ETA) & 실시간 완료 예정 시각 계산기
  // =====================================================================
  let liveEtaTracker = { startedAt: 0, tsList: [] };

  function formatEtaKo(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (s < 5) return '곧 완료';
    if (s < 60) return `${s}초`;
    if (s < 3600) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return (m < 10 && r >= 5) ? `${m}분 ${r}초` : `${Math.round(s / 60)}분`;
    }
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    if (m === 60) return `${h + 1}시간`;
    return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
  }

  function formatClockKo(tsMs) {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
    const d = new Date(tsMs);
    const now = new Date();
    const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const target0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dayDiff = Math.round((target0 - today0) / 86400000);
    const h24 = d.getHours();
    const period = h24 < 12 ? '오전' : '오후';
    const h12 = h24 % 12 || 12;
    const mm = String(d.getMinutes()).padStart(2, '0');
    const prefix = dayDiff === 1 ? '내일 ' : (dayDiff > 1 ? `${d.getMonth() + 1}/${d.getDate()} ` : '');
    return `${prefix}${period} ${h12}:${mm}`;
  }

  function activeWorkerCountForEta() {
    const cnt = keys.filter(k => k.enabled && k.ok !== false).length || keys.filter(k => k.enabled).length;
    return Math.max(1, cnt);
  }

  function addScheduledRestSec(workSec) {
    const s = (st && st.settings) || {};
    if (s.restEnabled === false || workSec <= 0) return workSec;
    const stretchSec = Math.max(0.5, Number(s.restHours ?? 2)) * 3600;
    const restSec = Math.max(1, Number(s.restMinutes ?? 10)) * 60;
    const breaks = workSec > stretchSec ? Math.floor((workSec - 1) / stretchSec) : 0;
    return workSec + breaks * restSec;
  }

  function estimatePreRunEta(imageCount, modelHint = '') {
    const n = Math.max(0, Math.round(Number(imageCount || 0)));
    const wCnt = activeWorkerCountForEta();
    if (!n) return { count: 0, workers: wCnt, totalSec: 0, etaTxt: '', clockTxt: '' };
    const s = (st && st.settings) || {};
    let genSec = Math.max(3.0, Math.min(60.0, Number(s.avgGenSec) || 9.5));
    if (String(modelHint).endsWith('-medium')) genSec = Math.max(2.5, genSec * 0.72);
    const gapMin = Math.max(3.0, Number(s.gapMin ?? 3.0));
    const gapMax = Math.max(gapMin, Number(s.gapMax ?? 10.0));
    const avgGap = (gapMin + gapMax) * 0.5;
    const rounds = Math.ceil(n / wCnt);
    const rawWork = (rounds * genSec) + (Math.max(0, rounds - 1) * avgGap);
    const totalSec = addScheduledRestSec(rawWork);
    return {
      count: n,
      workers: wCnt,
      totalSec,
      etaTxt: formatEtaKo(totalSec),
      clockTxt: formatClockKo(Date.now() + totalSec * 1000),
    };
  }

  function computeLiveRunMetrics() {
    if (!runner || !runner.running) return null;
    const done = runner.done || 0;
    const tot = runner.total || 0;
    const rem = tot > 0 ? Math.max(0, tot - done) : null;
    const activeW = Math.max(1, (runner.workers || []).filter(w => w.state !== 'paused' && w.state !== 'error').length || activeWorkerCountForEta());

    if (runner.startedAt && Math.abs((liveEtaTracker.startedAt || 0) - runner.startedAt) > 1) {
      liveEtaTracker = { startedAt: runner.startedAt, tsList: [] };
    }

    let effImgPerSec = 0;
    const ts = liveEtaTracker.tsList;
    if (ts.length >= 2) {
      const spanSec = (ts[ts.length - 1] - ts[0]) / 1000;
      if (spanSec >= 0.5) effImgPerSec = (ts.length - 1) / spanSec;
    }
    if (!effImgPerSec && done >= 1 && runner.startedAt) {
      const el = Math.max(1, Date.now() / 1000 - runner.startedAt);
      effImgPerSec = done / el;
    }

    let remSec = null;
    let measuring = false;
    if (rem !== null) {
      if (rem === 0) {
        remSec = 0;
      } else if (effImgPerSec > 0) {
        remSec = addScheduledRestSec(rem / effImgPerSec);
      } else {
        measuring = true;
        remSec = estimatePreRunEta(rem).totalSec;
      }
      if (runner.restingUntil && runner.restingUntil * 1000 > Date.now()) {
        remSec += (runner.restingUntil * 1000 - Date.now()) / 1000;
      }
    }

    const perMin = effImgPerSec > 0 ? (effImgPerSec * 60) : (60 / Math.max(1, estimatePreRunEta(100).totalSec / 100));
    const etaTxt = remSec != null ? formatEtaKo(remSec) : '';
    const clockTxt = (remSec != null && remSec > 3) ? formatClockKo(Date.now() + remSec * 1000) : '';
    const pct = tot > 0 ? Math.min(100, Math.round((done / tot) * 100)) : null;
    return { done, tot, rem, pct, activeW, remSec, etaTxt, clockTxt, measuring, perMin };
  }

  function updateAutoEtaInfo() {
    const el = $('#outAutoEtaInfo');
    if (!el || !st || !st.auto) return;
    const a = st.auto;
    if (a.countMode === 'forever') {
      const e100 = estimatePreRunEta(100, a.model);
      el.textContent = `· 100장당 약 ${e100.etaTxt} (API ${e100.workers}개 병렬 기준)`;
    } else {
      const cnt = Math.max(1, parseInt(a.count, 10) || 20);
      const est = estimatePreRunEta(cnt, a.model);
      el.textContent = `· 예상 소요 약 ${est.etaTxt} (완료 예정 ${est.clockTxt} · API ${est.workers}개 병렬)`;
    }
  }

  function refreshAllPreRunEtas() {
    updateAutoEtaInfo();
    if (st && st.combo) {
      const el = $('#outComboSummary');
      if (el && el.dataset.comboCnt != null) {
        const cCnt = parseInt(el.dataset.comboCnt, 10) || 0;
        const perCnt = Math.max(1, parseInt(st.combo.count, 10) || 1);
        const totImgs = cCnt * perCnt;
        if (totImgs > 0) {
          const est = estimatePreRunEta(totImgs);
          el.textContent = `총 ${cCnt}개 조합 (${totImgs.toLocaleString()}장) · 예상 소요 약 ${est.etaTxt}`;
        } else {
          el.textContent = '총 0개 조합';
        }
      }
    }
    if (st && st.queue) { renderQueueDeck(); renderQueueList(); }
    if (i2iEntries.length) renderI2iList();
    if (regenData && regenData.items && regenData.items.length) renderRegenList();
  }

  // =====================================================================
  // 초기화 & 탭 진입
  // =====================================================================
  function init(appState) {
    const info = (appState && appState.output) || {};
    keys = info.keys || [];
    models = info.models || [];
    resolutions = info.resolutions || {};
    samplers = info.samplers || ['k_euler_ancestral'];
    noiseSchedules = info.noiseSchedules || ['karras'];
    st = info.state || {};
    ensureQueuesState();
    runner = info.runner || runner;

    populateStaticSelects();
    bindTopAndModals();
    bindAutoPane();
    bindComboPane();
    bindQueuePane();
    bindI2iPane();
    bindRegenPane();
    bindMemoPane();
    bindSettingsPane();

    if ($('#outFeedDrawer')) {
      const shouldCollapse = window.innerWidth < 1200 && !runner.running;
      $('#outFeedDrawer').classList.toggle('collapsed', shouldCollapse);
      if ($('#btnOutToggleFeed')) $('#btnOutToggleFeed').classList.toggle('btn-toggled', !shouldCollapse);
    }

    syncAllFromState();
    renderKeysUI();
    renderRunnerStatus(runner);
    renderRecentFeed(runner.recent || []);

    if (st.subTab) switchSubTab(st.subTab, false);
    if (st.i2i && st.i2i.folder) {
      api('output_scan_i2i_folder', st.i2i.folder).then(r => {
        if (r && r.ok) { i2iEntries = r.entries || []; renderI2iList(); }
      }).catch(() => {});
    }
    // 백그라운드에서 등록된 키 잔액 조회
    if (keys.length) {
      api('output_keys_test').then(r => {
        if (r && r.keys) { keys = r.keys; renderKeysUI(); }
      }).catch(() => {});
    }
  }

  async function refreshKeys() {
    const r = await api('output_keys_list');
    if (r && r.keys) {
      keys = r.keys;
      renderKeysUI();
    }
  }

  function onEnter() {
    updatePathPreviews();
  }

  function populateStaticSelects() {
    const modelOpts = models.map(m => `<option value="${escAttr(m.id)}">${esc(m.label)}</option>`).join('');
    ['#outAutoModel', '#outQDefModel', '#outI2iModel'].forEach(sel => {
      if ($(sel)) $(sel).innerHTML = modelOpts;
    });

    const resOpts = Object.entries(resolutions).map(([k, v]) => `<option value="${escAttr(k)}">${esc(v.label)}</option>`).join('');
    ['#outAutoRes', '#outQDefRes'].forEach(sel => {
      if ($(sel)) $(sel).innerHTML = resOpts;
    });

    const sampOpts = samplers.map(s => `<option value="${escAttr(s)}">${esc(s)}</option>`).join('');
    ['#outAutoSampler', '#outQDefSampler'].forEach(sel => {
      if ($(sel)) $(sel).innerHTML = sampOpts;
    });

    const schedOpts = noiseSchedules.map(s => `<option value="${escAttr(s)}">${esc(s)}</option>`).join('');
    if ($('#outAutoSched')) $('#outAutoSched').innerHTML = schedOpts;

    if ($('#outComboNamePreset')) {
      $('#outComboNamePreset').innerHTML = NAME_PRESETS.map(p => `<option value="${escAttr(p.id)}">${esc(p.label)}</option>`).join('');
    }
  }

  function switchSubTab(sub, persist = true) {
    $$('#outSubSeg button').forEach(b => b.classList.toggle('active', b.dataset.sub === sub));
    $$('#tab-output .out-pane').forEach(p => p.classList.toggle('active', p.dataset.outPane === sub));
    if (st) {
      st.subTab = sub;
      if (persist) scheduleSave();
    }
    updatePathPreviews();
    renderKeysUI();
    if (sub === 'regen' && !regenLoadedOnce && (APP.sources || []).length) {
      regenLoadedOnce = true;
      reloadRegenRecords();
    }
  }

  // =====================================================================
  // 다중 API 키 관리 & 실시간 병렬 워커 모니터
  // =====================================================================
  function openKeysModal() {
    renderKeysUI();
    $('#apiKeysScrim').classList.add('show');
  }

  function bindTopAndModals() {
    $$('#outSubSeg button').forEach(b => {
      b.onclick = () => switchSubTab(b.dataset.sub);
    });
    if ($('#btnOutKeysModal')) $('#btnOutKeysModal').onclick = openKeysModal;
    if ($('#btnOutFeedManageKeys')) $('#btnOutFeedManageKeys').onclick = openKeysModal;
    if ($('#btnOutSoundQuick')) {
      $('#btnOutSoundQuick').onclick = () => {
        st.settings = st.settings || {};
        st.settings.soundNotify = !(st.settings.soundNotify !== false);
        syncSettingsUI();
        syncSoundButtonUI();
        scheduleSave();
        if (st.settings.soundNotify) {
          playOutputSound('stop', true);
          toast('시작·완료 알림음을 켰어요 (우클릭하면 언제든 미리 들어볼 수 있어요)', 'good');
        } else {
          toast('시작·완료 알림음을 껐어요');
        }
      };
      $('#btnOutSoundQuick').oncontextmenu = e => {
        e.preventDefault();
        playOutputSound('stop', true);
      };
    }
    if ($('#outActBox') && $('#outActPop')) {
      $('#outActBox').onmouseenter = () => {
        if ($('#outActPop').innerHTML.trim()) $('#outActPop').classList.remove('hidden');
      };
      $('#outActBox').onmouseleave = () => {
        $('#outActPop').classList.add('hidden');
      };
    }
    if ($('#btnApiKeysClose')) $('#btnApiKeysClose').onclick = () => $('#apiKeysScrim').classList.remove('show');
    if ($('#btnApiKeysOk')) $('#btnApiKeysOk').onclick = () => $('#apiKeysScrim').classList.remove('show');
    if ($('#apiKeysScrim')) {
      let downOn = false;
      $('#apiKeysScrim').onpointerdown = e => { downOn = (e.target === $('#apiKeysScrim')); };
      $('#apiKeysScrim').onclick = e => { if (downOn && e.target === $('#apiKeysScrim')) $('#apiKeysScrim').classList.remove('show'); downOn = false; };
    }

    if ($('#btnAddApiKeys')) {
      $('#btnAddApiKeys').onclick = async () => {
        const raw = ($('#inpNewKeyTokens').value || '').trim();
        const lbl = ($('#inpNewKeyLabel').value || '').trim();
        if (!raw) { toast('추가할 NAI API 토큰(pst-...)을 입력해 주세요', 'bad'); return; }
        $('#btnAddApiKeys').disabled = true;
        try {
          const r = await api('output_keys_add', raw, lbl);
          if (r && r.ok) {
            keys = r.keys || [];
            $('#inpNewKeyTokens').value = '';
            $('#inpNewKeyLabel').value = '';
            renderKeysUI();
            toast(r.added > 0 ? `API 키 ${r.added}개를 등록하고 연결을 확인했어요` : '이미 등록된 API 키예요', r.added > 0 ? 'good' : '');
          }
        } finally {
          $('#btnAddApiKeys').disabled = false;
        }
      };
    }

    async function refreshAllKeysQuota(showToast = true) {
      if (!keys.length) {
        if (showToast) toast('등록된 API 키가 없어요', 'bad');
        return;
      }
      if ($('#btnTestAllApiKeys')) {
        $('#btnTestAllApiKeys').disabled = true;
        $('#btnTestAllApiKeys').textContent = '확인 중…';
      }
      if ($('#btnOutFeedRefreshQuota')) {
        $('#btnOutFeedRefreshQuota').disabled = true;
        $('#btnOutFeedRefreshQuota').textContent = '확인 중…';
      }
      try {
        const r = await api('output_keys_test');
        if (r && r.keys) {
          keys = r.keys;
          renderKeysUI();
          if (showToast) toast('모든 API 키의 NAI5 생성 가능량 · Anlas 상태를 갱신했어요', 'good');
        }
      } finally {
        if ($('#btnTestAllApiKeys')) {
          $('#btnTestAllApiKeys').disabled = false;
          $('#btnTestAllApiKeys').textContent = '구독 · NAI5 잔량 · Anlas 확인';
        }
        if ($('#btnOutFeedRefreshQuota')) {
          $('#btnOutFeedRefreshQuota').disabled = false;
          $('#btnOutFeedRefreshQuota').textContent = '잔량 갱신';
        }
      }
    }

    if ($('#btnTestAllApiKeys')) {
      $('#btnTestAllApiKeys').onclick = () => refreshAllKeysQuota(true);
    }
    if ($('#btnOutFeedRefreshQuota')) {
      $('#btnOutFeedRefreshQuota').onclick = () => refreshAllKeysQuota(true);
    }
    if ($('#outModalProtectAnlas')) {
      $('#outModalProtectAnlas').onchange = e => {
        st.settings = st.settings || {};
        st.settings.protectAnlas = e.target.checked;
        if ($('#outSetProtectAnlas')) $('#outSetProtectAnlas').checked = e.target.checked;
        scheduleSave();
      };
    }

    if ($('#btnOutOpenFolder')) {
      $('#btnOutOpenFolder').onclick = () => api('output_open_folder', (st.settings || {}).saveDir || null);
    }
    if ($('#btnOutToggleFeed')) {
      $('#btnOutToggleFeed').onclick = () => {
        const dr = $('#outFeedDrawer');
        if (!dr) return;
        const collapsed = dr.classList.toggle('collapsed');
        $('#btnOutToggleFeed').classList.toggle('btn-toggled', !collapsed);
      };
    }
    if ($('#btnOutStop')) {
      $('#btnOutStop').onclick = async () => {
        await api('output_stop');
        toast('중지 신호를 보냈어요. 진행 중인 요청만 마무리하고 멈춥니다.');
      };
    }
  }

  // =====================================================================
  // API별 NAI V5 배터리 · 생성 가능 장수 계산 (현재 해상도·스텝·Effort 실시간 연동)
  // =====================================================================
  const V5_COST_A = 2.951823174884865e-6;
  const V5_COST_B = 5.753298233447344e-7;
  const V5_COST_MULT = 1.5;
  const V5_BATTERY_1PCT_UNITS = 500.0;

  function formatDurationKo(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (!s) return '';
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.max(1, Math.round((s % 3600) / 60));
    if (d > 0) return h > 0 ? `약 ${d}일 ${h}시간` : `약 ${d}일`;
    if (h > 0) return `약 ${h}시간`;
    return `약 ${m}분`;
  }

  function getActiveV5Context() {
    const sub = (st && st.subTab) || 'auto';
    let modelId = 'nai-diffusion-5-full';
    let resKey = 'landscape';
    let steps = 28;
    if (sub === 'queue' && st && st.queue && st.queue.options) {
      modelId = st.queue.options.defaultModel || modelId;
      resKey = st.queue.options.defaultResolution || resKey;
      steps = Number(st.queue.options.defaultSteps || 28);
    } else if (st && st.auto) {
      modelId = st.auto.model || modelId;
      resKey = st.auto.resolution || resKey;
      steps = Number(st.auto.steps || 28);
    }
    const rInfo = resolutions[resKey] || resolutions.landscape || { width: 1216, height: 832, label: '1216×832' };
    const isMedium = String(modelId).endsWith('-medium');
    const effort = isMedium ? 'medium' : 'high';
    const stepsEff = isMedium ? 14 : Math.max(1, Math.min(50, steps || 28));
    const width = Number(rInfo.width || 1216);
    const height = Number(rInfo.height || 832);
    const shortRes = `${width}×${height}`;
    return {
      modelId,
      isV5Selected: String(modelId).startsWith('nai-diffusion-5'),
      effort,
      steps: stepsEff,
      width,
      height,
      shortRes,
      label: isMedium ? `Medium · ${shortRes}` : `High · ${shortRes} · ${stepsEff}스텝`,
    };
  }

  function calcV5Units(width, height, stepsEff) {
    const px = Math.max(65536, Number(width || 832) * Number(height || 1216));
    const baseV4 = (V5_COST_A * px) + (V5_COST_B * px * stepsEff);
    return Math.max(1.5, baseV4 * V5_COST_MULT);
  }

  function calcV5QuotaForKey(k, ctx = null) {
    if (!k || k.ok !== true) {
      return { ok: false, checked: k && k.ok === false, error: (k && k.error) || '' };
    }
    const c = ctx || getActiveV5Context();
    const v5 = k.v5 || {};
    const tierStr = String(k.tier || '');
    const tierNum = k.tierNum ?? v5.tierNum ?? (tierStr.startsWith('Opus') ? 3 : 0);
    const active = (k.active ?? v5.active) !== false && !tierStr.includes('만료');
    const hasBattery = Boolean(v5.hasBattery ?? (tierNum === 3 && active));
    const isNegative = Boolean(v5.isNegative);
    const basePct = isNegative ? 0 : Math.max(0, Number(v5.percent ?? (hasBattery ? 100 : 0)));
    const extraPct = isNegative ? 0 : Math.max(0, Number(v5.purchasedPercent ?? 0));
    const totalPct = isNegative ? 0 : Math.max(0, Number(v5.totalPercent ?? (basePct + extraPct)));
    const anlas = Math.max(0, Number(k.anlas ?? 0));

    const units = calcV5Units(c.width, c.height, c.steps);
    const anlasPerImg = Math.max(2, Math.ceil(units));
    const pixels = c.width * c.height;
    const opusFreeEligible = (tierNum === 3) && active && hasBattery && (pixels <= 1048576) && (c.steps <= 28);
    const freeImages = (opusFreeEligible && totalPct > 0) ? Math.floor((totalPct * V5_BATTERY_1PCT_UNITS) / units) : 0;
    const anlasImages = Math.floor(anlas / anlasPerImg);

    // 표준 832×1216 기준 High(28스텝) / Medium(14스텝) 고정 참고치
    const stdUnitsHigh = calcV5Units(832, 1216, 28);
    const stdUnitsMed = calcV5Units(832, 1216, 14);
    const stdFreeHigh = (hasBattery && totalPct > 0) ? Math.floor((totalPct * V5_BATTERY_1PCT_UNITS) / stdUnitsHigh) : 0;
    const stdFreeMed = (hasBattery && totalPct > 0) ? Math.floor((totalPct * V5_BATTERY_1PCT_UNITS) / stdUnitsMed) : 0;
    const stdAnlasHigh = Math.floor(anlas / Math.ceil(stdUnitsHigh));

    let level = 'ok';
    if (!hasBattery || isNegative || totalPct <= 10) level = 'low';
    else if (totalPct <= 30) level = 'mid';

    const dailyRefill = Number(v5.dailyRefill || 0);
    const secToFull = Number(v5.secToFull || 0);
    let refillTxt = '';
    if (hasBattery) {
      if (basePct >= 100 && !isNegative) refillTxt = '완충됨';
      else if (dailyRefill > 0) {
        const eta = secToFull > 0 ? ` · 완충 ${formatDurationKo(secToFull)}` : '';
        refillTxt = `일 +${dailyRefill}%${eta}`;
      }
    }

    const tipLines = [
      `[${k.label || 'API'}] ${k.tier || 'Opus'} · 보유 ${anlas.toLocaleString()} Anlas`,
    ];
    if (hasBattery) {
      tipLines.push(`NAI5 무료 배터리: ${totalPct}%${extraPct > 0 ? ` (기본 ${basePct}% + 추가 ${extraPct}%)` : ''}${refillTxt ? ` (${refillTxt})` : ''}`);
      tipLines.push(`표준 무료 가능량: High 약 ${stdFreeHigh.toLocaleString()}장 / Medium 약 ${stdFreeMed.toLocaleString()}장`);
      if (!opusFreeEligible) {
        tipLines.push(`현재 선택 설정(${c.label})은 무료 범위(≤1024², ≤28스텝) 초과로 Anlas 직접 소모: 약 ${anlasImages.toLocaleString()}장 가능 (${anlasPerImg} Anlas/장)`);
      } else {
        tipLines.push(`현재 설정(${c.label}) 무료 가능량: 약 ${freeImages.toLocaleString()}장${anlasImages > 0 ? ` (+ Anlas 약 ${anlasImages.toLocaleString()}장)` : ''}`);
      }
    } else {
      tipLines.push(`Opus 무료 배터리 없음 · Anlas로 NAI5 약 ${anlasImages.toLocaleString()}장 가능 (${anlasPerImg} Anlas/장)`);
    }

    return {
      ok: true,
      hasBattery,
      isNegative,
      basePct,
      extraPct,
      totalPct,
      anlas,
      anlasPerImg,
      opusFreeEligible,
      freeImages,
      anlasImages,
      totalImages: freeImages + anlasImages,
      stdFreeHigh,
      stdFreeMed,
      stdAnlasHigh,
      level,
      refillTxt,
      tooltip: tipLines.join('\n'),
    };
  }

  function summarizeEnabledKeysQuota(ctx = null) {
    const c = ctx || getActiveV5Context();
    const enabledKeys = keys.filter(k => k.enabled);
    let checkedCnt = 0;
    let freeCur = 0;
    let anlasCur = 0;
    let stdHigh = 0;
    let stdMed = 0;
    let totalAnlas = 0;
    let anyNonFreeShape = false;
    enabledKeys.forEach(k => {
      const q = calcV5QuotaForKey(k, c);
      if (!q.ok) return;
      checkedCnt++;
      freeCur += q.freeImages;
      anlasCur += q.anlasImages;
      stdHigh += q.stdFreeHigh;
      stdMed += q.stdFreeMed;
      totalAnlas += q.anlas;
      if (q.hasBattery && !q.opusFreeEligible) anyNonFreeShape = true;
    });
    return {
      enabledCount: enabledKeys.length,
      checkedCnt,
      freeCur,
      anlasCur,
      totalCur: freeCur + anlasCur,
      stdHigh,
      stdMed,
      totalAnlas,
      anyNonFreeShape,
      ctx: c,
    };
  }

  function renderKeysUI() {
    const ctx = getActiveV5Context();
    const sum = summarizeEnabledKeysQuota(ctx);
    const activeCnt = sum.enabledCount;

    if ($('#outKeyBtnTxt')) {
      if (!keys.length) {
        $('#outKeyBtnTxt').textContent = 'API 키 등록';
      } else if (activeCnt <= 0) {
        $('#outKeyBtnTxt').textContent = `API 키 ${keys.length}개 (꺼짐)`;
      } else if (sum.checkedCnt > 0) {
        const mainCnt = sum.anyNonFreeShape ? sum.anlasCur : (sum.freeCur > 0 ? sum.freeCur : sum.anlasCur);
        const tag = (!sum.anyNonFreeShape && sum.freeCur > 0) ? 'NAI5' : 'NAI5(Anlas)';
        $('#outKeyBtnTxt').textContent = `API ${activeCnt}개 · ${tag} ~${mainCnt.toLocaleString()}장`;
      } else {
        $('#outKeyBtnTxt').textContent = `API 키 ${activeCnt}개 병렬`;
      }
    }
    if ($('#outKeyDot')) {
      $('#outKeyDot').style.background = activeCnt > 0 ? 'var(--good)' : 'var(--warn)';
    }
    if (window.NAI && typeof window.NAI.updateKeyStatus === 'function') {
      const okKey = keys.find(k => k.enabled && k.ok === true) || keys.find(k => k.ok === true);
      if (okKey) {
        const q0 = calcV5QuotaForKey(okKey, ctx);
        const v5Part = q0.hasBattery ? ` · NAI5 ${q0.totalPct}% (~${q0.stdFreeHigh.toLocaleString()}장)` : (q0.stdAnlasHigh > 0 ? ` · NAI5 ~${q0.stdAnlasHigh.toLocaleString()}장` : '');
        window.NAI.updateKeyStatus(true, `${okKey.tier || 'Opus'}${v5Part} · ${(okKey.anlas ?? 0).toLocaleString()} Anlas`);
      } else if (keys.length) {
        window.NAI.updateKeyStatus(true);
      }
    }

    // 모달 상단 합산 요약 배너
    const modalSum = $('#outKeysQuotaSummary');
    if (modalSum) {
      if (!keys.length || sum.checkedCnt === 0) {
        modalSum.classList.add('hidden');
      } else {
        modalSum.classList.remove('hidden');
        modalSum.classList.toggle('warn', sum.freeCur === 0 && sum.stdHigh === 0);
        const anlasExtra = sum.anlasCur > 0 ? ` · 보유 Anlas ${sum.totalAnlas.toLocaleString()} (+약 ${sum.anlasCur.toLocaleString()}장)` : ` · 보유 Anlas ${sum.totalAnlas.toLocaleString()}`;
        modalSum.innerHTML = `<strong>활성 키 ${activeCnt}개 합산 NAI5 무료 가능량:</strong> High 약 <strong>${sum.stdHigh.toLocaleString()}장</strong> / Medium 약 <strong>${sum.stdMed.toLocaleString()}장</strong>${anlasExtra}`;
      }
    }

    // 우측 워커 패널 상단 현재 설정 기준 합산 가능량
    const workerSum = $('#outWorkerQuotaSum');
    if (workerSum) {
      if (!activeCnt || sum.checkedCnt === 0) {
        workerSum.classList.add('hidden');
      } else {
        workerSum.classList.remove('hidden');
        if (sum.anyNonFreeShape) {
          workerSum.classList.add('warn');
          workerSum.innerHTML = `현재 설정(${esc(ctx.label)})은 무료 배터리 범위 초과 · <strong>Anlas로 약 ${sum.anlasCur.toLocaleString()}장</strong> 가능 <span class="muted">(표준 무료 합산 ~${sum.stdHigh.toLocaleString()}장)</span>`;
        } else {
          workerSum.classList.toggle('warn', sum.freeCur === 0);
          const extra = sum.anlasCur > 0 ? ` <span class="muted">(+Anlas ${sum.anlasCur.toLocaleString()}장)</span>` : '';
          workerSum.innerHTML = `NAI5 무료 합산 <strong>약 ${sum.freeCur.toLocaleString()}장</strong>${extra}<div class="tiny" style="margin-top:1px;">기준: ${esc(ctx.label)}</div>`;
        }
      }
    }

    const box = $('#outApiKeysList');
    if (box) {
      if (!keys.length) {
        box.innerHTML = '<div class="tiny" style="padding:14px;text-align:center;">등록된 API 키가 없습니다. 위 입력칸에 NovelAI Persistent API Token(`pst-...`)을 1개 이상 붙여넣어 주세요.</div>';
      } else {
        box.innerHTML = keys.map(k => {
          const q = calcV5QuotaForKey(k, ctx);
          let tierHtml = '';
          let v5Html = '<div class="out-key-v5"><span class="out-key-stat">미확인 — 우측 [확인]을 눌러 잔량을 조회하세요</span></div>';
          if (k.ok === true && q.ok) {
            tierHtml = `<span class="out-key-tier">${esc(k.tier || 'Opus')} · ${(k.anlas ?? 0).toLocaleString()} Anlas</span>`;
            if (q.hasBattery) {
              const barW = Math.max(0, Math.min(100, q.totalPct));
              const pctDisp = q.extraPct > 0 ? `${q.totalPct}% (${q.basePct}+${q.extraPct}%)` : `${q.totalPct}%`;
              const statCls = q.level === 'low' ? 'bad' : (q.level === 'mid' ? 'mid' : 'ok');
              const mainTxt = q.totalPct > 0
                ? `NAI5 ${pctDisp} · 무료 약 ${q.stdFreeHigh.toLocaleString()}장`
                : 'NAI5 0% (무료 배터리 소진)';
              const subParts = [];
              if (q.totalPct > 0) subParts.push(`Medium ${q.stdFreeMed.toLocaleString()}장`);
              if (q.anlasImages > 0) subParts.push(`${q.totalPct > 0 ? '+Anlas' : 'Anlas로'} ${q.anlasImages.toLocaleString()}장`);
              const subTxt = subParts.length ? `<span class="tiny">(${subParts.join(' · ')})</span>` : '';
              const refillHtml = q.refillTxt ? `<span class="out-key-refill">${esc(q.refillTxt)}</span>` : '';
              v5Html = `
                <div class="out-key-v5" title="${escAttr(q.tooltip)}">
                  <div class="out-v5-meter"><div class="out-v5-fill ${q.level}" style="width:${barW}%"></div></div>
                  <span class="out-key-stat ${statCls}">${esc(mainTxt)}</span>
                  ${subTxt}
                  ${refillHtml}
                </div>`;
            } else {
              const nonOpusTxt = q.anlasImages > 0
                ? `무료 배터리 없음 · Anlas로 NAI5 약 ${q.anlasImages.toLocaleString()}장 가능`
                : '무료 배터리 없음 · 잔여 Anlas 0 (NAI5 생성 불가)';
              v5Html = `<div class="out-key-v5" title="${escAttr(q.tooltip)}"><span class="out-key-stat ${q.anlasImages > 0 ? 'mid' : 'bad'}">${esc(nonOpusTxt)}</span></div>`;
            }
          } else if (k.ok === false) {
            v5Html = `<div class="out-key-v5"><span class="out-key-stat bad">${esc(k.error || '연결 오류')}</span></div>`;
          }
          return `
            <div class="out-key-row" data-kid="${escAttr(k.id)}">
              <input type="checkbox" class="sw-inp key-en" ${k.enabled ? 'checked' : ''} title="병렬 출력에 이 키 사용">
              <div class="out-key-info">
                <div class="out-key-top">
                  <input type="text" class="out-key-lbl" value="${escAttr(k.label)}" placeholder="계정 별칭">
                  <span class="out-key-mask">${esc(k.masked)}</span>
                  ${tierHtml}
                </div>
                ${v5Html}
              </div>
              <button type="button" class="btn btn-sm key-test">확인</button>
              <button type="button" class="btn btn-bad btn-sm key-del">삭제</button>
            </div>`;
        }).join('');

        box.querySelectorAll('.out-key-row').forEach(row => {
          const kid = row.dataset.kid;
          row.querySelector('.key-en').onchange = async e => {
            const r = await api('output_keys_update', kid, null, e.target.checked, null);
            if (r && r.keys) { keys = r.keys; renderKeysUI(); }
          };
          row.querySelector('.out-key-lbl').onchange = async e => {
            const r = await api('output_keys_update', kid, e.target.value, null, null);
            if (r && r.keys) { keys = r.keys; renderKeysUI(); }
          };
          row.querySelector('.key-test').onclick = async e => {
            e.target.disabled = true;
            const r = await api('output_keys_test', [kid]);
            if (r && r.keys) { keys = r.keys; renderKeysUI(); }
          };
          row.querySelector('.key-del').onclick = async () => {
            const r = await api('output_keys_remove', kid);
            if (r && r.keys) { keys = r.keys; renderKeysUI(); }
          };
        });
      }
    }

    if ($('#outModalProtectAnlas') && st && st.settings) {
      $('#outModalProtectAnlas').checked = !!st.settings.protectAnlas;
    }

    if (!runner.running) {
      renderWorkerCardsFromKeys();
      renderRunnerStatus(runner);
    } else {
      renderRunnerStatus(runner);
    }
    refreshAllPreRunEtas();
  }

  function buildWorkerQuotaVisual(keyObj, ctx) {
    const q = calcV5QuotaForKey(keyObj, ctx);
    if (!q.ok) return { pillHtml: '', meterHtml: '', tip: '' };
    let pillTxt = '';
    let pillCls = q.level;
    if (q.hasBattery) {
      if (q.opusFreeEligible) {
        pillTxt = `V5 ${q.totalPct}% · ~${q.freeImages.toLocaleString()}장`;
      } else {
        pillTxt = `Anlas ~${q.anlasImages.toLocaleString()}장 (V5 ${q.totalPct}%)`;
        pillCls = q.anlasImages > 0 ? 'mid' : 'low';
      }
    } else {
      pillTxt = q.anlasImages > 0 ? `Anlas ~${q.anlasImages.toLocaleString()}장` : 'NAI5 0장';
      pillCls = q.anlasImages > 0 ? 'mid' : 'low';
    }
    const barW = Math.max(0, Math.min(100, q.totalPct));
    const meterHtml = q.hasBattery
      ? `<div class="out-v5-meter wide"><div class="out-v5-fill ${q.level}" style="width:${barW}%"></div></div>`
      : '';
    return {
      pillHtml: `<span class="out-w-pill ${pillCls}">${esc(pillTxt)}</span>`,
      meterHtml,
      tip: q.tooltip,
    };
  }

  function renderWorkerCardsFromKeys() {
    const wbox = $('#outWorkerList');
    if (!wbox) return;
    const active = keys.filter(k => k.enabled);
    if (!active.length) {
      wbox.innerHTML = '<div class="tiny">켜진 API 키가 없어요. [키 추가·관리]에서 토큰을 등록해 주세요.</div>';
      return;
    }
    const ctx = getActiveV5Context();
    wbox.innerHTML = active.map(k => {
      const sub = k.ok === true
        ? `${k.tier} · ${(k.anlas ?? 0).toLocaleString()} Anlas${k.v5 && k.v5.dailyRefill && (k.v5.percent ?? 100) < 100 ? ` · 일 +${k.v5.dailyRefill}%` : ''} · 대기 중`
        : (k.ok === false ? (k.error || '연결 오류') : '잔량 확인 중…');
      const vis = buildWorkerQuotaVisual(k, ctx);
      return `
        <div class="out-w-card" data-st="${k.ok === false ? 'error' : 'idle'}" title="${escAttr(vis.tip)}">
          <div class="out-w-top"><span class="out-w-dot"></span><span class="out-w-name">${esc(k.label)}</span>${vis.pillHtml}</div>
          ${vis.meterHtml}
          <div class="out-w-sub">${esc(sub)}</div>
        </div>`;
    }).join('');
  }

  function renderRunnerStatus(rst) {
    runner = rst || runner;
    const isRun = !!runner.running;
    const isRest = isRun && runner.restingUntil && (runner.restingUntil * 1000 > Date.now());
    const done = runner.done || 0;
    const tot = runner.total || 0;

    if ($('#btnOutStop')) $('#btnOutStop').classList.toggle('hidden', !isRun);
    [
      '#btnOutStartAuto', '#btnOutStartQueue', '#btnOutStartI2i', '#btnOutStartRegen', '#btnOutRegenTry3',
      '#btnOutQRestart', '#btnOutQClear', '#btnOutQScan', '#btnOutQImport', '#btnOutQBulk', '#btnOutQDelSel',
      '#btnOutQRegFiles', '#btnOutQNewSlot', '#btnOutQScanAll', '#btnOutQClearQueues',
      '#btnOutComboReplace', '#btnOutComboNewQueue', '#btnOutI2iClearDone', '#btnOutRegenClearDone', '#btnOutAllImport',
    ].forEach(id => {
      if ($(id)) $(id).disabled = isRun;
    });

    const navBadge = $('#outNavBadge');
    if (navBadge) {
      navBadge.classList.toggle('hidden', !isRun);
      if (isRun) navBadge.textContent = tot > 0 ? `${done}/${tot}` : `${done}`;
    }

    const actBox = $('#outActBox');
    if (actBox) {
      actBox.classList.toggle('running', isRun && !isRest);
      actBox.classList.toggle('resting', !!isRest);
    }

    const m = isRun ? computeLiveRunMetrics() : null;
    const modeLabelMap = { auto: '바로 생성', queue: '대기열', i2i: '폴더 i2i', regen: '기록 재생성' };

    // 우측 워커 패널 최상단 잘리지 않는 전용 진행·예상시간 카드
    const liveCard = $('#outLiveRunCard');
    if (liveCard) {
      if (!isRun || !m) {
        liveCard.classList.add('hidden');
        liveCard.innerHTML = '';
      } else {
        liveCard.classList.remove('hidden');
        if (isRest) {
          const d = new Date(runner.restingUntil * 1000);
          const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          liveCard.innerHTML = `
            <div class="out-live-top"><span>보호 휴식 중</span><span class="out-live-eta">${hm} 재개</span></div>
            <div class="out-live-sub"><span>완료 ${done.toLocaleString()}${tot > 0 ? ` / ${tot.toLocaleString()}` : ''}장</span><span>${m.etaTxt ? `약 ${esc(m.etaTxt)} 남음` : ''}</span></div>`;
        } else if (tot > 0) {
          const etaPart = m.etaTxt ? `약 ${m.etaTxt} 남음` : '계산 중…';
          const clkPart = m.clockTxt ? `완료 예정 <strong>${esc(m.clockTxt)}</strong>` : '완료 시각 계산 중';
          liveCard.innerHTML = `
            <div class="out-live-top">
              <span>${done.toLocaleString()} / ${tot.toLocaleString()}장 (${m.pct}%)</span>
              <span class="out-live-eta">${esc(etaPart)}</span>
            </div>
            <div class="out-live-bar"><div style="width:${m.pct}%"></div></div>
            <div class="out-live-sub">
              <span>${clkPart}</span>
              <span>~${m.perMin.toFixed(1)}장/분 (${m.activeW}키)</span>
            </div>`;
        } else {
          const elMin = runner.startedAt ? formatEtaKo(Math.max(5, Date.now() / 1000 - runner.startedAt)) : '방금';
          liveCard.innerHTML = `
            <div class="out-live-top"><span>연속 생성 ${done.toLocaleString()}장</span><span class="out-live-eta">~${m.perMin.toFixed(1)}장/분</span></div>
            <div class="out-live-sub"><span>경과 ${esc(elMin)}</span><span>${m.activeW}개 API 병렬 동작 중</span></div>`;
        }
      }
    }

    if ($('#outActTxt')) {
      if (!isRun) {
        const sum = summarizeEnabledKeysQuota();
        const ac = sum.enabledCount;
        if (ac <= 0) {
          $('#outActTxt').textContent = 'API 키를 먼저 등록·활성화해 주세요';
        } else if (sum.checkedCnt > 0) {
          const capTxt = sum.anyNonFreeShape
            ? `Anlas 약 ${sum.anlasCur.toLocaleString()}장 가능`
            : `NAI5 무료 약 ${sum.freeCur.toLocaleString()}장 가능`;
          $('#outActTxt').textContent = `대기 중 · ${ac}개 API 병렬 준비됨 (${capTxt})`;
        } else {
          $('#outActTxt').textContent = `대기 중 · ${ac}개 API 병렬 준비됨`;
        }
      } else if (isRest) {
        const d = new Date(runner.restingUntil * 1000);
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        $('#outActTxt').textContent = runner.note || `장시간 보호 휴식 중 · ${hm}에 자동 재개`;
      } else if (runner.note) {
        $('#outActTxt').textContent = runner.note;
      } else if (m && tot > 0) {
        // 남은 시간과 완료 예정 시각을 맨 앞에 배치해 좁은 창에서도 절대 말줄임표로 잘리지 않게 함
        const clk = m.clockTxt ? ` (${m.clockTxt} 완료)` : '';
        $('#outActTxt').textContent = `${done}/${tot}장 · 약 ${m.etaTxt} 남음${clk}`;
      } else {
        const spd = m ? ` · ~${m.perMin.toFixed(1)}장/분` : '';
        $('#outActTxt').textContent = `${done}장 연속 생성 중 (${m ? m.activeW : 1}개 키${spd})`;
      }
    }

    // 상단 상태칸 마우스 호버 상세 팝오버 (크롬 NAI 오토세이버 스타일)
    const pop = $('#outActPop');
    if (pop) {
      if (!isRun || !m) {
        const sum = summarizeEnabledKeysQuota();
        const soundOn = !st || !st.settings || st.settings.soundNotify !== false;
        const rows = [
          ['상태', sum.enabledCount > 0 ? `대기 중 (${sum.enabledCount}개 API 활성)` : 'API 키 미설정'],
          ['NAI5 무료 합산', sum.checkedCnt > 0 ? `약 ${sum.freeCur.toLocaleString()}장` : '확인 중'],
          ['평균 속도 기준', `100장당 약 ${estimatePreRunEta(100).etaTxt}`],
          ['시작·완료 알림음', soundOn ? '켜짐 (띵 소리)' : '꺼짐'],
        ];
        pop.innerHTML = rows.map(([k, v]) => `<div class="out-act-pop-row"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
      } else {
        const curJobs = (runner.workers || [])
          .filter(w => w.state === 'working' && w.detail)
          .map(w => String(w.detail).replace(/^생성 중 · |^저장 완료 · /, ''))
          .slice(0, 2)
          .join(', ') || '준비/쉬는 중';
        const rows = [
          ['모드', `${modeLabelMap[runner.mode] || '출력'} (${m.activeW}개 API 병렬)`],
          ['진행도', tot > 0 ? `${done.toLocaleString()} / ${tot.toLocaleString()}장 (${m.pct}%)` : `${done.toLocaleString()}장 (연속)`],
          ['지금 항목', curJobs],
        ];
        if (tot > 0) {
          rows.push(['남은 장수', `${m.rem.toLocaleString()}장`]);
          rows.push(['남은 시간', m.etaTxt ? `약 ${m.etaTxt}${m.measuring ? ' (예상)' : ''}` : '계산 중…']);
          if (m.clockTxt) rows.push(['완료 예정', m.clockTxt]);
        }
        rows.push(['출력 속도', `분당 약 ${m.perMin.toFixed(1)}장`]);
        pop.innerHTML = rows.map(([k, v]) => `<div class="out-act-pop-row"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
      }
    }

    if ($('#outActBarWrap') && $('#outActBar')) {
      const showBar = isRun && tot > 0;
      $('#outActBarWrap').classList.toggle('hidden', !showBar);
      if (showBar) $('#outActBar').style.width = `${Math.min(100, Math.round((done / tot) * 100))}%`;
    }

    const wbox = $('#outWorkerList');
    if (wbox) {
      if (isRun && runner.workers && runner.workers.length) {
        const ctx = getActiveV5Context();
        wbox.innerHTML = runner.workers.map(w => {
          const kBase = keys.find(x => x.id === w.id) || {};
          const merged = {
            ...kBase,
            ok: (w.v5 || kBase.ok === true) ? true : kBase.ok,
            label: w.label || kBase.label,
            tier: w.tier ?? kBase.tier,
            anlas: w.anlas ?? kBase.anlas,
            v5: w.v5 || kBase.v5,
          };
          const vis = buildWorkerQuotaVisual(merged, ctx);
          return `
            <div class="out-w-card" data-st="${escAttr(w.state || 'idle')}" title="${escAttr(vis.tip)}">
              <div class="out-w-top">
                <span class="out-w-dot"></span>
                <span class="out-w-name">${esc(w.label)}</span>
                ${vis.pillHtml}
                <span class="tiny" style="flex-shrink:0;${vis.pillHtml ? '' : 'margin-left:auto;'}">${w.done || 0}장</span>
              </div>
              ${vis.meterHtml}
              <div class="out-w-sub" title="${escAttr(w.detail || '')}">${esc(w.detail || '대기')}</div>
            </div>`;
        }).join('');
      } else if (!isRun) {
        renderWorkerCardsFromKeys();
      }
    }
    if (st && st.queues && $('#outQDeckList')) renderQueueDeck();
  }

  function bindRecCardEvents(card, it) {
    const p = card.dataset.path;
    card.onclick = async () => {
      if (it && it.sid && APP.activeSid !== null && APP.activeSid !== it.sid && typeof window.refreshFiles === 'function') {
        APP.activeSid = it.sid;
        if (typeof renderSources === 'function') renderSources();
        await window.refreshFiles(it.sid);
      }
      APP.curPath = p;
      switchTab('cull');
    };
    card.oncontextmenu = e => {
      e.preventDefault();
      if (window.jumpToNai) window.jumpToNai(p);
    };
  }

  function createRecCardEl(it) {
    const card = document.createElement('div');
    card.className = 'out-rec-card';
    card.dataset.path = it.path || '';
    card.title = `${it.name || ''}\n클릭: 셀렉에서 보기 · 우클릭: 찐빠보정으로 열기`;
    card.innerHTML = `
      <img src="${escAttr(it.thumb || '')}" loading="lazy" alt="">
      <div class="out-rec-meta">
        <div class="out-rec-name">${esc(it.name)}</div>
        <div class="out-rec-who">${esc(it.keyLabel || 'API')}</div>
      </div>`;
    bindRecCardEvents(card, it);
    return card;
  }

  function renderRecentFeed(list) {
    const grid = $('#outRecentGrid');
    if (!grid) return;
    if ($('#outRecentCnt')) $('#outRecentCnt').textContent = `${list.length}장`;
    if (!list.length) {
      grid.innerHTML = '<div class="tiny" style="grid-column:1/-1;padding:12px 4px;text-align:center;">출력이 시작되면 방금 뽑힌 그림이 실시간으로 여기에 쌓입니다.</div>';
      return;
    }
    grid.innerHTML = '';
    const frag = document.createDocumentFragment();
    list.slice(0, 40).forEach(it => frag.appendChild(createRecCardEl(it)));
    grid.appendChild(frag);
  }

  function prependRecentCard(it, totalRecentLen) {
    const grid = $('#outRecentGrid');
    if (!grid || !it) return;
    if ($('#outRecentCnt')) $('#outRecentCnt').textContent = `${totalRecentLen}장`;
    if (!grid.querySelector('.out-rec-card')) grid.innerHTML = '';
    const existing = Array.from(grid.querySelectorAll('.out-rec-card')).find(el => el.dataset.path === it.path);
    if (existing) existing.remove();
    grid.prepend(createRecCardEl(it));
    while (grid.children.length > 40) grid.lastElementChild.remove();
  }

  // 백엔드 푸시 이벤트 연결
  window.onOutputKeysUpdated = ev => {
    if (ev && ev.keys) {
      keys = ev.keys;
      renderKeysUI();
    }
  };

  window.onOutputStatus = rst => {
    renderRunnerStatus(rst);
  };

  window.onOutputSaved = ev => {
    if (!ev) return;
    // 실제 완료 간격 샘플 기록 -> 실시간 남은 시간 & 다음 실행 전 예상 소요 자동 보정
    const nowMs = Date.now();
    liveEtaTracker.tsList.push(nowMs);
    if (liveEtaTracker.tsList.length > 24) liveEtaTracker.tsList.shift();
    if (liveEtaTracker.tsList.length >= 3 && st && st.settings) {
      const spanSec = (liveEtaTracker.tsList[liveEtaTracker.tsList.length - 1] - liveEtaTracker.tsList[0]) / 1000;
      const effPerSec = (liveEtaTracker.tsList.length - 1) / Math.max(1, spanSec);
      const wCnt = Math.max(1, ((ev.status && ev.status.workers) || []).filter(w => w.state !== 'paused' && w.state !== 'error').length || 1);
      const avgGap = (Math.max(3, Number(st.settings.gapMin ?? 3)) + Math.max(3, Number(st.settings.gapMax ?? 10))) * 0.5;
      const measuredGen = (wCnt / effPerSec) - avgGap;
      if (measuredGen >= 2.5 && measuredGen <= 45) {
        const prev = Number(st.settings.avgGenSec) || 9.5;
        st.settings.avgGenSec = Math.round((prev * 0.85 + measuredGen * 0.15) * 10) / 10;
      }
    }
    if (ev.status) renderRunnerStatus(ev.status);
    const it = ev.item;
    if (!it) return;
    const recLen = (ev.status && ev.status.recent && ev.status.recent.length) || 1;
    prependRecentCard(it, recLen);

    // 대기열 진행도 실시간 반영 (복수 대기열 지원)
    if (it.progressKey && st) {
      ensureQueuesState();
      const targetSlot = (it.queueId && st.queues.find(q => q.id === it.queueId)) || st.queue;
      if (targetSlot && targetSlot.options) {
        targetSlot.options.progress = targetSlot.options.progress || {};
        targetSlot.options.progress[it.progressKey] = it.itemDone;
      }
      renderQueueDeck();
      renderQueueList();
    }
    // 폴더 i2i 실시간 반영
    if (it.i2iName) {
      if (st && st.i2i) {
        const fld = it.i2iFolder || st.i2i.folder || '';
        if (fld) {
          st.i2i.doneMap = st.i2i.doneMap || {};
          const arr = st.i2i.doneMap[fld] = st.i2i.doneMap[fld] || [];
          if (!arr.includes(it.i2iName)) arr.push(it.i2iName);
        }
      }
      const hit = i2iEntries.find(x => x.name === it.i2iName);
      if (hit) { hit.done = true; renderI2iList(); }
    }
    // 기록 재생성 실시간 반영
    if (it.regenOrig) {
      const doneObj = it.regenDone || { savedPath: it.path, verdict: it.verdict };
      if (st && st.regen) {
        st.regen.doneMap = st.regen.doneMap || {};
        st.regen.doneMap[it.regenOrig] = doneObj;
      }
      const hit = (regenData.items || []).find(x => x.path === it.regenOrig);
      if (hit) {
        hit.done = doneObj;
        hit.newThumb = it.thumb;
        renderRegenList();
      }
    }

    // 왼쪽 소스(셀렉·찐빠보정·보정·자르기 필름스트립) 실시간 자동 연동!
    if (it.sources) {
      APP.sources = it.sources;
      if (typeof renderSources === 'function') renderSources();
    }
    if (it.path && it.thumb && !APP.files.some(f => f.path === it.path)) {
      if (APP.activeSid === null || APP.activeSid === it.sid) {
        APP.files.push({
          path: it.path,
          name: it.name,
          rel: it.rel || it.name,
          sid: it.sid,
          thumb: it.thumb,
          raw: it.raw || it.thumb,
          excluded: false,
          edited: false,
          adj: false,
        });
        if (!APP.curPath) APP.curPath = it.path;
        clearTimeout(cullSyncTimer);
        cullSyncTimer = setTimeout(() => {
          if (typeof window.renderAllStrips === 'function') window.renderAllStrips();
          if (window.CULL && window.CULL.onFilesChanged) window.CULL.onFilesChanged();
        }, 450);
      }
    }
  };

  window.onOutputFinished = ev => {
    if (!ev) return;
    if (ev.keys) {
      keys = ev.keys;
      renderKeysUI();
    }
    if (ev.status) renderRunnerStatus(ev.status);
    if (ev.sound) playOutputSound('stop');
    scheduleSave();
    const isErr = !!(ev.aborted || (ev.errors && ev.errors.length && !ev.done));
    toast(ev.note || '출력이 끝났어요', isErr ? 'bad' : (ev.cancelled ? '' : 'good'));
    if (typeof window.renderAllStrips === 'function') window.renderAllStrips();
    if (window.CULL && window.CULL.onFilesChanged) window.CULL.onFilesChanged();
  };

  // =====================================================================
  // 공통 경로 미리보기 & 전체 상태 UI 동기화
  // =====================================================================
  function buildPreviewPath(sampleTitle) {
    const s = (st && st.settings) || {};
    const root = (s.saveDir || 'C:\\...\\Downloads\\NovelAI').replace(/[\\/]+$/, '');
    const parts = [root];
    if (s.byDate !== false) {
      const d = new Date();
      parts.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    }
    const clean = sanitizeFile(sampleTitle || '소란_교실 웃음', 'NovelAI');
    if (s.byChar !== false) {
      const idx = clean.indexOf('_');
      if (idx > 0) parts.push(clean.slice(0, idx).trim());
    }
    const ext = (s.saveFormat === 'png') ? 'png' : 'webp';
    parts.push(`${clean} (1).${ext}`);
    return parts.join('\\');
  }

  function updatePathPreviews() {
    if (!st) return;
    const autoName = (st.auto && st.auto.saveName) || '소란_교실 웃음';
    if ($('#outAutoPathPrev')) $('#outAutoPathPrev').textContent = '저장 위치 미리보기: ' + buildPreviewPath(autoName);
    if ($('#outSetPathPrev')) $('#outSetPathPrev').textContent = '예시 경로: ' + buildPreviewPath('소란_교실 웃음');
  }

  function syncAllFromState() {
    if (!st) return;
    syncAutoUI();
    renderCombo();
    syncQueueUI();
    syncI2iUI();
    syncRegenUI();
    renderMemoPane();
    syncSettingsUI();
    updatePathPreviews();
  }

  // =====================================================================
  // [1] 바로 생성 (Auto)
  // =====================================================================
  function syncAutoModelConstraints() {
    const a = (st && st.auto) || {};
    const mid = String(a.model || 'nai-diffusion-5-full');
    const isV5 = mid.startsWith('nai-diffusion-5');
    const isMed = mid.endsWith('-medium');
    if ($('#outAutoSched')) {
      if (isV5) {
        $('#outAutoSched').value = 'karras';
        a.noiseSchedule = 'karras';
      }
      $('#outAutoSched').disabled = isV5;
    }
    if ($('#outAutoSteps')) {
      if (isMed) $('#outAutoSteps').value = 14;
      $('#outAutoSteps').disabled = isMed;
    }
    if ($('#outAutoSampler')) {
      if (isMed) $('#outAutoSampler').value = 'k_euler_ancestral';
      $('#outAutoSampler').disabled = isMed;
    }
    if ($('#outAutoRescale')) {
      if (isMed) $('#outAutoRescale').value = 0;
      $('#outAutoRescale').disabled = isMed;
    }
  }

  function updateAutoTokens() {
    if (!window.NAI_TOK) return;
    NAI_TOK.refreshAllVisibleBadges($('#tab-output [data-out-pane="auto"]') || document);
    const el = $('#outAutoTokSum');
    if (!el || !st || !st.auto) return;
    const mod = st.auto.model || ($('#outAutoModel') && $('#outAutoModel').value) || 'nai-diffusion-5-full';
    const pos = NAI_TOK.countCombined({
      base: st.auto.basePrompt || '',
      chars: st.auto.characters || [],
      modelId: mod,
      isNegative: false,
    });
    const neg = NAI_TOK.countCombined({
      base: st.auto.baseNegativePrompt || '',
      chars: st.auto.characters || [],
      modelId: mod,
      isNegative: true,
    });
    NAI_TOK.renderSummaryBadge(el, pos, neg);
  }

  function syncAutoUI() {
    const a = st.auto = st.auto || {};
    if ($('#outAutoName')) $('#outAutoName').value = a.saveName || '';
    const cm = a.countMode === 'forever' ? 'forever' : 'count';
    $$('#outAutoCountSeg button').forEach(b => b.classList.toggle('active', b.dataset.cm === cm));
    if ($('#outAutoCount')) {
      $('#outAutoCount').value = a.count || 20;
      $('#outAutoCount').disabled = (cm === 'forever');
    }
    if ($('#outAutoModel') && a.model) $('#outAutoModel').value = a.model;
    if ($('#outAutoRes') && a.resolution) $('#outAutoRes').value = a.resolution;
    if ($('#outAutoSteps')) $('#outAutoSteps').value = a.steps ?? 28;
    if ($('#outAutoGuidance')) $('#outAutoGuidance').value = a.guidance ?? 5.0;
    if ($('#outAutoSeed')) $('#outAutoSeed').value = a.seed ?? '';
    if ($('#outAutoSampler') && a.sampler) $('#outAutoSampler').value = a.sampler;
    if ($('#outAutoSched') && a.noiseSchedule) $('#outAutoSched').value = a.noiseSchedule;
    if ($('#outAutoRescale')) $('#outAutoRescale').value = a.cfgRescale ?? 0;
    if ($('#outAutoVariety')) $('#outAutoVariety').checked = !!a.variety;
    if ($('#outAutoBase')) $('#outAutoBase').value = a.basePrompt || '';
    if ($('#outAutoNeg')) $('#outAutoNeg').value = a.baseNegativePrompt || '';
    syncAutoModelConstraints();
    updateAutoEtaInfo();
    renderCharBlocks($('#outAutoCharList'), a.characters = a.characters || [], () => { updateAutoTokens(); scheduleSave(); });
    updateAutoTokens();
    a.references = NAI_REFS.normalizeList(a.references);
    renderAutoRefBar();
  }

  function autoSharedRefHint(useAuto) {
    if (!useAuto) return '';
    const cnt = NAI_REFS.activeCount(st && st.auto && st.auto.references);
    return cnt > 0
      ? `현재 [바로 생성] 탭의 레퍼런스 이미지 ${cnt}장을 공유해 적용합니다. (여기에 전용 레퍼런스를 추가하면 전용 이미지가 우선 적용돼요)`
      : '[바로 생성] 레퍼런스 공유 켜짐 — 현재 바로 생성 탭에 등록된 활성 레퍼런스 이미지가 없습니다.';
  }

  function refreshDependentAutoRefBars() {
    if (st && st.queue && st.queue.options && st.queue.options.useAutoReferences) syncQueueRefBar();
    if (st && st.i2i && st.i2i.useAutoReferences) syncI2iRefBar();
    if (st && st.regen && st.regen.useAutoReferences) syncRegenRefBar();
  }

  function renderAutoRefBar() {
    const a = st.auto = st.auto || {};
    if (!Array.isArray(a.references)) a.references = [];
    NAI_REFS.normalizeInPlace(a.references);
    NAI_REFS.renderList($('#outAutoRefList'), a.references, () => {
      refreshDependentAutoRefBars();
      scheduleSave();
    }, {
      clearBtn: $('#btnOutAutoClearRef'),
      getModel: () => (st && st.auto && st.auto.model) || ($('#outAutoModel') && $('#outAutoModel').value) || 'nai-diffusion-5-full',
      emptyText: '추가된 레퍼런스 이미지가 없습니다. [+ 레퍼런스 추가]를 누르거나 이미지를 끌어다 놓아 고정할 수 있어요.',
    });
  }

  function renderCharBlocks(container, charsArr, onChange, focusIdx = -1) {
    if (!container) return;
    if (!charsArr.length) {
      container.innerHTML = '<div class="tiny">추가된 캐릭터 블록이 없습니다. [+ 캐릭터 추가]를 누르면 인물별 프롬프트·네거티브·위치를 따로 지정할 수 있어요.</div>';
      return;
    }
    container.innerHTML = charsArr.map((c, idx) => `
      <div class="out-char-box" data-cidx="${idx}">
        <div class="out-char-head">
          <span>캐릭터 ${idx + 1}</span>
          <div class="row" style="gap:5px;">
            <span class="tiny">위치 X</span>
            <input type="number" class="ch-x" min="0" max="1" step="0.05" value="${c.x ?? 0.5}" style="width:62px;height:22px;">
            <span class="tiny">Y</span>
            <input type="number" class="ch-y" min="0" max="1" step="0.05" value="${c.y ?? 0.5}" style="width:62px;height:22px;">
            <button type="button" class="btn btn-bad btn-sm ch-del">삭제</button>
          </div>
        </div>
        <textarea class="ch-p" rows="2" placeholder="캐릭터 ${idx + 1} 태그 (;; 입력 시 자동으로 다음 캐릭터 블록으로 분리)">${esc(c.prompt || '')}</textarea>
        <input type="text" class="ch-u" value="${escAttr(c.uc || '')}" placeholder="캐릭터 ${idx + 1} 네거티브 (선택)">
      </div>`).join('');

    container.querySelectorAll('.out-char-box').forEach(box => {
      const idx = parseInt(box.dataset.cidx, 10);
      const item = charsArr[idx];
      const ta = box.querySelector('.ch-p');
      const handleCharInput = e => {
        const val = ta.value;
        if (!e.isComposing && (val.includes(';;') || val.includes('；；'))) {
          const parts = val.split(/\s*(?:;;|；；)\s*/);
          item.prompt = parts[0];
          const rest = parts.slice(1);
          if (rest.length) {
            const extras = rest.map(p => ({ prompt: p, uc: '', x: 0.5, y: 0.5 }));
            charsArr.splice(idx + 1, 0, ...extras);
            renderCharBlocks(container, charsArr, onChange, idx + extras.length);
            onChange();
            return;
          }
        }
        item.prompt = val;
        onChange();
      };
      ta.oninput = handleCharInput;
      ta.addEventListener('compositionend', handleCharInput);
      box.querySelector('.ch-u').oninput = e => { item.uc = e.target.value; onChange(); };
      box.querySelector('.ch-x').onchange = e => { item.x = parseFloat(e.target.value) ?? 0.5; onChange(); };
      box.querySelector('.ch-y').onchange = e => { item.y = parseFloat(e.target.value) ?? 0.5; onChange(); };
      box.querySelector('.ch-del').onclick = () => {
        charsArr.splice(idx, 1);
        renderCharBlocks(container, charsArr, onChange);
        onChange();
      };
    });

    if (focusIdx >= 0) {
      const targetTa = container.querySelector(`.out-char-box[data-cidx="${focusIdx}"] .ch-p`);
      if (targetTa) {
        targetTa.focus();
        const len = targetTa.value.length;
        targetTa.setSelectionRange(len, len);
      }
    }
  }

  function bindAutoPane() {
    const bind = (sel, key, parse = v => v) => {
      const el = $(sel);
      if (!el) return;
      const evName = (el.tagName === 'SELECT' || el.type === 'checkbox') ? 'onchange' : 'oninput';
      el[evName] = e => {
        st.auto[key] = el.type === 'checkbox' ? el.checked : parse(e.target.value);
        if (key === 'saveName') updatePathPreviews();
        if (key === 'model') {
          syncAutoModelConstraints();
          renderAutoRefBar();
        }
        if (key === 'model' || key === 'resolution' || key === 'steps') renderKeysUI();
        if (key === 'count' || key === 'model') updateAutoEtaInfo();
        if (key === 'model' || key === 'basePrompt' || key === 'baseNegativePrompt') updateAutoTokens();
        scheduleSave();
      };
    };
    bind('#outAutoName', 'saveName');
    bind('#outAutoCount', 'count', v => Math.max(1, parseInt(v, 10) || 1));
    bind('#outAutoModel', 'model');
    bind('#outAutoRes', 'resolution');
    bind('#outAutoSteps', 'steps', v => Math.max(1, Math.min(50, parseInt(v, 10) || 28)));
    bind('#outAutoGuidance', 'guidance', v => parseFloat(v) || 5.0);
    bind('#outAutoSeed', 'seed');
    bind('#outAutoSampler', 'sampler');
    bind('#outAutoSched', 'noiseSchedule');
    bind('#outAutoRescale', 'cfgRescale', v => parseFloat(v) || 0);
    bind('#outAutoVariety', 'variety');
    bind('#outAutoBase', 'basePrompt');
    bind('#outAutoNeg', 'baseNegativePrompt');

    $$('#outAutoCountSeg button').forEach(b => {
      b.onclick = () => {
        st.auto.countMode = b.dataset.cm;
        syncAutoUI();
        scheduleSave();
      };
    });

    if ($('#btnOutAutoAddChar')) {
      $('#btnOutAutoAddChar').onclick = () => {
        st.auto.characters = st.auto.characters || [];
        st.auto.characters.push({ prompt: '', uc: '', x: 0.5, y: 0.5 });
        renderCharBlocks($('#outAutoCharList'), st.auto.characters, () => { updateAutoTokens(); scheduleSave(); }, st.auto.characters.length - 1);
        updateAutoTokens();
        scheduleSave();
      };
    }

    if ($('#btnOutAutoAddRef')) {
      $('#btnOutAutoAddRef').onclick = async () => {
        if (!Array.isArray(st.auto.references)) st.auto.references = [];
        NAI_REFS.normalizeInPlace(st.auto.references);
        const added = await NAI_REFS.pickInto(st.auto.references, 16);
        if (added > 0) {
          renderAutoRefBar();
          refreshDependentAutoRefBars();
          scheduleSave();
          toast(`레퍼런스 이미지 ${added}장을 추가했어요`, 'good');
        }
      };
    }

    if ($('#btnOutAutoClearRef')) {
      $('#btnOutAutoClearRef').onclick = () => {
        st.auto.references = [];
        renderAutoRefBar();
        refreshDependentAutoRefBars();
        scheduleSave();
      };
    }

    if ($('#btnOutAutoToQueue')) {
      $('#btnOutAutoToQueue').onclick = () => {
        ensureQueuesState();
        const a = st.auto;
        const item = makeQueueItemFromAuto(a);
        st.queue.items.push(item);
        selQueueId = item.id;
        renderQueueDeck();
        renderQueueList();
        renderQueueDetail();
        scheduleSave();
        toast(`'${item.title}' 항목을 [${st.queue.name}]에 추가했어요`, 'good');
      };
    }

    if ($('#btnOutAutoToMemo')) {
      $('#btnOutAutoToMemo').onclick = () => {
        const a = st.auto;
        const m = createMemoFromValues(a.saveName || '바로 생성 메모', {
          basePrompt: a.basePrompt || '',
          baseNegativePrompt: a.baseNegativePrompt || '',
          characterPrompt: (a.characters || []).map(c => c.prompt || '').filter(Boolean).join(' ;; '),
          characterNegativePrompt: (a.characters || []).map(c => c.uc || '').filter(Boolean).join(' ;; '),
        });
        st.memos.items.unshift(m);
        selMemoId = m.id;
        renderMemoPane();
        scheduleSave();
        toast(`'${m.name}' 메모로 저장했어요`, 'good');
      };
    }

    if ($('#btnOutStartAuto')) {
      $('#btnOutStartAuto').onclick = async () => {
        await flushSave();
        liveEtaTracker = { startedAt: 0, tsList: [] };
        const r = await api('output_start', 'auto');
        if (!r || !r.ok) {
          toast((r && r.why) || '출력을 시작하지 못했어요', 'bad');
          if (r && r.why && r.why.includes('API 키')) openKeysModal();
          return;
        }
        playOutputSound('start');
        toast(`${r.workers}개 API 키로 병렬 출력을 시작했어요!`, 'good');
      };
    }
  }

  function makeQueueItemFromAuto(a) {
    const title = (a.saveName || '').trim() || `대기열 ${(st.queue.items || []).length + 1}`;
    return {
      id: genId('q'),
      title,
      folderName: title.includes('_') ? title.split('_')[0].trim() : '',
      basePrompt: a.basePrompt || '',
      baseNegativePrompt: a.baseNegativePrompt || '',
      characterPrompt: (a.characters || []).map(c => c.prompt || '').join(' ;; '),
      negativePrompt: (a.characters || []).map(c => c.uc || '').join(' ;; '),
      characters: JSON.parse(JSON.stringify(a.characters || [])),
      count: Math.max(1, parseInt(a.count, 10) || 1),
      model: a.model || '',
      resolution: a.resolution || 'landscape',
      steps: a.steps || 28,
      guidance: a.guidance ?? 5.0,
      seed: a.seed || null,
      ...(Array.isArray(a.references) && a.references.length ? { references: NAI_REFS.normalizeList(a.references) } : {}),
    };
  }

  // =====================================================================
  // [2] 조합 생성기 (Design A + 2인 짝 source#/target#/mutual# 100% 호환)
  // =====================================================================
  function parseComboLine(line) {
    let text = String(line || '').trim();
    if (!text) return null;
    // '1. 웃음 = smile' 같은 번호 목록 머리말만 지우고 '1girl, smile'의 숫자는 절대 건드리지 않음
    if (/^\d+\s*[.)\]:．。、]\s*[^=]{1,30}=/.test(text)) {
      text = text.replace(/^\d+\s*[.)\]:．。、]\s*/, '').trim();
    }
    const m = text.match(/^([^=,{}\[\]]{1,30}?)\s*=\s*(.*)$/s);
    if (!m || m[2].startsWith('=')) return { name: '', tags: text };
    return { name: m[1].trim(), tags: m[2].trim() };
  }

  function parseExprEntries(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map(parseComboLine)
      .filter(e => e && (e.name || e.tags));
  }

  function writeExprEntries(owner, entries) {
    owner.expressions = entries.map((e, i) => {
      const nm = String(e.name || '').replace(/[=\n{}\[\]]/g, '').replace(/\s*[,，]\s*/g, '·').trim().slice(0, 30);
      const tg = String(e.tags || '').replace(/\s*\n\s*/g, ' ').trim();
      if (nm && !/^\d+$/.test(nm)) return `${nm} = ${tg}`;
      return tg || `표정${i + 1} = `;
    }).join('\n');
  }

  function comboCharByName(name, all = st.combo.chars) {
    const k = String(name || '').trim();
    return k ? (all || []).find(c => String(c.code || '').trim() === k) || null : null;
  }

  function comboResolveLook(src, all, depth = 0) {
    const splitS = v => String(v || '').split(/\s*(?:;;|；；)\s*/);
    const ref = src.ref ? comboCharByName(src.ref, all) : null;
    if (ref && ref !== src && depth < 3) {
      const lk = comboResolveLook(ref, all, depth + 1);
      return { appearance: splitS(lk.appearance)[0] || '', negative: splitS(lk.negative)[0] || '', linked: src.ref };
    }
    return { appearance: String(src.appearance || ''), negative: String(src.negative || ''), linked: '' };
  }

  function comboLiveMembers(ch) {
    return (Array.isArray(ch.members) ? ch.members : []).filter(m =>
      (m.ref || '').trim() || (m.appearance || '').trim() || (m.expressions || '').trim() || (m.negative || '').trim()
    );
  }

  function comboCharMembers(ch, all = st.combo.chars) {
    const splitS = v => String(v || '').split(/\s*(?:;;|；；)\s*/);
    const members = [];
    const mainLook = comboResolveLook(ch, all);
    const appParts = splitS(mainLook.appearance);
    const negParts = splitS(mainLook.negative);
    const exprLines = parseExprEntries(ch.expressions).map(e => splitS(e.tags));
    const extras = comboLiveMembers(ch).map(ex => {
      const lk = comboResolveLook(ex, all);
      return {
        appearance: lk.appearance.trim(),
        expressions: parseExprEntries(ex.expressions).map(e => e.tags),
        negative: lk.negative.trim(),
      };
    });
    const w = Math.max(appParts.length, negParts.length, 1);
    for (let j = 0; j < w; j++) {
      members.push({
        appearance: (appParts[j] || '').trim(),
        negative: (negParts[j] || '').trim(),
        expressions: exprLines.map(p => (p[j] || '').trim()),
      });
    }
    extras.forEach((ex, k) => {
      const j = w + k;
      const fromLines = exprLines.map(p => (p[j] || '').trim());
      if (fromLines.some(Boolean)) {
        const own = ex.expressions;
        const pick = i => fromLines[i] || (own.length === 1 ? own[0] : (own[i] || ''));
        ex = { ...ex, expressions: exprLines.map((_, i) => pick(i)) };
      }
      members.push(ex);
    });
    return members;
  }

  function comboPeopleNames(ch) {
    if (!ch) return ['인물 1'];
    const cnt = comboCharMembers({ ...ch, expressions: '' }).length;
    const names = [ch.ref || (ch.code || '').trim() || '인물 1'];
    for (const m of comboLiveMembers(ch)) names.push(m.ref || `인물 ${names.length + 1}`);
    while (names.length < cnt) names.push(`인물 ${names.length + 1}`);
    return names.slice(0, cnt);
  }

  function comboEmoOwner() {
    const c = st.combo;
    if (c.emoShared) {
      return {
        get expressions() { return c.sharedExpressions || ''; },
        set expressions(v) { c.sharedExpressions = v; },
      };
    }
    return c.chars[genActiveChar] || null;
  }

  function comboBgListFor(ch) {
    const c = st.combo;
    return c.bgShared === false ? (ch ? (ch.bgs = ch.bgs || []) : []) : (c.bgs = c.bgs || []);
  }

  function ensureComboNamingTemplate(naming) {
    if (!naming || typeof naming !== 'object') return '{캐릭터}_{배경} {표정}';
    if (naming.template && String(naming.template).trim()) return String(naming.template);
    // 오토세이버 nameOrder / nameOn / nameSep 레거시 설정에서 템플릿 자동 합성
    const tokMap = { char: '{캐릭터}', bg: '{배경}', emo: '{표정}' };
    const order = Array.isArray(naming.nameOrder) && naming.nameOrder.length ? naming.nameOrder : ['char', 'bg', 'emo'];
    const nameOn = (naming.nameOn && typeof naming.nameOn === 'object') ? naming.nameOn : { char: true, bg: true, emo: true };
    const sep = naming.nameSep !== undefined ? String(naming.nameSep) : '_';
    const activeTokens = order.filter(ax => nameOn[ax] !== false && tokMap[ax]).map(ax => tokMap[ax]);
    naming.template = activeTokens.length ? activeTokens.join(sep) : '{캐릭터}_{배경} {표정}';
    return naming.template;
  }

  function renderTemplateName(tpl, vals) {
    const map = { '캐릭터': 'char', char: 'char', '배경': 'bg', bg: 'bg', '표정': 'emo', '감정': 'emo', emo: 'emo' };
    const out = String(tpl || '{캐릭터}_{배경} {표정}').replace(/\{\s*([^{}\s]+)\s*\}/g, (w, k) => {
      const ax = map[k] || map[k.toLowerCase()];
      return ax ? String(vals[ax] || '') : w;
    });
    return sanitizeFile(out, '조합');
  }

  function buildComboPlan() {
    const c = st.combo;
    const effChars = c.emoShared
      ? (c.chars || []).map(ch => ({ ...ch, expressions: c.sharedExpressions || '' }))
      : (c.chars || []);
    const excl = new Set(c.excluded || []);
    c.naming = c.naming || {};
    const tpl = ensureComboNamingTemplate(c.naming);
    const entries = [];

    effChars.forEach((ch, ci) => {
      if (ch.noSolo) return;
      const charName = sanitizeFile((ch.code || '').trim() || `캐릭터 ${ci + 1}`);
      const members = comboCharMembers(ch, c.chars);
      const emoEntries = parseExprEntries(ch.expressions);
      const emoCount = Math.max(emoEntries.length, 0, ...members.map(m => m.expressions.length));
      const bgs = c.bgShared === false ? (c.chars[ci].bgs || []) : (c.bgs || []);
      const emoSeen = new Map();
      const emoUniqueNames = [];
      for (let ei = 0; ei < emoCount; ei++) {
        const baseEmo = sanitizeFile((emoEntries[ei] && emoEntries[ei].name) || String(ei + 1));
        const seenCnt = emoSeen.get(baseEmo) || 0;
        emoSeen.set(baseEmo, seenCnt + 1);
        emoUniqueNames.push({ baseEmo, dupSuffix: seenCnt > 0 ? `#${seenCnt + 1}` : '' });
      }
      bgs.forEach((bg, bi) => {
        const bgName = sanitizeFile((bg.code || '').trim() || `배경 ${bi + 1}`);
        for (let ei = 0; ei < emoCount; ei++) {
          const { baseEmo: emoName, dupSuffix } = emoUniqueNames[ei];
          const title = renderTemplateName(tpl, { char: charName, bg: bgName, emo: emoName });
          const legacyKey = `${charName}\u241f${bgName}\u241f${emoName}`;
          const key = dupSuffix ? `${legacyKey}${dupSuffix}` : legacyKey;
          const isExcl = excl.has(key) || (!dupSuffix && excl.has(legacyKey));
          entries.push({
            ci, bi, ei, charName, bgName, emoName, title, folderName: charName,
            key, excluded: isExcl,
          });
        }
      });
    });

    // loopOrder 지정 시 축 순서대로 정렬 (예: ['bg', 'char', 'emo'])
    const loopOrder = Array.isArray(c.naming.loopOrder) ? c.naming.loopOrder : null;
    if (loopOrder && loopOrder.length === 3) {
      const idxKey = { char: 'ci', bg: 'bi', emo: 'ei' };
      entries.sort((a, b) => {
        for (const ax of loopOrder) {
          const k = idxKey[ax];
          if (k && a[k] !== b[k]) return a[k] - b[k];
        }
        return 0;
      });
    }
    return entries;
  }

  function collectComboCharReferences(ch, all = st.combo.chars) {
    if (!ch) return [];
    const seen = new Set();
    const out = [];
    const pushList = list => {
      for (const raw of (list || [])) {
        if (out.length >= 8) break;
        const e = NAI_REFS.normalizeEntry(raw);
        if (!e || e.enabled === false) continue;
        const k = e.path || e.dataUrl || e.b64;
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(e);
      }
    };
    pushList(ch.references);
    if (ch.ref) {
      const linked = comboCharByName(ch.ref, all);
      if (linked && linked !== ch) pushList(linked.references);
    }
    for (const m of comboLiveMembers(ch)) {
      pushList(m.references);
      if (m.ref) {
        const linkedM = comboCharByName(m.ref, all);
        if (linkedM && linkedM !== ch) pushList(linkedM.references);
      }
    }
    return out;
  }

  function expandComboToQueueItems() {
    const c = st.combo;
    const plan = buildComboPlan().filter(e => !e.excluded);
    const effChars = c.emoShared
      ? (c.chars || []).map(ch => ({ ...ch, expressions: c.sharedExpressions || '' }))
      : (c.chars || []);
    const membersByChar = effChars.map(ch => comboCharMembers(ch, c.chars));
    const refsByChar = (c.chars || []).map(ch => collectComboCharReferences(ch, c.chars));
    const cnt = Math.max(1, parseInt(c.count, 10) || 1);
    const ensureComma = v => {
      const t = String(v || '').trim();
      return !t ? '' : (/,\s*$/.test(t) ? t : `${t},`);
    };

    return plan.map(entry => {
      const members = membersByChar[entry.ci];
      const charRefs = refsByChar[entry.ci] || [];
      const bgs = c.bgShared === false ? (c.chars[entry.ci].bgs || []) : (c.bgs || []);
      const bg = bgs[entry.bi] || {};
      const bgTags = String(bg.tags || '').trim();
      const bgNeg = String(bg.negative || '').trim();
      const exprFor = m => {
        const list = m.expressions || [];
        const raw = list.length === 1 ? list[0] : (list[entry.ei] || '');
        return members.length > 1
          ? raw
          : String(raw || '').replace(ACTION_TAG_RE, '').replace(/^\s*,\s*|\s*,\s*$/g, '').trim();
      };
      const prompts = members.map((m, mi) => [m.appearance, exprFor(m), mi === 0 ? bgTags : ''].map(ensureComma).filter(Boolean).join('\n'));
      const negs = members.map((m, mi) => [m.negative, mi === 0 ? bgNeg : ''].filter(Boolean).join(', '));
      const item = {
        id: genId('q'),
        title: entry.title,
        folderName: entry.folderName,
        basePrompt: c.base || '',
        baseNegativePrompt: c.baseNeg || '',
        characterPrompt: prompts.join(' ;; '),
        negativePrompt: negs.join(' ;; '),
        count: cnt,
        axes: { char: entry.charName, bg: entry.bgName, emo: entry.emoName },
      };
      if (charRefs.length) item.references = JSON.parse(JSON.stringify(charRefs));
      return item;
    });
  }

  function readActionTag(parts) {
    const found = [0, 1].map(j => {
      const m = [...String(parts[j] || '').matchAll(ACTION_TAG_RE)][0];
      return m ? { kind: m[2].toLowerCase(), word: m[3].trim() } : null;
    });
    const word = (found[0] && found[0].word) || (found[1] && found[1].word) || '';
    let dir = '';
    if ((found[0] && found[0].kind === 'source') || (found[1] && found[1].kind === 'target')) dir = '12';
    else if ((found[0] && found[0].kind === 'target') || (found[1] && found[1].kind === 'source')) dir = '21';
    else if ((found[0] && found[0].kind === 'mutual') || (found[1] && found[1].kind === 'mutual')) dir = 'both';
    return { word, dir };
  }

  function writeActionTag(parts, word, dir) {
    const strip = t => String(t || '').replace(ACTION_TAG_RE, '').replace(/^\s*,\s*|\s*,\s*$/g, '').replace(/,\s*,/g, ',').trim();
    const out = [strip(parts[0]), strip(parts[1])];
    const w = String(word || '').replace(/[#,;=\n]/g, ' ').trim();
    if (w && dir) {
      const add = (j, k) => { out[j] = [out[j], `${k}#${w}`].filter(Boolean).join(', '); };
      if (dir === '12') { add(0, 'source'); add(1, 'target'); }
      if (dir === '21') { add(0, 'target'); add(1, 'source'); }
      if (dir === 'both') { add(0, 'mutual'); add(1, 'mutual'); }
    }
    return [...out, ...parts.slice(2)];
  }

  function updateComboTokens() {
    if (!window.NAI_TOK || !st || !st.combo) return;
    const el = $('#outComboTokSum');
    if (!el) return;
    const mod = (st.queue && st.queue.options && st.queue.options.defaultModel) || (st.auto && st.auto.model) || 'nai-diffusion-5-full';
    const limInfo = NAI_TOK.limitForModel(mod);
    const items = expandComboToQueueItems();
    if (!items.length) {
      const basePos = NAI_TOK.countCombined({ base: st.combo.base || '', chars: [], modelId: mod, isNegative: false });
      const baseNeg = NAI_TOK.countCombined({ base: st.combo.baseNeg || '', chars: [], modelId: mod, isNegative: true });
      if (basePos.total > 0 || baseNeg.total > 0) {
        NAI_TOK.renderSummaryBadge(el, basePos, baseNeg, { prefix: '베이스 ' });
      } else {
        el.textContent = '';
      }
      return;
    }
    let bestPos = null, bestNeg = null, overCnt = 0;
    const byTitle = new Map();
    items.forEach(it => {
      const pos = NAI_TOK.countCombined({ base: it.basePrompt || '', chars: [it.characterPrompt || ''], modelId: mod, isNegative: false });
      const neg = NAI_TOK.countCombined({ base: it.baseNegativePrompt || '', chars: [it.negativePrompt || ''], modelId: mod, isNegative: true });
      if (!bestPos || pos.total > bestPos.total) bestPos = pos;
      if (!bestNeg || neg.total > bestNeg.total) bestNeg = neg;
      const isOver = pos.status === 'over' || neg.status === 'over';
      if (isOver) overCnt++;
      byTitle.set(it.title, { pos, neg, isOver });
    });
    if (overCnt > 0) {
      el.className = 'nai-tok-sum over';
      el.textContent = `⚠ 토큰 초과 ${overCnt}개 · 최대 ${bestPos.total.toLocaleString()}/${limInfo.limit.toLocaleString()} tok`;
      el.dataset.tip = `[${limInfo.label} 한도 ${limInfo.limit.toLocaleString()}] 조합 중 ${overCnt}개가 토큰 한도를 넘었습니다 (최대 긍정 ${bestPos.total} · 최대 부정 ${bestNeg.total} tok)`;
    } else if (bestPos && bestNeg) {
      NAI_TOK.renderSummaryBadge(el, bestPos, bestNeg, { prefix: '최대 ' });
    }
    $$('#outComboCards .out-ccard').forEach(card => {
      const fileEl = card.querySelector('.out-ccard-file');
      const ttl = fileEl ? fileEl.textContent : '';
      const info = byTitle.get(ttl);
      card.classList.toggle('tok-over', !!(info && info.isOver));
      if (info) {
        card.dataset.tip = `${ttl} — 긍정 ${info.pos.total} · 부정 ${info.neg.total} / ${limInfo.limit} tok${info.isOver ? ' (⚠ 한도 초과)' : ''}`;
      }
    });
  }

  function renderCombo(renderInsp = true) {
    if (!st || !st.combo || !$('#outComboPickers')) return;
    const c = st.combo;
    c.chars = c.chars || [];
    c.bgs = c.bgs || [];
    c.naming = c.naming || { template: '{캐릭터}_{배경} {표정}' };
    if (genActiveChar >= c.chars.length) genActiveChar = Math.max(0, c.chars.length - 1);

    const plan = buildComboPlan();
    const included = plan.filter(e => !e.excluded);
    const perChar = c.chars.map((_, ci) => included.filter(e => e.ci === ci).length);

    const actCh = c.chars[genActiveChar];
    const bgs = c.bgShared === false ? (actCh ? (actCh.bgs || []) : []) : c.bgs;
    const owner = comboEmoOwner();
    const emos = owner ? parseExprEntries(owner.expressions) : [];

    const charChips = c.chars.map((ch, i) => {
      const nm = (ch.code || '').trim() || `캐릭터 ${i + 1}`;
      const refCnt = collectComboCharReferences(ch, c.chars).length;
      const cls = ['out-chip', i === genActiveChar ? 'active' : '', (genSel.type === 'char' && genSel.index === i) ? 'selected' : ''].filter(Boolean).join(' ');
      const refDot = refCnt > 0 ? ` · 레퍼${refCnt}` : '';
      return `<button type="button" class="${cls}" data-ck="char" data-ci="${i}" title="${escAttr(nm + refDot)}">${esc(nm)}<span class="cnt">${ch.noSolo ? '짝용' : perChar[i]}${refCnt ? `·R${refCnt}` : ''}</span></button>`;
    }).join('');

    const bgChips = bgs.map((bg, i) => {
      const nm = (bg.code || '').trim() || `배경 ${i + 1}`;
      const cls = ['out-chip', (genSel.type === 'bg' && genSel.index === i) ? 'selected' : ''].filter(Boolean).join(' ');
      return `<button type="button" class="${cls}" data-ck="bg" data-ci="${i}">${esc(nm)}</button>`;
    }).join('');

    const emoChips = emos.map((em, i) => {
      const nm = (em.name || '').trim() || String(i + 1);
      const cls = ['out-chip', (genSel.type === 'emo' && genSel.index === i) ? 'selected' : ''].filter(Boolean).join(' ');
      return `<button type="button" class="${cls}" data-ck="emo" data-ci="${i}">${esc(nm)}</button>`;
    }).join('');

    $('#outComboPickers').innerHTML = `
      <span class="out-pk-lbl">베이스</span>
      <div class="out-chips">
        <button type="button" class="out-chip ${!genSel.type ? 'selected' : ''}" data-ck="base"><span class="chip-txt">공통 베이스 · ${esc((c.base || '').slice(0, 32) || '클릭해 입력')}</span></button>
      </div>
      <span class="out-pk-lbl">캐릭터</span>
      <div class="out-chips">${charChips}<button type="button" class="out-chip-add" data-cadd="char" title="캐릭터 추가">+</button></div>
      <span class="out-pk-lbl">배경</span>
      <div class="out-chips">
        ${c.bgShared !== false || actCh ? `${bgChips}<button type="button" class="out-chip-add" data-cadd="bg" title="배경 추가">+</button>` : '<span class="tiny">캐릭터를 먼저 추가해 주세요</span>'}
        <label class="sw" style="margin-left:6px;"><input type="checkbox" id="chkComboBgShared" ${c.bgShared !== false ? 'checked' : ''}><span class="tiny">모든 캐릭터 공통</span></label>
      </div>
      <span class="out-pk-lbl">표정</span>
      <div class="out-chips">
        ${owner ? `${emoChips}<button type="button" class="out-chip-add" data-cadd="emo" title="표정 추가">+</button><button type="button" class="btn btn-ghost btn-sm" data-cbulk="emo" style="height:23px;padding:0 7px;font-size:11px;">여러 줄 편집</button>` : '<span class="tiny">캐릭터를 먼저 추가해 주세요</span>'}
        <label class="sw" style="margin-left:6px;"><input type="checkbox" id="chkComboEmoShared" ${c.emoShared ? 'checked' : ''}><span class="tiny">모든 캐릭터 공통</span></label>
      </div>
    `;

    // 결과 카드 그리드
    const charTitle = actCh ? ((actCh.code || '').trim() || `캐릭터 ${genActiveChar + 1}`) : '';
    $('#outComboResultTitle').textContent = actCh ? `만들어질 그림 · ${charTitle} (${perChar[genActiveChar] || 0}개)` : '만들어질 그림';
    const cardsBox = $('#outComboCards');
    const charPlan = plan.filter(e => e.ci === genActiveChar);
    const actEmoCnt = charPlan.reduce((mx, e) => Math.max(mx, e.ei + 1), emos.length);
    if (!actCh || actCh.noSolo || !bgs.length || !actEmoCnt) {
      cardsBox.style.gridTemplateColumns = '1fr';
      const why = !c.chars.length
        ? '+ 버튼으로 캐릭터·배경·표정을 추가하면 조합 카드가 자동으로 만들어집니다.'
        : (actCh && actCh.noSolo ? '이 캐릭터는 [2인 짝 불러오기 전용]으로 설정되어 단독 카드는 만들지 않습니다.' : '배경과 표정을 1개 이상 추가해 주세요.');
      cardsBox.innerHTML = `<div class="tiny" style="padding:20px;text-align:center;">${esc(why)}</div>`;
    } else {
      const byCell = new Map(charPlan.map(e => [`${e.ei}:${e.bi}`, e]));
      cardsBox.style.gridTemplateColumns = `repeat(${bgs.length}, minmax(105px, 1fr))`;
      let html = bgs.map((b, bi) => `<div class="out-ccol-h">${esc((b.code || '').trim() || `배경 ${bi + 1}`)}</div>`).join('');
      for (let ei = 0; ei < actEmoCnt; ei++) {
        const em = emos[ei];
        bgs.forEach((_, bi) => {
          const e = byCell.get(`${ei}:${bi}`);
          if (!e) { html += '<div></div>'; return; }
          html += `
            <button type="button" class="out-ccard ${e.excluded ? 'excluded' : ''}" data-ckey="${escAttr(e.key)}" title="${escAttr(e.title)}">
              <span class="out-ccard-emo">${esc((em && em.name ? em.name.trim() : '') || e.emoName || String(ei + 1))}</span>
              <span class="out-ccard-file">${e.excluded ? '제외됨' : esc(e.title)}</span>
              <span class="out-ccard-chk">${e.excluded ? '' : '✓'}</span>
            </button>`;
        });
      }
      cardsBox.innerHTML = html;
    }

    // 하단 이름 규칙 & 중복 파일명 경고 & 합계
    const tpl = ensureComboNamingTemplate(c.naming);
    const matchedPreset = NAME_PRESETS.find(p => p.tpl && p.tpl === tpl);
    const curPresetVal = $('#outComboNamePreset')?.value;
    const isCustomMode = (curPresetVal === 'custom' && (!matchedPreset || document.activeElement === $('#outComboTemplate'))) || !matchedPreset;
    if ($('#outComboNamePreset')) $('#outComboNamePreset').value = isCustomMode ? 'custom' : matchedPreset.id;
    if ($('#outComboCustomWrap')) $('#outComboCustomWrap').classList.toggle('hidden', !isCustomMode);
    if ($('#outComboTemplate') && document.activeElement !== $('#outComboTemplate')) {
      $('#outComboTemplate').value = tpl;
    }

    if ($('#outComboDupWarn')) {
      const titleCounts = new Map();
      included.forEach(e => titleCounts.set(e.title, (titleCounts.get(e.title) || 0) + 1));
      const dupCnt = [...titleCounts.values()].filter(n => n > 1).length;
      $('#outComboDupWarn').classList.toggle('hidden', dupCnt === 0);
      if (dupCnt > 0) $('#outComboDupWarn').textContent = `동일 파일명 ${dupCnt}건`;
    }

    const comboSummaryEl = $('#outComboSummary');
    if (comboSummaryEl) {
      comboSummaryEl.dataset.comboCnt = String(included.length);
      const perCombo = Math.max(1, parseInt(c.count, 10) || 1);
      const totImgs = included.length * perCombo;
      if (totImgs > 0) {
        const est = estimatePreRunEta(totImgs);
        comboSummaryEl.textContent = `총 ${included.length}개 조합 (${totImgs.toLocaleString()}장) · 예상 소요 약 ${est.etaTxt}`;
      } else {
        comboSummaryEl.textContent = '총 0개 조합';
      }
    }
    $('#btnOutComboAppend').textContent = included.length ? `현재 대기열에 ${included.length}개 넣기` : '현재 대기열에 넣기';
    $('#btnOutComboAppend').disabled = !included.length;
    $('#btnOutComboReplace').disabled = !included.length || !!runner.running;
    if ($('#btnOutComboNewQueue')) {
      $('#btnOutComboNewQueue').textContent = included.length ? `+ 새 대기열로 등록 (${included.length})` : '+ 새 대기열로 등록';
      $('#btnOutComboNewQueue').disabled = !included.length || !!runner.running;
    }

    if (renderInsp) renderComboInspector();
    updateComboTokens();
    if (window.NAI_TOK) NAI_TOK.refreshAllVisibleBadges($('#tab-output [data-out-pane="combo"]') || document);
  }

  function renderComboInspector() {
    const box = $('#outComboInsp');
    if (!box || !st || !st.combo) return;
    const c = st.combo;

    if (genSel.type === 'char' && c.chars[genSel.index]) {
      const idx = genSel.index;
      const ch = c.chars[idx];
      ch.members = ch.members || [];
      const others = c.chars.map((x, i) => ({ x, i })).filter(o => o.i !== idx && (o.x.code || '').trim());
      const refOpts = val => `<option value="">직접 외형 태그 입력</option>` + others.map(o => {
        const nm = o.x.code.trim();
        return `<option value="${escAttr(nm)}" ${val === nm ? 'selected' : ''}>캐릭터 「${esc(nm)}」 불러오기</option>`;
      }).join('');

      const membersHtml = ch.members.map((m, mi) => `
        <div class="out-member-box" data-midx="${mi}">
          <div class="row-between">
            <strong style="font-size:11.5px;">인물 ${mi + 2}${m.ref ? ` · ${esc(m.ref)}` : ''}</strong>
            <button type="button" class="btn btn-bad btn-sm cm-del-mem" data-mi="${mi}">제거</button>
          </div>
          <select class="cm-m-ref" data-mi="${mi}">${refOpts(m.ref || '')}</select>
          ${m.ref ? `<div class="tiny">「${esc(m.ref)}」 캐릭터의 외형·네거티브를 자동으로 따라갑니다.</div>` : `
            <textarea class="cm-m-app" data-mi="${mi}" rows="2" placeholder="인물 ${mi + 2} 외형 태그 (예: 1boy, white hair)">${esc(m.appearance || '')}</textarea>
            <input type="text" class="cm-m-neg" data-mi="${mi}" value="${escAttr(m.negative || '')}" placeholder="인물 ${mi + 2} 네거티브">
          `}
          <textarea class="cm-m-exp" data-mi="${mi}" rows="2" placeholder="인물 ${mi + 2} 기본 표정 (표정 칸에서 비워 뒀을 때)">${esc(m.expressions || '')}</textarea>
        </div>`).join('');

      const copyOpts = c.chars
        .map((x, i) => ({ x, i, cnt: parseExprEntries(x.expressions).length }))
        .filter(o => o.i !== idx && o.cnt > 0);

      box.innerHTML = `
        <div class="row-between">
          <button type="button" class="linkbtn inline" id="btnComboBackBase">‹ 공통 베이스</button>
          <div class="row" style="gap:3px;">
            <button type="button" class="btn btn-sm" id="btnCmCharPrev" title="앞으로 이동" ${idx <= 0 ? 'disabled' : ''}>◀</button>
            <button type="button" class="btn btn-sm" id="btnCmCharNext" title="뒤로 이동" ${idx >= c.chars.length - 1 ? 'disabled' : ''}>▶</button>
            <button type="button" class="btn btn-sm" id="btnCmCharDup" title="캐릭터 복제">복제</button>
          </div>
        </div>
        <div class="out-field">
          <label>캐릭터 이름 (파일명·폴더명)</label>
          <input type="text" id="cmCharCode" value="${escAttr(ch.code || '')}" placeholder="${ch.members.length ? '예: 춘자x코코' : '예: 소란'}">
        </div>
        <div class="out-member-box">
          <strong style="font-size:11.5px;">인물 1${ch.ref ? ` · ${esc(ch.ref)}` : ''}</strong>
          <select id="cmCharRef">${refOpts(ch.ref || '')}</select>
          ${ch.ref ? `<div class="tiny">「${esc(ch.ref)}」의 외형·네거티브를 자동으로 가져옵니다.</div>` : `
            <div class="out-field">
              <label>외형 태그</label>
              <textarea id="cmCharApp" rows="3" placeholder="예: 1girl, black hair, green eyes">${esc(ch.appearance || '')}</textarea>
            </div>
            <div class="out-field">
              <label>캐릭터 네거티브</label>
              <textarea id="cmCharNeg" rows="2" placeholder="비우면 없음">${esc(ch.negative || '')}</textarea>
            </div>
          `}
        </div>
        ${membersHtml}
        <button type="button" class="btn btn-sm" id="btnCmAddMember">+ 같은 그림에 인물 추가 (2인 짝)</button>
        <div class="out-member-box">
          <div class="row-between">
            <strong style="font-size:11.5px;">레퍼런스 이미지</strong>
            <div class="row" style="gap:4px;">
              <button type="button" class="btn btn-ghost btn-sm hidden" id="btnCmCharClearRef">비우기</button>
              <button type="button" class="btn btn-sm" id="btnCmCharAddRef">+ 파일</button>
            </div>
          </div>
          <div id="cmCharRefList" class="nai-ref-list"></div>
        </div>
        <div class="set-row">
          <div>
            <div style="font-size:11.5px;font-weight:600;">이 캐릭터 혼자 뽑기</div>
            <div class="tiny">끄면 2인 짝에 불러오는 전용 캐릭터가 돼요</div>
          </div>
          <input type="checkbox" class="sw-inp" id="cmCharSolo" ${ch.noSolo ? '' : 'checked'}>
        </div>
        ${copyOpts.length ? `
          <div class="out-field">
            <label>다른 캐릭터에서 표정 목록 복사</label>
            <select id="cmCopyEmos">
              <option value="">선택…</option>
              ${copyOpts.map(o => `<option value="${o.i}">${esc((o.x.code || '').trim() || `캐릭터 ${o.i + 1}`)} (${o.cnt}개)</option>`).join('')}
            </select>
          </div>` : ''}
        <button type="button" class="btn btn-bad btn-sm mt-6" id="btnCmDelChar">이 캐릭터 삭제</button>
      `;

      $('#btnComboBackBase').onclick = () => { genSel = { type: null, index: -1 }; renderCombo(); };
      $('#btnCmCharPrev').onclick = () => {
        if (idx > 0) {
          [c.chars[idx - 1], c.chars[idx]] = [c.chars[idx], c.chars[idx - 1]];
          genActiveChar = idx - 1;
          genSel = { type: 'char', index: idx - 1 };
          renderCombo(true);
          scheduleSave();
        }
      };
      $('#btnCmCharNext').onclick = () => {
        if (idx < c.chars.length - 1) {
          [c.chars[idx + 1], c.chars[idx]] = [c.chars[idx], c.chars[idx + 1]];
          genActiveChar = idx + 1;
          genSel = { type: 'char', index: idx + 1 };
          renderCombo(true);
          scheduleSave();
        }
      };
      $('#btnCmCharDup').onclick = () => {
        const copy = JSON.parse(JSON.stringify(ch));
        copy.code = `${(ch.code || '캐릭터').trim()} 사본`;
        c.chars.splice(idx + 1, 0, copy);
        genActiveChar = idx + 1;
        genSel = { type: 'char', index: idx + 1 };
        renderCombo(true);
        scheduleSave();
      };
      $('#cmCharCode').oninput = e => {
        const oldName = (ch.code || '').trim();
        const nextName = e.target.value;
        const nextTrim = nextName.trim();
        ch.code = nextName;
        if (oldName && nextTrim && oldName !== nextTrim) {
          c.chars.forEach((other, oi) => {
            if (oi === idx) return;
            if ((other.ref || '').trim() === oldName) other.ref = nextTrim;
            (other.members || []).forEach(m => { if ((m.ref || '').trim() === oldName) m.ref = nextTrim; });
          });
        }
        renderCombo(false);
        scheduleSave();
      };
      $('#cmCharRef').onchange = e => { ch.ref = e.target.value; renderCombo(true); scheduleSave(); };
      if ($('#cmCharApp')) $('#cmCharApp').oninput = e => { ch.appearance = e.target.value; scheduleSave(); };
      if ($('#cmCharNeg')) $('#cmCharNeg').oninput = e => { ch.negative = e.target.value; scheduleSave(); };
      $('#cmCharSolo').onchange = e => { ch.noSolo = !e.target.checked; renderCombo(false); scheduleSave(); };
      $('#btnCmAddMember').onclick = () => {
        ch.members.push({ ref: '', appearance: '', negative: '', expressions: '' });
        renderCombo(true);
        scheduleSave();
      };
      if (!Array.isArray(ch.references)) ch.references = [];
      NAI_REFS.normalizeInPlace(ch.references);
      const renderCmCharRefs = () => {
        const linkedNames = [ch.ref, ...(ch.members || []).map(m => m.ref)].map(x => String(x || '').trim()).filter(Boolean);
        const linkedCnt = linkedNames.reduce((acc, nm) => {
          const hit = comboCharByName(nm, c.chars);
          return acc + (hit && hit !== ch ? NAI_REFS.activeCount(hit.references) : 0);
        }, 0);
        const emptyHint = linkedCnt > 0
          ? `불러온 캐릭터(${linkedNames.join(', ')})의 레퍼런스 ${linkedCnt}장이 조합 생성 시 자동으로 함께 포함됩니다.`
          : '이 캐릭터 전용 레퍼런스 이미지를 등록(버튼 또는 드래그앤드롭)하면 단독·2인 짝 조합 항목에 자동으로 따라갑니다.';
        NAI_REFS.renderList($('#cmCharRefList'), ch.references, () => {
          renderCombo(false);
          scheduleSave();
        }, {
          clearBtn: $('#btnCmCharClearRef'),
          getModel: () => (st && st.queue && st.queue.options && st.queue.options.defaultModel) || (st && st.auto && st.auto.model) || 'nai-diffusion-5-full',
          emptyText: emptyHint,
        });
      };
      renderCmCharRefs();
      if ($('#btnCmCharAddRef')) {
        $('#btnCmCharAddRef').onclick = async () => {
          if (!Array.isArray(ch.references)) ch.references = [];
          NAI_REFS.normalizeInPlace(ch.references);
          const added = await NAI_REFS.pickInto(ch.references, 16);
          if (added > 0) {
            renderCmCharRefs();
            renderCombo(false);
            scheduleSave();
            toast(`캐릭터 레퍼런스 ${added}장을 추가했어요`, 'good');
          }
        };
      }
      if ($('#btnCmCharClearRef')) {
        $('#btnCmCharClearRef').onclick = () => {
          ch.references = [];
          renderCmCharRefs();
          renderCombo(false);
          scheduleSave();
        };
      }
      box.querySelectorAll('.cm-del-mem').forEach(b => {
        b.onclick = () => { ch.members.splice(parseInt(b.dataset.mi, 10), 1); renderCombo(true); scheduleSave(); };
      });
      box.querySelectorAll('.cm-m-ref').forEach(s => {
        s.onchange = e => { ch.members[parseInt(s.dataset.mi, 10)].ref = e.target.value; renderCombo(true); scheduleSave(); };
      });
      box.querySelectorAll('.cm-m-app').forEach(t => {
        t.oninput = e => { ch.members[parseInt(t.dataset.mi, 10)].appearance = e.target.value; scheduleSave(); };
      });
      box.querySelectorAll('.cm-m-neg').forEach(t => {
        t.oninput = e => { ch.members[parseInt(t.dataset.mi, 10)].negative = e.target.value; scheduleSave(); };
      });
      box.querySelectorAll('.cm-m-exp').forEach(t => {
        t.oninput = e => { ch.members[parseInt(t.dataset.mi, 10)].expressions = e.target.value; renderCombo(false); scheduleSave(); };
      });
      if ($('#cmCopyEmos')) {
        $('#cmCopyEmos').onchange = e => {
          const src = c.chars[parseInt(e.target.value, 10)];
          if (src) { ch.expressions = src.expressions || ''; renderCombo(true); scheduleSave(); toast('표정 목록을 복사했어요'); }
        };
      }
      $('#btnCmDelChar').onclick = () => {
        c.chars.splice(idx, 1);
        genSel = { type: null, index: -1 };
        renderCombo(true);
        scheduleSave();
      };
      return;
    }

    if (genSel.type === 'bg') {
      const bgs = comboBgListFor(c.chars[genActiveChar]);
      const bg = bgs[genSel.index];
      if (bg) {
        const bIdx = genSel.index;
        box.innerHTML = `
          <div class="row-between">
            <button type="button" class="linkbtn inline" id="btnComboBackBase">‹ 공통 베이스</button>
            <div class="row" style="gap:3px;">
              <button type="button" class="btn btn-sm" id="btnCmBgPrev" ${bIdx <= 0 ? 'disabled' : ''}>◀</button>
              <button type="button" class="btn btn-sm" id="btnCmBgNext" ${bIdx >= bgs.length - 1 ? 'disabled' : ''}>▶</button>
              <button type="button" class="btn btn-sm" id="btnCmBgDup">복제</button>
            </div>
          </div>
          <div class="out-field">
            <label>배경 이름 (파일명에 들어감)</label>
            <input type="text" id="cmBgCode" value="${escAttr(bg.code || '')}" placeholder="예: 실외 낮">
          </div>
          <div class="out-field">
            <label>배경 태그</label>
            <textarea id="cmBgTags" rows="3" placeholder="예: outdoors, daytime, blue sky, street">${esc(bg.tags || '')}</textarea>
          </div>
          <div class="out-field">
            <label>배경 네거티브</label>
            <textarea id="cmBgNeg" rows="2" placeholder="비우면 없음">${esc(bg.negative || '')}</textarea>
          </div>
          <button type="button" class="btn btn-bad btn-sm mt-6" id="btnCmDelBg">이 배경 삭제</button>
        `;
        $('#btnComboBackBase').onclick = () => { genSel = { type: null, index: -1 }; renderCombo(); };
        $('#btnCmBgPrev').onclick = () => {
          if (bIdx > 0) { [bgs[bIdx - 1], bgs[bIdx]] = [bgs[bIdx], bgs[bIdx - 1]]; genSel.index = bIdx - 1; renderCombo(true); scheduleSave(); }
        };
        $('#btnCmBgNext').onclick = () => {
          if (bIdx < bgs.length - 1) { [bgs[bIdx + 1], bgs[bIdx]] = [bgs[bIdx], bgs[bIdx + 1]]; genSel.index = bIdx + 1; renderCombo(true); scheduleSave(); }
        };
        $('#btnCmBgDup').onclick = () => {
          const copy = { ...bg, code: `${(bg.code || '배경').trim()} 사본` };
          bgs.splice(bIdx + 1, 0, copy);
          genSel.index = bIdx + 1;
          renderCombo(true);
          scheduleSave();
        };
        $('#cmBgCode').oninput = e => { bg.code = e.target.value; renderCombo(false); scheduleSave(); };
        $('#cmBgTags').oninput = e => { bg.tags = e.target.value; scheduleSave(); };
        $('#cmBgNeg').oninput = e => { bg.negative = e.target.value; scheduleSave(); };
        $('#btnCmDelBg').onclick = () => { bgs.splice(genSel.index, 1); genSel = { type: null, index: -1 }; renderCombo(true); scheduleSave(); };
        return;
      }
    }

    if (genSel.type === 'emo_bulk') {
      const owner = comboEmoOwner();
      if (owner) {
        box.innerHTML = `
          <div class="row-between">
            <button type="button" class="linkbtn inline" id="btnComboBackBase">‹ 공통 베이스</button>
            <span class="tiny">${c.emoShared ? '공통 표정 여러 줄 편집' : '캐릭터 표정 여러 줄 편집'}</span>
          </div>
          <div class="tiny">한 줄에 하나씩 <code>표정이름 = 태그</code> 형식으로 붙여넣으면 칩과 조합 카드가 한 번에 만들어집니다. (2인 장면은 <code>;;</code> 로 구분)</div>
          <textarea id="cmEmoBulkTa" rows="12" style="font-family:var(--mono);font-size:11.5px;" placeholder="웃음 = smile, open mouth&#10;무표정 = expressionless&#10;당황 = blush, sweatdrop">${esc(owner.expressions || '')}</textarea>
        `;
        $('#btnComboBackBase').onclick = () => { genSel = { type: null, index: -1 }; renderCombo(); };
        $('#cmEmoBulkTa').oninput = e => {
          owner.expressions = e.target.value;
          renderCombo(false);
          scheduleSave();
        };
        return;
      }
    }

    if (genSel.type === 'emo') {
      const owner = comboEmoOwner();
      const entries = owner ? parseExprEntries(owner.expressions) : [];
      const eIdx = genSel.index;
      const entry = entries[eIdx];
      if (entry) {
        const actCh = c.chars[genActiveChar];
        const pNames = actCh ? comboPeopleNames(actCh) : ['인물 1'];
        const parts = String(entry.tags || '').split(/\s*(?:;;|；；)\s*/);
        const slotCnt = Math.max(pNames.length, parts.length, genEmoTwoUp === `emo:${eIdx}` ? 2 : 1);
        const isMulti = slotCnt >= 2;
        const act = readActionTag(parts);
        if (act.dir) lastActDir = act.dir;
        const effDir = act.dir || lastActDir || 'both';
        const nA = pNames[0] || '인물 1';
        const nB = pNames[1] || '인물 2';

        let tagEditorHtml = '';
        if (!isMulti) {
          tagEditorHtml = `
            <div class="out-field">
              <label>표정·포즈 태그</label>
              <textarea id="cmEmoTagsSingle" rows="3" placeholder="예: smile, open mouth, blush">${esc(entry.tags || '')}</textarea>
            </div>
            <button type="button" class="btn btn-sm" id="btnCmEmoTwo">+ 다중 인물 장면으로 쓰기 (인물별 분리 / 행동 태그)</button>
          `;
        } else {
          const personFields = [];
          for (let pi = 0; pi < slotCnt; pi++) {
            const pLbl = pNames[pi] || `인물 ${pi + 1}`;
            personFields.push(`
              <div class="out-field">
                <label>${esc(pLbl)} 표정·포즈</label>
                <textarea class="cm-emo-p" data-pi="${pi}" rows="2" placeholder="예: smile, looking at another">${esc(parts[pi] || '')}</textarea>
              </div>`);
          }
          tagEditorHtml = `
            ${personFields.join('')}
            <div class="out-member-box">
              <strong style="font-size:11.5px;">행동 태그 (source# · target# · mutual#)</strong>
              <input type="text" id="cmActWord" value="${escAttr(act.word)}" placeholder="예: kiss, hug, hand holding">
              <div class="seg full" id="cmActDirSeg">
                <button type="button" class="${effDir === '12' ? 'active' : ''}" data-dir="12">${esc(nA)} → ${esc(nB)}</button>
                <button type="button" class="${effDir === '21' ? 'active' : ''}" data-dir="21">${esc(nB)} → ${esc(nA)}</button>
                <button type="button" class="${effDir === 'both' ? 'active' : ''}" data-dir="both">서로</button>
              </div>
            </div>
            <div class="out-pp-box" id="cmEmoPreviewBox"></div>
          `;
        }

        box.innerHTML = `
          <div class="row-between">
            <button type="button" class="linkbtn inline" id="btnComboBackBase">‹ 공통 베이스</button>
            <div class="row" style="gap:3px;">
              <button type="button" class="btn btn-sm" id="btnCmEmoPrev" ${eIdx <= 0 ? 'disabled' : ''}>◀</button>
              <button type="button" class="btn btn-sm" id="btnCmEmoNext" ${eIdx >= entries.length - 1 ? 'disabled' : ''}>▶</button>
              <button type="button" class="btn btn-sm" id="btnCmEmoDup">복제</button>
            </div>
          </div>
          <div class="out-field">
            <label>표정 이름 (파일명에 들어감)</label>
            <input type="text" id="cmEmoName" value="${escAttr(entry.name || '')}" placeholder="예: 웃음">
          </div>
          ${tagEditorHtml}
          <button type="button" class="btn btn-bad btn-sm mt-6" id="btnCmDelEmo">이 표정 삭제</button>
        `;

        const updatePreview = () => {
          const pb = $('#cmEmoPreviewBox');
          if (!pb || !actCh) return;
          const mems = comboCharMembers(c.emoShared ? { ...actCh, expressions: c.sharedExpressions } : actCh, c.chars);
          pb.innerHTML = `<strong style="font-size:11px;">NovelAI 캐릭터 칸 미리보기</strong>` + mems.map((m, j) => {
            const ex = m.expressions.length === 1 ? m.expressions[0] : (m.expressions[eIdx] || '');
            return `<div><b>${esc(pNames[j] || `인물 ${j + 1}`)}:</b> <span class="tiny">${esc([m.appearance, ex].filter(Boolean).join(', ') || '(비어 있음)')}</span></div>`;
          }).join('');
        };
        updatePreview();

        $('#btnComboBackBase').onclick = () => { genSel = { type: null, index: -1 }; renderCombo(); };
        $('#btnCmEmoPrev').onclick = () => {
          if (eIdx > 0) {
            [entries[eIdx - 1], entries[eIdx]] = [entries[eIdx], entries[eIdx - 1]];
            writeExprEntries(owner, entries);
            genSel.index = eIdx - 1;
            renderCombo(true);
            scheduleSave();
          }
        };
        $('#btnCmEmoNext').onclick = () => {
          if (eIdx < entries.length - 1) {
            [entries[eIdx + 1], entries[eIdx]] = [entries[eIdx], entries[eIdx + 1]];
            writeExprEntries(owner, entries);
            genSel.index = eIdx + 1;
            renderCombo(true);
            scheduleSave();
          }
        };
        $('#btnCmEmoDup').onclick = () => {
          const copy = { name: `${(entry.name || '표정').trim()} 사본`, tags: entry.tags || '' };
          entries.splice(eIdx + 1, 0, copy);
          writeExprEntries(owner, entries);
          genSel.index = eIdx + 1;
          renderCombo(true);
          scheduleSave();
        };
        $('#cmEmoName').oninput = e => {
          entry.name = e.target.value;
          writeExprEntries(owner, entries);
          renderCombo(false);
          scheduleSave();
        };
        if ($('#cmEmoTagsSingle')) {
          $('#cmEmoTagsSingle').oninput = e => {
            entry.tags = e.target.value;
            writeExprEntries(owner, entries);
            scheduleSave();
          };
        }
        if ($('#btnCmEmoTwo')) {
          $('#btnCmEmoTwo').onclick = () => {
            genEmoTwoUp = `emo:${eIdx}`;
            renderComboInspector();
          };
        }
        box.querySelectorAll('.cm-emo-p').forEach(ta => {
          ta.oninput = () => {
            const allVals = Array.from(box.querySelectorAll('.cm-emo-p')).map(el => (el.value || '').trim());
            while (allVals.length > 1 && !allVals[allVals.length - 1]) allVals.pop();
            entry.tags = allVals.join(' ;; ');
            writeExprEntries(owner, entries);
            updatePreview();
            scheduleSave();
          };
        });
        const applyAct = (word, dir) => {
          if (dir) lastActDir = dir;
          const curParts = Array.from(box.querySelectorAll('.cm-emo-p')).map(el => (el.value || '').trim());
          while (curParts.length < 2) curParts.push('');
          const next = writeActionTag(curParts, word, dir);
          const trimmed = [...next];
          while (trimmed.length > 2 && !trimmed[trimmed.length - 1]) trimmed.pop();
          entry.tags = trimmed.join(' ;; ');
          writeExprEntries(owner, entries);
          box.querySelectorAll('.cm-emo-p').forEach((el, pi) => {
            if (pi < next.length) el.value = next[pi] || '';
          });
          $$('#cmActDirSeg button').forEach(b => b.classList.toggle('active', b.dataset.dir === (dir || lastActDir)));
          updatePreview();
          scheduleSave();
        };
        if ($('#cmActWord')) {
          $('#cmActWord').oninput = e => {
            const curDir = $('#cmActDirSeg button.active')?.dataset.dir || lastActDir || 'both';
            applyAct(e.target.value, curDir);
          };
        }
        $$('#cmActDirSeg button').forEach(b => {
          b.onclick = () => {
            lastActDir = b.dataset.dir;
            const word = ($('#cmActWord')?.value || '').trim();
            applyAct(word, b.dataset.dir);
          };
        });
        $('#btnCmDelEmo').onclick = () => {
          entries.splice(eIdx, 1);
          writeExprEntries(owner, entries);
          genSel = { type: null, index: -1 };
          renderCombo(true);
          scheduleSave();
        };
        return;
      }
    }

    // 기본: 공통 베이스 편집기
    genSel = { type: null, index: -1 };
    box.innerHTML = `
      <strong style="font-size:12.5px;">조합 공통 베이스</strong>
      <div class="tiny">왼쪽 캐릭터·배경·표정 칩을 누르면 이곳에서 세부 태그와 2인 짝을 편집합니다.</div>
      <div class="out-field mt-4">
        <label>공통 베이스 프롬프트 (화풍·품질)</label>
        <textarea id="cmGlobalBase" rows="4" placeholder="모든 조합 항목에 들어갈 화풍·품질 태그">${esc(c.base || '')}</textarea>
      </div>
      <div class="out-field">
        <label>공통 베이스 네거티브</label>
        <textarea id="cmGlobalNeg" rows="3" placeholder="비우면 기본 네거티브 사용">${esc(c.baseNeg || '')}</textarea>
      </div>
      <div class="out-grid-2">
        <div class="out-field">
          <label>조합 1개당 생성 장수</label>
          <input type="number" id="cmGlobalCnt" min="1" max="9999" value="${escAttr(c.count || '1')}">
        </div>
        <div class="out-field">
          <label>JSON 분할 개수 (0=단일)</label>
          <input type="number" id="cmGlobalSplit" min="0" max="9999" value="${escAttr(c.split || '0')}">
        </div>
      </div>
    `;
    $('#cmGlobalBase').oninput = e => { c.base = e.target.value; renderCombo(false); scheduleSave(); };
    $('#cmGlobalNeg').oninput = e => { c.baseNeg = e.target.value; scheduleSave(); };
    $('#cmGlobalCnt').oninput = e => { c.count = e.target.value; refreshAllPreRunEtas(); scheduleSave(); };
    $('#cmGlobalSplit').oninput = e => { c.split = e.target.value; scheduleSave(); };
  }

  function bindComboPane() {
    const pickers = $('#outComboPickers');
    if (pickers) {
      pickers.onclick = e => {
        const chip = e.target.closest('[data-ck]');
        if (chip) {
          const kind = chip.dataset.ck;
          if (kind === 'base') genSel = { type: null, index: -1 };
          else if (kind === 'char') {
            genActiveChar = parseInt(chip.dataset.ci, 10);
            genSel = { type: 'char', index: genActiveChar };
          } else {
            genSel = { type: kind, index: parseInt(chip.dataset.ci, 10) };
          }
          renderCombo(true);
          return;
        }
        const bulkBtn = e.target.closest('[data-cbulk="emo"]');
        if (bulkBtn) {
          genSel = { type: 'emo_bulk', index: -1 };
          renderCombo(true);
          setTimeout(() => $('#cmEmoBulkTa')?.focus(), 0);
          return;
        }
        const addBtn = e.target.closest('[data-cadd]');
        if (addBtn) {
          const kind = addBtn.dataset.cadd;
          const c = st.combo;
          let focusId = '';
          if (kind === 'char') {
            c.chars.push({ code: '', appearance: '', negative: '', expressions: '', ref: '', noSolo: false, members: [], bgs: [] });
            genActiveChar = c.chars.length - 1;
            genSel = { type: 'char', index: genActiveChar };
            focusId = '#cmCharCode';
          } else if (kind === 'bg') {
            const bgs = comboBgListFor(c.chars[genActiveChar]);
            bgs.push({ code: '', tags: '', negative: '' });
            genSel = { type: 'bg', index: bgs.length - 1 };
            focusId = '#cmBgCode';
          } else if (kind === 'emo') {
            const owner = comboEmoOwner();
            if (!owner) return;
            const list = parseExprEntries(owner.expressions);
            list.push({ name: `표정 ${list.length + 1}`, tags: '' });
            writeExprEntries(owner, list);
            genSel = { type: 'emo', index: list.length - 1 };
            focusId = '#cmEmoName';
          }
          renderCombo(true);
          scheduleSave();
          if (focusId) {
            setTimeout(() => {
              const el = $(focusId);
              if (el) { el.focus(); el.select?.(); }
            }, 0);
          }
        }
      };

      pickers.onchange = e => {
        const c = st.combo;
        if (e.target.id === 'chkComboBgShared') {
          const on = e.target.checked;
          if (!on) c.chars.forEach(ch => { if (!ch.bgs || !ch.bgs.length) ch.bgs = JSON.parse(JSON.stringify(c.bgs || [])); });
          else if (!c.bgs.length && c.chars[genActiveChar]?.bgs?.length) c.bgs = JSON.parse(JSON.stringify(c.chars[genActiveChar].bgs));
          c.bgShared = on;
          genSel = { type: null, index: -1 };
          renderCombo(true);
          scheduleSave();
        }
        if (e.target.id === 'chkComboEmoShared') {
          const on = e.target.checked;
          if (on && !c.sharedExpressions && c.chars[genActiveChar]?.expressions) c.sharedExpressions = c.chars[genActiveChar].expressions;
          if (!on) c.chars.forEach(ch => { if (!ch.expressions) ch.expressions = c.sharedExpressions || ''; });
          c.emoShared = on;
          genSel = { type: null, index: -1 };
          renderCombo(true);
          scheduleSave();
        }
      };
    }

    if ($('#outComboInsp')) {
      let _cmTokRaf = 0;
      $('#outComboInsp').addEventListener('input', () => {
        if (_cmTokRaf) return;
        _cmTokRaf = requestAnimationFrame(() => {
          _cmTokRaf = 0;
          updateComboTokens();
        });
      });
    }

    if ($('#outComboCards')) {
      $('#outComboCards').onclick = e => {
        const card = e.target.closest('[data-ckey]');
        if (!card) return;
        const key = card.dataset.ckey;
        const set = new Set(st.combo.excluded || []);
        if (set.has(key)) set.delete(key); else set.add(key);
        st.combo.excluded = [...set];
        renderCombo(false);
        scheduleSave();
      };
    }

    if ($('#outComboNamePreset')) {
      $('#outComboNamePreset').onchange = e => {
        const isCustom = e.target.value === 'custom';
        if ($('#outComboCustomWrap')) $('#outComboCustomWrap').classList.toggle('hidden', !isCustom);
        const hit = NAME_PRESETS.find(p => p.id === e.target.value);
        if (hit && hit.tpl) {
          st.combo.naming.template = hit.tpl;
          $('#outComboTemplate').value = hit.tpl;
          renderCombo(false);
          scheduleSave();
        } else if (isCustom) {
          setTimeout(() => $('#outComboTemplate')?.focus(), 0);
        }
      };
    }
    if ($('#outComboTemplate')) {
      $('#outComboTemplate').oninput = e => {
        st.combo.naming.template = e.target.value;
        renderCombo(false);
        scheduleSave();
      };
    }
    $$('[data-combo-tok]').forEach(b => {
      b.onclick = () => {
        const inp = $('#outComboTemplate');
        if (!inp) return;
        const tok = `{${b.dataset.comboTok}}`;
        const p0 = inp.selectionStart ?? inp.value.length;
        const p1 = inp.selectionEnd ?? p0;
        inp.value = inp.value.slice(0, p0) + tok + inp.value.slice(p1);
        const nextPos = p0 + tok.length;
        st.combo.naming.template = inp.value;
        renderCombo(false);
        inp.focus();
        inp.setSelectionRange(nextPos, nextPos);
        scheduleSave();
      };
    });

    const applySortToQueue = () => {
      applyQueueSortMode(st.queue.options.charSort);
    };

    if ($('#btnOutComboAppend')) {
      $('#btnOutComboAppend').onclick = () => {
        ensureQueuesState();
        const items = expandComboToQueueItems();
        if (!items.length) return;
        st.queue.items.push(...items);
        if (!st.queue.options.globalBase && st.combo.base) st.queue.options.globalBase = st.combo.base;
        if (!st.queue.options.globalBaseNegative && st.combo.baseNeg) st.queue.options.globalBaseNegative = st.combo.baseNeg;
        applySortToQueue();
        selQueueId = items[0].id;
        syncQueueUI();
        switchSubTab('queue');
        scheduleSave();
        toast(`조합 ${items.length}개를 [${st.queue.name}]에 추가했어요!`, 'good');
      };
    }

    if ($('#btnOutComboNewQueue')) {
      $('#btnOutComboNewQueue').onclick = () => {
        ensureQueuesState();
        const items = expandComboToQueueItems();
        if (!items.length) return;
        const charNames = [...new Set(items.map(x => (x.axes && x.axes.char) || x.folderName).filter(Boolean))];
        const defName = charNames.length
          ? `조합 · ${charNames.slice(0, 2).join(', ')}${charNames.length > 2 ? ` 외 ${charNames.length - 2}` : ''}`
          : `조합 대기열 ${st.queues.length + 1}`;
        const slot = createQueueSlot({
          name: defName,
          items,
          options: {
            ...defaultQueueOptions(st.queue?.options || {}),
            progress: {},
            useGlobalBase: Boolean(st.combo.base || st.combo.baseNeg),
            globalBase: st.combo.base || '',
            globalBaseNegative: st.combo.baseNeg || '',
          },
        });
        registerQueueSlots([slot], { selectFirst: true });
        applySortToQueue();
        selQueueId = items[0].id;
        syncQueueUI();
        switchSubTab('queue');
        scheduleSave();
        toast(`새 대기열 [${slot.name}] (${items.length}개 항목)을 등록했어요!`, 'good');
      };
    }

    if ($('#btnOutComboReplace')) {
      $('#btnOutComboReplace').onclick = async () => {
        ensureQueuesState();
        const items = expandComboToQueueItems();
        if (!items.length) return;
        if (st.queue.items.length) {
          const ok = await ask('현재 대기열을 새 조합으로 바꿀까요?', `[${st.queue.name}]의 ${st.queue.items.length}개 항목을 비우고 새 조합 ${items.length}개로 채웁니다. (다른 등록된 대기열과 기존 진행 기록은 유지됩니다)`, { okText: '바꾸기' });
          if (!ok) return;
        }
        st.queue.items = items;
        if (st.combo.base || st.combo.baseNeg) {
          st.queue.options.useGlobalBase = true;
          st.queue.options.globalBase = st.combo.base || '';
          st.queue.options.globalBaseNegative = st.combo.baseNeg || '';
        }
        applySortToQueue();
        selQueueId = items[0].id;
        syncQueueUI();
        switchSubTab('queue');
        scheduleSave();
        toast(`대기열을 새 조합 ${items.length}개로 채웠어요!`, 'good');
      };
    }

    if ($('#btnOutComboExport')) {
      $('#btnOutComboExport').onclick = async () => {
        const items = expandComboToQueueItems();
        if (!items.length) return;
        const splitSz = Math.max(0, parseInt(st.combo.split, 10) || 0);
        const chunks = [];
        if (splitSz > 0 && items.length > splitSz) {
          for (let i = 0; i < items.length; i += splitSz) chunks.push(items.slice(i, i + splitSz));
        } else {
          chunks.push(items);
        }
        let savedCnt = 0;
        const ts = Date.now();
        for (let ci = 0; ci < chunks.length; ci++) {
          const env = {
            app: 'NAI-Auto-Saver',
            queueSchemaVersion: 3,
            exportedAt: new Date().toISOString(),
            queue: {
              schemaVersion: 3,
              items: chunks[ci],
              options: {
                useGlobalBase: Boolean(st.combo.base || st.combo.baseNeg),
                globalBase: st.combo.base || '',
                globalBaseNegative: st.combo.baseNeg || '',
              },
            },
          };
          const fname = chunks.length > 1 ? `nai-queue-combo-${ts}-part${ci + 1}.json` : `nai-queue-combo-${ts}.json`;
          const r = await api('output_export_json', env, fname);
          if (!r || r.cancelled) break;
          if (r.ok) savedCnt++;
        }
        if (savedCnt > 0) {
          toast(chunks.length > 1 ? `분할된 대기열 JSON ${savedCnt}개 파일을 내보냈어요` : '오토세이버 호환 대기열(.json)로 내보냈어요', 'good');
        }
      };
    }
  }

  // =====================================================================
  // [3] 대기열 (Queue — queueSchemaVersion=3 양방향 호환)
  // =====================================================================
  function defaultQueueOptions(seed = {}) {
    const s = (seed && typeof seed === 'object') ? seed : {};
    return {
      loop: !!s.loop,
      useGlobalBase: !!s.useGlobalBase,
      globalBase: s.globalBase || '',
      globalBaseNegative: s.globalBaseNegative || '',
      namePattern: s.namePattern || '',
      groupFirst: s.groupFirst || 'char',
      progress: (s.progress && typeof s.progress === 'object') ? { ...s.progress } : {},
      runOrder: s.runOrder || 'each',
      turnSize: parseInt(s.turnSize, 10) || 5,
      charSort: s.charSort || '',
      defaultModel: s.defaultModel || 'nai-diffusion-5-full',
      defaultResolution: s.defaultResolution || 'landscape',
      defaultSteps: s.defaultSteps ?? 28,
      defaultGuidance: s.defaultGuidance ?? 5.0,
      defaultSampler: s.defaultSampler || 'k_euler_ancestral',
      defaultNoiseSchedule: s.defaultNoiseSchedule || 'karras',
      defaultCfgRescale: s.defaultCfgRescale ?? 0.0,
      useAutoReferences: !!s.useAutoReferences,
      references: NAI_REFS.normalizeList(s.references),
    };
  }

  function sanitizeSubfolderSeg(v) {
    let s = String(v == null ? '' : v)
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
      .replace(/[. ]+$/, '')
      .trim();
    if (!s || s === '.' || s === '..') return '';
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(s)) s = '_' + s;
    return s;
  }

  function createQueueSlot(raw = {}, idx = 0) {
    const items = Array.isArray(raw.items) ? raw.items : [];
    return {
      id: raw.id || genId('qs'),
      name: String(raw.name || '').trim().slice(0, 120) || `대기열 ${idx + 1}`,
      enabled: raw.enabled !== false,
      saveSubfolder: sanitizeSubfolderSeg(raw.saveSubfolder || ''),
      schemaVersion: 3,
      items,
      options: defaultQueueOptions(raw.options || {}),
    };
  }

  function ensureQueuesState() {
    if (!st) return null;
    if (!Array.isArray(st.queues) || !st.queues.length) {
      const legacy = (st.queue && typeof st.queue === 'object') ? st.queue : {};
      st.queues = [createQueueSlot({
        name: legacy.name || '대기열 1',
        items: Array.isArray(legacy.items) ? legacy.items : [],
        options: legacy.options || {},
      }, 0)];
    } else {
      const seen = new Set();
      st.queues = st.queues.map((q, i) => {
        const slot = createQueueSlot(q, i);
        // 기존 대기열 옵션의 레퍼런스 배열·항목 객체 참조를 그대로 이어 써서 화면의 DOM 이벤트 핸들러가 끊기지 않게 유지
        if (q && typeof q === 'object' && q.options && Array.isArray(q.options.references)) {
          slot.options.references = NAI_REFS.normalizeInPlace(q.options.references);
        }
        while (seen.has(slot.id)) slot.id = genId('qs');
        seen.add(slot.id);
        return slot;
      });
    }
    let active = st.queues.find(q => q.id === st.activeQueueId);
    if (!active) {
      active = st.queues[0];
      st.activeQueueId = active.id;
    }
    if (st.multiQueueOrder !== 'sequential' && st.multiQueueOrder !== 'round_robin') {
      st.multiQueueOrder = 'sequential';
    }
    st.multiQueueDeckCollapsed = !!st.multiQueueDeckCollapsed;
    st.queue = active;
    return active;
  }

  function selectQueueSlot(qid, persist = true) {
    ensureQueuesState();
    const hit = st.queues.find(q => q.id === qid);
    if (!hit) return;
    const changed = st.activeQueueId !== hit.id;
    st.activeQueueId = hit.id;
    st.queue = hit;
    if (changed) {
      checkedQueueIds.clear();
      lastQueueChkIdx = -1;
      selQueueId = hit.items[0]?.id || null;
    }
    syncQueueUI();
    if (persist) scheduleSave();
  }

  function computeQueueSlotMetrics(slot) {
    const items = (slot && slot.items) || [];
    const prog = (slot && slot.options && slot.options.progress) || {};
    const pkeys = queueProgressKeys(items);
    let target = 0;
    let done = 0;
    items.forEach((it, i) => {
      const tgt = Math.max(1, parseInt(it.count, 10) || 1);
      const dn = Math.min(tgt, parseInt(prog[pkeys[i]], 10) || 0);
      target += tgt;
      done += dn;
    });
    return {
      itemCount: items.length,
      target,
      done,
      rem: Math.max(0, target - done),
      isDone: items.length > 0 && done >= target,
      pct: target > 0 ? Math.min(100, Math.round((done / target) * 100)) : 0,
    };
  }

  function computeMultiQueuesSummary() {
    ensureQueuesState();
    let allItems = 0;
    let enCount = 0;
    let enNonEmpty = 0;
    let enItems = 0;
    let enTarget = 0;
    let enDone = 0;
    let anyLoop = false;
    const byId = new Map();
    st.queues.forEach(q => {
      const m = computeQueueSlotMetrics(q);
      byId.set(q.id, m);
      allItems += m.itemCount;
      if (q.enabled !== false) {
        enCount++;
        if (m.itemCount > 0) enNonEmpty++;
        enItems += m.itemCount;
        enTarget += m.target;
        enDone += m.done;
        if (q.options && q.options.loop) anyLoop = true;
      }
    });
    return {
      totalQueues: st.queues.length,
      allItems,
      enCount,
      enNonEmpty,
      enItems,
      enTarget,
      enDone,
      enRem: Math.max(0, enTarget - enDone),
      anyLoop,
      byId,
    };
  }

  function registerQueueSlots(newSlots, { selectFirst = true } = {}) {
    ensureQueuesState();
    const valid = (newSlots || []).filter(s => s && Array.isArray(s.items));
    if (!valid.length) return [];
    const isInitialEmpty = st.queues.length === 1 && (!st.queues[0].items || st.queues[0].items.length === 0);
    const inheritOpts = (st.queues[0] && st.queues[0].options) || {};

    const existingNames = new Set(isInitialEmpty ? [] : st.queues.map(q => q.name));
    const prepared = valid.map((raw, idx) => {
      let baseName = String(raw.name || '').trim() || `대기열 ${st.queues.length + idx + 1}`;
      let finalName = baseName;
      let dup = 2;
      while (existingNames.has(finalName)) {
        finalName = `${baseName} (${dup++})`;
      }
      existingNames.add(finalName);
      const mergedOpts = defaultQueueOptions({ ...inheritOpts, ...(raw.options || {}), progress: (raw.options && raw.options.progress) || {} });
      return createQueueSlot({
        ...raw,
        id: genId('qs'),
        name: finalName,
        enabled: raw.enabled !== false,
        items: raw.items.map((it, ii) => ({ ...normalizeImportedQueueItem(it, ii), id: genId('q') })),
        options: mergedOpts,
      }, idx);
    });

    if (isInitialEmpty) {
      st.queues = prepared;
    } else {
      st.queues.push(...prepared);
    }
    if (selectFirst && prepared[0]) {
      st.activeQueueId = prepared[0].id;
      st.queue = prepared[0];
      checkedQueueIds.clear();
      lastQueueChkIdx = -1;
      selQueueId = prepared[0].items[0]?.id || null;
    } else {
      ensureQueuesState();
    }
    return prepared;
  }

  function extractQueueSlotsFromJson(d, fileName = '') {
    if (!d || typeof d !== 'object') return [];
    const cleanName = String(fileName || '').replace(/\.json$/i, '').trim();
    const local = (d.local && typeof d.local === 'object') ? d.local : d;
    if (Array.isArray(local.queues) && local.queues.length) {
      return local.queues
        .filter(q => q && Array.isArray(q.items))
        .map((q, idx) => createQueueSlot({
          name: q.name || (cleanName ? `${cleanName} (${idx + 1})` : `대기열 ${idx + 1}`),
          enabled: q.enabled !== false,
          saveSubfolder: q.saveSubfolder || '',
          items: q.items.map(normalizeImportedQueueItem),
          options: q.options || {},
        }, idx));
    }
    const qSrc = local.queue || local['naiAutoSaver.queue'] || local.naiQueueState || (Array.isArray(d.items) ? d : (Array.isArray(d) ? { items: d } : null));
    if (!qSrc || !Array.isArray(qSrc.items)) return [];
    if (!local.queue && !local['naiAutoSaver.queue'] && !local.naiQueueState && !d.queueSchemaVersion) {
      if (qSrc.items.length && qSrc.items[0] && qSrc.items[0].values && qSrc.items[0].title === undefined) {
        return [];
      }
    }
    return [createQueueSlot({
      name: qSrc.name || cleanName || '가져온 대기열',
      enabled: true,
      saveSubfolder: qSrc.saveSubfolder || '',
      items: qSrc.items.map(normalizeImportedQueueItem),
      options: qSrc.options || {},
    }, 0)];
  }

  function queueProgressKeys(items) {
    const seen = new Map();
    return (items || []).map(it => {
      const t = String(it.title || '무제').trim() || '무제';
      const k = seen.get(t) || 0;
      seen.set(t, k + 1);
      return k ? `${t}#${k + 1}` : t;
    });
  }

  function queueCharKey(it) {
    if (it.axes && it.axes.char) return String(it.axes.char);
    if (it.folderName) return String(it.folderName);
    const t = String(it.title || '');
    const idx = t.indexOf('_');
    return idx > 0 ? t.slice(0, idx).trim() : t.trim();
  }

  function queueBgKey(it) {
    if (it.axes && it.axes.bg) return String(it.axes.bg);
    const t = String(it.title || '');
    const idx = t.indexOf('_');
    const rest = idx > 0 ? t.slice(idx + 1).trim() : t.trim();
    return rest.split(/[\s_]+/)[0] || rest;
  }

  function applyQueueSortMode(mode) {
    const items = st.queue.items || [];
    if (!mode || items.length < 2) return;
    if (mode === 'asc' || mode === 'desc') {
      const dir = mode === 'asc' ? 1 : -1;
      // 캐릭터 단위로만 숫자 인식 가나다 정렬하고 같은 캐릭터 내부의 표정 순서는 그대로 보존
      const groups = new Map();
      items.forEach(it => {
        const ck = queueCharKey(it);
        if (!groups.has(ck)) groups.set(ck, []);
        groups.get(ck).push(it);
      });
      const sortedKeys = [...groups.keys()].sort((a, b) => koNumCollator.compare(a, b) * dir);
      st.queue.items = sortedKeys.flatMap(k => groups.get(k));
    } else if (mode === 'group_char' || mode === 'group_bg') {
      const keyFn = mode === 'group_char' ? queueCharKey : queueBgKey;
      const groups = new Map();
      items.forEach(it => {
        const k = keyFn(it);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(it);
      });
      st.queue.items = [...groups.values()].flat();
    }
  }

  function syncQueueItemChars(it) {
    const pos = String(it.characterPrompt || '').split(/\s*(?:;;|；；)\s*/);
    const neg = String(it.negativePrompt || '').split(/\s*(?:;;|；；)\s*/);
    const prev = Array.isArray(it.characters) ? it.characters : [];
    const n = Math.max(pos.length, neg.length);
    const next = [];
    for (let i = 0; i < n; i++) {
      const p = (pos[i] || '').trim();
      const u = (neg[i] || '').trim();
      if (p || u) {
        next.push({
          prompt: p,
          uc: u,
          x: prev[i]?.x ?? 0.5,
          y: prev[i]?.y ?? 0.5,
        });
      }
    }
    if (prev.some(c => Math.abs((c.x ?? 0.5) - 0.5) > 0.01 || Math.abs((c.y ?? 0.5) - 0.5) > 0.01)) {
      it.characters = next;
    } else {
      delete it.characters;
    }
  }

  function normalizeImportedQueueItem(it, i) {
    const numOrNull = v => (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) ? null : Number(v);
    const chars = Array.isArray(it.characters) ? it.characters : null;
    const charPrompt = it.characterPrompt || (chars ? chars.map(c => c.prompt || '').join(' ;; ') : '');
    const negPrompt = it.negativePrompt || (chars ? chars.map(c => c.uc || c.negative || '').join(' ;; ') : '');
    const out = {
      id: it.id || genId('q'),
      title: it.title || `항목 ${i + 1}`,
      folderName: it.folderName || '',
      basePrompt: it.basePrompt ?? it.prompt ?? '',
      baseNegativePrompt: it.baseNegativePrompt || '',
      characterPrompt: charPrompt,
      negativePrompt: negPrompt,
      count: Math.max(1, parseInt(it.count, 10) || 1),
      model: it.model || '',
      effort: it.effort || '',
      resolution: it.resolution || '',
      steps: numOrNull(it.steps),
      guidance: numOrNull(it.guidance ?? it.scale),
      seed: (it.seed !== null && it.seed !== undefined && String(it.seed).trim() !== '') ? String(it.seed).trim() : null,
      axes: it.axes || null,
    };
    if (chars && chars.length) out.characters = JSON.parse(JSON.stringify(chars));
    if (Array.isArray(it.references) && it.references.length) out.references = NAI_REFS.normalizeList(it.references);
    return out;
  }
  function syncQueueRefBar() {
    const q = ensureQueuesState();
    if (!q) return;
    const opts = q.options = q.options || defaultQueueOptions();
    if (!Array.isArray(opts.references)) opts.references = [];
    NAI_REFS.normalizeInPlace(opts.references);
    if ($('#outQUseAutoRef')) $('#outQUseAutoRef').checked = !!opts.useAutoReferences;
    NAI_REFS.renderList($('#outQRefList'), opts.references, () => scheduleSave(), {
      clearBtn: $('#btnOutQClearRef'),
      getModel: () => opts.defaultModel || 'nai-diffusion-5-full',
      inheritedText: opts.useAutoReferences ? autoSharedRefHint(true) : '',
      emptyText: '대기열 전체 항목에 공통으로 적용할 레퍼런스 이미지가 없습니다. (개별 항목마다 따로 지정할 수도 있어요)',
    });
  }
  function syncQueueUI() {
    const q = ensureQueuesState();
    if (!q) return;
    const opts = q.options = q.options || defaultQueueOptions();
    if ($('#outQUseGlobal')) $('#outQUseGlobal').checked = !!opts.useGlobalBase;
    if ($('#outQGlobalPrompts')) $('#outQGlobalPrompts').classList.toggle('hidden', !opts.useGlobalBase);
    if ($('#outQGlobalBase')) $('#outQGlobalBase').value = opts.globalBase || '';
    if ($('#outQGlobalNeg')) $('#outQGlobalNeg').value = opts.globalBaseNegative || '';
    if ($('#outQRunOrder')) $('#outQRunOrder').value = opts.runOrder || 'each';
    if ($('#outQTurnSize')) {
      $('#outQTurnSize').value = String(opts.turnSize || 5);
      $('#outQTurnSize').classList.toggle('hidden', (opts.runOrder || 'each') !== 'turns');
    }
    if ($('#outQSort')) $('#outQSort').value = opts.charSort || '';
    if ($('#outQLoop')) $('#outQLoop').checked = !!opts.loop;
    if ($('#outQDefModel') && opts.defaultModel) $('#outQDefModel').value = opts.defaultModel;
    if ($('#outQDefRes') && opts.defaultResolution) $('#outQDefRes').value = opts.defaultResolution;
    if ($('#outQDefSteps')) $('#outQDefSteps').value = opts.defaultSteps ?? 28;
    if ($('#outQDefGuidance')) $('#outQDefGuidance').value = opts.defaultGuidance ?? 5.0;
    if ($('#outQDefSampler') && opts.defaultSampler) $('#outQDefSampler').value = opts.defaultSampler;
    syncQueueRefBar();

    renderQueueDeck();
    renderQueueList();
    renderQueueDetail();
  }

  function syncMultiQueueTopAndStartUI(sum = null) {
    const s = sum || computeMultiQueuesSummary();
    if ($('#outQueuePill')) {
      $('#outQueuePill').textContent = s.totalQueues > 1
        ? `${s.totalQueues}개 · ${s.allItems}`
        : String(s.allItems);
    }
    const actIdx = Math.max(0, st.queues.findIndex(x => x.id === st.activeQueueId));
    if ($('#outQCurNameBadge') && st.queue) {
      const prefix = s.totalQueues > 1 ? `[${actIdx + 1}/${s.totalQueues}] ` : '';
      $('#outQCurNameBadge').textContent = `${prefix}${st.queue.name}`;
      $('#outQCurNameBadge').title = `현재 편집 중인 대기열: ${st.queue.name}`;
    }

    if ($('#btnOutQRestart')) {
      $('#btnOutQRestart').classList.toggle('hidden', s.enDone === 0);
      $('#btnOutQRestart').disabled = !!runner.running;
    }
    if ($('#btnOutStartQueue')) {
      if (s.enNonEmpty > 1) {
        $('#btnOutStartQueue').textContent = (s.enDone > 0 && s.enDone < s.enTarget)
          ? `체크 ${s.enNonEmpty}개 이어서 (${s.enRem.toLocaleString()}장 남음)`
          : `체크 ${s.enNonEmpty}개 대기열 시작 (${s.enTarget.toLocaleString()}장)`;
      } else if (s.enNonEmpty === 1) {
        $('#btnOutStartQueue').textContent = (s.enDone > 0 && s.enDone < s.enTarget)
          ? `이어서 생성 (${s.enRem.toLocaleString()}장 남음)`
          : `대기열 시작 (${s.enTarget.toLocaleString()}장)`;
      } else {
        $('#btnOutStartQueue').textContent = '대기열 시작';
      }
    }
  }

  function renderQueueDeck() {
    ensureQueuesState();
    const sum = computeMultiQueuesSummary();
    syncMultiQueueTopAndStartUI(sum);

    const deck = $('#outQDeck');
    if (!deck) return;
    const collapsed = !!st.multiQueueDeckCollapsed;
    deck.classList.toggle('collapsed', collapsed);
    if ($('#btnOutQDeckToggle')) {
      $('#btnOutQDeckToggle').textContent = collapsed ? `펼치기 (${sum.totalQueues})` : '접기';
    }
    if ($('#outQQuickSelect')) {
      $('#outQQuickSelect').classList.toggle('hidden', !collapsed);
      $('#outQQuickSelect').innerHTML = st.queues.map((q, idx) => {
        const m = sum.byId.get(q.id) || { itemCount: 0, done: 0, target: 0 };
        const chkMark = q.enabled !== false ? '✓ ' : '';
        return `<option value="${escAttr(q.id)}" ${q.id === st.activeQueueId ? 'selected' : ''}>${chkMark}${idx + 1}. ${esc(q.name)} (${m.done}/${m.target}장)</option>`;
      }).join('');
    }

    if ($('#outQDeckAllChk')) {
      $('#outQDeckAllChk').checked = sum.enCount > 0 && sum.enCount === sum.totalQueues;
      $('#outQDeckAllChk').indeterminate = sum.enCount > 0 && sum.enCount < sum.totalQueues;
      $('#outQDeckAllChk').disabled = !!runner.running;
    }
    if ($('#outQMultiOrder')) {
      $('#outQMultiOrder').value = st.multiQueueOrder || 'sequential';
      $('#outQMultiOrder').disabled = !!runner.running;
    }
    if ($('#outQMultiOrderWrap')) {
      $('#outQMultiOrderWrap').classList.toggle('hidden', sum.totalQueues < 2);
    }

    if ($('#outQDeckSummary')) {
      let etaTxt = '';
      if (sum.enRem > 0) {
        const est = estimatePreRunEta(sum.enRem, (st.queue && st.queue.options && st.queue.options.defaultModel) || '');
        etaTxt = ` · 예상 약 ${est.etaTxt}${sum.anyLoop ? '/회' : ` (${est.clockTxt} 완료)`}`;
      } else if (sum.enTarget > 0) {
        etaTxt = ' · 체크 대기열 완료';
      }
      $('#outQDeckSummary').textContent = sum.totalQueues > 1
        ? `체크 ${sum.enCount}/${sum.totalQueues}개 · 항목 ${sum.enItems.toLocaleString()}개 · ${sum.enDone.toLocaleString()}/${sum.enTarget.toLocaleString()}장${etaTxt}`
        : `1개 등록 · 항목 ${sum.allItems.toLocaleString()}개 · ${sum.enDone.toLocaleString()}/${sum.enTarget.toLocaleString()}장${etaTxt}`;
    }

    const listBox = $('#outQDeckList');
    if (!listBox || collapsed) return;
    const isRun = !!runner.running;
    const runningQids = new Set((isRun && runner.mode === 'queue' && runner.activeQueueIds) || []);

    listBox.innerHTML = st.queues.map((q, idx) => {
      const m = sum.byId.get(q.id) || { itemCount: 0, target: 0, done: 0, isDone: false, pct: 0 };
      const isAct = q.id === st.activeQueueId;
      const isGen = runningQids.has(q.id);
      const cls = [
        'out-qslot-row',
        isAct ? 'active' : '',
        q.enabled === false ? 'unchecked' : '',
        isGen ? 'running' : '',
      ].filter(Boolean).join(' ');
      const subLbl = q.saveSubfolder ? `📁 ${q.saveSubfolder}` : '📁 하위폴더';
      const subTip = q.saveSubfolder
        ? `이 대기열 전용 하위 폴더: 저장폴더\\${q.saveSubfolder}\\ (클릭해 변경·해제)`
        : '클릭해 이 대기열 전용 저장 하위 폴더를 지정할 수 있어요 (동일 캐릭터 이름 섞임 방지)';
      const statTxt = !m.itemCount
        ? '비어 있음'
        : (m.isDone ? `✓ ${m.target.toLocaleString()}장 완료` : `${m.itemCount}개 · ${m.done.toLocaleString()}/${m.target.toLocaleString()}장`);

      return `
        <div class="${cls}" data-qslot-id="${escAttr(q.id)}">
          <input type="checkbox" class="out-q-chk qslot-en" ${q.enabled !== false ? 'checked' : ''} ${isRun ? 'disabled' : ''} title="체크하면 [대기열 시작] 실행 대상에 포함됩니다">
          <span class="qslot-idx" title="${isGen ? '현재 병렬 워커가 생성 중' : `실행 순서 ${idx + 1}`}">${isGen ? '●' : idx + 1}</span>
          <span class="qslot-name" title="${escAttr(q.name)} (클릭: 항목 보기 · 더블클릭: 이름 변경)">${esc(q.name)}</span>
          <button type="button" class="qslot-sub-btn ${q.saveSubfolder ? 'has-sub' : ''}" data-qact="sub" title="${escAttr(subTip)}" ${isRun ? 'disabled' : ''}>${esc(subLbl)}</button>
          <div class="qslot-prog-wrap">
            ${m.target > 0 ? `<div class="qslot-meter ${m.isDone ? 'done' : ''}"><div style="width:${m.pct}%"></div></div>` : ''}
            <span class="qslot-stat ${m.isDone ? 'done' : ''}">${esc(statTxt)}</span>
          </div>
          <div class="qslot-acts">
            <button type="button" class="qslot-act play" data-qact="play" title="이 대기열만 단독 실행" ${isRun || !m.itemCount ? 'disabled' : ''}>▶</button>
            <button type="button" class="qslot-act" data-qact="rename" title="대기열 이름 변경">이름</button>
            <button type="button" class="qslot-act" data-qact="up" title="순서 위로" ${isRun || idx <= 0 ? 'disabled' : ''}>▲</button>
            <button type="button" class="qslot-act" data-qact="down" title="순서 아래로" ${isRun || idx >= st.queues.length - 1 ? 'disabled' : ''}>▼</button>
            <button type="button" class="qslot-act" data-qact="dup" title="이 대기열 복제" ${isRun ? 'disabled' : ''}>복제</button>
            <button type="button" class="qslot-act" data-qact="export" title="이 대기열만 JSON으로 내보내기" ${!m.itemCount ? 'disabled' : ''}>저장</button>
            <button type="button" class="qslot-act del" data-qact="del" title="이 대기열 등록 해제(삭제)" ${isRun ? 'disabled' : ''}>✕</button>
          </div>
        </div>`;
    }).join('');

    listBox.querySelectorAll('.out-qslot-row').forEach(row => {
      const qid = row.dataset.qslotId;
      const slot = st.queues.find(x => x.id === qid);
      if (!slot) return;
      const chk = row.querySelector('.qslot-en');
      if (chk) {
        chk.onclick = e => {
          e.stopPropagation();
          slot.enabled = chk.checked;
          renderQueueDeck();
          scheduleSave();
        };
      }
      const nameEl = row.querySelector('.qslot-name');
      if (nameEl) {
        nameEl.ondblclick = async e => {
          e.stopPropagation();
          await promptRenameQueueSlot(slot);
        };
      }
      row.querySelectorAll('[data-qact]').forEach(btn => {
        btn.onclick = async e => {
          e.stopPropagation();
          const act = btn.dataset.qact;
          const curIdx = st.queues.findIndex(x => x.id === qid);
          if (curIdx < 0) return;
          if (act === 'play') {
            await startQueueRun({ onlyQueueId: qid });
          } else if (act === 'rename') {
            await promptRenameQueueSlot(slot);
          } else if (act === 'sub') {
            const nextSub = await ask(
              '대기열 전용 저장 하위 폴더',
              `[${slot.name}]의 그림을 기본 저장 폴더 아래 별도 하위 폴더로 분리해 저장할까요?\n(비워 두면 기본 저장 폴더에 바로 저장됩니다)`,
              { input: true, def: slot.saveSubfolder || '', okText: '적용' }
            );
            if (nextSub === null) return;
            slot.saveSubfolder = sanitizeSubfolderSeg(nextSub);
            renderQueueDeck();
            scheduleSave();
            toast(slot.saveSubfolder ? `[${slot.name}] 하위 폴더: ${slot.saveSubfolder}` : `[${slot.name}] 하위 폴더 분리를 해제했어요`, 'good');
          } else if (act === 'up' && curIdx > 0 && !runner.running) {
            [st.queues[curIdx - 1], st.queues[curIdx]] = [st.queues[curIdx], st.queues[curIdx - 1]];
            renderQueueDeck();
            scheduleSave();
          } else if (act === 'down' && curIdx < st.queues.length - 1 && !runner.running) {
            [st.queues[curIdx + 1], st.queues[curIdx]] = [st.queues[curIdx], st.queues[curIdx + 1]];
            renderQueueDeck();
            scheduleSave();
          } else if (act === 'dup' && !runner.running) {
            const copyItems = JSON.parse(JSON.stringify(slot.items || [])).map(it => ({ ...it, id: genId('q') }));
            const copyOpts = defaultQueueOptions({ ...(slot.options || {}), progress: {} });
            const dupSlot = createQueueSlot({
              name: `${slot.name} 사본`,
              enabled: slot.enabled,
              saveSubfolder: slot.saveSubfolder,
              items: copyItems,
              options: copyOpts,
            });
            st.queues.splice(curIdx + 1, 0, dupSlot);
            selectQueueSlot(dupSlot.id);
            toast(`[${dupSlot.name}] 대기열을 복제했어요`, 'good');
          } else if (act === 'export') {
            if (!slot.items.length) return;
            const env = {
              app: 'NAI-Auto-Saver',
              queueSchemaVersion: 3,
              exportedAt: new Date().toISOString(),
              queue: {
                schemaVersion: 3,
                name: slot.name,
                saveSubfolder: slot.saveSubfolder || '',
                items: slot.items,
                options: slot.options,
              },
            };
            const safeFname = `${sanitizeFile(slot.name, 'nai-queue')}.json`;
            const r = await api('output_export_json', env, safeFname);
            if (r && r.ok) toast(`[${slot.name}] JSON 파일을 저장했어요`, 'good');
          } else if (act === 'del' && !runner.running) {
            if (st.queues.length <= 1) {
              if (!slot.items.length) return;
              const ok = await ask('대기열 비우기', `[${slot.name}]의 ${slot.items.length}개 항목을 모두 비울까요?`, { okText: '비우기', destructive: true });
              if (!ok) return;
              slot.name = '대기열 1';
              slot.items = [];
              slot.saveSubfolder = '';
              slot.options.progress = {};
              selQueueId = null;
              syncQueueUI();
              scheduleSave();
              return;
            }
            if (slot.items.length > 0) {
              const ok = await ask('대기열 등록 해제', `[${slot.name}] (${slot.items.length}개 항목) 대기열을 목록에서 삭제할까요?`, { okText: '삭제', destructive: true });
              if (!ok) return;
            }
            st.queues.splice(curIdx, 1);
            if (st.activeQueueId === qid) {
              const nextSlot = st.queues[curIdx] || st.queues[curIdx - 1] || st.queues[0];
              st.activeQueueId = nextSlot.id;
              checkedQueueIds.clear();
              lastQueueChkIdx = -1;
              selQueueId = nextSlot.items[0]?.id || null;
            }
            ensureQueuesState();
            syncQueueUI();
            scheduleSave();
          }
        };
      });
      row.onclick = e => {
        if (e.target.closest('input,button')) return;
        selectQueueSlot(qid);
      };
    });
  }

  async function promptRenameQueueSlot(slot) {
    if (!slot) return;
    const next = await ask('대기열 이름 변경', '구분하기 쉬운 대기열 이름을 입력해 주세요.', { input: true, def: slot.name || '', okText: '변경' });
    if (next === null) return;
    const trimmed = String(next).trim().slice(0, 120);
    if (!trimmed) return;
    slot.name = trimmed;
    renderQueueDeck();
    scheduleSave();
  }

  async function startQueueRun(extraReq = {}) {
    ensureQueuesState();
    await flushSave();
    liveEtaTracker = { startedAt: 0, tsList: [] };
    const r = await api('output_start', 'queue', extraReq);
    if (!r || !r.ok) {
      toast((r && r.why) || '대기열 시작 실패', 'bad');
      if (r && r.why && r.why.includes('API 키')) openKeysModal();
      return false;
    }
    playOutputSound('start');
    if (extraReq && extraReq.onlyQueueId) {
      const target = st.queues.find(q => q.id === extraReq.onlyQueueId);
      toast(`${r.workers}개 API 키로 [${target ? target.name : '선택 대기열'}] ${r.total}장 병렬 출력을 시작했어요!`, 'good');
    } else {
      const enCnt = st.queues.filter(q => q.enabled !== false && (q.items || []).length > 0).length;
      toast(
        enCnt > 1
          ? `${r.workers}개 API 키로 대기열 ${enCnt}개 (총 ${r.total}장) 병렬 출력을 시작했어요!`
          : `${r.workers}개 API 키로 대기열 ${r.total}장 병렬 출력을 시작했어요!`,
        'good'
      );
    }
    return true;
  }

  function evalQueueItemTokens(it) {
    if (!window.NAI_TOK || !it) return null;
    const qOpts = (st && st.queue && st.queue.options) || {};
    const useG = !!qOpts.useGlobalBase;
    const bp = (useG && (qOpts.globalBase || '').trim()) ? qOpts.globalBase : (it.basePrompt || '');
    const bn = (useG && (qOpts.globalBaseNegative || '').trim()) ? qOpts.globalBaseNegative : (it.baseNegativePrompt || '');
    const mod = it.model || qOpts.defaultModel || (st && st.auto && st.auto.model) || 'nai-diffusion-5-full';
    const pos = NAI_TOK.countCombined({ base: bp, chars: [it.characterPrompt || ''], modelId: mod, isNegative: false });
    const neg = NAI_TOK.countCombined({ base: bn, chars: [it.negativePrompt || ''], modelId: mod, isNegative: true });
    const worst = (pos.status === 'over' || neg.status === 'over')
      ? 'over'
      : ((pos.status === 'warn' || neg.status === 'warn') ? 'warn' : 'ok');
    return { pos, neg, worst };
  }

  function renderQueueList() {
    const q = ensureQueuesState();
    if (!q) return;
    const items = q.items || [];
    const prog = (q.options && q.options.progress) || {};
    const pkeys = queueProgressKeys(items);

    syncMultiQueueTopAndStartUI();

    let totalTarget = 0;
    let totalDone = 0;
    items.forEach((it, i) => {
      const tgt = Math.max(1, parseInt(it.count, 10) || 1);
      const dn = Math.min(tgt, parseInt(prog[pkeys[i]], 10) || 0);
      totalTarget += tgt;
      totalDone += dn;
    });

    const validIds = new Set(items.map(x => x.id));
    checkedQueueIds.forEach(id => { if (!validIds.has(id)) checkedQueueIds.delete(id); });
    if ($('#btnOutQDelSel')) {
      $('#btnOutQDelSel').classList.toggle('hidden', checkedQueueIds.size === 0);
      $('#btnOutQDelSel').textContent = `선택 삭제 (${checkedQueueIds.size})`;
      $('#btnOutQDelSel').disabled = !!runner.running;
    }

    const tokInfos = items.map(it => evalQueueItemTokens(it));
    let qMaxPos = 0, qMaxNeg = 0, qOverCnt = 0;
    tokInfos.forEach(tk => {
      if (!tk) return;
      if (tk.pos.total > qMaxPos) qMaxPos = tk.pos.total;
      if (tk.neg.total > qMaxNeg) qMaxNeg = tk.neg.total;
      if (tk.worst === 'over') qOverCnt++;
    });

    if ($('#outQFootInfo')) {
      const remQ = Math.max(0, totalTarget - totalDone);
      let etaPart = '';
      if (remQ > 0) {
        const est = estimatePreRunEta(remQ, (st.queue && st.queue.options && st.queue.options.defaultModel) || '');
        const loopNote = (st.queue && st.queue.options && st.queue.options.loop) ? '/회' : ` · 완료 예정 ${est.clockTxt}`;
        etaPart = ` · 이 대기열 약 ${est.etaTxt}${loopNote}`;
      } else if (totalTarget > 0) {
        const estAll = estimatePreRunEta(totalTarget, (st.queue && st.queue.options && st.queue.options.defaultModel) || '');
        etaPart = ` · 전체 완료 (1회 약 ${estAll.etaTxt})`;
      }
      const tokPart = items.length && window.NAI_TOK
        ? (qOverCnt > 0 ? ` · ⚠ 토큰초과 ${qOverCnt}개` : ` · 최대 ${qMaxPos}/${qMaxNeg} tok`)
        : '';
      $('#outQFootInfo').textContent = `${items.length}개 항목 · 완료 ${totalDone}/${totalTarget}장${tokPart}${etaPart}`;
    }

    const list = $('#outQList');
    if (!list) return;
    if (!items.length) {
      list.innerHTML = '<div class="tiny" style="padding:18px;text-align:center;">이 대기열이 비어 있습니다.<br>상단 <b>[+ 대기열 등록 (JSON)]</b>으로 여러 대기열 파일을 한 번에 등록하거나, [+ 항목 추가] · JSON 드래그 앤 드롭으로 채워 주세요.</div>';
      return;
    }
    if (!selQueueId || !items.some(x => x.id === selQueueId)) selQueueId = items[0].id;

    list.innerHTML = items.map((it, i) => {
      const tgt = Math.max(1, parseInt(it.count, 10) || 1);
      const dn = Math.min(tgt, parseInt(prog[pkeys[i]], 10) || 0);
      const isDone = dn >= tgt;
      const isChk = checkedQueueIds.has(it.id);
      const tk = tokInfos[i];
      const tokBadge = tk
        ? `<span class="out-q-tok ${tk.worst}" data-tip="[${tk.pos.modelLabel} 한도 ${tk.pos.limit}] 긍정 ${tk.pos.total} · 부정 ${tk.neg.total} tok${tk.worst === 'over' ? ' (⚠ 한도 초과)' : ''}">${tk.worst === 'over' ? '⚠ ' : ''}${tk.pos.total}/${tk.neg.total}t</span>`
        : '';
      const metaParts = [];
      if (it.model) metaParts.push(it.model);
      if (it.steps) metaParts.push(`${it.steps}스텝`);
      if (it.guidance != null && it.guidance !== '') metaParts.push(`CFG ${it.guidance}`);
      if (it.resolution) metaParts.push(it.resolution);
      const refCnt = NAI_REFS.activeCount(it.references);
      if (refCnt > 0) metaParts.push(`레퍼 ${refCnt}`);
      const sub = metaParts.join(' · ') || (it.characterPrompt || it.basePrompt || '기본 설정').slice(0, 42);
      return `
        <div class="out-q-row ${it.id === selQueueId ? 'active' : ''}" data-qid="${escAttr(it.id)}" data-qidx="${i}">
          <div class="out-q-row-top">
            <input type="checkbox" class="out-q-chk" ${isChk ? 'checked' : ''} title="다중 선택 (Shift+클릭 범위 선택)">
            <span class="out-q-title">${esc(it.title || `항목 ${i + 1}`)}</span>
            ${tokBadge}
            <span class="out-q-prog ${isDone ? 'done' : ''}">${isDone ? `✓ ${tgt}장` : `${dn}/${tgt}장`}</span>
          </div>
          <div class="out-q-sub">${esc(sub)}</div>
        </div>`;
    }).join('');

    list.querySelectorAll('.out-q-row').forEach(row => {
      const qid = row.dataset.qid;
      const idx = parseInt(row.dataset.qidx, 10);
      const chk = row.querySelector('.out-q-chk');
      if (chk) {
        chk.onclick = e => {
          e.stopPropagation();
          const want = chk.checked;
          if (e.shiftKey && lastQueueChkIdx >= 0) {
            const a = Math.min(lastQueueChkIdx, idx);
            const b = Math.max(lastQueueChkIdx, idx);
            for (let k = a; k <= b; k++) {
              if (want) checkedQueueIds.add(items[k].id);
              else checkedQueueIds.delete(items[k].id);
            }
          } else {
            if (want) checkedQueueIds.add(qid);
            else checkedQueueIds.delete(qid);
          }
          lastQueueChkIdx = idx;
          renderQueueList();
        };
      }
      row.onclick = e => {
        if (e.target === chk) return;
        selQueueId = qid;
        renderQueueList();
        renderQueueDetail();
      };
    });
  }

  function renderQueueDetail() {
    const box = $('#outQDetail');
    if (!box) return;
    const items = st.queue.items || [];
    const it = items.find(x => x.id === selQueueId);
    if (!it) {
      box.innerHTML = '<div class="tiny" style="padding:20px;">왼쪽에서 편집할 대기열 항목을 선택해 주세요.</div>';
      return;
    }

    const baseModelPairs = [
      ['', '대기열 기본 모델 따름'],
      ['5', 'V5 Full'],
      ['5-curated', 'V5 Curated'],
      ['4.5', 'V4.5 Full'],
      ['4.5-curated', 'V4.5 Curated'],
      ...models.map(m => [m.id, m.label]),
    ];
    const seenModKeys = new Set();
    const qModelOpts = baseModelPairs.filter(([k]) => {
      if (seenModKeys.has(k)) return false;
      seenModKeys.add(k);
      return true;
    }).map(([k, l]) => `<option value="${escAttr(k)}" ${(it.model || '') === k ? 'selected' : ''}>${esc(l)}</option>`).join('');

    const qResOpts = [['', '대기열 기본 해상도 따름'], ...Object.entries(resolutions).map(([k, v]) => [k, v.label])]
      .map(([k, l]) => `<option value="${k}" ${(it.resolution || '') === k ? 'selected' : ''}>${esc(l)}</option>`).join('');

    box.innerHTML = `
      <div class="out-card">
        <div class="out-card-h">
          <div class="row" style="gap:8px;flex-wrap:wrap;min-width:0;">
            <span>항목 상세 편집</span>
            <span class="nai-tok-sum ok" id="qdTokSum"></span>
          </div>
          <div class="row" style="gap:4px;flex-shrink:0;">
            <button type="button" class="btn btn-sm" id="btnQdUp">▲</button>
            <button type="button" class="btn btn-sm" id="btnQdDown">▼</button>
            <button type="button" class="btn btn-sm" id="btnQdDup">복제</button>
            <button type="button" class="btn btn-bad btn-sm" id="btnQdDel">삭제</button>
          </div>
        </div>
        <div class="out-grid-3">
          <div class="out-field">
            <label>저장 이름 (title)</label>
            <input type="text" id="qdTitle" value="${escAttr(it.title || '')}">
          </div>
          <div class="out-field">
            <label>캐릭터 폴더명 (선택)</label>
            <input type="text" id="qdFolder" value="${escAttr(it.folderName || '')}" placeholder="비우면 이름 _ 앞부분">
          </div>
          <div class="out-field">
            <label>목표 생성 장수</label>
            <input type="number" id="qdCount" min="1" max="9999" value="${it.count || 1}">
          </div>
        </div>
        <div class="out-grid-4 mt-6">
          <div class="out-field">
            <label>항목별 모델</label>
            <select id="qdModel">${qModelOpts}</select>
          </div>
          <div class="out-field">
            <label>V5 Effort</label>
            <select id="qdEffort">
              <option value="" ${!it.effort ? 'selected' : ''}>기본 (High)</option>
              <option value="high" ${it.effort === 'high' ? 'selected' : ''}>High</option>
              <option value="medium" ${it.effort === 'medium' ? 'selected' : ''}>Medium (14스텝)</option>
            </select>
          </div>
          <div class="out-field">
            <label>항목별 해상도</label>
            <select id="qdRes">${qResOpts}</select>
          </div>
          <div class="out-field">
            <label>고정 시드 (선택)</label>
            <input type="text" id="qdSeed" value="${escAttr(it.seed ?? '')}" placeholder="랜덤">
          </div>
        </div>
        <div class="out-grid-2 mt-6">
          <div class="out-field">
            <label>항목별 스텝 (비우면 기본값)</label>
            <input type="number" id="qdSteps" min="1" max="50" value="${escAttr(it.steps ?? '')}" placeholder="기본">
          </div>
          <div class="out-field">
            <label>항목별 가이던스 (비우면 기본값)</label>
            <input type="number" id="qdGuidance" min="0" max="12" step="0.1" value="${escAttr(it.guidance ?? '')}" placeholder="기본">
          </div>
        </div>
        <div class="out-field mt-6">
          <label>베이스 프롬프트 ${st.queue.options.useGlobalBase ? '<small class="tiny" style="color:var(--accent);">(현재 공통 Base 켜짐)</small>' : ''}</label>
          <textarea id="qdBase" rows="3">${esc(it.basePrompt || '')}</textarea>
        </div>
        <div class="out-field mt-6">
          <label>베이스 네거티브</label>
          <textarea id="qdBaseNeg" rows="2">${esc(it.baseNegativePrompt || '')}</textarea>
        </div>
        <div class="out-field mt-6">
          <label>캐릭터 프롬프트 (다중 인물은 <code>;;</code> 로 구분)</label>
          <textarea id="qdChar" rows="3" placeholder="예: 1girl, black hair, smile ;; 1boy, white hair">${esc(it.characterPrompt || '')}</textarea>
        </div>
        <div class="out-field mt-6">
          <label>캐릭터 네거티브 (<code>;;</code> 로 구분)</label>
          <textarea id="qdCharNeg" rows="2">${esc(it.negativePrompt || '')}</textarea>
        </div>
        <div class="out-ref-subbox mt-6">
          <div class="nai-ref-bar">
            <span style="font-size:11.5px;font-weight:600;color:var(--text2);">항목 전용 레퍼런스 이미지 <small class="tiny" style="font-weight:400;">(지정 시 대기열 공통 레퍼런스 대신 사용)</small></span>
            <div class="row" style="gap:5px;">
              <button type="button" class="btn btn-ghost btn-sm hidden" id="btnQdClearRef">비우기</button>
              <button type="button" class="btn btn-sm" id="btnQdAddRef">+ 레퍼런스 추가</button>
            </div>
          </div>
          <div class="nai-ref-list mt-4" id="qdRefList"></div>
        </div>
      </div>
    `;

    if (!Array.isArray(it.references)) it.references = [];
    NAI_REFS.normalizeInPlace(it.references);
    const renderQdRefs = () => {
      NAI_REFS.renderList($('#qdRefList'), it.references, () => {
        renderQueueList();
        scheduleSave();
      }, {
        clearBtn: $('#btnQdClearRef'),
        getModel: () => it.model || (st && st.queue && st.queue.options && st.queue.options.defaultModel) || 'nai-diffusion-5-full',
        getEffort: () => it.effort || '',
        emptyText: '전용 레퍼런스 없음 (대기열 공통 레퍼런스가 있으면 공통 레퍼런스를 따릅니다)',
      });
    };
    renderQdRefs();
    if ($('#btnQdAddRef')) {
      $('#btnQdAddRef').onclick = async () => {
        if (!Array.isArray(it.references)) it.references = [];
        NAI_REFS.normalizeInPlace(it.references);
        const added = await NAI_REFS.pickInto(it.references, 16);
        if (added > 0) {
          renderQdRefs();
          renderQueueList();
          scheduleSave();
          toast(`항목 전용 레퍼런스 ${added}장을 추가했어요`, 'good');
        }
      };
    }
    if ($('#btnQdClearRef')) {
      $('#btnQdClearRef').onclick = () => {
        delete it.references;
        it.references = [];
        renderQdRefs();
        delete it.references;
        renderQueueList();
        scheduleSave();
      };
    }

    const syncQdTokens = () => {
      if (!window.NAI_TOK) return;
      NAI_TOK.refreshAllVisibleBadges(box);
      const tk = evalQueueItemTokens(it);
      if (tk && $('#qdTokSum')) NAI_TOK.renderSummaryBadge($('#qdTokSum'), tk.pos, tk.neg);
      const actTokEl = $(`#outQList .out-q-row[data-qid="${CSS.escape(it.id)}"] .out-q-tok`);
      if (tk && actTokEl) {
        actTokEl.className = 'out-q-tok ' + tk.worst;
        actTokEl.textContent = `${tk.worst === 'over' ? '⚠ ' : ''}${tk.pos.total}/${tk.neg.total}t`;
        actTokEl.dataset.tip = `[${tk.pos.modelLabel} 한도 ${tk.pos.limit}] 긍정 ${tk.pos.total} · 부정 ${tk.neg.total} tok${tk.worst === 'over' ? ' (⚠ 한도 초과)' : ''}`;
      }
    };

    $('#qdTitle').oninput = e => { it.title = e.target.value; renderQueueList(); scheduleSave(); };
    $('#qdFolder').oninput = e => { it.folderName = e.target.value; scheduleSave(); };
    $('#qdCount').oninput = e => { it.count = Math.max(1, parseInt(e.target.value, 10) || 1); renderQueueDeck(); renderQueueList(); scheduleSave(); };
    $('#qdModel').onchange = e => { it.model = e.target.value; renderQueueList(); syncQdTokens(); renderQdRefs(); scheduleSave(); };
    $('#qdEffort').onchange = e => { it.effort = e.target.value; renderQdRefs(); scheduleSave(); };
    $('#qdRes').onchange = e => { it.resolution = e.target.value; renderQueueList(); scheduleSave(); };
    $('#qdSeed').oninput = e => { it.seed = e.target.value.trim() || null; scheduleSave(); };
    $('#qdSteps').oninput = e => { it.steps = e.target.value ? parseInt(e.target.value, 10) : null; renderQueueList(); scheduleSave(); };
    $('#qdGuidance').oninput = e => { it.guidance = e.target.value !== '' ? parseFloat(e.target.value) : null; renderQueueList(); scheduleSave(); };
    $('#qdBase').oninput = e => { it.basePrompt = e.target.value; syncQdTokens(); scheduleSave(); };
    $('#qdBaseNeg').oninput = e => { it.baseNegativePrompt = e.target.value; syncQdTokens(); scheduleSave(); };
    $('#qdChar').oninput = e => { it.characterPrompt = e.target.value; syncQueueItemChars(it); renderQueueList(); syncQdTokens(); scheduleSave(); };
    $('#qdCharNeg').oninput = e => { it.negativePrompt = e.target.value; syncQueueItemChars(it); syncQdTokens(); scheduleSave(); };
    syncQdTokens();

    const idx = items.indexOf(it);
    $('#btnQdUp').onclick = () => {
      if (runner.running) { toast('출력 실행 중에는 순서를 바꿀 수 없어요', 'bad'); return; }
      if (idx > 0) { [items[idx - 1], items[idx]] = [items[idx], items[idx - 1]]; renderQueueList(); scheduleSave(); }
    };
    $('#btnQdDown').onclick = () => {
      if (runner.running) { toast('출력 실행 중에는 순서를 바꿀 수 없어요', 'bad'); return; }
      if (idx < items.length - 1) { [items[idx + 1], items[idx]] = [items[idx], items[idx + 1]]; renderQueueList(); scheduleSave(); }
    };
    $('#btnQdDup').onclick = () => {
      const copy = { ...JSON.parse(JSON.stringify(it)), id: genId('q'), title: `${it.title} 사본` };
      items.splice(idx + 1, 0, copy);
      selQueueId = copy.id;
      renderQueueDeck();
      renderQueueList();
      renderQueueDetail();
      scheduleSave();
    };
    $('#btnQdDel').onclick = () => {
      if (runner.running) { toast('출력 실행 중에는 항목을 삭제할 수 없어요', 'bad'); return; }
      checkedQueueIds.delete(it.id);
      items.splice(idx, 1);
      selQueueId = items[idx]?.id || items[idx - 1]?.id || null;
      renderQueueDeck();
      renderQueueList();
      renderQueueDetail();
      scheduleSave();
    };
  }

  function bindQueuePane() {
    const opts = () => { ensureQueuesState(); return st.queue.options; };

    if ($('#outQDeckAllChk')) {
      $('#outQDeckAllChk').onchange = e => {
        if (runner.running) return;
        ensureQueuesState();
        const want = e.target.checked;
        st.queues.forEach(q => { q.enabled = want; });
        renderQueueDeck();
        scheduleSave();
      };
    }
    if ($('#outQQuickSelect')) {
      $('#outQQuickSelect').onchange = e => {
        selectQueueSlot(e.target.value);
      };
    }
    if ($('#outQMultiOrder')) {
      $('#outQMultiOrder').onchange = e => {
        st.multiQueueOrder = e.target.value === 'round_robin' ? 'round_robin' : 'sequential';
        scheduleSave();
      };
    }
    if ($('#btnOutQDeckToggle')) {
      $('#btnOutQDeckToggle').onclick = () => {
        st.multiQueueDeckCollapsed = !st.multiQueueDeckCollapsed;
        renderQueueDeck();
        scheduleSave();
      };
    }
    if ($('#btnOutQRegFiles')) {
      $('#btnOutQRegFiles').onclick = async () => {
        if (runner.running) return;
        const r = await api('output_import_json', true);
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '가져오기 실패', 'bad'); return; }
        const files = Array.isArray(r.files) ? r.files : [{ name: r.name, data: r.data }];
        const batchSlots = [];
        files.forEach(f => {
          const extracted = extractQueueSlotsFromJson(f.data, f.name);
          batchSlots.push(...extracted);
        });
        if (!batchSlots.length) {
          toast('선택한 파일에서 유효한 대기열 JSON을 찾지 못했어요', 'bad');
          return;
        }
        const registered = registerQueueSlots(batchSlots, { selectFirst: true });
        syncQueueUI();
        scheduleSave();
        const totItems = registered.reduce((acc, q) => acc + (q.items ? q.items.length : 0), 0);
        const errNote = (r.errors && r.errors.length) ? ` (오류 ${r.errors.length}개 제외)` : '';
        toast(
          registered.length > 1
            ? `대기열 ${registered.length}개를 한 번에 등록했어요! (총 ${totItems.toLocaleString()}개 항목)${errNote}`
            : `[${registered[0].name}] 대기열 (${totItems.toLocaleString()}개 항목)을 등록했어요!${errNote}`,
          'good'
        );
      };
    }
    if ($('#btnOutQNewSlot')) {
      $('#btnOutQNewSlot').onclick = () => {
        if (runner.running) return;
        ensureQueuesState();
        const baseOpts = defaultQueueOptions({ ...(st.queue?.options || {}), progress: {} });
        const slot = createQueueSlot({
          name: `대기열 ${st.queues.length + 1}`,
          enabled: true,
          items: [],
          options: baseOpts,
        }, st.queues.length);
        st.queues.push(slot);
        selectQueueSlot(slot.id);
        toast(`[${slot.name}] 빈 대기열을 추가했어요`, 'good');
      };
    }
    if ($('#btnOutQScanAll')) {
      $('#btnOutQScanAll').onclick = async () => {
        if (runner.running) return;
        ensureQueuesState();
        const targets = st.queues.filter(q => q.enabled !== false && (q.items || []).length > 0);
        const scanList = targets.length ? targets : st.queues.filter(q => (q.items || []).length > 0);
        if (!scanList.length) { toast('먼저 대기열을 등록하거나 항목을 추가해 주세요', 'bad'); return; }
        await flushSave();
        const payload = scanList.map(q => ({ id: q.id, items: q.items, saveSubfolder: q.saveSubfolder || '' }));
        const r = await api('output_scan_queues_folder', (st.settings || {}).saveDir || null, payload);
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '폴더 스캔 실패', 'bad'); return; }
        const byQ = r.byQueue || {};
        st.queues.forEach(q => {
          if (byQ[q.id]) {
            q.options = q.options || defaultQueueOptions();
            q.options.progress = byQ[q.id].progress || {};
          }
        });
        renderQueueDeck();
        renderQueueList();
        toast(`대기열 ${scanList.length}개 스캔 완료 (${r.totalFiles.toLocaleString()}장 확인) · 완료 항목 ${r.doneItems}개 · 남은 ${r.totalLeft.toLocaleString()}장`, 'good');
      };
    }
    if ($('#btnOutQClearQueues')) {
      $('#btnOutQClearQueues').onclick = async () => {
        if (runner.running) return;
        ensureQueuesState();
        const sum = computeMultiQueuesSummary();
        if (sum.totalQueues <= 1 && sum.allItems === 0) return;
        const ok = await ask(
          '등록된 대기열 목록 초기화',
          `등록된 대기열 ${sum.totalQueues}개 (총 ${sum.allItems.toLocaleString()}개 항목)를 모두 비우고 초기 상태로 되돌릴까요?`,
          { okText: '목록 초기화', destructive: true }
        );
        if (!ok) return;
        const fresh = createQueueSlot({
          name: '대기열 1',
          items: [],
          options: defaultQueueOptions({ ...(st.queue?.options || {}), progress: {} }),
        }, 0);
        st.queues = [fresh];
        st.activeQueueId = fresh.id;
        st.queue = fresh;
        checkedQueueIds.clear();
        selQueueId = null;
        syncQueueUI();
        scheduleSave();
        toast('등록된 대기열 목록을 초기화했어요');
      };
    }
    if ($('#outQUseGlobal')) {
      $('#outQUseGlobal').onchange = e => {
        opts().useGlobalBase = e.target.checked;
        $('#outQGlobalPrompts').classList.toggle('hidden', !e.target.checked);
        renderQueueList();
        renderQueueDetail();
        scheduleSave();
      };
    }
    if ($('#outQGlobalBase')) $('#outQGlobalBase').oninput = e => { opts().globalBase = e.target.value; renderQueueList(); renderQueueDetail(); scheduleSave(); };
    if ($('#outQGlobalNeg')) $('#outQGlobalNeg').oninput = e => { opts().globalBaseNegative = e.target.value; renderQueueList(); renderQueueDetail(); scheduleSave(); };
    if ($('#outQRunOrder')) {
      $('#outQRunOrder').onchange = e => {
        opts().runOrder = e.target.value;
        $('#outQTurnSize').classList.toggle('hidden', e.target.value !== 'turns');
        scheduleSave();
      };
    }
    if ($('#outQTurnSize')) $('#outQTurnSize').onchange = e => { opts().turnSize = parseInt(e.target.value, 10) || 5; scheduleSave(); };
    if ($('#outQSort')) {
      $('#outQSort').onchange = e => {
        if (runner.running) { toast('출력 실행 중에는 정렬을 바꿀 수 없어요', 'bad'); e.target.value = opts().charSort || ''; return; }
        const s = e.target.value;
        opts().charSort = s;
        if (s) {
          applyQueueSortMode(s);
          renderQueueList();
        }
        scheduleSave();
      };
    }
    if ($('#btnOutQDelSel')) {
      $('#btnOutQDelSel').onclick = async () => {
        if (runner.running || !checkedQueueIds.size) return;
        const n = checkedQueueIds.size;
        const ok = await ask('선택 항목 삭제', `체크한 대기열 항목 ${n}개를 삭제할까요?`, { okText: '삭제', destructive: true });
        if (!ok) return;
        st.queue.items = (st.queue.items || []).filter(it => !checkedQueueIds.has(it.id));
        checkedQueueIds.clear();
        selQueueId = st.queue.items[0]?.id || null;
        renderQueueDeck();
        renderQueueList();
        renderQueueDetail();
        scheduleSave();
        toast(`${n}개 항목을 삭제했어요`);
      };
    }
    if ($('#outQLoop')) $('#outQLoop').onchange = e => { opts().loop = e.target.checked; renderQueueDeck(); renderQueueList(); scheduleSave(); };
    if ($('#outQDefModel')) $('#outQDefModel').onchange = e => { opts().defaultModel = e.target.value; renderKeysUI(); syncQueueRefBar(); renderQueueList(); renderQueueDetail(); scheduleSave(); };
    if ($('#outQDefRes')) $('#outQDefRes').onchange = e => { opts().defaultResolution = e.target.value; renderKeysUI(); scheduleSave(); };
    if ($('#outQDefSteps')) $('#outQDefSteps').oninput = e => { opts().defaultSteps = parseInt(e.target.value, 10) || 28; renderKeysUI(); scheduleSave(); };
    if ($('#outQDefGuidance')) $('#outQDefGuidance').oninput = e => { opts().defaultGuidance = parseFloat(e.target.value) || 5.0; scheduleSave(); };
    if ($('#outQDefSampler')) $('#outQDefSampler').onchange = e => { opts().defaultSampler = e.target.value; scheduleSave(); };
    if ($('#outQUseAutoRef')) {
      $('#outQUseAutoRef').onchange = e => {
        opts().useAutoReferences = e.target.checked;
        syncQueueRefBar();
        scheduleSave();
      };
    }
    if ($('#btnOutQAddRef')) {
      $('#btnOutQAddRef').onclick = async () => {
        const o = opts();
        if (!Array.isArray(o.references)) o.references = [];
        NAI_REFS.normalizeInPlace(o.references);
        const added = await NAI_REFS.pickInto(o.references, 16);
        if (added > 0) {
          syncQueueRefBar();
          scheduleSave();
          toast(`대기열 공통 레퍼런스 ${added}장을 추가했어요`, 'good');
        }
      };
    }
    if ($('#btnOutQClearRef')) {
      $('#btnOutQClearRef').onclick = () => {
        opts().references = [];
        syncQueueRefBar();
        scheduleSave();
      };
    }

    if ($('#btnOutQAdd')) {
      $('#btnOutQAdd').onclick = () => {
        ensureQueuesState();
        const item = {
          id: genId('q'),
          title: `대기열 ${st.queue.items.length + 1}`,
          basePrompt: st.auto.basePrompt || '',
          baseNegativePrompt: st.auto.baseNegativePrompt || '',
          characterPrompt: '',
          negativePrompt: '',
          count: 20,
        };
        st.queue.items.push(item);
        selQueueId = item.id;
        renderQueueDeck();
        renderQueueList();
        renderQueueDetail();
        scheduleSave();
      };
    }

    if ($('#btnOutQBulk')) {
      $('#btnOutQBulk').onclick = async () => {
        ensureQueuesState();
        if (!st.queue.items.length) return;
        const extraAsk = st.queues.length > 1
          ? `[${st.queue.name}] 대기열 ${st.queue.items.length}개 항목의 목표 생성 장수를 몇 장으로 맞출까요?`
          : `대기열 ${st.queue.items.length}개 항목의 목표 생성 장수를 모두 몇 장으로 맞출까요?`;
        const val = await ask('목표 장수 일괄 변경', extraAsk, { input: true, def: '30' });
        const n = parseInt(val, 10);
        if (!n || n < 1) return;
        st.queue.items.forEach(it => { it.count = Math.min(9999, n); });
        renderQueueDeck();
        renderQueueList();
        renderQueueDetail();
        scheduleSave();
        toast(`[${st.queue.name}] 전체 항목을 ${n}장으로 변경했어요`, 'good');
      };
    }

    if ($('#btnOutQScan')) {
      $('#btnOutQScan').onclick = async () => {
        ensureQueuesState();
        if (!st.queue.items.length) { toast('먼저 이 대기열에 항목을 넣어 주세요', 'bad'); return; }
        await flushSave();
        const r = await api('output_scan_queue_folder', (st.settings || {}).saveDir || null, st.queue.items, st.queue.id, st.queue.saveSubfolder || '');
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '폴더 스캔 실패', 'bad'); return; }
        st.queue.options.progress = r.progress || {};
        renderQueueDeck();
        renderQueueList();
        toast(`[${st.queue.name}] 스캔 완료 (${r.totalFiles.toLocaleString()}장 확인) · 완료 ${r.doneItems}개 · 남은 ${r.totalLeft}장`, 'good');
      };
    }

    if ($('#btnOutQImport')) {
      $('#btnOutQImport').onclick = async () => {
        if (runner.running) return;
        ensureQueuesState();
        const r = await api('output_import_json', true);
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '가져오기 실패', 'bad'); return; }
        const files = Array.isArray(r.files) ? r.files : [{ name: r.name, data: r.data }];
        let addedCnt = 0;
        let firstId = null;
        files.forEach(f => {
          const slots = extractQueueSlotsFromJson(f.data, f.name);
          slots.forEach(sl => {
            const mapped = (sl.items || []).map((it, ii) => ({ ...normalizeImportedQueueItem(it, ii), id: genId('q') }));
            if (mapped.length) {
              if (!firstId) firstId = mapped[0].id;
              st.queue.items.push(...mapped);
              addedCnt += mapped.length;
              if (!st.queue.options.globalBase && sl.options && sl.options.globalBase) {
                st.queue.options.globalBase = sl.options.globalBase;
                st.queue.options.useGlobalBase = !!sl.options.useGlobalBase;
              }
              if (!st.queue.options.globalBaseNegative && sl.options && sl.options.globalBaseNegative) {
                st.queue.options.globalBaseNegative = sl.options.globalBaseNegative;
              }
              if (!(st.queue.options.references || []).length && sl.options && Array.isArray(sl.options.references) && sl.options.references.length) {
                st.queue.options.references = NAI_REFS.normalizeList(sl.options.references);
              }
            }
          });
        });
        if (!addedCnt) {
          toast('유효한 NAI 오토세이버 대기열 JSON 파일이 아닙니다', 'bad');
          return;
        }
        applyQueueSortMode(st.queue.options.charSort);
        selQueueId = firstId || st.queue.items[0]?.id || null;
        syncQueueUI();
        scheduleSave();
        toast(`[${st.queue.name}]에 ${addedCnt.toLocaleString()}개 항목을 합쳤어요`, 'good');
      };
    }

    if ($('#btnOutQExport')) {
      $('#btnOutQExport').onclick = async () => {
        ensureQueuesState();
        if (!st.queue.items.length) { toast('내보낼 대기열 항목이 없어요', 'bad'); return; }
        const env = {
          app: 'NAI-Auto-Saver',
          queueSchemaVersion: 3,
          exportedAt: new Date().toISOString(),
          queue: {
            schemaVersion: 3,
            name: st.queue.name,
            saveSubfolder: st.queue.saveSubfolder || '',
            items: st.queue.items,
            options: st.queue.options,
          },
        };
        const defFname = `${sanitizeFile(st.queue.name || `nai-queue-${Date.now()}`, 'nai-queue')}.json`;
        const r = await api('output_export_json', env, defFname);
        if (r && r.ok) toast(`[${st.queue.name}] JSON 파일을 저장했어요`, 'good');
      };
    }

    if ($('#btnOutQClear')) {
      $('#btnOutQClear').onclick = async () => {
        ensureQueuesState();
        if (!st.queue.items.length) return;
        const ok = await ask('현재 대기열 항목 비우기', `[${st.queue.name}]의 ${st.queue.items.length}개 항목을 모두 비울까요?`, { okText: '비우기', destructive: true });
        if (!ok) return;
        st.queue.items = [];
        st.queue.options.progress = {};
        selQueueId = null;
        syncQueueUI();
        scheduleSave();
      };
    }

    if ($('#btnOutQRestart')) {
      $('#btnOutQRestart').onclick = async () => {
        ensureQueuesState();
        const enList = st.queues.filter(q => q.enabled !== false && (q.items || []).length > 0);
        const msg = enList.length > 1
          ? `체크된 대기열 ${enList.length}개의 진행 기록을 모두 초기화하고 처음부터 새로 뽑을까요?`
          : '기존 진행 기록을 초기화하고 1번째 항목부터 새로 뽑을까요?';
        const ok = await ask('처음부터 다시 생성', msg, { okText: '처음부터' });
        if (!ok) return;
        enList.forEach(q => { if (q.options) q.options.progress = {}; });
        renderQueueDeck();
        renderQueueList();
        await startQueueRun({ restart: true });
      };
    }

    if ($('#btnOutStartQueue')) {
      $('#btnOutStartQueue').onclick = async () => {
        await startQueueRun();
      };
    }
  }

  function importQueuePayload(d, fileName = '') {
    const slots = extractQueueSlotsFromJson(d, fileName);
    if (!slots.length) return false;
    const registered = registerQueueSlots(slots, { selectFirst: true });
    syncQueueUI();
    scheduleSave();
    const totItems = registered.reduce((acc, q) => acc + (q.items ? q.items.length : 0), 0);
    toast(
      registered.length > 1
        ? `대기열 ${registered.length}개 (${totItems.toLocaleString()}개 항목)를 등록했어요`
        : `[${registered[0].name}] (${totItems.toLocaleString()}개 항목)을 등록했어요`,
      'good'
    );
    return true;
  }

  // =====================================================================
  // [4] 폴더 i2i
  // =====================================================================
  function syncI2iUI() {
    const cfg = st.i2i = st.i2i || {};
    if ($('#outI2iFolder')) $('#outI2iFolder').value = cfg.folder || '';
    if ($('#outI2iModel') && cfg.model) $('#outI2iModel').value = cfg.model;
    if ($('#outI2iStrength')) $('#outI2iStrength').value = cfg.strength ?? 0.4;
    if ($('#outI2iNoise')) $('#outI2iNoise').value = cfg.noise ?? 0;
    if ($('#outI2iPer')) $('#outI2iPer').value = cfg.perImage ?? 1;
    if ($('#outI2iPromptSrc')) $('#outI2iPromptSrc').value = cfg.promptSource || 'image';
    const setSrc = cfg.settingsSource || 'image';
    if ($('#outI2iSetSrc')) $('#outI2iSetSrc').value = setSrc;
    if ($('#outI2iCustomBox')) $('#outI2iCustomBox').classList.toggle('hidden', setSrc !== 'custom');
    if ($('#outI2iSteps')) $('#outI2iSteps').value = cfg.customSteps ?? 28;
    if ($('#outI2iGuidance')) $('#outI2iGuidance').value = cfg.customGuidance ?? 5.0;
    if ($('#outI2iSeedSrc')) $('#outI2iSeedSrc').value = cfg.seedSource || 'new';
    if ($('#outI2iSuffix')) $('#outI2iSuffix').value = cfg.suffix ?? '_i2i';
    if ($('#outI2iSkip')) $('#outI2iSkip').checked = cfg.skipDone !== false;

    $$('#outI2iBaseMode button').forEach(b => b.classList.toggle('active', b.dataset.m === (cfg.baseMode || 'keep')));
    $$('#outI2iNegMode button').forEach(b => b.classList.toggle('active', b.dataset.m === (cfg.negMode || 'keep')));
    if ($('#outI2iAddBase')) $('#outI2iAddBase').value = cfg.addBase || '';
    if ($('#outI2iAddNeg')) $('#outI2iAddNeg').value = cfg.addNegative || '';
    if ($('#outI2iRemoveTags')) $('#outI2iRemoveTags').value = cfg.removeTags || '';

    const qNames = Array.isArray(cfg.promptQueueNames) && cfg.promptQueueNames.length
      ? cfg.promptQueueNames
      : (cfg.promptQueueName ? [cfg.promptQueueName] : []);
    const qCnt = Object.keys(cfg.promptQueueMap || {}).length;
    if ($('#outI2iQueueNote')) {
      if (qNames.length > 1) {
        $('#outI2iQueueNote').value = `${qNames.length}개 대기열 (${qNames[0]} 외 ${qNames.length - 1}개 · ${qCnt}개 항목 매칭)`;
        $('#outI2iQueueNote').title = qNames.join('\n');
      } else if (qNames.length === 1) {
        $('#outI2iQueueNote').value = `${qNames[0]} (${qCnt}개 항목 매칭 활성화)`;
        $('#outI2iQueueNote').title = qNames[0];
      } else {
        $('#outI2iQueueNote').value = '안 씀 · 그림에 든 프롬프트 사용';
        $('#outI2iQueueNote').title = '';
      }
    }
    if ($('#btnOutI2iClearQueue')) $('#btnOutI2iClearQueue').classList.toggle('hidden', qCnt === 0 && !qNames.length);
    syncI2iRefBar();
    renderI2iList();
  }

  function syncI2iRefBar() {
    const cfg = st.i2i = st.i2i || {};
    if (!Array.isArray(cfg.references)) cfg.references = [];
    NAI_REFS.normalizeInPlace(cfg.references);
    if ($('#outI2iUseAutoRef')) $('#outI2iUseAutoRef').checked = !!cfg.useAutoReferences;
    NAI_REFS.renderList($('#outI2iRefList'), cfg.references, () => scheduleSave(), {
      clearBtn: $('#btnOutI2iClearRef'),
      getModel: () => cfg.model || ($('#outI2iModel') && $('#outI2iModel').value) || 'nai-diffusion-5-full',
      inheritedText: cfg.useAutoReferences ? autoSharedRefHint(true) : '',
      emptyText: '폴더 i2i에 공통 적용할 레퍼런스 이미지가 없습니다. (대기열 연동 시 각 항목의 레퍼런스도 자동 매칭돼요)',
    });
  }

  function renderI2iList() {
    const box = $('#outI2iList');
    if (!box) return;
    const pqMap = (st.i2i && st.i2i.promptQueueMap) || {};
    const doneCnt = i2iEntries.filter(e => e.done).length;
    if ($('#outI2iCountLbl')) {
      if (!i2iEntries.length) {
        $('#outI2iCountLbl').textContent = '';
      } else {
        const skip = !st || !st.i2i || st.i2i.skipDone !== false;
        const perIm = Math.max(1, parseInt((st && st.i2i && st.i2i.perImage) || 1, 10) || 1);
        const remSrc = skip ? Math.max(0, i2iEntries.length - doneCnt) : i2iEntries.length;
        const remTot = remSrc * perIm;
        const etaStr = remTot > 0 ? ` · 예상 약 ${estimatePreRunEta(remTot, st?.i2i?.model).etaTxt}` : '';
        $('#outI2iCountLbl').textContent = `(${i2iEntries.length}장 · 완료 ${doneCnt}장${perIm > 1 ? ` · 총 ${remTot}장 생성` : ''}${etaStr})`;
      }
    }
    if (!i2iEntries.length) {
      box.innerHTML = '<div class="tiny" style="padding:14px;text-align:center;">[폴더 고르기]로 원본 그림 폴더를 선택하면 그림별 NAI 메타데이터와 대기열 매칭 상태가 표시됩니다.</div>';
      return;
    }
    box.innerHTML = i2iEntries.slice(0, 300).map(e => {
      const matched = !!pqMap[e.scanKey];
      const badges = [];
      if (matched) badges.push('<span class="out-tag-pill good">대기열 프롬프트</span>');
      else if (e.hasMeta) badges.push('<span class="out-tag-pill">NAI 메타</span>');
      else badges.push('<span class="out-tag-pill warn">메타 없음</span>');
      if (e.anlasWarn) badges.push('<span class="out-tag-pill warn">Anlas 주의</span>');
      if (e.done) badges.push('<span class="out-tag-pill good">✓ 완료</span>');
      return `
        <div class="out-i2i-row ${e.done ? 'done' : ''}">
          <span style="font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(e.name)}</span>
          <span class="tiny">${e.width}×${e.height} · 캐릭터 ${e.charCount}명</span>
          <div class="row" style="gap:4px;">${badges.join('')}</div>
        </div>`;
    }).join('');
  }

  function saveI2iModelMem() {
    const cfg = st.i2i;
    cfg.byModel = cfg.byModel || {};
    cfg.byModel[cfg.model || 'default'] = {
      baseMode: cfg.baseMode,
      negMode: cfg.negMode,
      addBase: cfg.addBase,
      addNegative: cfg.addNegative,
      removeTags: cfg.removeTags,
    };
    scheduleSave();
  }

  function bindI2iPane() {
    if ($('#btnOutI2iPick')) {
      $('#btnOutI2iPick').onclick = async () => {
        const r = await api('output_scan_i2i_folder', null);
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '폴더 읽기 실패', 'bad'); return; }
        st.i2i.folder = r.folder;
        i2iEntries = r.entries || [];
        syncI2iUI();
        toast(`${i2iEntries.length}장 그림 정보를 읽었어요`, 'good');
      };
    }

    function mergeQueueSlotsIntoI2iMap(slots) {
      const map = { ...(st.i2i.promptQueueMap || {}) };
      const names = [...(Array.isArray(st.i2i.promptQueueNames) && st.i2i.promptQueueNames.length
        ? st.i2i.promptQueueNames
        : (st.i2i.promptQueueName ? [st.i2i.promptQueueName] : []))];
      let addedSlots = 0;
      (slots || []).forEach(sl => {
        if (!sl || !Array.isArray(sl.items) || !sl.items.length) return;
        const opts = sl.options || {};
        sl.items.forEach(it => {
          const key = normScanKey(it.title || '');
          if (!key) return;
          const pos = String(it.characterPrompt || '').split(/\s*(?:;;|；；)\s*/);
          const neg = String(it.negativePrompt || '').split(/\s*(?:;;|；；)\s*/);
          const chars = pos.map((p, idx) => ({ prompt: p.trim(), negative: (neg[idx] || '').trim() })).filter(c => c.prompt || c.negative);
          const itemRefs = (Array.isArray(it.references) && it.references.length)
            ? NAI_REFS.normalizeList(it.references)
            : NAI_REFS.normalizeList(opts.references);
          map[key] = {
            title: it.title,
            base: (opts.useGlobalBase && (opts.globalBase || '').trim()) ? opts.globalBase.trim() : (it.basePrompt || ''),
            negative: (opts.useGlobalBase && (opts.globalBaseNegative || '').trim()) ? opts.globalBaseNegative.trim() : (it.baseNegativePrompt || ''),
            characters: chars,
            ...(itemRefs.length ? { references: itemRefs } : {}),
          };
        });
        const nm = String(sl.name || '대기열').trim();
        if (nm && !names.includes(nm)) names.push(nm);
        addedSlots++;
      });
      if (!addedSlots) return 0;
      st.i2i.promptQueueNames = names;
      st.i2i.promptQueueName = names.length > 1 ? `${names[0]} 외 ${names.length - 1}개` : (names[0] || '');
      st.i2i.promptQueueMap = map;
      syncI2iUI();
      scheduleSave();
      return addedSlots;
    }

    if ($('#btnOutI2iPickQueue')) {
      $('#btnOutI2iPickQueue').onclick = async () => {
        const r = await api('output_import_json', true);
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '파일 읽기 실패', 'bad'); return; }
        const files = Array.isArray(r.files) ? r.files : [{ name: r.name, data: r.data }];
        const slots = [];
        files.forEach(f => slots.push(...extractQueueSlotsFromJson(f.data, f.name)));
        const added = mergeQueueSlotsIntoI2iMap(slots);
        if (!added) { toast('유효한 대기열 JSON 파일이 아닙니다', 'bad'); return; }
        const map = st.i2i.promptQueueMap || {};
        const hitCnt = i2iEntries.filter(e => map[e.scanKey]).length;
        toast(`대기열 ${added}개 누적 등록 완료 (총 ${Object.keys(map).length}개 항목 · ${hitCnt}장 매칭)`, 'good');
      };
    }

    if ($('#btnOutI2iFromRegQueues')) {
      $('#btnOutI2iFromRegQueues').onclick = () => {
        ensureQueuesState();
        const checked = st.queues.filter(q => q.enabled !== false && (q.items || []).length > 0);
        const targets = checked.length ? checked : st.queues.filter(q => (q.items || []).length > 0);
        if (!targets.length) {
          toast('대기열 탭에 등록된 항목이 없어요. [+ 대기열 파일]로 JSON을 골라 주세요', 'bad');
          return;
        }
        const added = mergeQueueSlotsIntoI2iMap(targets);
        const map = st.i2i.promptQueueMap || {};
        const hitCnt = i2iEntries.filter(e => map[e.scanKey]).length;
        toast(`등록된 대기열 ${added}개 연동 완료 (총 ${Object.keys(map).length}개 항목 · ${hitCnt}장 매칭)`, 'good');
      };
    }

    if ($('#btnOutI2iClearQueue')) {
      $('#btnOutI2iClearQueue').onclick = () => {
        st.i2i.promptQueueName = '';
        st.i2i.promptQueueNames = [];
        st.i2i.promptQueueMap = {};
        syncI2iUI();
        scheduleSave();
      };
    }

    if ($('#outI2iModel')) {
      $('#outI2iModel').onchange = e => {
        saveI2iModelMem();
        const nextM = e.target.value;
        st.i2i.model = nextM;
        const mem = (st.i2i.byModel || {})[nextM];
        if (mem) {
          Object.assign(st.i2i, mem);
        } else {
          Object.assign(st.i2i, { baseMode: 'keep', negMode: 'keep', addBase: '', addNegative: '', removeTags: '' });
        }
        syncI2iUI();
        scheduleSave();
      };
    }

    if ($('#outI2iStrength')) $('#outI2iStrength').oninput = e => { st.i2i.strength = parseFloat(e.target.value) || 0.4; scheduleSave(); };
    if ($('#outI2iNoise')) $('#outI2iNoise').oninput = e => { st.i2i.noise = parseFloat(e.target.value) || 0; scheduleSave(); };
    if ($('#outI2iPer')) $('#outI2iPer').oninput = e => { st.i2i.perImage = Math.max(1, parseInt(e.target.value, 10) || 1); renderI2iList(); scheduleSave(); };
    if ($('#outI2iPromptSrc')) $('#outI2iPromptSrc').onchange = e => { st.i2i.promptSource = e.target.value; scheduleSave(); };
    if ($('#outI2iSetSrc')) {
      $('#outI2iSetSrc').onchange = e => {
        st.i2i.settingsSource = e.target.value;
        if ($('#outI2iCustomBox')) $('#outI2iCustomBox').classList.toggle('hidden', e.target.value !== 'custom');
        scheduleSave();
      };
    }
    if ($('#outI2iSteps')) $('#outI2iSteps').oninput = e => { st.i2i.customSteps = Math.max(1, Math.min(50, parseInt(e.target.value, 10) || 28)); scheduleSave(); };
    if ($('#outI2iGuidance')) $('#outI2iGuidance').oninput = e => { st.i2i.customGuidance = parseFloat(e.target.value) ?? 5.0; scheduleSave(); };
    if ($('#outI2iSeedSrc')) $('#outI2iSeedSrc').onchange = e => { st.i2i.seedSource = e.target.value; scheduleSave(); };
    if ($('#outI2iSuffix')) $('#outI2iSuffix').oninput = e => { st.i2i.suffix = e.target.value; scheduleSave(); };
    if ($('#outI2iSkip')) $('#outI2iSkip').onchange = e => { st.i2i.skipDone = e.target.checked; renderI2iList(); scheduleSave(); };

    $$('#outI2iBaseMode button').forEach(b => {
      b.onclick = () => { st.i2i.baseMode = b.dataset.m; syncI2iUI(); saveI2iModelMem(); };
    });
    $$('#outI2iNegMode button').forEach(b => {
      b.onclick = () => { st.i2i.negMode = b.dataset.m; syncI2iUI(); saveI2iModelMem(); };
    });
    if ($('#outI2iAddBase')) $('#outI2iAddBase').oninput = e => { st.i2i.addBase = e.target.value; saveI2iModelMem(); };
    if ($('#outI2iAddNeg')) $('#outI2iAddNeg').oninput = e => { st.i2i.addNegative = e.target.value; saveI2iModelMem(); };
    if ($('#outI2iRemoveTags')) $('#outI2iRemoveTags').oninput = e => { st.i2i.removeTags = e.target.value; saveI2iModelMem(); };
    if ($('#outI2iUseAutoRef')) {
      $('#outI2iUseAutoRef').onchange = e => {
        st.i2i.useAutoReferences = e.target.checked;
        syncI2iRefBar();
        scheduleSave();
      };
    }
    if ($('#btnOutI2iAddRef')) {
      $('#btnOutI2iAddRef').onclick = async () => {
        if (!Array.isArray(st.i2i.references)) st.i2i.references = [];
        NAI_REFS.normalizeInPlace(st.i2i.references);
        const added = await NAI_REFS.pickInto(st.i2i.references, 16);
        if (added > 0) {
          syncI2iRefBar();
          scheduleSave();
          toast(`폴더 i2i 레퍼런스 ${added}장을 추가했어요`, 'good');
        }
      };
    }
    if ($('#btnOutI2iClearRef')) {
      $('#btnOutI2iClearRef').onclick = () => {
        st.i2i.references = [];
        syncI2iRefBar();
        scheduleSave();
      };
    }

    if ($('#btnOutI2iClearDone')) {
      $('#btnOutI2iClearDone').onclick = async () => {
        if (runner.running) return;
        const r = await api('output_clear_i2i_done', st.i2i.folder || null);
        if (r && r.doneMap !== undefined) st.i2i.doneMap = r.doneMap;
        if (r && r.entries) i2iEntries = r.entries;
        renderI2iList();
        toast('폴더 i2i 완료 기록을 초기화했어요');
      };
    }

    if ($('#btnOutStartI2i')) {
      $('#btnOutStartI2i').onclick = async () => {
        const anlasCnt = i2iEntries.filter(e => e.anlasWarn && !(st.i2i.skipDone && e.done)).length;
        if (anlasCnt > 0) {
          const ok = await ask('Anlas 소모 가능성 확인', `해상도(1024² 초과) 또는 스텝(28 초과)으로 Anlas가 소모될 수 있는 그림이 ${anlasCnt}장 포함되어 있습니다. 계속 진행할까요?`, { okText: 'i2i 시작' });
          if (!ok) return;
        }
        await flushSave();
        liveEtaTracker = { startedAt: 0, tsList: [] };
        const r = await api('output_start', 'i2i');
        if (!r || !r.ok) {
          toast((r && r.why) || '폴더 i2i 시작 실패', 'bad');
          if (r && r.why && r.why.includes('API 키')) openKeysModal();
          return;
        }
        playOutputSound('start');
        toast(`${r.workers}개 API 키로 폴더 i2i ${r.total}장 병렬 처리를 시작했어요!`, 'good');
      };
    }
  }

  // =====================================================================
  // [5] 기록 재생성 (History Regen)
  // =====================================================================
  function syncRegenUI() {
    const rg = st.regen = st.regen || { labels: ['pick'], chars: [] };
    const lbls = rg.labels || ['pick'];
    $$('#outRegenLabels [data-rg-lbl]').forEach(btn => {
      btn.classList.toggle('selected', lbls.includes(btn.dataset.rgLbl));
    });
    if ($('#outRegenLayout')) $('#outRegenLayout').value = rg.layout || 'cull';
    if ($('#outRegenVariety')) $('#outRegenVariety').checked = rg.variety === true || rg.variety === 'on';
    if ($('#outRegenSkip')) $('#outRegenSkip').checked = rg.skipDone !== false;
    if ($('#outRegenFolder')) $('#outRegenFolder').value = rg.folder || '';
    if ($('#btnOutRegenClearDir')) $('#btnOutRegenClearDir').classList.toggle('hidden', !rg.folder);
    syncRegenRefBar();
  }

  function getRegenEffectiveModel() {
    const items = (regenData && Array.isArray(regenData.items)) ? regenData.items : [];
    for (const it of items) {
      if (it && (!it.missing || !it.missing.length) && it.resolvedModel) {
        return it.resolvedModel;
      }
    }
    const mm = (st && st.regen && st.regen.modelMap) || {};
    for (const v of Object.values(mm)) {
      if (v && v !== 'auto') return v;
    }
    return (st && st.auto && st.auto.model) || 'nai-diffusion-5-full';
  }

  function syncRegenRefBar() {
    const rg = st.regen = st.regen || { labels: ['pick'], chars: [] };
    if (!Array.isArray(rg.references)) rg.references = [];
    NAI_REFS.normalizeInPlace(rg.references);
    if ($('#outRegenUseAutoRef')) $('#outRegenUseAutoRef').checked = !!rg.useAutoReferences;
    NAI_REFS.renderList($('#outRegenRefList'), rg.references, () => scheduleSave(), {
      clearBtn: $('#btnOutRegenClearRef'),
      getModel: getRegenEffectiveModel,
      inheritedText: rg.useAutoReferences ? autoSharedRefHint(true) : '',
      emptyText: '지정된 레퍼런스 없음 (비워 두면 원본 시드·태그 그대로 재생성하고, 추가하면 해당 레퍼런스를 덧입혀 재생성합니다)',
    });
  }

  async function reloadRegenRecords() {
    const rg = st.regen;
    const r = await api('output_query_regen', rg.labels, rg.chars, rg.modelMap);
    if (!r || !r.ok) { toast('기록을 불러오지 못했어요', 'bad'); return; }
    regenData = r;

    // 캐릭터 필터 칩 렌더링
    const chEntries = Object.entries(r.charSummary || {});
    if ($('#outRegenCharChips')) {
      if (!chEntries.length) {
        $('#outRegenCharChips').innerHTML = '<span class="tiny">왼쪽 사이드바에 소스 폴더를 먼저 추가해 주세요.</span>';
      } else {
        $('#outRegenCharChips').innerHTML = chEntries.map(([ch, counts]) => {
          const n = (rg.labels || ['pick']).reduce((acc, l) => acc + (counts[l] || 0), 0);
          const on = (rg.chars || []).includes(ch);
          return `<button type="button" class="out-chip ${on ? 'selected' : ''}" data-rg-ch="${escAttr(ch)}">${esc(ch)}<span class="cnt">${n}</span></button>`;
        }).join('');
        $('#outRegenCharChips').querySelectorAll('[data-rg-ch]').forEach(b => {
          b.onclick = () => {
            const ch = b.dataset.rgCh;
            const set = new Set(rg.chars || []);
            if (set.has(ch)) set.delete(ch); else set.add(ch);
            rg.chars = [...set];
            scheduleSave();
            reloadRegenRecords();
          };
        });
      }
    }

    // 모델 매핑 렌더링
    const mEntries = Object.entries(r.modelSummary || {});
    if ($('#outRegenModelsWrap') && $('#outRegenModelRows')) {
      $('#outRegenModelsWrap').classList.toggle('hidden', !mEntries.length);
      const mOpts = `<option value="auto">자동 추론</option>` + models.map(m => `<option value="${escAttr(m.id)}">${esc(m.label)}</option>`).join('');
      $('#outRegenModelRows').innerHTML = mEntries.map(([src, cnt]) => `
        <div class="row-between">
          <span class="tiny"><strong>${esc(src)}</strong> (${cnt}장)</span>
          <select class="rg-mod-sel" data-src="${escAttr(src)}" style="width:210px;">${mOpts}</select>
        </div>`).join('');
      $('#outRegenModelRows').querySelectorAll('.rg-mod-sel').forEach(sel => {
        sel.value = (rg.modelMap && rg.modelMap[sel.dataset.src]) || 'auto';
        sel.onchange = e => {
          rg.modelMap = rg.modelMap || {};
          rg.modelMap[sel.dataset.src] = e.target.value;
          scheduleSave();
          reloadRegenRecords();
        };
      });
    }

    syncRegenRefBar();
    renderRegenList();
  }

  function renderRegenList() {
    const items = regenData.items || [];
    const box = $('#outRegenList');
    if (!box) return;
    const missCnt = items.filter(x => x.missing && x.missing.length).length;
    const i2iCnt = items.filter(x => x.isI2i).length;
    const doneCnt = items.filter(x => x.done).length;

    if ($('#outRegenCountLbl')) {
      if (!items.length) {
        $('#outRegenCountLbl').textContent = '';
      } else {
        const skip = !st || !st.regen || st.regen.skipDone !== false;
        const validRem = items.filter(x => !(x.missing && x.missing.length) && !(skip && x.done)).length;
        const etaStr = validRem > 0 ? ` · 예상 약 ${estimatePreRunEta(validRem).etaTxt}` : '';
        $('#outRegenCountLbl').textContent = `(${items.length}장 · 완료 ${doneCnt}장${etaStr})`;
      }
    }
    if ($('#outRegenWarn')) {
      const warns = [];
      if (missCnt) warns.push(`빠진 메타데이터가 있는 ${missCnt}장은 자동으로 건너뜁니다.`);
      if (i2iCnt) warns.push(`i2i/인페인트로 생성된 ${i2iCnt}장은 시드만으로 원본과 완전히 같지 않을 수 있습니다.`);
      $('#outRegenWarn').textContent = warns.join(' · ');
    }

    if (!items.length) {
      box.innerHTML = '<div class="tiny" style="padding:14px;text-align:center;">조건에 맞는 기록이 없습니다. 상단 [목록 불러오기]를 눌러 주세요.</div>';
      return;
    }

    box.innerHTML = items.slice(0, 250).map(it => {
      const m = it.meta || {};
      const sub = (it.missing && it.missing.length)
        ? `빠진 값: ${it.missing.join(', ')}`
        : `${it.char} · ${it.resolvedModel || m.model || '?'} · 시드 ${m.seed} · ${m.width}×${m.height}`;
      const verd = it.done && it.done.verdict;
      const vCls = verd ? (verd.key === 'same' ? 'good' : (verd.key === 'close' ? '' : 'warn')) : '';
      const newPath = (it.done && it.done.savedPath) || '';
      return `
        <div class="out-i2i-row ${it.done ? 'done' : ''}" data-orig-path="${escAttr(it.path)}" data-new-path="${escAttr(newPath)}" style="cursor:pointer;" title="클릭: 셀렉에서 보기 · 우클릭: 찐빠보정으로 열기">
          <div class="out-i2i-thumbs">
            ${it.thumb ? `<img src="${escAttr(it.thumb)}" loading="lazy" alt="원본" title="원본 그림">` : ''}
            ${it.newThumb ? `<img src="${escAttr(it.newThumb)}" loading="lazy" alt="재생성" title="시드 재생성 결과">` : ''}
          </div>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(it.name)}</div>
            <div class="tiny" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(sub)}</div>
          </div>
          <div class="row" style="gap:4px;">
            ${it.isI2i ? '<span class="out-tag-pill warn">i2i</span>' : ''}
            ${it.anlas ? '<span class="out-tag-pill warn">Anlas</span>' : ''}
            ${verd ? `<span class="out-tag-pill ${vCls}">${esc(verd.text)}</span>` : ''}
            ${(it.missing && it.missing.length) ? '<span class="out-tag-pill bad">제외</span>' : (it.done ? '<span class="out-tag-pill good">✓ 완료</span>' : '')}
          </div>
        </div>`;
    }).join('');

    box.querySelectorAll('.out-i2i-row[data-orig-path]').forEach(row => {
      const targetP = row.dataset.newPath || row.dataset.origPath;
      row.onclick = () => {
        APP.curPath = targetP;
        switchTab('cull');
      };
      row.oncontextmenu = e => {
        e.preventDefault();
        if (window.jumpToNai) window.jumpToNai(targetP);
      };
    });
  }

  function bindRegenPane() {
    $$('#outRegenLabels [data-rg-lbl]').forEach(btn => {
      btn.onclick = () => {
        const lbl = btn.dataset.rgLbl;
        const set = new Set(st.regen.labels || ['pick']);
        if (set.has(lbl)) {
          if (set.size > 1) set.delete(lbl);
        } else {
          set.add(lbl);
        }
        st.regen.labels = [...set];
        syncRegenUI();
        scheduleSave();
        reloadRegenRecords();
      };
    });
    if ($('#outRegenLayout')) $('#outRegenLayout').onchange = e => { st.regen.layout = e.target.value; scheduleSave(); };
    if ($('#outRegenVariety')) $('#outRegenVariety').onchange = e => { st.regen.variety = e.target.checked ? 'on' : ''; scheduleSave(); };
    if ($('#outRegenSkip')) $('#outRegenSkip').onchange = e => { st.regen.skipDone = e.target.checked; renderRegenList(); scheduleSave(); };
    if ($('#btnOutRegenPickDir')) {
      $('#btnOutRegenPickDir').onclick = async () => {
        const dir = await api('output_pick_dir');
        if (!dir) return;
        st.regen.folder = dir;
        syncRegenUI();
        scheduleSave();
      };
    }
    if ($('#btnOutRegenClearDir')) {
      $('#btnOutRegenClearDir').onclick = () => {
        st.regen.folder = '';
        syncRegenUI();
        scheduleSave();
      };
    }
    if ($('#outRegenUseAutoRef')) {
      $('#outRegenUseAutoRef').onchange = e => {
        st.regen.useAutoReferences = e.target.checked;
        syncRegenRefBar();
        scheduleSave();
      };
    }
    if ($('#btnOutRegenAddRef')) {
      $('#btnOutRegenAddRef').onclick = async () => {
        if (!Array.isArray(st.regen.references)) st.regen.references = [];
        NAI_REFS.normalizeInPlace(st.regen.references);
        const added = await NAI_REFS.pickInto(st.regen.references, 16);
        if (added > 0) {
          syncRegenRefBar();
          scheduleSave();
          toast(`기록 재생성 레퍼런스 ${added}장을 추가했어요`, 'good');
        }
      };
    }
    if ($('#btnOutRegenClearRef')) {
      $('#btnOutRegenClearRef').onclick = () => {
        st.regen.references = [];
        syncRegenRefBar();
        scheduleSave();
      };
    }

    if ($('#btnOutRegenLoad')) $('#btnOutRegenLoad').onclick = () => { regenLoadedOnce = true; reloadRegenRecords(); };

    if ($('#btnOutRegenDry')) {
      $('#btnOutRegenDry').onclick = async () => {
        const pre = $('#outRegenDryPre');
        if (!pre.classList.contains('hidden')) { pre.classList.add('hidden'); return; }
        const first = (regenData.items || []).find(x => !x.missing || !x.missing.length);
        if (!first) { toast('먼저 [목록 불러오기]로 유효한 기록을 불러와 주세요', 'bad'); return; }
        const useVar = st.regen.variety === true || st.regen.variety === 'on';
        const effRefs = NAI_REFS.activeCount(st.regen.references) > 0
          ? st.regen.references
          : (st.regen.useAutoReferences ? (st.auto && st.auto.references) || [] : []);
        const r = await api('output_preview_regen', first.path, useVar, st.regen.modelMap, effRefs);
        if (!r || !r.ok) { toast((r && r.why) || '미리보기 생성 실패', 'bad'); return; }
        pre.textContent = `// 첫 번째 대상 (${first.name}) 실제 NAI API 전송 페이로드 (0 Anlas)\n` + JSON.stringify(r.payload, null, 2);
        pre.classList.remove('hidden');
      };
    }

    const startRegen = async (limit = 0) => {
      await flushSave();
      liveEtaTracker = { startedAt: 0, tsList: [] };
      const r = await api('output_start', 'regen', { limit });
      if (!r || !r.ok) {
        toast((r && r.why) || '기록 재생성 시작 실패', 'bad');
        if (r && r.why && r.why.includes('API 키')) openKeysModal();
        return;
      }
      playOutputSound('start');
      toast(`${r.workers}개 API 키로 기록 ${r.total}장 시드 고정 재생성을 시작했어요!`, 'good');
    };

    if ($('#btnOutRegenTry3')) $('#btnOutRegenTry3').onclick = () => startRegen(3);
    if ($('#btnOutStartRegen')) $('#btnOutStartRegen').onclick = () => startRegen(0);

    if ($('#btnOutRegenClearDone')) {
      $('#btnOutRegenClearDone').onclick = async () => {
        await api('output_clear_regen_done');
        st.regen.doneMap = {};
        await reloadRegenRecords();
        toast('기록 재생성 완료 표시를 초기화했어요');
      };
    }
  }

  // =====================================================================
  // [6] 프롬프트 메모 (휴지통 복원 + 바로생성/대기열/조합 적용)
  // =====================================================================
  function createMemoFromValues(name, vals = {}) {
    const now = Date.now();
    return {
      id: genId('memo'),
      name: String(name || '새 메모').trim().slice(0, 80) || '새 메모',
      values: {
        basePrompt: vals.basePrompt || '',
        baseNegativePrompt: vals.baseNegativePrompt || '',
        characterPrompt: vals.characterPrompt || '',
        characterNegativePrompt: vals.characterNegativePrompt || '',
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  function renderMemoPane() {
    const memos = (st.memos && st.memos.items) || [];
    const trash = (st.memoTrash && st.memoTrash.items) || [];
    if ($('#outMemoTrashCnt')) $('#outMemoTrashCnt').textContent = String(trash.length);
    if ($('#btnOutMemoTrashToggle')) $('#btnOutMemoTrashToggle').classList.toggle('btn-toggled', memoView === 'trash');

    const listBox = $('#outMemoList');
    const detBox = $('#outMemoDetail');
    if (!listBox || !detBox) return;

    const q = memoQuery.trim().toLowerCase();
    const filtered = q
      ? memos.filter(m => m.name.toLowerCase().includes(q) || Object.values(m.values || {}).some(v => String(v).toLowerCase().includes(q)))
      : memos;

    if (!filtered.length) {
      listBox.innerHTML = '<div class="tiny" style="padding:18px;text-align:center;">저장된 메모가 없습니다. [+ 새 메모]로 자주 쓰는 화풍·캐릭터 태그를 보관해 보세요.</div>';
    } else {
      if (!selMemoId || !memos.some(m => m.id === selMemoId)) selMemoId = filtered[0].id;
      listBox.innerHTML = filtered.map(m => {
        const sub = Object.values(m.values || {}).filter(Boolean).join(' · ').slice(0, 48) || '(비어 있음)';
        return `
          <button type="button" class="out-q-row ${m.id === selMemoId && memoView === 'edit' ? 'active' : ''}" data-mid="${escAttr(m.id)}">
            <div class="out-q-row-top"><span class="out-q-title">${esc(m.name)}</span></div>
            <div class="out-q-sub">${esc(sub)}</div>
          </button>`;
      }).join('');
      listBox.querySelectorAll('.out-q-row').forEach(b => {
        b.onclick = () => {
          memoView = 'edit';
          selMemoId = b.dataset.mid;
          renderMemoPane();
        };
      });
    }

    if (memoView === 'trash') {
      detBox.innerHTML = `
        <div class="out-card">
          <div class="out-card-h"><span>최근 삭제된 메모 (30일 보관)</span></div>
          ${!trash.length ? '<div class="tiny">휴지통이 비어 있습니다.</div>' : trash.map(t => `
            <div class="out-i2i-row" style="margin-bottom:5px;">
              <div style="flex:1;min-width:0;">
                <div style="font-weight:600;">${esc(t.item?.name || '메모')}</div>
                <div class="tiny">${esc(Object.values(t.item?.values || {}).filter(Boolean).join(' · ').slice(0, 70))}</div>
              </div>
              <button type="button" class="btn btn-sm tm-res" data-tid="${escAttr(t.trashId)}">복원</button>
              <button type="button" class="btn btn-bad btn-sm tm-del" data-tid="${escAttr(t.trashId)}">영구삭제</button>
            </div>`).join('')}
        </div>`;
      detBox.querySelectorAll('.tm-res').forEach(b => {
        b.onclick = () => {
          const idx = trash.findIndex(x => x.trashId === b.dataset.tid);
          if (idx < 0) return;
          const [entry] = trash.splice(idx, 1);
          st.memos.items.unshift(entry.item);
          selMemoId = entry.item.id;
          memoView = 'edit';
          renderMemoPane();
          scheduleSave();
          toast('메모를 복원했어요', 'good');
        };
      });
      detBox.querySelectorAll('.tm-del').forEach(b => {
        b.onclick = () => {
          st.memoTrash.items = trash.filter(x => x.trashId !== b.dataset.tid);
          renderMemoPane();
          scheduleSave();
        };
      });
      return;
    }

    const cur = memos.find(m => m.id === selMemoId);
    if (!cur) {
      detBox.innerHTML = '<div class="tiny" style="padding:20px;">왼쪽에서 메모를 선택하거나 [+ 새 메모]를 눌러 주세요.</div>';
      return;
    }
    cur.values = cur.values || {};

    detBox.innerHTML = `
      <div class="out-card">
        <div class="out-card-h">
          <div class="row" style="gap:8px;flex-wrap:wrap;min-width:0;">
            <span>프롬프트 메모 편집 (입력 즉시 자동 저장)</span>
            <span class="nai-tok-sum ok" id="mmTokSum"></span>
          </div>
          <div class="row" style="gap:5px;flex-shrink:0;">
            <button type="button" class="btn btn-sm" id="btnMmToAuto">바로 생성에 넣기</button>
            <button type="button" class="btn btn-sm" id="btnMmToCombo">조합 공통 베이스로</button>
            <button type="button" class="btn btn-primary btn-sm" id="btnMmToQueue">+ 대기열에 추가</button>
            <button type="button" class="btn btn-bad btn-sm" id="btnMmDel">삭제</button>
          </div>
        </div>
        <div class="out-field">
          <label>메모 이름</label>
          <input type="text" id="mmName" value="${escAttr(cur.name || '')}">
        </div>
        <div class="out-field mt-6">
          <label>베이스 프롬프트</label>
          <textarea id="mmBase" rows="3">${esc(cur.values.basePrompt || '')}</textarea>
        </div>
        <div class="out-field mt-6">
          <label>베이스 네거티브</label>
          <textarea id="mmBaseNeg" rows="2">${esc(cur.values.baseNegativePrompt || '')}</textarea>
        </div>
        <div class="out-field mt-6">
          <label>캐릭터 태그 (<code>;;</code> 구분 가능)</label>
          <textarea id="mmChar" rows="3">${esc(cur.values.characterPrompt || '')}</textarea>
        </div>
        <div class="out-field mt-6">
          <label>캐릭터 네거티브</label>
          <textarea id="mmCharNeg" rows="2">${esc(cur.values.characterNegativePrompt || '')}</textarea>
        </div>
      </div>
    `;

    const syncActiveMemoRow = () => {
      const actRow = listBox.querySelector(`.out-q-row[data-mid="${CSS.escape(cur.id)}"]`);
      if (!actRow) return;
      const ttl = actRow.querySelector('.out-q-title');
      const subEl = actRow.querySelector('.out-q-sub');
      if (ttl) ttl.textContent = cur.name || '무제';
      if (subEl) subEl.textContent = Object.values(cur.values || {}).filter(Boolean).join(' · ').slice(0, 48) || '(비어 있음)';
    };

    const syncMmTokens = () => {
      if (!window.NAI_TOK || !$('#mmTokSum')) return;
      NAI_TOK.refreshAllVisibleBadges(detBox);
      const mod = (st && st.auto && st.auto.model) || 'nai-diffusion-5-full';
      const pos = NAI_TOK.countCombined({ base: cur.values.basePrompt || '', chars: [cur.values.characterPrompt || ''], modelId: mod, isNegative: false });
      const neg = NAI_TOK.countCombined({ base: cur.values.baseNegativePrompt || '', chars: [cur.values.characterNegativePrompt || ''], modelId: mod, isNegative: true });
      NAI_TOK.renderSummaryBadge($('#mmTokSum'), pos, neg);
    };

    $('#mmName').oninput = e => { cur.name = e.target.value; cur.updatedAt = Date.now(); syncActiveMemoRow(); scheduleSave(); };
    $('#mmBase').oninput = e => { cur.values.basePrompt = e.target.value; cur.updatedAt = Date.now(); syncActiveMemoRow(); syncMmTokens(); scheduleSave(); };
    $('#mmBaseNeg').oninput = e => { cur.values.baseNegativePrompt = e.target.value; cur.updatedAt = Date.now(); syncActiveMemoRow(); syncMmTokens(); scheduleSave(); };
    $('#mmChar').oninput = e => { cur.values.characterPrompt = e.target.value; cur.updatedAt = Date.now(); syncActiveMemoRow(); syncMmTokens(); scheduleSave(); };
    $('#mmCharNeg').oninput = e => { cur.values.characterNegativePrompt = e.target.value; cur.updatedAt = Date.now(); syncActiveMemoRow(); syncMmTokens(); scheduleSave(); };
    syncMmTokens();

    $('#btnMmToAuto').onclick = () => {
      if (cur.values.basePrompt) st.auto.basePrompt = cur.values.basePrompt;
      if (cur.values.baseNegativePrompt) st.auto.baseNegativePrompt = cur.values.baseNegativePrompt;
      if (cur.values.characterPrompt) {
        const pos = cur.values.characterPrompt.split(/\s*(?:;;|；；)\s*/);
        const neg = (cur.values.characterNegativePrompt || '').split(/\s*(?:;;|；；)\s*/);
        st.auto.characters = pos.map((p, i) => ({ prompt: p, uc: neg[i] || '', x: 0.5, y: 0.5 })).filter(c => c.prompt || c.uc);
      }
      syncAutoUI();
      switchSubTab('auto');
      scheduleSave();
      toast(`'${cur.name}' 메모를 바로 생성에 적용했어요`, 'good');
    };
    $('#btnMmToCombo').onclick = () => {
      if (cur.values.basePrompt) st.combo.base = cur.values.basePrompt;
      if (cur.values.baseNegativePrompt) st.combo.baseNeg = cur.values.baseNegativePrompt;
      genSel = { type: null, index: -1 };
      renderCombo(true);
      switchSubTab('combo');
      scheduleSave();
      toast(`'${cur.name}' 메모를 조합 공통 베이스에 넣었어요`, 'good');
    };
    $('#btnMmToQueue').onclick = () => {
      ensureQueuesState();
      const item = {
        id: genId('q'),
        title: cur.name || '메모 항목',
        basePrompt: cur.values.basePrompt || '',
        baseNegativePrompt: cur.values.baseNegativePrompt || '',
        characterPrompt: cur.values.characterPrompt || '',
        negativePrompt: cur.values.characterNegativePrompt || '',
        count: 20,
      };
      st.queue.items.push(item);
      selQueueId = item.id;
      syncQueueUI();
      switchSubTab('queue');
      scheduleSave();
      toast(`'${cur.name}' 메모를 [${st.queue.name}]에 추가했어요`, 'good');
    };
    $('#btnMmDel').onclick = () => {
      st.memoTrash.items.unshift({ trashId: genId('tr'), deletedAt: Date.now(), item: JSON.parse(JSON.stringify(cur)) });
      st.memos.items = memos.filter(m => m.id !== cur.id);
      selMemoId = st.memos.items[0]?.id || null;
      renderMemoPane();
      scheduleSave();
      toast('메모를 최근 삭제됨으로 옮겼어요');
    };
  }

  function bindMemoPane() {
    if ($('#outMemoSearch')) {
      $('#outMemoSearch').oninput = e => { memoQuery = e.target.value; renderMemoPane(); };
    }
    if ($('#btnOutMemoNew')) {
      $('#btnOutMemoNew').onclick = () => {
        const m = createMemoFromValues(`메모 ${(st.memos.items || []).length + 1}`);
        st.memos.items.unshift(m);
        selMemoId = m.id;
        memoView = 'edit';
        renderMemoPane();
        scheduleSave();
      };
    }
    if ($('#btnOutMemoFromAuto')) {
      $('#btnOutMemoFromAuto').onclick = () => {
        const a = st.auto;
        const m = createMemoFromValues(a.saveName || '바로 생성 복사본', {
          basePrompt: a.basePrompt || '',
          baseNegativePrompt: a.baseNegativePrompt || '',
          characterPrompt: (a.characters || []).map(c => c.prompt).filter(Boolean).join(' ;; '),
          characterNegativePrompt: (a.characters || []).map(c => c.uc).filter(Boolean).join(' ;; '),
        });
        st.memos.items.unshift(m);
        selMemoId = m.id;
        memoView = 'edit';
        renderMemoPane();
        scheduleSave();
        toast('바로 생성 값으로 새 메모를 만들었어요', 'good');
      };
    }
    if ($('#btnOutMemoTrashToggle')) {
      $('#btnOutMemoTrashToggle').onclick = () => {
        memoView = memoView === 'trash' ? 'edit' : 'trash';
        renderMemoPane();
      };
    }
    if ($('#btnOutMemoImport')) {
      $('#btnOutMemoImport').onclick = async () => {
        const r = await api('output_import_json');
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '가져오기 실패', 'bad'); return; }
        const d = r.data || {};
        const arr = (d.memos && d.memos.items) || d.items || (Array.isArray(d) ? d : null);
        if (!Array.isArray(arr)) { toast('메모 JSON 형식이 올바르지 않습니다', 'bad'); return; }
        let added = 0;
        arr.forEach(raw => {
          if (raw && typeof raw === 'object') {
            st.memos.items.unshift(createMemoFromValues(raw.name || '가져온 메모', raw.values || raw));
            added++;
          }
        });
        memoView = 'edit';
        renderMemoPane();
        scheduleSave();
        toast(`메모 ${added}개를 가져왔어요`, 'good');
      };
    }
    if ($('#btnOutMemoExport')) {
      $('#btnOutMemoExport').onclick = async () => {
        const r = await api('output_export_json', { app: 'NAI-Auto-Saver-Memos', memos: st.memos }, `nai-memos-${Date.now()}.json`);
        if (r && r.ok) toast('메모 JSON을 내보냈어요', 'good');
      };
    }
  }

  // =====================================================================
  // [7] 저장 · 생성 설정 & 통합 백업
  // =====================================================================
  function syncSettingsUI() {
    const s = st.settings = st.settings || {};
    if ($('#outSetSaveDir')) $('#outSetSaveDir').value = s.saveDir || '';
    const fmt = s.saveFormat || 'webp';
    $$('#outSetFmtSeg button').forEach(b => b.classList.toggle('active', b.dataset.fmt === fmt));
    if ($('#outSetByDate')) $('#outSetByDate').checked = s.byDate !== false;
    if ($('#outSetByChar')) $('#outSetByChar').checked = s.byChar !== false;
    if ($('#outSetAutoSyncCull')) $('#outSetAutoSyncCull').checked = s.autoSyncCull !== false;
    if ($('#outSetGapMin')) $('#outSetGapMin').value = s.gapMin ?? 3.0;
    if ($('#outSetGapMax')) $('#outSetGapMax').value = s.gapMax ?? 10.0;
    if ($('#outSetRestOn')) $('#outSetRestOn').checked = s.restEnabled !== false;
    if ($('#outSetRestHours')) $('#outSetRestHours').value = s.restHours ?? 2.0;
    if ($('#outSetRestMins')) $('#outSetRestMins').value = s.restMinutes ?? 10;
    if ($('#outSetSound')) $('#outSetSound').checked = s.soundNotify !== false;
    const volPct = Math.round(Math.max(0, Math.min(1, Number(s.soundVolume ?? 0.6))) * 100);
    if ($('#outSetVolume')) $('#outSetVolume').value = volPct;
    if ($('#outSetVolVal')) $('#outSetVolVal').textContent = `${volPct}%`;
    if ($('#outSetAutoBackup')) $('#outSetAutoBackup').checked = s.autoBackup !== false;
    if ($('#outSetProtectAnlas')) $('#outSetProtectAnlas').checked = !!s.protectAnlas;
    if ($('#outModalProtectAnlas')) $('#outModalProtectAnlas').checked = !!s.protectAnlas;
    syncSoundButtonUI();
  }

  function bindSettingsPane() {
    const s = () => st.settings;
    if ($('#outSetSaveDir')) {
      $('#outSetSaveDir').oninput = e => { s().saveDir = e.target.value; updatePathPreviews(); scheduleSave(); };
    }
    if ($('#btnOutPickSaveDir')) {
      $('#btnOutPickSaveDir').onclick = async () => {
        const dir = await api('output_pick_dir');
        if (!dir) return;
        s().saveDir = dir;
        syncSettingsUI();
        updatePathPreviews();
        scheduleSave();
      };
    }
    $$('#outSetFmtSeg button').forEach(b => {
      b.onclick = () => {
        s().saveFormat = b.dataset.fmt;
        syncSettingsUI();
        updatePathPreviews();
        scheduleSave();
      };
    });
    if ($('#outSetByDate')) $('#outSetByDate').onchange = e => { s().byDate = e.target.checked; updatePathPreviews(); scheduleSave(); };
    if ($('#outSetByChar')) $('#outSetByChar').onchange = e => { s().byChar = e.target.checked; updatePathPreviews(); scheduleSave(); };
    if ($('#outSetAutoSyncCull')) $('#outSetAutoSyncCull').onchange = e => { s().autoSyncCull = e.target.checked; scheduleSave(); };
    if ($('#outSetGapMin')) $('#outSetGapMin').onchange = e => { s().gapMin = Math.max(3, parseFloat(e.target.value) || 3); syncSettingsUI(); refreshAllPreRunEtas(); scheduleSave(); };
    if ($('#outSetGapMax')) $('#outSetGapMax').onchange = e => { s().gapMax = Math.max(s().gapMin || 3, parseFloat(e.target.value) || 10); syncSettingsUI(); refreshAllPreRunEtas(); scheduleSave(); };
    if ($('#outSetRestOn')) $('#outSetRestOn').onchange = e => { s().restEnabled = e.target.checked; refreshAllPreRunEtas(); scheduleSave(); };
    if ($('#outSetRestHours')) $('#outSetRestHours').onchange = e => { s().restHours = Math.max(0.5, parseFloat(e.target.value) || 2); refreshAllPreRunEtas(); scheduleSave(); };
    if ($('#outSetRestMins')) $('#outSetRestMins').onchange = e => { s().restMinutes = Math.max(1, parseInt(e.target.value, 10) || 10); refreshAllPreRunEtas(); scheduleSave(); };
    if ($('#outSetSound')) $('#outSetSound').onchange = e => { s().soundNotify = e.target.checked; syncSoundButtonUI(); scheduleSave(); };
    if ($('#outSetVolume')) {
      $('#outSetVolume').oninput = e => {
        const pct = Math.max(0, Math.min(100, parseInt(e.target.value, 10) || 0));
        s().soundVolume = pct / 100;
        if ($('#outSetVolVal')) $('#outSetVolVal').textContent = `${pct}%`;
        syncSoundButtonUI();
        scheduleSave();
      };
    }
    if ($('#btnOutTestSound')) {
      $('#btnOutTestSound').onclick = () => {
        playOutputSound('stop', true);
      };
    }
    if ($('#outSetAutoBackup')) $('#outSetAutoBackup').onchange = e => { s().autoBackup = e.target.checked; scheduleSave(); };
    if ($('#outSetProtectAnlas')) {
      $('#outSetProtectAnlas').onchange = e => {
        s().protectAnlas = e.target.checked;
        if ($('#outModalProtectAnlas')) $('#outModalProtectAnlas').checked = e.target.checked;
        scheduleSave();
      };
    }

    // NAI 오토세이버 전체 백업(naiAutoSaver.* + sync) & 디어리스트 출력 전체 백업 100% 양방향 호환!
    if ($('#btnOutAllImport')) {
      $('#btnOutAllImport').onclick = async () => {
        if (runner.running) return;
        const r = await api('output_import_json');
        if (!r || r.cancelled) return;
        if (!r.ok) { toast(r.why || '가져오기 실패', 'bad'); return; }
        const ok = await applyFullBackupOrJson(r.data);
        if (!ok) toast('불러올 수 있는 대기열·조합·메모·백업 형식이 아닙니다', 'bad');
      };
    }

    if ($('#btnOutAllExport')) {
      $('#btnOutAllExport').onclick = async () => {
        ensureQueuesState();
        const payload = {
          app: 'Dearest-Retouch-Output',
          exportedAt: new Date().toISOString(),
          queues: st.queues,
          activeQueueId: st.activeQueueId,
          multiQueueOrder: st.multiQueueOrder,
          queue: st.queue,
          combo: st.combo,
          memos: st.memos,
          memoTrash: st.memoTrash,
          settings: st.settings,
          auto: st.auto,
        };
        const r = await api('output_export_json', payload, `dearest-output-backup-${Date.now()}.json`);
        if (r && r.ok) toast('전체 백업 파일을 저장했어요', 'good');
      };
    }
  }

  function isFullBackupPayload(d) {
    if (!d || typeof d !== 'object') return false;
    const local = (d.local && typeof d.local === 'object') ? d.local : d;
    if (d.app === 'Dearest-Retouch-Output') return true;
    if (d.sync && typeof d.sync === 'object') return true;
    if (d.settings && typeof d.settings === 'object') return true;
    if (local.combo || local['naiAutoSaver.generator'] || local.naiComboGenerator) return true;
    if (local.memos || local['naiAutoSaver.promptMemos'] || local.naiPromptMemos) return true;
    return false;
  }

  async function applyFullBackupOrJson(d, fileName = '') {
    if (!d || typeof d !== 'object') return false;
    ensureQueuesState();
    const local = (d.local && typeof d.local === 'object') ? d.local : d;
    const sync = (d.sync && typeof d.sync === 'object') ? d.sync : null;
    let importedParts = [];

    if (Array.isArray(local.queues) && local.queues.length) {
      st.queues = local.queues.map((q, idx) => createQueueSlot({
        ...q,
        items: (q.items || []).map(normalizeImportedQueueItem),
      }, idx));
      if (local.activeQueueId) st.activeQueueId = local.activeQueueId;
      if (local.multiQueueOrder) st.multiQueueOrder = local.multiQueueOrder;
      ensureQueuesState();
      checkedQueueIds.clear();
      selQueueId = st.queue.items[0]?.id || null;
      const totIt = st.queues.reduce((acc, q) => acc + q.items.length, 0);
      importedParts.push(`대기열 ${st.queues.length}개 (${totIt}개 항목)`);
    } else {
      const qSlots = extractQueueSlotsFromJson(d, fileName);
      if (qSlots.length) {
        const reg = registerQueueSlots(qSlots, { selectFirst: true });
        const totIt = reg.reduce((acc, q) => acc + q.items.length, 0);
        importedParts.push(`대기열 ${reg.length}개 (${totIt}개 항목)`);
      }
    }

    const comboRaw = local.combo || local['naiAutoSaver.generator'] || local.naiComboGenerator;
    if (comboRaw && typeof comboRaw === 'object' && (Array.isArray(comboRaw.chars) || Array.isArray(comboRaw.bgs))) {
      st.combo = { ...st.combo, ...comboRaw };
      st.combo.naming = st.combo.naming || {};
      ensureComboNamingTemplate(st.combo.naming);
      importedParts.push('조합');
    }

    const memoRaw = local.memos || local['naiAutoSaver.promptMemos'] || local.naiPromptMemos;
    if (memoRaw) {
      const arr = Array.isArray(memoRaw) ? memoRaw : (Array.isArray(memoRaw.items) ? memoRaw.items : null);
      if (arr) {
        const existingIds = new Set((st.memos.items || []).map(x => x.id));
        let mAdd = 0;
        arr.forEach(it => {
          if (!it || typeof it !== 'object') return;
          if (it.id && existingIds.has(it.id)) return;
          const m = it.values ? { ...it, id: it.id || genId('memo') } : createMemoFromValues(it.name || '메모', it);
          st.memos.items.push(m);
          existingIds.add(m.id);
          mAdd++;
        });
        importedParts.push(`메모 ${mAdd}개`);
      }
    }

    const trashRaw = local.memoTrash || local['naiAutoSaver.memoTrash'];
    if (trashRaw && Array.isArray(trashRaw.items)) {
      const existingTr = new Set((st.memoTrash.items || []).map(x => x.trashId));
      trashRaw.items.forEach(t => {
        if (t && t.trashId && !existingTr.has(t.trashId)) st.memoTrash.items.push(t);
      });
    }

    if (d.settings && typeof d.settings === 'object') {
      Object.assign(st.settings, d.settings);
      importedParts.push('설정');
    }
    if (d.auto && typeof d.auto === 'object') {
      Object.assign(st.auto, d.auto);
    }

    if (sync) {
      if (sync.intervalMin != null) st.settings.gapMin = Math.max(3, parseFloat(sync.intervalMin) || 3);
      if (sync.intervalMax != null) st.settings.gapMax = Math.max(st.settings.gapMin || 3, parseFloat(sync.intervalMax) || 10);
      if (typeof sync.restEnabled === 'boolean') st.settings.restEnabled = sync.restEnabled;
      if (sync.restEveryHours != null) st.settings.restHours = Math.max(0.5, parseFloat(sync.restEveryHours) || 2);
      if (sync.restMinutes != null) st.settings.restMinutes = Math.max(1, parseInt(sync.restMinutes, 10) || 10);
      if (typeof sync.folderByDate === 'boolean') st.settings.byDate = sync.folderByDate;
      if (typeof sync.folderByCharacter === 'boolean') st.settings.byChar = sync.folderByCharacter;
      if (sync.saveFormat === 'png' || sync.saveFormat === 'webp' || sync.saveFormat === 'auto') st.settings.saveFormat = sync.saveFormat;
      if (typeof sync.soundNotify === 'boolean') st.settings.soundNotify = sync.soundNotify;
      if (typeof sync.autoCompletionNotificationEnabled === 'boolean') st.settings.soundNotify = sync.autoCompletionNotificationEnabled;
      if (sync.volume != null && Number.isFinite(Number(sync.volume))) st.settings.soundVolume = Math.max(0, Math.min(1, Number(sync.volume)));
      if (sync.singleSaveName) st.auto.saveName = String(sync.singleSaveName);
      if (sync.singleSeed != null && String(sync.singleSeed).trim() !== '') st.auto.seed = String(sync.singleSeed).trim();
      if (sync.autoBase) st.auto.basePrompt = String(sync.autoBase);
      if (sync.autoBaseNegative) st.auto.baseNegativePrompt = String(sync.autoBaseNegative);
      if (!importedParts.includes('설정')) importedParts.push('오토세이버 설정');
    }

    if (!importedParts.length) return false;
    syncAllFromState();
    await flushSave();
    toast(`불러오기 완료: ${importedParts.join(' · ')}`, 'good');
    return true;
  }

  async function handleDroppedPaths(paths) {
    if (!Array.isArray(paths) || !paths.length || runner.running) return false;
    const hasExplicitJson = paths.some(p => /\.json$/i.test(String(p || '')));
    const canExpandFolderJson = !!(st && st.subTab === 'queue' && paths.some(p => !/\.(webp|png|jpe?g)$/i.test(String(p || ''))));

    if (hasExplicitJson || canExpandFolderJson) {
      const r = await api('output_read_json_paths', paths, canExpandFolderJson);
      if (r && r.ok && Array.isArray(r.files) && r.files.length) {
        let anyOk = false;
        const batchQueueSlots = [];
        for (const f of r.files) {
          const d = f.data;
          if (!d) continue;
          if (isFullBackupPayload(d)) {
            if (await applyFullBackupOrJson(d, f.name)) anyOk = true;
            continue;
          }
          const qSlots = extractQueueSlotsFromJson(d, f.name);
          if (qSlots.length) {
            batchQueueSlots.push(...qSlots);
            continue;
          }
          if (Array.isArray(d) || Array.isArray(d.items)) {
            const arr = Array.isArray(d) ? d : d.items;
            if (arr.length && arr[0] && (arr[0].values || arr[0].basePrompt !== undefined)) {
              arr.forEach(raw => st.memos.items.unshift(createMemoFromValues(raw.name || '가져온 메모', raw.values || raw)));
              renderMemoPane();
              switchSubTab('memo');
              scheduleSave();
              toast(`메모 ${arr.length}개를 가져왔어요`, 'good');
              anyOk = true;
            }
          }
        }
        if (batchQueueSlots.length) {
          const registered = registerQueueSlots(batchQueueSlots, { selectFirst: true });
          syncQueueUI();
          switchSubTab('queue');
          await flushSave();
          const totItems = registered.reduce((acc, q) => acc + (q.items ? q.items.length : 0), 0);
          toast(
            registered.length > 1
              ? `대기열 ${registered.length}개를 한 번에 등록했어요! (총 ${totItems.toLocaleString()}개 항목)`
              : `[${registered[0].name}] 대기열 (${totItems.toLocaleString()}개 항목)을 등록했어요!`,
            'good'
          );
          anyOk = true;
        }
        if (!anyOk && hasExplicitJson) toast('드롭한 JSON 파일을 해석하지 못했어요', 'bad');
        if (anyOk || hasExplicitJson) return true;
      } else if (hasExplicitJson) {
        toast('드롭한 JSON 파일을 읽지 못했어요', 'bad');
        return true;
      }
    }

    if (st && st.subTab === 'i2i' && paths.length === 1 && !/\.(webp|png|jpe?g|jfif|bmp)$/i.test(paths[0])) {
      const r = await api('output_scan_i2i_folder', paths[0]);
      if (r && r.ok) {
        st.i2i.folder = r.folder;
        i2iEntries = r.entries || [];
        syncI2iUI();
        toast(`폴더 i2i: ${i2iEntries.length}장 그림 정보를 읽었어요`, 'good');
        return true;
      }
    }

    const imgPaths = paths.filter(p => /\.(webp|png|jpe?g|jfif|bmp)$/i.test(String(p || '')));
    if (st && imgPaths.length) {
      return await addActiveSubtabReferences({ paths: imgPaths });
    }
    return false;
  }

  async function addActiveSubtabReferences({ paths = [], files = [] } = {}) {
    if (!st || runner.running) return false;
    const sub = st.subTab || 'auto';
    let targetArr = null;
    let afterAdd = null;
    let label = '레퍼런스 이미지';

    if (sub === 'auto') {
      st.auto = st.auto || {};
      if (!Array.isArray(st.auto.references)) st.auto.references = [];
      NAI_REFS.normalizeInPlace(st.auto.references);
      targetArr = st.auto.references;
      afterAdd = () => { renderAutoRefBar(); refreshDependentAutoRefBars(); };
    } else if (sub === 'combo') {
      const c = st.combo = st.combo || { chars: [], bgs: [] };
      c.chars = Array.isArray(c.chars) ? c.chars : [];
      if (!c.chars.length) {
        c.chars.push({ code: '캐릭터1', appearance: '', negative: '', expressions: '', ref: '', noSolo: false, members: [], bgs: [], references: [] });
        genActiveChar = 0;
        genSel = { type: 'char', index: 0 };
      }
      const cidx = (genSel.type === 'char' && c.chars[genSel.index]) ? genSel.index : (c.chars[genActiveChar] ? genActiveChar : 0);
      const ch = c.chars[cidx];
      if (!Array.isArray(ch.references)) ch.references = [];
      NAI_REFS.normalizeInPlace(ch.references);
      targetArr = ch.references;
      label = `[${ch.code || `캐릭터 ${cidx + 1}`}] 레퍼런스`;
      afterAdd = () => {
        genSel = { type: 'char', index: cidx };
        renderCombo(true);
      };
    } else if (sub === 'queue') {
      const q = ensureQueuesState();
      if (!q) return false;
      const opts = q.options = q.options || defaultQueueOptions();
      if (!Array.isArray(opts.references)) opts.references = [];
      NAI_REFS.normalizeInPlace(opts.references);
      targetArr = opts.references;
      label = '대기열 공통 레퍼런스';
      afterAdd = () => syncQueueRefBar();
    } else if (sub === 'i2i') {
      st.i2i = st.i2i || {};
      if (!Array.isArray(st.i2i.references)) st.i2i.references = [];
      NAI_REFS.normalizeInPlace(st.i2i.references);
      targetArr = st.i2i.references;
      label = '폴더 i2i 레퍼런스';
      afterAdd = () => syncI2iRefBar();
    } else if (sub === 'regen') {
      st.regen = st.regen || {};
      if (!Array.isArray(st.regen.references)) st.regen.references = [];
      NAI_REFS.normalizeInPlace(st.regen.references);
      targetArr = st.regen.references;
      label = '기록 재생성 레퍼런스';
      afterAdd = () => syncRegenRefBar();
    } else {
      return false;
    }

    let added = 0;
    if (paths && paths.length) {
      added = NAI_REFS.addPathsTo(targetArr, paths, 16);
    } else if (files && files.length) {
      added = await NAI_REFS.ingestBlobFilesTo(targetArr, files, 16);
    }
    if (afterAdd) afterAdd();
    scheduleSave();
    if (added > 0) {
      toast(`${label} ${added}장을 추가했어요`, 'good');
      return true;
    }
    if ((paths && paths.length) || (files && files.length)) {
      toast('이미 등록된 레퍼런스 이미지입니다 (활성화됨)', 'good');
      return true;
    }
    return false;
  }

  return { init, onEnter, openKeysModal, refreshKeys, handleDroppedPaths, addActiveSubtabReferences };
})();
