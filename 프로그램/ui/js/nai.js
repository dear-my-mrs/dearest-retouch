/* ② 찐빠보정 — NAI API 부분 인페인트 / i2i */
window.NAI = (() => {
  let zoomer = null;
  let strokes = [];       // [{pts: [[x,y],...], r, erase}] (너비 W 기준 0..1 비율)
  let strokesRedo = [];   // 취소한 획 (Ctrl+Shift+Z · Ctrl+Y 로 다시 실행)
  function maskUndo() { if (strokes.length) { strokesRedo.push(strokes.pop()); redrawMask(); } }
  function maskRedo() { if (strokesRedo.length) { strokes.push(strokesRedo.pop()); redrawMask(); } }
  let curStroke = null;
  let tool = 'paint';     // 'paint' | 'erase'
  let natW = 0, natH = 0;
  let cands = [];         // [{cand_id, url, seed, mode, model}]
  let activeCand = null;
  let spinTimer = null;
  let charPrompts = [];   // [{prompt, uc, x, y}]
  let refImages = [];     // [{path, name, enabled, mode, strength, fidelity}]
  let lastFocusedTa = null;
  let fixMode = 'nai';    // 'nai' | 'deform' | 'liquify' | 'shine' | 'brush' | 'filter'
  let _loadedPath = null;
  let _switchingMode = false;
  let _syncingSave = false;
  let _selectSeq = 0;
  let naiPresets = {};    // {name: {prompt, uc, model}}
  let naiMacros = {};     // {name: {preset, model_id, action_mode, tag_mode, per_count, strength, scale, steps, gen_size}}
  let naiModels = [];
  let curPreset = null;
  let curMacro = null;
  let nmSource = 'checked';
  let nmAction = 'i2i';
  let nmOutDir = '';
  let saveBaseSoon = () => {};
  let batchCount = 1;     // 1 | 2 | 4 | 6 | 0(무한)
  let batchRunning = false;
  let batchDone = 0;
  let batchTotal = 1;
  let batchAction = 'fix';
  let userPickedCand = false;
  let _keepCandsOnRefresh = false;

  function shortModelLabel(id) {
    const map = {
      'nai-diffusion-5-full': 'V5 Full',
      'nai-diffusion-5-curated': 'V5 Cur',
      'nai-diffusion-4-5-full': 'V4.5 Full',
      'nai-diffusion-4-5-curated': 'V4.5 Cur',
      'nai-diffusion-4-full': 'V4 Full',
      'nai-diffusion-4-curated-preview': 'V4 Cur',
      'nai-diffusion-3': 'V3',
    };
    return map[id] || (id || 'V5').replace('nai-diffusion-', 'V');
  }

  function matchModelFromMeta(raw) {
    if (!raw) return null;
    const s = String(raw).toLowerCase();
    const cur = s.includes('curated');
    if (s.includes('nai-diffusion-')) {
      const sel = $('#naiModel');
      if (sel && Array.from(sel.options).some(o => o.value === raw)) return raw;
    }
    if (/\bv?5\b|diffusion\s*5/.test(s)) return cur ? 'nai-diffusion-5-curated' : 'nai-diffusion-5-full';
    if (/4[\.\-\s]?5/.test(s)) return cur ? 'nai-diffusion-4-5-curated' : 'nai-diffusion-4-5-full';
    if (/\bv?4\b|diffusion\s*4/.test(s)) return cur ? 'nai-diffusion-4-curated-preview' : 'nai-diffusion-4-full';
    if (/\bv?3\b|diffusion\s*3/.test(s)) return 'nai-diffusion-3';
    return null;
  }

  function setModelValue(modelId) {
    const sel = $('#naiModel');
    if (!sel || !modelId) return false;
    if (!Array.from(sel.options).some(o => o.value === modelId)) return false;
    [sel, $('#rtNaiModel'), $('#liqNaiModel')].forEach(o => { if (o) o.value = modelId; });
    return true;
  }

  function refsSignature(arr) {
    if (!window.NAI_REFS) return '';
    return JSON.stringify(window.NAI_REFS.normalizeList(arr));
  }

  let _lastRefMaskOn = false;
  function hasActiveInpaintMask() {
    return Boolean(APP.curPath && Array.isArray(strokes) && strokes.some(s => s && !s.erase));
  }

  function renderNaiRefImages() {
    if (!window.NAI_REFS || !$('#naiRefList')) return;
    _lastRefMaskOn = hasActiveInpaintMask();
    window.NAI_REFS.renderList($('#naiRefList'), refImages, () => {
      saveBaseSoon();
      renderNaiPresets();
    }, {
      getModel: () => ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-5-full',
      getHasInpaintMask: hasActiveInpaintMask,
      emptyText: '캐릭터 시트·화풍 그림이나 [+ 현재 그림]을 추가하면 부분수정·새로 뽑기·일괄 매크로에 레퍼런스로 적용됩니다. (~5 Anlas/장)',
    });
  }

  function isPresetDirty(name) {
    const p = name && naiPresets[name];
    if (!p) return false;
    const curP = $('#naiPrompt') ? $('#naiPrompt').value : '';
    const curU = $('#naiUc') ? $('#naiUc').value : '';
    const curM = $('#naiModel') ? $('#naiModel').value : '';
    const refDiff = Array.isArray(p.references) ? refsSignature(p.references) !== refsSignature(refImages) : false;
    return (p.prompt || '') !== curP || (p.uc || '') !== curU || (p.model || '') !== curM || refDiff;
  }

  function renderNaiPresets() {
    const box = $('#naiPresetChips');
    const stEl = $('#naiPresetStatus');
    if (!box) return;
    box.innerHTML = '';
    const names = Object.keys(naiPresets);
    if (stEl) {
      if (curPreset && naiPresets[curPreset]) {
        stEl.textContent = `프리셋 · ${curPreset}${isPresetDirty(curPreset) ? ' (수정됨)' : ''}`;
      } else {
        stEl.textContent = '프리셋 (프롬프트 + 모델 세트)';
      }
    }
    if (!names.length) {
      box.innerHTML = '<div class="tiny">저장된 프리셋이 없습니다. [+ 저장]으로 현재 프롬프트·모델을 세트로 저장하세요.</div>';
      return;
    }
    names.forEach(name => {
      const p = naiPresets[name] || {};
      const pRefCnt = window.NAI_REFS ? window.NAI_REFS.activeCount(p.references) : 0;
      const modLbl = shortModelLabel(p.model) + (pRefCnt ? ` · R${pRefCnt}` : '');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nai-p-chip' + (curPreset === name ? ' active' : '');
      b.title = `${name} (${modLbl})`;
      b.innerHTML = `<span class="np-name"></span><span class="np-mod"></span><span class="np-del" title="삭제">×</span>`;
      b.querySelector('.np-name').textContent = name;
      b.querySelector('.np-mod').textContent = modLbl;
      b.onclick = e => {
        if (e.target.classList.contains('np-del')) {
          deleteNaiPreset(name);
          return;
        }
        applyNaiPreset(name);
      };
      box.appendChild(b);
    });
  }

  function updateNaiTokens() {
    if (!window.NAI_TOK) return;
    NAI_TOK.refreshAllVisibleBadges($('#naiInspBody') || document);
    const el = $('#naiTokSum');
    if (!el) return;
    const mod = ($('#naiModel') && $('#naiModel').value) || 'nai-diffusion-5-full';
    const baseP = ($('#naiPrompt') && $('#naiPrompt').value) || '';
    const baseU = ($('#naiUc') && $('#naiUc').value) || '';
    const pos = NAI_TOK.countCombined({ base: baseP, chars: charPrompts, modelId: mod, isNegative: false });
    const neg = NAI_TOK.countCombined({ base: baseU, chars: charPrompts, modelId: mod, isNegative: true });
    NAI_TOK.renderSummaryBadge(el, pos, neg);
  }

  function applyNaiPreset(name) {
    const p = naiPresets[name];
    if (!p) return;
    curPreset = name;
    if ($('#naiPrompt')) $('#naiPrompt').value = p.prompt || '';
    if ($('#naiUc')) $('#naiUc').value = p.uc || '';
    setModelValue(p.model || 'nai-diffusion-5-full');
    if (Array.isArray(p.references) && window.NAI_REFS) {
      refImages.splice(0, refImages.length, ...window.NAI_REFS.normalizeList(p.references));
    }
    renderNaiRefImages();
    if ($('#naiLockBase')) $('#naiLockBase').checked = true;
    saveBaseSoon();
    renderNaiPresets();
    updateNaiTokens();
    toast(`'${name}' (${shortModelLabel(p.model)}) 프리셋을 적용했어요`, 'good');
  }

  async function saveNaiPreset() {
    const defName = (curPreset && naiPresets[curPreset]) ? curPreset : '';
    const name = await ask('베이스 프롬프트 프리셋 저장', '현재 베이스 프롬프트 · 베이스 UC · 모델을 한 세트로 저장합니다.', { input: true, def: defName });
    if (!name || !name.trim()) return;
    const n = name.trim();
    const data = {
      prompt: $('#naiPrompt') ? $('#naiPrompt').value : '',
      uc: $('#naiUc') ? $('#naiUc').value : '',
      model: $('#naiModel') ? $('#naiModel').value : 'nai-diffusion-5-full',
      references: window.NAI_REFS ? window.NAI_REFS.normalizeList(refImages) : [],
    };
    const r = await api('nai_save_preset', n, data);
    if (r && r.ok) {
      naiPresets = r.presets || naiPresets;
      curPreset = n;
      if ($('#naiLockBase')) $('#naiLockBase').checked = true;
      saveBaseSoon();
      renderNaiPresets();
      toast(`'${n}' (${shortModelLabel(data.model)}) 프리셋을 저장했어요`, 'good');
    }
  }

  async function deleteNaiPreset(name) {
    const ok = await ask('프리셋 삭제', `'${name}' 프리셋을 삭제할까요?`, { okText: '삭제' });
    if (!ok) return;
    const r = await api('nai_delete_preset', name);
    naiPresets = (r && r.presets) || {};
    if (curPreset === name) curPreset = null;
    saveBaseSoon();
    renderNaiPresets();
    toast(`'${name}' 프리셋을 삭제했어요`);
  }

  function getActiveViewState() {
    if (fixMode === 'deform' && window.DEFORM && window.DEFORM.getViewState) {
      return window.DEFORM.getViewState();
    }
    if (fixMode === 'liquify' && window.LIQUIFY && window.LIQUIFY.getViewState) {
      return window.LIQUIFY.getViewState();
    }
    if ((fixMode === 'brush' || fixMode === 'shine') && window.BRUSH && window.BRUSH.getViewState) {
      return window.BRUSH.getViewState();
    }
    if (fixMode === 'filter' && window.FILTER && window.FILTER.getViewState) {
      return window.FILTER.getViewState();
    }
    if (zoomer) {
      return { scale: zoomer.scale, tx: zoomer.tx, ty: zoomer.ty };
    }
    return null;
  }

  function applyViewStateToMode(m, v) {
    if (!v) return;
    if (m === 'deform' && window.DEFORM && window.DEFORM.setViewState) {
      window.DEFORM.setViewState(v);
    } else if (m === 'liquify' && window.LIQUIFY && window.LIQUIFY.setViewState) {
      window.LIQUIFY.setViewState(v);
    } else if ((m === 'brush' || m === 'shine') && window.BRUSH && window.BRUSH.setViewState) {
      window.BRUSH.setViewState(v);
    } else if (m === 'filter' && window.FILTER && window.FILTER.setViewState) {
      window.FILTER.setViewState(v);
    } else if (m === 'nai' && zoomer) {
      const nv = zoomNormView(v);
      zoomer.scale = nv.scale; zoomer.tx = nv.tx; zoomer.ty = nv.ty;
      zoomer.apply();
    }
  }

  function syncTopModeHighlight() {
    let eff = fixMode;
    if ((fixMode === 'brush' || fixMode === 'shine') && window.BRUSH && window.BRUSH.getTool) {
      eff = window.BRUSH.getTool() === 'shine' ? 'shine' : 'brush';
      fixMode = eff;
    }
    $$('#fixModeSeg button').forEach(x => x.classList.toggle('active', x.dataset.m === eff));
  }

  function syncStudioSaveBtn() {
    if (_syncingSave) return;
    _syncingSave = true;
    try {
      const brDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
      const liqDirty = !!(window.LIQUIFY && window.LIQUIFY.isDirty && window.LIQUIFY.isDirty());
      const dfDirty = !!(window.DEFORM && window.DEFORM.isDirty && window.DEFORM.isDirty());
      const fltDirty = !!(window.FILTER && window.FILTER.isDirty && window.FILTER.isDirty());
      const anyDirty = brDirty || liqDirty || dfDirty || fltDirty || !!(activeCand && APP.curPath);
      if ($('#btnStudioSave')) $('#btnStudioSave').disabled = !anyDirty;
      if (window.LIQUIFY && window.LIQUIFY.updateButtons) window.LIQUIFY.updateButtons(false);
      if (window.DEFORM && window.DEFORM.updateButtons) window.DEFORM.updateButtons(false);
      if (window.FILTER && window.FILTER.updateButtons) window.FILTER.updateButtons(false);
    } finally {
      _syncingSave = false;
    }
  }

  async function saveAllStudioEdits() {
    if (!APP.curPath) return;
    const dfDirty = !!(window.DEFORM && window.DEFORM.isDirty && window.DEFORM.isDirty());
    const liqDirty = !!(window.LIQUIFY && window.LIQUIFY.isDirty && window.LIQUIFY.isDirty());
    const fltDirty = !!(window.FILTER && window.FILTER.isDirty && window.FILTER.isDirty());
    if (activeCand && !window.BRUSH.isDirty() && !liqDirty && !dfDirty && !fltDirty) {
      await applyActiveCand();
      return;
    }
    if (activeCand && activeCand.png_url) {
      await mergeActiveCandToStudio(false);
    }
    if (dfDirty) {
      const okDf = await window.DEFORM.bakeToStudioCanvas(false);
      if (!okDf) return;
    }
    if (window.LIQUIFY && window.LIQUIFY.isDirty && window.LIQUIFY.isDirty()) {
      const ok = await window.LIQUIFY.bakeToStudioCanvas(false);
      if (!ok) return;
    }
    if (window.FILTER && window.FILTER.isDirty && window.FILTER.isDirty()) {
      const okFlt = await window.FILTER.bakeToStudioCanvas(false);
      if (!okFlt) return;
    }
    if (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) {
      await window.BRUSH.saveToOriginal();
      if (fixMode === 'liquify' && window.LIQUIFY && window.LIQUIFY.loadFromCanvas) {
        window.LIQUIFY.loadFromCanvas(window.BRUSH.getWorkCanvas(), true);
      }
      if (fixMode === 'deform' && window.DEFORM && window.DEFORM.refreshBaseFromStudio) {
        await window.DEFORM.refreshBaseFromStudio(true);
      }
      if (fixMode === 'filter' && window.FILTER && window.FILTER.refreshBaseFromStudio) {
        await window.FILTER.refreshBaseFromStudio(false);
      }
    }
    syncStudioSaveBtn();
  }

  async function mergeActiveCandToStudio(notify = true) {
    if (!activeCand) return false;
    const srcUrl = activeCand.png_url || activeCand.url;
    if (!srcUrl || !window.BRUSH) return false;
    await window.BRUSH.applyExternalImageUrl(srcUrl, notify ? '부분수정 결과를 편집 캔버스에 합쳤어요 (픽유·광택·브러쉬 계속 작업 가능)' : '');
    delete $('#naiBaseImg').dataset.origSrc;
    activeCand = null;
    cands = [];
    strokes = [];
    strokesRedo = [];
    clearResult();
    if (window.BRUSH.isDirty()) {
      $('#naiBaseImg').src = window.BRUSH.getDataUrl();
    }
    syncStudioSaveBtn();
    return true;
  }

  async function setFixMode(m, subTool = null, skipSync = false) {
    if (_switchingMode) return;
    _switchingMode = true;
    try {
      const prevMode = fixMode;
      const curView = !skipSync ? getActiveViewState() : null;

      // 1) NAI 후보가 떠 있는 상태에서 바로 다른 도구로 넘어가면 후보를 캔버스에 자동 합침
      if (!skipSync && prevMode === 'nai' && m !== 'nai' && activeCand && APP.curPath) {
        await mergeActiveCandToStudio(true);
      }
      // 2) 체형·얼굴 변형에서 다른 도구로 넘어갈 때 변형 결과를 원본 해상도 + AI 배경 메우기로 캔버스에 자동 합침
      if (!skipSync && prevMode === 'deform' && m !== 'deform' && window.DEFORM && window.DEFORM.isDirty && window.DEFORM.isDirty()) {
        await window.DEFORM.bakeToStudioCanvas(false);
      }
      // 3) 유동화에서 다른 도구로 넘어갈 때 변형 결과를 원본 해상도 캔버스에 자동 합침
      if (!skipSync && prevMode === 'liquify' && m !== 'liquify' && window.LIQUIFY && window.LIQUIFY.isDirty && window.LIQUIFY.isDirty()) {
        await window.LIQUIFY.bakeToStudioCanvas(false);
      }
      // 4) 필터에서 다른 도구로 넘어갈 때 필터 결과를 원본 해상도 캔버스에 자동 합침
      if (!skipSync && prevMode === 'filter' && m !== 'filter' && window.FILTER && window.FILTER.isDirty && window.FILTER.isDirty()) {
        await window.FILTER.bakeToStudioCanvas(false);
      }

      fixMode = m;
      const isNai = (m === 'nai');
      const isDf = (m === 'deform');
      const isLiq = (m === 'liquify');
      const isBr = (m === 'brush' || m === 'shine');
      const isFlt = (m === 'filter');
      const hasFile = !!APP.curPath || (isNai && !!activeCand);

      if ($('#naiToolDock')) $('#naiToolDock').classList.toggle('hidden', !hasFile || (isNai && !!activeCand));
      $('#naiToolsRow').classList.toggle('hidden', !isNai);
      if ($('#deformToolsRow')) $('#deformToolsRow').classList.toggle('hidden', !isDf);
      $('#liqToolsRow').classList.toggle('hidden', !isLiq);
      if ($('#brushToolsRow')) $('#brushToolsRow').classList.toggle('hidden', !isBr);
      if ($('#filterToolsRow')) $('#filterToolsRow').classList.toggle('hidden', !isFlt);
      $('#naiInspBody').classList.toggle('hidden', !isNai);
      if ($('#deformInspBody')) $('#deformInspBody').classList.toggle('hidden', !isDf);
      $('#liqInspBody').classList.toggle('hidden', !isLiq);
      if ($('#brushInspBody')) $('#brushInspBody').classList.toggle('hidden', !isBr);
      if ($('#filterInspBody')) $('#filterInspBody').classList.toggle('hidden', !isFlt);
      if ($('#naiFootBtns')) $('#naiFootBtns').classList.toggle('hidden', !isNai);
      if ($('#btnDeformSave')) $('#btnDeformSave').classList.toggle('hidden', !isDf);
      $('#btnLiqSave').classList.toggle('hidden', !isLiq);
      if ($('#btnBrushSave')) $('#btnBrushSave').classList.toggle('hidden', !isBr);
      if ($('#filterFootBtns')) $('#filterFootBtns').classList.toggle('hidden', !isFlt);
      $('#naiCanvasBox').classList.toggle('hidden', !hasFile || !isNai);
      $('#naiZoomBar').classList.toggle('hidden', !hasFile || !isNai);
      if ($('#deformCanvasBox')) $('#deformCanvasBox').classList.toggle('hidden', !APP.curPath || !isDf);
      if ($('#deformZoomBar')) $('#deformZoomBar').classList.toggle('hidden', !APP.curPath || !isDf);
      $('#liqCanvasBox').classList.toggle('hidden', !APP.curPath || !isLiq);
      $('#liqZoomBar').classList.toggle('hidden', !APP.curPath || !isLiq);
      if ($('#brushCanvasBox')) $('#brushCanvasBox').classList.toggle('hidden', !APP.curPath || !isBr);
      if ($('#brushZoomBar')) $('#brushZoomBar').classList.toggle('hidden', !APP.curPath || !isBr);
      if ($('#filterCanvasBox')) $('#filterCanvasBox').classList.toggle('hidden', !APP.curPath || !isFlt);
      if ($('#filterZoomBar')) $('#filterZoomBar').classList.toggle('hidden', !APP.curPath || !isFlt);
      if (!isNai && $('#naiBrushCursor')) $('#naiBrushCursor').style.display = 'none';

      if (window.DEFORM) window.DEFORM.setActive(isDf);
      if (window.LIQUIFY) window.LIQUIFY.setActive(isLiq);
      if (window.BRUSH) window.BRUSH.setActive(isBr);
      if (window.FILTER) window.FILTER.setActive(isFlt);

      if (isBr && window.BRUSH) {
        if (m === 'shine') {
          window.BRUSH.setTool(subTool || 'shine');
        } else if (subTool) {
          window.BRUSH.setTool(subTool);
        } else if (window.BRUSH.getTool && window.BRUSH.getTool() === 'shine') {
          window.BRUSH.setTool('paint');
        } else {
          window.BRUSH.setTool(window.BRUSH.getTool ? window.BRUSH.getTool() : 'paint');
        }
      } else if (isDf && window.DEFORM) {
        if (!skipSync && window.DEFORM.refreshBaseFromStudio) {
          await window.DEFORM.refreshBaseFromStudio(true);
        }
      } else if (isFlt && window.FILTER) {
        if (!skipSync && window.FILTER.refreshBaseFromStudio) {
          await window.FILTER.refreshBaseFromStudio(true);
        }
      } else if (isLiq && window.LIQUIFY) {
        if (!skipSync && window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(APP.curPath)) {
          window.LIQUIFY.loadFromCanvas(window.BRUSH.getWorkCanvas(), true);
        }
        if (subTool) window.LIQUIFY.setTool(subTool);
      } else if (isNai && !skipSync && !activeCand && window.BRUSH && window.BRUSH.hasLoadedPath && window.BRUSH.hasLoadedPath(APP.curPath) && window.BRUSH.isDirty()) {
        $('#naiBaseImg').src = window.BRUSH.getDataUrl();
      }

      syncTopModeHighlight();
      if (curView) {
        requestAnimationFrame(() => applyViewStateToMode(m, curView));
      }
      syncStudioSaveBtn();
      if (window.syncAllRangeFills) window.syncAllRangeFills();
    } finally {
      _switchingMode = false;
    }
  }

  function init(st) {
    const naiInfo = st.nai || {};
    updateKeyStatus(naiInfo.has_key);

    const sel = $('#naiModel');
    naiModels = naiInfo.models || [];
    const optsHtml = naiModels.map(m => `<option value="${m.id}">${m.name}</option>`).join('');
    let baseSaveTimer = null;
    saveBaseSoon = () => {
      clearTimeout(baseSaveTimer);
      baseSaveTimer = setTimeout(() => {
        api('nai_save_base', {
          locked: !!($('#naiLockBase') && $('#naiLockBase').checked),
          prompt: $('#naiPrompt') ? $('#naiPrompt').value : '',
          uc: $('#naiUc') ? $('#naiUc').value : '',
          model: sel ? sel.value : 'nai-diffusion-5-full',
          preset: curPreset || null,
          references: window.NAI_REFS ? window.NAI_REFS.normalizeList(refImages) : [],
        });
      }, 250);
    };
    [sel, $('#rtNaiModel'), $('#liqNaiModel')].forEach(s => {
      if (!s) return;
      s.innerHTML = optsHtml;
      s.onchange = () => {
        [sel, $('#rtNaiModel'), $('#liqNaiModel')].forEach(o => { if (o && o !== s) o.value = s.value; });
        saveBaseSoon();
        renderNaiPresets();
        renderNaiRefImages();
        updateNaiTokens();
      };
    });
    naiPresets = Object.assign({}, naiInfo.presets || {});
    naiMacros = Object.assign({}, naiInfo.macros || {});
    const base = naiInfo.base || {};
    curPreset = (base.preset && naiPresets[base.preset]) ? base.preset : null;
    if (base.model) setModelValue(base.model);
    if ($('#naiLockBase')) {
      $('#naiLockBase').checked = !!base.locked;
      $('#naiLockBase').onchange = saveBaseSoon;
    }
    if (base.locked) {
      if (typeof base.prompt === 'string') $('#naiPrompt').value = base.prompt;
      $('#naiUc').value = (typeof base.uc === 'string' && base.uc.trim()) ? base.uc : (naiInfo.default_uc || '');
    } else {
      $('#naiUc').value = naiInfo.default_uc || '';
    }
    $('#naiPrompt').addEventListener('input', () => {
      if ($('#naiLockBase') && !$('#naiLockBase').checked) $('#naiLockBase').checked = true;
      saveBaseSoon();
      renderNaiPresets();
      updateNaiTokens();
    });
    $('#naiUc').addEventListener('input', () => {
      if ($('#naiLockBase') && !$('#naiLockBase').checked) $('#naiLockBase').checked = true;
      saveBaseSoon();
      renderNaiPresets();
      updateNaiTokens();
    });
    if ($('#btnNaiSavePreset')) $('#btnNaiSavePreset').onclick = saveNaiPreset;
    if (window.NAI_REFS && Array.isArray(base.references)) {
      refImages.splice(0, refImages.length, ...window.NAI_REFS.normalizeList(base.references));
    }
    renderNaiRefImages();
    if ($('#btnNaiRefAdd') && window.NAI_REFS) {
      $('#btnNaiRefAdd').onclick = async () => {
        const added = await window.NAI_REFS.pickInto(refImages, 16);
        if (added > 0) {
          renderNaiRefImages();
          saveBaseSoon();
          renderNaiPresets();
          toast(`레퍼런스 이미지 ${added}장을 추가했어요`, 'good');
        }
      };
    }
    if ($('#btnNaiRefCur') && window.NAI_REFS) {
      $('#btnNaiRefCur').onclick = () => {
        if (!APP.curPath) {
          toast('먼저 레퍼런스로 쓸 이미지를 열어 주세요', 'bad');
          return;
        }
        const added = window.NAI_REFS.addPathsTo(refImages, [APP.curPath], 16);
        renderNaiRefImages();
        saveBaseSoon();
        renderNaiPresets();
        toast(added > 0 ? '현재 그림을 레퍼런스 이미지로 추가했어요' : '이미 레퍼런스 목록에 있는 그림이에요 (활성화됨)', 'good');
      };
    }
    renderNaiPresets();
    updateNaiTokens();

    $$('#fixModeSeg button').forEach(b => {
      b.onclick = () => setFixMode(b.dataset.m);
    });
    if (window.DEFORM) {
      window.DEFORM.init(st);
      if (window.DEFORM.onDirtyChange) window.DEFORM.onDirtyChange(() => syncStudioSaveBtn());
    }
    if (window.LIQUIFY) {
      window.LIQUIFY.init();
      if (window.LIQUIFY.onDirtyChange) window.LIQUIFY.onDirtyChange(() => syncStudioSaveBtn());
    }
    if (window.BRUSH) {
      window.BRUSH.init();
      if (window.BRUSH.onDirtyChange) window.BRUSH.onDirtyChange(() => syncStudioSaveBtn());
    }
    if (window.FILTER) {
      window.FILTER.init(st);
      if (window.FILTER.onDirtyChange) window.FILTER.onDirtyChange(() => syncStudioSaveBtn());
    }
    if ($('#btnStudioSave')) $('#btnStudioSave').onclick = saveAllStudioEdits;
    if ($('#btnNaiMergeStudio')) $('#btnNaiMergeStudio').onclick = () => mergeActiveCandToStudio(true);
    if ($('#shAutoAmt')) {
      $('#shAutoAmt').oninput = e => {
        if ($('#vShAutoAmt')) $('#vShAutoAmt').textContent = Math.round(parseFloat(e.target.value) * 100) + '%';
      };
    }
    if ($('#shAutoSens')) {
      $('#shAutoSens').oninput = e => {
        if ($('#vShAutoSens')) $('#vShAutoSens').textContent = parseFloat(e.target.value).toFixed(2).replace(/0$/, '');
      };
    }

    zoomer = new CompareZoomer({
      wrap: $('#naiCanvasBox'),
      inner: $('#naiInner'),
      divider: $('#naiDivider'),
      clip: $('#naiAfterClip'),
      pctEl: $('#naiZPct'),
    });
    $('#naiZIn').onclick = () => zoomer.setScale(zoomer.scale * 1.25);
    $('#naiZOut').onclick = () => zoomer.setScale(zoomer.scale / 1.25);
    $('#naiZFit').onclick = () => zoomer.fit();
    $('#naiZ1').onclick = () => zoomer.oneToOne(natW);

    $$('#naiBrushSeg button').forEach(b => {
      b.onclick = () => {
        tool = b.dataset.tool;
        $$('#naiBrushSeg button').forEach(x => x.classList.toggle('active', x === b));
      };
    });
    $('#btnNaiUndo').onclick = maskUndo;
    $('#btnNaiClearMask').onclick = () => { strokes = []; strokesRedo = []; redrawMask(); };

    $('#naiStrength').oninput = e => { $('#vNaiStr').textContent = parseFloat(e.target.value).toFixed(2); };
    $('#naiScale').oninput = e => { $('#vNaiScale').textContent = parseFloat(e.target.value).toFixed(1); };

    // 빠른 태그 추가 칩 (마지막으로 포커스한 베이스/캐릭터 프롬프트 칸에 자동 추가)
    $('#naiPrompt').addEventListener('focus', () => { lastFocusedTa = $('#naiPrompt'); });
    $$('#naiQuickTags .tag-pill').forEach(pill => {
      pill.onclick = () => {
        const ta = (lastFocusedTa && document.body.contains(lastFocusedTa)) ? lastFocusedTa : $('#naiPrompt');
        const cur = ta.value.trim();
        const add = pill.dataset.tag;
        ta.value = cur ? (cur.endsWith(',') ? cur + ' ' + add : cur + ', ' + add) : add;
        ta.dispatchEvent(new Event('input'));
      };
    });

    if ($('#btnNaiAddChar')) {
      $('#btnNaiAddChar').onclick = () => {
        charPrompts.push({ prompt: '', uc: '', x: 0.5, y: 0.5 });
        renderCharPrompts();
      };
    }

    $('#btnNaiReadMeta').onclick = () => loadMetaForCurrent(true);

    function formatKeyBadge(r) {
      const anlasTxt = `${(r.anlas ?? 0).toLocaleString()} Anlas`;
      const v5 = r.v5;
      if (v5 && v5.hasBattery) {
        return `${r.tier} · NAI5 ${v5.totalPercent}% (~${(v5.freeHigh ?? 0).toLocaleString()}장) · ${anlasTxt}`;
      }
      if (v5 && (v5.anlasHigh ?? 0) > 0) {
        return `${r.tier} · ${anlasTxt} (NAI5 ~${v5.anlasHigh.toLocaleString()}장)`;
      }
      return `${r.tier} · ${anlasTxt}`;
    }

    // API 토큰 저장 및 테스트
    $('#btnNaiSaveKey').onclick = async () => {
      const k = $('#naiKeyInput').value.trim();
      await api('nai_save_key', k);
      const r = await api('nai_test', k);
      if (r.ok) {
        const summary = formatKeyBadge(r);
        updateKeyStatus(true, summary);
        $('#naiKeyMsg').textContent = `연결 성공! (${summary})`;
        $('#naiKeySec').open = false;
        if (window.OUTPUT && window.OUTPUT.refreshKeys) window.OUTPUT.refreshKeys();
        toast('NAI API 연결 완료!', 'good');
      } else {
        updateKeyStatus(!!k);
        $('#naiKeyMsg').textContent = r.error || '연결 실패';
        toast(r.error || '연결 실패', 'bad');
      }
    };
    $('#btnNaiTestKey').onclick = async () => {
      const k = $('#naiKeyInput').value.trim() || null;
      const r = await api('nai_test', k);
      if (r.ok) {
        const summary = formatKeyBadge(r);
        updateKeyStatus(true, summary);
        $('#naiKeyMsg').textContent = `연결됨 (${summary})`;
        toast(`NAI 연결 정상 (${summary})`, 'good');
      } else {
        $('#naiKeyMsg').textContent = r.error || '확인 실패';
        toast(r.error || '확인 실패', 'bad');
      }
    };

    const syncBatchUI = () => {
      const isInf = (batchCount === 0);
      if ($('#btnNaiInf')) $('#btnNaiInf').classList.toggle('btn-primary', isInf);
      if ($('#naiBatchCount')) $('#naiBatchCount').disabled = isInf;
    };
    if ($('#naiBatchCount')) {
      $('#naiBatchCount').oninput = e => {
        const v = parseInt(e.target.value, 10);
        if (!Number.isNaN(v) && v >= 1) batchCount = Math.min(100, v);
      };
      $('#naiBatchCount').onchange = e => {
        const v = Math.max(1, Math.min(100, parseInt(e.target.value, 10) || 1));
        e.target.value = v;
        batchCount = v;
      };
    }
    if ($('#btnNaiInf')) {
      $('#btnNaiInf').onclick = () => {
        if (batchCount === 0) {
          const v = Math.max(1, Math.min(100, parseInt($('#naiBatchCount') ? $('#naiBatchCount').value : '1', 10) || 1));
          batchCount = v;
        } else {
          batchCount = 0;
        }
        syncBatchUI();
      };
    }
    syncBatchUI();

    $('#btnNaiRun').onclick = () => runGenerate('fix');
    if ($('#btnNaiFresh')) $('#btnNaiFresh').onclick = () => runGenerate('txt2img');
    if ($('#btnNaiRemove')) $('#btnNaiRemove').onclick = runRemove;
    if ($('#btnNaiStop')) {
      $('#btnNaiStop').onclick = async () => {
        $('#btnNaiStop').disabled = true;
        $('#btnNaiStop').textContent = '중지 요청 중… (현재 장 완료 후 종료)';
        await api('nai_cancel');
      };
    }
    $('#btnNaiApply').onclick = applyActiveCand;
    if ($('#btnNaiSaveNew')) $('#btnNaiSaveNew').onclick = saveNewActiveCand;
    $('#btnNaiDiscard').onclick = clearResult;
    if ($('#btnOpenNaiMacro')) $('#btnOpenNaiMacro').onclick = () => openMacroModal('nai');
    if ($('#btnTopNaiMacro')) $('#btnTopNaiMacro').onclick = () => openMacroModal(APP.tab === 'cull' ? 'cull' : 'nai');
    if ($('#btnNaiChkCur')) $('#btnNaiChkCur').onclick = () => toggleCheckCurrent(false);
    bindMacroModal();

    bindMaskCanvas();
  }

  function updateKeyStatus(hasKey, extra = '') {
    const el = $('#naiKeyStatus');
    if (hasKey) {
      el.textContent = extra || '설정됨';
      el.classList.add('on');
    } else {
      el.textContent = '미설정';
      el.classList.remove('on');
      $('#naiKeySec').open = true;
    }
  }

  function bindMaskCanvas() {
    const cv = $('#naiMaskCanvas');
    let cur = $('#naiBrushCursor');
    if (!cur) {
      cur = document.createElement('div');
      cur.id = 'naiBrushCursor';
      cur.style.cssText = 'position:fixed;left:-9999px;top:-9999px;pointer-events:none;border:2px solid rgba(255,255,255,.95);box-shadow:0 0 0 1px rgba(0,0,0,.65);border-radius:50%;transform:translate(-50%,-50%);display:none;z-index:9999;';
      document.body.appendChild(cur);
    }
    const updCur = e => {
      if (!cur || activeCand || APP.tab !== 'nai' || fixMode !== 'nai' || window.__spaceGrab) {
        if (cur) cur.style.display = 'none';
        return;
      }
      const rPx = parseFloat($('#naiBrushSize').value) || 36;
      const d = Math.max(8, rPx * 2);
      cur.style.width = d + 'px';
      cur.style.height = d + 'px';
      cur.style.borderColor = (tool === 'erase') ? '#fb7185' : 'rgba(255,255,255,.95)';
      if (e) {
        cur.style.left = e.clientX + 'px';
        cur.style.top = e.clientY + 'px';
        cur.style.display = 'block';
      }
    };
    const getPos = e => {
      const r = cv.getBoundingClientRect();
      return [(e.clientX - r.left) / Math.max(r.width, 1), (e.clientY - r.top) / Math.max(r.width, 1)];
    };
    cv.style.cursor = 'none';
    cv.onpointerenter = e => updCur(e);
    cv.onpointerleave = () => { if (cur) cur.style.display = 'none'; };
    cv.onpointerdown = e => {
      if (activeCand) return; // 결과 비교 중에는 마스크 그리지 않음
      if (e.button !== 0 && e.button !== 2) return;
      e.preventDefault();
      cv.setPointerCapture(e.pointerId);
      updCur(e);
      const isErase = (e.button === 2) || (tool === 'erase');
      const rPx = parseFloat($('#naiBrushSize').value);
      const rect = cv.getBoundingClientRect();
      const rNorm = rPx / Math.max(rect.width, 1);
      curStroke = { pts: [getPos(e)], r: rNorm, erase: isErase };
      strokes.push(curStroke);
      strokesRedo = [];
      redrawMask();
    };
    cv.onpointermove = e => {
      updCur(e);
      if (!curStroke) return;
      curStroke.pts.push(getPos(e));
      redrawMask();
    };
    cv.onpointerup = () => {
      curStroke = null;
      if (hasActiveInpaintMask() !== _lastRefMaskOn) renderNaiRefImages();
    };
    cv.oncontextmenu = e => e.preventDefault();
    if ($('#naiBrushSize')) {
      const syncNaiSz = () => {
        const v = Math.round(parseFloat($('#naiBrushSize').value) || 36);
        if ($('#vNaiBrushSize')) $('#vNaiBrushSize').textContent = v + 'px';
        updCur(null);
      };
      $('#naiBrushSize').addEventListener('input', syncNaiSz);
      window._updNaiBrushCur = syncNaiSz;
      syncNaiSz();
    } else {
      window._updNaiBrushCur = () => updCur(null);
    }
  }

  function redrawMask() {
    const cv = $('#naiMaskCanvas');
    const img = $('#naiBaseImg');
    if (!img.naturalWidth) return;
    const w = img.clientWidth || img.naturalWidth;
    const h = img.clientHeight || img.naturalHeight;
    if (cv.width !== Math.round(w) || cv.height !== Math.round(h)) {
      cv.width = Math.max(1, Math.round(w));
      cv.height = Math.max(1, Math.round(h));
    }
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    if (activeCand) return;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokes.forEach(st => {
      ctx.save();
      ctx.globalCompositeOperation = st.erase ? 'destination-out' : 'source-over';
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.52)';
      ctx.fillStyle = 'rgba(239, 68, 68, 0.52)';
      const rad = Math.max(2, st.r * cv.width);
      ctx.lineWidth = rad * 2;
      if (st.pts.length === 1) {
        ctx.beginPath();
        ctx.arc(st.pts[0][0] * cv.width, st.pts[0][1] * cv.width, rad, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(st.pts[0][0] * cv.width, st.pts[0][1] * cv.width);
        for (let i = 1; i < st.pts.length; i++) {
          ctx.lineTo(st.pts[i][0] * cv.width, st.pts[i][1] * cv.width);
        }
        ctx.stroke();
      }
      ctx.restore();
    });
    if (!curStroke && hasActiveInpaintMask() !== _lastRefMaskOn) {
      renderNaiRefImages();
    }
  }

  async function confirmDiscardIfDirty() {
    const dfDirty = !!(window.DEFORM && window.DEFORM.isDirty && window.DEFORM.isDirty());
    const liqDirty = !!(window.LIQUIFY && window.LIQUIFY.isDirty && window.LIQUIFY.isDirty());
    const brDirty = !!(window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty());
    const fltDirty = !!(window.FILTER && window.FILTER.isDirty && window.FILTER.isDirty());
    const candDirty = !!activeCand;
    if (!dfDirty && !liqDirty && !brDirty && !fltDirty && !candDirty) return true;
    const parts = [];
    if (candDirty) parts.push('생성 후보');
    if (dfDirty) parts.push('체형·얼굴 변형');
    if (liqDirty) parts.push('픽셀 유동화');
    if (brDirty) parts.push('브러쉬·광택 편집');
    if (fltDirty) parts.push('필터 적용');
    return await ask('저장하지 않은 변경 사항', `저장하지 않은 ${parts.join(' · ')} 내용이 있습니다. 버리고 다른 이미지로 이동할까요?`, { okText: '버리고 이동', destructive: true });
  }

  async function selectPath(path, forceReload = false) {
    if (!path) {
      _loadedPath = null;
      if ($('#naiToolDock')) $('#naiToolDock').classList.add('hidden');
      $('#naiEmpty').classList.remove('hidden');
      $('#naiCanvasBox').classList.add('hidden');
      $('#naiZoomBar').classList.add('hidden');
      if ($('#deformCanvasBox')) $('#deformCanvasBox').classList.add('hidden');
      if ($('#deformZoomBar')) $('#deformZoomBar').classList.add('hidden');
      $('#liqCanvasBox').classList.add('hidden');
      $('#liqZoomBar').classList.add('hidden');
      if ($('#brushCanvasBox')) $('#brushCanvasBox').classList.add('hidden');
      if ($('#brushZoomBar')) $('#brushZoomBar').classList.add('hidden');
      if ($('#filterCanvasBox')) $('#filterCanvasBox').classList.add('hidden');
      if ($('#filterZoomBar')) $('#filterZoomBar').classList.add('hidden');
      $('#naiFileName').textContent = '이미지 선택 없음';
      $('#naiCounter').textContent = '';
      if ($('#btnNaiChkCur')) $('#btnNaiChkCur').classList.add('hidden');
      if ($('#naiBrushCursor')) $('#naiBrushCursor').style.display = 'none';
      if (window.DEFORM) window.DEFORM.loadImage(null);
      if (window.LIQUIFY) window.LIQUIFY.loadImage(null);
      if (window.BRUSH) window.BRUSH.loadImage(null);
      if (window.FILTER) window.FILTER.loadImage(null);
      syncStudioSaveBtn();
      return;
    }
    if (!forceReload && _loadedPath === path) {
      const hasEdits = (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty()) ||
        (window.LIQUIFY && window.LIQUIFY.isDirty && window.LIQUIFY.isDirty()) ||
        (window.DEFORM && window.DEFORM.isDirty && window.DEFORM.isDirty()) ||
        (window.FILTER && window.FILTER.isDirty && window.FILTER.isDirty()) ||
        !!activeCand || strokes.length > 0;
      if (hasEdits) {
        APP.curPath = path;
        syncStripActive();
        const idx0 = APP.files.findIndex(f => f.path === path);
        $('#naiFileName').textContent = path.split(/[\\/]/).pop();
        $('#naiCounter').textContent = idx0 >= 0 ? `${idx0 + 1} / ${APP.files.length}` : '';
        syncCurCheckBtn();
        $('#naiEmpty').classList.add('hidden');
        await setFixMode(fixMode, null, true);
        return;
      }
    }
    const selSeq = ++_selectSeq;
    _loadedPath = path;
    APP.curPath = path;
    syncStripActive();
    strokes = [];
    strokesRedo = [];
    cands = [];
    clearResult();

    const idx = APP.files.findIndex(f => f.path === path);
    $('#naiFileName').textContent = path.split(/[\\/]/).pop();
    $('#naiCounter').textContent = idx >= 0 ? `${idx + 1} / ${APP.files.length}` : '';
    syncCurCheckBtn();
    $('#naiEmpty').classList.add('hidden');
    await setFixMode(fixMode, null, true);

    const rawPromise = api('raw_url', path, 1600);
    await Promise.allSettled([
      (async () => {
        const url = await rawPromise;
        if (selSeq !== _selectSeq || APP.curPath !== path) return;
        const img = $('#naiBaseImg');
        img.onload = () => {
          if (APP.curPath !== path) return;
          natW = img.naturalWidth; natH = img.naturalHeight;
          zoomer.fit();
          redrawMask();
        };
        img.src = url;
      })(),
      window.BRUSH ? window.BRUSH.loadImage(path) : Promise.resolve(),
      window.LIQUIFY ? window.LIQUIFY.loadImage(path) : Promise.resolve(),
      window.DEFORM ? window.DEFORM.loadImage(path) : Promise.resolve(),
      window.FILTER ? window.FILTER.loadImage(path) : Promise.resolve(),
    ]);
    if (selSeq !== _selectSeq) return;
    loadMetaForCurrent(false);
    syncStudioSaveBtn();
  }

  function renderCharPrompts() {
    const box = $('#naiCharList');
    if (!box) return;
    if (!charPrompts.length) {
      box.innerHTML = '<div class="muted" style="font-size:11.5px;">원본 태그를 불러오거나 [+ 캐릭터 추가]로 V4/V4.5 캐릭터 프롬프트를 입력할 수 있습니다.</div>';
      updateNaiTokens();
      return;
    }
    box.innerHTML = '';
    charPrompts.forEach((ch, idx) => {
      const card = document.createElement('div');
      card.className = 'nai-char-card';
      card.innerHTML = `
        <div class="row-between" style="margin-bottom:4px;">
          <strong style="font-size:11.5px;display:inline-flex;align-items:center;gap:6px;">캐릭터 ${idx + 1}</strong>
          <button type="button" class="iconbtn" style="width:20px;height:20px;" title="삭제">
            <svg width="10" height="10" viewBox="0 0 12 12"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
          </button>
        </div>
        <textarea class="nc-p" rows="3" placeholder="캐릭터 ${idx + 1} 외모·표정·자세 태그"></textarea>
        <details class="mt-6" ${ch.uc ? 'open' : ''}>
          <summary class="muted" style="cursor:pointer;font-size:11px;display:flex;align-items:center;gap:6px;">캐릭터 ${idx + 1} UC</summary>
          <textarea class="nc-uc mt-6" rows="2" placeholder="이 캐릭터만 제외할 태그 (선택)"></textarea>
        </details>
      `;
      const taP = card.querySelector('.nc-p');
      const taU = card.querySelector('.nc-uc');
      taP.value = ch.prompt || '';
      taU.value = ch.uc || '';
      taP.oninput = () => { ch.prompt = taP.value; updateNaiTokens(); };
      taU.oninput = () => { ch.uc = taU.value; updateNaiTokens(); };
      taP.onfocus = () => { lastFocusedTa = taP; };
      card.querySelector('button').onclick = () => {
        charPrompts.splice(idx, 1);
        renderCharPrompts();
      };
      box.appendChild(card);
    });
    updateNaiTokens();
  }

  async function loadMetaForCurrent(notify) {
    if (!APP.curPath) return;
    const locked = !!($('#naiLockBase') && $('#naiLockBase').checked);
    const m = await api('nai_meta', APP.curPath);
    if (m && (m.prompt || m.uc || (m.chars && m.chars.length))) {
      if (!locked || notify) {
        if (m.prompt) $('#naiPrompt').value = m.prompt;
        if (m.uc) $('#naiUc').value = m.uc;
        const matchedModel = matchModelFromMeta(m.model);
        if (matchedModel) setModelValue(matchedModel);
        if (m.steps) $('#naiSteps').value = Math.max(10, Math.min(50, m.steps));
        if (m.scale) {
          const sc = Math.max(1, Math.min(10, Math.round(m.scale * 2) / 2));
          $('#naiScale').value = sc;
          $('#vNaiScale').textContent = sc.toFixed(1);
          if (window.syncRangeFill) window.syncRangeFill($('#naiScale'));
        }
        renderNaiPresets();
      }
      charPrompts = (m.chars || []).map(c => ({ prompt: c.prompt || '', uc: c.uc || '', x: c.x ?? 0.5, y: c.y ?? 0.5 }));
      renderCharPrompts();
      if (notify) toast(`원본 NAI 태그를 불러왔어요 (캐릭터 ${charPrompts.length}명${m.from_backup ? ' · 이전 백업 복구' : ''})`, 'good');
    } else {
      charPrompts = [];
      renderCharPrompts();
      if (notify) toast('이 이미지(및 이전 백업)에 저장된 NAI 메타데이터가 없어요');
    }
  }

  function setRunningUI(on, modeLabel = '') {
    batchRunning = !!on;
    if ($('#naiActionRow')) $('#naiActionRow').classList.toggle('hidden', !!on);
    if ($('#btnNaiStop')) {
      $('#btnNaiStop').classList.toggle('hidden', !on);
      $('#btnNaiStop').disabled = false;
      $('#btnNaiStop').textContent = '생성 중지';
    }
    if ($('#btnNaiRun')) $('#btnNaiRun').disabled = !!on;
    if ($('#btnNaiFresh')) $('#btnNaiFresh').disabled = !!on;
    if ($('#btnNaiRemove')) $('#btnNaiRemove').disabled = !!on;
    if (on) {
      $('#naiSpin').classList.add('show');
      if (modeLabel) $('#naiSpinTxt').textContent = modeLabel;
    } else {
      clearInterval(spinTimer);
      $('#naiSpin').classList.remove('show');
    }
  }

  function updateBatchSpin(t0) {
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    const curIdx = batchDone + 1;
    const baseTxt = batchAction === 'txt2img' ? '새로 뽑기 중…' : '생성형 채우기 중…';
    if (batchTotal === 0) {
      $('#naiSpinTxt').textContent = `${baseTxt} (${curIdx}장째) · ${sec}초`;
    } else if (batchTotal > 1) {
      $('#naiSpinTxt').textContent = `${baseTxt} (${Math.min(curIdx, batchTotal)}/${batchTotal}) · ${sec}초`;
    } else {
      $('#naiSpinTxt').textContent = `${baseTxt} ${sec}초`;
    }
  }

  async function runGenerate(actionMode = 'fix') {
    if (actionMode !== 'txt2img' && !APP.curPath) {
      toast('먼저 수정할 이미지를 선택하거나 [새로 뽑기]를 사용해 주세요', 'bad');
      return;
    }
    if (batchCount !== 0 && $('#naiBatchCount')) {
      const v = Math.max(1, Math.min(100, parseInt($('#naiBatchCount').value, 10) || 1));
      $('#naiBatchCount').value = v;
      batchCount = v;
    }
    const prompt = $('#naiPrompt').value.trim();
    const baseDataUrl = (actionMode !== 'txt2img' && window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty())
      ? window.BRUSH.getDataUrl()
      : null;
    const req = {
      path: APP.curPath || null,
      base_data_url: baseDataUrl,
      prompt,
      uc: $('#naiUc').value.trim(),
      char_prompts: charPrompts.filter(c => (c.prompt && c.prompt.trim()) || (c.uc && c.uc.trim())),
      references: window.NAI_REFS ? window.NAI_REFS.normalizeList(refImages) : [],
      strokes: actionMode === 'txt2img' ? [] : strokes,
      model_id: $('#naiModel').value,
      strength: parseFloat($('#naiStrength').value),
      scale: parseFloat($('#naiScale').value),
      steps: parseInt($('#naiSteps').value, 10) || 28,
      seed: $('#naiSeed').value.trim() || null,
      crop_mode: $('#naiCropMode').checked,
      action_mode: actionMode,
      count: batchCount,
      gen_size: ($('#naiGenSize') && $('#naiGenSize').value) || 'same',
    };
    const r = await api('nai_generate', req);
    if (!r.ok) { toast(r.why || '요청 실패', 'bad'); return; }

    batchAction = actionMode;
    batchDone = 0;
    batchTotal = batchCount;
    userPickedCand = false;
    setRunningUI(true);
    const t0 = Date.now();
    clearInterval(spinTimer);
    updateBatchSpin(t0);
    spinTimer = setInterval(() => updateBatchSpin(t0), 200);
  }

  async function runRemove() {
    if (!APP.curPath) { toast('먼저 수정할 이미지를 선택해 주세요', 'bad'); return; }
    if (!strokes.length) { toast('먼저 지울 영역을 브러쉬로 칠해 주세요', 'bad'); return; }
    const baseDataUrl = (window.BRUSH && window.BRUSH.isDirty && window.BRUSH.isDirty())
      ? window.BRUSH.getDataUrl()
      : null;
    const r = await api('nai_remove', { path: APP.curPath, strokes, base_data_url: baseDataUrl });
    if (!r.ok) { toast(r.why || '요청 실패', 'bad'); return; }

    setRunningUI(true, 'AI 제거 중 (로컬 LaMa)… 0.0초');
    if ($('#btnNaiStop')) $('#btnNaiStop').classList.add('hidden');
    const t0 = Date.now();
    clearInterval(spinTimer);
    spinTimer = setInterval(() => {
      $('#naiSpinTxt').textContent = `AI 제거 중 (로컬 LaMa)… ${((Date.now() - t0) / 1000).toFixed(1)}초`;
    }, 200);
  }

  window.onNaiCand = res => {
    if (!res || !res.ok) return;
    batchDone = res.batch_idx || (batchDone + 1);
    cands.push(res);
    if (!userPickedCand || !activeCand) {
      showCandidate(res, false);
    } else {
      renderCandBar();
    }
  };

  window.onNaiBatchDone = info => {
    setRunningUI(false);
    if (!info) return;
    const lbl = info.action_mode === 'txt2img' ? '새로 뽑기' : '생성형 채우기';
    if (info.error) {
      toast(info.error + (info.done ? ` (${info.done}장 생성됨)` : ''), 'bad');
    } else if (info.cancelled) {
      toast(`${lbl}를 중지했어요 (${info.done}장 완료)`);
    } else if (info.done > 1) {
      toast(`${lbl} ${info.done}장 완료!`, 'good');
    } else if (info.done === 1) {
      const last = cands[cands.length - 1];
      if (last && last.mode === 'txt2img') toast(`새로 뽑기 완료! (시드 ${last.seed})`, 'good');
      else if (last) toast(`생성형 채우기 완료! (${last.mode === 'infill' ? '부분 인페인트' : '전체 i2i'}, 시드 ${last.seed})`, 'good');
    }
  };

  window.onNaiDone = res => {
    setRunningUI(false);
    if (!res.ok) {
      toast(res.error || '수정 실패', 'bad');
      return;
    }
    cands.push(res);
    showCandidate(res, false);
    if (res.mode === 'remove') toast('AI 제거 완료! (로컬 LaMa · 무료)', 'good');
    else toast(`생성형 채우기 완료! (${res.mode === 'infill' ? '부분 인페인트' : '전체 i2i'}, 시드 ${res.seed})`, 'good');
  };

  function renderCandBar() {
    const bar = $('#naiCandBar');
    if (!bar) return;
    bar.innerHTML = '';
    cands.forEach((item, i) => {
      const b = document.createElement('button');
      b.className = 'btn btn-sm' + (activeCand && item.cand_id === activeCand.cand_id ? ' btn-primary' : '');
      b.textContent = `후보 ${i + 1}`;
      b.title = item.mode === 'txt2img' ? `새로 뽑기 · 시드 ${item.seed}` : (item.mode === 'remove' ? 'AI 제거' : `시드 ${item.seed}`);
      b.onclick = () => showCandidate(item, true);
      bar.appendChild(b);
    });
  }

  function showCandidate(c, byUser = false) {
    if (byUser) userPickedCand = true;
    activeCand = c;
    $('#naiResultSec').classList.remove('hidden');
    if ($('#naiInspBody')) $('#naiInspBody').scrollTop = 0;
    if ($('#naiToolDock')) $('#naiToolDock').classList.add('hidden');
    const modeTag = c.mode === 'remove'
      ? 'AI 제거 (LaMa)'
      : (c.mode === 'txt2img' ? `새로 뽑기 · 시드 ${c.seed}` : `시드 ${c.seed}`);
    $('#naiResInfo').textContent = `${c.size[0]}×${c.size[1]} · ${modeTag}`;

    // 원본 이미지가 없는 상태에서 새로 뽑기한 경우에도 캔버스 표시
    $('#naiEmpty').classList.add('hidden');
    $('#naiCanvasBox').classList.remove('hidden');
    $('#naiZoomBar').classList.remove('hidden');

    const hasOrig = !!(APP.curPath && (c.has_orig !== false) && ($('#naiBaseImg').dataset.origSrc || $('#naiBaseImg').getAttribute('src')));
    if (hasOrig) {
      const orig = $('#naiBaseImg').dataset.origSrc || $('#naiBaseImg').src;
      $('#naiBaseImg').dataset.origSrc = orig;
      $('#naiAfterImg').src = orig;                  // 왼쪽 클립 = 원본
      $('#naiBaseImg').src = c.url;                  // 베이스 = 수정본
      $('#naiAfterClip').classList.remove('hidden');
      $('#naiDivider').classList.remove('hidden');
      if ($('#naiPillBefore')) $('#naiPillBefore').classList.remove('hidden');
      if ($('#naiPillAfter')) {
        $('#naiPillAfter').textContent = '생성 결과 (구분선 끌기 · \\ 원본)';
        $('#naiPillAfter').classList.remove('hidden');
      }
      if ($('#btnNaiApply')) $('#btnNaiApply').classList.remove('hidden');
      if ($('#btnNaiSaveNew')) $('#btnNaiSaveNew').classList.remove('btn-primary');
    } else {
      $('#naiBaseImg').src = c.url;
      $('#naiAfterClip').classList.add('hidden');
      $('#naiDivider').classList.add('hidden');
      if ($('#naiPillBefore')) $('#naiPillBefore').classList.add('hidden');
      if ($('#naiPillAfter')) $('#naiPillAfter').classList.add('hidden');
      if ($('#btnNaiApply')) $('#btnNaiApply').classList.add('hidden');
      if ($('#btnNaiSaveNew')) $('#btnNaiSaveNew').classList.add('btn-primary');
    }
    $('#naiMaskCanvas').style.pointerEvents = 'none';
    redrawMask();
    zoomer.setSplit(0);
    renderCandBar();
    syncStudioSaveBtn();
  }

  function clearResult() {
    if (activeCand && $('#naiBaseImg').dataset.origSrc) {
      $('#naiBaseImg').src = $('#naiBaseImg').dataset.origSrc;
      delete $('#naiBaseImg').dataset.origSrc;
    } else if (!APP.curPath) {
      $('#naiBaseImg').removeAttribute('src');
      $('#naiEmpty').classList.remove('hidden');
      $('#naiCanvasBox').classList.add('hidden');
      $('#naiZoomBar').classList.add('hidden');
    }
    activeCand = null;
    userPickedCand = false;
    $('#naiResultSec').classList.add('hidden');
    $('#naiAfterClip').classList.add('hidden');
    $('#naiDivider').classList.add('hidden');
    if ($('#naiPillBefore')) $('#naiPillBefore').classList.add('hidden');
    if ($('#naiPillAfter')) $('#naiPillAfter').classList.add('hidden');
    if ($('#naiToolDock') && APP.curPath && fixMode === 'nai') $('#naiToolDock').classList.remove('hidden');
    $('#naiMaskCanvas').style.pointerEvents = 'auto';
    redrawMask();
    syncStudioSaveBtn();
  }

  async function applyActiveCand() {
    if (!activeCand) return;
    const r = await api('nai_apply', activeCand.cand_id);
    if (!r.ok) { toast(r.why || '저장 실패', 'bad'); return; }
    delete $('#naiBaseImg').dataset.origSrc;
    activeCand = null;
    cands = [];
    strokes = [];
    strokesRedo = [];
    $('#naiResultSec').classList.add('hidden');
    $('#naiAfterClip').classList.add('hidden');
    $('#naiDivider').classList.add('hidden');
    if ($('#naiPillBefore')) $('#naiPillBefore').classList.add('hidden');
    if ($('#naiPillAfter')) $('#naiPillAfter').classList.add('hidden');
    if ($('#naiToolDock') && APP.curPath && fixMode === 'nai') $('#naiToolDock').classList.remove('hidden');
    $('#naiMaskCanvas').style.pointerEvents = 'auto';
    $('#naiBaseImg').src = r.raw_url;
    redrawMask();
    if (window.BRUSH && APP.curPath) await window.BRUSH.loadImage(APP.curPath, true);
    if (window.LIQUIFY && APP.curPath) await window.LIQUIFY.loadImage(APP.curPath, true);
    if (window.DEFORM && APP.curPath) await window.DEFORM.loadImage(APP.curPath, true);
    if (window.FILTER && APP.curPath) await window.FILTER.loadImage(APP.curPath, true);
    await refreshFiles();
    syncStudioSaveBtn();
    toast('원본에 수정본을 저장했어요 (원본은 이전\\찐빠보정에 백업됨)', 'good');
  }

  async function saveNewActiveCand() {
    if (!activeCand) return;
    const r = await api('nai_save_new', activeCand.cand_id, APP.recursive);
    if (!r || r.cancelled) return;
    if (!r.ok) { toast(r.why || '새 파일 저장 실패', 'bad'); return; }
    if (r.sources) APP.sources = r.sources;
    _keepCandsOnRefresh = true;
    try {
      await refreshFiles(APP.activeSid);
    } finally {
      _keepCandsOnRefresh = false;
    }
    toast(`'${r.name}' 새 파일로 저장했어요`, 'good');
  }

  function syncCurCheckBtn() {
    const b = $('#btnNaiChkCur');
    if (!b) return;
    if (!APP.curPath) { b.classList.add('hidden'); return; }
    b.classList.remove('hidden');
    const on = APP.checked.has(APP.curPath);
    b.classList.toggle('btn-good', on);
    b.textContent = on ? '✓ 체크됨 (C)' : '체크 (C)';
  }

  function toggleCheckCurrent(stepNext = false) {
    if (!APP.curPath) return;
    if (APP.checked.has(APP.curPath)) APP.checked.delete(APP.curPath);
    else APP.checked.add(APP.curPath);
    $$('#naiStrip .fth').forEach(el => el.classList.toggle('checked', APP.checked.has(el.dataset.path)));
    onCheckedChanged();
    if (stepNext && APP.files.length > 1) {
      const idx = APP.files.findIndex(f => f.path === APP.curPath);
      if (idx >= 0 && idx + 1 < APP.files.length) selectPath(APP.files[idx + 1].path);
    }
  }

  function onKeyDown(e) {
    // 포토샵과 같은 확대·축소 단축키: Ctrl + (+ / −) 확대·축소, Ctrl + 0 화면 맞춤 (어느 편집 모드에서나)
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key;
      if (k === '+' || k === '=' || k === '-' || k === '_' || k === '0') {
        const v = getActiveViewState();
        if (v) {
          e.preventDefault();
          const nv = k === '0' ? { scale: 1, tx: 0, ty: 0 }
            : zoomStep(v, v.scale * ((k === '-' || k === '_') ? 1 / 1.25 : 1.25), null, null);
          applyViewStateToMode(fixMode === 'shine' ? 'brush' : fixMode, nv);
        }
        return;
      }
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyC') {
      e.preventDefault();
      toggleCheckCurrent(e.shiftKey);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA' && APP.files.length) {
      e.preventDefault();
      const paths = APP.files.filter(f => !APP.excluded.has(f.path)).map(f => f.path);
      const allOn = paths.every(p => APP.checked.has(p));
      paths.forEach(p => { if (allOn) APP.checked.delete(p); else APP.checked.add(p); });
      $$('#naiStrip .fth').forEach(el => el.classList.toggle('checked', APP.checked.has(el.dataset.path)));
      onCheckedChanged();
      toast(allOn ? '전체 체크를 해제했어요' : `${paths.length}장 전체 체크했어요`);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') {
      e.preventDefault();
      saveAllStudioEdits();
      return;
    }
    if (fixMode === 'deform' && window.DEFORM && window.DEFORM.onKeyDown(e)) return;
    if (fixMode === 'liquify' && window.LIQUIFY && window.LIQUIFY.onKeyDown(e)) return;
    if ((fixMode === 'brush' || fixMode === 'shine') && window.BRUSH && window.BRUSH.onKeyDown(e)) return;
    if (fixMode === 'filter' && window.FILTER && window.FILTER.onKeyDown(e)) return;
    if ((e.code === 'KeyP' || e.code === 'Backslash') && activeCand) { e.preventDefault(); zoomer.setHoldOrig(true); return; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); if (e.shiftKey) maskRedo(); else maskUndo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') { e.preventDefault(); maskRedo(); return; }
    if (e.code === 'BracketLeft') { const v = parseInt($('#naiBrushSize').value, 10); const stp = v <= 20 ? 2 : (v <= 80 ? 6 : 15); $('#naiBrushSize').value = Math.max(4, v - stp); if (window.syncRangeFill) window.syncRangeFill($('#naiBrushSize')); if (window._updNaiBrushCur) window._updNaiBrushCur(); return; }
    if (e.code === 'BracketRight') { const v = parseInt($('#naiBrushSize').value, 10); const stp = v < 20 ? 2 : (v < 80 ? 6 : 15); $('#naiBrushSize').value = Math.min(300, v + stp); if (window.syncRangeFill) window.syncRangeFill($('#naiBrushSize')); if (window._updNaiBrushCur) window._updNaiBrushCur(); return; }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const idx = APP.files.findIndex(f => f.path === APP.curPath);
      if (idx < 0) return;
      const nxt = APP.files[(idx + (e.key === 'ArrowRight' ? 1 : -1) + APP.files.length) % APP.files.length];
      if (nxt && nxt.path !== APP.curPath) {
        e.preventDefault();
        confirmDiscardIfDirty().then(ok => { if (ok) selectPath(nxt.path); });
      }
    }
  }

  function reloadImage(path, rawUrl) {
    if (APP.curPath === path && rawUrl) {
      $('#naiBaseImg').src = rawUrl;
    }
  }

  function onCheckedChanged() {
    const curSet = new Set((APP.files || []).map(f => f.path));
    let cnt = 0;
    APP.checked.forEach(p => { if (curSet.has(p)) cnt++; });
    const btn = $('#btnOpenNaiMacro');
    if (btn) btn.textContent = cnt > 0 ? `일괄 매크로… (${cnt})` : '일괄 매크로…';
    const topBtn = $('#btnTopNaiMacro');
    if (topBtn) {
      const sp = topBtn.querySelector('span');
      const txt = cnt > 0 ? `NAI 매크로 (${cnt})` : 'NAI 매크로';
      if (sp) sp.textContent = txt; else topBtn.textContent = txt;
    }
    syncCurCheckBtn();
  }

  function getMacroPools() {
    const all = (APP.files || []).filter(f => !APP.excluded.has(f.path)).map(f => f.path);
    const allSet = new Set(all);
    const checked = [...APP.checked].filter(p => allSet.has(p));
    const lbl = (window.CULL && window.CULL.getLabeledSets) ? window.CULL.getLabeledSets() : { pick: [], bcut: [], reject: [] };
    return {
      checked,
      pick: (lbl.pick || []).filter(p => allSet.has(p)),
      bcut: (lbl.bcut || []).filter(p => allSet.has(p)),
      reject: (lbl.reject || []).filter(p => allSet.has(p)),
      all,
    };
  }

  function renderMacroChips() {
    const box = $('#nmMacroChips');
    if (!box) return;
    box.innerHTML = '';
    const names = Object.keys(naiMacros);
    if (!names.length) {
      box.innerHTML = '<div class="tiny">자주 쓰는 조합(예: 1차 NAI5 4장, 2차 NAI4.5 i2i 3장)을 [+ 매크로 저장]해 원클릭 전환하세요.</div>';
      return;
    }
    names.forEach(name => {
      const m = naiMacros[name] || {};
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nai-p-chip' + (curMacro === name ? ' active' : '');
      const tag = `${shortModelLabel(m.model_id)} · ${m.action_mode === 'txt2img' ? '새로' : 'i2i'}×${m.per_count || 3}`;
      b.title = `${name} (${tag})`;
      b.innerHTML = '<span class="np-name"></span><span class="np-mod"></span><span class="np-del" title="삭제">×</span>';
      b.querySelector('.np-name').textContent = name;
      b.querySelector('.np-mod').textContent = tag;
      b.onclick = e => {
        if (e.target.classList.contains('np-del')) {
          deleteMacro(name);
          return;
        }
        applyMacroRecipe(name);
      };
      box.appendChild(b);
    });
  }

  function applyMacroRecipe(name) {
    const m = naiMacros[name];
    if (!m) return;
    curMacro = name;
    if ($('#nmPreset')) {
      const hasPr = m.preset && naiPresets[m.preset];
      $('#nmPreset').value = hasPr ? m.preset : '__current__';
    }
    if ($('#nmModel') && m.model_id) $('#nmModel').value = m.model_id;
    setNmAction(m.action_mode || 'i2i');
    if ($('#nmTagMode') && m.tag_mode) $('#nmTagMode').value = m.tag_mode;
    setNmPerCount(m.per_count || 3);
    if ($('#nmStrength') && m.strength != null) {
      $('#nmStrength').value = m.strength;
      $('#vNmStr').textContent = Number(m.strength).toFixed(2);
      if (window.syncRangeFill) window.syncRangeFill($('#nmStrength'));
    }
    if ($('#nmScale') && m.scale != null) $('#nmScale').value = m.scale;
    if ($('#nmSteps') && m.steps != null) $('#nmSteps').value = m.steps;
    if ($('#nmGenSize') && m.gen_size) $('#nmGenSize').value = m.gen_size;
    renderMacroChips();
    updateMacroSummary();
  }

  async function saveMacroRecipe() {
    const name = await ask('매크로 저장', '현재 일괄 재생성 설정(프리셋·모델·방식·장수·강도)을 매크로로 저장합니다.', { input: true, def: curMacro || '' });
    if (!name || !name.trim()) return;
    const n = name.trim();
    const pr = $('#nmPreset') ? $('#nmPreset').value : '__current__';
    const data = {
      preset: pr === '__current__' ? '' : pr,
      model_id: $('#nmModel') ? $('#nmModel').value : 'nai-diffusion-5-full',
      action_mode: nmAction,
      tag_mode: $('#nmTagMode') ? $('#nmTagMode').value : 'preset_plus_char',
      per_count: parseInt($('#nmPerCount').value, 10) || 3,
      strength: parseFloat($('#nmStrength').value) || 0.65,
      scale: parseFloat($('#nmScale').value) || 5.0,
      steps: parseInt($('#nmSteps').value, 10) || 28,
      gen_size: $('#nmGenSize') ? $('#nmGenSize').value : 'same',
    };
    const r = await api('nai_save_macro', n, data);
    if (r && r.ok) {
      naiMacros = r.macros || naiMacros;
      curMacro = n;
      renderMacroChips();
      toast(`'${n}' 매크로를 저장했어요`, 'good');
    }
  }

  async function deleteMacro(name) {
    const ok = await ask('매크로 삭제', `'${name}' 매크로를 삭제할까요?`, { okText: '삭제' });
    if (!ok) return;
    const r = await api('nai_delete_macro', name);
    naiMacros = (r && r.macros) || {};
    if (curMacro === name) curMacro = null;
    renderMacroChips();
  }

  function setNmAction(act) {
    nmAction = (act === 'txt2img' ? 'txt2img' : 'i2i');
    $$('#nmActionSeg button').forEach(b => b.classList.toggle('active', b.dataset.act === nmAction));
    if ($('#nmI2iBox')) $('#nmI2iBox').classList.toggle('hidden', nmAction !== 'i2i');
    if ($('#nmT2iBox')) $('#nmT2iBox').classList.toggle('hidden', nmAction !== 'txt2img');
  }

  function setNmPerCount(n) {
    const v = Math.max(1, Math.min(100, parseInt(n, 10) || 1));
    if ($('#nmPerCount')) $('#nmPerCount').value = v;
    updateMacroSummary();
  }

  let _probeSeq = 0;
  async function probeMacroMeta(paths) {
    const el = $('#nmSourceHint');
    if (!el) return;
    if (!paths || !paths.length) {
      el.style.color = '';
      el.textContent = '필름스트립 오른쪽 위 체크(✓) 또는 셀렉 탭의 채택·탈락 항목을 한 번에 돌립니다.';
      return;
    }
    const seq = ++_probeSeq;
    el.style.color = '';
    el.textContent = `원본 캐릭터 태그 확인 중… (${paths.length}장)`;
    try {
      const r = await api('nai_macro_probe', paths);
      if (seq !== _probeSeq) return;
      if (!r) return;
      if (r.missing === 0) {
        el.style.color = 'var(--good, #28CD41)';
        el.textContent = `✓ ${r.ok}장 모두 원본 캐릭터 태그 확인됨` + (r.from_backup ? ` (이전 백업에서 ${r.from_backup}장 자동 복구)` : '');
      } else {
        el.style.color = 'var(--warn, #FF9500)';
        const sample = (r.missing_names || []).slice(0, 3).join(', ');
        el.textContent = `⚠ ${r.total}장 중 ${r.missing}장은 원본 태그 없음${sample ? ` (${sample})` : ''} — 엉뚱한 생성 방지를 위해 건너뜁니다.`;
      }
    } catch (_) {}
  }

  function updateMacroSummary() {
    const pools = getMacroPools();
    const mapLbl = { checked: '체크', pick: '셀렉 채택', bcut: '셀렉 B컷', reject: '셀렉 탈락', all: '전체' };
    $$('#nmSourceSeg button').forEach(b => {
      const k = b.dataset.src;
      const n = (pools[k] || []).length;
      b.textContent = `${mapLbl[k]} (${n})`;
      b.disabled = n === 0;
      b.classList.toggle('active', k === nmSource);
    });
    if ($('#btnNmClearChk')) $('#btnNmClearChk').classList.toggle('hidden', pools.checked.length === 0);
    const paths = pools[nmSource] || [];
    const per = Math.max(1, Math.min(100, parseInt($('#nmPerCount') ? $('#nmPerCount').value : '3', 10) || 1));
    const tot = paths.length * per;
    if ($('#nmSummary')) {
      $('#nmSummary').textContent = paths.length ? `${paths.length}장 × ${per}장 = 총 ${tot}장` : '대상 그림 없음';
    }
    if ($('#btnNmStart')) {
      $('#btnNmStart').disabled = tot === 0;
      $('#btnNmStart').textContent = tot ? `재생성 시작 (${tot}장)` : '재생성 시작';
    }
    if ($('#btnNmExportQueue')) {
      $('#btnNmExportQueue').disabled = tot === 0;
    }
    probeMacroMeta(paths);
  }

  function openMacroModal(from = 'nai') {
    const pools = getMacroPools();
    if (from === 'cull') {
      if (pools.pick.length) nmSource = 'pick';
      else if (pools.reject.length) nmSource = 'reject';
      else if (pools.bcut.length) nmSource = 'bcut';
      else nmSource = 'all';
    } else {
      if (pools.checked.length) nmSource = 'checked';
      else if (pools.pick.length) nmSource = 'pick';
      else if (pools.reject.length) nmSource = 'reject';
      else nmSource = 'all';
    }

    const prSel = $('#nmPreset');
    const modSel = $('#nmModel');
    if (modSel) {
      modSel.innerHTML = naiModels.map(m => `<option value="${m.id}">${m.name}</option>`).join('');
      if ($('#naiModel')) modSel.value = $('#naiModel').value;
    }
    if (prSel) {
      const names = Object.keys(naiPresets);
      prSel.innerHTML = '<option value="__current__">현재 화면 프롬프트 그대로</option>' +
        names.map(n => `<option value="${n.replace(/"/g, '&quot;')}">${n} (${shortModelLabel(naiPresets[n].model)})</option>`).join('');
      if (curPreset && naiPresets[curPreset]) {
        prSel.value = curPreset;
        if (modSel && naiPresets[curPreset].model) modSel.value = naiPresets[curPreset].model;
      }
    }
    if ($('#nmStrength') && $('#naiStrength')) {
      $('#nmStrength').value = $('#naiStrength').value;
      $('#vNmStr').textContent = parseFloat($('#nmStrength').value).toFixed(2);
      if (window.syncRangeFill) window.syncRangeFill($('#nmStrength'));
    }
    if ($('#nmScale') && $('#naiScale')) $('#nmScale').value = $('#naiScale').value;
    if ($('#nmSteps') && $('#naiSteps')) $('#nmSteps').value = $('#naiSteps').value;
    if ($('#nmGenSize') && $('#naiGenSize')) $('#nmGenSize').value = $('#naiGenSize').value;
    if ($('#nmOutDir')) $('#nmOutDir').value = nmOutDir;

    renderMacroChips();
    setNmAction(nmAction);
    updateMacroSummary();
    $('#naiMacroScrim').classList.add('show');
  }

  function bindMacroModal() {
    const closeNm = () => $('#naiMacroScrim') && $('#naiMacroScrim').classList.remove('show');
    if ($('#btnNmClose')) $('#btnNmClose').onclick = closeNm;
    if ($('#btnNmCancel')) $('#btnNmCancel').onclick = closeNm;
    if ($('#naiMacroScrim')) {
      let downOnScrim = false;
      $('#naiMacroScrim').onpointerdown = e => { downOnScrim = (e.target === $('#naiMacroScrim')); };
      $('#naiMacroScrim').onclick = e => { if (downOnScrim && e.target === $('#naiMacroScrim')) closeNm(); downOnScrim = false; };
    }
    if ($('#btnNmSaveMacro')) $('#btnNmSaveMacro').onclick = saveMacroRecipe;

    $$('#nmSourceSeg button').forEach(b => {
      b.onclick = () => { nmSource = b.dataset.src; updateMacroSummary(); };
    });
    if ($('#btnNmClearChk')) {
      $('#btnNmClearChk').onclick = () => {
        APP.checked.clear();
        $$('#naiStrip .fth').forEach(el => el.classList.remove('checked'));
        onCheckedChanged();
        if (nmSource === 'checked') nmSource = 'all';
        updateMacroSummary();
      };
    }
    if ($('#nmPreset')) {
      $('#nmPreset').onchange = () => {
        const v = $('#nmPreset').value;
        if (v !== '__current__' && naiPresets[v] && naiPresets[v].model && $('#nmModel')) {
          $('#nmModel').value = naiPresets[v].model;
        }
      };
    }
    $$('#nmActionSeg button').forEach(b => {
      b.onclick = () => setNmAction(b.dataset.act);
    });
    if ($('#nmStrength')) {
      $('#nmStrength').oninput = e => { $('#vNmStr').textContent = parseFloat(e.target.value).toFixed(2); };
    }
    if ($('#nmPerCount')) {
      $('#nmPerCount').oninput = () => updateMacroSummary();
      $('#nmPerCount').onchange = e => setNmPerCount(e.target.value);
    }
    if ($('#btnNmPickDir')) {
      $('#btnNmPickDir').onclick = async () => {
        const d = await api('pick_out_dir');
        if (d) { nmOutDir = d; $('#nmOutDir').value = d; }
      };
    }
    if ($('#btnNmClearDir')) {
      $('#btnNmClearDir').onclick = () => { nmOutDir = ''; $('#nmOutDir').value = ''; };
    }
    if ($('#btnNmStart')) {
      $('#btnNmStart').onclick = startMacroRun;
    }
    if ($('#btnNmExportQueue')) {
      $('#btnNmExportQueue').onclick = exportAutoSaverQueue;
    }
  }

  async function exportAutoSaverQueue() {
    const pools = getMacroPools();
    const paths = pools[nmSource] || [];
    if (!paths.length) { toast('대기열로 내보낼 대상 그림이 없어요', 'bad'); return; }

    const prName = $('#nmPreset') ? $('#nmPreset').value : '__current__';
    const prObj = (prName !== '__current__' && naiPresets[prName]) ? naiPresets[prName] : null;
    const modelId = $('#nmModel') ? $('#nmModel').value : 'nai-diffusion-5-full';
    const prompt = prObj ? (prObj.prompt || '') : ($('#naiPrompt') ? $('#naiPrompt').value : '');
    const uc = prObj ? (prObj.uc || '') : ($('#naiUc') ? $('#naiUc').value : '');
    const label = prObj ? prName : shortModelLabel(modelId);
    const perCount = Math.max(1, Math.min(100, parseInt($('#nmPerCount').value, 10) || 1));

    const btn = $('#btnNmExportQueue');
    if (btn) btn.disabled = true;
    try {
      const r = await api('nai_export_queue', {
        paths,
        tag_mode: $('#nmTagMode') ? $('#nmTagMode').value : 'preset_plus_char',
        per_count: perCount,
        prompt,
        uc,
        char_prompts: charPrompts.filter(c => (c.prompt && c.prompt.trim()) || (c.uc && c.uc.trim())),
        references: (prObj && Array.isArray(prObj.references) && prObj.references.length)
          ? prObj.references
          : (window.NAI_REFS ? window.NAI_REFS.normalizeList(refImages) : []),
        model_id: modelId,
        scale: parseFloat($('#nmScale').value) || 5.0,
        steps: parseInt($('#nmSteps').value, 10) || 28,
        gen_size: $('#nmGenSize') ? $('#nmGenSize').value : 'same',
        label,
      });
      if (!r || r.cancelled) return;
      if (!r.ok) { toast(r.why || '대기열 저장 실패', 'bad'); return; }
      const extra = r.skipped ? ` · 태그 누락 ${r.skipped}장 제외` : '';
      const dir = r.path ? r.path.replace(/[\\/][^\\/]+$/, '') : '';
      toast(`오토세이버 대기열 저장 완료! (${r.total}컷 × ${r.per_count}장${extra})`, 'good', dir ? {
        label: '폴더 열기',
        run: () => api('open_folder', dir),
      } : null);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function startMacroRun() {
    const pools = getMacroPools();
    const paths = pools[nmSource] || [];
    if (!paths.length) { toast('재생성할 대상 그림이 없어요', 'bad'); return; }

    const prName = $('#nmPreset') ? $('#nmPreset').value : '__current__';
    const prObj = (prName !== '__current__' && naiPresets[prName]) ? naiPresets[prName] : null;
    const modelId = $('#nmModel') ? $('#nmModel').value : 'nai-diffusion-5-full';
    const prompt = prObj ? (prObj.prompt || '') : ($('#naiPrompt') ? $('#naiPrompt').value : '');
    const uc = prObj ? (prObj.uc || '') : ($('#naiUc') ? $('#naiUc').value : '');
    const label = prObj ? prName : shortModelLabel(modelId);
    const perCount = Math.max(1, Math.min(100, parseInt($('#nmPerCount').value, 10) || 3));

    const req = {
      paths,
      action_mode: nmAction,
      tag_mode: $('#nmTagMode') ? $('#nmTagMode').value : 'preset_plus_char',
      per_count: perCount,
      prompt,
      uc,
      char_prompts: charPrompts.filter(c => (c.prompt && c.prompt.trim()) || (c.uc && c.uc.trim())),
      references: (prObj && Array.isArray(prObj.references) && prObj.references.length)
        ? prObj.references
        : (window.NAI_REFS ? window.NAI_REFS.normalizeList(refImages) : []),
      model_id: modelId,
      strength: parseFloat($('#nmStrength').value) || 0.65,
      scale: parseFloat($('#nmScale').value) || 5.0,
      steps: parseInt($('#nmSteps').value, 10) || 28,
      gen_size: $('#nmGenSize') ? $('#nmGenSize').value : 'same',
      out_dir: nmOutDir || '',
      label,
    };

    $('#naiMacroScrim').classList.remove('show');
    showRunModal(`NAI 일괄 재생성 (${label} · 총 ${paths.length * perCount}장)`);
    if ($('#btnRunCancel')) {
      $('#btnRunCancel').onclick = () => {
        $('#btnRunCancel').disabled = true;
        $('#btnRunCancel').textContent = '중지 요청 중…';
        api('nai_cancel');
      };
    }

    const r = await api('nai_macro_run', req);
    if (!r || !r.ok) {
      $('#runScrim').classList.remove('show');
      toast((r && r.why) || '일괄 재생성을 시작하지 못했어요', 'bad');
    }
  }

  window.onNaiMacroProgress = d => {
    if (!d) return;
    const pct = d.total ? Math.round((d.n / d.total) * 100) : 0;
    $('#runFill').style.width = pct + '%';
    $('#runCur').textContent = d.current || '';
    $('#runStat').textContent = d.failed ? `${d.done}완료 / ${d.failed}실패 (총 ${d.total})` : `${d.n} / ${d.total}`;
    if (d.eta != null && d.eta > 0) {
      const sec = Math.ceil(d.eta);
      $('#runEta').textContent = sec >= 60 ? `남은 시간 약 ${Math.floor(sec / 60)}분 ${sec % 60}초` : `남은 시간 약 ${sec}초`;
    }
  };

  window.onNaiMacroDone = st => {
    if (!st) return;
    $('#runFill').style.width = '100%';
    $('#runTitle').textContent = st.cancelled ? '일괄 재생성 중지됨' : '일괄 재생성 완료!';
    $('#runEta').textContent = `${(st.elapsed || 0).toFixed(1)}초 소요`;
    const lines = [
      `생성 완료: ${st.done || 0}장 · 실패: ${st.failed || 0}장`,
      `저장 위치: ${st.out_dir || ''}`,
    ];
    if (st.errors && st.errors.length) lines.push('\n[오류]\n' + st.errors.join('\n'));
    $('#runLog').classList.remove('hidden');
    $('#runLog').textContent = lines.join('\n');

    const foot = $('#runFoot');
    foot.innerHTML = '';
    if (st.done > 0 && st.out_dir) {
      const bCull = document.createElement('button');
      bCull.className = 'btn btn-primary';
      bCull.textContent = '결과 폴더 셀렉으로 열기 →';
      bCull.onclick = () => {
        $('#runScrim').classList.remove('show');
        if (window.openFolderInCull) window.openFolderInCull(st.out_dir);
      };
      foot.appendChild(bCull);

      const bOpen = document.createElement('button');
      bOpen.className = 'btn';
      bOpen.textContent = '폴더 열기';
      bOpen.onclick = () => api('open_folder', st.out_dir);
      foot.appendChild(bOpen);
    }
    const bClose = document.createElement('button');
    bClose.className = 'btn';
    bClose.textContent = '닫기';
    bClose.onclick = () => $('#runScrim').classList.remove('show');
    foot.appendChild(bClose);
  };

  return {
    init,
    setFixMode,
    syncTopModeHighlight,
    confirmDiscardIfDirty,
    onEnter: () => { selectPath(APP.curPath, false); onCheckedChanged(); },
    onFilesChanged: () => {
      if (APP.tab === 'nai' && !_keepCandsOnRefresh && _loadedPath !== APP.curPath) {
        selectPath(APP.curPath, false);
      }
      onCheckedChanged();
    },
    onCheckedChanged,
    openMacroModal,
    updateKeyStatus,
    selectPath,
    getLoadedPath: () => _loadedPath,
    reloadImage,
    setHoldOrig: on => {
      if (fixMode === 'deform' && window.DEFORM) window.DEFORM.setHoldOrig(on);
      else if (fixMode === 'liquify' && window.LIQUIFY) window.LIQUIFY.setHoldOrig(on);
      else if ((fixMode === 'brush' || fixMode === 'shine') && window.BRUSH) window.BRUSH.setHoldOrig(on);
      else if (fixMode === 'filter' && window.FILTER) window.FILTER.setHoldOrig(on);
      else if (zoomer) zoomer.setHoldOrig(on);
    },
    onKeyDown,
    addRefFiles: async (filesOrPaths = {}) => {
      if (!window.NAI_REFS) return false;
      let added = 0;
      if (Array.isArray(filesOrPaths.paths) && filesOrPaths.paths.length) {
        added = window.NAI_REFS.addPathsTo(refImages, filesOrPaths.paths, 16);
      } else if (filesOrPaths.files && filesOrPaths.files.length) {
        added = await window.NAI_REFS.ingestBlobFilesTo(refImages, filesOrPaths.files, 16);
      }
      if (added > 0) {
        renderNaiRefImages();
        saveBaseSoon();
        renderNaiPresets();
        toast(`레퍼런스 이미지 ${added}장을 추가했어요`, 'good');
        return true;
      }
      return false;
    },
  };
})();
