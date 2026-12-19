"""보정 작업실 — 출력(NAI 오토세이버 Direct API 통합 + 다중 API 병렬 출력 스튜디오).

지원 기능:
1. 다중 NAI API 키 관리 (프로그램\\nai_keys.json, 깃허브 제외) + 활성 키 수만큼 동시 병렬 생성
   - 키별 독립 3~10초 랜덤 쉬는 시간 유지 (계정별 스로틀링 방지 + N배 속도 가속)
   - 특정 키 401/402 오류 시 해당 키만 자동 일시중지하고 나머지 정상 키로 작업 완주
2. 6개 서브모드 + 설정:
   - 바로 생성 (단독 프롬프트 연속/장수 지정 생성, 시드 고정, 다중 캐릭터 블록)
   - 조합 생성기 (캐릭터·배경·표정, 2인 짝 ref/noSolo/members, source#/target#/mutual#, 이름 규칙)
   - 대기열 (NAI-Auto-Saver queueSchemaVersion=3 100% 호환, 공통 Base, 돌아가며 조금씩 뽑기, 폴더 스캔, 이어서 생성)
   - 폴더 i2i (폴더 그림 메타 추출 + 프롬프트 대기열 매칭 + 베이스/부정 유지·덧붙이기·바꾸기·뺄 태그 + _i2i 이어하기)
   - 기록 재생성 (셀렉 라벨·캐릭터별 시드 고정 재생성, 요청 미리보기, 3장 시험, 원본 비교, [2] 무덮어쓰기)
   - 프롬프트 메모 (메모장 + 최근 삭제 복원 + 가져오기/내보내기)
   - 저장·생성 설정 (무손실 WebP EXIF+스텔스 / PNG, 날짜별·캐릭터별 자동 폴더, 2시간마다 10분 길게 쉬기)
"""
import base64
from collections import OrderedDict
import concurrent.futures
import copy
import gzip
import hashlib
import io
import json
import math
import os
import random
import re
import struct
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile

import numpy as np
from PIL import Image, ImageOps

import nai

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS_FILE = os.path.join(HERE, 'nai_keys.json')
STATE_FILE = os.path.join(HERE, 'output_state.json')

_FILE_LOCK = threading.RLock()
_SAVE_LOCK = threading.Lock()

OUTPUT_MODELS = [
    {'id': 'nai-diffusion-5-full', 'label': 'V5 Full · Effort High', 'family': 'v5', 'v4': True},
    {'id': 'nai-diffusion-5-full-medium', 'label': 'V5 Full · Effort Medium', 'family': 'v5', 'v4': True},
    {'id': 'nai-diffusion-5-curated', 'label': 'V5 Curated', 'family': 'v5', 'v4': True},
    {'id': 'nai-diffusion-4-5-full', 'label': 'V4.5 Full', 'family': 'v4.5', 'v4': True},
    {'id': 'nai-diffusion-4-5-curated', 'label': 'V4.5 Curated', 'family': 'v4.5', 'v4': True},
    {'id': 'nai-diffusion-4-full', 'label': 'V4 Full', 'family': 'v4', 'v4': True},
    {'id': 'nai-diffusion-4-curated-preview', 'label': 'V4 Curated', 'family': 'v4', 'v4': True},
    {'id': 'nai-diffusion-3', 'label': 'V3', 'family': 'v3', 'v4': False},
]
OUTPUT_MODEL_MAP = {m['id']: m for m in OUTPUT_MODELS}

RESOLUTIONS = {
    'portrait': {'width': 832, 'height': 1216, 'label': 'Normal 세로 (832×1216)', 'anlas': False},
    'landscape': {'width': 1216, 'height': 832, 'label': 'Normal 가로 (1216×832)', 'anlas': False},
    'square': {'width': 1024, 'height': 1024, 'label': 'Normal 정사각 (1024×1024)', 'anlas': False},
    'small-portrait': {'width': 512, 'height': 768, 'label': 'Small 세로 (512×768)', 'anlas': False},
    'small-landscape': {'width': 768, 'height': 512, 'label': 'Small 가로 (768×512)', 'anlas': False},
    'small-square': {'width': 640, 'height': 640, 'label': 'Small 정사각 (640×640)', 'anlas': False},
    'large-portrait': {'width': 1024, 'height': 1536, 'label': 'Large 세로 (1024×1536 · Anlas)', 'anlas': True},
    'large-landscape': {'width': 1536, 'height': 1024, 'label': 'Large 가로 (1536×1024 · Anlas)', 'anlas': True},
    'large-square': {'width': 1472, 'height': 1472, 'label': 'Large 정사각 (1472×1472 · Anlas)', 'anlas': True},
    'wallpaper-portrait': {'width': 1088, 'height': 1920, 'label': 'Wallpaper 세로 (1088×1920 · Anlas)', 'anlas': True},
    'wallpaper-landscape': {'width': 1920, 'height': 1088, 'label': 'Wallpaper 가로 (1920×1088 · Anlas)', 'anlas': True},
}
RESOLUTION_ALIASES = {
    '세로': 'portrait', '가로': 'landscape', '정사각': 'square', '정사각형': 'square',
    'normal-portrait': 'portrait', 'normal-landscape': 'landscape', 'normal-square': 'square',
}

SAMPLERS = [
    'k_euler_ancestral', 'k_euler', 'k_dpmpp_2s_ancestral',
    'k_dpmpp_2m', 'k_dpmpp_2m_sde', 'k_dpmpp_sde', 'ddim_v3',
]
NOISE_SCHEDULES = ['karras', 'exponential', 'polyexponential', 'native']

SCAN_SKIP_DIRS = {'_셀렉', '_휴지통', '_메타없음', '_검열', '_백업', '이전'}
WINDOWS_RESERVED = re.compile(r'^(con|prn|aux|nul|com[0-9]|lpt[0-9])$', re.I)


def _default_save_dir():
    dl = os.path.join(os.path.expanduser('~'), 'Downloads', 'NovelAI')
    return dl


def _read_json(path, default):
    with _FILE_LOCK:
        try:
            if os.path.exists(path):
                with open(path, encoding='utf-8') as f:
                    return json.load(f)
        except Exception:
            pass
    return json.loads(json.dumps(default))


def _write_json_atomic(path, data):
    with _FILE_LOCK:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = f'{path}.{os.getpid()}.{threading.get_ident()}.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))


# =====================================================================
# 1. 다중 NAI API 키 관리
# =====================================================================
_KEY_STATUS_CACHE = {}  # key_id -> {ok, tier, anlas, error, checked_at}


def mask_token(tok):
    s = (tok or '').strip()
    if len(s) <= 10:
        return '*' * len(s)
    return f'{s[:6]}…{s[-4:]}'


def _sync_legacy_single_key(keys):
    """찐빠보정·배경메우기(nai.load_key)도 첫 번째 활성 키를 자동 사용하도록 동기화."""
    first = next((k['token'] for k in keys if k.get('enabled', True) and k.get('token')), '')
    if not first and keys:
        first = keys[0].get('token', '')
    try:
        nai.save_key(first)
    except Exception:
        pass


def load_keys():
    raw = _read_json(KEYS_FILE, None)
    if not isinstance(raw, list):
        raw = []
        legacy = nai.load_key()
        if legacy:
            raw = [{'id': f'k_{uuid.uuid4().hex[:8]}', 'label': '계정 1', 'token': legacy, 'enabled': True}]
            _write_json_atomic(KEYS_FILE, raw)
    out = []
    seen_tok = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            continue
        tok = str(item.get('token') or '').strip()
        if not tok or tok in seen_tok:
            continue
        seen_tok.add(tok)
        kid = str(item.get('id') or f'k_{uuid.uuid4().hex[:8]}')
        lbl = str(item.get('label') or f'계정 {idx + 1}').strip()[:40] or f'계정 {idx + 1}'
        out.append({
            'id': kid,
            'label': lbl,
            'token': tok,
            'enabled': bool(item.get('enabled', True)),
        })
    return out


def save_keys(keys):
    clean = []
    seen_tok = set()
    for idx, item in enumerate(keys or []):
        if not isinstance(item, dict):
            continue
        tok = str(item.get('token') or '').strip()
        if not tok or tok in seen_tok:
            continue
        seen_tok.add(tok)
        kid = str(item.get('id') or f'k_{uuid.uuid4().hex[:8]}')
        lbl = str(item.get('label') or f'계정 {len(clean) + 1}').strip()[:40] or f'계정 {len(clean) + 1}'
        clean.append({
            'id': kid,
            'label': lbl,
            'token': tok,
            'enabled': bool(item.get('enabled', True)),
        })
    _write_json_atomic(KEYS_FILE, clean)
    _sync_legacy_single_key(clean)
    return clean


def _store_key_status(key_id, res):
    st = {
        'ok': bool(res.get('ok')),
        'tier': res.get('tier'),
        'tierNum': res.get('tierNum'),
        'active': res.get('active'),
        'anlas': res.get('anlas'),
        'fixedAnlas': res.get('fixedAnlas'),
        'paidAnlas': res.get('paidAnlas'),
        'v5': res.get('v5'),
        'error': res.get('error'),
        'checked_at': int(time.time()),
    }
    _KEY_STATUS_CACHE[key_id] = st
    return st


def public_keys(keys=None):
    ks = load_keys() if keys is None else keys
    out = []
    for k in ks:
        st = _KEY_STATUS_CACHE.get(k['id']) or {}
        out.append({
            'id': k['id'],
            'label': k['label'],
            'masked': mask_token(k['token']),
            'enabled': bool(k.get('enabled', True)),
            'ok': st.get('ok'),
            'tier': st.get('tier'),
            'tierNum': st.get('tierNum'),
            'active': st.get('active'),
            'anlas': st.get('anlas'),
            'fixedAnlas': st.get('fixedAnlas'),
            'paidAnlas': st.get('paidAnlas'),
            'v5': st.get('v5'),
            'error': st.get('error'),
            'checked_at': st.get('checked_at'),
        })
    return out


def add_keys_from_input(raw_tokens, base_label=''):
    """줄바꿈·쉼표·공백으로 여러 API 토큰을 한 번에 붙여넣어도 전부 등록."""
    ks = load_keys()
    existing = {k['token'] for k in ks}
    parts = [p.strip() for p in re.split(r'[\s,;]+', str(raw_tokens or '')) if p.strip()]
    added = []
    for idx, tok in enumerate(parts):
        if tok in existing:
            continue
        existing.add(tok)
        num = len(ks) + 1
        if base_label and len(parts) == 1:
            lbl = base_label.strip()[:40]
        elif base_label:
            lbl = f'{base_label.strip()[:32]} {idx + 1}'
        else:
            lbl = f'계정 {num}'
        entry = {'id': f'k_{uuid.uuid4().hex[:8]}', 'label': lbl, 'token': tok, 'enabled': True}
        ks.append(entry)
        added.append(entry)
    save_keys(ks)
    if added:
        test_keys([e['id'] for e in added])
    return dict(ok=True, added=len(added), keys=public_keys(ks))


def update_key_entry(key_id, label=None, enabled=None, token=None):
    ks = load_keys()
    hit = False
    for k in ks:
        if k['id'] == key_id:
            if label is not None:
                k['label'] = str(label).strip()[:40] or k['label']
            if enabled is not None:
                k['enabled'] = bool(enabled)
            if token is not None and str(token).strip():
                k['token'] = str(token).strip()
                _KEY_STATUS_CACHE.pop(key_id, None)
            hit = True
            break
    if hit:
        save_keys(ks)
    return dict(ok=hit, keys=public_keys(ks))


def remove_key_entry(key_id):
    ks = [k for k in load_keys() if k['id'] != key_id]
    _KEY_STATUS_CACHE.pop(key_id, None)
    save_keys(ks)
    return dict(ok=True, keys=public_keys(ks))


def test_keys(key_ids=None):
    ks = load_keys()
    targets = [k for k in ks if (not key_ids or k['id'] in key_ids)]
    if not targets:
        return dict(ok=True, keys=public_keys(ks))

    def _check(k):
        res = nai.test_connection(k['token'])
        _store_key_status(k['id'], res)
        return k['id']

    with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(targets))) as ex:
        list(ex.map(_check, targets))
    return dict(ok=True, keys=public_keys(ks))


# =====================================================================
# 2. 상태 저장소 (output_state.json) — 복수 대기열(queues) + 단일 queue 하위 호환
# =====================================================================
def default_queue_options():
    return {
        'loop': False,
        'useGlobalBase': False,
        'globalBase': '',
        'globalBaseNegative': '',
        'namePattern': '',
        'groupFirst': 'char',
        'progress': {},
        'runOrder': 'each',     # 'each' | 'turns'
        'turnSize': 5,
        'charSort': '',
        'defaultModel': 'nai-diffusion-5-full',
        'defaultResolution': 'landscape',
        'defaultSteps': 28,
        'defaultGuidance': 5.0,
        'defaultSampler': 'k_euler_ancestral',
        'defaultNoiseSchedule': 'karras',
        'defaultCfgRescale': 0.0,
        'references': [],
        'useAutoReferences': False,
    }


def _infer_queue_name(items, idx=0):
    items = items if isinstance(items, list) else []
    if not items:
        return f'대기열 {idx + 1}'
    chars = []
    for it in items:
        if not isinstance(it, dict):
            continue
        axes = it.get('axes') if isinstance(it.get('axes'), dict) else {}
        ch = str(axes.get('char') or it.get('folderName') or extract_char_from_title(it.get('title') or '') or '').strip()
        if ch and ch not in chars:
            chars.append(ch)
            if len(chars) >= 3:
                break
    if chars:
        label = ', '.join(chars[:2]) + (' 외' if len(chars) > 2 else '')
        return f'대기열 {idx + 1} ({label})'
    return f'대기열 {idx + 1}'


