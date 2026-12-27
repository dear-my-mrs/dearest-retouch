"""보정 작업실 v2.0 — 얼굴 셀렉(내 안목 복사) · 색감/AI 보정 · NAI 찐빠보정 · 자르기 · 검수.
실행: python app.py   (또는 '보정 작업실 실행.bat')"""
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback
from collections import OrderedDict

import numpy as np
from PIL import Image, ImageOps

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import core
import imgserver
import updater

SETTINGS = os.path.join(HERE, '설정.json')
EDITS_FILE = os.path.join(HERE, 'edits.json')
LASTRUN_FILE = os.path.join(HERE, 'last_run.json')

APP_VERSION = updater.local_info().get('version', '2.0.0')
_NOA = dict(hair=dict(on=True, color='#673b30', strength=1.0, mode='pick', src_hue=25.0, src_tol=30.0),
            eyes=dict(on=True, color='#8fc4ca', strength=1.0))
_SHEP = dict(hair=dict(on=False, color='#2b2b33', strength=1.0, mode='all', src_hue=None, src_tol=30.0),
             eyes=dict(on=True, color='#4884cf', strength=1.0))
PREV_W = 1600
FOLDER_FX_KEYS = (
    'erase', 'nose', 'nose_amt', 'nose_sens',
    'head', 'head_amt', 'head_top', 'head_range', 'head_fill',
    'widen', 'widen_amt', 'widen_split', 'widen_l', 'widen_r', 'bg_fill_mode',
    'bg', 'bg_blur', 'bg_desat',
    'faceshape', 'face_w', 'face_jaw', 'face_gap', 'face_eye', 'face_mid',
    'neck', 'neck_amt',
)
DEFAULT_COLORS = {'노아': _NOA, '노이': _NOA, '셰퍼드': _SHEP, '하운드': _SHEP}


def _log_error(where, e):
    try:
        with open(os.path.join(HERE, '오류.log'), 'a', encoding='utf-8') as f:
            f.write(f"\n[{time.strftime('%Y-%m-%d %H:%M:%S')}] {where}: {e}\n{traceback.format_exc()}")
    except Exception:
        pass


def _read_json(path, default):
    try:
        if os.path.exists(path):
            with open(path, encoding='utf-8') as f:
                return json.load(f)
    except Exception:
        pass
    return default


def _write_json_atomic(path, data):
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except Exception as e:
        _log_error(f'저장({os.path.basename(path)})', e)


def _ai_ok():
    try:
        import ai
        return ai.available()
    except Exception:
        return False