def normalize_queue_slot(raw_q, idx=0, seen_ids=None):
    q = raw_q if isinstance(raw_q, dict) else {}
    opts = default_queue_options()
    if isinstance(q.get('options'), dict):
        opts.update(q['options'])
    if not isinstance(opts.get('progress'), dict):
        opts['progress'] = {}
    items = list(q.get('items')) if isinstance(q.get('items'), list) else []
    qid = str(q.get('id') or '').strip() or f'qs_{uuid.uuid4().hex[:10]}'
    if seen_ids is not None:
        while qid in seen_ids:
            qid = f'qs_{uuid.uuid4().hex[:10]}'
        seen_ids.add(qid)
    qname = str(q.get('name') or '').strip()[:120] or _infer_queue_name(items, idx)
    sub = sanitize_folder_seg(q.get('saveSubfolder') or '')
    return {
        'id': qid,
        'name': qname,
        'enabled': bool(q.get('enabled', True)),
        'saveSubfolder': sub,
        'schemaVersion': 3,
        'items': items,
        'options': opts,
    }


def _sync_queues_in_state(state):
    raw_queues = state.get('queues')
    seen_ids = set()
    if isinstance(raw_queues, list) and len(raw_queues) > 0:
        norm_queues = [normalize_queue_slot(q, i, seen_ids) for i, q in enumerate(raw_queues)]
    else:
        legacy_q = state.get('queue') if isinstance(state.get('queue'), dict) else {}
        norm_queues = [normalize_queue_slot(legacy_q, 0, seen_ids)]

    state['queues'] = norm_queues
    act_id = str(state.get('activeQueueId') or '').strip()
    active_slot = next((q for q in norm_queues if q['id'] == act_id), None)
    if active_slot is None:
        active_slot = norm_queues[0]
        state['activeQueueId'] = active_slot['id']

    if state.get('multiQueueOrder') not in ('sequential', 'round_robin'):
        state['multiQueueOrder'] = 'sequential'
    state['multiQueueDeckCollapsed'] = bool(state.get('multiQueueDeckCollapsed', False))

    # 하위 호환용 단일 state['queue']를 현재 선택 대기열과 동기화
    state['queue'] = {
        'schemaVersion': 3,
        'items': active_slot['items'],
        'options': active_slot['options'],
    }
    return state


def default_state():
    return {
        'subTab': 'auto',
        'settings': {
            'saveDir': _default_save_dir(),
            'saveFormat': 'webp',       # 'auto' | 'webp' | 'png'
            'byDate': True,
            'byChar': True,
            'gapMin': 3.0,
            'gapMax': 10.0,
            'restEnabled': True,
            'restHours': 2.0,
            'restMinutes': 10,
            'soundNotify': True,
            'soundVolume': 0.6,
            'avgGenSec': 9.5,
            'autoSyncCull': True,
            'autoBackup': True,
            'protectAnlas': False,
        },
        'auto': {
            'saveName': '',
            'countMode': 'count',       # 'forever' | 'count'
            'count': 20,
            'seed': '',
            'model': 'nai-diffusion-5-full',
            'resolution': 'landscape',
            'steps': 28,
            'guidance': 5.0,
            'cfgRescale': 0.0,
            'sampler': 'k_euler_ancestral',
            'noiseSchedule': 'karras',
            'variety': False,
            'basePrompt': '',
            'baseNegativePrompt': '',
            'characters': [],           # [{prompt, uc, x, y}]
            'references': [],           # [{id, path, name, enabled, mode, strength, fidelity}]
        },
        'queues': [],
        'activeQueueId': '',
        'multiQueueOrder': 'sequential',  # 'sequential' | 'round_robin'
        'multiQueueDeckCollapsed': False,
        'queue': {
            'schemaVersion': 3,
            'items': [],
            'options': default_queue_options(),
        },
        'combo': {
            'base': '',
            'baseNeg': '',
            'count': '1',
            'split': '0',
            'chars': [],
            'bgs': [],
            'bgShared': True,
            'emoShared': False,
            'sharedExpressions': '',
            'naming': {
                'nameOrder': ['char', 'bg', 'emo'],
                'nameOn': {'char': True, 'bg': True, 'emo': True},
                'nameSep': '_',
                'loopOrder': ['char', 'bg', 'emo'],
                'template': '{캐릭터}_{배경} {표정}',
            },
            'excluded': [],
        },
        'i2i': {
            'folder': '',
            'promptQueueName': '',
            'promptQueueNames': [],
            'promptQueueMap': {},
            'model': 'nai-diffusion-4-5-full',
            'strength': 0.4,
            'noise': 0.0,
            'promptSource': 'image',    # 'image' | 'custom'
            'settingsSource': 'image',  # 'image' | 'custom'
            'seedSource': 'new',        # 'new' | 'image'
            'perImage': 1,
            'addBase': '',
            'addNegative': '',
            'baseMode': 'keep',         # 'keep' | 'add' | 'replace'
            'negMode': 'keep',
            'removeTags': '',
            'byModel': {},
            'suffix': '_i2i',
            'skipDone': True,
            'doneMap': {},              # folder_path -> [stem_or_filename, ...]
            'customSteps': 28,
            'customGuidance': 5.0,
            'customSampler': 'k_euler_ancestral',
            'references': [],
            'useAutoReferences': False,
        },
        'regen': {
            'labels': ['pick'],
            'chars': [],
            'layout': 'cull',           # 'cull' | 'char' | 'original'
            'folder': '',
            'variety': 'off',
            'skipDone': True,
            'modelMap': {},
            'doneMap': {},
            'references': [],
            'useAutoReferences': False,
        },
        'memos': {
            'schemaVersion': 1,
            'items': [],
        },
        'memoTrash': {
            'items': [],
        },
    }


def load_state():
    base = default_state()
    saved = _read_json(STATE_FILE, {})
    if isinstance(saved, dict):
        for k, v in base.items():
            if k in saved:
                if isinstance(v, dict) and isinstance(saved[k], dict):
                    merged = dict(v)
                    merged.update(saved[k])
                    if k == 'queue' and isinstance(v.get('options'), dict):
                        opts = dict(v['options'])
                        if isinstance(saved[k].get('options'), dict):
                            opts.update(saved[k]['options'])
                        merged['options'] = opts
                    base[k] = merged
                else:
                    base[k] = saved[k]
    return _sync_queues_in_state(base)


def save_state_patch(patch, from_client=False, running_mode=None):
    with _FILE_LOCK:
        cur = load_state()
        prev_prog_map = {
            q['id']: copy.deepcopy((q.get('options') or {}).get('progress') or {})
            for q in (cur.get('queues') or [])
            if isinstance(q, dict) and q.get('id')
        }
        has_queues_patch = isinstance(patch, dict) and isinstance(patch.get('queues'), list) and len(patch.get('queues')) > 0

        if isinstance(patch, dict):
            for k, v in patch.items():
                if k == 'queues':
                    if isinstance(v, list) and len(v) > 0:
                        seen_ids = set()
                        norm_list = [normalize_queue_slot(q, i, seen_ids) for i, q in enumerate(v)]
                        if from_client and running_mode == 'queue':
                            for q in norm_list:
                                if q['id'] in prev_prog_map:
                                    q['options']['progress'] = prev_prog_map[q['id']]
                        cur['queues'] = norm_list
                    continue
                if k == 'queue' and has_queues_patch:
                    # queues 배열이 함께 전달된 경우 _sync_queues_in_state가 activeQueue 기준으로 동기화함
                    continue
                if k in cur and isinstance(cur[k], dict) and isinstance(v, dict) and k not in ('memos', 'memoTrash'):
                    if k == 'queue':
                        act_id = cur.get('activeQueueId')
                        target_slot = next((q for q in (cur.get('queues') or []) if q['id'] == act_id), None)
                        if target_slot is None and cur.get('queues'):
                            target_slot = cur['queues'][0]
                        if target_slot is not None:
                            if 'items' in v and isinstance(v['items'], list):
                                target_slot['items'] = v['items']
                            if isinstance(v.get('options'), dict):
                                prev_prog = target_slot['options'].get('progress')
                                opts_patch = dict(v['options'])
                                if from_client and running_mode == 'queue':
                                    opts_patch.pop('progress', None)
                                target_slot['options'].update(opts_patch)
                                if from_client and running_mode == 'queue' and prev_prog is not None:
                                    target_slot['options']['progress'] = prev_prog
                    elif k in ('i2i', 'regen') and from_client:
                        v_clean = dict(v)
                        v_clean.pop('doneMap', None)
                        cur[k].update(v_clean)
                    else:
                        cur[k].update(v)
                else:
                    cur[k] = v

        _sync_queues_in_state(cur)
        _write_json_atomic(STATE_FILE, cur)
        if cur.get('settings', {}).get('autoBackup'):
            _maybe_write_autobackup(cur)
        return cur


def reset_queues_progress(queue_ids=None):
    """지정한 대기열 ID들(None이면 전체)의 진행도를 원자적으로 초기화."""
    with _FILE_LOCK:
        cur = load_state()
        target_set = set(queue_ids) if queue_ids is not None else None
        for q in (cur.get('queues') or []):
            if target_set is None or q.get('id') in target_set:
                q.setdefault('options', {})['progress'] = {}
        _sync_queues_in_state(cur)
        _write_json_atomic(STATE_FILE, cur)
        return cur


def record_queue_item_progress(queue_id, progress_key, target_count):
    """병렬 워커가 대기열 항목 1장을 완료했을 때 해당 대기열 슬롯의 progress를 원자적으로 +1."""
    with _FILE_LOCK:
        cur = load_state()
        queues = cur.get('queues') or []
        slot = next((q for q in queues if q.get('id') == queue_id), None)
        if slot is None:
            act_id = cur.get('activeQueueId')
            slot = next((q for q in queues if q.get('id') == act_id), queues[0] if queues else None)
        if slot is None:
            return 0
        opts = slot.setdefault('options', default_queue_options())
        prog = dict(opts.get('progress') or {})
        new_val = min(max(1, int(target_count or 1)), _num_int(prog.get(progress_key), 0) + 1)
        prog[progress_key] = new_val
        opts['progress'] = prog
        _sync_queues_in_state(cur)
        _write_json_atomic(STATE_FILE, cur)
        return new_val


_LAST_BACKUP_TS = 0.0


def _maybe_write_autobackup(state):
    global _LAST_BACKUP_TS
    now = time.time()
    if now - _LAST_BACKUP_TS < 60.0:
        return
    save_dir = (state.get('settings') or {}).get('saveDir') or ''
    if not save_dir or not os.path.isdir(save_dir):
        return
    _LAST_BACKUP_TS = now
    try:
        bk_dir = os.path.join(save_dir, '_백업')
        os.makedirs(bk_dir, exist_ok=True)
        day = time.strftime('%Y-%m-%d')
        bk_path = os.path.join(bk_dir, f'dearest-output-backup-{day}.json')
        payload = {
            'app': 'Dearest-Retouch-Output',
            'exportedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            'queues': state.get('queues'),
            'activeQueueId': state.get('activeQueueId'),
            'multiQueueOrder': state.get('multiQueueOrder'),
            'queue': state.get('queue'),
            'combo': state.get('combo'),
            'memos': state.get('memos'),
            'settings': state.get('settings'),
        }
        _write_json_atomic(bk_path, payload)
    except Exception:
        pass


# =====================================================================
# 3. 파일명·폴더 규칙 & 무손실 WebP(EXIF+스텔스) / PNG 저장
# =====================================================================
def sanitize_filename(val, fallback='image'):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(val or ''))
    s = re.sub(r'\s+', ' ', s).strip()[:120].rstrip('. ').strip()
    if not s or s in ('.', '..'):
        return fallback
    stem0 = s.split('.')[0]
    if WINDOWS_RESERVED.match(stem0):
        s = '_' + s
    return s or fallback


def sanitize_folder_seg(val):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(val or ''))
    s = re.sub(r'\s+', ' ', s).strip()[:60].rstrip('. ').strip()
    if not s or s in ('.', '..'):
        return ''
    if WINDOWS_RESERVED.match(s):
        s = '_' + s
    return s


def extract_char_from_title(title):
    t = str(title or '').strip()
    idx = t.find('_')
    if idx <= 0:
        return ''
    return sanitize_folder_seg(t[:idx])


def strip_save_counter(name):
    s = str(name or '')
    while True:
        t = re.sub(r'\s*\(\d+\)$', '', s)
        t = re.sub(r'\s*\[\d+\]$', '', t)
        t = re.sub(r'\s*-\s*(복사본|사본|copy)$', '', t, flags=re.I)
        if t == s and re.search(r'[)\]]_\d+$', s):
            t = re.sub(r'_\d+$', '', s)
        if t == s:
            return s.strip()
        s = t


def normalize_scan_key(name):
    return re.sub(r'\s+', ' ', strip_save_counter(name)).strip().lower()


def resolve_save_folder(base_dir, save_name='', folder_name='', by_date=True, by_char=True, date_str=None):
    root = os.path.normpath(str(base_dir or _default_save_dir()).strip() or _default_save_dir())
    parts = [root]
    if by_date:
        parts.append(date_str or time.strftime('%Y-%m-%d'))
    if by_char:
        ch = sanitize_folder_seg(folder_name) or extract_char_from_title(save_name)
        if ch:
            parts.append(ch)
    return os.path.join(*parts)