class Api:
    def __init__(self):
        self._win = None
        self._srv = imgserver.ImageServer()
        self._srv.start()
        self._engine = core.Engine()
        self._sources = []          # [{id, path, name, files, on, virtual?}]
        self._next_id = 1
        self._prev = OrderedDict()  # path -> cache dict (max 6)
        self._crop_cache = OrderedDict()  # path -> {W, H, face} (max 60)
        self._cancel = threading.Event()
        self._cull_cancel = threading.Event()
        self._running = False
        self._culling = False
        self._nai_busy = False
        self._nai_cancel = threading.Event()
        self._nai_cands = OrderedDict()  # cand_id -> {path, image, seed, mode, model, meta}
        self._liq_cands = OrderedDict()  # cand_id -> {path, arr}
        self._deform_cache = OrderedDict()
        self._deform_lock = threading.Lock()
        self._df_gen = 0
        self._filter_cache = OrderedDict()
        self._filter_lock = threading.Lock()
        self._flt_gen = 0
        self._cull_move_log = []         # [[orig_path, moved_path], ...]
        self._lock = threading.RLock()
        self._prev_lock = threading.Lock()
        self._write_locks = {
            SETTINGS: threading.Lock(),
            EDITS_FILE: threading.Lock(),
            LASTRUN_FILE: threading.Lock(),
        }
        self._save_timers = {}

        # 설정 로드 + v1.9.9 설정.json 자동 분리 마이그레이션
        self._settings = _read_json(SETTINGS, {})
        self._edits = _read_json(EDITS_FILE, {})
        self._last_run = _read_json(LASTRUN_FILE, {})

        migrated = False
        if 'per' in self._settings:
            old_per = self._settings.pop('per') or {}
            if old_per and not self._edits.get('per'):
                self._edits['per'] = old_per
                _write_json_atomic(EDITS_FILE, self._edits)
            migrated = True
        if 'last_run' in self._settings:
            old_lr = self._settings.pop('last_run') or {}
            if old_lr and not self._last_run:
                self._last_run = old_lr
                _write_json_atomic(LASTRUN_FILE, self._last_run)
            migrated = True
        self._edits.setdefault('per', {})
        self._edits.setdefault('crop_ov', {})
        self._edits.setdefault('excluded', [])
        if migrated:
            _write_json_atomic(SETTINGS, self._settings)

        # 지난번에 그래픽카드(DirectML) 사용 중 강제 종료되었으면 자동으로 CPU 로 전환, 사용자 설정 존중
        import gpu
        self._gpu_notice = None
        if gpu.crashed_last_time():
            if self._settings.get('use_gpu', False):
                self._settings['use_gpu'] = False
                self._write_settings(immediate=True)
                self._gpu_notice = '지난번에 그래픽카드 가속 중 비정상 종료되어 안전하게 CPU 모드로 전환했어요.'
            gpu.unmark()
        gpu.USE = bool(self._settings.get('use_gpu', False))

        try:
            import ai
            ai.ensure_models(background=True)
        except Exception:
            pass

        if 'preset_fx' not in self._settings:
            last = self._settings.get('last') or {}
            pn, lfx = last.get('preset'), last.get('fx') or {}
            pf = {}
            if pn and pn in self._settings.get('user_presets', {}) and lfx:
                pf[pn] = {k: lfx[k] for k in FOLDER_FX_KEYS if k in lfx}
            self._settings['preset_fx'] = pf
            self._write_settings()

        self._max = False
        self._pgen = 0
        import output_studio
        self._output_runner = output_studio.OutputRunner(
            on_event=self._push,
            on_file_saved=self._on_output_file_saved,
        )

    # ---------------------------------------------------------- 디바운스 원자적 저장
    def _schedule_write(self, path, data, delay=0.25):
        def flush():
            with self._write_locks[path]:
                _write_json_atomic(path, data)
        old = self._save_timers.get(path)
        if old is not None:
            old.cancel()
        if delay <= 0:
            flush()
        else:
            t = threading.Timer(delay, flush)
            t.daemon = True
            self._save_timers[path] = t
            t.start()

    def _write_settings(self, immediate=False):
        self._schedule_write(SETTINGS, self._settings, 0.0 if immediate else 0.25)

    def _write_edits(self, immediate=False):
        self._schedule_write(EDITS_FILE, self._edits, 0.0 if immediate else 0.25)

    def _write_last_run(self):
        self._schedule_write(LASTRUN_FILE, self._last_run, 0.0)

    def flush_all(self):
        try:
            self._output_runner.stop()
        except Exception:
            pass
        for p, t in list(self._save_timers.items()):
            try:
                t.cancel()
            except Exception:
                pass
        with self._write_locks[SETTINGS]:
            _write_json_atomic(SETTINGS, self._settings)
        with self._write_locks[EDITS_FILE]:
            _write_json_atomic(EDITS_FILE, self._edits)

    # ---------------------------------------------------------- 상태
    def get_state(self):
        s = self._settings
        import nai
        try:
            import selector
            cull_st = selector.status()
        except Exception:
            cull_st = dict(ok=False, profile_ok=False)
        return dict(
            version=APP_VERSION,
            win_max=bool(self._max or self._is_os_maximized()),
            img_base=self._srv.base_url(),
            img_tok=self._srv.token,
            sources=self._sources_view(),
            presets={k: core.clean_params(v) for k, v in core.PRESETS.items()},
            user_presets={k: core.clean_params(v) for k, v in s.get('user_presets', {}).items()},
            preset_fx=s.get('preset_fx', {}),
            last=s.get('last', {}),
            colors=s.get('colors', DEFAULT_COLORS),
            use_gpu=bool(s.get('use_gpu', False)),
            gpu_notice=self._gpu_notice,
            per_keys=sorted((self._edits.get('per') or {}).keys()),
            crop_ov=self._edits.get('crop_ov') or {},
            excluded=self._edits.get('excluded') or [],
            cull=cull_st,
            char_deforms=s.get('char_deforms', {}),
            ui=s.get('ui', {}),
            nai=dict(has_key=nai.has_key(), models=nai.MODELS, default_uc=nai.DEFAULT_UC, base=self._settings.get('nai_base') or {}, presets=self._settings.get('nai_presets') or {}, macros=self._settings.get('nai_macros') or {}),
            output=self.output_init_data(),
            has_review=bool((self._last_run or {}).get('items')),
            review_warn=sum(1 for it in (self._last_run or {}).get('items', []) if it.get('warn') and os.path.exists(it.get('dst', ''))),
        )

    def ui_set(self, key, value):
        """화면 상태(마지막 탭 · 라이트/다크 · 사이드바 접힘 · 한장 편집 옵션) 저장.
        WebView2 가 개인 모드로 떠서 localStorage 는 앱을 껐다 켜면 지워지므로 설정.json 에 둔다."""
        if key not in (
            'last_tab', 'theme', 'sb_collapsed', 'df_fill_mode', 'df_iris_fill',
            'flt_lock', 'flt_preset', 'flt_params', 'flt_view',
        ):
            return False
        ui = self._settings.setdefault('ui', {})
        if ui.get(key) != value:
            ui[key] = value
            self._write_settings()
        return True

    def set_gpu(self, on):
        import gpu, head
        if self._running or self._culling:
            return dict(ok=False, why='작업이 끝난 뒤에 바꿀 수 있어요')
        self._settings['use_gpu'] = bool(on)
        self._write_settings(immediate=True)
        gpu.USE = bool(on)
        self._engine.reset_device()
        try:
            head.reset_sessions()
        except Exception:
            pass
        return dict(ok=True, device=self.device())

    def per_get(self, path):
        return (self._edits.get('per') or {}).get(path)

    def per_set(self, path, data):
        d = self._edits.setdefault('per', {})
        if data and 'd' in data:
            data = dict(data)
            data['d'] = {k: float(v) for k, v in (data.get('d') or {}).items() if abs(float(v or 0)) > 1e-6}
            if not data['d']:
                data.pop('d')
        if data and not data.get('eye_brush'):
            data = dict(data)
            data.pop('eye_brush', None)
            data.pop('eye_brush_char', None)
        if data and any(data.get(k) for k in ('pins', 'push', 'erase', 'fix', 'off', 'widen_off', 'sh', 'head_c', 'eyes', 'eye_brush', 'hair_pts', 'd')):
            d[path] = data
        else:
            d.pop(path, None)
        self._write_edits()
        return sorted(d.keys())

    def per_list(self):
        return sorted((self._edits.get('per') or {}).keys())

    def crop_ov_set(self, overrides):
        self._edits['crop_ov'] = dict(overrides or {})
        self._write_edits()
        return True

    def set_excluded(self, paths):
        self._edits['excluded'] = sorted(set(paths or []))
        self._write_edits()
        return self._edits['excluded']

    def save_last(self, data):
        if isinstance(data, dict):
            self._settings.setdefault('last', {}).update(data)
            self._write_settings()

    def save_preset(self, name, params, fx=None):
        name = (name or '').strip()
        if not name:
            return False
        self._settings.setdefault('user_presets', {})[name] = core.clean_params(params)
        if isinstance(fx, dict):
            self._settings.setdefault('preset_fx', {})[name] = fx
        self._write_settings(immediate=True)
        return True

    def delete_preset(self, name):
        self._settings.get('user_presets', {}).pop(name, None)
        self._settings.get('preset_fx', {}).pop(name, None)
        self._write_settings(immediate=True)
        return True

    def device(self):
        try:
            return self._engine.upscaler().device
        except Exception as e:
            return f'사용 불가 ({e})'

    # ---------------------------------------------------------- 소스 관리
    def _excluded_set(self):
        return set(self._edits.get('excluded') or [])

    def _sources_view(self):
        with self._lock:
            fc = self._settings.get('folder_cfg', {})
            excl = self._excluded_set()
            out = []
            for s in self._sources:
                files_snap = list(s['files'])
                active_n = sum(1 for f in files_snap if f not in excl)
                out.append(dict(
                    id=s['id'],
                    path=s['path'],
                    name=s['name'],
                    count=len(files_snap),
                    active_count=active_n,
                    on=s['on'],
                    is_file=os.path.isfile(s['path']),
                    virtual=bool(s.get('virtual')),
                    cfg=fc.get(s['path']),
                ))
            return out

    def set_folder_cfg(self, sid, cfg):
        with self._lock:
            fc = self._settings.setdefault('folder_cfg', {})
            for src in self._sources:
                if src['id'] == sid:
                    if cfg:
                        fc[src['path']] = cfg
                    else:
                        fc.pop(src['path'], None)
        self._write_settings()
        return self._sources_view()

    def drop_take(self, names=None):
        """화면에 놓인 파일·폴더의 실제 경로를 꺼낸다 (화면의 drop 리스너가 부름)."""
        try:
            from webview.dom import _dnd_state
        except Exception:
            return []
        if not _dnd_state.get('num_listeners'):
            _dnd_state['num_listeners'] = 1          # 0이면 pywebview가 놓인 경로를 버림 (다음 번부터라도 받게)
        want = max(1, len(names or []))
        box = _dnd_state.setdefault('paths', [])
        end = time.time() + 1.5
        while len(box) < want and time.time() < end:
            time.sleep(0.02)
        if len(box) < want:
            time.sleep(0.05)
        items = []
        while box:
            try:
                items.append(box.pop(0))
            except IndexError:
                break
        import urllib.parse
        out, seen = [], set()
        for it in items:
            p = it[1] if isinstance(it, (tuple, list)) and len(it) >= 2 else it
            if not p:
                continue
            p = str(p)
            if not os.path.exists(p):
                q = urllib.parse.unquote(p)
                if os.path.exists(q):
                    p = q
            k = os.path.normcase(os.path.normpath(p))
            if k in seen:
                continue
            seen.add(k)
            out.append(p)
        return out

    def add_paths(self, paths, recursive=True):
        for p in paths or []:
            p = os.path.normpath(p)
            if not os.path.exists(p):
                continue
            with self._lock:
                if any(os.path.normcase(s['path']) == os.path.normcase(p) and not s.get('virtual') for s in self._sources):
                    continue
            files = [f for f in core.list_images(p, recursive) if os.path.isfile(f) and os.path.getsize(f) > 0]
            if not files:
                continue
            with self._lock:
                if any(os.path.normcase(s['path']) == os.path.normcase(p) and not s.get('virtual') for s in self._sources):
                    continue
                self._sources.append(dict(id=self._next_id, path=p, name=os.path.basename(p) or p, files=files, on=True))
                self._next_id += 1
        return self._sources_view()

    def rescan(self, recursive=True):
        with self._lock:
            snap = [(s, bool(s.get('virtual')), s['path'], list(s['files'])) for s in self._sources]
        rebuilt = []
        for s, is_virt, spath, prev_files in snap:
            if is_virt:
                new_files = [f for f in prev_files if os.path.isfile(f) and os.path.getsize(f) > 0]
            else:
                new_files = [f for f in core.list_images(spath, recursive) if os.path.isfile(f) and os.path.getsize(f) > 0]
            rebuilt.append((s, new_files))
        with self._lock:
            for s, new_files in rebuilt:
                existing_norm = {os.path.normcase(f) for f in new_files}
                # 스캔 도중 병렬 출력 워커가 막 추가한 완성 파일 보존
                for cur_f in s['files']:
                    if os.path.normcase(cur_f) not in existing_norm and os.path.isfile(cur_f) and os.path.getsize(cur_f) > 0:
                        new_files.append(cur_f)
                s['files'] = new_files
        return self._sources_view()

    def pick_folder(self, recursive=True):
        import webview
        r = self._win.create_file_dialog(webview.FileDialog.FOLDER, allow_multiple=True)
        return self.add_paths(list(r) if r else [], recursive)

    def pick_files(self, recursive=True):
        import webview
        r = self._win.create_file_dialog(webview.FileDialog.OPEN, allow_multiple=True,
                                         file_types=('이미지 (*.webp;*.png;*.jpg;*.jpeg)',))
        return self.add_paths(list(r) if r else [], recursive)

    def pick_out_dir(self):
        import webview
        r = self._win.create_file_dialog(webview.FileDialog.FOLDER)
        return r[0] if r else None

    def remove_source(self, sid):
        with self._lock:
            self._sources = [s for s in self._sources if s['id'] != sid]
        return self._sources_view()

    def toggle_source(self, sid, on):
        with self._lock:
            for s in self._sources:
                if s['id'] == sid:
                    s['on'] = bool(on)
        return self._sources_view()

    def list_files(self, sid=None):
        """sid가 지정되면 해당 소스, None이면 켜진 모든 소스의 파일 목록 반환 (HTTP 썸네일 URL 포함)."""
        with self._lock:
            excl = self._excluded_set()
            per = set((self._edits.get('per') or {}).keys())
            crop_ov = set((self._edits.get('crop_ov') or {}).keys())
            srcs = [(s['id'], s['path'], list(s['files'])) for s in self._sources if (s['id'] == sid if sid is not None else s['on'])]
        out = []
        seen = set()
        for src_id, spath, sfiles in srcs:
            root = spath if os.path.isdir(spath) else os.path.dirname(spath)
            for f in sfiles:
                nf = os.path.normcase(f)
                if nf in seen:
                    continue
                seen.add(nf)
                try:
                    rel = os.path.relpath(f, root)
                except Exception:
                    rel = os.path.basename(f)
                out.append(dict(
                    path=f,
                    name=os.path.basename(f),
                    rel=rel,
                    sid=src_id,
                    thumb=self._srv.url_thumb(f, 220),
                    raw=self._srv.url_raw(f, 1600),
                    excluded=(f in excl),
                    edited=(f in per),
                    adj=(f in crop_ov),
                ))
        return out

    def suggest_version(self, recursive=True):
        roots = []
        for s in self._sources:
            if not s['on']:
                continue
            if s.get('virtual'):
                roots.extend(s.get('files') or [])
            else:
                roots.append(s['path'])
        return core.next_version(roots, recursive) if roots else '1.0.0'

    def thumb(self, path):
        return self._srv.url_thumb(path, 240)

    def raw_url(self, path, maxw=1600):
        return self._srv.url_raw(path, maxw)

    def image_size(self, path):
        """원본 그림 크기 [가로, 세로] (픽셀 유동화 브러쉬를 그림 픽셀 단위로 재려고). 못 읽으면 None."""
        try:
            with Image.open(path) as im:
                w, h = im.size
                try:
                    if im.getexif().get(0x0112) in (5, 6, 7, 8):     # 옆으로 누운 사진
                        w, h = h, w
                except Exception:
                    pass
                return [int(w), int(h)]
        except Exception:
            return None

    # ---------------------------------------------------------- 색 스포이드 · 캐릭터
    def pick_hue(self, path, fx_, fy_):
        with self._prev_lock:
            c = self._prev.get(path)
        if not c:
            return None
        import recolor
        h, w = c['rgb'].shape[:2]
        x, y = int(np.clip(fx_ * w, 0, w - 1)), int(np.clip(fy_ * h, 0, h - 1))
        r = max(2, w // 300)
        patch = c['rgb'][max(0, y - r):y + r + 1, max(0, x - r):x + r + 1]
        H = recolor.hsv(patch.reshape(-1, 1, 3)).reshape(-1, 3)
        H = H[H[:, 1] > 0.12] if (H[:, 1] > 0.12).any() else H
        ang = np.deg2rad(H[:, 0])
        hue = float(np.rad2deg(np.arctan2(np.sin(ang).mean(), np.cos(ang).mean())) % 360)
        rgbm = np.median(patch.reshape(-1, 3), 0)
        return dict(hue=hue, hex='#%02x%02x%02x' % tuple(int(v * 255 + 0.5) for v in rgbm))

    def who(self, path, names):
        import recolor
        return recolor.character_of(path, names)

    def save_colors(self, colors):
        self._settings['colors'] = colors
        self._write_settings()
        return True

    # ---------------------------------------------------------- 업데이트
    def check_update(self):
        return updater.check()

    def apply_update(self):
        if self._running or self._culling:
            return dict(ok=False, error='작업 중에는 업데이트할 수 없어요')
        def run():
            r = updater.apply(lambda m: self._push('onUpdateProgress', m))
            self._push('onUpdateDone', r)
        threading.Thread(target=run, daemon=True).start()
        return dict(ok=True)

    def restart_app(self):
        _note_close('업데이트 후 다시 켜기')
        self.flush_all()
        try:
            import gpu
            gpu.unmark()
            updater.restart()
        finally:
            threading.Thread(target=self._win.destroy, daemon=True).start()

    def head_status(self):
        return dict(ok=core.head_available())

    def nose_status(self):
        ok = core.nose_available()
        return dict(ok=ok, why=None if ok else core._NOSE_ERR)

    # ---------------------------------------------------------- ① 2갈래 얼굴 셀렉 (내 안목 복사)
    def cull_status(self):
        import selector
        return selector.status()

    def cull_detect_chars(self):
        """켜진 소스의 파일에서 캐릭터 목록을 뽑고, 저장된 값 또는 프롬프트 기반 자동 추론 풀을 반환."""
        import selector
        saved = self._settings.get('char_deforms') or {}
        by_ch = {}
        for s in self._sources:
            if not s['on']:
                continue
            for f in s['files']:
                ch = selector.char_group_key(f)
                if ch not in by_ch:
                    by_ch[ch] = dict(char=ch, count=0, sample=f)
                by_ch[ch]['count'] += 1
        out = []
        for ch, info in sorted(by_ch.items(), key=lambda kv: (-kv[1]['count'], kv[0]))[:24]:
            inf = selector.infer_char_bucket(ch, info['sample'])
            sv = saved.get(ch)
            eff = sv if (sv and sv != 'auto') else inf
            out.append(dict(char=ch, count=info['count'], saved=sv or 'auto', inferred=inf, effective=eff))
        return out

    def cull_set_char_deform(self, char_name, bucket):
        d = self._settings.setdefault('char_deforms', {})
        if not bucket or bucket == 'auto':
            d.pop(char_name, None)
        else:
            d[char_name] = bucket
        self._write_settings()
        return dict(ok=True, char_deforms=d)

    def cull_analyze(self, mode='group', use_aes=False, paths=None, deform_preset='auto', ref_paths=None, char_deforms=None):
        """켜진 소스의 이미지들을 2갈래('group' | 'set') + 캐릭터별 8단계 데포르메 + 기준 얼굴 비교로 분석."""
        if self._culling:
            return dict(ok=False, why='이미 분석 중이에요')
        import selector
        if not selector.available():
            return dict(ok=False, why='얼굴 셀렉 AI 모델(anime_face.onnx, dinov2_small.onnx)이 없어요')
        if paths:
            files = [p for p in paths if os.path.isfile(p)]
        else:
            # 분석 시작 전 실제 디스크 파일 목록 동기화 (이미 _탈락으로 이동·삭제된 유령 경로 차단)
            self.rescan(True)
            seen = set()
            files = []
            for s in self._sources:
                if s['on']:
                    for f in s['files']:
                        if f not in seen and os.path.isfile(f):
                            seen.add(f)
                            files.append(f)
        if not files:
            return dict(ok=False, why='분석할 이미지가 없어요')

        merged_cd = dict(self._settings.get('char_deforms') or {})
        if isinstance(char_deforms, dict):
            merged_cd.update(char_deforms)

        self._cull_cancel.clear()
        self._culling = True

        def work():
            last_t = [0.0]
            def prog(done, total, name):
                now = time.time()
                if now - last_t[0] > 0.18 or done == total:
                    last_t[0] = now
                    self._push('onCullProgress', dict(done=done, total=total, name=name))
            try:
                self._push('onCullProgress', dict(done=0, total=len(files), name='준비 중…'))
                res = selector.analyze_batch(
                    files, mode=mode, use_aes=bool(use_aes),
                    deform_preset=deform_preset or 'auto',
                    char_deforms=merged_cd,
                    ref_paths=ref_paths or [],
                    progress=prog, cancel=self._cull_cancel,
                )
                # 각 항목에 고속 HTTP 얼굴 크롭·썸네일 URL 부착
                def enrich(it):
                    it['face_url'] = self._srv.url_face(it['path'], it.get('face_box'), 320)
                    it['thumb_url'] = self._srv.url_thumb(it['path'], 440)
                    it['raw_url'] = self._srv.url_raw(it['path'], 1600)
                if mode == 'group':
                    for g in res.get('groups', []):
                        for it in g['items']:
                            enrich(it)
                else:
                    for it in res.get('items', []):
                        enrich(it)
                res['cancelled'] = self._cull_cancel.is_set()
                res['feedback'] = selector.status()['feedback']
                self._push('onCullDone', res)
            except Exception as e:
                _log_error('얼굴 셀렉 분석', e)
                self._push('onCullDone', dict(error=str(e)))
            finally:
                self._culling = False

        threading.Thread(target=work, daemon=True, name='CullWorker').start()
        return dict(ok=True, total=len(files))

    def cull_cancel(self):
        self._cull_cancel.set()
        return True

    def cull_feedback(self, path, label):
        """유저 합격('good') / 못생김 탈락('bad') / 취소(None) 기록 → 안목 실시간 학습."""
        import selector
        fb = selector.record_feedback(path, label)
        return dict(ok=True, feedback=fb)

    def cull_save_session(self, picks_list, rejects_list, bcuts_list=None):
        """셀렉 A컷/B컷/탈락 상태를 디스크(edits.json)에 자동 저장해 재시작해도 100% 복구."""
        self._edits['cull_picks'] = list(picks_list or [])
        self._edits['cull_bcuts'] = list(bcuts_list or [])
        self._edits['cull_rejects'] = list(rejects_list or [])
        self._write_edits()
        return True

    def cull_load_session(self):
        return dict(
            picks=list(self._edits.get('cull_picks') or []),
            bcuts=list(self._edits.get('cull_bcuts') or []),
            rejects=list(self._edits.get('cull_rejects') or []),
        )

    def cull_rebuild_profile(self):
        """기준 폴더 이미지로 안목 프로필 재학습."""
        if self._culling or self._running:
            return dict(ok=False, why='다른 작업이 끝난 뒤 실행해 주세요')
        self._culling = True

        def work():
            def prog(done, total, kept, sec):
                self._push('onCullProfileProgress', dict(done=done, total=total, kept=kept, elapsed=round(sec, 1)))
            try:
                st = __import__('selector').build_taste_profile(progress=prog, sample_aes=100)
                self._push('onCullProfileDone', dict(ok=True, stats=st, status=__import__('selector').status()))
            except Exception as e:
                _log_error('안목 프로필 학습', e)
                self._push('onCullProfileDone', dict(ok=False, error=str(e)))
            finally:
                self._culling = False

        threading.Thread(target=work, daemon=True).start()
        return dict(ok=True)

    def cull_pass_to_retouch(self, kept_paths, rejected_paths=None):
        """셀렉 통과 파일만 활성화 (탈락 파일은 제외 목록에 반영)."""
        excl = set(self._edits.get('excluded') or [])
        for p in (kept_paths or []):
            excl.discard(p)
        for p in (rejected_paths or []):
            excl.add(p)
        self._edits['excluded'] = sorted(excl)
        self._write_edits(immediate=True)
        return dict(ok=True, kept=len(kept_paths or []), excluded=len(excl), sources=self._sources_view())

    def cull_move_rejected(self, paths, folder_name='_탈락'):
        """선택한 파일들을 각 폴더 안의 하위 폴더('_탈락' 또는 '_B컷')로 안전 이동 (실행취소 가능)."""
        if self._culling:
            return dict(ok=False, why='분석이 끝난 뒤에 이동해 주세요')
        sub = (folder_name or '_탈락').strip().replace('/', '').replace('\\', '')
        if not sub or sub in ('.', '..'):
            sub = '_탈락'
        moved, errors = [], []
        for p in (paths or []):
            if not os.path.isfile(p):
                continue
            d, name = os.path.split(p)
            dst_dir = os.path.join(d, sub)
            os.makedirs(dst_dir, exist_ok=True)
            dst = os.path.join(dst_dir, name)
            if os.path.exists(dst):
                stem, ext = os.path.splitext(name)
                k = 2
                while os.path.exists(os.path.join(dst_dir, f'{stem} ({k}){ext}')):
                    k += 1
                dst = os.path.join(dst_dir, f'{stem} ({k}){ext}')
            try:
                shutil.move(p, dst)
                moved.append([p, dst])
            except Exception as e:
                errors.append(f'{name}: {e}')
        if moved:
            self._cull_move_log.append(moved)
            excl = set(self._edits.get('excluded') or [])
            for old, _ in moved:
                excl.discard(old)
            self._edits['excluded'] = sorted(excl)
            self._write_edits()
            self._srv.invalidate_disk()
        return dict(
            ok=True,
            moved=len(moved),
            folder=sub,
            moved_paths=[old for old, _ in moved],
            errors=errors,
            can_undo=bool(self._cull_move_log),
            sources=self.rescan(True),
        )

    def cull_undo_move(self):
        if not self._cull_move_log:
            return dict(ok=False, why='되돌릴 이동 기록이 없어요')
        pairs = self._cull_move_log.pop()
        restored, errors = 0, []
        for old, new in reversed(pairs):
            try:
                if os.path.exists(new) and not os.path.exists(old):
                    shutil.move(new, old)
                    restored += 1
            except Exception as e:
                errors.append(str(e))
        return dict(ok=True, restored=restored, errors=errors, can_undo=bool(self._cull_move_log), sources=self.rescan(True))

    def cull_export_reroll(self, items):
        """재생성 권장 목록(.txt)을 첫 번째 파일 폴더에 저장."""
        if not items:
            return dict(ok=False, why='내보낼 항목이 없어요')
        first_p = items[0].get('path', '')
        out_dir = os.path.dirname(first_p) if first_p else HERE
        out_path = os.path.join(out_dir, f'재생성_목록_{time.strftime("%Y%m%d_%H%M")}.txt')
        lines = [f'# 얼굴 품질 재생성 권장 목록 ({len(items)}장) — {time.strftime("%Y-%m-%d %H:%M")}', '']
        for it in items:
            rs = ', '.join(it.get('reasons') or [])
            lines.append(f"- {it.get('name', '')}  [점수 {it.get('score', '?')}]  {rs}")
        with open(out_path, 'w', encoding='utf-8') as f:
            f.write('\n'.join(lines) + '\n')
        return dict(ok=True, path=out_path, dir=out_dir)

    def cull_export_folders(self, picks, bcuts, rejects, opts=None):
        """채택/B컷/탈락을 _셀렉/(채택|B컷|탈락)/(캐릭터명)/ 폴더로 복사 또는 이동."""
        if self._culling:
            return dict(ok=False, why='분석이 끝난 뒤에 실행해 주세요')
        import selector
        opts = opts or {}
        inc_pick = opts.get('include_pick', True)
        inc_hold = opts.get('include_hold', True)
        inc_rej = opts.get('include_reject', False)
        by_char = opts.get('by_char', True)
        move_mode = (opts.get('mode') == 'move')

        buckets = []
        if inc_pick:
            buckets.append(('채택', list(picks or [])))
        if inc_hold:
            buckets.append(('B컷', list(bcuts or [])))
        if inc_rej:
            buckets.append(('탈락', list(rejects or [])))

        saved, skipped, errors = 0, 0, []
        moved_pairs = []
        out_roots = set()

        for label_dir, paths in buckets:
            for p in paths:
                if not os.path.isfile(p):
                    continue
                d, name = os.path.split(p)
                char_name = selector.char_group_key(p) if by_char else ''
                parts = [d, '_셀렉', label_dir]
                if by_char and char_name and char_name != '기타':
                    safe_ch = ''.join(ch for ch in char_name if ch not in '\\/:*?"<>|').strip()
                    if safe_ch:
                        parts.append(safe_ch)
                dst_dir = os.path.join(*parts)
                os.makedirs(dst_dir, exist_ok=True)
                out_roots.add(os.path.join(d, '_셀렉'))
                dst = os.path.join(dst_dir, name)
                try:
                    src_size = os.path.getsize(p)
                    if os.path.exists(dst):
                        if os.path.getsize(dst) == src_size:
                            if move_mode:
                                os.remove(p)
                            skipped += 1
                            continue
                        stem, ext = os.path.splitext(name)
                        k = 2
                        while os.path.exists(os.path.join(dst_dir, f'{stem} ({k}){ext}')):
                            k += 1
                        dst = os.path.join(dst_dir, f'{stem} ({k}){ext}')
                    if move_mode:
                        shutil.move(p, dst)
                        moved_pairs.append([p, dst])
                    else:
                        shutil.copy2(p, dst)
                    saved += 1
                except Exception as e:
                    errors.append(f'{name}: {e}')

        if moved_pairs:
            self._cull_move_log.append(moved_pairs)
            excl = set(self._edits.get('excluded') or [])
            for old, _ in moved_pairs:
                excl.discard(old)
            self._edits['excluded'] = sorted(excl)
            self._write_edits()
            self._srv.invalidate_disk()

        first_dir = sorted(out_roots)[0] if out_roots else HERE
        return dict(
            ok=True,
            saved=saved,
            skipped=skipped,
            errors=errors,
            moved=move_mode,
            moved_paths=[old for old, _ in moved_pairs],
            can_undo=bool(self._cull_move_log),
            dir=first_dir,
            sources=self.rescan(True) if moved_pairs else None,
        )

    # ---------------------------------------------------------- NAI API 찐빠보정 (부분 인페인트 / i2i)
    def nai_status(self):
        import nai
        return dict(has_key=nai.has_key(), models=nai.MODELS, default_uc=nai.DEFAULT_UC, base=self._settings.get('nai_base') or {}, presets=self._settings.get('nai_presets') or {}, macros=self._settings.get('nai_macros') or {})

    def nai_save_base(self, base):
        self._settings['nai_base'] = dict(base or {})
        self._write_settings()
        return True

    def nai_save_preset(self, name, data):
        name = (name or '').strip()
        if not name:
            return dict(ok=False, presets=self._settings.get('nai_presets') or {})
        d = data or {}
        presets = self._settings.setdefault('nai_presets', {})
        presets[name] = {
            'prompt': str(d.get('prompt') or ''),
            'uc': str(d.get('uc') or ''),
            'model': str(d.get('model') or 'nai-diffusion-5-full'),
            'references': list(d.get('references') or []),
        }
        self._write_settings()
        return dict(ok=True, presets=presets)

    def nai_delete_preset(self, name):
        presets = self._settings.get('nai_presets') or {}
        if name in presets:
            del presets[name]
            self._settings['nai_presets'] = presets
            self._write_settings()
        return dict(ok=True, presets=presets)

    def nai_save_macro(self, name, data):
        name = (name or '').strip()
        if not name:
            return dict(ok=False, macros=self._settings.get('nai_macros') or {})
        d = dict(data or {})
        macros = self._settings.setdefault('nai_macros', {})
        macros[name] = {
            'preset': str(d.get('preset') or ''),
            'model_id': str(d.get('model_id') or 'nai-diffusion-5-full'),
            'action_mode': str(d.get('action_mode') or 'i2i'),
            'tag_mode': str(d.get('tag_mode') or 'preset_plus_char'),
            'per_count': max(1, min(100, int(d.get('per_count') or 3))),
            'strength': float(d.get('strength', 0.65)),
            'scale': float(d.get('scale', 5.0)),
            'steps': max(10, min(50, int(d.get('steps') or 28))),
            'gen_size': str(d.get('gen_size') or 'same'),
        }
        self._write_settings()
        return dict(ok=True, macros=macros)

    def nai_delete_macro(self, name):
        macros = self._settings.get('nai_macros') or {}
        if name in macros:
            del macros[name]
            self._settings['nai_macros'] = macros
            self._write_settings()
        return dict(ok=True, macros=macros)

    def nai_export_queue(self, req):
        """체크/선택한 그림들로 NAI 오토세이버 전용 대기열 JSON(v3)을 저장."""
        import nai, re, webview
        req = dict(req or {})
        paths = [p for p in (req.get('paths') or []) if p and os.path.isfile(p)]
        if not paths:
            return dict(ok=False, why='대기열로 내보낼 그림이 선택되지 않았어요')

        model_id = str(req.get('model_id') or 'nai-diffusion-5-full')
        tag_mode = str(req.get('tag_mode') or 'preset_plus_char')
        per_count = max(1, min(9999, int(req.get('per_count') or 1)))
        scale = float(req.get('scale', 5.0))
        steps = max(1, min(50, int(req.get('steps') or 28)))
        gen_size = str(req.get('gen_size') or 'same')
        prompt_base = str(req.get('prompt') or '')
        uc_base = str(req.get('uc') or '')
        cur_chars = req.get('char_prompts') or []
        cur_refs = req.get('references') or []
        label = re.sub(r'[\\/:*?"<>|]+', '_', str(req.get('label') or model_id.replace('nai-diffusion-', 'V'))).strip(' ._') or 'NAI'

        envelope, info = nai.build_autosaver_queue(
            paths=paths,
            preset_prompt=prompt_base,
            preset_uc=uc_base,
            cur_chars=cur_chars,
            tag_mode=tag_mode,
            model_id=model_id,
            per_count=per_count,
            steps=steps,
            guidance=scale,
            gen_size=gen_size,
        )
        if not info['total']:
            return dict(ok=False, why='원본 NAI 태그가 있는 그림이 없어 대기열을 만들지 못했어요')
        if cur_refs:
            export_refs = []
            for r in cur_refs:
                if not isinstance(r, dict):
                    continue
                rc = dict(r)
                src = rc.get('path') or rc.get('dataUrl') or rc.get('b64')
                if src and not rc.get('b64') and not rc.get('dataUrl'):
                    try:
                        b64_png = nai.prepare_reference_b64(src)
                        if b64_png:
                            rc['b64'] = b64_png
                    except Exception:
                        pass
                export_refs.append(rc)
            if export_refs:
                envelope.setdefault('queue', {}).setdefault('options', {})['references'] = export_refs

        # 기본 저장 위치: 공통\대기열 (없으면 첫 이미지 폴더)
        q_root = os.path.normpath(os.path.join(HERE, '..', '..', '대기열'))
        init_dir = q_root if os.path.isdir(q_root) else os.path.dirname(paths[0])
        first_folder = (envelope['queue']['items'][0].get('folderName') or '재생성').strip()
        ts = time.strftime('%y%m%d_%H%M')
        def_name = f'재생성_{first_folder}_{info["total"]}컷_{label}_{per_count}장_{ts}.json'

        r = self._win.create_file_dialog(
            webview.FileDialog.SAVE,
            directory=init_dir,
            save_filename=def_name,
            file_types=('NAI 오토세이버 대기열 (*.json)',),
        )
        if not r:
            return dict(ok=False, cancelled=True)
        dst = r[0] if isinstance(r, (list, tuple)) else str(r)
        if not dst:
            return dict(ok=False, cancelled=True)
        if not dst.lower().endswith('.json'):
            dst += '.json'
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(dst, 'w', encoding='utf-8') as f:
            json.dump(envelope, f, ensure_ascii=False, indent=2)
        return dict(
            ok=True,
            path=dst,
            name=os.path.basename(dst),
            total=info['total'],
            from_backup=info['from_backup'],
            skipped=len(info['skipped']),
            per_count=per_count,
        )

    def nai_macro_probe(self, paths):
        """일괄 재생성 전 대상 파일들의 원본 NAI 캐릭터 태그 존재 여부(+이전 백업 복구) 확인."""
        import nai
        total = 0
        ok = 0
        from_bk = 0
        missing = []
        for p in (paths or []):
            if not p or not os.path.isfile(p):
                continue
            total += 1
            m = nai.extract_meta(p)
            if m.get('chars') or m.get('prompt'):
                ok += 1
                if m.get('from_backup'):
                    from_bk += 1
            else:
                missing.append(os.path.basename(p))
        return dict(total=total, ok=ok, from_backup=from_bk, missing=len(missing), missing_names=missing[:10])

    def nai_macro_run(self, req):
        """체크/선택한 여러 그림을 지정한 프리셋·모델·장수로 일괄 재생성(i2i 또는 완전 새로 뽑기)해 _재생성 폴더에 저장."""
        if self._nai_busy:
            return dict(ok=False, why='이미 NAI 생성이 진행 중이에요')
        import nai, re
        if not nai.has_key():
            return dict(ok=False, why='먼저 NAI API 토큰을 설정해 주세요')
        req = dict(req or {})
        paths = [p for p in (req.get('paths') or []) if p and os.path.isfile(p)]
        if not paths:
            return dict(ok=False, why='재생성할 그림이 선택되지 않았어요')

        action_mode = str(req.get('action_mode') or 'i2i')
        tag_mode = str(req.get('tag_mode') or 'preset_plus_char')
        per_count = max(1, min(100, int(req.get('per_count') or 3)))
        model_id = str(req.get('model_id') or 'nai-diffusion-5-full')
        strength = float(req.get('strength', 0.65))
        scale = float(req.get('scale', 5.0))
        steps = max(10, min(50, int(req.get('steps') or 28)))
        gen_size = str(req.get('gen_size') or 'same')
        prompt_base = str(req.get('prompt') or '')
        uc_base = str(req.get('uc') or '')
        cur_chars = req.get('char_prompts') or []
        cur_refs = req.get('references') or []
        label = re.sub(r'[\\/:*?"<>|]+', '_', str(req.get('label') or model_id.replace('nai-diffusion-', 'NAI'))).strip(' ._') or 'NAI'

        out_dir = (req.get('out_dir') or '').strip()
        if not out_dir:
            dirs = [os.path.dirname(p) for p in paths]
            try:
                base_dir = os.path.commonpath(dirs)
            except Exception:
                base_dir = dirs[0]
            # 이미 _재생성 하위 폴더에서 2차 돌리는 경우 중첩하지 않고 같은 _재생성 아래 형제 폴더로 저장
            cur_d = base_dir
            regen_root = None
            for _ in range(3):
                if os.path.basename(cur_d) == '_재생성':
                    regen_root = cur_d
                    break
                par = os.path.dirname(cur_d)
                if not par or par == cur_d:
                    break
                cur_d = par
            ts = time.strftime('%y%m%d_%H%M%S')
            if regen_root:
                out_dir = os.path.join(regen_root, f'{ts}_{label}')
            else:
                out_dir = os.path.join(base_dir, '_재생성', f'{ts}_{label}')

        total = len(paths) * per_count
        self._nai_busy = True
        self._nai_cancel.clear()

        def work():
            t0 = time.time()
            done_n = 0
            failed_n = 0
            errors = []
            try:
                os.makedirs(out_dir, exist_ok=True)
                for p in paths:
                    if self._nai_cancel.is_set():
                        break
                    stem = os.path.splitext(os.path.basename(p))[0]
                    orig_meta = nai.extract_meta(p) if tag_mode != 'current_all' else {}
                    p_use, u_use, chars_use = nai.build_macro_prompts(orig_meta, prompt_base, uc_base, cur_chars, tag_mode)
                    if action_mode == 'txt2img' and tag_mode != 'current_all' and not chars_use and not orig_meta.get('prompt'):
                        failed_n += per_count
                        errors.append(f'{os.path.basename(p)}: 원본 NAI 태그 없음(백업 포함) — 엉뚱한 그림 방지 위해 건너뜀')
                        continue

                    tw_req, th_req = 832, 1216
                    if action_mode == 'txt2img':
                        if 'x' in gen_size:
                            try:
                                pw, ph = gen_size.lower().split('x', 1)
                                tw_req, th_req = int(pw), int(ph)
                            except Exception:
                                tw_req, th_req = 832, 1216
                        else:
                            try:
                                from PIL import Image, ImageOps
                                with Image.open(p) as im_sz:
                                    tw_req, th_req = ImageOps.exif_transpose(im_sz).size
                            except Exception:
                                tw_req, th_req = 832, 1216

                    for j in range(per_count):
                        if self._nai_cancel.is_set():
                            break
                        cur_lbl = f'{os.path.basename(p)} ({j + 1}/{per_count})'
                        el = time.time() - t0
                        fin = done_n + failed_n
                        eta = (el / fin * (total - fin)) if fin > 0 else None
                        self._push('onNaiMacroProgress', dict(
                            n=fin, done=done_n, failed=failed_n, total=total,
                            current=cur_lbl, eta=eta, out_dir=out_dir,
                        ))
                        try:
                            if action_mode == 'txt2img':
                                res = nai.run_generate(
                                    prompt=p_use,
                                    uc=u_use,
                                    char_prompts=chars_use,
                                    model_id=model_id,
                                    width=tw_req,
                                    height=th_req,
                                    scale=scale,
                                    steps=steps,
                                    seed=None,
                                    references=cur_refs,
                                )
                            else:
                                res = nai.run_fix(
                                    image_path=p,
                                    prompt=p_use,
                                    uc=u_use,
                                    char_prompts=chars_use,
                                    strokes=[],
                                    model_id=model_id,
                                    strength=strength,
                                    scale=scale,
                                    steps=steps,
                                    seed=None,
                                    crop_mode=False,
                                    references=cur_refs,
                                )
                            nai.save_numbered_image(res['image'], out_dir, stem, meta=res.get('meta'))
                            done_n += 1
                        except Exception as ex:
                            failed_n += 1
                            errors.append(f'{cur_lbl}: {ex}')
                            _log_error('NAI 일괄 재생성', ex)
                            if '401' in str(ex) or '402' in str(ex):
                                # 인증/잔액 오류면 즉시 중단
                                break
                        el = time.time() - t0
                        fin = done_n + failed_n
                        eta = (el / fin * (total - fin)) if fin > 0 else None
                        self._push('onNaiMacroProgress', dict(
                            n=fin, done=done_n, failed=failed_n, total=total,
                            current=cur_lbl, eta=eta, out_dir=out_dir,
                        ))
                        if not self._nai_cancel.is_set() and fin < total:
                            self._nai_cancel.wait(0.35)
                    if errors and ('401' in errors[-1] or '402' in errors[-1]):
                        break
            except Exception as e:
                _log_error('NAI 일괄 재생성', e)
                errors.append(str(e))
            finally:
                cancelled = self._nai_cancel.is_set()
                self._nai_busy = False
                self._push('onNaiMacroDone', dict(
                    ok=(done_n > 0 or not errors),
                    done=done_n,
                    failed=failed_n,
                    total=total,
                    cancelled=cancelled,
                    out_dir=out_dir,
                    elapsed=time.time() - t0,
                    errors=errors[:20],
                ))

        threading.Thread(target=work, daemon=True, name='NaiMacroWorker').start()
        return dict(ok=True, total=total, out_dir=out_dir)

    def nai_save_key(self, key):
        import nai, output_studio
        nai.save_key(key)
        if key and str(key).strip() and not output_studio.load_keys():
            output_studio.add_keys_from_input(key, '계정 1')
        return dict(ok=True, has_key=nai.has_key())

    # ---------------------------------------------------------- ⓪ 출력 스튜디오 (NAI 오토세이버 Direct API + 다중 키 병렬 생성)
    def _on_output_file_saved(self, saved_path, base_dir):
        saved_path = os.path.normpath(saved_path)
        save_folder = os.path.normpath(os.path.dirname(saved_path) or base_dir)
        base_dir = os.path.normpath(base_dir)
        thumb_url = self._srv.url_thumb(saved_path, 220)
        raw_url = self._srv.url_raw(saved_path, 1600)
        sid = None
        rel = os.path.basename(saved_path)
        need_init_dir = None
        with self._lock:
            target_src = None
            for s in self._sources:
                if s.get('virtual'):
                    continue
                sp = os.path.normpath(s['path'])
                if os.path.normcase(sp) == os.path.normcase(base_dir) or os.path.normcase(saved_path).startswith(os.path.normcase(sp + os.sep)):
                    target_src = s
                    break
            if target_src is None:
                # 수만 장 과거 폴더 전체를 재귀 스캔하여 멈추지 않도록 당일/기본 폴더를 가볍게 등록하고 완성 파일(size>0)만 수집
                need_init_dir = base_dir if os.path.isdir(base_dir) else save_folder

        scanned = []
        if need_init_dir:
            # 오늘 생성 폴더(save_folder)만 빠르게 스캔하여 0바이트 자리선점 파일 제외
            if os.path.isdir(save_folder):
                scanned = [f for f in core.list_images(save_folder, False) if os.path.isfile(f) and os.path.getsize(f) > 0]

        with self._lock:
            target_src = None
            for s in self._sources:
                if s.get('virtual'):
                    continue
                sp = os.path.normpath(s['path'])
                if os.path.normcase(sp) == os.path.normcase(base_dir) or os.path.normcase(saved_path).startswith(os.path.normcase(sp + os.sep)):
                    target_src = s
                    break
            if target_src is None:
                init_files = list(scanned)
                if not any(os.path.normcase(f) == os.path.normcase(saved_path) for f in init_files):
                    init_files.append(saved_path)
                target_src = dict(
                    id=self._next_id,
                    path=base_dir,
                    name=os.path.basename(base_dir) or base_dir,
                    files=init_files,
                    on=True,
                )
                self._next_id += 1
                self._sources.append(target_src)
            else:
                if not any(os.path.normcase(f) == os.path.normcase(saved_path) for f in target_src['files']):
                    target_src['files'].append(saved_path)
            sid = target_src['id']
            try:
                rel = os.path.relpath(saved_path, target_src['path'])
            except Exception:
                rel = os.path.basename(saved_path)
            sources_snap = self._sources_view()
        return dict(
            thumb=thumb_url,
            raw=raw_url,
            sid=sid,
            rel=rel,
            sources=sources_snap,
        )

    def output_init_data(self):
        import output_studio
        return dict(
            keys=output_studio.public_keys(),
            state=output_studio.load_state(),
            models=output_studio.OUTPUT_MODELS,
            resolutions=output_studio.RESOLUTIONS,
            samplers=output_studio.SAMPLERS,
            noiseSchedules=output_studio.NOISE_SCHEDULES,
            runner=self._output_runner.status(),
        )

    def output_save_state(self, patch):
        import output_studio
        run_st = self._output_runner.status()
        run_mode = run_st.get('mode') if run_st.get('running') else None
        st = output_studio.save_state_patch(patch or {}, from_client=True, running_mode=run_mode)
        return dict(ok=True, state=st)

    def output_keys_list(self):
        import output_studio
        return dict(ok=True, keys=output_studio.public_keys())

    def output_keys_add(self, raw_tokens, label=''):
        import output_studio
        res = output_studio.add_keys_from_input(raw_tokens, label)
        return res

    def output_keys_update(self, key_id, label=None, enabled=None, token=None):
        import output_studio
        return output_studio.update_key_entry(key_id, label=label, enabled=enabled, token=token)

    def output_keys_remove(self, key_id):
        import output_studio
        return output_studio.remove_key_entry(key_id)

    def output_keys_test(self, key_ids=None):
        import output_studio
        return output_studio.test_keys(key_ids)

    def output_pick_dir(self):
        import webview
        r = self._win.create_file_dialog(webview.FileDialog.FOLDER)
        return r[0] if r else None

    def output_export_json(self, payload, default_name='nai-queue.json'):
        import webview
        r = self._win.create_file_dialog(
            webview.FileDialog.SAVE,
            save_filename=default_name,
            file_types=('JSON 파일 (*.json)',),
        )
        if not r:
            return dict(ok=False, cancelled=True)
        dst = r[0] if isinstance(r, (list, tuple)) else str(r)
        if not dst.lower().endswith('.json'):
            dst += '.json'
        with open(dst, 'w', encoding='utf-8') as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        return dict(ok=True, path=dst)

    def output_import_json(self, multiple=False):
        import webview
        q_root = os.path.normpath(os.path.join(HERE, '..', '..', '대기열'))
        kw = dict(
            allow_multiple=bool(multiple),
            file_types=('JSON 파일 (*.json)',),
        )
        if os.path.isdir(q_root) and not getattr(self, '_out_json_dir_opened', False):
            kw['directory'] = q_root
        r = self._win.create_file_dialog(webview.FileDialog.OPEN, **kw)
        if not r:
            return dict(ok=False, cancelled=True)
        self._out_json_dir_opened = True
        srcs = list(r) if isinstance(r, (list, tuple)) else [str(r)]
        files = []
        errors = []
        for s in srcs:
            if not s:
                continue
            try:
                with open(s, encoding='utf-8-sig') as f:
                    data = json.load(f)
                files.append(dict(path=s, name=os.path.basename(s), data=data))
            except Exception as e:
                errors.append(f'{os.path.basename(str(s))}: {e}')
        if not files:
            return dict(ok=False, why='JSON 파일을 읽지 못했어요: ' + ('; '.join(errors) or '파일 없음'))
        first = files[0]
        return dict(
            ok=True,
            files=files,
            errors=errors,
            path=first['path'],
            name=first['name'],
            data=first['data'],
        )

    def output_read_json_file(self, src):
        try:
            src = os.path.normpath(str(src or ''))
            if not src or not os.path.isfile(src):
                return dict(ok=False, why='파일을 찾을 수 없어요.')
            with open(src, encoding='utf-8-sig') as f:
                data = json.load(f)
            return dict(ok=True, path=src, name=os.path.basename(src), data=data)
        except Exception as e:
            return dict(ok=False, why=f'JSON 파일을 읽지 못했어요: {e}')

    def output_read_json_paths(self, paths, expand_folders=False):
        cands = []
        seen = set()
        for raw in (paths or []):
            p = os.path.normpath(str(raw or '').strip())
            if not p:
                continue
            if os.path.isfile(p) and p.lower().endswith('.json'):
                nk = os.path.normcase(p)
                if nk not in seen:
                    seen.add(nk)
                    cands.append(p)
            elif expand_folders and os.path.isdir(p):
                try:
                    for fname in sorted(os.listdir(p)):
                        full = os.path.join(p, fname)
                        if os.path.isfile(full) and fname.lower().endswith('.json'):
                            nk = os.path.normcase(full)
                            if nk not in seen:
                                seen.add(nk)
                                cands.append(full)
                except Exception:
                    pass
        files = []
        errors = []
        for s in cands:
            try:
                with open(s, encoding='utf-8-sig') as f:
                    data = json.load(f)
                files.append(dict(path=s, name=os.path.basename(s), data=data))
            except Exception as e:
                errors.append(f'{os.path.basename(s)}: {e}')
        return dict(ok=bool(files), files=files, errors=errors, count=len(cands))

    def output_scan_queue_folder(self, folder_path=None, items=None, queue_id=None, save_subfolder=''):
        import output_studio, webview
        target = folder_path
        if not target:
            r = self._win.create_file_dialog(webview.FileDialog.FOLDER)
            if not r:
                return dict(ok=False, cancelled=True)
            target = r[0]
        st = output_studio.load_state()
        queues = st.get('queues') or []
        qid = str(queue_id or st.get('activeQueueId') or '').strip()
        slot = next((q for q in queues if q.get('id') == qid), queues[0] if queues else None)
        q_items = items if items is not None else ((slot or {}).get('items') or [])
        sub = save_subfolder if save_subfolder else ((slot or {}).get('saveSubfolder') or '')
        res = output_studio.scan_folder_for_queue(target, q_items, save_subfolder=sub)
        if res.get('ok') and slot is not None:
            slot.setdefault('options', {})['progress'] = res['progress']
            output_studio.save_state_patch({'queues': queues})
        return res

    def output_scan_queues_folder(self, folder_path=None, queues_payload=None):
        import output_studio, webview
        target = folder_path
        if not target:
            r = self._win.create_file_dialog(webview.FileDialog.FOLDER)
            if not r:
                return dict(ok=False, cancelled=True)
            target = r[0]
        st = output_studio.load_state()
        queues = st.get('queues') or []
        if isinstance(queues_payload, list) and queues_payload:
            scan_targets = queues_payload
        else:
            scan_targets = [q for q in queues if q.get('enabled', True)] or queues
        res = output_studio.scan_folder_for_queues(target, scan_targets)
        if res.get('ok'):
            by_q = res.get('byQueue') or {}
            for q in queues:
                qid = q.get('id')
                if qid in by_q:
                    q.setdefault('options', {})['progress'] = by_q[qid].get('progress') or {}
            output_studio.save_state_patch({'queues': queues})
        return res

    def output_scan_i2i_folder(self, folder_path=None):
        import output_studio, webview
        target = folder_path
        if not target:
            r = self._win.create_file_dialog(webview.FileDialog.FOLDER)
            if not r:
                return dict(ok=False, cancelled=True)
            target = r[0]
        target = os.path.normpath(target)
        res = output_studio.scan_i2i_folder(target)
        if res.get('ok'):
            output_studio.save_state_patch({'i2i': {'folder': target}})
        return res

    def output_clear_i2i_done(self, folder_path=None):
        import output_studio
        st = output_studio.load_state()
        dmap = dict((st.get('i2i') or {}).get('doneMap') or {})
        target = os.path.normpath(folder_path) if folder_path else os.path.normpath((st.get('i2i') or {}).get('folder') or '')
        if target:
            dmap.pop(target, None)
        else:
            dmap.clear()
        output_studio.save_state_patch({'i2i': {'doneMap': dmap}})
        res = output_studio.scan_i2i_folder(target) if (target and os.path.isdir(target)) else dict(ok=True, entries=[])
        res['doneMap'] = dmap
        return res

    def output_query_regen(self, labels=None, chars=None, model_map=None):
        import output_studio
        files = self.list_files()
        res = output_studio.query_regen_records(files, self._edits, labels=labels, chars=chars, model_map=model_map)
        for it in (res.get('items') or []):
            it['thumb'] = self._srv.url_thumb(it['path'], 140)
            dn = it.get('done')
            if isinstance(dn, dict) and dn.get('savedPath') and os.path.isfile(dn['savedPath']):
                it['newThumb'] = self._srv.url_thumb(dn['savedPath'], 140)
        return res

    def output_preview_regen(self, path, variety=False, model_map=None, references=None):
        import output_studio
        return output_studio.preview_regen_payload({'path': path}, variety=variety, model_map=model_map, references=references)

    def output_clear_regen_done(self):
        import output_studio
        output_studio.save_state_patch({'regen': {'doneMap': {}}})
        return dict(ok=True, doneMap={})

    def output_start(self, mode, req=None):
        return self._output_runner.start(
            mode,
            req=req or {},
            all_files_fn=self.list_files,
            edits_fn=lambda: self._edits,
        )

    def output_stop(self):
        return self._output_runner.stop()

    def output_status(self):
        return self._output_runner.status()

    def output_open_folder(self, folder_path=None):
        import output_studio
        target = folder_path or ((output_studio.load_state().get('settings') or {}).get('saveDir') or '')
        if not target:
            return dict(ok=False, why='폴더 경로가 비어 있어요.')
        os.makedirs(target, exist_ok=True)
        if sys.platform == 'win32':
            os.startfile(os.path.normpath(target))
        return dict(ok=True, path=target)

    def nai_pick_ref_files(self):
        """NAI 레퍼런스(Precise Reference)용 이미지 파일 다중 선택 및 썸네일 URL 반환."""
        import webview
        r = self._win.create_file_dialog(
            webview.FileDialog.OPEN,
            allow_multiple=True,
            file_types=('이미지 (*.webp;*.png;*.jpg;*.jpeg;*.jfif;*.bmp)', '모든 파일 (*.*)'),
        )
        if not r:
            return dict(ok=False, cancelled=True, files=[], items=[])
        srcs = list(r) if isinstance(r, (list, tuple)) else [str(r)]
        out = []
        for p in srcs:
            p = os.path.normpath(str(p or '').strip())
            if p and os.path.isfile(p):
                out.append(dict(
                    path=p,
                    name=os.path.basename(p),
                    thumb=self._srv.url_thumb(p, 160),
                ))
        return dict(ok=bool(out), files=out, items=out)

    def nai_ref_thumbs(self, paths):
        """지정된 로컬 레퍼런스 이미지 경로들의 썸네일 URL 맵 반환."""
        thumbs = {}
        missing = []
        for raw in (paths or []):
            p = os.path.normpath(str(raw or '').strip())
            if not p:
                continue
            if os.path.isfile(p):
                thumbs[raw] = self._srv.url_thumb(p, 160)
                thumbs[p] = thumbs[raw]
            else:
                missing.append(raw)
        return dict(ok=True, thumbs=thumbs, missing=missing)

    def nai_test(self, key=None):
        import nai
        return nai.test_connection(key)

    def nai_meta(self, path):
        import nai
        return nai.extract_meta(path)

    def _decode_data_url_rgb(self, data_url):
        if not data_url or ',' not in str(data_url):
            return None
        import base64, io
        raw_b64 = str(data_url).split(',', 1)[1]
        return Image.open(io.BytesIO(base64.b64decode(raw_b64))).convert('RGB')

    def nai_cancel(self):
        self._nai_cancel.set()
        return True

    def nai_generate(self, req):
        """req: {path, prompt, uc, strokes, model_id, strength, scale, steps, seed, crop_mode, sampler,
                 action_mode('fix'|'txt2img'), count(1..30 or 0=무한), gen_size('same'|'832x1216'|...)}"""
        if self._nai_busy:
            return dict(ok=False, why='이미 NAI 생성이 진행 중이에요')
        import nai
        if not nai.has_key():
            return dict(ok=False, why='먼저 NAI API 토큰을 설정해 주세요')
        req = dict(req or {})
        action_mode = str(req.get('action_mode') or 'fix')
        path = req.get('path')
        has_orig = bool(path and os.path.isfile(path))
        if action_mode != 'txt2img' and not has_orig:
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')

        try:
            count = int(req.get('count', 1))
        except Exception:
            count = 1
        if count < 0:
            count = 0
        elif count > 100:
            count = 100

        raw_seed = req.get('seed')
        base_seed = None
        if raw_seed is not None and str(raw_seed).strip() != '':
            try:
                v = int(str(raw_seed).strip())
                if v >= 0:
                    base_seed = v
            except Exception:
                base_seed = None

        tw_req, th_req = 832, 1216
        base_pil = self._decode_data_url_rgb(req.get('base_data_url')) if action_mode != 'txt2img' else None
        if action_mode == 'txt2img':
            gs = str(req.get('gen_size') or 'same')
            if 'x' in gs:
                try:
                    p_w, p_h = gs.lower().split('x', 1)
                    tw_req, th_req = int(p_w), int(p_h)
                except Exception:
                    tw_req, th_req = 832, 1216
            elif has_orig:
                try:
                    from PIL import Image, ImageOps
                    with Image.open(path) as im_sz:
                        im_t = ImageOps.exif_transpose(im_sz)
                        tw_req, th_req = im_t.size
                except Exception:
                    tw_req, th_req = 832, 1216

        self._nai_busy = True
        self._nai_cancel.clear()

        def work():
            done_n = 0
            err_msg = None
            try:
                i = 0
                while count == 0 or i < count:
                    if self._nai_cancel.is_set():
                        break
                    seed_i = (base_seed + i) if base_seed is not None else None
                    if action_mode == 'txt2img':
                        res = nai.run_generate(
                            prompt=req.get('prompt', ''),
                            uc=req.get('uc', ''),
                            char_prompts=req.get('char_prompts') or [],
                            model_id=req.get('model_id') or 'nai-diffusion-5-full',
                            width=tw_req,
                            height=th_req,
                            scale=float(req.get('scale', 5.0)),
                            steps=int(req.get('steps', 28)),
                            seed=seed_i,
                            sampler=req.get('sampler') or 'k_euler_ancestral',
                            references=req.get('references') or [],
                        )
                    else:
                        res = nai.run_fix(
                            image_path=path,
                            prompt=req.get('prompt', ''),
                            uc=req.get('uc', ''),
                            char_prompts=req.get('char_prompts') or [],
                            strokes=req.get('strokes') or [],
                            model_id=req.get('model_id') or 'nai-diffusion-5-full',
                            strength=float(req.get('strength', 0.65)),
                            scale=float(req.get('scale', 5.0)),
                            steps=int(req.get('steps', 28)),
                            seed=seed_i,
                            crop_mode=bool(req.get('crop_mode', True)),
                            sampler=req.get('sampler') or 'k_euler_ancestral',
                            base_pil=base_pil,
                            references=req.get('references') or [],
                        )
                    cid = f'nai_{int(time.time() * 1000) & 0xFFFFFFF}_{i}'
                    self._nai_cands[cid] = dict(
                        path=path if has_orig else None,
                        image=res['image'],
                        seed=res['seed'],
                        mode=res['mode'],
                        model=res['model'],
                        meta=res.get('meta'),
                    )
                    while len(self._nai_cands) > 40:
                        self._nai_cands.popitem(last=False)
                    url = self._srv.put_pil(cid, res['image'], fmt='JPEG', quality=92)
                    png_url = self._srv.put_pil(cid + '_png', res['image'], fmt='PNG')
                    done_n += 1
                    self._push('onNaiCand', dict(
                        ok=True,
                        cand_id=cid,
                        url=url,
                        png_url=png_url,
                        seed=res['seed'],
                        mode=res['mode'],
                        model=res['model'],
                        size=list(res['size']),
                        crop_box=list(res['crop_box']),
                        has_orig=has_orig,
                        batch_idx=done_n,
                        batch_total=count,
                    ))
                    i += 1
                    if (count == 0 or i < count) and not self._nai_cancel.is_set():
                        self._nai_cancel.wait(0.35)
            except Exception as e:
                _log_error('NAI 생성', e)
                err_msg = str(e)
            finally:
                cancelled = self._nai_cancel.is_set()
                self._nai_busy = False
                self._push('onNaiBatchDone', dict(
                    ok=(err_msg is None),
                    done=done_n,
                    total=count,
                    cancelled=cancelled,
                    action_mode=action_mode,
                    error=err_msg,
                ))

        threading.Thread(target=work, daemon=True, name='NaiWorker').start()
        return dict(ok=True, total=count, action_mode=action_mode)

    def nai_remove(self, req):
        """포토샵 제거 도구(로컬 LaMa AI): 칠한 영역을 프롬프트 없이 무료로 깔끔히 제거."""
        if self._nai_busy:
            return dict(ok=False, why='이미 수정 작업이 진행 중이에요')
        import nai
        path = (req or {}).get('path')
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        strokes = (req or {}).get('strokes') or []
        if not strokes:
            return dict(ok=False, why='먼저 지울 영역을 브러쉬로 칠해 주세요')
        base_pil = self._decode_data_url_rgb((req or {}).get('base_data_url'))

        self._nai_busy = True

        def work():
            try:
                res = nai.run_remove(image_path=path, strokes=strokes, base_pil=base_pil)
                cid = f'rem_{int(time.time() * 1000) & 0xFFFFFFF}'
                self._nai_cands[cid] = dict(path=path, image=res['image'], seed=0, mode='remove', model='local-lama')
                while len(self._nai_cands) > 12:
                    self._nai_cands.popitem(last=False)
                url = self._srv.put_pil(cid, res['image'], fmt='JPEG', quality=92)
                png_url = self._srv.put_pil(cid + '_png', res['image'], fmt='PNG')
                self._push('onNaiDone', dict(
                    ok=True,
                    cand_id=cid,
                    url=url,
                    png_url=png_url,
                    seed=0,
                    mode='remove',
                    model='local-lama',
                    size=list(res['size']),
                    crop_box=list(res['crop_box']),
                ))
            except Exception as e:
                _log_error('AI 제거(LaMa)', e)
                self._push('onNaiDone', dict(ok=False, error=str(e)))
            finally:
                self._nai_busy = False

        threading.Thread(target=work, daemon=True, name='RemoveWorker').start()
        return dict(ok=True)

    def nai_apply(self, cand_id):
        """선택한 NAI 수정본을 원본 파일에 저장 (이전\\찐빠보정에 백업)."""
        import nai
        cand = self._nai_cands.get(cand_id)
        if not cand:
            return dict(ok=False, why='적용할 수정본이 만료됐어요. 다시 생성해 주세요.')
        if not cand.get('path') or not os.path.isfile(cand['path']):
            return dict(ok=False, why='덮어쓸 원본 파일이 없어요. [새 파일로 저장]을 사용해 주세요.')
        try:
            bk = nai.save_fixed(cand['path'], cand['image'], meta=cand.get('meta'))
            p = cand['path']
            with self._prev_lock:
                self._prev.pop(p, None)
                self._crop_cache.pop(p, None)
            self._srv.invalidate_disk()
            return dict(
                ok=True,
                path=p,
                backup=bk,
                raw_url=self._srv.url_raw(p, 1600),
                thumb_url=self._srv.url_thumb(p, 220),
            )
        except Exception as e:
            _log_error('NAI 적용 저장', e)
            return dict(ok=False, why=str(e))

    def nai_save_new(self, cand_id, recursive=True):
        """선택한 NAI 후보를 원본을 건드리지 않고 새 PNG 파일로 저장."""
        import nai
        cand = self._nai_cands.get(cand_id)
        if not cand:
            return dict(ok=False, why='저장할 후보가 만료됐어요. 다시 생성해 주세요.')
        try:
            p = cand.get('path')
            if p and os.path.isfile(p):
                out_dir = os.path.dirname(p)
                stem = os.path.splitext(os.path.basename(p))[0] + '_new'
            else:
                folder_src = next((s for s in self._sources if s.get('kind') == 'folder' and os.path.isdir(s.get('path', ''))), None)
                if folder_src:
                    out_dir = folder_src['path']
                else:
                    import webview
                    r = self._win.create_file_dialog(webview.FileDialog.FOLDER)
                    if not r:
                        return dict(ok=False, cancelled=True)
                    out_dir = r[0]
                stem = 'NAI'
            saved = nai.save_new_image(cand['image'], out_dir, stem=stem, meta=cand.get('meta'))
            self._srv.invalidate_disk()
            sources = self.rescan(recursive)
            return dict(
                ok=True,
                path=saved,
                name=os.path.basename(saved),
                sources=sources,
                raw_url=self._srv.url_raw(saved, 1600),
            )
        except Exception as e:
            _log_error('NAI 새 파일 저장', e)
            return dict(ok=False, why=str(e))

    # ---------------------------------------------------------- ②-b 포토샵 픽셀 유동화 (Liquify + 광택지우개 + 배경보호 + NAI 배경메우기)
    def liquify_preview(self, path, ops, opts=None):
        """배경 보호(캐릭터만 변형) + 로컬 LaMa 또는 NAI API 빈 배경 메우기 실제 결과를 미리보기 생성."""
        import touch
        opts = opts or {}
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        if not ops:
            return dict(ok=False, why='변경된 내용이 없어요')
        char_only = bool(opts.get('char_only', True))
        fill_mode = str(opts.get('fill_mode') or 'lama')
        nai_model = str(opts.get('nai_model') or 'nai-diffusion-4-5-full')
        try:
            base_pil = self._decode_data_url_rgb(opts.get('base_data_url'))
            if base_pil is not None:
                arr = np.asarray(base_pil)
            else:
                with Image.open(path) as raw_im:
                    im = ImageOps.exif_transpose(raw_im)
                    has_alpha = im.mode == 'RGBA'
                    arr = np.asarray(im.convert('RGBA' if has_alpha else 'RGB'))
            out_arr = touch.liquify_apply_rgb(
                arr,
                ops,
                char_only=char_only,
                fill_mode=fill_mode,
                image_path=path,
                nai_model=nai_model,
            )
            cid = f'liq_{int(time.time() * 1000)}'
            self._liq_cands[cid] = dict(path=path, arr=out_arr)
            while len(self._liq_cands) > 4:
                self._liq_cands.popitem(last=False)
            prev_im = Image.fromarray(out_arr[:, :, :3] if out_arr.shape[2] == 4 else out_arr)
            if prev_im.size[0] > 1600:
                prev_im = prev_im.resize((1600, max(1, round(prev_im.size[1] * 1600 / prev_im.size[0]))), Image.LANCZOS)
            url = self._srv.put_pil('liq', prev_im, fmt='JPEG', quality=91)
            return dict(ok=True, cand_id=cid, url=url, fill_mode=fill_mode, char_only=char_only)
        except Exception as e:
            _log_error('픽셀 유동화 배경보호 미리보기', e)
            return dict(ok=False, why=str(e))

    def liquify_apply(self, path, ops, opts=None):
        """포토샵 픽셀 유동화(+광택지우개+배경보호) 연산을 원본 해상도에 저장 (이전\\픽셀유동화 백업 + 메타데이터 유지)."""
        import touch
        opts = opts or {}
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        cand_id = opts.get('cand_id')
        cand = self._liq_cands.get(cand_id) if cand_id else None
        pre_arr = cand['arr'] if (cand and cand.get('path') == path) else None
        if not ops and pre_arr is None:
            return dict(ok=False, why='변경된 내용이 없어요')
        char_only = bool(opts.get('char_only', False))
        fill_mode = str(opts.get('fill_mode') or 'lama')
        nai_model = str(opts.get('nai_model') or 'nai-diffusion-4-5-full')
        try:
            bk = touch.liquify_save_file(
                path,
                ops,
                char_only=char_only,
                fill_mode=fill_mode,
                nai_model=nai_model,
                precomputed_arr=pre_arr,
            )
            if cand_id:
                self._liq_cands.pop(cand_id, None)
            with self._prev_lock:
                self._prev.pop(path, None)
                self._crop_cache.pop(path, None)
            self._srv.invalidate_disk()
            return dict(
                ok=True,
                path=path,
                backup=bk,
                raw_url=self._srv.url_raw(path, 1600),
                thumb_url=self._srv.url_thumb(path, 220),
            )
        except Exception as e:
            _log_error('픽셀 유동화 저장', e)
            return dict(ok=False, why=str(e))

    def studio_liquify_bake(self, path, ops, opts=None):
        """통합 한장 편집기용: 현재 작업본(또는 원본)에 픽셀 유동화를 원본 해상도로 적용한 무손실 PNG URL 반환 (파일 덮어쓰기 전 캔버스 합치기)."""
        import touch
        opts = opts or {}
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        cand_id = opts.get('cand_id')
        cand = self._liq_cands.get(cand_id) if cand_id else None
        pre_arr = cand['arr'] if (cand and cand.get('path') == path) else None
        if not ops and pre_arr is None:
            return dict(ok=False, why='적용할 유동화 변경이 없어요')
        char_only = bool(opts.get('char_only', False))
        fill_mode = str(opts.get('fill_mode') or 'lama')
        nai_model = str(opts.get('nai_model') or 'nai-diffusion-4-5-full')
        try:
            if pre_arr is not None:
                out_arr = pre_arr
            else:
                base_pil = self._decode_data_url_rgb(opts.get('base_data_url'))
                if base_pil is not None:
                    arr = np.asarray(base_pil)
                else:
                    with Image.open(path) as raw_im:
                        im = ImageOps.exif_transpose(raw_im)
                        arr = np.asarray(im.convert('RGB'))
                out_arr = touch.liquify_apply_rgb(
                    arr,
                    ops,
                    char_only=char_only,
                    fill_mode=fill_mode,
                    image_path=path,
                    nai_model=nai_model,
                )
            if cand_id:
                self._liq_cands.pop(cand_id, None)
            rgb_arr = out_arr[:, :, :3] if out_arr.ndim == 3 and out_arr.shape[2] == 4 else out_arr
            out_im = Image.fromarray(rgb_arr)
            url = self._srv.put_pil(f'liqbake_{int(time.time() * 1000) & 0xFFFFFFF}', out_im, fmt='PNG')
            return dict(ok=True, url=url)
        except Exception as e:
            _log_error('통합 유동화 반영', e)
            return dict(ok=False, why=str(e))

    def studio_auto_nose(self, path, base_data_url=None, amt=1.0, sens=1.1):
        """통합 한장 편집기용: 현재 작업본(또는 원본)에서 코 광택을 자동 감지·제거한 무손실 PNG URL 반환."""
        import face, nose
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        if not core.nose_available():
            return dict(ok=False, why='얼굴 랜드마크 모델을 찾을 수 없어요')
        try:
            im = self._decode_data_url_rgb(base_data_url)
            if im is None:
                with Image.open(path) as raw_im:
                    im = ImageOps.exif_transpose(raw_im).convert('RGB')
            L = face.landmarks(im)
            if L is None:
                return dict(ok=False, why='얼굴을 찾지 못했어요. 광택 브러쉬(G)로 직접 문질러 지워 보세요.')
            rgb_f = np.asarray(im, np.float32) / 255.0
            out_f, mask, n = nose.remove_shine(rgb_f, L, float(amt or 1.0), float(sens or 1.1))
            if mask is None or not n:
                return dict(ok=False, why='감지된 코 광택이 없어요. 광택 브러쉬(G)로 원하는 부위를 직접 지워 보세요.')
            out_im = Image.fromarray((np.clip(out_f, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8))
            url = self._srv.put_pil(f'nose_{int(time.time() * 1000) & 0xFFFFFFF}', out_im, fmt='PNG')
            return dict(ok=True, url=url, fixed=int(n))
        except Exception as e:
            _log_error('코 광택 자동 제거', e)
            return dict(ok=False, why=str(e))

    def studio_deform_run(self, path, cfg=None, quality='preview', base_data_url=None):
        """통합 한장 편집기 > 체형·얼굴 변형:
        quality='fast'(슬라이더 드래그 760px 즉시 미리보기) / 'preview'(1600px 선명 미리보기) / 'bake'(원본 해상도 + AI 배경 메우기 무손실 PNG)."""
        import hashlib
        import cv2 as _cvr
        import head as _hmod
        cfg = dict(cfg or {})
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')

        is_fast = (quality == 'fast')
        is_bake = (quality == 'bake')
        if not is_fast:
            self._df_gen += 1
        my_gen = self._df_gen

        try:
            if base_data_url and ',' in str(base_data_url):
                bsig = 'b64:' + hashlib.md5(str(base_data_url).encode('ascii', 'ignore')).hexdigest()
            else:
                st = os.stat(path)
                bsig = f'disk:{st.st_mtime_ns}:{st.st_size}'
            ckey = (path, bsig)

            with self._deform_lock:
                if is_fast and my_gen != self._df_gen:
                    return dict(ok=True, stale=True)

                if ckey not in self._deform_cache:
                    im_full = self._decode_data_url_rgb(base_data_url)
                    if im_full is None:
                        with Image.open(path) as raw_im:
                            im_full = ImageOps.exif_transpose(raw_im).convert('RGB')
                    W0, H0 = im_full.size
                    pw = min(W0, PREV_W)
                    ph = max(1, round(H0 * pw / W0))
                    im_prev = im_full if pw == W0 else im_full.resize((pw, ph), Image.LANCZOS)
                    fw = min(W0, 760)
                    fh = max(1, round(H0 * fw / W0))
                    im_fast = im_prev if fw == pw else im_prev.resize((fw, fh), Image.BILINEAR)
                    while len(self._deform_cache) >= 3:
                        self._deform_cache.popitem(last=False)
                    self._deform_cache[ckey] = dict(
                        size=(W0, H0),
                        im_full=im_full,
                        im_prev=im_prev,
                        im_fast=im_fast,
                        rgb_prev=np.asarray(im_prev, np.float32) / 255.0,
                        rgb_fast=np.asarray(im_fast, np.float32) / 255.0,
                    )
                else:
                    self._deform_cache.move_to_end(ckey)
                c = self._deform_cache[ckey]

                head_amt = max(0.0, float(cfg.get('head_amt', 0) or 0))
                head_range = float(cfg.get('head_range', 1.8) or 1.8)
                head_top = max(0.0, float(cfg.get('head_top', 0.05) or 0))
                hc_fix = cfg.get('head_c') or None
                crown_fix = cfg.get('head_top_c') or None      # 정수리 핀(직접 찍은 누를 자리)
                if not (isinstance(crown_fix, (list, tuple)) and len(crown_fix) == 2):
                    crown_fix = None
                head_on = head_amt > 0.001 or (crown_fix is not None and head_top > 0.001)   # 정수리 핀은 머리 작게 없이도 눌러요

                w_split = bool(cfg.get('widen_split'))
                w_base = max(0.0, float(cfg.get('widen_amt', 0) or 0))
                w_l = max(0.0, float(cfg.get('widen_l', w_base) or 0)) if w_split else w_base
                w_r = max(0.0, float(cfg.get('widen_r', w_base) or 0)) if w_split else w_base
                widen_on = max(w_l, w_r) > 0.001
                sh_fix = cfg.get('sh') or None

                neck_amt = max(0.0, float(cfg.get('neck_amt', 0) or 0))
                fsv = [float(cfg.get(k, 0) or 0) for k in ('face_w', 'face_jaw', 'face_gap', 'face_eye', 'face_mid')]
                face_on = any(abs(v) > 0.001 for v in fsv)
                bg_blur = max(0.0, float(cfg.get('bg_blur', 0) or 0))
                bg_desat = max(0.0, float(cfg.get('bg_desat', 0) or 0))
                bg_on = (bg_blur > 0.001 or bg_desat > 0.001)
                erase_on = bool(cfg.get('erase'))
                fill_mode = str(cfg.get('fill_mode') or 'lama')
                no_fill = (fill_mode == 'none')         # 메우지 않음: 포토샵 유동화처럼 배경째 당김 (배경판·AI 메우기 생략)
                use_nai_bg = (fill_mode == 'nai') and (is_bake or bool(cfg.get('preview_nai_bg')))
                fd_cfg = cfg.get('fd') if isinstance(cfg.get('fd'), dict) else {}
                import facedetail
                fd_on = facedetail.has_ops(fd_cfg)
                nai_model_bg = str(cfg.get('nai_model') or 'nai-diffusion-4-5-full')

                if 'L_prev' not in c and core.nose_available():
                    import face
                    c['L_prev'] = face.landmarks(c['im_prev'])
                L_prev = c.get('L_prev')

                need_seg = core.head_available() and (head_on or widen_on or bg_on or erase_on or bool(cfg.get('want_pins')))
                if need_seg and 'alpha_prev' not in c:
                    c['alpha_prev'] = _hmod.segment((c['rgb_prev'] * 255 + 0.5).astype(np.uint8))

                if is_bake:
                    if 'rgb_full' not in c:
                        c['rgb_full'] = np.asarray(c['im_full'], np.float32) / 255.0
                    rgb = c['rgb_full']
                    scale_l = rgb.shape[1] / float(c['rgb_prev'].shape[1])
                    L = (L_prev * scale_l).astype(np.float32) if isinstance(L_prev, np.ndarray) else None
                    if need_seg and 'alpha_full' not in c:
                        c['alpha_full'] = _hmod.segment((rgb * 255 + 0.5).astype(np.uint8))
                    alpha = c.get('alpha_full')
                elif is_fast:
                    rgb = c['rgb_fast']
                    scale_l = rgb.shape[1] / float(c['rgb_prev'].shape[1])
                    L = (L_prev * scale_l).astype(np.float32) if isinstance(L_prev, np.ndarray) else None
                    if c.get('alpha_prev') is not None and 'alpha_fast' not in c:
                        Hf, Wf = rgb.shape[:2]
                        c['alpha_fast'] = _cvr.resize(c['alpha_prev'], (Wf, Hf), interpolation=_cvr.INTER_AREA)
                    alpha = c.get('alpha_fast')
                else:
                    rgb = c['rgb_prev']
                    L = L_prev.copy() if isinstance(L_prev, np.ndarray) else None
                    alpha = c.get('alpha_prev')

                wr = float(rgb.shape[1])
                # 얼굴 부위 영역: 자동 인식 + 사용자가 자리를 맞춘 것. 비율 좌표라 어느 해상도에서나 같아요.
                if 'fd_auto' not in c:
                    L_fd = L_prev if isinstance(L_prev, np.ndarray) else None
                    if L_fd is None and core.nose_available():
                        # 얼굴이 화면을 꽉 채운 클로즈업: 둘레에 여백을 붙여 다시 찾음. 얼굴 만지기 동그라미 자리에만 씀
                        try:
                            import face
                            L_fd = face.landmarks_closeup(c['im_prev'])
                        except Exception as e:
                            _log_error('클로즈업 얼굴 찾기', e)
                            L_fd = None
                    c['fd_closeup'] = bool(L_fd is not None and not isinstance(L_prev, np.ndarray))
                    try:
                        u8p = np.ascontiguousarray((np.clip(c['rgb_prev'][..., :3], 0, 1) * 255 + 0.5).astype(np.uint8))
                        c['fd_auto'] = facedetail.auto_zones(L_fd, float(c['rgb_prev'].shape[1]), u8p) if L_fd is not None else None
                    except Exception as e:
                        _log_error('얼굴 부위 자리 잡기', e)
                        c['fd_auto'] = None
                fd_auto = c['fd_auto']
                fd_zones, fd_usable = facedetail.merge_zones(fd_auto, fd_cfg.get('zones'), c['size'][0], c['size'][1])
                # 눈동자 자리는 그림에서 색으로 찾아요(원본 크기 기준, 한 번 찾으면 다시 안 찾음)
                if 'u8_full' not in c:
                    c['u8_full'] = np.ascontiguousarray(np.asarray(c['im_full'], np.uint8)[..., :3])
                try:
                    facedetail.find_pupils(fd_zones, fd_usable, c['u8_full'], c.setdefault('pupil_det', {}))
                except Exception as e:
                    _log_error('눈동자 찾기', e)
                fd_miss = []
                crown_skipped = False
                crown_limited = False
                crown_px = None
                head_center_px = None
                shoulders_info = None
                widen_warn = None

                if erase_on and alpha is not None:
                    er = _hmod.remove_person(rgb, alpha)
                    out_rgb = rgb if er is None else er
                else:
                    moves = (head_on or widen_on or neck_amt > 0.001)
                    pl, ph_hole = None, None
                    if moves and alpha is not None and not use_nai_bg and not no_fill:
                        if is_bake:
                            if 'plate_full' not in c:
                                _hmod.set_mode(None)
                                c['plate_full'] = _hmod.make_plate(rgb, alpha, fast=False)
                            pl, ph_hole = c['plate_full']
                        else:
                            if 'plate_prev_fast' not in c and c.get('alpha_prev') is not None:
                                c['plate_prev_fast'] = _hmod.make_plate(c['rgb_prev'], c['alpha_prev'], fast=True)
                            pl_p, ph_p = c.get('plate_prev_fast') or (None, None)
                            if pl_p is not None:
                                if is_fast:
                                    if 'plate_fast' not in c:
                                        Hf, Wf = rgb.shape[:2]
                                        c['plate_fast'] = (
                                            _cvr.resize(pl_p, (Wf, Hf), interpolation=_cvr.INTER_AREA),
                                            _cvr.resize(ph_p.astype(np.uint8), (Wf, Hf), interpolation=_cvr.INTER_NEAREST) > 0,
                                        )
                                    pl, ph_hole = c['plate_fast']
                                else:
                                    pl, ph_hole = pl_p, ph_p

                    _hmod.set_mode(None if is_bake else ('fast' if is_fast else 'preview'), alpha)
                    _hmod.set_plate(pl if moves else None, ph_hole if moves else None)
                    _hmod.set_fill(not no_fill)
                    try:
                        out_rgb = rgb
                        if fd_on and fd_zones:
                            # 얼굴 만지기(부위별 세부 조정)를 가장 먼저: 영역 자리가 원본 그림 기준이라서
                            # 그중에서도 눈동자 옮기기가 먼저(오려서 옮김) → 그다음 눈을 키우거나 옮기면 눈동자도 같이 따라가요
                            pm = facedetail.pupil_moves(fd_zones, fd_usable, fd_cfg.get('t') or {}, float(c['size'][0]))
                            if pm:
                                import gaze
                                out_rgb, fd_miss = gaze.apply(out_rgb, c['u8_full'], pm, fill=(str(cfg.get('iris_fill') or 'auto') != 'none'),
                                                              quality=('bake' if is_bake else ('fast' if is_fast else 'preview')),
                                                              cache=c.setdefault('gaze', {}))
                            out_rgb = facedetail.apply(out_rgb, fd_zones, fd_usable, fd_cfg.get('t') or {})
                        if face_on and L is not None:
                            import faceshape
                            out_rgb = faceshape.apply(out_rgb, L, *fsv)
                        if neck_amt > 0.001 and L is not None and core.head_available():
                            out_rgb = _hmod.neck(out_rgb, L, neck_amt, alpha=None)
                        head_done = False
                        if head_on and core.head_available() and (L is not None or hc_fix):
                            fill_fn_h = None
                            if use_nai_bg and alpha is not None:
                                import nai as _nai_bg
                                fill_fn_h = lambda rf, hb: _nai_bg.inpaint_background(rf, hb, alpha=alpha, image_path=path, model_id=nai_model_bg)
                            out_rgb, hinfo = _hmod.liquify(
                                out_rgb,
                                L,
                                head_amt,
                                alpha=alpha,
                                fill=True,
                                crown=head_top,
                                center_fix=hc_fix,
                                fill_fn=fill_fn_h,
                                range_scale=head_range,
                                crown_force=bool(cfg.get('head_top_force')) and crown_fix is None,
                                crown_thin_ok=True,
                                crown_pt=crown_fix,
                            )
                            head_center_px = (hinfo or {}).get('center_px')
                            crown_skipped = bool((hinfo or {}).get('crown_skipped'))
                            crown_limited = bool((hinfo or {}).get('crown_limited'))
                            crown_px = (hinfo or {}).get('crown_px')
                            head_done = True
                        elif isinstance(L, np.ndarray):
                            fc0 = L[_hmod.FACE_OVAL_IDX].astype(np.float32).mean(0)
                            head_center_px = (float(fc0[0]), float(fc0[1]))

                        if widen_on and core.head_available() and (L is not None or sh_fix):
                            al_w = alpha if not head_done else None
                            fill_fn_w = None
                            if use_nai_bg:
                                import nai as _nai_bg
                                _al_n = al_w if al_w is not None else _hmod.segment((np.clip(out_rgb, 0, 1) * 255 + 0.5).astype(np.uint8))
                                fill_fn_w = lambda rf, hb: _nai_bg.inpaint_background(rf, hb, alpha=_al_n, image_path=path, model_id=nai_model_bg)
                            out_rgb, winfo = _hmod.widen(
                                out_rgb,
                                L,
                                w_base,
                                alpha=al_w,
                                sh_fix=sh_fix,
                                amount_l=w_l,
                                amount_r=w_r,
                                fill_fn=fill_fn_w,
                            )
                            shoulders_info = (winfo or {}).get('shoulders')
                            widen_warn = (winfo or {}).get('warn')
                        elif cfg.get('want_pins') and alpha is not None and L is not None:
                            import shoulder as _shmod
                            sh_det = _shmod.find(rgb, L, alpha)
                            if sh_det and not sh_det.get('bad'):
                                shoulders_info = sh_det
                            elif sh_det and sh_det.get('cand'):
                                shoulders_info = dict(l=sh_det['cand']['l'], r=sh_det['cand']['r'], unsure=True)
                                widen_warn = sh_det.get('bad')

                        if bg_on and core.head_available():
                            import depth
                            al_bg = alpha if (not head_done and not widen_on) else _hmod.segment((np.clip(out_rgb, 0, 1) * 255 + 0.5).astype(np.uint8))
                            out_rgb = depth.apply(out_rgb, al_bg, bg_blur, bg_desat)
                    finally:
                        _hmod.set_mode(None)
                        _hmod.set_plate(None)
                        _hmod.set_fill(True)

                out_im = Image.fromarray((np.clip(out_rgb, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8))
                if is_bake:
                    url = self._srv.put_pil(f'dfbake_{int(time.time() * 1000) & 0xFFFFFFF}', out_im, fmt='PNG')
                else:
                    url = self._srv.put_pil('df_fast' if is_fast else 'df_prev', out_im, fmt='JPEG', quality=86 if is_fast else 91)

                hcn = [head_center_px[0] / wr, head_center_px[1] / wr] if head_center_px else (hc_fix if hc_fix else None)
                shn = None
                if shoulders_info and 'l' in shoulders_info and 'r' in shoulders_info:
                    shn = [[shoulders_info['l'][0] / wr, shoulders_info['l'][1] / wr], [shoulders_info['r'][0] / wr, shoulders_info['r'][1] / wr]]
                elif sh_fix:
                    shn = sh_fix

                return dict(
                    ok=True,
                    url=url,
                    w=c['size'][0],
                    h=c['size'][1],
                    fast=is_fast,
                    has_face=(L is not None),
                    head_c=hcn,
                    sh=shn,
                    sh_unsure=bool(shoulders_info and shoulders_info.get('unsure')),
                    widen_warn=widen_warn,
                    fd_zones=fd_zones,
                    fd_auto=bool(fd_auto),
                    fd_closeup=bool(c.get('fd_closeup')),
                    fd_miss=fd_miss,
                    crown_skipped=crown_skipped,
                    crown_limited=crown_limited,
                    head_top_c=([crown_px[0] / wr, crown_px[1] / wr] if crown_px else None),
                )
        except Exception as e:
            _log_error('통합 체형·얼굴 변형', e)
            return dict(ok=False, why=str(e))

    def studio_filter_run(self, path, params=None, quality='preview', base_data_url=None):
        """통합 한장 편집기 > 필터(색감 프리셋 · 세부 톤/빛/필름 효과):
        quality='fast'(슬라이더 드래그 760px 즉시 미리보기) / 'preview'(1600px 선명 미리보기) / 'bake'(원본 해상도 무손실 PNG)."""
        import hashlib
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        p = core.clean_params(params or {})
        is_fast = (quality == 'fast')
        is_bake = (quality == 'bake')
        if not is_fast:
            self._flt_gen += 1
        my_gen = self._flt_gen

        try:
            if base_data_url and ',' in str(base_data_url):
                bsig = 'b64:' + hashlib.md5(str(base_data_url).encode('ascii', 'ignore')).hexdigest()
            else:
                st = os.stat(path)
                bsig = f'disk:{st.st_mtime_ns}:{st.st_size}'
            ckey = (path, bsig)

            with self._filter_lock:
                if is_fast and my_gen != self._flt_gen:
                    return dict(ok=True, stale=True)
                if ckey not in self._filter_cache:
                    im_full = self._decode_data_url_rgb(base_data_url)
                    if im_full is None:
                        with Image.open(path) as raw_im:
                            im_full = ImageOps.exif_transpose(raw_im).convert('RGB')
                    W0, H0 = im_full.size
                    pw = min(W0, PREV_W)
                    ph = max(1, round(H0 * pw / max(W0, 1)))
                    im_prev = im_full if pw == W0 else im_full.resize((pw, ph), Image.LANCZOS)
                    fw = min(W0, 760)
                    fh = max(1, round(H0 * fw / max(W0, 1)))
                    im_fast = im_prev if fw == pw else im_prev.resize((fw, fh), Image.BILINEAR)
                    while len(self._filter_cache) >= 3:
                        self._filter_cache.popitem(last=False)
                    self._filter_cache[ckey] = dict(
                        size=(W0, H0),
                        im_full=im_full,
                        rgb_prev=np.asarray(im_prev, np.float32) / 255.0,
                        rgb_fast=np.asarray(im_fast, np.float32) / 255.0,
                    )
                else:
                    self._filter_cache.move_to_end(ckey)
                c = self._filter_cache[ckey]

            W0, H0 = c['size']
            ident = core.is_identity(p) or float(p.get('mix', 1.0)) <= 1e-4
            if is_bake:
                out_im = c['im_full'] if ident else core.grade_pil(c['im_full'], p)
                url = self._srv.put_pil(f'fltbake_{int(time.time() * 1000) & 0xFFFFFFF}', out_im, fmt='PNG')
            else:
                rgb = c['rgb_fast'] if is_fast else c['rgb_prev']
                out_rgb = rgb if ident else core.grade(rgb, p)
                out_im = Image.fromarray((np.clip(out_rgb, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8))
                url = self._srv.put_pil(
                    f'fltprev_{int(time.time() * 1000) & 0xFFFFFFF}',
                    out_im,
                    fmt='JPEG',
                    quality=86 if is_fast else 93,
                )
            return dict(ok=True, url=url, w=W0, h=H0, identity=ident)
        except Exception as e:
            _log_error('한장 편집 필터', e)
            return dict(ok=False, why=str(e))

    def studio_save_new(self, path, png_data_url, suffix='_필터', recursive=True):
        """한장 편집 작업본(필터·브러쉬 등)을 원본을 건드리지 않고 원본 옆 새 파일로 저장."""
        import base64, io
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        if not png_data_url or ',' not in str(png_data_url):
            return dict(ok=False, why='저장할 이미지 데이터가 없어요')
        try:
            raw_b64 = str(png_data_url).split(',', 1)[1]
            edited = Image.open(io.BytesIO(base64.b64decode(raw_b64))).convert('RGB')
            im0, meta = core.open_image(path)
            im0 = ImageOps.exif_transpose(im0)
            if edited.size != im0.size:
                edited = edited.resize(im0.size, Image.LANCZOS)
            if im0.mode == 'RGBA':
                edited = edited.convert('RGBA')
                edited.putalpha(im0.getchannel('A'))

            d, name = os.path.split(path)
            stem, ext = os.path.splitext(name)
            sfx = str(suffix or '_편집').strip() or '_편집'
            dst = os.path.join(d, f'{stem}{sfx}{ext}')
            k = 2
            while os.path.exists(dst):
                dst = os.path.join(d, f'{stem}{sfx} ({k}){ext}')
                k += 1
            core.save_image(edited, dst, meta, False)
            self._srv.invalidate_disk()
            sources = self.rescan(recursive)
            return dict(
                ok=True,
                path=dst,
                name=os.path.basename(dst),
                sources=sources,
                raw_url=self._srv.url_raw(dst, 1600),
            )
        except Exception as e:
            _log_error('한장 편집 새 파일 저장', e)
            return dict(ok=False, why=str(e))

    def brush_apply(self, path, png_data_url):
        """포토샵 브러쉬 보정본을 원본 해상도에 저장 (이전\\브러쉬 자동 백업 + 메타데이터 유지)."""
        import base64, io, shutil
        from PIL import PngImagePlugin
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='대상 이미지를 찾을 수 없어요')
        if not png_data_url or ',' not in str(png_data_url):
            return dict(ok=False, why='저장할 브러쉬 이미지 데이터가 없어요')
        try:
            raw_b64 = str(png_data_url).split(',', 1)[1]
            painted = Image.open(io.BytesIO(base64.b64decode(raw_b64))).convert('RGB')

            d, name = os.path.split(path)
            bk_dir = os.path.join(d, '이전', '브러쉬')
            os.makedirs(bk_dir, exist_ok=True)
            stem, ext = os.path.splitext(name)
            ts = time.strftime('%Y%m%d_%H%M%S')
            bk_path = os.path.join(bk_dir, f'{stem}_{ts}{ext}')
            if not os.path.exists(bk_path):
                shutil.copy2(path, bk_path)

            with Image.open(path) as raw_im:
                orig_info = dict(raw_im.info or {})
                im0 = ImageOps.exif_transpose(raw_im)
                orig_size = im0.size
                has_alpha = im0.mode == 'RGBA'
                alpha_ch = im0.getchannel('A') if has_alpha else None

            if painted.size != orig_size:
                painted = painted.resize(orig_size, Image.LANCZOS)
            if has_alpha and alpha_ch is not None:
                painted = painted.convert('RGBA')
                painted.putalpha(alpha_ch)

            tmp = path + '.brush.tmp'
            low = ext.lower()
            if low == '.webp':
                kw = dict(quality=95, method=4)
                if orig_info.get('exif'):
                    kw['exif'] = orig_info['exif']
                painted.save(tmp, 'WEBP', **kw)
            elif low in ('.jpg', '.jpeg'):
                kw = dict(quality=95, subsampling=0)
                if orig_info.get('exif'):
                    kw['exif'] = orig_info['exif']
                painted.convert('RGB').save(tmp, 'JPEG', **kw)
            else:
                pnginfo = PngImagePlugin.PngInfo()
                for k, v in orig_info.items():
                    if isinstance(v, str) and k not in ('dpi', 'gamma', 'srgb'):
                        try:
                            pnginfo.add_text(k, v)
                        except Exception:
                            pass
                painted.save(tmp, 'PNG', compress_level=4, pnginfo=pnginfo)
            os.replace(tmp, path)

            with self._prev_lock:
                self._prev.pop(path, None)
                self._crop_cache.pop(path, None)
            self._srv.invalidate_disk()
            return dict(
                ok=True,
                path=path,
                backup=bk_path,
                raw_url=self._srv.url_raw(path, 1600),
                thumb_url=self._srv.url_thumb(path, 220),
            )
        except Exception as e:
            _log_error('브러쉬 적용 저장', e)
            return dict(ok=False, why=str(e))

    # ---------------------------------------------------------- ② 보정 미리보기
    def preview(self, path, params, maxw=1600, want_before=False, fx=None, quality='full'):
        import head as _hmod, cv2 as _cvr
        if any((fx or {}).get(k) for k in ('erase', 'nose', 'head', 'widen', 'neck', 'faceshape', 'bg')):
            self._pgen += 1
        gen = self._pgen
        try:
            with self._prev_lock:
                try:
                    _fst = os.stat(path)
                    _sig = (_fst.st_mtime_ns, _fst.st_size)
                except OSError:
                    _sig = None
                if path not in self._prev or self._prev[path].get('sig') != _sig:
                    im = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
                    W, H = im.size
                    if W > PREV_W:
                        im = im.resize((PREV_W, round(H * PREV_W / W)), Image.LANCZOS)
                    while len(self._prev) >= 6:
                        self._prev.popitem(last=False)
                    self._prev[path] = dict(
                        sig=_sig,
                        rgb=np.asarray(im, np.float32) / 255.0,
                        before=self._srv.url_raw(path, PREV_W),
                        size=(W, H),
                        im=im,
                        geo=OrderedDict(),
                    )
                else:
                    self._prev.move_to_end(path)
                c = self._prev[path]

                fx = fx or {}
                geo_on = any(fx.get(k) for k in ('nose', 'head', 'widen', 'neck', 'faceshape', 'bg')) or bool(fx.get('colors'))
                fast = quality == 'fast' and geo_on
                erase = bool(fx.get('erase')) and core.head_available()
                if erase:
                    fast = False
                gkey = json.dumps({k: v for k, v in fx.items() if k != 'show_mask'}, sort_keys=True, ensure_ascii=False, default=str) + ('|fast' if fast else '|full')
                c_full = c
                hit = c['geo'].get(gkey)
                if hit is None and erase:
                    if 'erased' not in c:
                        if 'alpha' not in c:
                            c['alpha'] = _hmod.segment((c['rgb'] * 255 + 0.5).astype(np.uint8))
                        c['erased'] = _hmod.remove_person(c['rgb'], c['alpha'])
                    er = c['erased']
                    hit = (c['rgb'] if er is None else er, None, None, None, None, 'erase_full' if er is None else 'erased', None, None, None, None)
                    c['geo'][gkey] = hit
                if hit is not None:
                    rgb, mask, color_mask, who, nose_info, head_info, shoulders, widen_warn, eyes_auto, head_center = hit
                else:
                    if fast or geo_on:
                        if 'L' not in c:
                            import face
                            c['L'] = face.landmarks(c['im'])
                        if 'alpha' not in c and core.head_available() and any(fx.get(k) for k in ('head', 'widen', 'neck', 'bg')):
                            c['alpha'] = _hmod.segment((c['rgb'] * 255 + 0.5).astype(np.uint8))
                    if fast:
                        if 'fast' not in c or (c['fast'].get('alpha') is None and c.get('alpha') is not None):
                            H0, W0 = c['rgb'].shape[:2]
                            fw = min(W0, 760)
                            fh_ = max(1, round(H0 * fw / W0))
                            r_ = fw / W0
                            im_s = c['im'].resize((fw, fh_), Image.BILINEAR)
                            c['fast'] = dict(
                                rgb=np.asarray(im_s, np.float32) / 255.0,
                                im=im_s,
                                size=c['size'],
                                L=(c['L'] * r_ if isinstance(c.get('L'), np.ndarray) else c.get('L')),
                                alpha=(_cvr.resize(c['alpha'], (fw, fh_), interpolation=_cvr.INTER_AREA) if c.get('alpha') is not None else None),
                            )
                        c = c['fast']
                    per = fx.get('per') or {}
                    import touch as _tc0
                    fx = _tc0.eff_fx(fx, per)
                    moves = any(fx.get(k) for k in ('head', 'widen', 'neck')) or bool(per)
                    no_fill = str(fx.get('bg_fill_mode') or 'lama') == 'none'      # 메우지 않음: 배경째 당김
                    if no_fill:
                        moves = False
                    if moves and c_full.get('alpha') is not None and 'plate' not in c_full:
                        _hmod.set_mode(None)
                        _hmod._mode.plate_quick = True
                        try:
                            c_full['plate'] = _hmod.make_plate(c_full['rgb'], c_full['alpha'])
                        finally:
                            _hmod._mode.plate_quick = False
                    pl, ph = c_full.get('plate') or (None, None)
                    if pl is not None and fast:
                        if 'plate' not in c:
                            H1, W1 = c['rgb'].shape[:2]
                            c['plate'] = (
                                _cvr.resize(pl, (W1, H1), interpolation=_cvr.INTER_AREA),
                                _cvr.resize(ph.astype(np.uint8), (W1, H1), interpolation=_cvr.INTER_NEAREST) > 0,
                            )
                        pl, ph = c['plate']
                    _hmod.set_mode('fast' if fast else 'preview', c.get('alpha'))
                    _hmod.set_plate(pl if moves else None, ph if moves else None)
                    _hmod.set_fill(not no_fill)
                    if per.get('off'):
                        fx = dict(fx, nose=False, faceshape=False, neck=False, head=False, widen=False)
                    if per.get('widen_off'):
                        fx = dict(fx, widen=False)
                    try:
                        rgb = c['rgb']
                        nose_info, mask, color_mask, who, eyes_auto = None, None, None, None, None
                        colors = fx.get('colors') or {}
                        if colors:
                            import recolor
                            e_brush = per.get('eye_brush') or None
                            who = recolor.character_of(path, list(colors))
                            if not who and e_brush:
                                bc = per.get('eye_brush_char')
                                if bc and bc in colors:
                                    who = bc
                            prof = colors.get(who) if who else None
                            has_cloth = any(cc.get('on', True) for cc in (prof or {}).get('clothes') or [])
                            hair_on = bool((prof or {}).get('hair', {}).get('on'))
                            eyes_on = bool((prof or {}).get('eyes', {}).get('on'))
                            eye_auto = eyes_on and (not e_brush) and ((((prof or {}).get('eyes') or {}).get('mode') or 'brush') == 'auto')
                            if prof and (hair_on or eyes_on or has_cloth):
                                need_L = (hair_on or has_cloth or eye_auto) and core.nose_available()
                                if need_L and 'L' not in c:
                                    import face
                                    c['L'] = face.landmarks(c['im'])
                                L_cur = c.get('L')
                                wpx = float(c['rgb'].shape[1])
                                e_fix = [[float(v) * wpx for v in e[:3]] for e in (per.get('eyes') or []) if e] or None
                                h_pts = [(float(p[0]) * wpx, float(p[1]) * wpx, int(p[2])) for p in (per.get('hair_pts') or []) if p and len(p) >= 3] or None
                                ctx = None
                                if hair_on or eye_auto:
                                    import ai as _ai
                                    if _ai.available():
                                        if 'ai' not in c_full:
                                            c_full['ai'] = _ai.Ctx(c_full['rgb'])
                                        ctx = c_full['ai']
                                    if ctx is not None and hair_on:
                                        hh, ww = c['rgb'].shape[:2]
                                        c_full['hair_auto'] = [[x_ / wpx, y_ / wpx, l_] for x_, y_, l_ in _ai.hair_points(ctx.eyes(ww, hh), L_cur, (ww, hh))]
                                    if eye_auto:
                                        if ctx is not None and ctx.eyes():
                                            eyes_auto = ctx.circles_n()
                                        elif L_cur is not None:
                                            eyes_auto = [[x_ / wpx, y_ / wpx, r_ / wpx] for x_, y_, r_ in recolor.eye_guess(L_cur)]
                                if L_cur is not None or ctx is not None or e_fix or e_brush:
                                    al = None
                                    if (hair_on or has_cloth) and core.head_available():
                                        import head
                                        if 'alpha' not in c:
                                            c['alpha'] = head.segment((c['rgb'] * 255 + 0.5).astype(np.uint8))
                                        al = c['alpha']
                                    elif hair_on and ctx is None:
                                        prof = dict(prof, hair=dict(prof['hair'], on=False))
                                    rgb, ms = recolor.apply_profile(rgb, L_cur, prof, al, eyes_fix=e_fix, ai_ctx=ctx, hair_pts=h_pts, eye_brush=e_brush)
                                    if ms:
                                        color_mask = np.max(np.stack([(m > 0.5).astype(np.float32) for m in ms.values()]), 0)
                        if fx.get('nose') and core.nose_available():
                            import nose, face
                            if 'L' not in c:
                                c['L'] = face.landmarks(c['im'])
                            if c['L'] is None:
                                nose_info = 'noface'
                            else:
                                rgb, mask, n = nose.remove_shine(rgb, c['L'], float(fx.get('nose_amt', 1)), float(fx.get('nose_sens', 1)))
                                nose_info = f'fixed:{n}' if mask is not None else 'none'
                        head_info, shoulders, widen_warn, head_center = None, None, None, None
                        use_nai_bg = bool(fx.get('use_nai_bg')) and (not fast)
                        nai_model_bg = str(fx.get('nai_model') or 'nai-diffusion-4-5-full')
                        fsv = [float(fx.get(k, 0) or 0) for k in ('face_w', 'face_jaw', 'face_gap', 'face_eye', 'face_mid')]
                        if fx.get('faceshape') and any(abs(x_) > 0.001 for x_ in fsv):
                            import face, faceshape
                            if 'L' not in c:
                                c['L'] = face.landmarks(c['im'])
                            if c['L'] is not None:
                                rgb = faceshape.apply(rgb, c['L'], *fsv)
                        if fx.get('neck') and float(fx.get('neck_amt', 0)) > 0 and core.head_available():
                            import face, head
                            if 'L' not in c:
                                c['L'] = face.landmarks(c['im'])
                            if c['L'] is not None:
                                rgb = head.neck(rgb, c['L'], float(fx['neck_amt']), alpha=None)
                        if fx.get('head') and float(fx.get('head_amt', 0)) > 0 and core.head_available():
                            import head, face
                            if 'L' not in c:
                                c['L'] = face.landmarks(c['im'])
                            hc_fix = per.get('head_c')
                            if c['L'] is None and not hc_fix:
                                head_info = 'noface'
                            else:
                                if 'alpha' not in c:
                                    c['alpha'] = head.segment((c['rgb'] * 255 + 0.5).astype(np.uint8))
                                fill_fn_h = None
                                if use_nai_bg:
                                    import nai as _nai_bg
                                    _al_h = c['alpha']
                                    fill_fn_h = lambda rf, hb: _nai_bg.inpaint_background(rf, hb, alpha=_al_h, image_path=path, model_id=nai_model_bg)
                                rgb, hinfo = head.liquify(
                                    rgb,
                                    c['L'],
                                    float(fx['head_amt']),
                                    alpha=c['alpha'],
                                    fill=fx.get('head_fill', True) is not False,
                                    crown=float(fx.get('head_top', 0.05)),
                                    center_fix=hc_fix,
                                    fill_fn=fill_fn_h,
                                    range_scale=float(fx.get('head_range', 1.8) or 1.8),
                                )
                                head_center = (hinfo or {}).get('center_px')
                                head_info = 'done'
                        elif isinstance(c.get('L'), np.ndarray):
                            import head
                            fc0 = c['L'][head.FACE_OVAL_IDX].astype(np.float32).mean(0)
                            head_center = (float(fc0[0]), float(fc0[1]))
                        w_split = bool(fx.get('widen_split'))
                        w_base = float(fx.get('widen_amt', 0) or 0)
                        w_l = float(fx.get('widen_l', w_base) or 0) if w_split else w_base
                        w_r = float(fx.get('widen_r', w_base) or 0) if w_split else w_base
                        if fx.get('widen') and max(w_l, w_r) > 0 and core.head_available():
                            import head, face
                            if 'L' not in c:
                                c['L'] = face.landmarks(c['im'])
                            sh_fix = per.get('sh')
                            if c['L'] is not None or sh_fix:
                                al = c.get('alpha') if head_info != 'done' else None
                                fill_fn_w = None
                                if use_nai_bg:
                                    import nai as _nai_bg
                                    _al_w = al if al is not None else head.segment((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8))
                                    fill_fn_w = lambda rf, hb: _nai_bg.inpaint_background(rf, hb, alpha=_al_w, image_path=path, model_id=nai_model_bg)
                                rgb, winfo = head.widen(
                                    rgb,
                                    c['L'],
                                    w_base,
                                    alpha=al,
                                    sh_fix=sh_fix,
                                    amount_l=w_l,
                                    amount_r=w_r,
                                    fill_fn=fill_fn_w,
                                )
                                shoulders = (winfo or {}).get('shoulders')
                                widen_warn = (winfo or {}).get('warn')
                        import touch
                        if touch.has_ops(per):
                            al_t = c.get('alpha') if (head_info != 'done' and not fx.get('widen')) else None
                            rgb = touch.apply(rgb, per, al_t, c.get('L') if isinstance(c.get('L'), np.ndarray) else None)
                            head_info = head_info or 'touched'
                        if fx.get('bg') and core.head_available() and (float(fx.get('bg_blur', 0)) > 0 or float(fx.get('bg_desat', 0)) > 0):
                            import head, depth
                            al_bg = c.get('alpha') if (head_info not in ('done', 'touched') and not fx.get('widen')) else None
                            if al_bg is None:
                                al_bg = head.segment((np.clip(rgb, 0, 1) * 255 + 0.5).astype(np.uint8))
                            rgb = depth.apply(rgb, al_bg, float(fx.get('bg_blur', 0.5)), float(fx.get('bg_desat', 0.25)))
                    finally:
                        _hmod.set_mode(None)
                        _hmod.set_plate(None)
                        _hmod.set_fill(True)
                        c = c_full
                    if gen != self._pgen and not fast:
                        return dict(stale=True)
                    while len(c['geo']) >= 6:
                        c['geo'].popitem(last=False)
                    c['geo'][gkey] = (rgb, mask, color_mask, who, nose_info, head_info, shoulders, widen_warn, eyes_auto, head_center)

                p = core.clean_params(params)
                out = rgb if core.is_identity(p) else core.grade(rgb, p)
                nose_only = mask
                if fx.get('show_mask'):
                    import cv2 as _cv
                    rgb0 = c['fast']['rgb'] if fast else c['rgb']
                    base = rgb0 if core.is_identity(p) else core.grade(rgb0, p)
                    diff = (np.abs(out - base).max(-1) > 0.08).astype(np.uint8)
                    k = max(9, int(out.shape[1] * 0.025)) | 1
                    diff = _cv.morphologyEx(diff, _cv.MORPH_OPEN, np.ones((3, 3), np.uint8))
                    diff = _cv.morphologyEx(diff, _cv.MORPH_CLOSE, _cv.getStructuringElement(_cv.MORPH_ELLIPSE, (k, k)))
                    cnts, _ = _cv.findContours(diff, _cv.RETR_EXTERNAL, _cv.CHAIN_APPROX_SIMPLE)
                    cnts = [cc for cc in cnts if _cv.contourArea(cc) > out.shape[0] * out.shape[1] * 0.0015]
                    if cnts:
                        region = np.zeros(diff.shape, np.uint8)
                        _cv.drawContours(region, cnts, -1, 1, -1)
                        o8 = (np.clip(out, 0, 1) * 255).astype(np.uint8)
                        tint = o8.copy()
                        tint[region > 0] = (0.75 * tint[region > 0] + 0.25 * np.array([255, 59, 48])).astype(np.uint8)
                        _cv.drawContours(tint, cnts, -1, (255, 46, 64), max(2, out.shape[1] // 500))
                        out = tint.astype(np.float32) / 255
                    if nose_only is None:
                        mask = None
                if mask is not None and fx.get('show_mask'):
                    import cv2 as _c
                    hard = (mask > 0.3).astype(np.uint8)
                    k = max(2, round(rgb.shape[1] / 600))
                    edge = _c.dilate(hard, np.ones((2 * k + 1, 2 * k + 1), np.uint8)) - _c.dilate(hard, np.ones((3, 3), np.uint8))
                    ys, xs = np.nonzero(hard)
                    out = out.copy()
                    out[edge > 0] = [1.0, 0.18, 0.25]
                    if len(xs):
                        o8 = (out * 255).astype(np.uint8)
                        hard_n = (nose_only > 0.3).astype(np.uint8) if nose_only is not None else np.zeros_like(hard)
                        n_, lab_, st_, cen_ = _c.connectedComponentsWithStats(hard_n, 8)
                        small = (rgb.shape[0] * rgb.shape[1]) * 0.002
                        for i in range(1, n_):
                            if st_[i, 4] > small:
                                continue
                            r = int(max(st_[i, 2], st_[i, 3]) / 2 + 8 * k)
                            _c.circle(o8, tuple(int(v) for v in cen_[i]), r, (255, 46, 64), max(1, k))
                        out = o8.astype(np.float32) / 255

                o_im = Image.fromarray((np.clip(out, 0, 1) * 255 + 0.5).astype(np.uint8))
                if o_im.size[0] > maxw:
                    o_im = o_im.resize((maxw, max(1, round(o_im.size[1] * maxw / o_im.size[0]))), Image.BILINEAR)
                after = self._srv.put_pil('prev', o_im, fmt='JPEG', quality=89)
                shn = None
                wr = float(rgb.shape[1])
                if shoulders:
                    shn = [[shoulders['l'][0] / wr, shoulders['l'][1] / wr], [shoulders['r'][0] / wr, shoulders['r'][1] / wr]]
                hcn = None
                if head_center:
                    hcn = [head_center[0] / wr, head_center[1] / wr]
                return dict(
                    after=after,
                    before=c['before'] if want_before else None,
                    w=c['size'][0],
                    h=c['size'][1],
                    nose=nose_info,
                    head=head_info,
                    who=who,
                    widen_warn=widen_warn,
                    fast=fast,
                    sh=shn,
                    head_c=hcn,
                    sh_unsure=bool(shoulders and shoulders.get('unsure')),
                    eyes=eyes_auto,
                    hair=c_full.get('hair_auto'),
                    hair_ai=_ai_ok(),
                )
        except Exception as e:
            _log_error('미리보기', e)
            return dict(error=str(e))

    # ---------------------------------------------------------- 배치 처리
    def start(self, params, opts):
        if self._running:
            return False
        fc = self._settings.get('folder_cfg', {})
        excl = self._excluded_set()
        groups = {}
        for src in self._sources:
            if not src['on']:
                continue
            cfg = fc.get(src['path'])
            key = src['path'] if cfg else None
            if key not in groups:
                if cfg:
                    o = dict(opts)
                    o.update({k: v for k, v in (cfg.get('fx') or {}).items() if k in FOLDER_FX_KEYS})
                    groups[key] = dict(params=cfg.get('params') or params, opts=o, jobs=[], name=src['name'], preset=cfg.get('preset'))
                else:
                    groups[key] = dict(params=params, opts=opts, jobs=[], name=None, preset=None)
            groups[key]['jobs'] += [(f, src['path']) for f in src['files'] if f not in excl]
        groups = [g for g in groups.values() if g['jobs']]
        if not groups:
            return False
        per = self._edits.get('per') or {}
        for g in groups:
            g['opts'] = dict(g['opts'], per_image={f: per[f] for f, _ in g['jobs'] if f in per})
        self._cancel.clear()
        self._running = True
        threading.Thread(target=self._run_groups, args=(groups,), daemon=True).start()
        return True

    def _run_groups(self, groups):
        total = sum(len(g['jobs']) for g in groups)
        if len(groups) == 1:
            g = groups[0]
            return self._run(g['jobs'], g['params'], g['opts'])
        done_before = [0]
        agg = None
        rem = []
        keys = ('done', 'skipped', 'failed', 'nose_fixed', 'nose_noface', 'head_done', 'widen_done', 'recolored')
        base = {k: 0 for k in keys}
        last = [0.0]

        def prog(st):
            now = time.time()
            if now - last[0] > 0.25:
                last[0] = now
                d = {k: base[k] + st.get(k, 0) for k in keys}
                d.update(n=done_before[0] + st['n'], total=total, current=st.get('current', ''), eta=None, elapsed=time.time() - t0)
                self._push('onProgress', d)

        t0 = time.time()
        try:
            self._push('onProgress', dict(n=0, total=total, done=0, skipped=0, failed=0, current='준비 중…', eta=None, elapsed=0))
            for g in groups:
                if self._cancel.is_set():
                    break
                st = self._engine.run_batch(g['jobs'], g['params'], g['opts'], prog, self._cancel)
                rem.append((g['params'], g['opts'], st.pop('outputs', []), st.get('review')))
                done_before[0] += len(g['jobs'])
                for k in keys:
                    base[k] += st.get(k, 0)
                if agg is None:
                    agg = st
                    agg['groups'] = []
                else:
                    for k in ('errors', 'noface_files', 'review'):
                        agg[k] = (agg.get(k) or []) + (st.get(k) or [])
                agg['groups'].append(f"{g['name'] or '공통 설정'}: {g['preset'] or ''} {len(g['jobs'])}장".replace('  ', ' '))
            agg.update({k: base[k] for k in keys})
            self._remember_run(rem)
            agg['outputs_n'] = len((self._last_run or {}).get('items', []))
            agg['total'] = total
            agg['elapsed'] = time.time() - t0
            agg['cancelled'] = self._cancel.is_set()
            root = groups[0]['jobs'][0][1]
            o = groups[0]['opts']
            agg['open'] = (root if os.path.isdir(root) else os.path.dirname(root)) if o.get('mode') == 'inplace' \
                else os.path.dirname(core.out_path_for(groups[0]['jobs'][0][0], root, 'new', o.get('out_dir')))
            agg.pop('t0', None)
            self._push('onFinished', agg)
        except Exception as e:
            self._push('onFinished', dict(error=str(e), trace=traceback.format_exc()))
        finally:
            with self._prev_lock:
                self._prev.clear()
            self._running = False

    def _run(self, jobs, params, opts):
        last = [0.0]

        def prog(st):
            now = time.time()
            if now - last[0] > 0.25 or st['n'] == st['total']:
                last[0] = now
                self._push('onProgress', {k: st[k] for k in ('n', 'total', 'done', 'skipped', 'failed', 'current', 'eta', 'elapsed', 'nose_fixed', 'nose_noface', 'head_done', 'widen_done', 'recolored')})

        try:
            self._push('onProgress', dict(n=0, total=len(jobs), done=0, skipped=0, failed=0, current='준비 중…', eta=None, elapsed=0))
            st = self._engine.run_batch(jobs, params, opts, prog, self._cancel)
            self._remember_run([(params, opts, st.pop('outputs', []), st.get('review'))])
            st['outputs_n'] = len((self._last_run or {}).get('items', []))
            root = jobs[0][1]
            if opts.get('mode') == 'inplace':
                st['open'] = root if os.path.isdir(root) else os.path.dirname(root)
            else:
                st['open'] = os.path.dirname(core.out_path_for(jobs[0][0], root, 'new', opts.get('out_dir'))) if os.path.isfile(root) \
                    else (os.path.join(opts['out_dir'], os.path.basename(root)) if opts.get('out_dir') else root.rstrip('\\/') + '_보정')
            st.pop('t0', None)
            self._push('onFinished', st)
        except Exception as e:
            self._push('onFinished', dict(error=str(e), trace=traceback.format_exc()))
        finally:
            with self._prev_lock:
                self._prev.clear()
            self._running = False

    def cancel(self):
        self._cancel.set()
        return True

    # ---------------------------------------------------------- ③ 얼굴 중앙 자르기 (애니 얼굴 AI 폴백 추가!)
    def _detect_crop_face(self, im):
        import face
        L = face.landmarks(im)
        if L is not None:
            return core.face_box(L)
        # MediaPipe가 놓친 애니/측면 얼굴은 anime_face.onnx로 정확히 폴백
        try:
            import selector
            arr = np.asarray(im)
            fb = selector.detect_primary_face(arr, conf=0.35)
            if fb is not None:
                return dict(cx=float((fb[0] + fb[2]) * 0.5), cy=float((fb[1] + fb[3]) * 0.5), fh=float(fb[3] - fb[1]))
        except Exception:
            pass
        return None

    def crop_view(self, path, maxw=1600):
        try:
            c = self._crop_cache.get(path)
            if c is None:
                im = ImageOps.exif_transpose(Image.open(path)).convert('RGB')
                W, H = im.size
                fc = self._detect_crop_face(im)
                c = dict(W=W, H=H, face=fc)
                while len(self._crop_cache) >= 60:
                    self._crop_cache.popitem(last=False)
                self._crop_cache[path] = c
            else:
                self._crop_cache.move_to_end(path)
            return dict(img=self._srv.url_raw(path, maxw), W=c['W'], H=c['H'], face=c['face'])
        except Exception as e:
            return dict(error=str(e))

    def start_crop(self, overrides, opts):
        if self._running:
            return False
        if isinstance(opts, dict):
            self._settings.setdefault('last', {})['crop'] = dict(opts)
            self._write_settings()
        excl = self._excluded_set()
        jobs = []
        for s in self._sources:
            if s['on']:
                jobs += [(f, s['path']) for f in s['files'] if f not in excl]
        if not jobs:
            return False
        self._cancel.clear()
        self._running = True
        threading.Thread(target=self._run_crop, args=(jobs, overrides or {}, opts or {}), daemon=True).start()
        return True

    def crop_one(self, path, box, opts=None, inplace=False, recursive=True):
        """현재 보고 있는 한 장만 즉시 자르기 (새 폴더 저장 또는 원본 덮어쓰기 + 이전\\자르기 백업)."""
        if not path or not os.path.isfile(path):
            return dict(ok=False, why='자를 이미지를 찾을 수 없어요')
        o = dict(opts or {})
        self._settings.setdefault('last', {})['crop'] = o
        self._write_settings()
        free_mode = bool(o.get('free'))
        FW = max(16, int(o.get('fw') or 1216))
        FH = max(16, int(o.get('fh') or 658))
        try:
            im, meta = core.open_image(path)
            im = ImageOps.exif_transpose(im)
            W, H = im.size
            if free_mode:
                if box:
                    cb = core.clamp_free_crop(W, H, box, FW, FH)
                else:
                    fc = self._detect_crop_face(im.convert('RGB'))
                    cb = core.auto_free_crop(W, H, fc, FW, FH, o.get('mode', 'full'), float(o.get('frac', 0.5)), float(o.get('vpos', 0.5)))
                out = core.do_free_crop(im, cb)
                tag = '_자르기'
            else:
                if box:
                    cb = core.clamp_crop(W, H, FW, FH, box)
                else:
                    fc = self._detect_crop_face(im.convert('RGB'))
                    cb = core.auto_crop(W, H, fc, FW, FH, o.get('mode', 'native'), float(o.get('frac', 0.5)), float(o.get('vpos', 0.5)))
                out = core.do_crop(im, cb, FW, FH)
                tag = f'_{FW}x{FH}'

            if inplace:
                d, name = os.path.split(path)
                bk_dir = os.path.join(d, '이전', '자르기')
                os.makedirs(bk_dir, exist_ok=True)
                stem, ext = os.path.splitext(name)
                ts = time.strftime('%Y%m%d_%H%M%S')
                bk_path = os.path.join(bk_dir, f'{stem}_{ts}{ext}')
                if not os.path.exists(bk_path):
                    shutil.copy2(path, bk_path)
                tmp = path + '.crop.tmp' + ext
                core.save_image(out, tmp, meta, False)
                os.replace(tmp, path)
                with self._prev_lock:
                    self._prev.pop(path, None)
                    self._crop_cache.pop(path, None)
                with self._deform_lock:
                    self._deform_cache.clear()
                with self._filter_lock:
                    self._filter_cache.clear()
                self._srv.invalidate_disk()
                if path in (self._edits.get('crop_ov') or {}):
                    self._edits['crop_ov'].pop(path, None)
                    self._write_edits()
                return dict(
                    ok=True,
                    inplace=True,
                    path=path,
                    backup=bk_path,
                    size=list(out.size),
                    raw_url=self._srv.url_raw(path, 1600),
                    thumb_url=self._srv.url_thumb(path, 220),
                    sources=self.rescan(recursive),
                )

            # 현재 파일이 속한 소스 루트 찾기
            root = None
            norm_p = os.path.normcase(os.path.abspath(path))
            for s in self._sources:
                sp = s.get('path', '')
                if not sp:
                    continue
                norm_s = os.path.normcase(os.path.abspath(sp))
                if norm_p == norm_s or (os.path.isdir(sp) and norm_p.startswith(norm_s.rstrip('\\/') + os.sep)):
                    root = sp
                    break
            if root and os.path.isdir(root):
                dst = os.path.join(root.rstrip('\\/') + tag, os.path.relpath(path, root))
            else:
                dst = os.path.join(os.path.dirname(path).rstrip('\\/') + tag, os.path.basename(path))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            core.save_image(out, dst, meta, False)
            return dict(
                ok=True,
                inplace=False,
                dst=dst,
                dir=os.path.dirname(dst),
                name=os.path.basename(dst),
                size=list(out.size),
            )
        except Exception as e:
            _log_error('단일 자르기', e)
            return dict(ok=False, why=str(e))

    def _run_crop(self, jobs, overrides, o):
        from concurrent.futures import ThreadPoolExecutor
        free_mode = bool(o.get('free'))
        FW = max(16, int(o.get('fw') or 1216))
        FH = max(16, int(o.get('fh') or 658))
        tag = '_자르기' if free_mode else f'_{FW}x{FH}'
        st = dict(n=0, total=len(jobs), done=0, skipped=0, failed=0, current='', eta=None, elapsed=0, errors=[], noface_files=[])
        t0 = time.time()
        lk = threading.Lock()
        last = [0.0]

        def one(job):
            src, root = job
            if self._cancel.is_set():
                return
            try:
                im, meta = core.open_image(src)
                im = ImageOps.exif_transpose(im)
                W, H = im.size
                c = overrides.get(src)
                if free_mode:
                    if c:
                        cb = core.clamp_free_crop(W, H, c, FW, FH)
                    else:
                        m = o.get('mode', 'full')
                        fc = self._detect_crop_face(im.convert('RGB')) if m != 'full' else None
                        if m == 'face' and fc is None:
                            with lk:
                                st['noface_files'].append(os.path.relpath(src, root if os.path.isdir(root) else os.path.dirname(root)))
                        cb = core.auto_free_crop(W, H, fc, FW, FH, m, float(o.get('frac', 0.5)), float(o.get('vpos', 0.5)))
                    out = core.do_free_crop(im, cb)
                else:
                    if c:
                        cb = core.clamp_crop(W, H, FW, FH, c)
                    else:
                        m = o.get('mode', 'native')
                        fc = self._detect_crop_face(im.convert('RGB')) if m != 'full' else None
                        if m == 'face' and fc is None:
                            with lk:
                                st['noface_files'].append(os.path.relpath(src, root if os.path.isdir(root) else os.path.dirname(root)))
                        cb = core.auto_crop(W, H, fc, FW, FH, m, float(o.get('frac', 0.5)), float(o.get('vpos', 0.5)))
                    out = core.do_crop(im, cb, FW, FH)
                dst = os.path.join(root.rstrip('\\/') + tag, os.path.relpath(src, root)) if os.path.isdir(root) \
                    else os.path.join(os.path.dirname(root).rstrip('\\/') + tag, os.path.basename(src))
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                core.save_image(out, dst, meta, True)
                kind = 'done'
            except Exception as e:
                kind = 'failed'
                with lk:
                    st['errors'].append(f'{os.path.basename(src)}: {e}')
            with lk:
                st[kind] += 1
                st['n'] += 1
                st['current'] = os.path.basename(src)
                el = time.time() - t0
                st['elapsed'] = el
                st['eta'] = el / st['n'] * (st['total'] - st['n'])
                if time.time() - last[0] > 0.25:
                    last[0] = time.time()
                    self._push('onProgress', {k: st[k] for k in ('n', 'total', 'done', 'skipped', 'failed', 'current', 'eta', 'elapsed')})

        try:
            self._push('onProgress', dict(st, current='준비 중…'))
            with ThreadPoolExecutor(max_workers=3) as ex:
                list(ex.map(one, jobs))
            root = jobs[0][1]
            st['open'] = (root.rstrip('\\/') + tag) if os.path.isdir(root) else os.path.dirname(root).rstrip('\\/') + tag
            st['cancelled'] = self._cancel.is_set()
            st['elapsed'] = time.time() - t0
            self._push('onFinished', st)
        except Exception as e:
            self._push('onFinished', dict(error=str(e)))
        finally:
            self._running = False

    # ---------------------------------------------------------- 이름 정리 (per/crop_ov/excluded 키 자동 이관!)
    def rename_preview(self):
        files = []
        for s in self._sources:
            if s['on']:
                files += s['files']
        return core.rename_plan(files)

    def _migrate_path_keys(self, pairs):
        """파일 이름이 바뀔 때 per / crop_ov / excluded 키도 같이 옮겨 유실 방지."""
        if not pairs:
            return
        per = self._edits.get('per') or {}
        cov = self._edits.get('crop_ov') or {}
        excl = set(self._edits.get('excluded') or [])
        changed = False
        for old, new in pairs:
            if old in per:
                per[new] = per.pop(old)
                changed = True
            if old in cov:
                cov[new] = cov.pop(old)
                changed = True
            if old in excl:
                excl.discard(old)
                excl.add(new)
                changed = True
        if changed:
            self._edits['excluded'] = sorted(excl)
            self._write_edits(immediate=True)

    def rename_apply(self, recursive=True):
        plan = [p for p in self.rename_preview() if p['status'] == 'ok']
        done, errors = [], []
        for p in plan:
            dst = os.path.join(p['dir'], p['new'])
            try:
                os.rename(p['path'], dst)
                done.append([p['path'], dst])
            except Exception as e:
                errors.append(f"{p['old']}: {e}")
        if done:
            log = os.path.join(HERE, '이름정리_기록')
            os.makedirs(log, exist_ok=True)
            with open(os.path.join(log, time.strftime('%Y%m%d_%H%M%S') + '.json'), 'w', encoding='utf-8') as f:
                json.dump(done, f, ensure_ascii=False, indent=0)
            self._migrate_path_keys(done)
        with self._prev_lock:
            self._prev.clear()
            self._crop_cache.clear()
        self._srv.invalidate_disk()
        return dict(done=len(done), errors=errors, sources=self.rescan(recursive))

    def rename_undo(self, recursive=True):
        log = os.path.join(HERE, '이름정리_기록')
        fs = sorted(f for f in os.listdir(log) if f.endswith('.json')) if os.path.isdir(log) else []
        if not fs:
            return dict(done=0, errors=['되돌릴 기록이 없어요'], sources=self._sources_view())
        path = os.path.join(log, fs[-1])
        pairs = json.load(open(path, encoding='utf-8'))
        restored, errors = [], []
        for old, new in reversed(pairs):
            try:
                if os.path.exists(old):
                    errors.append(f'{os.path.basename(old)}: 같은 이름이 이미 있어서 건너뜀')
                    continue
                os.rename(new, old)
                restored.append([new, old])
            except Exception as e:
                errors.append(f'{os.path.basename(new)}: {e}')
        os.replace(path, path + '.되돌림')
        self._migrate_path_keys(restored)
        with self._prev_lock:
            self._prev.clear()
            self._crop_cache.clear()
        self._srv.invalidate_disk()
        return dict(done=len(restored), errors=errors, sources=self.rescan(recursive))

    def has_rename_log(self):
        log = os.path.join(HERE, '이름정리_기록')
        return os.path.isdir(log) and any(f.endswith('.json') for f in os.listdir(log))

    # ---------------------------------------------------------- ④ 결과 검수 (통합 탭, HTTP 스트리밍)
    def _remember_run(self, groups_out):
        items, gs = [], []
        for gi, (params, opts, outs, review) in enumerate(groups_out):
            gs.append(dict(params=params, opts={k: v for k, v in opts.items() if k != 'pairs'}))
            for o in outs or []:
                nm = os.path.join(os.path.basename(os.path.dirname(o['src'])), os.path.basename(o['src']))
                items.append(dict(o, g=gi, warn=any(str(r).startswith(nm) for r in review or [])))
        if not items:
            return
        items.sort(key=lambda x: (not x['warn'], x['dst']))
        self._last_run = dict(items=items, groups=gs, t=time.time())
        self._write_last_run()

    def review_list(self):
        lr = self._last_run or {}
        out = []
        for i, it in enumerate(lr.get('items', [])):
            dst, orig = it.get('dst', ''), it.get('orig', '')
            if not os.path.exists(dst):
                continue
            out.append(dict(
                i=i,
                src=it.get('src', dst),
                dst=dst,
                orig=orig,
                name=os.path.basename(dst),
                folder=os.path.basename(os.path.dirname(dst)),
                warn=bool(it.get('warn')),
                edited=it.get('edited'),
                approved=bool(it.get('approved')),
                after_thumb=self._srv.url_thumb(dst, 320),
                before_thumb=self._srv.url_thumb(orig, 320) if os.path.exists(orig) else '',
                after_raw=self._srv.url_raw(dst, 1800),
                before_raw=self._srv.url_raw(orig, 1800) if os.path.exists(orig) else '',
            ))
        return out

    def review_approve(self, i, on=True):
        try:
            it = self._last_run['items'][int(i)]
            it['approved'] = bool(on)
            self._write_last_run()
            return dict(ok=True)
        except Exception as e:
            return dict(ok=False, why=str(e))

    def review_redo(self, i, kind):
        if self._running:
            return dict(ok=False, why='처리가 끝난 뒤에 할 수 있어요')
        try:
            lr = self._last_run
            it = lr['items'][int(i)]
            g = lr['groups'][it['g']]
            if not os.path.exists(it['orig']):
                return dict(ok=False, why='원본 파일을 못 찾았어요: ' + it['orig'])
            o = dict(g['opts'])
            if kind == 'plain':
                for k in ('nose', 'head', 'widen', 'neck', 'faceshape'):
                    o[k] = False
            o['pairs'] = [(it['orig'], it['dst'])]
            self._running = True
            try:
                st = self._engine.run_batch([], g['params'], o, lambda s_: None, threading.Event())
            finally:
                self._running = False
            if st.get('failed'):
                return dict(ok=False, why='; '.join(st.get('errors') or []))
            it['edited'] = 'plain' if kind == 'plain' else None
            self._write_last_run()
            self._srv.invalidate_disk()
            return dict(
                ok=True,
                after_thumb=self._srv.url_thumb(it['dst'], 320),
                after_raw=self._srv.url_raw(it['dst'], 1800),
            )
        except Exception as e:
            _log_error('다시 처리', e)
            return dict(ok=False, why=str(e))

    def _push(self, fn, data):
        try:
            if self._win is not None:
                self._win.evaluate_js(f'{fn}({json.dumps(data, ensure_ascii=False)})')
        except Exception:
            pass

    def open_folder(self, path):
        if path and os.path.exists(path):
            if sys.platform == 'win32':
                os.startfile(path)
            else:
                subprocess.Popen(['open' if sys.platform == 'darwin' else 'xdg-open', path])
        return True

    # ---------------------------------------------------------- 창 제어
    def win_close(self):
        _note_close('앱 안 닫기 버튼')
        self._cancel.set()
        self._cull_cancel.set()
        self.flush_all()
        threading.Thread(target=self._win.destroy, daemon=True).start()

    def win_min(self):
        self._win.minimize()

    def _is_os_maximized(self):
        if sys.platform != 'win32' or not self._win or not getattr(self._win, 'native', None):
            return False
        try:
            import ctypes
            hwnd = int(str(self._win.native.Handle.ToInt64()))
            return bool(ctypes.windll.user32.IsZoomed(ctypes.c_void_p(hwnd)))
        except Exception:
            return False

    def win_max(self):
        if sys.platform == 'win32':
            try:
                import ctypes
                from ctypes import wintypes
                u32 = ctypes.windll.user32
                raw_hwnd = int(str(self._win.native.Handle.ToInt64()))
                hwnd = wintypes.HWND(raw_hwnd)
                if (self._max or self._is_os_maximized()) and getattr(self, '_prev_rect', None):
                    if self._is_os_maximized():
                        u32.ShowWindow(hwnd, 9)  # SW_RESTORE
                    x, y, w, h = self._prev_rect
                    u32.SetWindowPos(hwnd, None, x, y, w, h, 0x0014)
                    self._max = False
                elif self._is_os_maximized():
                    u32.ShowWindow(hwnd, 9)  # SW_RESTORE
                    self._max = False
                else:
                    r = wintypes.RECT()
                    u32.GetWindowRect(hwnd, ctypes.byref(r))
                    self._prev_rect = (r.left, r.top, r.right - r.left, r.bottom - r.top)

                    class MI(ctypes.Structure):
                        _fields_ = [('cbSize', wintypes.DWORD), ('rcMonitor', wintypes.RECT), ('rcWork', wintypes.RECT), ('dwFlags', wintypes.DWORD)]
                    u32.MonitorFromWindow.restype = wintypes.HMONITOR
                    mi = MI()
                    mi.cbSize = ctypes.sizeof(MI)
                    u32.GetMonitorInfoW(u32.MonitorFromWindow(hwnd, 2), ctypes.byref(mi))
                    wk = mi.rcWork
                    u32.SetWindowPos(hwnd, None, wk.left, wk.top, wk.right - wk.left, wk.bottom - wk.top, 0x0014)
                    self._max = True
                try:
                    pref = ctypes.c_int(1 if self._max else 2)  # 최대화 시 직각 모서리, 일반 창 시 둥근 모서리
                    ctypes.windll.dwmapi.DwmSetWindowAttribute(raw_hwnd, 33, ctypes.byref(pref), 4)
                except Exception:
                    pass
                self._settings.setdefault('ui', {})['win_max'] = self._max
                self._write_settings()
                return self._max
            except Exception as e:
                _log_error('창 최대화', e)
        if self._max:
            self._win.restore()
        else:
            self._win.maximize()
        self._max = not self._max
        self._settings.setdefault('ui', {})['win_max'] = self._max
        self._write_settings()
        return self._max

    def win_resize(self, w, h):
        if self._max or self._is_os_maximized():
            return False
        self._win.resize(int(max(1024, w)), int(max(640, h)))
        return True

    def win_size(self):
        return [self._win.width, self._win.height]


def _app_identity():
    if sys.platform != 'win32':
        return
    try:
        import taskbar
        taskbar.set_process_id()
    except Exception as e:
        _log_error('앱 ID', e)
    try:
        import shortcut
        d, s = shortcut.paths()
        shortcut.make(s)
    except Exception:
        pass


def _tag_window(win):
    try:
        import taskbar
        hwnd = int(str(win.native.Handle.ToInt64()))
        taskbar.tag_window(hwnd)
    except Exception as e:
        _log_error('작업 표시줄 아이콘', e)


def _set_icon(win):
    try:
        import ctypes
        hwnd = int(str(win.native.Handle.ToInt64()))
        ico = os.path.join(HERE, 'icon.ico')
        u32 = ctypes.windll.user32
        u32.LoadImageW.restype = ctypes.c_void_p
        big = u32.LoadImageW(None, ico, 1, 256, 256, 0x10)
        small = u32.LoadImageW(None, ico, 1, 32, 32, 0x10)
        u32.SendMessageW(ctypes.c_void_p(hwnd), 0x80, 1, ctypes.c_void_p(big))
        u32.SendMessageW(ctypes.c_void_p(hwnd), 0x80, 0, ctypes.c_void_p(small))
    except Exception:
        pass


def _round_corners(win):
    try:
        import ctypes
        hwnd = int(str(win.native.Handle.ToInt64()))
        pref = ctypes.c_int(2)
        ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 33, ctypes.byref(pref), 4)
    except Exception:
        pass


def _fit_to_screen(win):
    try:
        import ctypes
        from ctypes import wintypes
        u32 = ctypes.windll.user32
        hwnd = wintypes.HWND(int(str(win.native.Handle.ToInt64())))

        class MI(ctypes.Structure):
            _fields_ = [('cbSize', wintypes.DWORD), ('rcMonitor', wintypes.RECT), ('rcWork', wintypes.RECT), ('dwFlags', wintypes.DWORD)]
        u32.MonitorFromWindow.restype = wintypes.HMONITOR
        mon = u32.MonitorFromWindow(hwnd, 2)
        mi = MI()
        mi.cbSize = ctypes.sizeof(MI)
        if not u32.GetMonitorInfoW(mon, ctypes.byref(mi)):
            return
        wk = mi.rcWork
        ww, wh = wk.right - wk.left, wk.bottom - wk.top
        r = wintypes.RECT()
        u32.GetWindowRect(hwnd, ctypes.byref(r))
        w, h = r.right - r.left, r.bottom - r.top
        nw, nh = min(w, int(ww * 0.96)), min(h, int(wh * 0.96))
        x = wk.left + (ww - nw) // 2
        y = wk.top + (wh - nh) // 2
        u32.SetWindowPos(hwnd, None, x, y, nw, nh, 0x0014)
    except Exception as e:
        _log_error('창 크기 맞추기', e)


_CLOSE = {'why': None}


def _note_close(why):
    if not _CLOSE['why']:
        _CLOSE['why'] = why


def _log_line(msg):
    try:
        with open(os.path.join(HERE, '오류.log'), 'a', encoding='utf-8') as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")
    except Exception:
        pass


def _watch_engine(win):
    def failed(sender, args):
        kind = str(args.ProcessFailedKind)
        reason = ''
        try:
            reason = str(args.Reason)
        except Exception:
            pass
        _log_line(f'화면 엔진 문제: {kind} {reason}')
        if 'Browser' in kind:
            _note_close(f'화면 엔진(WebView2) 꺼짐: {kind}')
            return
        try:
            sender.Reload()
            _log_line('화면 다시 불러옴')
        except Exception as e:
            _log_error('화면 다시 불러오기', e)

    def hook():
        try:
            win.native.browser.webview.CoreWebView2.ProcessFailed += failed
        except Exception as e:
            _log_error('화면 엔진 감시 걸기', e)

    def later():
        try:
            win.events.loaded.wait(60)
            import System
            win.native.Invoke(System.Action(hook))
        except Exception as e:
            _log_error('화면 엔진 감시 걸기', e)
    threading.Thread(target=later, daemon=True).start()


def _crash_log():
    try:
        import faulthandler
        f = open(os.path.join(HERE, '오류.log'), 'a', encoding='utf-8')
        f.write(f"\n[{time.strftime('%Y-%m-%d %H:%M:%S')}] 앱 시작 v{APP_VERSION}\n")
        f.flush()
        faulthandler.enable(f, all_threads=True)
        globals()['_crash_file'] = f
        if sys.stderr is None:
            os.environ.setdefault('GLOG_minloglevel', '2')
            os.environ.setdefault('TF_CPP_MIN_LOG_LEVEL', '2')
            os.dup2(f.fileno(), 2)
    except Exception:
        pass
    sys.excepthook = lambda t, e, tb: _log_error('처리 안 된 오류', e)
    try:
        threading.excepthook = lambda a: _log_error(f'작업 스레드 {a.thread.name if a.thread else ""}', a.exc_value)
    except Exception:
        pass


def main():
    _crash_log()
    _app_identity()
    import webview
    api = Api()
    win = webview.create_window(
        '보정 작업실',
        os.path.join(HERE, 'ui', 'index.html'),
        js_api=api,
        width=1440,
        height=900,
        min_size=(1024, 640),
        frameless=True,
        easy_drag=False,
        background_color='#F5F5F7',
        text_select=False,
        hidden=(sys.platform == 'win32'),
    )
    api._win = win

    # 끌어다 놓기: pywebview의 DOM 이벤트 연결(dragenter·drop)은 이벤트마다 화면 전체(DOM)를
    # 통째로 직렬화해 보내서, 그림이 많이 떠 있으면 끄는 동안 1~2초씩 멈춘다.
    # 그래서 DOM 이벤트는 걸지 않고, 화면 쪽 drop 리스너가 파일 목록만 넘기면
    # Api.drop_take 가 실제 경로를 꺼내 준다. (num_listeners 가 0이면 pywebview가 경로를 버린다)
    try:
        from webview.dom import _dnd_state
        _dnd_state['num_listeners'] = max(1, int(_dnd_state.get('num_listeners') or 0))
    except Exception as ex:
        _log_error('드롭 경로 받기 준비', ex)

    def bind(w):
        w.events.shown.wait(20)
        if sys.platform == 'win32':
            try:
                _tag_window(w)
                _set_icon(w)
                _round_corners(w)
                _fit_to_screen(w)
                if (api._settings.get('ui') or {}).get('win_max'):
                    api.win_max()
            finally:
                w.show()
        else:
            _round_corners(w)
            _set_icon(w)
        try:
            w.events.closing += lambda: (_note_close('창 바깥에서 닫힘'), api.flush_all())
            w.events.resized += lambda *_: api._push('onWinMaxChanged', bool(api._max or api._is_os_maximized()))
        except Exception:
            pass
        if sys.platform == 'win32':
            _watch_engine(w)

    import atexit, gpu
    atexit.register(api.flush_all)
    atexit.register(gpu.unmark)
    atexit.register(lambda: _log_line(f"앱 종료: {_CLOSE['why'] or '정상 종료'}"))
    ico = os.path.join(HERE, 'icon.ico')
    try:
        webview.start(bind, win, gui='edgechromium' if sys.platform == 'win32' else None, debug=False, icon=ico)
    except TypeError:
        webview.start(bind, win, gui='edgechromium' if sys.platform == 'win32' else None, debug=False)


if __name__ == '__main__':
    main()