def build_nai_exif(text_dict):
    """nai-meta.js buildExif() 1:1 Python 이식 — NovelAI 호환 Big-Endian TIFF EXIF 생성."""
    if not text_dict:
        return b''
    clean = {str(k): (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
             for k, v in sorted(text_dict.items()) if v is not None}
    if not clean:
        return b''
    comment_bytes = json.dumps(clean, ensure_ascii=False).encode('utf-8')
    user_comment = b'ASCII\x00\x00\x00' + comment_bytes

    def _ascii(val):
        return str(val).encode('utf-8') + b'\x00'

    ifd0 = []
    if clean.get('Title'):
        ifd0.append((0x010D, 2, _ascii(clean['Title'])))
    if clean.get('Description'):
        ifd0.append((0x010E, 2, _ascii(clean['Description'])))
    src = clean.get('Source') or clean.get('Software')
    if src:
        ifd0.append((0x0131, 2, _ascii(src)))

    ifd0_size = 2 + 12 * (len(ifd0) + 1) + 4
    data_len = sum(len(b) for _, _, b in ifd0 if len(b) > 4)
    data_pad = data_len & 1
    exif_off = 8 + ifd0_size + data_len + data_pad
    exif_size = 2 + 12 + 4
    total = exif_off + exif_size + len(user_comment)

    buf = bytearray(total)
    buf[0:4] = b'MM\x00*'
    struct.pack_into('>I', buf, 4, 8)
    struct.pack_into('>H', buf, 8, len(ifd0) + 1)

    data_pos = 8 + ifd0_size
    for idx, (tag, typ, val_b) in enumerate(ifd0):
        e = 10 + 12 * idx
        struct.pack_into('>HH', buf, e, tag, typ)
        struct.pack_into('>I', buf, e + 4, len(val_b))
        if len(val_b) <= 4:
            buf[e + 8:e + 8 + len(val_b)] = val_b
        else:
            struct.pack_into('>I', buf, e + 8, data_pos)
            buf[data_pos:data_pos + len(val_b)] = val_b
            data_pos += len(val_b)

    pe = 10 + 12 * len(ifd0)
    struct.pack_into('>HHI', buf, pe, 0x8769, 4, 1)
    struct.pack_into('>I', buf, pe + 8, exif_off)
    struct.pack_into('>I', buf, pe + 12, 0)

    struct.pack_into('>H', buf, exif_off, 1)
    struct.pack_into('>HHI', buf, exif_off + 2, 0x9286, 7, len(user_comment))
    struct.pack_into('>I', buf, exif_off + 10, exif_off + exif_size)
    struct.pack_into('>I', buf, exif_off + 14, 0)
    buf[exif_off + exif_size:exif_off + exif_size + len(user_comment)] = user_comment
    return b'Exif\x00\x00' + bytes(buf)


def embed_stealth_rgba(im, text_dict):
    """RGBA 알파 채널 LSB에 NovelAI 호환 stealth_pngcomp 메타데이터 삽입."""
    rgba = im.convert('RGBA')
    if nai._extract_stealth_meta(rgba):
        return rgba
    if not text_dict:
        return rgba
    clean = {str(k): (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
             for k, v in text_dict.items() if v is not None}
    raw_gz = gzip.compress(json.dumps(clean, ensure_ascii=False).encode('utf-8'))
    bit_len = len(raw_gz) * 8
    header = b'stealth_pngcomp' + struct.pack('>I', bit_len) + raw_gz
    bits = np.unpackbits(np.frombuffer(header, dtype=np.uint8))

    arr = np.array(rgba, dtype=np.uint8, copy=True)
    H, W = arr.shape[:2]
    if bits.size > W * H:
        return rgba
    alpha_T = arr[:, :, 3].T.reshape(-1)
    alpha_T[:bits.size] = (alpha_T[:bits.size] & 0xFE) | bits
    arr[:, :, 3] = alpha_T.reshape((W, H)).T
    return Image.fromarray(arr, 'RGBA')


def _extract_raw_text_meta(im_raw):
    info = dict(im_raw.info or {})
    text_meta = {k: v for k, v in info.items()
                 if isinstance(v, str) and k not in ('dpi', 'gamma', 'srgb')}
    if text_meta:
        return text_meta
    # WebP EXIF -> wrapper dict 복원
    try:
        exif = im_raw.getexif()
    except Exception:
        exif = None
    if exif:
        cands = []
        try:
            sub = exif.get_ifd(0x8769)
            if sub and 0x9286 in sub:
                cands.append(nai._decode_exif_comment(sub[0x9286]))
        except Exception:
            pass
        if 0x9286 in exif:
            cands.append(nai._decode_exif_comment(exif[0x9286]))
        for txt in cands:
            if txt and '{' in txt:
                try:
                    parsed = json.loads(txt[txt.index('{'):])
                    if isinstance(parsed, dict):
                        if 'Comment' in parsed or 'Description' in parsed or 'Source' in parsed:
                            return {str(k): (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
                                    for k, v in parsed.items() if v is not None}
                        return {'Comment': json.dumps(parsed, ensure_ascii=False), 'Software': 'NovelAI'}
                except Exception:
                    pass
        wrap = {}
        if exif.get(0x010D):
            wrap['Title'] = str(exif.get(0x010D)).strip('\x00').strip()
        if exif.get(0x010E):
            wrap['Description'] = str(exif.get(0x010E)).strip('\x00').strip()
        if exif.get(0x0131):
            wrap['Source'] = str(exif.get(0x0131)).strip('\x00').strip()
        if wrap:
            return wrap
    st = nai._extract_stealth_meta(im_raw)
    if isinstance(st, dict) and st:
        if 'Comment' in st or 'Description' in st or 'Source' in st:
            return {str(k): (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
                    for k, v in st.items() if v is not None}
        return {'Comment': json.dumps(st, ensure_ascii=False), 'Software': 'NovelAI'}
    return {}


def save_generated_image(raw_bytes, raw_name, out_dir, save_title, save_format='webp', numbering='paren', strip_counter=True):
    """NAI 응답 원본 바이트(PNG/WebP)를 메타데이터·스텔스 알파 100% 보존하여 디스크에 저장."""
    fmt = str(save_format or 'webp').lower()
    src_ext = os.path.splitext(raw_name or '.png')[1].lower() or '.png'
    if fmt == 'png':
        target_ext = '.png'
    elif fmt == 'webp':
        target_ext = '.webp'
    else:
        target_ext = '.webp' if src_ext == '.webp' else '.png'

    clean_title = strip_save_counter(save_title) if strip_counter else str(save_title or '')
    safe_stem = sanitize_filename(clean_title, 'NovelAI')

    with _SAVE_LOCK:
        os.makedirs(out_dir, exist_ok=True)
        if numbering == 'bracket':
            cand = os.path.join(out_dir, f'{safe_stem}{target_ext}')
            k = 2
            while os.path.exists(cand):
                cand = os.path.join(out_dir, f'{safe_stem} [{k}]{target_ext}')
                k += 1
        else:
            k = 1
            while True:
                cand = os.path.join(out_dir, f'{safe_stem} ({k}){target_ext}')
                if not os.path.exists(cand):
                    break
                k += 1
        # 자리 선점용 빈 파일 생성(병렬 스레드 충돌 방지)
        with open(cand, 'wb') as f:
            pass

    try:
        if target_ext == src_ext:
            tmp = f'{cand}.tmp'
            with open(tmp, 'wb') as f:
                f.write(raw_bytes)
            os.replace(tmp, cand)
            return cand

        with Image.open(io.BytesIO(raw_bytes)) as im_raw:
            im_raw.load()
            text_meta = _extract_raw_text_meta(im_raw)
            rgba = embed_stealth_rgba(im_raw, text_meta)

        tmp = f'{cand}.tmp'
        if target_ext == '.webp':
            exif_b = build_nai_exif(text_meta)
            kw = dict(lossless=True, exact=True, method=4)
            if exif_b:
                kw['exif'] = exif_b
            rgba.save(tmp, 'WEBP', **kw)
        else:
            kw = dict(compress_level=4)
            pi = nai._build_pnginfo(text_meta)
            if pi is not None:
                kw['pnginfo'] = pi
            rgba.save(tmp, 'PNG', **kw)
        os.replace(tmp, cand)
        return cand
    except Exception:
        try:
            if os.path.exists(cand) and os.path.getsize(cand) == 0:
                os.remove(cand)
        except Exception:
            pass
        raise


# =====================================================================
# 4. 상세 NAI 메타 추출 & NAI API 페이로드 빌더
# =====================================================================
_FULL_META_CACHE = OrderedDict()
_FULL_META_LOCK = threading.Lock()


def _num_int(val, default):
    if val is None or val == '':
        return default
    try:
        return int(float(val))
    except Exception:
        return default


def _num_float(val, default):
    if val is None or val == '':
        return default
    try:
        return float(val)
    except Exception:
        return default


def _clamp_nai_dims(width, height, max_pixels=2097152):
    w = max(256, min(2048, int(round(_num_int(width, 1216) / 64.0)) * 64))
    h = max(256, min(2048, int(round(_num_int(height, 832) / 64.0)) * 64))
    if w * h > max_pixels:
        ratio = (max_pixels / float(w * h)) ** 0.5
        w = max(256, int((w * ratio) // 64) * 64)
        h = max(256, int((h * ratio) // 64) * 64)
    return w, h


def extract_full_meta(path):
    """폴더 i2i 및 기록 재생성을 위한 전체 NAI 메타데이터 추출 (mtime·size LRU 캐시 적용)."""
    out = {
        'found': False,
        'prompt': '',
        'negative': '',
        'characters': [],
        'seed': None,
        'steps': None,
        'scale': None,
        'cfgRescale': None,
        'sampler': None,
        'noiseSchedule': None,
        'width': None,
        'height': None,
        'imageWidth': None,
        'imageHeight': None,
        'model': None,
        'software': None,
        'requestType': None,
        'useCoords': None,
        'useOrder': None,
        'legacyUc': None,
        'strength': None,
        'noise': None,
    }
    if not path or not os.path.isfile(path):
        return out

    cache_key = None
    try:
        st_info = os.stat(path)
        if st_info.st_size == 0:
            return out
        cache_key = (os.path.normcase(os.path.abspath(path)), st_info.st_mtime_ns, st_info.st_size)
        with _FULL_META_LOCK:
            cached = _FULL_META_CACHE.get(cache_key)
            if cached is not None:
                _FULL_META_CACHE.move_to_end(cache_key)
                return copy.deepcopy(cached)
    except Exception:
        cache_key = None

    has_explicit_prompt = [False]

    def _apply_comment(cm):
        if not isinstance(cm, dict):
            return
        v4p = cm.get('v4_prompt') or {}
        cap_p = v4p.get('caption') or {}
        v4n = cm.get('v4_negative_prompt') or {}
        cap_n = v4n.get('caption') or {}

        if 'base_caption' in cap_p and cap_p['base_caption'] is not None:
            out['prompt'] = str(cap_p['base_caption']).strip()
            has_explicit_prompt[0] = True
        elif cm.get('prompt') is not None and not has_explicit_prompt[0]:
            out['prompt'] = str(cm.get('prompt')).strip()
            has_explicit_prompt[0] = True
        bn = cap_n.get('base_caption') if 'base_caption' in cap_n else (cm.get('uc') or cm.get('negative_prompt'))
        if bn is not None and (str(bn).strip() or not out['negative']):
            out['negative'] = str(bn).strip()

        raw_cp = cap_p.get('char_captions') or []
        raw_cn = cap_n.get('char_captions') or []
        if raw_cp and not out['characters']:
            chars = []
            for idx, c in enumerate(raw_cp):
                if not isinstance(c, dict):
                    continue
                pt = str(c.get('char_caption') or '').strip()
                nt = ''
                if idx < len(raw_cn) and isinstance(raw_cn[idx], dict):
                    nt = str(raw_cn[idx].get('char_caption') or '').strip()
                centers = c.get('centers') or []
                cx, cy = 0.5, 0.5
                if centers and isinstance(centers[0], dict):
                    try:
                        cx = float(centers[0].get('x', 0.5))
                        cy = float(centers[0].get('y', 0.5))
                    except Exception:
                        pass
                if pt or nt:
                    chars.append({'prompt': pt, 'uc': nt, 'x': round(cx, 3), 'y': round(cy, 3)})
            out['characters'] = chars

        if isinstance(v4p.get('use_coords'), bool):
            out['useCoords'] = v4p['use_coords']
        if isinstance(v4p.get('use_order'), bool):
            out['useOrder'] = v4p['use_order']
        if isinstance(v4n.get('legacy_uc'), bool):
            out['legacyUc'] = v4n['legacy_uc']

        for src_k, dst_k, conv in (
            ('seed', 'seed', int),
            ('steps', 'steps', int),
            ('scale', 'scale', float),
            ('cfg_rescale', 'cfgRescale', float),
            ('width', 'width', int),
            ('height', 'height', int),
            ('strength', 'strength', float),
            ('noise', 'noise', float),
        ):
            if cm.get(src_k) is not None and out[dst_k] is None:
                try:
                    out[dst_k] = conv(cm[src_k])
                except Exception:
                    pass
        if cm.get('sampler') and not out['sampler']:
            out['sampler'] = str(cm['sampler'])
        if cm.get('noise_schedule') and not out['noiseSchedule']:
            out['noiseSchedule'] = str(cm['noise_schedule'])
        if cm.get('request_type') and not out['requestType']:
            out['requestType'] = str(cm['request_type'])

    def _apply_wrapper(d):
        if not isinstance(d, dict):
            return
        if 'Comment' in d or 'Description' in d or 'Source' in d:
            if d.get('Source') and not out['model']:
                out['model'] = str(d['Source']).strip()
            if d.get('Software') and not out['software']:
                out['software'] = str(d['Software']).strip()
            cm = d.get('Comment')
            if isinstance(cm, str) and cm.strip():
                try:
                    _apply_comment(json.loads(cm))
                except Exception:
                    pass
            elif isinstance(cm, dict):
                _apply_comment(cm)
            if d.get('Description') and not out['prompt'] and not has_explicit_prompt[0]:
                out['prompt'] = str(d['Description']).strip()
        else:
            _apply_comment(d)

    try:
        with Image.open(path) as im:
            w, h = im.size
            out['imageWidth'] = w
            out['imageHeight'] = h
            info = im.info or {}
            if any(k in info for k in ('Comment', 'Description', 'Source')):
                _apply_wrapper({
                    'Comment': info.get('Comment').decode('utf-8', 'ignore') if isinstance(info.get('Comment'), bytes) else info.get('Comment'),
                    'Description': info.get('Description').decode('utf-8', 'ignore') if isinstance(info.get('Description'), bytes) else info.get('Description'),
                    'Source': info.get('Source').decode('utf-8', 'ignore') if isinstance(info.get('Source'), bytes) else info.get('Source'),
                    'Software': info.get('Software').decode('utf-8', 'ignore') if isinstance(info.get('Software'), bytes) else info.get('Software'),
                })
            if not (out['prompt'] or out['characters'] or has_explicit_prompt[0]) or out['seed'] is None:
                try:
                    exif = im.getexif()
                except Exception:
                    exif = None
                if exif:
                    cands = []
                    try:
                        sub = exif.get_ifd(0x8769)
                        if sub and 0x9286 in sub:
                            cands.append(nai._decode_exif_comment(sub[0x9286]))
                    except Exception:
                        pass
                    if 0x9286 in exif:
                        cands.append(nai._decode_exif_comment(exif[0x9286]))
                    for txt in cands:
                        if txt and '{' in txt:
                            try:
                                _apply_wrapper(json.loads(txt[txt.index('{'):]))
                            except Exception:
                                pass
                    if not out['model'] and exif.get(0x0131):
                        out['model'] = str(exif.get(0x0131)).strip('\x00').strip()
                    if not out['prompt'] and not has_explicit_prompt[0] and exif.get(0x010E):
                        out['prompt'] = str(exif.get(0x010E)).strip('\x00').strip()
            if not (out['prompt'] or out['characters'] or has_explicit_prompt[0]) or out['seed'] is None:
                st = nai._extract_stealth_meta(im)
                if st:
                    _apply_wrapper(st)
            if out['width'] is None:
                out['width'] = w
            if out['height'] is None:
                out['height'] = h
    except Exception:
        pass

    out['found'] = bool(out['prompt'] or out['negative'] or out['characters'] or out['seed'] is not None)
    if cache_key is not None:
        with _FULL_META_LOCK:
            _FULL_META_CACHE[cache_key] = copy.deepcopy(out)
            while len(_FULL_META_CACHE) > 10000:
                _FULL_META_CACHE.popitem(last=False)
    return out


def resolve_model_id(raw_model, effort='', fallback='nai-diffusion-5-full'):
    s = str(raw_model or '').strip().lower()
    eff = str(effort or '').strip().lower()
    if not s:
        base = fallback
    elif s in OUTPUT_MODEL_MAP:
        base = s
    elif s in ('4.5', '4-5', 'v4.5', '45'):
        base = 'nai-diffusion-4-5-full'
    elif s in ('4.5-curated', '4-5-curated', 'v4.5-curated'):
        base = 'nai-diffusion-4-5-curated'
    elif s in ('5', 'v5', 'v5-full'):
        base = 'nai-diffusion-5-full'
    elif s in ('5-medium', 'v5-medium'):
        base = 'nai-diffusion-5-full-medium'
    elif s in ('5-curated', 'v5-curated'):
        base = 'nai-diffusion-5-curated'
    elif '5-curated' in s or ('v5' in s and 'curated' in s):
        base = 'nai-diffusion-5-curated'
    elif '5-full-medium' in s:
        base = 'nai-diffusion-5-full-medium'
    elif '5' in s and '4.5' not in s and '4-5' not in s:
        base = 'nai-diffusion-5-full'
    elif '4.5' in s or '4-5' in s:
        base = 'nai-diffusion-4-5-curated' if 'curated' in s else 'nai-diffusion-4-5-full'
    elif '4' in s:
        base = 'nai-diffusion-4-curated-preview' if 'curated' in s else 'nai-diffusion-4-full'
    elif '3' in s:
        base = 'nai-diffusion-3'
    else:
        base = fallback

    if base == 'nai-diffusion-5-full' and eff in ('medium', 'normal'):
        return 'nai-diffusion-5-full-medium'
    if base == 'nai-diffusion-5-full-medium' and eff == 'high':
        return 'nai-diffusion-5-full'
    return base


def resolve_resolution(raw_res, fallback='landscape'):
    s = str(raw_res or '').strip().lower().replace('_', '-').replace(' ', '-')
    if s in RESOLUTIONS:
        r = RESOLUTIONS[s]
        return r['width'], r['height']
    if s in RESOLUTION_ALIASES:
        r = RESOLUTIONS[RESOLUTION_ALIASES[s]]
        return r['width'], r['height']
    m = re.match(r'^(\d{3,4})[x×*](\d{3,4})$', s)
    if m:
        return _clamp_nai_dims(int(m.group(1)), int(m.group(2)))
    r = RESOLUTIONS.get(fallback) or RESOLUTIONS['landscape']
    return r['width'], r['height']


def split_char_blocks(char_prompt_str, char_neg_str=''):
    pos = [p.strip() for p in re.split(r'\s*(?:;;|；；)\s*', str(char_prompt_str or ''))]
    neg = [n.strip() for n in re.split(r'\s*(?:;;|；；)\s*', str(char_neg_str or ''))]
    n = max(len(pos), len(neg))
    out = []
    for i in range(n):
        p = pos[i] if i < len(pos) else ''
        u = neg[i] if i < len(neg) else ''
        if p or u:
            out.append({'prompt': p, 'uc': u, 'x': 0.5, 'y': 0.5})
    return out


def _has_active_refs(refs):
    if not isinstance(refs, list):
        return False
    return any(isinstance(r, dict) and r.get('enabled', True) is not False and (r.get('path') or r.get('dataUrl') or r.get('b64')) for r in refs)


def _resolve_effective_references(own_refs=None, use_auto=False, fallback_refs=None, auto_refs=None):
    if _has_active_refs(own_refs):
        return own_refs
    if _has_active_refs(fallback_refs):
        return fallback_refs
    if use_auto and _has_active_refs(auto_refs):
        return auto_refs
    return []


def build_nai_payload(
    prompt,
    uc='',
    characters=None,
    model_id='nai-diffusion-5-full',
    width=1216,
    height=832,
    steps=28,
    scale=5.0,
    cfg_rescale=0.0,
    sampler='k_euler_ancestral',
    noise_schedule='karras',
    seed=None,
    variety=False,
    replay=False,
    use_coords_override=None,
    use_order_override=None,
    legacy_uc_override=None,
    image_b64=None,
    strength=0.4,
    noise=0.0,
    references=None,
):
    m_info = OUTPUT_MODEL_MAP.get(model_id) or OUTPUT_MODELS[0]
    api_model = m_info['id']
    is_v4 = bool(m_info['v4'])
    family = m_info['family']
    is_medium = api_model.endswith('-medium')

    tw, th = _clamp_nai_dims(width, height)

    prompt_s = str(prompt or '').strip()
    uc_s = str(uc or '').strip()
    if not replay and not uc_s:
        uc_s = nai.DEFAULT_UC

    is_random_seed = True
    if seed is not None and str(seed).strip() != '':
        try:
            seed_i = int(str(seed).strip().replace(',', '')) % 4294967296
            is_random_seed = False
        except Exception:
            seed_i = random.randint(1, 2**31 - 1)
    else:
        seed_i = random.randint(1, 2**31 - 1)

    steps_i = 14 if is_medium else int(np.clip(_num_int(steps, 28), 1, 50))
    scale_f = float(np.clip(_num_float(scale, 5.0), 0.0, 12.0))
    rescale_f = 0.0 if is_medium else float(np.clip(_num_float(cfg_rescale, 0.0), 0.0, 1.0))
    sampler_s = 'k_euler_ancestral' if is_medium else (str(sampler or 'k_euler_ancestral'))
    if family == 'v5':
        sched_s = 'karras'
    elif sampler_s == 'ddim_v3':
        sched_s = 'native'
    else:
        sched_s = str(noise_schedule or ('karras' if is_v4 else 'native'))

    params = {
        'params_version': 3 if is_v4 else 1,
        'width': tw,
        'height': th,
        'scale': scale_f,
        'sampler': sampler_s,
        'steps': steps_i,
        'n_samples': 1,
        'ucPreset': 0 if is_medium else (3 if replay else 0),
        'qualityToggle': False if replay else True,
        'seed': seed_i,
        'extra_noise_seed': seed_i,
        'negative_prompt': uc_s,
        'cfg_rescale': rescale_f,
        'noise_schedule': sched_s,
        'dynamic_thresholding': False,
        'legacy': False,
        'legacy_v3_extend': False,
    }
    if family == 'v5':
        if is_medium:
            params['ucPresetId'] = 'heavy'
        elif replay:
            params['ucPresetId'] = 'none'

    if is_v4:
        max_chars = 32 if family == 'v5' else 6
        raw_chars = [c for c in (characters or []) if isinstance(c, dict) and (str(c.get('prompt') or '').strip() or str(c.get('uc') or c.get('negative') or '').strip())][:max_chars]
        char_pos = []
        char_neg = []
        has_custom_coords = False
        for c in raw_chars:
            pt = str(c.get('prompt') or '').strip()
            nt = str(c.get('uc') if c.get('uc') is not None else (c.get('negative') or '')).strip()
            cx = _num_float(c.get('x'), 0.5)
            cy = _num_float(c.get('y'), 0.5)
            if abs(cx - 0.5) > 0.01 or abs(cy - 0.5) > 0.01:
                has_custom_coords = True
            centers = [{'x': round(float(np.clip(cx, 0.0, 1.0)), 3), 'y': round(float(np.clip(cy, 0.0, 1.0)), 3)}]
            char_pos.append({'char_caption': pt, 'centers': centers})
            char_neg.append({'char_caption': '' if is_medium else nt, 'centers': centers})

        use_coords = use_coords_override if isinstance(use_coords_override, bool) else has_custom_coords
        use_order = use_order_override if isinstance(use_order_override, bool) else True
        legacy_uc = legacy_uc_override if isinstance(legacy_uc_override, bool) else False

        params['v4_prompt'] = {
            'caption': {'base_caption': prompt_s, 'char_captions': char_pos},
            'use_coords': use_coords,
            'use_order': use_order,
        }
        params['v4_negative_prompt'] = {
            'caption': {'base_caption': uc_s, 'char_captions': char_neg},
            'legacy_uc': legacy_uc,
        }
        params['deliberate_euler_ancestral_bug'] = False
        params['prefer_brownian'] = True
        variety_sigma = 58 if family in ('v4.5', 'v5') else 19
        params['skip_cfg_above_sigma'] = variety_sigma if variety else None
    elif characters:
        extra = [str(c.get('prompt') or '').strip() for c in characters if isinstance(c, dict) and str(c.get('prompt') or '').strip()]
        if extra:
            prompt_s = f'{prompt_s}, {", ".join(extra)}' if prompt_s else ', '.join(extra)
        extra_uc = [str(c.get('uc') if c.get('uc') is not None else (c.get('negative') or '')).strip() for c in characters if isinstance(c, dict)]
        extra_uc = [u for u in extra_uc if u]
        if extra_uc:
            uc_s = f'{uc_s}, {", ".join(extra_uc)}' if uc_s else ', '.join(extra_uc)
            params['negative_prompt'] = uc_s

    action = 'generate'
    if image_b64:
        action = 'img2img'
        params['image'] = image_b64
        params['strength'] = float(np.clip(_num_float(strength, 0.4), 0.01, 0.99))
        params['noise'] = float(np.clip(_num_float(noise, 0.0), 0.0, 0.99))
        params['add_original_image'] = True
        params['color_correct'] = True
        if not is_v4:
            params['sm'] = False
            params['sm_dyn'] = False

    ref_cnt = nai.apply_director_references(params, references, api_model=api_model)

    return {
        'input': prompt_s if prompt_s else ' ',
        'model': api_model,
        'action': action,
        'parameters': params,
        '_random_seed': is_random_seed,
        '_ref_count': ref_cnt,
    }


class NaiKeyFatalError(RuntimeError):
    """특정 API 키의 인증/잔액 문제(401/402) — 해당 워커만 일시중지하고 다른 키로 계속 진행."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def call_nai_raw(payload, token, cancel_event=None, max_retries=3):
    """NAI API 호출 후 압축 해제된 원본 이미지 바이트(raw_bytes, inner_filename) 반환."""
    wire_payload = {k: v for k, v in payload.items() if not str(k).startswith('_')}
    has_refs = bool((wire_payload.get('parameters') or {}).get('director_reference_images'))
    use_multipart = False
    raw_zip = None
    last_err = None

    for attempt in range(max_retries + 1):
        if cancel_event and cancel_event.is_set():
            raise InterruptedError('작업이 중지되었어요.')
        if use_multipart:
            ctype, body = nai.build_multipart_nai_body(wire_payload)
        else:
            ctype = 'application/json'
            body = json.dumps(wire_payload).encode('utf-8')
        req = urllib.request.Request(
            nai.GEN_URL,
            data=body,
            method='POST',
            headers={
                'Authorization': f'Bearer {token}',
                'Content-Type': ctype,
                'Accept': 'application/x-zip-compressed, application/octet-stream, */*',
                'User-Agent': 'Dearest-Retouch/2.5',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=115) as r:
                raw_zip = r.read()
            break
        except urllib.error.HTTPError as e:
            msg = ''
            try:
                msg = e.read().decode('utf-8', 'ignore')[:300]
            except Exception:
                pass
            if e.code in (400, 415, 422) and has_refs and not use_multipart:
                use_multipart = True
                continue
            if e.code == 401:
                raise NaiKeyFatalError(401, '토큰 만료/오류 (401)')
            if e.code == 402:
                raise NaiKeyFatalError(402, 'Anlas 부족 또는 구독 만료 (402)')
            clean = nai._clean_err_body(msg)
            if e.code == 429:
                last_err = RuntimeError('요청 제한 (429) — 잠시 대기 후 재시도')
                wait_s = 4.5 * (attempt + 1)
            else:
                last_err = RuntimeError(f'NAI 서버 오류 ({e.code})' + (f': {clean}' if clean else ''))
                wait_s = 2.5 * (attempt + 1)
            if e.code in nai._RETRYABLE_HTTP and attempt < max_retries:
                _sleep_interruptible(wait_s, cancel_event)
                continue
            raise last_err
        except NaiKeyFatalError:
            raise
        except Exception as e:
            last_err = RuntimeError(f'NAI 연결 실패: {e}')
            if attempt < max_retries:
                _sleep_interruptible(2.5 * (attempt + 1), cancel_event)
                continue
            raise last_err

    with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
        names = [n for n in zf.namelist() if n.lower().endswith(('.png', '.webp', '.jpg'))]
        if not names:
            raise RuntimeError('NAI 응답에 이미지가 없어요.')
        return zf.read(names[0]), names[0]


def _sleep_interruptible(seconds, cancel_event, step=0.2):
    end = time.time() + max(0.0, float(seconds))
    while time.time() < end:
        if cancel_event and cancel_event.is_set():
            return False
        time.sleep(min(step, max(0.01, end - time.time())))
    return True


# =====================================================================
# 5. 폴더 스캔 · 폴더 i2i · 기록 재생성 헬퍼
# =====================================================================
def _count_images_in_folder(folder_path, exclude_top_dirs=None):
    counts = {}
    total_files = 0
    if not folder_path or not os.path.isdir(folder_path):
        return counts, 0
    norm_root = os.path.normcase(os.path.normpath(folder_path))
    excl_top = {s.lower() for s in (exclude_top_dirs or set()) if s}
    for root, dirs, files in os.walk(folder_path):
        is_top = (os.path.normcase(os.path.normpath(root)) == norm_root)
        dirs[:] = [
            d for d in dirs
            if not d.startswith('.')
            and d not in SCAN_SKIP_DIRS
            and not (is_top and d.lower() in excl_top)
        ]
        for f in files:
            if not f.lower().endswith(('.png', '.webp')):
                continue
            if f.startswith('태그다름_'):
                continue
            total_files += 1
            stem = os.path.splitext(f)[0]
            key = normalize_scan_key(stem)
            if key:
                counts[key] = counts.get(key, 0) + 1
    return counts, total_files


def _consume_counts_for_items(remaining, queue_items):
    seen_titles = {}
    progress = {}
    done_items = 0
    partial_items = 0
    total_left = 0
    for item in (queue_items or []):
        title = str(item.get('title') or '무제').strip()[:80] or '무제'
        cnt_idx = seen_titles.get(title, 0)
        seen_titles[title] = cnt_idx + 1
        pkey = f'{title}#{cnt_idx + 1}' if cnt_idx else title

        target = max(1, _num_int(item.get('count'), 1))
        sk = normalize_scan_key(sanitize_filename(title, ''))
        rk = normalize_scan_key(title)
        mkey = sk if (sk and sk in remaining) else rk
        avail = remaining.get(mkey, 0) if mkey else 0
        used = min(target, avail)
        if used > 0:
            progress[pkey] = used
            remaining[mkey] = max(0, avail - used)
            if used >= target:
                done_items += 1
            else:
                partial_items += 1
        total_left += max(0, target - used)
    return progress, done_items, partial_items, total_left


def scan_folder_for_queues(folder_path, queues_list):
    """복수 대기열의 기존 저장 장수를 순서대로 차감 스캔해 동일 파일명 중복 카운트를 방지."""
    if not folder_path or not os.path.isdir(folder_path):
        return dict(ok=False, why='스캔할 폴더를 찾을 수 없어요.')
    base_root = os.path.normpath(folder_path)
    explicit_subs = {
        sanitize_folder_seg(q.get('saveSubfolder') or '')
        for q in (queues_list or [])
        if isinstance(q, dict) and sanitize_folder_seg(q.get('saveSubfolder') or '')
    }
    remaining_by_dir = {}
    files_by_dir = {}

    def _get_pool(sub_seg):
        eff_dir = os.path.normpath(os.path.join(base_root, sub_seg)) if sub_seg else base_root
        key_dir = os.path.normcase(eff_dir)
        if key_dir not in remaining_by_dir:
            cnts, tot = _count_images_in_folder(eff_dir, exclude_top_dirs=(explicit_subs if not sub_seg else None))
            remaining_by_dir[key_dir] = dict(cnts)
            files_by_dir[key_dir] = tot
        return remaining_by_dir[key_dir]

    by_queue = {}
    tot_done = 0
    tot_partial = 0
    tot_left = 0
    for q in (queues_list or []):
        if not isinstance(q, dict):
            continue
        qid = str(q.get('id') or '')
        sub = sanitize_folder_seg(q.get('saveSubfolder') or '')
        pool = _get_pool(sub)
        prog, dn, pt, lf = _consume_counts_for_items(pool, q.get('items') or [])
        by_queue[qid] = {
            'progress': prog,
            'doneItems': dn,
            'partialItems': pt,
            'totalLeft': lf,
        }
        tot_done += dn
        tot_partial += pt
        tot_left += lf

    return dict(
        ok=True,
        folderName=os.path.basename(base_root) or base_root,
        totalFiles=sum(files_by_dir.values()),
        doneItems=tot_done,
        partialItems=tot_partial,
        totalLeft=tot_left,
        byQueue=by_queue,
    )


def scan_folder_for_queue(folder_path, queue_items, save_subfolder=''):
    """단일 대기열 폴더 스캔 (복수 스캔 헬퍼 래퍼)."""
    slot = {'id': '_single', 'items': queue_items or [], 'saveSubfolder': save_subfolder or ''}
    res = scan_folder_for_queues(folder_path, [slot])
    if not res.get('ok'):
        return res
    qres = (res.get('byQueue') or {}).get('_single') or {}
    return dict(
        ok=True,
        folderName=res['folderName'],
        totalFiles=res['totalFiles'],
        doneItems=qres.get('doneItems', 0),
        partialItems=qres.get('partialItems', 0),
        totalLeft=qres.get('totalLeft', 0),
        progress=qres.get('progress') or {},
    )


def scan_i2i_folder(folder_path):
    """폴더 i2i 대상 이미지 목록 및 NAI 메타 요약 스캔."""
    if not folder_path or not os.path.isdir(folder_path):
        return dict(ok=False, why='그림 폴더를 찾을 수 없어요.')
    st = load_state()
    done_set = set((st.get('i2i', {}).get('doneMap') or {}).get(os.path.normpath(folder_path)) or [])
    entries = []
    for f in sorted(os.listdir(folder_path)):
        if not f.lower().endswith(('.png', '.webp', '.jpg', '.jpeg')):
            continue
        full = os.path.join(folder_path, f)
        if not os.path.isfile(full):
            continue
        meta = extract_full_meta(full)
        w = meta.get('imageWidth') or meta.get('width') or 0
        h = meta.get('imageHeight') or meta.get('height') or 0
        steps = meta.get('steps') or 28
        anlas_warn = (w * h > 1024 * 1024) or (steps > 28)
        entries.append({
            'path': full,
            'name': f,
            'stem': os.path.splitext(f)[0],
            'scanKey': normalize_scan_key(os.path.splitext(f)[0]),
            'hasMeta': bool(meta.get('found')),
            'model': meta.get('model') or '',
            'width': w,
            'height': h,
            'steps': steps,
            'scale': meta.get('scale'),
            'seed': meta.get('seed'),
            'charCount': len(meta.get('characters') or []),
            'anlasWarn': bool(anlas_warn),
            'done': f in done_set,
        })
    return dict(ok=True, folder=os.path.normpath(folder_path), entries=entries)


def edit_prompt_tags(original, mode, extra_text, remove_csv=''):
    text = str(original or '')
    rem = {t.strip().lower() for t in str(remove_csv or '').split(',') if t.strip()}
    if rem:
        kept = [tok for tok in text.split(',') if tok.strip().lower() not in rem]
        text = ','.join(kept).strip(' ,')
    extra = str(extra_text or '').strip()
    if mode == 'replace':
        return extra
    if mode == 'add' and extra:
        return ', '.join([x for x in (text.strip(), extra) if x])
    return text.strip()


def _guess_regen_model(meta_model, steps=None, sampler=None, cfg_rescale=None, model_map=None):
    src = str(meta_model or '').strip()
    if not src:
        return ''
    if isinstance(model_map, dict) and src in model_map and model_map[src] not in (None, '', 'auto'):
        return model_map[src]
    cur = 'curated' in src.lower()
    if re.search(r'v5', src, re.I):
        if cur:
            return 'nai-diffusion-5-curated'
        if steps == 14 and sampler == 'k_euler_ancestral' and not cfg_rescale:
            return 'nai-diffusion-5-full-medium'
        return 'nai-diffusion-5-full'
    if re.search(r'v4\.5|4-5', src, re.I):
        return 'nai-diffusion-4-5-curated' if cur else 'nai-diffusion-4-5-full'
    if re.search(r'v4', src, re.I):
        return 'nai-diffusion-4-curated-preview' if cur else 'nai-diffusion-4-full'
    if re.search(r'v3', src, re.I):
        return 'nai-diffusion-3'
    return ''


def _regen_missing_fields(meta, model_map=None):
    if not meta or not meta.get('found'):
        return ['NovelAI 정보 전체']
    miss = []
    if meta.get('seed') is None:
        miss.append('시드')
    if not meta.get('model'):
        miss.append('모델')
    elif not _guess_regen_model(meta.get('model'), meta.get('steps'), meta.get('sampler'), meta.get('cfgRescale'), model_map):
        miss.append(f"모델 해석 ({meta.get('model')})")
    if meta.get('steps') is None:
        miss.append('스텝')
    if meta.get('scale') is None:
        miss.append('가이던스(CFG)')
    if not meta.get('sampler'):
        miss.append('샘플러')
    if not meta.get('width') or not meta.get('height'):
        miss.append('해상도')
    return miss


def query_regen_records(all_files, edits, labels=None, chars=None, model_map=None):
    """현재 보정 작업실에 로드된 소스 파일 + 셀렉 라벨을 바탕으로 기록 재생성 대상 조회."""
    picks = set(edits.get('cull_picks') or [])
    bcuts = set(edits.get('cull_bcuts') or [])
    rejects = set(edits.get('cull_rejects') or [])
    want_labels = set(labels or ['pick'])
    want_chars = set(chars or [])

    st = load_state()
    done_map = (st.get('regen') or {}).get('doneMap') or {}

    char_summary = {}
    model_summary = {}
    items = []

    for f in (all_files or []):
        path = f['path'] if isinstance(f, dict) else str(f)
        if not path:
            continue
        if path in picks:
            lbl = 'pick'
        elif path in bcuts:
            lbl = 'hold'
        elif path in rejects:
            lbl = 'reject'
        else:
            lbl = 'none'

        stem = os.path.splitext(os.path.basename(path))[0]
        ch = extract_char_from_title(stem) or os.path.basename(os.path.dirname(path)) or '미분류'
        cs = char_summary.setdefault(ch, {'pick': 0, 'hold': 0, 'reject': 0, 'none': 0})
        cs[lbl] = cs.get(lbl, 0) + 1

        if lbl not in want_labels:
            continue
        if want_chars and ch not in want_chars:
            continue
        if not os.path.isfile(path):
            continue

        meta = extract_full_meta(path)
        if meta.get('model'):
            model_summary[meta['model']] = model_summary.get(meta['model'], 0) + 1
        miss = _regen_missing_fields(meta, model_map)
        is_i2i = bool(re.search(r'img2img|infill|inpaint', str(meta.get('requestType') or ''), re.I) or meta.get('strength') is not None)
        anlas = bool((meta.get('width') or 0) * (meta.get('height') or 0) > 1024 * 1024 or (meta.get('steps') or 0) > 28)
        items.append({
            'id': path,
            'path': path,
            'name': stem,
            'ext': os.path.splitext(path)[1].lower(),
            'char': ch,
            'label': lbl,
            'meta': meta,
            'resolvedModel': _guess_regen_model(meta.get('model'), meta.get('steps'), meta.get('sampler'), meta.get('cfgRescale'), model_map),
            'missing': miss,
            'isI2i': is_i2i,
            'anlas': anlas,
            'done': done_map.get(path),
        })

    return {
        'ok': True,
        'items': items,
        'charSummary': char_summary,
        'modelSummary': model_summary,
    }


def preview_regen_payload(item, variety=False, model_map=None, references=None):
    meta = (item or {}).get('meta') or extract_full_meta((item or {}).get('path'))
    miss = _regen_missing_fields(meta, model_map)
    if miss:
        return {'ok': False, 'why': '빠진 값: ' + ', '.join(miss)}
    mid = _guess_regen_model(meta.get('model'), meta.get('steps'), meta.get('sampler'), meta.get('cfgRescale'), model_map)
    payload = build_nai_payload(
        prompt=meta.get('prompt') or '',
        uc=meta.get('negative') or '',
        characters=meta.get('characters') or [],
        model_id=mid,
        width=meta.get('width') or 1216,
        height=meta.get('height') or 832,
        steps=meta.get('steps') or 28,
        scale=meta.get('scale') if meta.get('scale') is not None else 5.0,
        cfg_rescale=meta.get('cfgRescale') or 0.0,
        sampler=meta.get('sampler') or 'k_euler_ancestral',
        noise_schedule=meta.get('noiseSchedule'),
        seed=meta.get('seed'),
        variety=bool(variety),
        replay=True,
        use_coords_override=meta.get('useCoords'),
        use_order_override=meta.get('useOrder'),
        legacy_uc_override=meta.get('legacyUc'),
        references=references,
    )
    clean_payload = {k: v for k, v in payload.items() if not str(k).startswith('_')}
    return {'ok': True, 'payload': clean_payload}


def compare_image_similarity(orig_path, new_bytes):
    """원본과 재생성 이미지의 평균 픽셀 차이(0~255)를 계산해 같음/거의 같음/다름 판정."""
    try:
        with Image.open(orig_path) as im1:
            a = np.asarray(ImageOps.exif_transpose(im1).convert('RGB').resize((96, 96), Image.BILINEAR), np.float32)
        with Image.open(io.BytesIO(new_bytes)) as im2:
            b = np.asarray(im2.convert('RGB').resize((96, 96), Image.BILINEAR), np.float32)
        mae = float(np.mean(np.abs(a - b)))
        if mae < 3.5:
            return {'key': 'same', 'mae': round(mae, 1), 'text': f'같음 (차이 {mae:.1f})'}
        if mae < 14.0:
            return {'key': 'close', 'mae': round(mae, 1), 'text': f'거의 같음 (차이 {mae:.1f})'}
        return {'key': 'diff', 'mae': round(mae, 1), 'text': f'다름 (차이 {mae:.1f})'}
    except Exception:
        return None


# =====================================================================
# 6. 다중 API 동시 병렬 생성 엔진 (OutputRunner)
# =====================================================================
class OutputRunner:
    def __init__(self, on_event=None, on_file_saved=None):
        self._on_event = on_event or (lambda ev, data: None)
        self._on_file_saved = on_file_saved or (lambda path, base_dir: {})
        self._lock = threading.RLock()
        self._cancel = threading.Event()
        self._running = False
        self._starting = False
        self._mode = None
        self._done = 0
        self._total = 0       # 0 = 무한(멈출 때까지)
        self._started_at = 0.0
        self._work_stretch_started = 0.0
        self._resting_until = 0.0
        self._rest_lock = threading.Lock()
        self._workers = {}    # key_id -> dict(id, label, state, detail, done, error)
        self._recent = []     # 최근 저장된 최대 80장 요약

    def is_running(self):
        with self._lock:
            return bool(self._running or self._starting)

    def status(self):
        with self._lock:
            active_qids = sorted({
                w.get('queueId')
                for w in self._workers.values()
                if w.get('state') == 'working' and w.get('queueId')
            })
            return {
                'running': self._running,
                'mode': self._mode,
                'done': self._done,
                'total': self._total,
                'startedAt': self._started_at,
                'restingUntil': self._resting_until,
                'activeQueueIds': active_qids,
                'workers': list(self._workers.values()),
                'recent': list(self._recent[:40]),
            }

    def stop(self):
        self._cancel.set()
        return {'ok': True}

    def _emit_status(self, note=''):
        st = self.status()
        if note:
            st['note'] = note
        try:
            self._on_event('onOutputStatus', st)
        except Exception:
            pass

    def _refresh_worker_quota(self, kid, tok):
        """개별 워커의 구독·Anlas·V5 배터리를 조회해 캐시와 워커 상태를 갱신."""
        res = nai.test_connection(tok)
        if not res.get('ok'):
            return None
        st = _store_key_status(kid, res)
        with self._lock:
            w = self._workers.get(kid)
            if w:
                w['tier'] = st.get('tier')
                w['anlas'] = st.get('anlas')
                w['v5'] = st.get('v5')
        try:
            self._on_event('onOutputKeysUpdated', {'keys': public_keys()})
        except Exception:
            pass
        self._emit_status()
        return st

    def _set_worker(self, kid, state, detail='', inc_done=False, error='', queue_id=None):
        with self._lock:
            w = self._workers.get(kid)
            if w:
                w['state'] = state
                w['detail'] = detail
                if queue_id is not None:
                    w['queueId'] = queue_id
                elif state != 'working':
                    w['queueId'] = ''
                if inc_done:
                    w['done'] = w.get('done', 0) + 1
                if error:
                    w['error'] = error
        self._emit_status()

    def _check_long_rest(self, settings, kid):
        if not settings.get('restEnabled', True):
            return
        hours = max(0.5, min(24.0, float(settings.get('restHours') or 2.0)))
        mins = max(1, min(180, int(settings.get('restMinutes') or 10)))
        now = time.time()
        wait_until = 0.0
        with self._rest_lock:
            if now < self._resting_until:
                wait_until = self._resting_until
            elif now - self._work_stretch_started >= hours * 3600.0:
                self._resting_until = now + mins * 60.0
                self._work_stretch_started = self._resting_until
                wait_until = self._resting_until

        if wait_until > now:
            resume_str = time.strftime('%H:%M', time.localtime(wait_until))
            msg = f'{hours:g}시간 돌려서 {mins}분 쉬어요 · {resume_str}에 다시 시작'
            self._set_worker(kid, 'resting', msg)
            self._emit_status(msg)
            _sleep_interruptible(wait_until - time.time(), self._cancel)
            with self._rest_lock:
                if time.time() >= self._resting_until:
                    self._resting_until = 0.0

    def start(self, mode, req=None, all_files_fn=None, edits_fn=None):
        with self._lock:
            if self._running or self._starting:
                return {'ok': False, 'why': '이미 출력 작업이 실행 중이에요.'}
            active_keys = [k for k in load_keys() if k.get('enabled', True) and k.get('token')]
            if not active_keys:
                return {'ok': False, 'why': '활성화된 NAI API 키가 없어요. 상단 [API 키 관리]에서 키를 추가·켜 주세요.'}
            self._starting = True

        try:
            state = load_state()
            if isinstance(req, dict) and req.get('statePatch'):
                state = save_state_patch(req['statePatch'], from_client=True)

            # 작업 목록 구성 검증 (무거운 디스크 스캔 동안 _lock 비점유)
            task_iter_info = self._prepare_tasks(mode, state, req or {}, all_files_fn, edits_fn)
            if not task_iter_info.get('ok'):
                with self._lock:
                    self._starting = False
                return task_iter_info

            with self._lock:
                self._cancel.clear()
                self._running = True
                self._starting = False
                self._mode = mode
                self._done = 0
                self._total = task_iter_info['total']
                self._started_at = time.time()
                self._work_stretch_started = self._started_at
                self._resting_until = 0.0
                self._workers = {
                    k['id']: {
                        'id': k['id'],
                        'label': k['label'],
                        'state': 'idle',
                        'detail': '준비 중',
                        'done': 0,
                        'error': '',
                        'tier': (_KEY_STATUS_CACHE.get(k['id']) or {}).get('tier'),
                        'anlas': (_KEY_STATUS_CACHE.get(k['id']) or {}).get('anlas'),
                        'v5': (_KEY_STATUS_CACHE.get(k['id']) or {}).get('v5'),
                    }
                    for k in active_keys
                }
        except Exception:
            with self._lock:
                self._starting = False
            raise

        t = threading.Thread(
            target=self._coordinator_thread,
            args=(mode, active_keys, task_iter_info, state),
            daemon=True,
        )
        t.start()
        return {'ok': True, 'workers': len(active_keys), 'total': self._total}

    def _prepare_tasks(self, mode, state, req, all_files_fn, edits_fn):
        settings = state.get('settings') or {}
        save_dir = str(settings.get('saveDir') or _default_save_dir()).strip() or _default_save_dir()

        if mode == 'auto':
            a = state.get('auto') or {}
            forever = (a.get('countMode') == 'forever')
            cnt = 0 if forever else max(1, int(a.get('count') or 1))
            w, h = resolve_resolution(a.get('resolution'), 'landscape')
            mid = resolve_model_id(a.get('model'), fallback='nai-diffusion-5-full')

            def make_auto_task(seq_idx):
                return {
                    'kind': 'auto',
                    'title': (a.get('saveName') or '').strip() or 'NovelAI',
                    'folderName': extract_char_from_title(a.get('saveName') or ''),
                    'baseDir': save_dir,
                    'payload_fn': lambda: build_nai_payload(
                        prompt=a.get('basePrompt') or '',
                        uc=a.get('baseNegativePrompt') or '',
                        characters=a.get('characters') or [],
                        model_id=mid,
                        width=w,
                        height=h,
                        steps=a.get('steps') or 28,
                        scale=a.get('guidance') if a.get('guidance') is not None else 5.0,
                        cfg_rescale=a.get('cfgRescale') or 0.0,
                        sampler=a.get('sampler') or 'k_euler_ancestral',
                        noise_schedule=a.get('noiseSchedule') or 'karras',
                        seed=a.get('seed'),
                        variety=bool(a.get('variety')),
                        references=a.get('references') or [],
                    ),
                }

            return {'ok': True, 'total': cnt, 'forever': forever, 'auto_factory': make_auto_task, 'baseDir': save_dir}

        if mode == 'queue':
            all_queues = state.get('queues') or []
            only_qid = str(req.get('onlyQueueId') or '').strip()
            if only_qid:
                target_queues = [q for q in all_queues if q.get('id') == only_qid]
                if not target_queues:
                    return {'ok': False, 'why': '선택한 대기열을 찾을 수 없어요.'}
            else:
                target_queues = [q for q in all_queues if q.get('enabled', True)]
                if not target_queues:
                    return {'ok': False, 'why': '체크된(활성화된) 대기열이 없어요. 실행할 대기열 왼쪽 체크박스를 켜 주세요.'}

            non_empty = [q for q in target_queues if (q.get('items') or [])]
            if not non_empty:
                return {
                    'ok': False,
                    'why': '이 대기열에 항목이 없어요. 항목을 추가하거나 JSON을 가져와 주세요.'
                    if only_qid else '체크된 대기열에 항목이 없어요. 대기열 JSON을 등록하거나 항목을 추가해 주세요.',
                }

            target_ids = [q['id'] for q in non_empty]
            multi_order = str(state.get('multiQueueOrder') or 'sequential')
            if req.get('restart'):
                state = reset_queues_progress(target_ids)
                non_empty = [q for q in (state.get('queues') or []) if q.get('id') in set(target_ids)]

            auto_refs = ((state.get('auto') or {}).get('references')) or []
            tasks = self._build_multi_queue_tasks(non_empty, save_dir, multi_order, auto_refs=auto_refs)
            has_any_prog = any(bool((q.get('options') or {}).get('progress')) for q in non_empty)
            if not tasks and has_any_prog and req.get('autoResetIfDone', True):
                state = reset_queues_progress(target_ids)
                non_empty = [q for q in (state.get('queues') or []) if q.get('id') in set(target_ids)]
                tasks = self._build_multi_queue_tasks(non_empty, save_dir, multi_order, auto_refs=auto_refs)
            if not tasks:
                return {'ok': False, 'why': '생성할 남은 대기열 장수가 없어요.'}

            loop_ids = [q['id'] for q in non_empty if bool((q.get('options') or {}).get('loop'))]
            return {
                'ok': True,
                'total': len(tasks),
                'forever': False,
                'tasks': tasks,
                'queue_ids': target_ids,
                'loop_queue_ids': loop_ids,
                'loop_queue': bool(loop_ids),
                'multi_order': multi_order,
                'queue_count': len(non_empty),
                'baseDir': save_dir,
            }

        if mode == 'i2i':
            i2i_cfg = state.get('i2i') or {}
            folder = os.path.normpath(str(i2i_cfg.get('folder') or '').strip())
            if not folder or not os.path.isdir(folder):
                return {'ok': False, 'why': '먼저 폴더 i2i할 그림 폴더를 골라 주세요.'}
            scan = scan_i2i_folder(folder)
            if not scan.get('ok') or not scan.get('entries'):
                return {'ok': False, 'why': '고른 폴더에 이미지 파일(.png/.webp/.jpg)이 없어요.'}
            skip_done = bool(i2i_cfg.get('skipDone', True))
            per_im = max(1, min(50, int(i2i_cfg.get('perImage') or 1)))
            pq_map = i2i_cfg.get('promptQueueMap') or {}
            tasks = []
            for ent in scan['entries']:
                if skip_done and ent.get('done'):
                    continue
                for sub_i in range(per_im):
                    tasks.append({
                        'kind': 'i2i',
                        'entry': ent,
                        'subIdx': sub_i,
                        'perImage': per_im,
                        'folder': folder,
                        'cfg': dict(i2i_cfg),
                        'pqMap': pq_map,
                        'baseDir': save_dir,
                    })
            if not tasks:
                return {'ok': False, 'why': '폴더의 모든 그림을 이미 처리했어요. [한 그림 기록 지우기] 후 다시 돌릴 수 있어요.'}
            return {'ok': True, 'total': len(tasks), 'forever': False, 'tasks': tasks, 'baseDir': save_dir}

        if mode == 'regen':
            rg_cfg = state.get('regen') or {}
            all_files = all_files_fn() if all_files_fn else []
            edits = edits_fn() if edits_fn else {}
            qres = query_regen_records(
                all_files,
                edits,
                labels=rg_cfg.get('labels') or ['pick'],
                chars=rg_cfg.get('chars') or [],
                model_map=rg_cfg.get('modelMap') or {},
            )
            limit = int(req.get('limit') or 0)
            skip_done = bool(rg_cfg.get('skipDone', True))
            valid = [
                it for it in (qres.get('items') or [])
                if not it.get('missing') and not (skip_done and it.get('done'))
            ]
            if limit > 0:
                valid = valid[:limit]
            if not valid:
                return {'ok': False, 'why': '재생성할 수 있는 유효한 기록이 없어요. (셀렉 탭에 폴더를 불러온 뒤 목록을 확인해 주세요)'}
            out_root = str(rg_cfg.get('folder') or '').strip() or save_dir
            tasks = [{
                'kind': 'regen',
                'record': it,
                'cfg': dict(rg_cfg),
                'baseDir': out_root,
            } for it in valid]
            return {'ok': True, 'total': len(tasks), 'forever': False, 'tasks': tasks, 'baseDir': out_root}

        return {'ok': False, 'why': f'알 수 없는 출력 모드: {mode}'}

    def _build_multi_queue_tasks(self, queues_list, save_dir, multi_order='sequential', auto_refs=None):
        is_multi = len(queues_list) > 1
        per_queue = []
        for q in queues_list:
            q_sub = sanitize_folder_seg(q.get('saveSubfolder') or '')
            q_dir = os.path.join(save_dir, q_sub) if q_sub else save_dir
            opts = q.get('options') or {}
            q_tasks = self._build_queue_task_list(
                q.get('items') or [],
                opts,
                q_dir,
                queue_id=q.get('id') or '',
                queue_name=q.get('name') or '',
                multi_queue=is_multi,
                auto_refs=auto_refs,
            )
            if q_tasks:
                chunk_sz = max(1, int(opts.get('turnSize') or 5))
                per_queue.append([q_tasks, chunk_sz])

        if not per_queue:
            return []
        if multi_order == 'round_robin' and len(per_queue) > 1:
            merged = []
            active = True
            while active:
                active = False
                for entry in per_queue:
                    q_tasks, chunk_sz = entry
                    if q_tasks:
                        take = min(chunk_sz, len(q_tasks))
                        merged.extend(q_tasks[:take])
                        del q_tasks[:take]
                        if q_tasks:
                            active = True
            return merged

        merged = []
        for q_tasks, _ in per_queue:
            merged.extend(q_tasks)
        return merged

    def _build_queue_task_list(self, items, opts, save_dir, queue_id='', queue_name='', multi_queue=False, auto_refs=None):
        progress = opts.get('progress') or {}
        use_global = bool(opts.get('useGlobalBase'))
        g_base = str(opts.get('globalBase') or '').strip()
        g_neg = str(opts.get('globalBaseNegative') or '').strip()
        def_model = opts.get('defaultModel') or 'nai-diffusion-5-full'
        def_res = opts.get('defaultResolution') or 'landscape'
        def_steps = _num_int(opts.get('defaultSteps'), 28)
        def_guid = _num_float(opts.get('defaultGuidance'), 5.0)
        def_sampler = opts.get('defaultSampler') or 'k_euler_ancestral'
        def_sched = opts.get('defaultNoiseSchedule') or 'karras'
        def_rescale = _num_float(opts.get('defaultCfgRescale'), 0.0)

        seen_titles = {}
        per_item_remaining = []
        for idx, item in enumerate(items):
            title = str(item.get('title') or f'대기열 {idx + 1}').strip()[:80] or f'대기열 {idx + 1}'
            k = seen_titles.get(title, 0)
            seen_titles[title] = k + 1
            pkey = f'{title}#{k + 1}' if k else title
            target = max(1, _num_int(item.get('count'), 1))
            done = min(target, _num_int(progress.get(pkey), 0))
            rem = max(0, target - done)
            if rem <= 0:
                continue

            base_p = g_base if (use_global and g_base) else str(item.get('basePrompt') or '')
            base_u = g_neg if (use_global and g_neg) else str(item.get('baseNegativePrompt') or '')
            chars = item.get('characters')
            if not isinstance(chars, list) or not chars:
                chars = split_char_blocks(item.get('characterPrompt') or '', item.get('negativePrompt') or '')

            mid = resolve_model_id(item.get('model'), item.get('effort'), fallback=def_model)
            w, h = resolve_resolution(item.get('resolution'), fallback=def_res)
            steps = _num_int(item.get('steps'), def_steps)
            guid = _num_float(item.get('guidance'), def_guid)
            seed = item.get('seed')
            eff_refs = _resolve_effective_references(
                own_refs=item.get('references'),
                use_auto=bool(opts.get('useAutoReferences')),
                fallback_refs=opts.get('references'),
                auto_refs=auto_refs,
            )

            spec = {
                'kind': 'queue',
                'queueId': queue_id,
                'queueName': queue_name,
                'multiQueue': bool(multi_queue),
                'itemId': item.get('id'),
                'progressKey': pkey,
                'targetCount': target,
                'title': title,
                'folderName': item.get('folderName') or extract_char_from_title(title),
                'baseDir': save_dir,
                'payload_fn': (lambda bp=base_p, bu=base_u, chs=chars, m=mid, rw=w, rh=h, stp=steps, gd=guid, sd=seed, rfs=eff_refs: build_nai_payload(
                    prompt=bp,
                    uc=bu,
                    characters=chs,
                    model_id=m,
                    width=rw,
                    height=rh,
                    steps=stp,
                    scale=gd,
                    cfg_rescale=def_rescale,
                    sampler=def_sampler,
                    noise_schedule=def_sched,
                    seed=sd,
                    references=rfs,
                )),
            }
            per_item_remaining.append([spec, rem])

        tasks = []
        if opts.get('runOrder') == 'turns':
            turn_sz = max(1, int(opts.get('turnSize') or 5))
            active = True
            while active:
                active = False
                for pair in per_item_remaining:
                    if pair[1] > 0:
                        take = min(turn_sz, pair[1])
                        for _ in range(take):
                            tasks.append(dict(pair[0]))
                        pair[1] -= take
                        if pair[1] > 0:
                            active = True
        else:
            for spec, rem in per_item_remaining:
                for _ in range(rem):
                    tasks.append(dict(spec))
        return tasks

    def _coordinator_thread(self, mode, active_keys, task_info, initial_state):
        task_cond = threading.Condition()
        progress_lock = threading.Lock()
        pending = list(task_info.get('tasks') or [])
        auto_seq = 0
        in_flight = 0
        forever = bool(task_info.get('forever'))
        auto_factory = task_info.get('auto_factory')
        auto_limit = int(task_info.get('total') or 0)
        fatal_errors = []
        i2i_done_counts = {}

        def claim_next_task():
            nonlocal auto_seq, pending, in_flight
            with task_cond:
                while not self._cancel.is_set():
                    if mode == 'auto':
                        if forever or auto_seq < auto_limit:
                            t = auto_factory(auto_seq)
                            auto_seq += 1
                            in_flight += 1
                            return t
                    elif pending:
                        t = pending.pop(0)
                        in_flight += 1
                        return t
                    elif mode == 'queue' and task_info.get('loop_queue') and in_flight == 0:
                        loop_ids = list(task_info.get('loop_queue_ids') or [])
                        if not loop_ids:
                            return None
                        cur_st = reset_queues_progress(loop_ids)
                        loop_set = set(loop_ids)
                        loop_queues = [q for q in (cur_st.get('queues') or []) if q.get('id') in loop_set and (q.get('items') or [])]
                        pending = self._build_multi_queue_tasks(
                            loop_queues,
                            task_info['baseDir'],
                            task_info.get('multi_order') or 'sequential',
                            auto_refs=((cur_st.get('auto') or {}).get('references')) or [],
                        )
                        with self._lock:
                            self._total += len(pending)
                        if pending:
                            t = pending.pop(0)
                            in_flight += 1
                            task_cond.notify_all()
                            return t
                        return None

                    if in_flight > 0:
                        # 다른 병렬 워커가 진행 중일 때 401/402로 재큐잉될 수 있으므로 성급히 스레드를 종료하지 않고 대기
                        task_cond.wait(timeout=0.4)
                        continue
                    return None
                return None

        def finish_claimed_task():
            nonlocal in_flight
            with task_cond:
                in_flight = max(0, in_flight - 1)
                task_cond.notify_all()

        def requeue_task(task):
            nonlocal auto_seq, in_flight
            with task_cond:
                in_flight = max(0, in_flight - 1)
                if mode == 'auto':
                    auto_seq = max(0, auto_seq - 1)
                else:
                    pending.insert(0, task)
                task_cond.notify_all()

        def worker_loop(key_entry):
            kid = key_entry['id']
            klbl = key_entry['label']
            tok = key_entry['token']
            last_done_ts = 0.0
            last_sha1 = None
            v5_gen_since_check = 0

            while not self._cancel.is_set():
                cur_state = load_state()
                cur_settings = (cur_state.get('settings') or {})
                self._check_long_rest(cur_settings, kid)
                if self._cancel.is_set():
                    break

                task = claim_next_task()
                if task is None:
                    self._set_worker(kid, 'idle', '대기 작업 없음')
                    break

                # 키별 독립 3~10초 랜덤 간격 유지 (이전 완료 시각 기준)
                if last_done_ts > 0:
                    gmin = max(3.0, min(120.0, _num_float(cur_settings.get('gapMin'), 3.0)))
                    gmax = max(gmin, min(120.0, _num_float(cur_settings.get('gapMax'), 10.0)))
                    target_gap = random.uniform(gmin, gmax)
                    elapsed = time.time() - last_done_ts
                    remain = target_gap - elapsed
                    if remain > 0.05:
                        self._set_worker(kid, 'cooling', f'쉬는 중 ({remain:.1f}초)')
                        if not _sleep_interruptible(remain, self._cancel):
                            requeue_task(task)
                            break

                if self._cancel.is_set():
                    requeue_task(task)
                    break

                title_disp = task.get('title') or (task.get('entry') or {}).get('name') or (task.get('record') or {}).get('name') or '생성'
                if task.get('kind') == 'queue' and task.get('multiQueue') and task.get('queueName'):
                    q_short = str(task['queueName']).strip()
                    if len(q_short) > 18:
                        q_short = '…' + q_short[-17:]
                    title_disp = f'[{q_short}] {title_disp}'
                self._set_worker(kid, 'working', f'생성 중 · {title_disp}', queue_id=(task.get('queueId') or ''))

                # 1) 로컬 파일 읽기 / 페이로드 생성 (개별 원본 파일 손상 시 해당 항목만 건너뜀)
                try:
                    payload, save_spec = self._materialize_task(task, cur_settings, cur_state)
                except Exception as mat_ex:
                    finish_claimed_task()
                    err_txt = str(mat_ex)
                    fatal_errors.append(f'{klbl}: {err_txt}')
                    self._set_worker(kid, 'error', f'파일 오류 · {err_txt[:70]}', error=err_txt)
                    if task.get('kind') in ('i2i', 'regen'):
                        continue
                    break

                # 1-b) NAI V5 배터리 잔량 주기적 확인 & 무료 배터리 소진 시 Anlas 보호
                model_str = str(payload.get('model') or '')
                is_v5_req = model_str.startswith('nai-diffusion-5')
                if is_v5_req:
                    p_params = payload.get('parameters') or {}
                    req_pixels = int(p_params.get('width') or 832) * int(p_params.get('height') or 1216)
                    req_steps = int(p_params.get('steps') or 28)
                    has_refs = bool(p_params.get('director_reference_images'))
                    is_opus_free_shape = (req_pixels <= 1048576 and req_steps <= 28 and not has_refs)
                    protect_anlas = bool(cur_settings.get('protectAnlas', False))

                    cached_st = _KEY_STATUS_CACHE.get(kid)
                    age_s = time.time() - float((cached_st or {}).get('checked_at') or 0)
                    cached_pct = float((((cached_st or {}).get('v5') or {}).get('totalPercent')) or 0)

                    need_check = False
                    if not cached_st or cached_st.get('ok') is not True:
                        need_check = True
                    elif protect_anlas and age_s > 45 and v5_gen_since_check == 0:
                        need_check = True
                    elif not protect_anlas and age_s > 180 and v5_gen_since_check == 0:
                        need_check = True
                    elif protect_anlas and cached_pct <= 2 and v5_gen_since_check >= 1:
                        need_check = True
                    elif protect_anlas and cached_pct <= 5 and v5_gen_since_check >= 4:
                        need_check = True
                    elif v5_gen_since_check >= 12:
                        need_check = True

                    if need_check:
                        refreshed = self._refresh_worker_quota(kid, tok)
                        if refreshed is not None:
                            cached_st = refreshed
                            v5_gen_since_check = 0

                    if protect_anlas and is_opus_free_shape and cached_st and cached_st.get('ok') is True:
                        v5_st = cached_st.get('v5') or {}
                        if (not v5_st.get('hasBattery')) or v5_st.get('isNegative') or float(v5_st.get('totalPercent') or 0) <= 0:
                            requeue_task(task)
                            msg_p = 'V5 무료 배터리 0% (Anlas 보호)'
                            fatal_errors.append(f'{klbl}: {msg_p}')
                            self._set_worker(kid, 'paused', f'일시중지 · {msg_p}', error=msg_p)
                            break

                # 2) NAI API 호출 + 랜덤 시드 동일 이미지(SHA-1) 수신 시 새 랜덤 시드로 재요청
                try:
                    is_random_seed = bool(payload.get('_random_seed', True))
                    raw_bytes = None
                    raw_name = 'image.png'
                    for dup_try in range(3):
                        if dup_try > 0 and is_random_seed:
                            new_seed = random.randint(1, 2**31 - 1)
                            payload['parameters']['seed'] = new_seed
                            payload['parameters']['extra_noise_seed'] = new_seed
                        rb, rn = call_nai_raw(payload, tok, cancel_event=self._cancel)
                        digest = hashlib.sha1(rb).hexdigest()
                        raw_bytes, raw_name = rb, rn
                        if last_sha1 and digest == last_sha1 and is_random_seed and dup_try < 2:
                            continue
                        last_sha1 = digest
                        break

                    last_done_ts = time.time()
                    saved_path = save_generated_image(
                        raw_bytes,
                        raw_name,
                        save_spec['outDir'],
                        save_spec['saveTitle'],
                        save_format=save_spec['saveFormat'],
                        numbering=save_spec['numbering'],
                        strip_counter=save_spec.get('stripCounter', True),
                    )

                    extra_info = self._record_task_completion(task, saved_path, raw_bytes, progress_lock, i2i_done_counts)
                    sync_info = {}
                    if cur_settings.get('autoSyncCull', True):
                        try:
                            sync_info = self._on_file_saved(saved_path, save_spec['baseDir']) or {}
                        except Exception:
                            sync_info = {}

                    rec_item = {
                        'path': saved_path,
                        'name': os.path.basename(saved_path),
                        'folder': os.path.dirname(saved_path),
                        'keyId': kid,
                        'keyLabel': klbl,
                        'ts': int(last_done_ts),
                        **sync_info,
                        **extra_info,
                    }
                    with self._lock:
                        self._done += 1
                        self._recent.insert(0, rec_item)
                        if len(self._recent) > 80:
                            self._recent = self._recent[:80]

                    if is_v5_req:
                        v5_gen_since_check += 1
                    finish_claimed_task()
                    self._set_worker(kid, 'working', f'저장 완료 · {os.path.basename(saved_path)}', inc_done=True)
                    try:
                        self._on_event('onOutputSaved', {
                            'item': rec_item,
                            'status': self.status(),
                        })
                    except Exception:
                        pass

                except InterruptedError:
                    requeue_task(task)
                    break
                except NaiKeyFatalError as fe:
                    requeue_task(task)
                    fatal_errors.append(f'{klbl}: {fe}')
                    self._set_worker(kid, 'paused', f'일시중지 · {fe}', error=str(fe))
                    break
                except Exception as ex:
                    requeue_task(task)
                    if not self._cancel.is_set():
                        err_txt = str(ex)
                        fatal_errors.append(f'{klbl}: {err_txt}')
                        self._set_worker(kid, 'error', f'오류 · {err_txt[:80]}', error=err_txt)
                    break

        threads = [threading.Thread(target=worker_loop, args=(k,), daemon=True) for k in active_keys]
        for th in threads:
            th.start()
        for th in threads:
            th.join()

        cancelled = self._cancel.is_set()
        with self._lock:
            self._running = False
            self._resting_until = 0.0
            done_cnt = self._done
            for w in self._workers.values():
                w['queueId'] = ''
                if w['state'] not in ('paused', 'error'):
                    w['state'] = 'idle'
                    w['detail'] = '중지됨' if cancelled else '완료'

        if done_cnt > 0:
            try:
                test_keys([k['id'] for k in active_keys])
                with self._lock:
                    for k in active_keys:
                        w = self._workers.get(k['id'])
                        st_k = _KEY_STATUS_CACHE.get(k['id']) or {}
                        if w and st_k:
                            w['tier'] = st_k.get('tier')
                            w['anlas'] = st_k.get('anlas')
                            w['v5'] = st_k.get('v5')
            except Exception:
                pass

        unfinished = bool(pending) or (mode == 'auto' and not forever and done_cnt < auto_limit)
        aborted = bool(not cancelled and fatal_errors and (done_cnt == 0 or unfinished))
        if cancelled:
            note = f'출력을 멈췄어요. ({done_cnt}장 저장)' if done_cnt > 0 else '출력을 멈췄어요.'
        elif aborted:
            prefix = f'출력 중단 ({done_cnt}장 저장 후 일시중지/오류): ' if done_cnt > 0 else '출력 중단: '
            note = prefix + ' / '.join(fatal_errors[:2])
        else:
            note = f'출력 완료! 총 {done_cnt}장 저장했어요.'
        try:
            self._on_event('onOutputFinished', {
                'cancelled': cancelled,
                'aborted': aborted,
                'done': done_cnt,
                'errors': fatal_errors,
                'note': note,
                'status': self.status(),
                'keys': public_keys(),
                'sound': bool((load_state().get('settings') or {}).get('soundNotify', True)) and not cancelled and (done_cnt > 0 or aborted),
            })
        except Exception:
            pass

    def _materialize_task(self, task, settings, full_state=None):
        kind = task['kind']
        save_fmt = settings.get('saveFormat') or 'webp'
        by_date = bool(settings.get('byDate', True))
        by_char = bool(settings.get('byChar', True))
        base_dir = task['baseDir']

        if kind in ('auto', 'queue'):
            payload = task['payload_fn']()
            out_dir = resolve_save_folder(
                base_dir,
                save_name=task['title'],
                folder_name=task.get('folderName') or '',
                by_date=by_date,
                by_char=by_char,
            )
            return payload, {
                'baseDir': base_dir,
                'outDir': out_dir,
                'saveTitle': task['title'],
                'saveFormat': save_fmt,
                'numbering': 'paren',
                'stripCounter': True,
            }

        if kind == 'i2i':
            ent = task['entry']
            cfg = task['cfg']
            path = ent['path']
            meta = extract_full_meta(path)
            with Image.open(path) as im0:
                rgb = ImageOps.exif_transpose(im0).convert('RGB')
                w0, h0 = rgb.size
                tw, th = _clamp_nai_dims(w0, h0)
                if (tw, th) != (w0, h0):
                    rgb = rgb.resize((tw, th), Image.LANCZOS)
                b64 = nai._b64_png(rgb)

            pq_hit = (task.get('pqMap') or {}).get(ent['scanKey'])
            rem_csv = cfg.get('removeTags') or ''
            prompt_src = cfg.get('promptSource') or 'image'
            auto_st = ((full_state or {}).get('auto') or {})
            q_chars = []
            m_chars = meta.get('characters') or []

            if pq_hit:
                base_p = pq_hit.get('base') if pq_hit.get('base') is not None else (meta.get('prompt') or '')
                neg_p = pq_hit.get('negative') or meta.get('negative') or ''
                q_chars = pq_hit.get('characters') or []
                chars = []
                for ci, qc in enumerate(q_chars):
                    cx = m_chars[ci]['x'] if len(q_chars) == len(m_chars) and ci < len(m_chars) else 0.5
                    cy = m_chars[ci]['y'] if len(q_chars) == len(m_chars) and ci < len(m_chars) else 0.5
                    chars.append({'prompt': qc.get('prompt', ''), 'uc': qc.get('negative', ''), 'x': cx, 'y': cy})
            elif prompt_src == 'auto':
                base_p = edit_prompt_tags(auto_st.get('basePrompt') or '', cfg.get('baseMode') or 'keep', cfg.get('addBase') or '', rem_csv)
                neg_p = edit_prompt_tags(auto_st.get('baseNegativePrompt') or '', cfg.get('negMode') or 'keep', cfg.get('addNegative') or '', rem_csv)
                chars = auto_st.get('characters') or []
            else:
                base_p = edit_prompt_tags(meta.get('prompt') or '', cfg.get('baseMode') or 'keep', cfg.get('addBase') or '', rem_csv)
                neg_p = edit_prompt_tags(meta.get('negative') or '', cfg.get('negMode') or 'keep', cfg.get('addNegative') or '', rem_csv)
                chars = m_chars

            mid = resolve_model_id(cfg.get('model') or meta.get('model'), fallback='nai-diffusion-4-5-full')
            use_img_st = (cfg.get('settingsSource') != 'custom')
            steps = _num_int(meta.get('steps'), 28) if use_img_st else _num_int(cfg.get('customSteps'), 28)
            scale = _num_float(meta.get('scale'), 5.0) if use_img_st else _num_float(cfg.get('customGuidance'), 5.0)
            sampler = (meta.get('sampler') or 'k_euler_ancestral') if use_img_st else (cfg.get('customSampler') or 'k_euler_ancestral')
            sched = meta.get('noiseSchedule') if use_img_st else 'karras'
            rescale = _num_float(meta.get('cfgRescale'), 0.0) if use_img_st else 0.0
            seed = meta.get('seed') if (cfg.get('seedSource') == 'image' and task.get('subIdx', 0) == 0) else None

            is_replay = bool(meta.get('found') and prompt_src != 'auto' and (not pq_hit or neg_p))
            coords_ov = meta.get('useCoords') if (prompt_src != 'auto' and (not pq_hit or len(q_chars) == len(m_chars))) else None

            i2i_refs = _resolve_effective_references(
                own_refs=(pq_hit or {}).get('references') or cfg.get('references'),
                use_auto=bool(cfg.get('useAutoReferences')),
                fallback_refs=cfg.get('references'),
                auto_refs=auto_st.get('references'),
            )
            payload = build_nai_payload(
                prompt=base_p,
                uc=neg_p,
                characters=chars,
                model_id=mid,
                width=tw,
                height=th,
                steps=steps,
                scale=scale,
                cfg_rescale=rescale,
                sampler=sampler,
                noise_schedule=sched,
                seed=seed,
                replay=is_replay,
                use_coords_override=coords_ov,
                use_order_override=meta.get('useOrder') if prompt_src != 'auto' else None,
                legacy_uc_override=meta.get('legacyUc') if prompt_src != 'auto' else None,
                image_b64=b64,
                strength=_num_float(cfg.get('strength'), 0.4),
                noise=_num_float(cfg.get('noise'), 0.0),
                references=i2i_refs,
            )
            raw_suffix = cfg.get('suffix')
            suffix = '_i2i' if raw_suffix is None else str(raw_suffix)
            base_stem = strip_save_counter(ent['stem']) or ent['stem']
            save_title = f"{base_stem}{suffix}"
            out_dir = resolve_save_folder(base_dir, save_name=base_stem, by_date=by_date, by_char=by_char)
            return payload, {
                'baseDir': base_dir,
                'outDir': out_dir,
                'saveTitle': save_title,
                'saveFormat': save_fmt,
                'numbering': 'paren',
                'stripCounter': False,
            }

        if kind == 'regen':
            rec = task['record']
            cfg = task['cfg']
            rg_refs = _resolve_effective_references(
                own_refs=cfg.get('references'),
                use_auto=bool(cfg.get('useAutoReferences')),
                auto_refs=((full_state or {}).get('auto') or {}).get('references'),
            )
            prev = preview_regen_payload(rec, variety=(cfg.get('variety') in (True, 'on')), model_map=cfg.get('modelMap'), references=rg_refs)
            if not prev.get('ok'):
                raise RuntimeError(prev.get('why') or '기록 재생성 페이로드 생성 실패')
            lbl_ko = {'pick': '채택', 'hold': 'B컷', 'reject': '탈락', 'none': '미분류'}.get(rec.get('label') or 'none', '미분류')
            ch = sanitize_folder_seg(rec.get('char') or '') or '미분류'
            layout = cfg.get('layout') or 'cull'
            if layout == 'original':
                out_dir = os.path.dirname(rec['path'])
            elif layout == 'char':
                out_dir = os.path.join(base_dir, ch, lbl_ko)
            elif layout == 'flat':
                out_dir = base_dir
            else:
                out_dir = os.path.join(base_dir, '_셀렉', lbl_ko, ch)
            orig_fmt = 'png' if rec.get('ext') == '.png' else 'webp'
            return prev['payload'], {
                'baseDir': base_dir,
                'outDir': out_dir,
                'saveTitle': rec['name'],
                'saveFormat': orig_fmt if save_fmt == 'auto' else save_fmt,
                'numbering': 'bracket',
                'stripCounter': True,
            }

        raise RuntimeError(f'지원하지 않는 작업 종류: {kind}')

    def _record_task_completion(self, task, saved_path, raw_bytes, progress_lock, i2i_done_counts):
        kind = task['kind']
        with progress_lock:
            if kind == 'queue':
                pkey = task['progressKey']
                qid = task.get('queueId') or ''
                done_val = record_queue_item_progress(qid, pkey, task['targetCount'])
                return {
                    'queueId': qid,
                    'queueName': task.get('queueName') or '',
                    'progressKey': pkey,
                    'itemDone': done_val,
                    'itemTotal': task['targetCount'],
                }

            if kind == 'i2i':
                ent = task['entry']
                folder = task['folder']
                ck = (folder, ent['name'])
                i2i_done_counts[ck] = i2i_done_counts.get(ck, 0) + 1
                if i2i_done_counts[ck] >= max(1, _num_int(task.get('perImage'), 1)):
                    st = load_state()
                    dmap = dict((st.get('i2i') or {}).get('doneMap') or {})
                    lst = list(dmap.get(folder) or [])
                    if ent['name'] not in lst:
                        lst.append(ent['name'])
                    dmap[folder] = lst
                    save_state_patch({'i2i': {'doneMap': dmap}})
                    return {'i2iName': ent['name'], 'i2iFolder': folder}
                return {}

            if kind == 'regen':
                rec = task['record']
                verdict = compare_image_similarity(rec['path'], raw_bytes)
                rec_done = {'savedPath': saved_path, 'verdict': verdict, 'ts': int(time.time())}
                st = load_state()
                dmap = dict((st.get('regen') or {}).get('doneMap') or {})
                dmap[rec['path']] = rec_done
                save_state_patch({'regen': {'doneMap': dmap}})
                return {'regenOrig': rec['path'], 'verdict': verdict, 'regenDone': rec_done}

        return {}
